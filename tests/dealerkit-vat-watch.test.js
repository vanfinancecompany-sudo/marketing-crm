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
  encodeVatPendingVerificationInNotes,
  isFinanceVatDiscrepancy,
  parseVatPendingVerification,
  stripVatPendingVerificationMarker,
  verifyDealerKitVatPriceBasis,
} from "../lib/dealerKitVatWatch.js";
import handler, {
  applyVatPreview,
  buildVatPreview,
  clearPendingVatPublicVerification,
  isVatWriteEnvironmentAllowed,
  persistPendingVatPublicVerification,
  runVerifyPublicAction,
  syncFinanceMirrorVat,
  verifyHeldVatReview,
  verifyPublicWebsiteVat,
} from "../api/dealerkit-vat-update.js";
import { vehicleRecord } from "../api/dealerkit-stock-watch-list.js";
import { handleVanscoWatchAction } from "../api/vansco-watch-action.js";
import { buildStockWatchMonitorIssues } from "../api/_stock-watch-monitor.js";

function mockPublicSiteFetch({ retail = "£10,495 +VAT", vatStatus = "Plus VAT", monthly = "£221", plusVat = true, cashText = "£12,594.00", depositText = "£2,099.00" } = {}) {
  return async (url) => {
    const target = String(url);
    if (target.includes("/api/jasmine-vehicle")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          vehicle: {
            registration: "BW69XHF",
            vat_status: vatStatus,
            pricing: { finance_retail_vat: retail, finance_monthly: monthly },
          },
        }),
      };
    }
    const html = plusVat
      ? `<section><p>YOUR FINANCE ILLUSTRATION</p><div>${retail}</div><div>Vehicle cash price incl. VAT ${cashText}</div><div>VAT included in cash price ${depositText}</div><p>Defaults to ${depositText} — the VAT amount. Choose more or less to suit you.</p></section>`
      : `<section><p>YOUR FINANCE ILLUSTRATION</p><div>${retail}</div><div>Vehicle cash price ${cashText}</div><p>Defaults to £0.00. Choose more or less to suit you.</p></section>`;
    return { ok: true, status: 200, text: async () => html };
  };
}

test("VAT classifiers handle structured DealerKit and published Van Finance Wix tokens without guessing from free text", () => {
  assert.equal(classifyDealerKitVat({ vatStatus: "plus_vat" }), "plus_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "no_vat" }), "no_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "inc_vat" }), "inc_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", sourceVatStatus: "ex-vat" }), "plus_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", sourceVatStatus: "VAT included" }), "inc_vat");
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", sourceVatStatus: "Non VAT" }), "no_vat");
  // Never guess VAT for live updates from free-text supplier comments.
  assert.equal(classifyDealerKitVat({ vatStatus: "unknown", description: "£8,495 NO VAT bargain" }), "unknown");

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

