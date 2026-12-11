import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  VAT_ALLOWED_PATCH_FIELDS,
  VAT_FINANCE_CANONICAL,
  VAT_FINANCE_COLLECTIONS,
  buildFinanceVatDiscrepancies,
  buildFinanceVatFieldPatch,
  calculateFinanceIllustrationForVat,
  classifyDealerKitVat,
  classifyPublishedFinanceVat,
  isFinanceVatDiscrepancy,
} from "../lib/dealerKitVatWatch.js";
import handler, {
  applyVatPreview,
  buildVatPreview,
  syncFinanceMirrorVat,
} from "../api/dealerkit-vat-update.js";
import { buildStockWatchMonitorIssues } from "../api/_stock-watch-monitor.js";

test("VAT classifiers handle DealerKit and published Van Finance Wix tokens accurately", () => {
  assert.equal(classifyDealerKitVat({ vatStatus: "plus_vat" }), "plus_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "no_vat" }), "no_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "inc_vat" }), "inc_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", sourceVatStatus: "ex-vat" }), "plus_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", sourceVatStatus: "VAT included" }), "inc_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", sourceVatStatus: "Non VAT" }), "no_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown" }), "unknown");

  assert.equal(classifyPublishedFinanceVat("+VAT"), "plus_vat");
  assert.equal(classifyPublishedFinanceVat("£10,495 + VAT"), "plus_vat");
  assert.equal(classifyPublishedFinanceVat("N/A"), "no_vat");
  assert.equal(classifyPublishedFinanceVat("£10,495 N/A"), "no_vat");
  assert.equal(classifyPublishedFinanceVat("NO VAT"), "no_vat");
  assert.equal(classifyPublishedFinanceVat("VAT included"), "inc_vat");
  assert.equal(classifyPublishedFinanceVat("£10,495 INC VAT"), "inc_vat");
  assert.equal(classifyPublishedFinanceVat("£10,495"), "unknown");
  assert.equal(classifyPublishedFinanceVat(""), "unknown");
});

test("BW69XHF investigation example: detects mismatches across +VAT, No VAT, and VAT included and reconciles cleanly", () => {
  // Case 1: BW69XHF live DealerKit status (inc_vat, £10,495) wrongly advertised on Wix as +VAT
  const incVatSource = [{
    registration: "BW69 XHF",
    supplierStockId: "c500e0856b096b3d943d2",
    title: "Ford Transit Connect 1.5 230 EcoBlue Leader Crew Van",
    advertisedPrice: 10495,
    vatStatus: "inc_vat",
    sourceStatus: "available",
    isCurrentlyOnVansco: true,
  }];
  const wixPlusVat = [{
    registration: "BW69XHF",
    vehicleDescription: "Ford Transit Connect 1.5 230 EcoBlue Leader Crew Van",
    price: 10495,
    vat: "+VAT",
    publishStatus: "PUBLISHED",
    advertUrl: "https://www.vanfinancecompany.co.uk/van-finance/BW69XHF",
  }];
  const flaggedInc = buildFinanceVatDiscrepancies(incVatSource, wixPlusVat, "finance");
  assert.equal(flaggedInc.length, 1);
  assert.equal(flaggedInc[0].registration, "BW69XHF");
  assert.equal(flaggedInc[0].dealerVatLabel, "VAT included");
  assert.equal(flaggedInc[0].wixVatLabel, "+ VAT");
  assert.equal(flaggedInc[0].targetWixVatText, "N/A");
  assert.equal(flaggedInc[0].retailPriceText, "£10,495");

  // Once corrected in Wix to N/A (Van Finance verified no-extra-VAT display), discrepancy clears.
  const reconciledInc = buildFinanceVatDiscrepancies(incVatSource, [{ ...wixPlusVat[0], vat: "N/A" }], "finance");
  assert.equal(reconciledInc.length, 0);

  // Case 2: DealerKit specifies + VAT while Wix advertises No VAT (N/A) or VAT included -> high priority
  const plusVatSource = [{ ...incVatSource[0], vatStatus: "plus_vat" }];
  for (const wrongWixVat of ["N/A", "NO VAT", "VAT included", ""]) {
    const flagged = buildFinanceVatDiscrepancies(plusVatSource, [{ ...wixPlusVat[0], vat: wrongWixVat }], "finance");
    assert.equal(flagged.length, 1, `Expected discrepancy for Wix VAT=${JSON.stringify(wrongWixVat)}`);
    assert.equal(flagged[0].highRiskUnderstatedVat, true);
    assert.equal(flagged[0].priority, "high");
    assert.equal(flagged[0].targetWixVatText, "+VAT");
  }
});

test("Finance Vans only: Rent2Buy and Cars never emit VAT discrepancies, and high-risk mismatches sort first", () => {
  const dealerRecords = [
    { registration: "SF70TNO", supplierStockId: "dk-sf", title: "Ford Ranger", advertisedPrice: 18495, vatStatus: "no_vat", sourceStatus: "available", isCurrentlyOnVansco: true },
    { registration: "CA20PVL", supplierStockId: "dk-ca", title: "Citroen Berlingo", advertisedPrice: 9795, vatStatus: "plus_vat", sourceStatus: "available", isCurrentlyOnVansco: true },
    { registration: "BJ72PLF", supplierStockId: "dk-bj", title: "Ford Transit Custom", advertisedPrice: 11995, vatStatus: "plus_vat", sourceStatus: "available", isCurrentlyOnVansco: true },
    { registration: "XX22RES", supplierStockId: "dk-res", title: "Reserved Van", advertisedPrice: 12000, vatStatus: "plus_vat", sourceStatus: "reserved", isCurrentlyOnVansco: true },
    { registration: "YY22UNK", supplierStockId: "dk-unk", title: "Unknown VAT Van", advertisedPrice: 12000, vatStatus: "unknown", sourceStatus: "available", isCurrentlyOnVansco: true },
    { registration: "ZZ22DUP", supplierStockId: "dk-dup-1", title: "Duplicate Reg", advertisedPrice: 12000, vatStatus: "plus_vat", sourceStatus: "available", isCurrentlyOnVansco: true },
    { registration: "ZZ22DUP", supplierStockId: "dk-dup-2", title: "Duplicate Reg", advertisedPrice: 12000, vatStatus: "plus_vat", sourceStatus: "available", isCurrentlyOnVansco: true },
  ];
  const wixListings = [
    { registration: "SF70TNO", vehicleDescription: "Ford Ranger Wildtrak", price: 18495, vat: "+VAT", publishStatus: "PUBLISHED" },
    { registration: "CA20PVL", vehicleDescription: "Citroen Berlingo", price: 9995, vat: "N/A", publishStatus: "PUBLISHED" },
    { registration: "BJ72PLF", vehicleDescription: "Ford Transit Custom", price: 12795, vat: "VAT included", publishStatus: "PUBLISHED" },
    { registration: "XX22RES", vehicleDescription: "Reserved Van", price: 12000, vat: "N/A", publishStatus: "PUBLISHED" },
    { registration: "YY22UNK", vehicleDescription: "Unknown VAT Van", price: 12000, vat: "N/A", publishStatus: "PUBLISHED" },
    { registration: "ZZ22DUP", vehicleDescription: "Duplicate Reg", price: 12000, vat: "N/A", publishStatus: "PUBLISHED" },
  ];

  assert.deepEqual(buildFinanceVatDiscrepancies(dealerRecords, wixListings, "rent2buy"), []);
  assert.deepEqual(buildFinanceVatDiscrepancies(dealerRecords, wixListings, "cars"), []);

  const finance = buildFinanceVatDiscrepancies(dealerRecords, wixListings, "finance");
  assert.deepEqual(finance.map((item) => item.registration), ["BJ72PLF", "CA20PVL", "SF70TNO"]);
  assert.equal(finance[0].highRiskUnderstatedVat, true);
  assert.equal(finance[1].highRiskUnderstatedVat, true);
  assert.equal(finance[2].highRiskUnderstatedVat, false);
  assert.equal(isFinanceVatDiscrepancy("unknown", "no_vat"), false);
});