test("net/gross price basis verifier blocks double-VAT traps, DealerKit internal conflicts, and ambiguous retail drift", () => {
  // Double-VAT trap: DealerKit says £10,000 +VAT (£12,000 gross), Wix already advertises £12,000 N/A.
  const doubleVat = verifyDealerKitVatPriceBasis(
    { retailPrice: 10000, cashPrice: 12000, cashVatAmount: 2000, vatStatus: "plus_vat" },
    12000,
    "no_vat",
  );
  assert.equal(doubleVat.ok, false);
  assert.equal(doubleVat.doubleVatRisk, true);
  assert.ok(doubleVat.blockers.some((item) => item.code === "double_vat_risk"));

  // Internal DealerKit contradiction: says +VAT but cashPrice equals retailPrice (gross already included).
  const internalConflict = verifyDealerKitVatPriceBasis(
    { retailPrice: 10495, cashPrice: 10495, cashVatAmount: 0, vatStatus: "plus_vat" },
    10495,
    "no_vat",
  );
  assert.equal(internalConflict.ok, false);
  assert.ok(internalConflict.blockers.some((item) => item.code === "dealerkit_vat_basis_conflict"));
  assert.ok(internalConflict.blockers.some((item) => item.code === "dealerkit_gross_equals_advertised"));

  // Internal DealerKit contradiction: says no_vat but reports positive cashVatAmount.
  const noVatConflict = verifyDealerKitVatPriceBasis(
    { retailPrice: 14995, cashPrice: 17994, cashVatAmount: 2999, vatStatus: "no_vat" },
    14995,
    "plus_vat",
  );
  assert.equal(noVatConflict.ok, false);
  assert.ok(noVatConflict.blockers.some((item) => item.code === "dealerkit_vat_basis_conflict"));

  // Ambiguous retail drift (FL71GZW: Wix £11,495 N/A vs DealerKit £11,295 +VAT).
  const fl71 = verifyDealerKitVatPriceBasis(
    { retailPrice: 11295, cashPrice: 13554, cashVatAmount: 2259, vatStatus: "plus_vat" },
    11495,
    "no_vat",
  );
  assert.equal(fl71.ok, false);
  assert.ok(fl71.blockers.some((item) => item.code === "ambiguous_retail_price_basis"));

  // Ambiguous retail drift (WM73CXJ: Wix £15,995 +VAT vs DealerKit £14,995 no_vat).
  const wm73 = verifyDealerKitVatPriceBasis(
    { retailPrice: 14995, cashPrice: 14995, cashVatAmount: 0, vatStatus: "no_vat" },
    15995,
    "plus_vat",
  );
  assert.equal(wm73.ok, false);
  assert.ok(wm73.blockers.some((item) => item.code === "ambiguous_retail_price_basis"));

  // Clean verified basis (SF70TNO: Wix £18,495 +VAT vs DealerKit £18,495 no_vat, £18,495 cash).
  const sf70 = verifyDealerKitVatPriceBasis(
    { retailPrice: 18495, cashPrice: 18495, cashVatAmount: 0, vatStatus: "no_vat" },
    18495,
    "plus_vat",
  );
  assert.equal(sf70.ok, true);
  assert.equal(sf70.doubleVatRisk, false);

  // Clean verified basis (+VAT net £10,495 + £2,099 VAT = £12,594 gross, and penny-rounded £9,999.99).
  const cleanPlusVat = verifyDealerKitVatPriceBasis(
    { retailPrice: 10495, cashPrice: 12594, cashVatAmount: 2099, vatStatus: "plus_vat" },
    10495,
    "no_vat",
  );
  assert.equal(cleanPlusVat.ok, true);
  assert.equal(cleanPlusVat.expectedGrossPrice, 12594);

  const pennyRounded = verifyDealerKitVatPriceBasis(
    { retailPrice: 9999.99, cashPrice: 11999.99, cashVatAmount: 2000.00, vatStatus: "plus_vat" },
    9999.99,
    "no_vat",
  );
  assert.equal(pennyRounded.ok, true);

  // Penny-level tolerance rejects discrepancies > £0.01 that would have passed under 1% or £5 tolerance.
  const twoPenceOffGross = verifyDealerKitVatPriceBasis(
    { retailPrice: 10495, cashPrice: 12594.02, cashVatAmount: 2099, vatStatus: "plus_vat" },
    10495,
    "no_vat",
  );
  assert.equal(twoPenceOffGross.ok, false);
  assert.ok(twoPenceOffGross.blockers.some((item) => item.code === "dealerkit_net_gross_mismatch"));

  const fivePenceOffVat = verifyDealerKitVatPriceBasis(
    { retailPrice: 10495, cashPrice: 12594, cashVatAmount: 2099.05, vatStatus: "plus_vat" },
    10495,
    "no_vat",
  );
  assert.equal(fivePenceOffVat.ok, false);
  assert.ok(fivePenceOffVat.blockers.some((item) => item.code === "dealerkit_vat_amount_mismatch"));

  const fiftyPenceOffNoVat = verifyDealerKitVatPriceBasis(
    { retailPrice: 18495, cashPrice: 18495.50, cashVatAmount: 0, vatStatus: "no_vat" },
    18495,
    "plus_vat",
  );
  assert.equal(fiftyPenceOffNoVat.ok, false);
  assert.ok(fiftyPenceOffNoVat.blockers.some((item) => item.code === "dealerkit_net_gross_mismatch"));

  // Fail closed when net/gross pricing evidence is missing or invalid.
  const missingCash = verifyDealerKitVatPriceBasis(
    { retailPrice: 10495, cashPrice: null, cashVatAmount: null, vatStatus: "plus_vat" },
    10495,
    "no_vat",
  );
  assert.equal(missingCash.ok, false);
  assert.ok(missingCash.blockers.some((item) => item.code === "dealerkit_net_gross_evidence_missing"));
  assert.ok(missingCash.blockers.some((item) => item.code === "dealerkit_vat_amount_missing"));

  const missingVatOnPlus = verifyDealerKitVatPriceBasis(
    { retailPrice: 10495, cashPrice: 12594, cashVatAmount: null, vatStatus: "plus_vat" },
    10495,
    "no_vat",
  );
  assert.equal(missingVatOnPlus.ok, false);
  assert.ok(missingVatOnPlus.blockers.some((item) => item.code === "dealerkit_vat_amount_missing"));

  const missingCashOnNoVat = verifyDealerKitVatPriceBasis(
    { retailPrice: 18495, vatStatus: "no_vat" },
    18495,
    "plus_vat",
  );
  assert.equal(missingCashOnNoVat.ok, false);
  assert.ok(missingCashOnNoVat.blockers.some((item) => item.code === "dealerkit_net_gross_evidence_missing"));

  for (const invalidCash of [0, -100, "TBC", NaN, false]) {
    const res = verifyDealerKitVatPriceBasis(
      { retailPrice: 10495, cashPrice: invalidCash, cashVatAmount: 2099, vatStatus: "plus_vat" },
      10495,
      "no_vat",
    );
    assert.equal(res.ok, false, `Expected fail-closed for cashPrice=${String(invalidCash)}`);
    assert.ok(res.blockers.some((item) => item.code === "dealerkit_cash_price_invalid"));
  }

  for (const invalidVat of [-50, "unknown", NaN, true]) {
    const res = verifyDealerKitVatPriceBasis(
      { retailPrice: 10495, cashPrice: 12594, cashVatAmount: invalidVat, vatStatus: "plus_vat" },
      10495,
      "no_vat",
    );
    assert.equal(res.ok, false, `Expected fail-closed for cashVatAmount=${String(invalidVat)}`);
    assert.ok(res.blockers.some((item) => item.code === "dealerkit_vat_amount_invalid"));
  }
});

test("BW69XHF investigation example: detects mismatches across +VAT, No VAT, and VAT included and reconciles cleanly", () => {
  const incVatSource = [{
    registration: "BW69 XHF",
    supplierStockId: "c500e0856b096b3d943d2",
    title: "Ford Transit Connect 1.5 230 EcoBlue Leader Crew Van",
    advertisedPrice: 10495,
    cashPrice: 10495,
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
  assert.equal(flaggedInc[0].priceBasisVerified, true);

  const reconciledInc = buildFinanceVatDiscrepancies(incVatSource, [{ ...wixPlusVat[0], vat: "N/A" }], "finance");
  assert.equal(reconciledInc.length, 0);

  const plusVatSource = [{ ...incVatSource[0], vatStatus: "plus_vat", cashPrice: 12594, cashVatAmount: 2099 }];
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

  const mismatch = buildFinanceVatFieldPatch("VANFINANCEPAGES", { priceVat: "£11,995 N/A", mthPrice: "£252" }, {
    dealerVatStatus: "plus_vat",
    expectedRetailPrice: 10495,
  });
  assert.match(mismatch.error, /disagrees with VANFINANCE-ALLVANS/i);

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

function mockFinanceWixSetup({
  registration = "BW69XHF",
  dealerVatStatus = "plus_vat",
  dealerRetailPrice = 10495,
  dealerCashPrice = null,
  dealerCashVatAmount = null,
  wixPrice = "£10,495",
  wixVat = "N/A",
  wixSalePrice = "FROM £221 P/M",
  detailPriceVat = "£10,495 N/A",
  detailMthPrice = "£221",
} = {}) {
  const cashPrice = dealerCashPrice !== null
    ? dealerCashPrice
    : dealerVatStatus === "plus_vat"
      ? Number((dealerRetailPrice * 1.2).toFixed(2))
      : dealerRetailPrice;
  const cashVatAmount = dealerCashVatAmount !== null
    ? dealerCashVatAmount
    : dealerVatStatus === "plus_vat"
      ? Number((dealerRetailPrice * 0.2).toFixed(2))
      : 0;

  const rows = new Map([
    ["VANFINANCE-ALLVANS", {
      id: "wix-master-1",
      data: {
        title: registration,
        price: wixPrice,
        vat: wixVat,
        salePrice: wixSalePrice,
        picture: "wix:image://v1/unchanged.jpg",
        vanDescription: "Ford Transit Connect Crew Van",
        _publishStatus: "PUBLISHED",
      },
    }],
    ["FINANCE-CREWVANS", {
      id: "wix-crew-1",
      data: {
        title: registration,
        price: wixPrice,
        vat: wixVat,
        salePrice: wixSalePrice,
        picture: "wix:image://v1/unchanged-crew.jpg",
        _publishStatus: "PUBLISHED",
      },
    }],
    ["VANFINANCEPAGES", {
      id: "wix-detail-1",
      data: {
        title: registration,
        priceVat: detailPriceVat,
        mthPrice: detailMthPrice,
        mainImages: ["wix:image://v1/gallery.jpg"],
        descriptionLine: "Original VFC summary",
        _publishStatus: "PUBLISHED",
      },
    }],
  ]);
  const query = async (_config, collectionId) => (rows.has(collectionId) ? [rows.get(collectionId)] : []);
  const fetchDetail = async () => ({
    registration,
    supplierStockId: "c500e0856b096b3d943d2",
    title: "Ford Transit Connect 1.5 230 EcoBlue Leader Crew Van",
    retailPrice: dealerRetailPrice,
    cashPrice,
    cashVatAmount,
    vatStatus: dealerVatStatus,
    sourceVatStatus: dealerVatStatus === "plus_vat" ? "ex-vat" : dealerVatStatus === "inc_vat" ? "inc-vat" : "no-vat",
    status: "available",
  });
  const input = {
    pipeline: "finance",
    registration,
    supplierStockId: "c500e0856b096b3d943d2",
  };
  return { rows, query, fetchDetail, input };
}

test("historic pricing review holds (FL71GZW, SF70TNO, WM73CXJ) require explicit reconciliation and block ambiguous pricing", async () => {
  // 1. SF70TNO: retail price matches (£18,495), No VAT vs Wix +VAT -> requires explicit hold reconciliation.
  const sf70 = mockFinanceWixSetup({
    registration: "SF70TNO",
    dealerVatStatus: "no_vat",
    dealerRetailPrice: 18495,
    wixPrice: "£18,495",
    wixVat: "+VAT",
    wixSalePrice: "FROM £386 P/M",
    detailPriceVat: "£18,495",
    detailMthPrice: "£386",
  });
  const sfPreview = await buildVatPreview(sf70.input, { query: sf70.query, fetchDetail: sf70.fetchDetail, configuration: {} });
  assert.ok(sfPreview.reviewHold);
  assert.equal(sfPreview.priceBasis.ok, true);
  assert.equal(sfPreview.canApply, true);
  assert.equal(sfPreview.listingDetailComparison.listingDetailVatDisagrees, true);

  assert.throws(() => verifyHeldVatReview(sf70.input, sfPreview), /historic pricing review hold/i);
  assert.doesNotThrow(() => verifyHeldVatReview({
    ...sf70.input,
    holdReview: {
      registration: "SF70 TNO",
      confirmed: true,
      decision: "reconcile_vat_with_verified_dealerkit_basis",
    },
  }, sfPreview));

  // 2. FL71GZW: on historic hold AND retail differs (£11,495 Wix vs £11,295 DealerKit) -> hard blocked.
  const fl71 = mockFinanceWixSetup({
    registration: "FL71GZW",
    dealerVatStatus: "plus_vat",
    dealerRetailPrice: 11295,
    wixPrice: "£11,495",
    wixVat: "N/A",
    wixSalePrice: "FROM £240 P/M",
    detailPriceVat: "£11,495 +VAT",
    detailMthPrice: "£240",
  });
  const flPreview = await buildVatPreview(fl71.input, { query: fl71.query, fetchDetail: fl71.fetchDetail, configuration: {} });
  assert.ok(flPreview.reviewHold);
  assert.equal(flPreview.priceBasis.ok, false);
  assert.equal(flPreview.canApply, false);
  await assert.rejects(
    applyVatPreview(fl71.input, flPreview, { query: fl71.query, request: () => { throw new Error("must not write"); } }),
    /differs from DealerKit/i,
  );

  // 3. WM73CXJ: on historic hold AND retail differs (£15,995 Wix vs £14,995 DealerKit) -> hard blocked.
  const wm73 = mockFinanceWixSetup({
    registration: "WM73CXJ",
    dealerVatStatus: "no_vat",
    dealerRetailPrice: 14995,
    wixPrice: "£15,995",
    wixVat: "+VAT",
    wixSalePrice: "FROM £344 P/M",
    detailPriceVat: "£15,995 +VAT",
    detailMthPrice: "£334",
  });
  const wmPreview = await buildVatPreview(wm73.input, { query: wm73.query, fetchDetail: wm73.fetchDetail, configuration: {} });
  assert.ok(wmPreview.reviewHold);
  assert.equal(wmPreview.priceBasis.ok, false);
  assert.equal(wmPreview.canApply, false);
});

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
  assert.equal(preview.priceBasis.ok, true);
  assert.equal(preview.financeBefore.vatAmount, 0);
  assert.equal(preview.financeAfter.vatAmount, 2099);
  assert.match(preview.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "N/A");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 N/A");
});

test("applyVatPreview patches VAT fields only, verifies Wix AND public Van Finance website/calculator, and persists across sync", async () => {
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

  const eventOrder = [];
  const result = await applyVatPreview(input, preview, {
    query,
    request: async (cfg, url, opts) => {
      eventOrder.push("wix_patch");
      return request(cfg, url, opts);
    },
    syncMirror: async (reg, patch) => {
      mirrorCalls.push({ reg, patch });
      return { synced: true, updatedRows: 1 };
    },
    persistPendingState: async () => {
      eventOrder.push("persist_pending");
      return { persisted: true, actionId: "act-pre" };
    },
    clearPendingState: async () => {
      eventOrder.push("clear_pending");
      return { cleared: true, updatedRows: 1 };
    },
    publicFetch: mockPublicSiteFetch({
      retail: "£10,495 +VAT",
      vatStatus: "Plus VAT",
      monthly: "£221",
      plusVat: true,
      cashText: "£12,594.00",
      depositText: "£2,099.00",
    }),
  });
  // Pending state MUST be persisted BEFORE the first Wix PATCH, and cleared ONLY after live verification.
  assert.equal(eventOrder[0], "persist_pending");
  assert.equal(eventOrder[1], "wix_patch");
  assert.equal(eventOrder.at(-1), "clear_pending");

  assert.equal(result.wixVerified, true);
  assert.equal(result.verified, true);
  assert.equal(result.publicWebsiteVerification.verified, true);
  assert.equal(result.publicWebsiteVerification.calculatorVatMatched, true);
  assert.equal(result.changedRecords, 3);
  assert.equal(writes, 3);
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "+VAT");
  assert.equal(rows.get("FINANCE-CREWVANS").data.vat, "+VAT");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 +VAT");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.picture, "wix:image://v1/unchanged.jpg");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vanDescription, "Ford Transit Connect Crew Van");
  assert.equal(rows.get("VANFINANCEPAGES").data.descriptionLine, "Original VFC summary");
  assert.deepEqual(rows.get("VANFINANCEPAGES").data.mainImages, ["wix:image://v1/gallery.jpg"]);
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

test("public Van Finance website & calculator verification keeps discrepancy open when public site still serves stale VAT", async () => {
  const staleCheck = await verifyPublicWebsiteVat({
    registration: "BW69XHF",
    retailPrice: 10495,
    targetWixVatText: "+VAT",
    monthlyPrice: 221,
    expectedFinanceAfter: calculateFinanceIllustrationForVat(10495, "plus_vat"),
    retryDelayMs: 0,
    fetchImplementation: mockPublicSiteFetch({
      retail: "£10,495",
      vatStatus: "No VAT applicable",
      monthly: "£221",
      plusVat: false,
      cashText: "£10,495.00",
      depositText: "£0.00",
    }),
  });
  assert.equal(staleCheck.verified, false);
  assert.equal(staleCheck.pendingCacheRevalidation, true);
  assert.equal(staleCheck.calculatorVatMatched, false);

  const { rows, query, fetchDetail, input } = mockFinanceWixSetup();
  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  const request = async (_config, url, options) => {
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    for (const mod of options.body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    return {};
  };
  const persistedCalls = [];
  const applied = await applyVatPreview(input, preview, {
    query,
    request,
    syncMirror: async () => ({ synced: true, updatedRows: 1 }),
    verifyPublicWebsite: async () => staleCheck,
    persistPendingState: async (reg, vehicle, pendingState) => {
      persistedCalls.push({ reg, vehicle, pendingState });
      return { persisted: true, actionId: "act-1" };
    },
  });
  // Wix is verified, public website is NOT yet verified -> top-level verified must be false AND pending state persisted before & after.
  assert.equal(applied.wixVerified, true);
  assert.equal(applied.verified, false);
  assert.equal(applied.pendingStatePersisted, true);
  assert.equal(persistedCalls.length, 2);
  assert.equal(persistedCalls[0].reg, "BW69XHF");
  assert.equal(persistedCalls[1].pendingState.targetWixVatText, "+VAT");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "+VAT");
});

test("failing to persist pending verification before Wix mutation blocks the update with zero Wix writes", async () => {
  const { query, fetchDetail, input } = mockFinanceWixSetup();
  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  let wixWrites = 0;

  // 1. Throw from Supabase persistence blocks Wix writes.
  await assert.rejects(
    applyVatPreview(input, preview, {
      query,
      request: async () => { wixWrites += 1; return {}; },
      persistPendingState: async () => { throw new Error("Supabase unavailable"); },
    }),
    (error) => error.status === 503 && error.details?.code === "pending_state_persist_failed",
  );
  assert.equal(wixWrites, 0);

  // 2. Unconfirmed / 0-row persistence (persisted: true without actionId or affectedRows, or persisted: false) also blocks Wix writes.
  for (const unconfirmed of [
    { persisted: false, actionId: null, affectedRows: 0 },
    { persisted: true, actionId: null, affectedRows: 0 },
  ]) {
    await assert.rejects(
      applyVatPreview(input, preview, {
        query,
        request: async () => { wixWrites += 1; return {}; },
        persistPendingState: async () => unconfirmed,
      }),
      (error) => error.status === 503 && error.details?.code === "pending_state_persist_failed",
    );
  }
  assert.equal(wixWrites, 0);

  // 3. persistPendingVatPublicVerification returns persisted: false / affectedRows: 0 when update affects 0 rows.
  const zeroRowUpdateSupabase = {
    from() {
      return {
        select() {
          const chain = {
            eq() { return chain; },
            limit() { return { maybeSingle: async () => ({ data: { id: "watch-gone", notes: "" }, error: null }) }; },
          };
          return chain;
        },
        update() {
          return {
            eq() {
              return {
                select() {
                  return { maybeSingle: async () => ({ data: null, error: null }) };
                },
              };
            },
          };
        },
      };
    },
  };
  const zeroUpdateResult = await persistPendingVatPublicVerification(
    "BW69XHF",
    { title: "Ford Transit Connect" },
    { targetWixVatText: "+VAT", dealerVatStatus: "plus_vat", retailPrice: 10495 },
    { getSupabase: () => zeroRowUpdateSupabase },
  );
  assert.equal(zeroUpdateResult.persisted, false);
  assert.equal(zeroUpdateResult.affectedRows, 0);

  // 4. persistPendingVatPublicVerification returns persisted: false / affectedRows: 0 when insert returns no record.
  const zeroRowInsertSupabase = {
    from() {
      return {
        select() {
          const chain = {
            eq() { return chain; },
            limit() { return { maybeSingle: async () => ({ data: null, error: null }) }; },
          };
          return chain;
        },
        insert() {
          return {
            select() {
              return {
                limit() { return { maybeSingle: async () => ({ data: null, error: null }) }; },
              };
            },
          };
        },
      };
    },
  };
  const zeroInsertResult = await persistPendingVatPublicVerification(
    "BW69XHF",
    { title: "Ford Transit Connect" },
    { targetWixVatText: "+VAT", dealerVatStatus: "plus_vat", retailPrice: 10495 },
    { getSupabase: () => zeroRowInsertSupabase },
  );
  assert.equal(zeroInsertResult.persisted, false);
  assert.equal(zeroInsertResult.affectedRows, 0);
});

test("ordinary stock note edits and workflow resets in vansco-watch-action preserve persisted pending VAT verification", async () => {
  const initialNotes = encodeVatPendingVerificationInNotes("Initial note", {
    targetWixVatText: "+VAT",
    dealerVatStatus: "plus_vat",
    wixVatRaw: "N/A",
    retailPrice: 10495,
    monthlyPrice: 221,
    error: "Awaiting live site refresh",
  });
  const storedRow = {
    id: "11111111-1111-4111-8111-111111111111",
    pipeline: "finance",
    registration: "BW69XHF",
    workflow_status: "new",
    match_status: "listed",
    source_status: "available",
    notes: initialNotes,
  };
  let deleteCalls = 0;
  const fakeSupabase = {
    from() {
      return {
        select() {
          const filters = {};
          const chain = {
            eq(k, v) { filters[k] = v; return chain; },
            maybeSingle: async () => {
              const hit = Object.entries(filters).every(([k, v]) => storedRow[k] === v) ? { ...storedRow } : null;
              return { data: hit, error: null };
            },
          };
          return chain;
        },
        update(patch) {
          return {
            eq(_k, id) {
              if (id === storedRow.id) Object.assign(storedRow, patch);
              return {
                select() {
                  return { single: async () => ({ data: { ...storedRow }, error: null }) };
                },
              };
            },
          };
        },
        delete() { deleteCalls += 1; return { eq() { return this; }, select: async () => ({ data: [], error: null }) }; },
      };
    },
  };
  const makeRes = () => ({ statusCode: 0, body: null, headers: {}, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
  const env = { MARKETING_CUSTOMER_DATABASE_API_KEY: "test-key" };

  // 1. Ordinary stock note edit (saving "Spoke with buyer") must preserve pending VAT marker.
  const editRes = makeRes();
  await handleVanscoWatchAction({
    method: "POST",
    headers: { "x-marketing-customer-database-key": "test-key" },
    body: {
      pipeline: "finance",
      workflowStatus: "ignored",
      notes: "Spoke with buyer",
      record: { registration: "BW69XHF", watchActionId: storedRow.id, title: "Ford Transit Connect" },
    },
  }, editRes, { environment: env, getSupabase: () => fakeSupabase });

  assert.equal(editRes.statusCode, 200);
  assert.equal(editRes.body.record.notes, "Spoke with buyer");
  assert.equal(editRes.body.record.vatPublicVerificationPending.targetWixVatText, "+VAT");
  assert.match(storedRow.notes, /Spoke with buyer/);
  assert.match(storedRow.notes, /VAT_PUBLIC_VERIFY_PENDING/);

  // 2. Workflow reset ("new") must NOT delete the row while pending VAT verification is active.
  const resetRes = makeRes();
  await handleVanscoWatchAction({
    method: "POST",
    headers: { "x-marketing-customer-database-key": "test-key" },
    body: {
      pipeline: "finance",
      workflowStatus: "new",
      notes: "Re-opened note",
      record: { registration: "BW69XHF", watchActionId: storedRow.id, title: "Ford Transit Connect" },
    },
  }, resetRes, { environment: env, getSupabase: () => fakeSupabase });

  assert.equal(resetRes.statusCode, 200);
  assert.equal(deleteCalls, 0);
  assert.equal(resetRes.body.record.notes, "Re-opened note");
  assert.equal(resetRes.body.record.vatPublicVerificationPending.targetWixVatText, "+VAT");
  assert.match(storedRow.notes, /VAT_PUBLIC_VERIFY_PENDING/);

  // 3. Lookup failure on workflow reset ("new") MUST fail closed (HTTP 500) and NEVER proceed to deletion.
  for (const lookupFailure of [
    async () => ({ data: null, error: { message: "Database lookup timed out" } }),
    async () => { throw new Error("Network failure during lookup"); },
  ]) {
    let errorPathDeletes = 0;
    const failingLookupSupabase = {
      from() {
        return {
          select() {
            const chain = {
              eq() { return chain; },
              maybeSingle: lookupFailure,
            };
            return chain;
          },
          delete() {
            errorPathDeletes += 1;
            return { eq() { return this; }, select: async () => ({ data: [], error: null }) };
          },
        };
      },
    };
    const errRes = makeRes();
    await handleVanscoWatchAction({
      method: "POST",
      headers: { "x-marketing-customer-database-key": "test-key" },
      body: {
        pipeline: "finance",
        workflowStatus: "new",
        notes: "",
        record: { registration: "BW69XHF", watchActionId: storedRow.id, title: "Ford Transit Connect" },
      },
    }, errRes, { environment: env, getSupabase: () => failingLookupSupabase });

    assert.equal(errRes.statusCode, 500);
    assert.equal(errRes.body.ok, false);
    assert.equal(errorPathDeletes, 0, "Lookup failure must never proceed to deletion");
  }
});

test("verify_public performs zero database writes outside production and updates state only in production", async () => {
  const readyPreview = {
    registration: "BW69XHF",
    changedRecords: 0,
    retailPrice: 10495,
    monthlyPrice: 221,
    dealerVatStatus: "plus_vat",
    wixVatRaw: "+VAT",
    targetWixVatText: "+VAT",
    financeAfter: calculateFinanceIllustrationForVat(10495, "plus_vat"),
    _plan: { vehicle: { title: "Ford Transit Connect" } },
  };

  for (const env of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }, {}]) {
    for (const verified of [true, false]) {
      let dbWrites = 0;
      const result = await runVerifyPublicAction(
        { registration: "BW69XHF", pipeline: "finance", supplierStockId: "s1" },
        {
          environment: env,
          buildPreview: async () => readyPreview,
          verifyPublicWebsite: async () => ({ verified, error: verified ? null : "Stale cache" }),
          clearPendingState: async () => { dbWrites += 1; return { cleared: true }; },
          persistPendingState: async () => { dbWrites += 1; return { persisted: true }; },
          logAction: async () => { dbWrites += 1; },
        },
      );
      assert.equal(result.ok, true);
      assert.equal(result.previewOnly, true);
      assert.equal(result.writesEnabled, false);
      assert.equal(result.verified, verified);
      assert.equal(result.pendingStatePersisted, false);
      assert.equal(dbWrites, 0, `Expected 0 DB writes in VERCEL_ENV=${env.VERCEL_ENV || "unset"} (verified=${verified})`);
    }
  }

  let prodClears = 0;
  let prodLogs = 0;
  const prodVerified = await runVerifyPublicAction(
    { registration: "BW69XHF", pipeline: "finance", supplierStockId: "s1" },
    {
      environment: { VERCEL_ENV: "production" },
      buildPreview: async () => readyPreview,
      verifyPublicWebsite: async () => ({ verified: true }),
      clearPendingState: async () => { prodClears += 1; return { cleared: true }; },
      persistPendingState: async () => { throw new Error("should not persist when verified"); },
      logAction: async () => { prodLogs += 1; },
    },
  );
  assert.equal(prodVerified.verified, true);
  assert.equal(prodVerified.previewOnly, false);
  assert.equal(prodClears, 1);
  assert.equal(prodLogs, 1);

  let prodPersists = 0;
  const prodPending = await runVerifyPublicAction(
    { registration: "BW69XHF", pipeline: "finance", supplierStockId: "s1" },
    {
      environment: { VERCEL_ENV: "production" },
      buildPreview: async () => readyPreview,
      verifyPublicWebsite: async () => ({ verified: false, error: "Still stale" }),
      clearPendingState: async () => { throw new Error("should not clear when unverified"); },
      persistPendingState: async () => { prodPersists += 1; return { persisted: true }; },
      logAction: async () => { throw new Error("should not log completion when unverified"); },
    },
  );
  assert.equal(prodPending.verified, false);
  assert.equal(prodPersists, 1);
});

test("persisted pending public verification in vansco_stock_watch keeps unverified correction open across Stock Watch refresh", async () => {
  // 1. Notes marker round-trip preserves existing human notes.
  const encoded = encodeVatPendingVerificationInNotes("Checked with Stuart", {
    targetWixVatText: "+VAT",
    dealerVatStatus: "plus_vat",
    wixVatRaw: "N/A",
    retailPrice: 10495,
    monthlyPrice: 221,
    error: "Awaiting cache refresh",
  });
  assert.equal(stripVatPendingVerificationMarker(encoded), "Checked with Stuart");
  const parsed = parseVatPendingVerification(encoded);
  assert.equal(parsed.targetWixVatText, "+VAT");
  assert.equal(parsed.retailPrice, 10495);

  // 2. Persist & clear against mock vansco_stock_watch table.
  const actionRows = [
    { id: "watch-1", pipeline: "finance", registration: "BW69XHF", workflow_status: "new", match_status: "listed", source_status: "available", notes: "Checked with Stuart" },
  ];
  const fakeSupabase = {
    from(table) {
      assert.equal(table, "vansco_stock_watch");
      return {
        select() {
          const filters = {};
          const chain = {
            eq(col, val) { filters[col] = val; return chain; },
            limit() {
              const matched = actionRows.filter((row) => Object.entries(filters).every(([k, v]) => row[k] === v));
              return {
                maybeSingle: async () => ({ data: matched[0] || null, error: null }),
                then: (resolve) => resolve({ data: matched, error: null }),
              };
            },
          };
          return chain;
        },
        update(patch) {
          return {
            eq(_col, id) {
              const target = actionRows.find((row) => row.id === id);
              if (target) Object.assign(target, patch);
              return {
                select() {
                  return { maybeSingle: async () => ({ data: target ? { id: target.id } : null, error: null }) };
                },
                then: (resolve) => resolve({ error: null }),
              };
            },
          };
        },
        insert(payload) {
          const row = { id: "watch-new", ...payload };
          actionRows.push(row);
          return {
            select() {
              return {
                limit() {
                  return { maybeSingle: async () => ({ data: row, error: null }) };
                },
              };
            },
          };
        },
      };
    },
  };

  const saved = await persistPendingVatPublicVerification(
    "BW69 XHF",
    { title: "Ford Transit Connect", sourceUrl: "https://www.vansco.co.uk/bw69" },
    { targetWixVatText: "+VAT", dealerVatStatus: "plus_vat", wixVatRaw: "N/A", retailPrice: 10495, monthlyPrice: 221, error: "Still showing N/A" },
    { getSupabase: () => fakeSupabase },
  );
  assert.equal(saved.persisted, true);
  assert.equal(saved.mode, "updated");
  assert.match(actionRows[0].notes, /Checked with Stuart/);
  assert.match(actionRows[0].notes, /VAT_PUBLIC_VERIFY_PENDING/);

  // 3. Simulate a full Stock Watch refresh where Wix ALREADY shows +VAT (matching DealerKit):
  // the persisted stock action record must keep BW69XHF visible in VAT Discrepancies until verified!
  const refreshedRecord = vehicleRecord({
    supplierStockId: "c500e0856b096b3d943d2",
    registration: "BW69XHF",
    title: "Ford Transit Connect",
    retailPrice: 10495,
    cashPrice: 12594,
    cashVatAmount: 2099,
    vatStatus: "plus_vat",
    status: "available",
    isCurrentDealerKitBulkRecord: true,
  }, actionRows[0]);
  assert.equal(refreshedRecord.notes, "Checked with Stuart");
  assert.equal(refreshedRecord.vatPublicVerificationPending.targetWixVatText, "+VAT");

  const liveWixMatching = [{
    registration: "BW69XHF",
    vehicleDescription: "Ford Transit Connect",
    price: 10495,
    vat: "+VAT",
    publishStatus: "PUBLISHED",
  }];
  const stillPending = buildFinanceVatDiscrepancies([refreshedRecord], liveWixMatching, "finance");
  assert.equal(stillPending.length, 1);
  assert.equal(stillPending[0].registration, "BW69XHF");
  assert.equal(stillPending[0].verificationStatus, "pending_public_website");
  assert.equal(stillPending[0].pendingPublicVerification.targetWixVatText, "+VAT");

  // 4. Once public website verification succeeds, clearing the action record removes the discrepancy on refresh while keeping human notes.
  const cleared = await clearPendingVatPublicVerification("BW69XHF", { getSupabase: () => fakeSupabase });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.updatedRows, 1);
  assert.equal(actionRows[0].notes, "Checked with Stuart");

  const postClearRecord = vehicleRecord({
    supplierStockId: "c500e0856b096b3d943d2",
    registration: "BW69XHF",
    title: "Ford Transit Connect",
    retailPrice: 10495,
    cashPrice: 12594,
    cashVatAmount: 2099,
    vatStatus: "plus_vat",
    status: "available",
    isCurrentDealerKitBulkRecord: true,
  }, actionRows[0]);
  assert.equal(postClearRecord.vatPublicVerificationPending, null);
  assert.deepEqual(buildFinanceVatDiscrepancies([postClearRecord], liveWixMatching, "finance"), []);
});

test("timed-out Wix PATCH that actually committed is detected, rolled back, and verified during recovery", async () => {
  const { rows, query, fetchDetail, input } = mockFinanceWixSetup();
  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  let patchCount = 0;

  const request = async (_config, url, options) => {
    patchCount += 1;
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    for (const mod of options.body.patch.fieldModifications) {
      if (mod.action === "REMOVE_FIELD") delete row.data[mod.fieldPath];
      else row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    // Simulate Wix committing the 3rd PATCH (VANFINANCEPAGES) on the server, then timing out on the HTTP response!
    if (patchCount === 3) {
      throw new Error("Wix could not be reached.");
    }
    return {};
  };

  let clearCalls = 0;
  let persistCalls = 0;
  let caught = null;
  try {
    await applyVatPreview(input, preview, {
      query,
      request,
      syncMirror: async () => ({ synced: true }),
      persistPendingState: async () => { persistCalls += 1; return { persisted: true, actionId: "act-1", affectedRows: 1 }; },
      clearPendingState: async () => { clearCalls += 1; return { cleared: true }; },
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.status, 502);
  assert.equal(caught.details.rollbackFullyVerified, true);
  assert.equal(caught.details.pendingStatePreserved, true);
  assert.equal(clearCalls, 0);
  assert.ok(persistCalls >= 1);
  const detailRollback = caught.details.rollback.find((item) => item.collectionId === "VANFINANCEPAGES");
  assert.equal(detailRollback.outcome, "timed_out_commit_reverted_and_verified");
  assert.equal(detailRollback.restored, true);

  // Every collection — including the timed-out VANFINANCEPAGES commit — is verified back to original values!
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "N/A");
  assert.equal(rows.get("FINANCE-CREWVANS").data.vat, "N/A");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 N/A");
});

test("rollback never silently overwrites a concurrent external edit made during failure recovery", async () => {
  const { rows, query, fetchDetail, input } = mockFinanceWixSetup();
  const preview = await buildVatPreview(input, { query, fetchDetail, configuration: {} });
  let patchCount = 0;

  const request = async (_config, url, options) => {
    patchCount += 1;
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    if (patchCount === 3) {
      // Concurrent external edit arrives on VANFINANCE-ALLVANS before rollback starts!
      rows.get("VANFINANCE-ALLVANS").data.vat = "VAT INCLUDED";
      throw new Error("Simulated failure on 3rd collection");
    }
    for (const mod of options.body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    return {};
  };

  let caught = null;
  try {
    await applyVatPreview(input, preview, {
      query,
      request,
      syncMirror: async () => ({ synced: true }),
      persistPendingState: async () => ({ persisted: true, actionId: "act-1", affectedRows: 1 }),
      clearPendingState: async () => { throw new Error("must not clear pending state on failure"); },
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.status, 502);
  assert.equal(caught.details.rollbackFullyVerified, false);
  assert.equal(caught.details.pendingStatePreserved, true);

  const masterRollback = caught.details.rollback.find((item) => item.collectionId === "VANFINANCE-ALLVANS");
  const crewRollback = caught.details.rollback.find((item) => item.collectionId === "FINANCE-CREWVANS");
  const detailRollback = caught.details.rollback.find((item) => item.collectionId === "VANFINANCEPAGES");

  // Concurrent edit on VANFINANCE-ALLVANS was preserved, NOT overwritten!
  assert.equal(masterRollback.outcome, "skipped_concurrent_edit");
  assert.equal(masterRollback.restored, false);
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "VAT INCLUDED");

  // Non-conflicting collections were safely restored / confirmed unchanged.
  assert.equal(crewRollback.outcome, "reverted_and_verified");
  assert.equal(rows.get("FINANCE-CREWVANS").data.vat, "N/A");
  assert.equal(detailRollback.outcome, "unchanged_confirmed");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£10,495 N/A");
});

test("Preview and development environments strictly block live VAT writes", async () => {
  assert.equal(isVatWriteEnvironmentAllowed({ VERCEL_ENV: "preview" }), false);
  assert.equal(isVatWriteEnvironmentAllowed({ VERCEL_ENV: "development" }), false);
  assert.equal(isVatWriteEnvironmentAllowed({}), false);
  assert.equal(isVatWriteEnvironmentAllowed({ VERCEL_ENV: "production" }), true);
  assert.equal(isVatWriteEnvironmentAllowed({ VERCEL_ENV: "production", DEALERKIT_VAT_UPDATE_DISABLED: "true" }), false);

  function mockRes() {
    return {
      statusCode: 0,
      headers: {},
      body: null,
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
  }

  const prevKey = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  const prevEnv = process.env.VERCEL_ENV;
  process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = "test-secret-key";
  try {
    for (const envMode of ["preview", "development", ""]) {
      if (envMode) process.env.VERCEL_ENV = envMode;
      else delete process.env.VERCEL_ENV;

      const res = mockRes();
      await handler({
        method: "POST",
        headers: { "x-marketing-customer-database-key": "test-secret-key" },
        body: {
          action: "apply",
          pipeline: "finance",
          registration: "BW69XHF",
          supplierStockId: "s1",
          fingerprint: "a".repeat(64),
          confirmRegistration: "BW69XHF",
        },
      }, res);
      assert.equal(res.statusCode, 409, `Expected 409 in VERCEL_ENV=${envMode || "unset"}`);
      assert.equal(res.body.details?.previewOnly, true);
      assert.match(res.body.message, /read-only|production deployment/i);
    }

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
    if (prevEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevEnv;
  }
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
          const query = {
            eq: () => query,
            in(column, values) {
              if (column === "id") updated.push({ ids: values, patch });
              return query;
            },
            select: async () => ({
              data: [{ id: 101, title: "BW69XHF", is_active: true, ...patch }],
              error: null,
            }),
          };
          return query;
        },
      };
    },
  };

  const result = await syncFinanceMirrorVat("BW69 XHF", { vat: "+VAT", salePrice: "FROM £221 P/M" }, { getSupabase: () => fakeSupabase });
  assert.deepEqual(result, { synced: true, updatedRows: 1 });
  assert.deepEqual(updated, [{ ids: [101], patch: { vat: "+VAT", salePrice: "FROM £221 P/M" } }]);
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

test("post-build Stock Watch wires VAT Discrepancies strictly in Finance Vans with preview, hold, and public verification controls", () => {
  const pageSource = fs.readFileSync(new URL("../pages/VanscoStockWatchPage.jsx", import.meta.url), "utf8");
  const cardSource = fs.readFileSync(new URL("../components/StockWatchVatCard.jsx", import.meta.url), "utf8");

  assert.match(pageSource, /DEALERKIT_VAT_WATCH_UI/);
  assert.match(pageSource, /pipeline === "finance" \? \[\{ value: "vat_discrepancy", label: "VAT Discrepancies" \}\] : \[\]/);
  assert.match(pageSource, /selectedPipeline === "finance" \? buildFinanceVatDiscrepancies\(/);
  assert.match(pageSource, /selectedPipeline === "finance" \? <SummaryCard label="VAT Discrepancies"/);
  assert.match(pageSource, /record\.displayStatus === "vat_discrepancy" \? <StockWatchVatCard/);

  assert.match(cardSource, /Update VAT/);
  assert.match(cardSource, /Confirm Update VAT/);
  assert.match(cardSource, /Re-check live website & calculator/);
  assert.match(cardSource, /reconcile_vat_with_verified_dealerkit_basis/);
  assert.match(cardSource, /preview\.previewOnly/);
  assert.match(cardSource, /ambiguous or conflicting net\/gross price basis/i);
  assert.match(cardSource, /pipeline: "finance"/);

  assert.deepEqual(VAT_FINANCE_CANONICAL, ["VANFINANCE-ALLVANS", "VANFINANCEPAGES"]);
});