test("buildFinanceVatFieldPatch updates only VAT and linked finance fields, never images, descriptions, or Rent2Buy collections", () => {
  assert.match(buildFinanceVatFieldPatch("ALLRENT2BUYVANS", { price: "£10,495", vat: "N/A" }, { dealerVatStatus: "plus_vat" }).error, /not approved/i);
  assert.match(buildFinanceVatFieldPatch("VANPAGES", { priceVat: "£10,495 N/A" }, { dealerVatStatus: "plus_vat" }).error, /not approved/i);
  assert.match(buildFinanceVatFieldPatch("CARFINANCE", { price: "£10,495", vat: "N/A" }, { dealerVatStatus: "plus_vat" }).error, /not approved/i);

  const listing = {
    title: "BW69XHF",
    price: "£10,495",
    vat: "N/A",
    salePrice: "FROM £183 P/M",
    wasPriceVat: "£11,495 N/A",
    picture: "wix:image://v1/keep-me.jpg",
    vanDescription: "Original VFC Description",
    vanSpec: "MILEAGE: 41,000",
  };
  const listingPatch = buildFinanceVatFieldPatch("VANFINANCE-ALLVANS", listing, {
    dealerVatStatus: "plus_vat",
    expectedRetailPrice: 10495,
  });
  assert.equal(listingPatch.error, undefined);
  assert.equal(listingPatch.changed, true);
  assert.deepEqual(listingPatch.fields, {
    vat: "+VAT",
    salePrice: "FROM £221 P/M",
    wasPriceVat: "£11,495 +VAT",
  });
  for (const key of Object.keys(listingPatch.fields)) {
    assert.ok(VAT_ALLOWED_PATCH_FIELDS.has(key), `Unexpected field ${key}`);
  }

  const detail = {
    title: "BW69XHF",
    priceVat: "£10,495 N/A",
    mthPrice: "£183",
    wasPriceVat: "£11,495 N/A",
    mainImages: ["wix:image://v1/gallery-1.jpg"],
    descriptionLine: "Original detail summary",
    vehicleDescriptionTextClick: "Original full description",
    addToRent2Buy: true,
  };
  const detailPatch = buildFinanceVatFieldPatch("VANFINANCEPAGES", detail, {
    dealerVatStatus: "plus_vat",
    expectedRetailPrice: 10495,
  });
  assert.equal(detailPatch.error, undefined);
  assert.deepEqual(detailPatch.fields, {
    priceVat: "£10,495 +VAT",
    mthPrice: "£221",
    wasPriceVat: "£11,495 +VAT",
  });

  // Conflicting cash prices between listing and detail block safely.
  const mismatch = buildFinanceVatFieldPatch("VANFINANCEPAGES", { priceVat: "£11,995 N/A", mthPrice: "£252" }, {
    dealerVatStatus: "plus_vat",
    expectedRetailPrice: 10495,
  });
  assert.match(mismatch.error, /disagrees with VANFINANCE-ALLVANS/i);

  // Finance calculation reflects VAT deposit when switching to +VAT.
  const before = calculateFinanceIllustrationForVat(10495, "no_vat");
  const after = calculateFinanceIllustrationForVat(10495, "plus_vat");
  assert.equal(before.vatAmount, 0);
  assert.equal(before.cashPrice, 10495);
  assert.equal(after.vatAmount, 2099);
  assert.equal(after.cashPrice, 12594);
  assert.equal(after.defaultDeposit, 2099);
  assert.equal(after.amountFinanced, 10495);
  assert.equal(after.monthlyRounded, 221);
});

function mockFinanceWixSetup({ dealerVatStatus = "plus_vat", wixVat = "N/A", detailPriceVat = "£10,495 N/A" } = {}) {
  const rows = new Map([
    ["VANFINANCE-ALLVANS", {
      id: "wix-master-1",
      data: {
        title: "BW69XHF",
        price: "£10,495",
        vat: wixVat,
        salePrice: "FROM £221 P/M",
        picture: "wix:image://v1/unchanged.jpg",
        vanDescription: "Ford Transit Connect Crew Van",
        _publishStatus: "PUBLISHED",
      },
    }],
    ["FINANCE-CREWVANS", {
      id: "wix-crew-1",
      data: {
        title: "BW69XHF",
        price: "£10,495",
        vat: wixVat,
        salePrice: "FROM £221 P/M",
        picture: "wix:image://v1/unchanged-crew.jpg",
        _publishStatus: "PUBLISHED",
      },
    }],
    ["VANFINANCEPAGES", {
      id: "wix-detail-1",
      data: {
        title: "BW69XHF",
        priceVat: detailPriceVat,
        mthPrice: "£221",
        mainImages: ["wix:image://v1/gallery.jpg"],
        descriptionLine: "Original VFC summary",
        _publishStatus: "PUBLISHED",
      },
    }],
  ]);
  const query = async (_config, collectionId) => (rows.has(collectionId) ? [rows.get(collectionId)] : []);
  const fetchDetail = async () => ({
    registration: "BW69 XHF",
    supplierStockId: "c500e0856b096b3d943d2",
    title: "Ford Transit Connect 1.5 230 EcoBlue Leader Crew Van",
    retailPrice: 10495,
    vatStatus: dealerVatStatus,
    sourceVatStatus: dealerVatStatus === "plus_vat" ? "ex-vat" : dealerVatStatus === "inc_vat" ? "inc-vat" : "no-vat",
    status: "available",
  });
  const input = {
    pipeline: "finance",
    registration: "BW69XHF",
    supplierStockId: "c500e0856b096b3d943d2",
  };
  return { rows, query, fetchDetail, input };
}

test("buildVatPreview rejects non-finance pipelines and checks all 10 Finance collections without writing", async () => {
  const { rows, query, fetchDetail, input } = mockFinanceWixSetup();
  await assert.rejects(
    buildVatPreview({ ...input, pipeline: "rent2buy" }, { query, fetchDetail, configuration: {} }),
    /Finance Vans only/i,
  );
  await assert.rejects(
    buildVatPreview({ ...input, pipeline: "cars" }, { query, fetchDetail, configuration: {} }),
    /Finance Vans only/i,
  );

  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  assert.equal(preview.ok, true);
  assert.equal(preview.pipeline, "finance");
  assert.equal(preview.checkedCollections, VAT_FINANCE_COLLECTIONS.length);
  assert.equal(preview.changedRecords, 3);
  assert.equal(preview.targetWixVatText, "+VAT");
  assert.equal(preview.highRiskUnderstatedVat, true);
  assert.equal(preview.financeBefore.vatAmount, 0);
  assert.equal(preview.financeAfter.vatAmount, 2099);
  assert.match(preview.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.targets.map((item) => item.collectionId).sort(), ["FINANCE-CREWVANS", "VANFINANCE-ALLVANS", "VANFINANCEPAGES"]);
  // Confirm read-only preview did not mutate Wix data.
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "N/A");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 N/A");
});

test("applyVatPreview patches VAT fields only, verifies live Wix, syncs CRM mirror, and persists across subsequent stock sync", async () => {
  const { rows, query, fetchDetail, input } = mockFinanceWixSetup();
  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  let writes = 0;
  const mirrorCalls = [];

  const request = async (_config, url, options) => {
    assert.equal(options.method, "PATCH");
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    assert.ok(row);
    for (const mod of options.body.patch.fieldModifications) {
      assert.ok(VAT_ALLOWED_PATCH_FIELDS.has(mod.fieldPath), `Disallowed write field: ${mod.fieldPath}`);
      row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    writes += 1;
    return {};
  };

  const result = await applyVatPreview(input, preview, {
    query,
    request,
    syncMirror: async (reg, patch) => {
      mirrorCalls.push({ reg, patch });
      return { synced: true, updatedRows: 1 };
    },
  });

  assert.equal(result.verified, true);
  assert.equal(result.changedRecords, 3);
  assert.equal(writes, 3);
  assert.equal(result.crmMirrorSynced, true);
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "+VAT");
  assert.equal(rows.get("FINANCE-CREWVANS").data.vat, "+VAT");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 +VAT");
  // Unrelated fields are completely preserved.
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.picture, "wix:image://v1/unchanged.jpg");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vanDescription, "Ford Transit Connect Crew Van");
  assert.equal(rows.get("VANFINANCEPAGES").data.descriptionLine, "Original VFC summary");
  assert.deepEqual(rows.get("VANFINANCEPAGES").data.mainImages, ["wix:image://v1/gallery.jpg"]);
  // Mirror sync received the verified live Wix VAT.
  assert.deepEqual(mirrorCalls, [{ reg: "BW69XHF", patch: { vat: "+VAT", salePrice: "FROM £221 P/M" } }]);

  // Simulate subsequent sync-finance-stock reading VANFINANCE-ALLVANS -> discrepancy stays cleared!
  const syncedListing = {
    registration: "BW69XHF",
    price: 10495,
    vat: rows.get("VANFINANCE-ALLVANS").data.vat,
    publishStatus: "PUBLISHED",
  };
  const postSyncDiscrepancies = buildFinanceVatDiscrepancies(
    [{ ...(await fetchDetail()), isCurrentlyOnVansco: true }],
    [syncedListing],
    "finance",
  );
  assert.equal(postSyncDiscrepancies.length, 0);
});

test("failed live verification rolls back all patched Wix collections and keeps the discrepancy open", async () => {
  const { rows, fetchDetail, input } = mockFinanceWixSetup();
  let writes = 0;
  let failVerifyOnce = true;

  const query = async (_config, collectionId) => {
    if (writes === 3 && failVerifyOnce) {
      failVerifyOnce = false;
      throw new Error("Simulated Wix verification outage");
    }
    return rows.has(collectionId) ? [rows.get(collectionId)] : [];
  };
  const request = async (_config, url, options) => {
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    for (const mod of options.body.patch.fieldModifications) {
      if (mod.action === "REMOVE_FIELD") delete row.data[mod.fieldPath];
      else row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    writes += 1;
    return {};
  };

  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  await assert.rejects(
    applyVatPreview(input, preview, { query, request, syncMirror: async () => ({ synced: true }) }),
    /could not be verified live on Wix/i,
  );

  // All 3 collections restored to their exact original values.
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "N/A");
  assert.equal(rows.get("FINANCE-CREWVANS").data.vat, "N/A");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 N/A");
});

test("concurrent Wix edit after preview, missing detail page, or unverified DealerKit VAT all block before writing", async () => {
  const { rows, query, fetchDetail, input } = mockFinanceWixSetup();
  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  // Simulate concurrent change before apply
  rows.get("VANFINANCE-ALLVANS").data.vat = "+VAT";
  await assert.rejects(
    applyVatPreview(input, preview, {
      query,
      request: () => { throw new Error("must not write on concurrent change"); },
      syncMirror: async () => ({ synced: true }),
    }),
    /could not be verified live on Wix/i,
  );

  // Missing canonical VANFINANCEPAGES blocks preview
  const missingDetail = mockFinanceWixSetup();
  missingDetail.rows.delete("VANFINANCEPAGES");
  await assert.rejects(
    buildVatPreview(missingDetail.input, { query: missingDetail.query, fetchDetail: missingDetail.fetchDetail, configuration: {} }),
    /VANFINANCEPAGES/,
  );

  // Unknown DealerKit VAT status fails closed
  const unknownVat = mockFinanceWixSetup({ dealerVatStatus: "unknown" });
  await assert.rejects(
    buildVatPreview(unknownVat.input, {
      query: unknownVat.query,
      fetchDetail: async () => ({ ...(await unknownVat.fetchDetail()), vatStatus: "unknown", sourceVatStatus: "" }),
      configuration: {},
    }),
    /VAT status is not verified/i,
  );
});

test("syncFinanceMirrorVat updates matching active facebook_adverts rows safely", async () => {
  const updated = [];
  const fakeSupabase = {
    from(table) {
      assert.equal(table, "facebook_adverts");
      return {
        select() {
          return {
            eq() {
              return {
                limit: async () => ({
                  data: [
                    { id: 101, title: "BW69XHF", is_active: true },
                    { id: 102, title: "Ford Transit CA20 PVL", is_active: true },
                  ],
                  error: null,
                }),
              };
            },
          };
        },
        update(patch) {
          return {
            in: async (_col, ids) => {
              updated.push({ ids, patch });
              return { error: null };
            },
          };
        },
      };
    },
  };

  const result = await syncFinanceMirrorVat("BW69 XHF", { vat: "+VAT", salePrice: "FROM £220 P/M" }, { getSupabase: () => fakeSupabase });
  assert.deepEqual(result, { synced: true, updatedRows: 1 });
  assert.deepEqual(updated, [{ ids: [101], patch: { vat: "+VAT", salePrice: "FROM £220 P/M" } }]);
});

test("HTTP handler enforces POST method, Marketing CRM auth, and Finance-only pipeline", async () => {
  function mockRes() {
    const res = {
      statusCode: 0,
      headers: {},
      body: null,
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    return res;
  }

  const prevKey = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = "test-secret-key";
  try {
    const getRes = mockRes();
    await handler({ method: "GET", headers: {} }, getRes);
    assert.equal(getRes.statusCode, 405);

    const unauthRes = mockRes();
    await handler({ method: "POST", headers: {} }, unauthRes);
    assert.equal(unauthRes.statusCode, 401);

    const rentRes = mockRes();
    await handler({
      method: "POST",
      headers: { "x-marketing-customer-database-key": "test-secret-key" },
      body: { action: "preview", pipeline: "rent2buy", registration: "BW69XHF", supplierStockId: "s1" },
    }, rentRes);
    assert.equal(rentRes.statusCode, 400);
    assert.match(rentRes.body.message, /Finance Vans only/i);
  } finally {
    if (prevKey === undefined) delete process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
    else process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = prevKey;
  }
});

test("15-minute Stock Watch Monitor flags Finance VAT discrepancies with critical severity when + VAT is omitted", () => {
  const now = new Date("2026-12-11T09:00:00.000Z");
  const baseSnapshot = {
    generatedAt: now.toISOString(),
    providerId: "dealerkit",
    providerError: null,
    provider: {
      providerId: "dealerkit",
      providerLabel: "DealerKit",
      checkedAt: "2026-12-11T08:55:00.000Z",
      vehicleCount: 250,
      refresh: { status: "complete", stage: "complete", updatedAt: "2026-12-11T08:55:00.000Z", completedAt: "2026-12-11T08:55:00.000Z", failed: 0, remaining: 0 },
    },
    authorities: { rent2buy: "VAN FINANCE Wix / ALLRENT2BUYVANS", finance: "VAN FINANCE Wix / VANFINANCE-ALLVANS" },
    counts: { providerVehicles: 250, financeCrm: 181, rent2buyCrm: 92, financeLive: 181, rent2buyLive: 92, financeReserved: 0, rent2buyReserved: 0, recentActionLogs: 0 },
    registrations: { financeLive: ["CA20PVL"], rent2buyLive: [] },
    queries: { crm: { ok: true }, rent2buy: { ok: true }, finance: { ok: true }, actionLogs: { ok: true } },
    switchReady: true,
  };

  const highRiskIssues = buildStockWatchMonitorIssues({
    snapshot: {
      ...baseSnapshot,
      vatDiscrepancies: [{
        registration: "CA20PVL",
        retailPrice: 9995,
        dealerVatStatus: "plus_vat",
        wixVatStatus: "no_vat",
        wixVatRaw: "N/A",
        priority: "high",
        highRiskUnderstatedVat: true,
      }],
    },
    previousSnapshot: baseSnapshot,
    actionLogs: [],
    now,
  });
  const criticalVat = highRiskIssues.find((item) => item.code === "FINANCE_VAT_DISCREPANCY");
  assert.ok(criticalVat);
  assert.equal(criticalVat.severity, "critical");
  assert.equal(criticalVat.pipeline, "finance");
  assert.match(criticalVat.title, /advertised without \+ VAT/i);

  const standardIssues = buildStockWatchMonitorIssues({
    snapshot: {
      ...baseSnapshot,
      vatDiscrepancies: [{
        registration: "BW69XHF",
        retailPrice: 10495,
        dealerVatStatus: "inc_vat",
        wixVatStatus: "plus_vat",
        wixVatRaw: "+VAT",
        priority: "standard",
        highRiskUnderstatedVat: false,
      }],
    },
    previousSnapshot: baseSnapshot,
    actionLogs: [],
    now,
  });
  const warningVat = standardIssues.find((item) => item.code === "FINANCE_VAT_DISCREPANCY");
  assert.ok(warningVat);
  assert.equal(warningVat.severity, "warning");
  assert.equal(warningVat.pipeline, "finance");
});

test("post-build Stock Watch wires VAT Discrepancies card and results strictly in Finance Vans view", () => {
  const pageSource = fs.readFileSync(new URL("../pages/VanscoStockWatchPage.jsx", import.meta.url), "utf8");
  const cardSource = fs.readFileSync(new URL("../components/StockWatchVatCard.jsx", import.meta.url), "utf8");

  assert.match(pageSource, /DEALERKIT_VAT_WATCH_UI/);
  assert.match(pageSource, /pipeline === "finance" \? \[\{ value: "vat_discrepancy", label: "VAT Discrepancies" \}\] : \[\]/);
  assert.match(pageSource, /selectedPipeline === "finance" \? buildFinanceVatDiscrepancies\(/);
  assert.match(pageSource, /selectedPipeline === "finance" \? <SummaryCard label="VAT Discrepancies"/);
  assert.match(pageSource, /record\.displayStatus === "vat_discrepancy" \? <StockWatchVatCard/);

  assert.match(cardSource, /Update VAT/);
  assert.match(cardSource, /Confirm Update VAT/);
  assert.match(cardSource, /DealerKit VAT status:/);
  assert.match(cardSource, /Van Finance advertised VAT:/);
  assert.match(cardSource, /Retail price:/);
  assert.match(cardSource, /payload\.verified !== true/);
  assert.match(cardSource, /pipeline: "finance"/);

  assert.deepEqual(VAT_FINANCE_CANONICAL, ["VANFINANCE-ALLVANS", "VANFINANCEPAGES"]);
});
