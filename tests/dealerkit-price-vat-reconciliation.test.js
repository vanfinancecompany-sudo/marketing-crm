import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  FINANCE_PRICE_VAT_ALLOWED_PATCH_FIELDS,
  buildFinancePriceDifferences,
  buildFinancePriceVatDiscrepancies,
  buildFinancePriceVatFieldPatch,
  buildFinanceVatDiscrepancies,
  classifyFinancePriceVatScenario,
  encodeVatPendingVerificationInNotes,
  parseVatPendingVerification,
  verifyDealerKitVatPriceBasis,
} from "../lib/dealerKitVatWatch.js";
import { calculateVfcAdvertisedMonthly } from "../lib/vfcFinancePriceMatrix.mjs";
import {
  RENT2BUY_ALLOWED_PATCH_FIELDS,
  buildRent2BuyMatrixBandsPreview,
  buildRent2BuyMatrixFieldPatch,
  buildRent2BuyPriceDifferences,
  encodeRent2BuyPendingVerificationInNotes,
  inferPublishedRent2BuyUnderlyingRetail,
  inspectRent2BuyPriceDifferences,
  isWixStatusReservedOrHeld,
  parseRent2BuyPendingVerification,
  parseStrictVehicleMileage,
  stripRent2BuyPendingVerificationMarker,
} from "../lib/dealerKitRent2BuyPriceWatch.js";
import {
  applyVatPreview,
  buildVatPreview,
  runVerifyPublicAction,
  syncFinanceMirrorVat,
  verifyPostFinanceRent2BuyCalculators,
} from "../api/dealerkit-vat-update.js";
import {
  applyRent2BuyPricePreview,
  buildRent2BuyPricePreview,
  clearPendingRent2BuyPublicVerification,
  isRent2BuyWriteEnvironmentAllowed,
  persistPendingRent2BuyPublicVerification,
  runRent2BuyVerifyPublicAction,
  syncRent2BuyMirrorPricing,
  verifyLivePublicRent2BuyCalculator,
  verifyPublicRent2BuyWebsites,
} from "../api/dealerkit-rent2buy-price-update.js";
import { loadStockWatchComparisonInputs } from "../api/_dealerkit-stock-watch-comparison.js";
import { buildDealerKitComparison, safePriceDifference, safeRent2BuyPriceDifference } from "../api/dealerkit-stock-comparison.js";
import { handleVanscoWatchAction } from "../api/vansco-watch-action.js";
import { vehicleRecord } from "../api/dealerkit-stock-watch-list.js";
import { buildStockWatchMonitorIssues } from "../api/_stock-watch-monitor.js";
import { calculatePublishedRent2BuyPricing } from "../lib/dealerKitPublishedPrice.js";
import { rent2BuyInitialRentalLadder } from "../lib/rent2BuyFlexiblePricing.mjs";

function mockFinanceSetup({
  registration = "BJ72PLF",
  dealerRetail = 11995,
  dealerCashPrice = 14394,
  dealerCashVatAmount = 2399,
  dealerVatStatus = "plus_vat",
  wixPrice = "£12,795",
  wixVat = "N/A",
  wixSalePrice = "FROM £269 P/M",
  wixWasPriceVat = "£13,495 N/A",
  detailPriceVat = "£12,795 N/A",
  detailMthPrice = "£269",
  detailWasPriceVat = "£13,495 N/A",
} = {}) {
  const rows = new Map([
    ["VANFINANCE-ALLVANS", {
      id: "fin-master-1",
      data: {
        _publishStatus: "PUBLISHED",
        title: registration,
        vanDescription: "Ford Transit Custom 2.0 280 EcoBlue Leader",
        price: wixPrice,
        vat: wixVat,
        salePrice: wixSalePrice,
        wasPriceVat: wixWasPriceVat,
        picture: "wix:image://v1/untouched.jpg",
      },
    }],
    ["FINANCE-CREWVANS", {
      id: "fin-crew-1",
      data: {
        _publishStatus: "PUBLISHED",
        title: registration,
        price: wixPrice,
        vat: wixVat,
        salePrice: wixSalePrice,
      },
    }],
    ["VANFINANCEPAGES", {
      id: "fin-detail-1",
      data: {
        _publishStatus: "PUBLISHED",
        title: registration,
        priceVat: detailPriceVat,
        mthPrice: detailMthPrice,
        wasPriceVat: detailWasPriceVat,
        descriptionLine: "Original Finance description",
        mainImages: ["wix:image://v1/gallery.jpg"],
      },
    }],
  ]);

  const query = async (_config, collectionId, reg) => {
    const row = rows.get(collectionId);
    return row && row.data.title === reg ? [{ id: row.id, data: { ...row.data } }] : [];
  };

  const fetchDetail = async () => ({
    supplierStockId: `dk-${registration}`,
    registration,
    title: "Ford Transit Custom 2.0 280 EcoBlue Leader",
    status: "available",
    retailPrice: dealerRetail,
    cashPrice: dealerCashPrice,
    cashVatAmount: dealerCashVatAmount,
    vatStatus: dealerVatStatus,
    sourceVatStatus: dealerVatStatus === "plus_vat" ? "Ex VAT" : "No VAT",
  });

  return { rows, query, fetchDetail, input: { pipeline: "finance", registration, supplierStockId: `dk-${registration}` } };
}

function mockRent2BuySetup({
  registration = "CA20PVL",
  dealerRetail = 9795,
  dealerCashPrice = 11754,
  dealerCashVatAmount = 1959,
  dealerVatStatus = "plus_vat",
  year = 2020,
  mileage = 63590,
  wixMth = "£390 PM",
  wixWeekly = "x36",
  wixInitial = "INITIAL RENTAL £1,460 +VAT",
  wixNumeric = 390,
  detailMonthly = "£390 +Vat (£468 INC VAT)",
  detailInitial = "£1,460 +Vat (£1,752 INC VAT)",
  detailMonths = "36X MONTHLY PAYMENTS",
  detailWeeklyPrice = "£390 P/M",
} = {}) {
  const rows = new Map([
    ["ALLRENT2BUYVANS", {
      id: "r2b-master-1",
      data: {
        _publishStatus: "PUBLISHED",
        title: registration,
        mitsubishiL200Barbarian: "Citroen Berlingo Enterprise",
        mth: wixMth,
        weekly: wixWeekly,
        monthlyPriceNumeric: wixNumeric,
        initialRental2250Vat: wixInitial,
        picture: "wix:image://v1/r2b-unchanged.jpg",
      },
    }],
    ["CREWVANS", {
      id: "r2b-crew-1",
      data: {
        _publishStatus: "PUBLISHED",
        title: registration,
        mth: wixMth,
        weekly: wixWeekly,
        initialRental2385Vat: wixInitial,
      },
    }],
    ["VANPAGES", {
      id: "r2b-detail-1",
      data: {
        _publishStatus: "PUBLISHED",
        title: registration,
        titleText: "Citroen Berlingo Enterprise",
        intialRentalCharge: detailInitial,
        numberOfMonths: detailMonths,
        monthlyPayments: detailMonthly,
        weeklyPrice: detailWeeklyPrice,
        descriptionText: "Untouched Rent2Buy description",
        mediaGallery: ["wix:image://v1/r2b-gallery.jpg"],
      },
    }],
  ]);

  const query = async (_config, collectionId, reg) => {
    const row = rows.get(collectionId);
    return row && row.data.title === reg ? [{ id: row.id, data: { ...row.data } }] : [];
  };

  const fetchDetail = async () => ({
    supplierStockId: `dk-${registration}`,
    registration,
    title: "Citroen Berlingo Enterprise",
    status: "available",
    retailPrice: dealerRetail,
    cashPrice: dealerCashPrice,
    cashVatAmount: dealerCashVatAmount,
    vatStatus: dealerVatStatus,
    sourceVatStatus: dealerVatStatus === "plus_vat" ? "Ex VAT" : "No VAT",
    year,
    mileage,
  });

  return { rows, query, fetchDetail, input: { pipeline: "rent2buy", registration, supplierStockId: `dk-${registration}` } };
}

function mockPublicRent2BuyFetch({
  vfcMonthly,
  vfcInitial,
  vfcTerm,
  r2bMonthly,
  r2bInitial,
  r2bTerm,
  vfcCalcMonthly = vfcMonthly,
  vfcCalcInitial = vfcInitial,
  vfcCalcTerm = vfcTerm,
  r2bCalcMonthly = r2bMonthly,
  r2bCalcInitial = r2bInitial,
  r2bCalcTerm = r2bTerm,
  vfcCalcStatus = 200,
  r2bCalcStatus = 200,
  ladderRetail = 9795,
}) {
  return async (url, options = {}) => {
    const urlText = String(url);
    const isVfc = urlText.includes("vanfinancecompany.co.uk");
    if (urlText.includes("/api/rent2buy-quote-preview")) {
      const status = isVfc ? vfcCalcStatus : r2bCalcStatus;
      if (status !== 200) {
        return { ok: false, status, json: async () => ({ ok: false, error: `HTTP ${status}` }) };
      }
      const body = options?.body ? JSON.parse(options.body) : {};
      const m = isVfc ? vfcCalcMonthly : r2bCalcMonthly;
      const init = isVfc ? vfcCalcInitial : r2bCalcInitial;
      const term = isVfc ? Number(String(vfcCalcTerm).replace(/[^0-9]/g, "")) : Number(String(r2bCalcTerm).replace(/[^0-9]/g, ""));
      if (body.action === "choices") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            minimumInitialExVat: init,
            initialRentalOptionsExVat: rent2BuyInitialRentalLadder(ladderRetail),
            allowedMileageTerms: [
              { milesPerMonth: 1000, termMonths: term === 48 ? [36, 48] : [36] },
              { milesPerMonth: 1500, termMonths: [36] },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          quote: {
            pricingMode: "matrix",
            monthlyExVat: m,
            monthlyIncVat: Number((m * 1.2).toFixed(2)),
            initialExVat: init,
            initialIncVat: Number((init * 1.2).toFixed(2)),
            termMonths: term,
            milesPerMonth: body?.selection?.milesPerMonth || 1000,
            sourceRevision: "rev-live-test",
          },
        }),
      };
    }
    const m = isVfc ? vfcMonthly : r2bMonthly;
    const init = isVfc ? vfcInitial : r2bInitial;
    const term = isVfc ? vfcTerm : r2bTerm;
    const html = `<html><body>\\"monthlyValue\\":${m},\\"initialRentalValue\\":${init},\\"term\\":\\"${term}\\"</body></html>`;
    return { ok: true, status: 200, text: async () => html };
  };
}

test("Finance price comparison no longer suppresses retail differences when VAT classifications differ", () => {
  const bj72Dealer = {
    supplierStockId: "dk-bj72",
    registration: "BJ72PLF",
    title: "Ford Transit Custom",
    advertisedPrice: 11995,
    retailPrice: 11995,
    cashPrice: 14394,
    cashVatAmount: 2399,
    vatStatus: "plus_vat",
    sourceVatStatus: "Ex VAT",
    status: "available",
    isCurrentlyOnVansco: true,
  };
  const bj72Wix = {
    registration: "BJ72PLF",
    price: 12795,
    vat: "N/A",
    publishStatus: "PUBLISHED",
  };
  const sf70Dealer = {
    supplierStockId: "dk-sf70",
    registration: "SF70TNO",
    title: "Ford Ranger Wildtrak",
    advertisedPrice: 18495,
    retailPrice: 18495,
    cashPrice: 18495,
    cashVatAmount: 0,
    vatStatus: "no_vat",
    sourceVatStatus: "No VAT",
    status: "available",
    isCurrentlyOnVansco: true,
  };
  const sf70Wix = {
    registration: "SF70TNO",
    price: 18495,
    vat: "+VAT",
    publishStatus: "PUBLISHED",
  };
  const priceOnlyDealer = {
    supplierStockId: "dk-ab23",
    registration: "AB23CDE",
    title: "Renault Trafic",
    advertisedPrice: 13495,
    retailPrice: 13495,
    cashPrice: 16194,
    cashVatAmount: 2699,
    vatStatus: "plus_vat",
    status: "available",
    isCurrentlyOnVansco: true,
  };
  const priceOnlyWix = {
    registration: "AB23CDE",
    price: 13995,
    vat: "+VAT",
    publishStatus: "PUBLISHED",
  };

  const all = buildFinancePriceVatDiscrepancies([bj72Dealer, sf70Dealer, priceOnlyDealer], [bj72Wix, sf70Wix, priceOnlyWix], "finance");
  assert.equal(all.length, 3);
  assert.equal(all.find((r) => r.registration === "BJ72PLF").reconciliationMode, "combined_price_and_vat");
  assert.equal(all.find((r) => r.registration === "SF70TNO").reconciliationMode, "vat_only");
  assert.equal(all.find((r) => r.registration === "AB23CDE").reconciliationMode, "price_only");

  const priceDiffs = buildFinancePriceDifferences([bj72Dealer, sf70Dealer, priceOnlyDealer], [bj72Wix, sf70Wix, priceOnlyWix], "finance");
  assert.deepEqual(priceDiffs.map((r) => r.registration).sort(), ["AB23CDE", "BJ72PLF"]);
  assert.equal(priceDiffs.find((r) => r.registration === "BJ72PLF").priceDelta, -800);

  const vatDiffs = buildFinanceVatDiscrepancies([bj72Dealer, sf70Dealer, priceOnlyDealer], [bj72Wix, sf70Wix, priceOnlyWix], "finance");
  assert.deepEqual(vatDiffs.map((r) => r.registration).sort(), ["BJ72PLF", "SF70TNO"]);

  // dealerkit-stock-comparison.js safePriceDifference also flags BJ72PLF despite VAT disagreement!
  const cmpDiff = safePriceDifference(bj72Dealer, { price: 12795, vat: "N/A" });
  assert.ok(cmpDiff);
  assert.equal(cmpDiff.difference, 800);
  assert.equal(cmpDiff.combinedPriceAndVat, true);
  assert.equal(cmpDiff.reconciliationMode, "combined_price_and_vat");

  const fullComparison = buildDealerKitComparison({
    snapshot: { complete: true, vehicleCount: 1, vehicles: [{ ...bj72Dealer, vehicleType: "LCV" }] },
    financeRows: [{ title: "Ford Transit Custom BJ72 PLF", price: 12795, vat: "N/A" }],
    rentRows: [],
  });
  assert.equal(fullComparison.finance.priceDifferences, 1);
  assert.equal(fullComparison.finance.combinedPriceVatDifferences, 1);
});

test("Finance price reductions preserve wasPriceVat, price increases clear wasPriceVat, and cross-VAT combined updates clear stale wasPriceVat", () => {
  // 1. Same-VAT reduction preserves/sets wasPriceVat with target VAT suffix.
  const reduction = buildFinancePriceVatFieldPatch("VANFINANCE-ALLVANS", {
    price: "£13,995",
    vat: "+VAT",
    salePrice: "FROM £294 P/M",
    wasPriceVat: "",
  }, { dealerVatStatus: "plus_vat", targetRetailPrice: 13495, currentWixVatStatus: "plus_vat", mode: "price_only" });
  assert.equal(reduction.fields.price, "£13,495");
  assert.equal(reduction.fields.wasPriceVat, "£13,995 +VAT");
  assert.equal(reduction.fields.salePrice, "FROM £284 P/M");

  // 2. Same-VAT increase clears stale wasPriceVat.
  const increase = buildFinancePriceVatFieldPatch("VANFINANCE-ALLVANS", {
    price: "£13,495",
    vat: "+VAT",
    salePrice: "FROM £284 P/M",
    wasPriceVat: "£13,995 +VAT",
  }, { dealerVatStatus: "plus_vat", targetRetailPrice: 13995, currentWixVatStatus: "plus_vat", mode: "price_only" });
  assert.equal(increase.fields.price, "£13,995");
  assert.equal(increase.fields.wasPriceVat, "");

  // 3. price_only blocks if VAT status disagrees.
  const blockedPriceOnly = buildFinancePriceVatFieldPatch("VANFINANCE-ALLVANS", {
    price: "£12,795",
    vat: "N/A",
    salePrice: "FROM £269 P/M",
  }, { dealerVatStatus: "plus_vat", targetRetailPrice: 11995, currentWixVatStatus: "no_vat", mode: "price_only" });
  assert.match(blockedPriceOnly.error, /Update Price & VAT/i);

  // 4. Combined price + VAT clears misleading cross-VAT wasPriceVat and updates price, vat, and salePrice only.
  const combined = buildFinancePriceVatFieldPatch("VANFINANCE-ALLVANS", {
    price: "£12,795",
    vat: "N/A",
    salePrice: "FROM £269 P/M",
    wasPriceVat: "£13,495 N/A",
    picture: "wix:image://v1/keep.jpg",
  }, { dealerVatStatus: "plus_vat", targetRetailPrice: 11995, currentWixVatStatus: "no_vat", mode: "combined_price_and_vat" });
  assert.equal(combined.fields.price, "£11,995");
  assert.equal(combined.fields.vat, "+VAT");
  assert.equal(combined.fields.salePrice, "FROM £252 P/M");
  assert.equal(combined.fields.wasPriceVat, "");
  for (const key of Object.keys(combined.fields)) {
    assert.ok(FINANCE_PRICE_VAT_ALLOWED_PATCH_FIELDS.has(key));
  }
});

test("Combined Finance Price & VAT end-to-end preview, apply, mirror sync, and post-sync reconciliation (BJ72PLF)", async () => {
  const { rows, query, fetchDetail, input } = mockFinanceSetup();

  // VAT-only preview stays blocked when retail price differs!
  const vatOnlyPreview = await buildVatPreview({ ...input, mode: "vat_only" }, { query, fetchDetail, configuration: {} });
  assert.equal(vatOnlyPreview.priceBasis.ok, false);
  assert.equal(vatOnlyPreview.canApply, false);

  // Price-only preview stays blocked when VAT differs!
  const priceOnlyPreview = await buildVatPreview({ ...input, mode: "price_only" }, { query, fetchDetail, configuration: {} });
  assert.equal(priceOnlyPreview.priceBasis.ok, false);
  assert.ok(priceOnlyPreview.priceBasis.blockers.some((b) => b.code === "vat_mismatch_requires_combined_update"));

  // Combined preview succeeds with all required Finance figures!
  const combinedPreview = await buildVatPreview({ ...input, mode: "combined_price_and_vat" }, { query, fetchDetail, configuration: {} });
  assert.equal(combinedPreview.priceBasis.ok, true);
  assert.equal(combinedPreview.canApply, true);
  assert.equal(combinedPreview.currentRetailPrice, 12795);
  assert.equal(combinedPreview.retailPrice, 11995);
  assert.equal(combinedPreview.priceDelta, -800);
  assert.equal(combinedPreview.targetWixVatText, "+VAT");
  assert.equal(combinedPreview.financeAfter.vatAmount, 2399);
  assert.equal(combinedPreview.financeAfter.cashPrice, 14394);
  assert.equal(combinedPreview.financeAfter.defaultDeposit, 2399);
  assert.equal(combinedPreview.financeAfter.monthlyRounded, 252);
  assert.equal(combinedPreview.changedRecords, 3);

  const request = async (_config, url, options) => {
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    for (const mod of options.body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    return {};
  };

  const mirrorCalls = [];
  const applied = await applyVatPreview({ ...input, mode: "combined_price_and_vat" }, combinedPreview, {
    query,
    request,
    persistPendingState: async () => ({ persisted: true, actionId: "fin-act-1", affectedRows: 1 }),
    clearPendingState: async () => ({ cleared: true, updatedRows: 1 }),
    syncMirror: async (reg, patch) => { mirrorCalls.push({ reg, patch }); return { synced: true, updatedRows: 1 }; },
    verifyPublicWebsite: async () => ({ verified: true, calculatorVatMatched: true }),
  });

  assert.equal(applied.wixVerified, true);
  assert.equal(applied.verified, true);
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.price, "£11,995");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.vat, "+VAT");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.salePrice, "FROM £252 P/M");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.wasPriceVat, "");
  assert.equal(rows.get("VANFINANCE-ALLVANS").data.picture, "wix:image://v1/untouched.jpg");
  assert.equal(rows.get("VANFINANCEPAGES").data.priceVat, "£11,995 +VAT");
  assert.equal(rows.get("VANFINANCEPAGES").data.mthPrice, "£252");
  assert.deepEqual(mirrorCalls, [{ reg: "BJ72PLF", patch: { price: 11995, vat: "+VAT", salePrice: "FROM £252 P/M" } }]);

  // Subsequent sync from updated Wix shows 0 price or VAT discrepancies!
  const postSync = buildFinancePriceVatDiscrepancies(
    [{ ...(await fetchDetail()), isCurrentlyOnVansco: true }],
    [{ registration: "BJ72PLF", price: 11995, vat: "+VAT", publishStatus: "PUBLISHED" }],
    "finance",
  );
  assert.equal(postSync.length, 0);
});

test("Combined Finance Price & VAT still blocks missing or contradictory DealerKit net/gross data at penny level", () => {
  const missingCash = verifyDealerKitVatPriceBasis({
    retailPrice: 11995,
    vatStatus: "plus_vat",
    cashVatAmount: 2399,
  }, 12795, "no_vat", { allowPriceChange: true });
  assert.equal(missingCash.ok, false);
  assert.ok(missingCash.blockers.some((b) => b.code === "dealerkit_net_gross_evidence_missing"));

  const pennyDrift = verifyDealerKitVatPriceBasis({
    retailPrice: 11995,
    cashPrice: 14394.02,
    cashVatAmount: 2399,
    vatStatus: "plus_vat",
  }, 12795, "no_vat", { allowPriceChange: true });
  assert.equal(pennyDrift.ok, false);
  assert.ok(pennyDrift.blockers.some((b) => b.code === "dealerkit_net_gross_mismatch"));

  const doubleVatInsideDealerKit = verifyDealerKitVatPriceBasis({
    retailPrice: 11995,
    cashPrice: 11995,
    cashVatAmount: 2399,
    vatStatus: "plus_vat",
  }, 12795, "no_vat", { allowPriceChange: true });
  assert.equal(doubleVatInsideDealerKit.ok, false);
  assert.ok(doubleVatInsideDealerKit.blockers.some((b) => b.code === "dealerkit_gross_equals_advertised"));
});

test("Rent2Buy price comparison computes underlying retail vs DealerKit retail, protects specials, and flags Rent2Buy-only unmatched records", () => {
  const dealerRecords = [
    // Normal vehicle whose retail dropped £9,995 -> £9,795 (£390 -> £380/mo)
    { supplierStockId: "dk-ca20", registration: "CA20PVL", title: "Citroen Berlingo", advertisedPrice: 9795, retailPrice: 9795, cashPrice: 11754, cashVatAmount: 1959, vatStatus: "plus_vat", year: 2020, mileage: 63590, status: "available", isCurrentlyOnVansco: true },
    // Protected legacy special (MUST NEVER appear in discrepancies!)
    { supplierStockId: "dk-fv74", registration: "FV74BBJ", title: "Ford Transit Custom", advertisedPrice: 14495, retailPrice: 14495, cashPrice: 17394, cashVatAmount: 2899, vatStatus: "plus_vat", year: 2024, mileage: 46251, status: "available", isCurrentlyOnVansco: true },
    // Approved manual special (MUST NEVER appear in discrepancies!)
    { supplierStockId: "dk-man1", registration: "AB24MAN", title: "Vauxhall Vivaro", advertisedPrice: 15000, retailPrice: 15000, cashPrice: 18000, cashVatAmount: 3000, vatStatus: "plus_vat", year: 2024, mileage: 15000, status: "available", isCurrentlyOnVansco: true },
    // Legacy pre-Felix unrounded vehicle (DY71YCP: £487/m, £1,461 init)
    { supplierStockId: "dk-dy71", registration: "DY71YCP", title: "Peugeot Partner", advertisedPrice: 9995, retailPrice: 9995, cashPrice: 11994, cashVatAmount: 1999, vatStatus: "plus_vat", year: 2021, mileage: 92000, status: "available", isCurrentlyOnVansco: true },
    // Reserved vehicle (MUST be excluded from active price differences)
    { supplierStockId: "dk-lf19", registration: "LF19YVL", title: "Ford Transit", advertisedPrice: 7695, retailPrice: 7695, cashPrice: 9234, cashVatAmount: 1539, vatStatus: "plus_vat", year: 2019, mileage: 75000, status: "reserved", sourceStatus: "Reserved", isCurrentlyOnVansco: true },
  ];
  const wixListings = [
    { registration: "CA20PVL", monthly: 390, initialRental: 1460, termMonths: 36, publishStatus: "PUBLISHED" },
    { registration: "FV74BBJ", monthly: 545, initialRental: 2000, termMonths: 48, publishStatus: "PUBLISHED" },
    { registration: "AB24MAN", monthly: 499, initialRental: 1500, termMonths: 48, publishStatus: "PUBLISHED" },
    { registration: "DY71YCP", monthly: 487, initialRental: 1461, termMonths: 36, publishStatus: "PUBLISHED" },
    { registration: "LF19YVL", monthly: 280, initialRental: 1140, termMonths: 36, publishStatus: "PUBLISHED" },
    // Two Rent2Buy-only vehicles absent from DealerKit!
    { registration: "EK22LOD", monthly: 389, initialRental: 1167, termMonths: 36, publishStatus: "PUBLISHED" },
    { registration: "NX73VPZ", monthly: 658, initialRental: 1974, termMonths: 36, publishStatus: "PUBLISHED" },
  ];

  const inspection = inspectRent2BuyPriceDifferences(dealerRecords, wixListings, {
    pipeline: "rent2buy",
    activeManualSpecials: [{ registration: "AB24MAN", monthly_ex_vat: 499, enabled: true }],
    financeListings: [{ registration: "CA20PVL", price: 9995 }],
    currentYear: 2026,
  });

  assert.deepEqual(inspection.protectedSpecials.map((s) => s.registration).sort(), ["AB24MAN", "FV74BBJ"]);
  assert.deepEqual(inspection.ambiguousRecords.map((a) => a.registration).sort(), ["EK22LOD", "NX73VPZ"]);
  assert.deepEqual(inspection.discrepancies.map((d) => d.registration).sort(), ["CA20PVL", "DY71YCP"]);

  const ca20 = inspection.discrepancies.find((d) => d.registration === "CA20PVL");
  assert.equal(ca20.existingUnderlyingRetailPrice, 9995);
  assert.equal(ca20.dealerRetailPrice, 9795);
  assert.equal(ca20.retailPriceDelta, -200);
  assert.equal(ca20.retailPriceDirection, "reduction");
  assert.equal(ca20.currentMonthlyExVat, 390);
  assert.equal(ca20.proposedMonthlyExVat, 380);
  assert.equal(ca20.proposedInitialExVat, 1430);
  assert.equal(ca20.proposedTermMonths, 36);

  const dy71 = inspection.discrepancies.find((d) => d.registration === "DY71YCP");
  assert.equal(dy71.legacyPreMatrix, true);
  assert.equal(dy71.proposedMonthlyExVat, 390);
  assert.equal(dy71.proposedInitialExVat, 1460);

  // Never compares retail price against monthly rental (£9,795 vs £390 would be £9,405 — must be -£200 retail!)
  assert.ok(Math.abs(ca20.retailPriceDelta) < 1000);
});

test("Rent2Buy controlled price update protects legacy & manual specials and fails closed on manual special DB errors", async () => {
  const { query, fetchDetail } = mockRent2BuySetup({ registration: "FV74BBJ", dealerRetail: 14495, dealerCashPrice: 17394, dealerCashVatAmount: 2899, year: 2024, mileage: 46251 });
  const legacyPreview = await buildRent2BuyPricePreview(
    { pipeline: "rent2buy", registration: "FV74BBJ", supplierStockId: "dk-FV74BBJ" },
    { query, fetchDetail, configuration: {}, loadManualSpecial: async () => null, currentYear: 2026 },
  );
  assert.equal(legacyPreview.canApply, false);
  assert.equal(legacyPreview.protectedSpecial.source, "protected_legacy");
  await assert.rejects(
    applyRent2BuyPricePreview({ registration: "FV74BBJ" }, legacyPreview, { query }),
    (err) => err.status === 409 && err.details?.code === "protected_special_deal",
  );

  // Active manual special also blocked!
  const manualSetup = mockRent2BuySetup({ registration: "AB24MAN" });
  const manualPreview = await buildRent2BuyPricePreview(
    manualSetup.input,
    {
      query: manualSetup.query,
      fetchDetail: manualSetup.fetchDetail,
      configuration: {},
      loadManualSpecial: async () => ({ registration: "AB24MAN", monthly_ex_vat: 499, enabled: true }),
      currentYear: 2026,
    },
  );
  assert.equal(manualPreview.canApply, false);
  assert.equal(manualPreview.protectedSpecial.source, "approved_manual_special");

  // Unreachable manual special DB fails closed HTTP 503!
  await assert.rejects(
    buildRent2BuyPricePreview(manualSetup.input, {
      query: manualSetup.query,
      fetchDetail: manualSetup.fetchDetail,
      configuration: {},
      getSupabase: () => ({
        from: () => ({
          select: () => ({
            eq() { return this; },
            limit() { return { maybeSingle: async () => ({ data: null, error: { message: "DB connection lost" } }) }; },
          }),
        }),
      }),
    }),
    (err) => err.status === 503 && err.details?.code === "manual_special_lookup_failed",
  );
});

test("Rent2Buy apply persists pending state before Wix writes, updates ALL 10 collections + monthlyPriceNumeric + CRM mirror, and verifies BOTH public websites", async () => {
  const { rows, query, fetchDetail, input } = mockRent2BuySetup();
  const preview = await buildRent2BuyPricePreview(input, {
    query,
    fetchDetail,
    configuration: {},
    loadManualSpecial: async () => null,
    currentYear: 2026,
  });
  assert.equal(preview.canApply, true);
  assert.equal(preview.proposedMonthlyExVat, 380);
  assert.equal(preview.proposedInitialExVat, 1430);
  assert.equal(preview.proposedTermMonths, 36);
  assert.equal(preview.changedRecords, 3);
  assert.equal(preview.matrixPreview.mileageBands.length, 4);
  assert.equal(preview.matrixPreview.initialRentalOptionsExVat.length, 4);

  const eventOrder = [];
  const request = async (_config, url, options) => {
    eventOrder.push("wix_patch");
    const row = [...rows.values()].find((item) => url.endsWith(item.id));
    for (const mod of options.body.patch.fieldModifications) {
      assert.ok(RENT2BUY_ALLOWED_PATCH_FIELDS.has(mod.fieldPath));
      row.data[mod.fieldPath] = mod.setFieldOptions.value;
    }
    return {};
  };

  const mirrorCalls = [];
  const applied = await applyRent2BuyPricePreview(input, preview, {
    query,
    request,
    persistPendingState: async () => { eventOrder.push("persist_pending"); return { persisted: true, actionId: "r2b-act-1", affectedRows: 1 }; },
    clearPendingState: async () => { eventOrder.push("clear_pending"); return { cleared: true, updatedRows: 1 }; },
    syncMirror: async (reg, patch) => { mirrorCalls.push({ reg, patch }); return { synced: true, updatedRows: 1 }; },
    publicFetch: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "36 MTHS",
      r2bMonthly: 380, r2bInitial: 1430, r2bTerm: "36 MTHS",
    }),
  });

  assert.equal(eventOrder[0], "persist_pending");
  assert.equal(eventOrder.at(-1), "clear_pending");
  assert.equal(applied.wixVerified, true);
  assert.equal(applied.verified, true);
  assert.equal(applied.publicWebsiteVerification.vfcVerified, true);
  assert.equal(applied.publicWebsiteVerification.standaloneVerified, true);
  assert.equal(applied.publicWebsiteVerification.calculatorConsistent, true);
  assert.equal(rows.get("ALLRENT2BUYVANS").data.mth, "£380 PM");
  assert.equal(rows.get("ALLRENT2BUYVANS").data.monthlyPriceNumeric, 380);
  assert.equal(rows.get("ALLRENT2BUYVANS").data.initialRental2250Vat, "INITIAL RENTAL £1,430 +VAT");
  assert.equal(rows.get("ALLRENT2BUYVANS").data.picture, "wix:image://v1/r2b-unchanged.jpg");
  assert.equal(rows.get("CREWVANS").data.initialRental2385Vat, "INITIAL RENTAL £1,430 +VAT");
  assert.equal(rows.get("VANPAGES").data.monthlyPayments, "£380 +Vat (£456 INC VAT)");
  assert.equal(rows.get("VANPAGES").data.intialRentalCharge, "£1,430 +Vat (£1,716 INC VAT)");
  assert.equal(rows.get("VANPAGES").data.descriptionText, "Untouched Rent2Buy description");
  assert.deepEqual(mirrorCalls, [{ reg: "CA20PVL", patch: { monthly: "£380 PM", week: "x36", initialRental: "INITIAL RENTAL £1,430 +VAT" } }]);

  // Subsequent Rent2Buy sync produces 0 discrepancies!
  const postSync = buildRent2BuyPriceDifferences(
    [{ ...(await fetchDetail()), isCurrentlyOnVansco: true }],
    [{ registration: "CA20PVL", monthly: 380, initialRental: 1430, termMonths: 36, publishStatus: "PUBLISHED" }],
    { pipeline: "rent2buy", currentYear: 2026 },
  );
  assert.equal(postSync.length, 0);
});

test("Rent2Buy dual-website verification keeps discrepancy open when standalone site is still stale", async () => {
  const pricing = calculatePublishedRent2BuyPricing({ retailPrice: 9795, registrationYear: 2020, mileage: 63590, currentYear: 2026 });
  const staleStandalone = await verifyPublicRent2BuyWebsites({
    registration: "CA20PVL",
    pricing,
    retryDelayMs: 0,
    fetchImplementation: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "36 MTHS",
      r2bMonthly: 390, r2bInitial: 1460, r2bTerm: "36 MTHS",
    }),
  });
  assert.equal(staleStandalone.verified, false);
  assert.equal(staleStandalone.vfcVerified, true);
  assert.equal(staleStandalone.standaloneVerified, false);
  assert.match(staleStandalone.error, /Rent2BuyVans\.co\.uk/);
});

test("Rent2Buy persistence failure blocks Wix writes, timeout/concurrent rollback protects external edits, and verify_public performs zero DB writes outside production", async () => {
  const { rows, query, fetchDetail, input } = mockRent2BuySetup();
  const preview = await buildRent2BuyPricePreview(input, {
    query,
    fetchDetail,
    configuration: {},
    loadManualSpecial: async () => null,
    currentYear: 2026,
  });

  // 1. Pre-write DB persistence failure -> 503 with 0 Wix writes!
  let wixWrites = 0;
  await assert.rejects(
    applyRent2BuyPricePreview(input, preview, {
      query,
      request: async () => { wixWrites += 1; return {}; },
      persistPendingState: async () => ({ persisted: false, actionId: null, affectedRows: 0 }),
    }),
    (err) => err.status === 503 && err.details?.code === "pending_state_persist_failed",
  );
  assert.equal(wixWrites, 0);

  // 2. Direct 0-row update test on persistPendingRent2BuyPublicVerification.
  const zeroRowSupabase = {
    from: () => ({
      select: () => {
        const chain = { eq() { return chain; }, limit: () => ({ maybeSingle: async () => ({ data: { id: "r2b-gone", notes: "" }, error: null }) }) };
        return chain;
      },
      update: () => ({ eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
    }),
  };
  const zeroRes = await persistPendingRent2BuyPublicVerification("CA20PVL", {}, { targetMonthlyExVat: 380 }, { getSupabase: () => zeroRowSupabase });
  assert.equal(zeroRes.persisted, false);
  assert.equal(zeroRes.affectedRows, 0);

  // 3. Timed-out PATCH + concurrent external edit on ALLRENT2BUYVANS -> preserves concurrent edit & keeps pending state!
  let patchCount = 0;
  let caught = null;
  try {
    await applyRent2BuyPricePreview(input, preview, {
      query,
      request: async (_config, url, options) => {
        patchCount += 1;
        const row = [...rows.values()].find((item) => url.endsWith(item.id));
        if (patchCount === 3) {
          rows.get("ALLRENT2BUYVANS").data.mth = "£410 PM"; // Concurrent operator edit!
          for (const mod of options.body.patch.fieldModifications) row.data[mod.fieldPath] = mod.setFieldOptions.value;
          throw new Error("Wix timed out after commit");
        }
        for (const mod of options.body.patch.fieldModifications) row.data[mod.fieldPath] = mod.setFieldOptions.value;
        return {};
      },
      persistPendingState: async () => ({ persisted: true, actionId: "r2b-act-2", affectedRows: 1 }),
      clearPendingState: async () => { throw new Error("must never clear on failure"); },
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught.status, 502);
  assert.equal(caught.details.pendingStatePreserved, true);
  assert.equal(caught.details.rollbackFullyVerified, false);
  assert.equal(rows.get("ALLRENT2BUYVANS").data.mth, "£410 PM"); // Concurrent edit preserved!
  assert.equal(rows.get("VANPAGES").data.monthlyPayments, "£390 +Vat (£468 INC VAT)"); // Timed-out commit rolled back!

  // 4. Preview/dev blocks live writes and verify_public performs 0 DB writes outside production.
  assert.equal(isRent2BuyWriteEnvironmentAllowed({ VERCEL_ENV: "preview" }), false);
  assert.equal(isRent2BuyWriteEnvironmentAllowed({ VERCEL_ENV: "development" }), false);
  assert.equal(isRent2BuyWriteEnvironmentAllowed({ VERCEL_ENV: "production" }), true);

  for (const env of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }, {}]) {
    let dbWrites = 0;
    const res = await runRent2BuyVerifyPublicAction(input, {
      environment: env,
      buildPreview: async () => ({ ...preview, changedRecords: 0 }),
      verifyPublicWebsites: async () => ({ verified: true }),
      clearPendingState: async () => { dbWrites += 1; return { cleared: true }; },
      persistPendingState: async () => { dbWrites += 1; return { persisted: true }; },
      logAction: async () => { dbWrites += 1; },
    });
    assert.equal(res.previewOnly, true);
    assert.equal(dbWrites, 0);
  }
});

test("Pending Rent2Buy verification survives Stock Watch refresh, note edits, workflow resets, and fails closed on lookup error", async () => {
  const encoded = encodeRent2BuyPendingVerificationInNotes("Operator note", {
    targetMonthlyExVat: 380,
    targetInitialExVat: 1430,
    targetTermMonths: 36,
    dealerRetailPrice: 9795,
    error: "Awaiting Rent2BuyVans.co.uk cache",
  });
  assert.equal(stripRent2BuyPendingVerificationMarker(encoded), "Operator note");
  const parsed = parseRent2BuyPendingVerification(encoded);
  assert.equal(parsed.targetMonthlyExVat, 380);

  const storedRow = {
    id: "22222222-2222-4222-8222-222222222222",
    pipeline: "rent2buy",
    registration: "CA20PVL",
    workflow_status: "new",
    match_status: "listed",
    source_status: "available",
    notes: encoded,
  };

  // Stock Watch refresh still shows CA20PVL even when Wix already matches £380/m!
  const refreshed = vehicleRecord({
    supplierStockId: "dk-ca20",
    registration: "CA20PVL",
    title: "Citroen Berlingo",
    retailPrice: 9795,
    cashPrice: 11754,
    cashVatAmount: 1959,
    vatStatus: "plus_vat",
    year: 2020,
    mileage: 63590,
    status: "available",
    isCurrentDealerKitBulkRecord: true,
  }, storedRow);
  assert.equal(refreshed.notes, "Operator note");
  assert.equal(refreshed.rent2buyPublicVerificationPending.targetMonthlyExVat, 380);

  const stillPending = buildRent2BuyPriceDifferences(
    [refreshed],
    [{ registration: "CA20PVL", monthly: 380, initialRental: 1430, termMonths: 36, publishStatus: "PUBLISHED" }],
    { pipeline: "rent2buy", currentYear: 2026 },
  );
  assert.equal(stillPending.length, 1);
  assert.equal(stillPending[0].verificationStatus, "pending_public_website");

  // Workflow reset ("new") in vansco-watch-action preserves Rent2Buy pending marker without deleting!
  let deleteCalls = 0;
  const fakeSupabase = {
    from: () => ({
      select() {
        const filters = {};
        const chain = {
          eq(k, v) { filters[k] = v; return chain; },
          maybeSingle: async () => ({
            data: Object.entries(filters).every(([k, v]) => storedRow[k] === v) ? { ...storedRow } : null,
            error: null,
          }),
        };
        return chain;
      },
      update(patch) {
        return {
          eq(_k, id) {
            if (id === storedRow.id) Object.assign(storedRow, patch);
            return { select: () => ({ single: async () => ({ data: { ...storedRow }, error: null }) }) };
          },
        };
      },
      delete() { deleteCalls += 1; return { eq() { return this; }, select: async () => ({ data: [], error: null }) }; },
    }),
  };
  const res = { statusCode: 0, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handleVanscoWatchAction({
    method: "POST",
    headers: { "x-marketing-customer-database-key": "test-key" },
    body: { pipeline: "rent2buy", workflowStatus: "new", notes: "Checked", record: { registration: "CA20PVL", watchActionId: storedRow.id } },
  }, res, { environment: { MARKETING_CUSTOMER_DATABASE_API_KEY: "test-key" }, getSupabase: () => fakeSupabase });

  assert.equal(res.statusCode, 200);
  assert.equal(deleteCalls, 0);
  assert.equal(res.body.record.notes, "Checked");
  assert.equal(res.body.record.rent2buyPublicVerificationPending.targetMonthlyExVat, 380);
});

test("Stock Watch Monitor detects all 6 price/VAT/Rent2Buy/pending/failed issue types and reports incomplete sources as unverified", () => {
  const now = new Date("2026-12-11T10:00:00Z");
  const snapshot = {
    provider: { vehicleCount: 252, refresh: { latestFinishedAt: "2026-12-11T09:50:00Z", isRunning: false, recentFailures: 0 } },
    counts: { providerVehicles: 252, financeLive: 187, rent2buyLive: 96, financeReserved: 1, rent2buyReserved: 1 },
    queries: { finance: { ok: true }, rent2buy: { ok: true }, crm: { ok: true }, actionLogs: { ok: true } },
    vatDiscrepancies: [{ registration: "SF70TNO", dealerVatStatus: "no_vat", wixVatStatus: "plus_vat", priority: "standard" }],
    financePriceDiscrepancies: [{ registration: "AB23CDE", wixRetailPrice: 13995, dealerRetailPrice: 13495, priceDelta: -500 }],
    financeCombinedDiscrepancies: [{ registration: "BJ72PLF", wixRetailPrice: 12795, dealerRetailPrice: 11995, highRiskUnderstatedVat: true, priority: "high" }],
    rent2buyPriceDiscrepancies: [{ registration: "CA20PVL", existingUnderlyingRetailPrice: 9995, dealerRetailPrice: 9795, currentMonthlyExVat: 390, proposedMonthlyExVat: 380 }],
    pendingPublicVerifications: [{ pipeline: "finance", registration: "BJ72PLF", kind: "combined_price_and_vat" }],
    reconciliationVerification: {
      finance: { verified: true, reason: null },
      rent2buy: { verified: false, reason: "Rent2Buy protected manual specials lookup failed." },
    },
  };
  const actionLogs = [{
    trace_id: "trace-fail-1",
    pipeline: "finance",
    action: "finance_price_vat_update",
    registration: "WM73CXJ",
    status: "failed",
    failure_count: 1,
    error: "Rollback skipped due to concurrent edit",
    result: { rollbackFullyVerified: false },
    created_at: "2026-12-11T09:45:00Z",
  }];

  const issues = buildStockWatchMonitorIssues({ snapshot, actionLogs, now });
  const codes = new Set(issues.map((item) => item.code));
  assert.ok(codes.has("FINANCE_VAT_DISCREPANCY"));
  assert.ok(codes.has("FINANCE_PRICE_DISCREPANCY"));
  assert.ok(codes.has("FINANCE_PRICE_VAT_DISCREPANCY"));
  assert.ok(codes.has("RENT2BUY_PRICE_DISCREPANCY"));
  assert.ok(codes.has("PENDING_PUBLIC_VERIFICATION"));
  assert.ok(codes.has("PRICE_VAT_ACTION_FAILURE"));
  assert.ok(codes.has("RECONCILIATION_SOURCE_UNVERIFIED"));

  assert.equal(issues.find((i) => i.code === "FINANCE_PRICE_VAT_DISCREPANCY").severity, "critical");
  assert.equal(issues.find((i) => i.code === "PRICE_VAT_ACTION_FAILURE").severity, "critical");
});

test("post-build Stock Watch wires complete Finance Price & VAT and Rent2Buy Price differences cleanly", () => {
  const page = fs.readFileSync(new URL("../pages/VanscoStockWatchPage.jsx", import.meta.url), "utf8");
  assert.match(page, /DEALERKIT_PRICE_VAT_RECONCILIATION_UI/);
  assert.match(page, /buildReconciledFinancePriceDifferences/);
  assert.match(page, /buildReconciledRent2BuyPriceDifferences/);
  assert.match(page, /StockWatchRent2BuyPriceCard/);
  assert.match(page, /record\.reconciliationMode === "combined_price_and_vat"/);
  assert.match(page, /Finance combined Price &amp; VAT/);
  assert.match(page, /Rent2Buy price:/);

  const financeCard = fs.readFileSync(new URL("../components/StockWatchVatCard.jsx", import.meta.url), "utf8");
  assert.match(financeCard, /Update Price & VAT/);
  assert.match(financeCard, /Update Price/);
  assert.match(financeCard, /Update VAT/);
  assert.match(financeCard, /Detail page mismatch \(VANFINANCEPAGES\)/);

  const r2bCard = fs.readFileSync(new URL("../components/StockWatchRent2BuyPriceCard.jsx", import.meta.url), "utf8");
  assert.match(r2bCard, /Confirmed prior retail price:/);
  assert.match(r2bCard, /Estimated prior retail \(inferred from matrix\):/);
  assert.match(r2bCard, /Latest DealerKit retail price/);
  assert.match(r2bCard, /Re-check both Rent2Buy websites/);
  assert.match(r2bCard, /Confirm Update Price/);
});

// ============================================================================
// Jasmine Independent Review Regression Tests (PR #759 Findings 1–6 + Deposits)
// ============================================================================

test("Finding 1: Rent2Buy rejects null, blank, undefined, boolean, negative, and invalid mileage instead of coercing to zero", async () => {
  for (const invalidMileage of [null, undefined, "", "   ", false, true, -100, "unknown", "N/A", 999999]) {
    const parsed = parseStrictVehicleMileage(invalidMileage);
    assert.equal(parsed, null, `Expected null mileage for ${JSON.stringify(invalidMileage)}`);

    // Stock comparison must never fabricate a 48m rental from coerced 0 mileage
    const diff = safeRent2BuyPriceDifference(
      { registration: "AB23CDE", advertisedPrice: 12995, year: 2023, mileage: invalidMileage },
      { registration: "AB23CDE", monthly: 450, initialRental: 1650, termMonths: 36, publishStatus: "PUBLISHED" },
    );
    assert.equal(diff, null);

    // Watch inspection must route missing/invalid mileage to ambiguousRecords, never discrepancies
    const inspected = inspectRent2BuyPriceDifferences(
      [{
        supplierStockId: "dk-null-mi",
        registration: "AB23CDE",
        title: "Ford Transit",
        advertisedPrice: 12995,
        retailPrice: 12995,
        cashPrice: 15594,
        cashVatAmount: 2599,
        vatStatus: "plus_vat",
        year: 2023,
        mileage: invalidMileage,
        status: "available",
      }],
      [{ registration: "AB23CDE", monthly: 450, initialRental: 1650, termMonths: 36, publishStatus: "PUBLISHED" }],
      { pipeline: "rent2buy", currentYear: 2026 },
    );
    assert.equal(inspected.discrepancies.length, 0);
    assert.equal(inspected.ambiguousRecords.length, 1);
    assert.equal(inspected.ambiguousRecords[0].reason, "missing_or_invalid_mileage");
  }

  // Legitimate 0 miles (brand-new delivery mileage) is accepted only when explicit numeric 0 / "0"
  assert.equal(parseStrictVehicleMileage(0), 0);
  assert.equal(parseStrictVehicleMileage("0"), 0);
  assert.equal(parseStrictVehicleMileage("42,500"), 42500);

  // Preview endpoint blocks null/blank mileage explicitly with rent2buy_mileage_unverified
  const setup = mockRent2BuySetup({ registration: "AB23CDE", dealerRetail: 12995, dealerCashPrice: 15594, dealerCashVatAmount: 2599, year: 2023, mileage: null });
  const preview = await buildRent2BuyPricePreview(setup.input, {
    configuration: { siteId: "test", apiKey: "test" },
    query: setup.query,
    fetchDetail: setup.fetchDetail,
    loadManualSpecial: async () => null,
    currentYear: 2026,
  });
  assert.equal(preview.canApply, false);
  assert.equal(preview.priceBasis.ok, false);
  assert.ok(preview.priceBasis.blockers.some((b) => b.code === "rent2buy_mileage_unverified"));
});

test("Finding 2a: verifyPublicRent2BuyWebsites checks BOTH live quote calculators and fails closed when either calculator disagrees", async () => {
  const pricing = calculatePublishedRent2BuyPricing({ retailPrice: 9795, mileage: 63590, registrationYear: 2020 });
  assert.equal(pricing.monthly, 380);
  assert.equal(pricing.upfront, 1430);
  assert.equal(pricing.followingPayments, 36);

  // SSR pages already match £380, but Rent2BuyVans.co.uk live quote calculator still returns stale £390
  const staleCalcCheck = await verifyPublicRent2BuyWebsites({
    registration: "CA20PVL",
    pricing,
    fetchImplementation: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "x36",
      r2bMonthly: 380, r2bInitial: 1430, r2bTerm: "x36",
      vfcCalcMonthly: 380, vfcCalcInitial: 1430, vfcCalcTerm: "x36",
      r2bCalcMonthly: 390, r2bCalcInitial: 1460, r2bCalcTerm: "x36",
    }),
    retryDelayMs: 0,
  });
  assert.equal(staleCalcCheck.verified, false);
  assert.equal(staleCalcCheck.vfcVerified, true);
  assert.equal(staleCalcCheck.standaloneVerified, true);
  assert.equal(staleCalcCheck.vfcCalculatorVerified, true);
  assert.equal(staleCalcCheck.standaloneCalculatorVerified, false);

  // When both SSR pages AND both live quote calculators agree, verification succeeds
  const bothOk = await verifyPublicRent2BuyWebsites({
    registration: "CA20PVL",
    pricing,
    fetchImplementation: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "x36",
      r2bMonthly: 380, r2bInitial: 1430, r2bTerm: "x36",
    }),
    retryDelayMs: 0,
  });
  assert.equal(bothOk.verified, true);
  assert.equal(bothOk.vfcCalculatorVerified, true);
  assert.equal(bothOk.standaloneCalculatorVerified, true);
});

test("Finding 2b: Finance-only price correction verifies both live Rent2Buy quote calculators read-only when dual-listed without mutating Rent2Buy Wix", async () => {
  const setup = mockFinanceSetup({
    registration: "CA20PVL",
    dealerRetail: 9795,
    dealerCashPrice: 11754,
    dealerCashVatAmount: 1959,
    dealerVatStatus: "plus_vat",
    wixPrice: "£9,995",
    wixVat: "+VAT",
    wixSalePrice: "FROM £210 P/M",
    detailPriceVat: "£9,995 +VAT",
    detailMthPrice: "£210",
  });
  // Also add CA20PVL to ALLRENT2BUYVANS to simulate a dual-listed van
  setup.rows.set("ALLRENT2BUYVANS", {
    id: "r2b-dual-1",
    data: { _publishStatus: "PUBLISHED", title: "CA20PVL", mth: "£390 PM", weekly: "x36", initialRental2250Vat: "INITIAL RENTAL £1,460 +VAT" },
  });
  const dualFetchDetail = async () => ({
    ...(await setup.fetchDetail()),
    year: 2020,
    mileage: 63590,
  });

  const patchedCollections = [];
  const write = async (_config, path, { body }) => {
    patchedCollections.push(body.dataCollectionId);
    const row = setup.rows.get(body.dataCollectionId);
    for (const mod of body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions?.value;
    }
    return { dataItem: row };
  };

  const preview = await buildVatPreview({ ...setup.input, mode: "price_only" }, {
    configuration: { siteId: "test", apiKey: "test" },
    query: setup.query,
    fetchDetail: dualFetchDetail,
  });
  assert.equal(preview.canApply, true);

  let clearCalled = 0;
  // Case 1: Finance website verified, CRM mirror synced, BUT Rent2BuyVans.co.uk live quote calculator still serves stale £390!
  const pendingResult = await applyVatPreview({ ...setup.input, mode: "price_only" }, preview, {
    query: setup.query,
    request: write,
    syncMirror: async () => ({ synced: true, updatedRows: 1 }),
    persistPendingState: async () => ({ persisted: true, actionId: "act-dual-1", affectedRows: 1 }),
    clearPendingState: async () => { clearCalled += 1; return { cleared: true }; },
    verifyPublicWebsite: async () => ({ verified: true }),
    loadManualSpecial: async () => null,
    publicFetch: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "x36",
      r2bMonthly: 380, r2bInitial: 1430, r2bTerm: "x36",
      vfcCalcMonthly: 380, vfcCalcInitial: 1430, vfcCalcTerm: "x36",
      r2bCalcMonthly: 390, r2bCalcInitial: 1460, r2bCalcTerm: "x36",
    }),
  });
  assert.equal(pendingResult.wixVerified, true);
  assert.equal(pendingResult.verified, false);
  assert.equal(clearCalled, 0);
  assert.equal(pendingResult.rent2buyCalculatorVerification.applicable, true);
  assert.equal(pendingResult.rent2buyCalculatorVerification.verified, false);
  assert.equal(pendingResult.pendingPublicVerification.rent2buyCalculatorVerified, false);
  // Rent2Buy Wix was NEVER patched by the Finance updater
  assert.ok(!patchedCollections.includes("ALLRENT2BUYVANS"));
  assert.ok(!patchedCollections.includes("VANPAGES"));

  // Case 2: Both live Rent2Buy quote calculators confirm £380 / £1,430 / 36m
  const calcVerified = await verifyPostFinanceRent2BuyCalculators({
    registration: "CA20PVL",
    vehicle: { registration: "CA20PVL", year: 2020, mileage: 63590 },
    targetRetail: 9795,
    config: { siteId: "test", apiKey: "test" },
    query: setup.query,
    loadManualSpecial: async () => null,
    currentYear: 2026,
    fetchImplementation: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "x36",
      r2bMonthly: 380, r2bInitial: 1430, r2bTerm: "x36",
    }),
  });
  assert.equal(calcVerified.applicable, true);
  assert.equal(calcVerified.verified, true);
});

test("Finding 3: Rent2Buy explicitly distinguishes confirmed retail changes from estimated inferred retail, legacy matrix, and term changes", () => {
  const dealer = (overrides = {}) => ({
    supplierStockId: `dk-${overrides.registration || "CA20PVL"}`,
    registration: "CA20PVL",
    title: "Citroen Berlingo",
    advertisedPrice: 9795,
    retailPrice: 9795,
    cashPrice: 11754,
    cashVatAmount: 1959,
    vatStatus: "plus_vat",
    year: 2020,
    mileage: 63590,
    status: "available",
    ...overrides,
  });
  const wix = (overrides = {}) => ({ registration: "CA20PVL", monthly: 390, initialRental: 1460, termMonths: 36, publishStatus: "PUBLISHED", ...overrides });

  // 1. Confirmed retail change: published Finance retail £9,995 exactly reproduces £390 / £1,460 / 36m.
  const [confirmed] = buildRent2BuyPriceDifferences([dealer()], [wix()], {
    pipeline: "rent2buy",
    currentYear: 2026,
    financeListings: [{ registration: "CA20PVL", price: 9995 }],
  });
  assert.equal(confirmed.priceBasisCategory, "confirmed_retail_change");
  assert.equal(confirmed.retailPriceChangeConfirmed, true);
  assert.equal(confirmed.confirmedPriorRetailPrice, 9995);
  assert.equal(confirmed.estimatedPriorRetailPrice, null);
  assert.equal(confirmed.confirmedRetailDelta, -200);
  assert.equal(confirmed.estimatedRetailDelta, null);

  // 2. Estimated drift: no stored prior retail exists, so the figure is labelled as an inferred estimate.
  const [estimated] = buildRent2BuyPriceDifferences([dealer()], [wix()], { pipeline: "rent2buy", currentYear: 2026 });
  assert.equal(estimated.priceBasisCategory, "estimated_retail_drift");
  assert.equal(estimated.retailPriceChangeConfirmed, false);
  assert.equal(estimated.confirmedPriorRetailPrice, null);
  assert.equal(estimated.confirmedRetailDelta, null);
  assert.ok(estimated.estimatedPriorRetailPrice !== null);
  assert.match(estimated.existingUnderlyingRetailText, /estimated/);
  assert.match(estimated.existingUnderlyingRetailLabel, /not an exact stored retail price/);

  // 3. Legacy pre-matrix pricing (£383/m is not a Felix matrix value).
  const [legacy] = buildRent2BuyPriceDifferences([dealer()], [wix({ monthly: 383, initialRental: 1149 })], { pipeline: "rent2buy", currentYear: 2026 });
  assert.equal(legacy.priceBasisCategory, "legacy_matrix_difference");
  assert.equal(legacy.retailPriceChangeConfirmed, false);
  assert.equal(legacy.confirmedPriorRetailPrice, null);
  assert.match(legacy.existingUnderlyingRetailLabel, /Legacy pre-matrix pricing/);

  // 4. Term eligibility change: same £12,995 retail, but the van now qualifies for 48m rather than 36m.
  const [term] = buildRent2BuyPriceDifferences(
    [dealer({ registration: "DE23XYZ", supplierStockId: "dk-de23", advertisedPrice: 12995, retailPrice: 12995, cashPrice: 15594, cashVatAmount: 2599, year: 2023, mileage: 20000 })],
    [wix({ registration: "DE23XYZ", monthly: 535, initialRental: 1900, termMonths: 36 })],
    { pipeline: "rent2buy", currentYear: 2026, financeListings: [{ registration: "DE23XYZ", price: 12995 }] },
  );
  assert.equal(term.priceBasisCategory, "term_eligibility_change");
  assert.equal(term.currentTermMonths, 36);
  assert.equal(term.proposedTermMonths, 48);
  assert.ok(term.confirmedRetailDelta === null || term.confirmedRetailDelta === 0);
});

test("Finding 4: Detail-only Finance discrepancies (MC21VRT, HY21YOE, YH73MFN) are surfaced and manually reconcilable", async () => {
  // 1. Comparison loader enriches published VANFINANCE-ALLVANS with VANFINANCEPAGES without resurrecting drafted vans
  const comparison = await loadStockWatchComparisonInputs("finance", {
    loadPresence: async () => ({
      complete: true,
      registrations: ["MC21VRT"],
      vehicles: [{ registration: "MC21VRT", price: 11495, vat: "+VAT", publishStatus: "PUBLISHED" }],
      publishedListings: [{ registration: "MC21VRT", price: 11495, vat: "+VAT", publishStatus: "PUBLISHED" }],
    }),
    loadCms: async () => ({ items: [], refreshedAt: "2026-12-11T10:00:00Z" }),
    loadFinanceDetail: async () => ({
      complete: true,
      byRegistration: new Map([
        ["MC21VRT", { detailWixItemId: "det-mc21", detailPriceVat: "£11,995 +VAT", detailRetailPrice: 11995, detailVatStatus: "plus_vat", detailMonthlyPrice: 252 }],
        ["DRAFT99", { detailWixItemId: "det-draft", detailPriceVat: "£10,000 +VAT", detailRetailPrice: 10000, detailVatStatus: "plus_vat", detailMonthlyPrice: 210 }],
      ]),
    }),
  });
  assert.equal(comparison.presence.publishedListings.length, 1);
  assert.equal(comparison.presence.publishedListings[0].detailRetailPrice, 11995);

  // 2. MC21VRT, HY21YOE, YH73MFN all appear in Finance Price differences even though VANFINANCE-ALLVANS matches DealerKit
  const dealerRecords = [
    { supplierStockId: "dk-mc21", registration: "MC21VRT", title: "Ford Transit", advertisedPrice: 11495, retailPrice: 11495, cashPrice: 13794, cashVatAmount: 2299, vatStatus: "plus_vat", status: "available" },
    { supplierStockId: "dk-hy21", registration: "HY21YOE", title: "Vauxhall Vivaro", advertisedPrice: 12495, retailPrice: 12495, cashPrice: 14994, cashVatAmount: 2499, vatStatus: "plus_vat", status: "available" },
    { supplierStockId: "dk-yh73", registration: "YH73MFN", title: "Ford Transit Custom", advertisedPrice: 18995, retailPrice: 18995, cashPrice: 22794, cashVatAmount: 3799, vatStatus: "plus_vat", status: "available" },
  ];
  const wixListings = [
    { registration: "MC21VRT", price: 11495, vat: "+VAT", detailPriceVat: "£11,995 +VAT", detailRetailPrice: 11995, detailVatStatus: "plus_vat", detailMonthlyPrice: 252, publishStatus: "PUBLISHED" },
    { registration: "HY21YOE", price: 12495, vat: "+VAT", detailPriceVat: "£12,995 +VAT", detailRetailPrice: 12995, detailVatStatus: "plus_vat", detailMonthlyPrice: 273, publishStatus: "PUBLISHED" },
    { registration: "YH73MFN", price: 18995, vat: "+VAT", detailPriceVat: "£19,495 +VAT", detailRetailPrice: 19495, detailVatStatus: "plus_vat", detailMonthlyPrice: 409, publishStatus: "PUBLISHED" },
  ];
  const diffs = buildFinancePriceDifferences(dealerRecords, wixListings, "finance");
  assert.deepEqual(diffs.map((d) => d.registration).sort(), ["HY21YOE", "MC21VRT", "YH73MFN"]);
  for (const item of diffs) {
    assert.equal(item.detailOnlyMismatch, true);
    assert.equal(item.reconciliationMode, "price_only");
    assert.equal(item.priceDelta, -500);
  }

  // 3. Manual reconciliation preview for MC21VRT targets ONLY VANFINANCEPAGES (listing already matches!)
  const mcSetup = mockFinanceSetup({
    registration: "MC21VRT",
    dealerRetail: 11495,
    dealerCashPrice: 13794,
    dealerCashVatAmount: 2299,
    dealerVatStatus: "plus_vat",
    wixPrice: "£11,495",
    wixVat: "+VAT",
    wixSalePrice: "FROM £242 P/M",
    wixWasPriceVat: "",
    detailPriceVat: "£11,995 +VAT",
    detailMthPrice: "£252",
    detailWasPriceVat: "",
  });
  // Align FINANCE-CREWVANS with master too so only VANFINANCEPAGES differs
  const mcMonthly = calculateVfcAdvertisedMonthly(11495);
  for (const id of ["VANFINANCE-ALLVANS", "FINANCE-CREWVANS"]) {
    mcSetup.rows.get(id).data.salePrice = `FROM £${mcMonthly} P/M`;
  }

  const preview = await buildVatPreview({ ...mcSetup.input, mode: "price_only" }, {
    configuration: { siteId: "test", apiKey: "test" },
    query: mcSetup.query,
    fetchDetail: mcSetup.fetchDetail,
  });
  assert.equal(preview.canApply, true);
  assert.deepEqual(preview.targets.map((t) => t.collectionId), ["VANFINANCEPAGES"]);
  assert.equal(preview.targets[0].proposed.priceVat, "£11,495 +VAT");
  assert.equal(preview.targets[0].proposed.mthPrice, `£${mcMonthly}`);
  // A stale detail-only figure (£11,995) that was never on the listing must not become a customer-facing "Was" price.
  assert.equal(Object.prototype.hasOwnProperty.call(preview.targets[0].proposed, "wasPriceVat"), false);
  assert.equal(preview.listingDetailComparison.listingDetailRetailDisagrees, true);
});

test("Finding 5: Neither Finance nor Rent2Buy clears pending state when CRM mirror update fails", async () => {
  // 1. Finance applyVatPreview preserves pending state when facebook_adverts sync fails
  const fin = mockFinanceSetup({ registration: "BJ72PLF" });
  const writeFin = async (_config, _path, { body }) => {
    const row = fin.rows.get(body.dataCollectionId);
    for (const mod of body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions?.value;
    }
    return { dataItem: row };
  };
  const finPreview = await buildVatPreview({ ...fin.input, mode: "combined_price_and_vat" }, {
    configuration: { siteId: "test", apiKey: "test" },
    query: fin.query,
    fetchDetail: fin.fetchDetail,
  });
  let finClears = 0;
  let finPersistedStates = [];
  const finResult = await applyVatPreview({ ...fin.input, mode: "combined_price_and_vat" }, finPreview, {
    query: fin.query,
    request: writeFin,
    syncMirror: async () => { throw new Error("facebook_adverts write timeout"); },
    persistPendingState: async (_r, _v, state) => { finPersistedStates.push(state); return { persisted: true, actionId: "act-f1", affectedRows: 1 }; },
    clearPendingState: async () => { finClears += 1; return { cleared: true }; },
    verifyPublicWebsite: async () => ({ verified: true }),
    verifyRent2BuyCalculators: async () => ({ applicable: false, verified: true }),
  });
  assert.equal(finResult.wixVerified, true);
  assert.equal(finResult.crmMirrorSynced, false);
  assert.equal(finResult.verified, false);
  assert.equal(finClears, 0);
  assert.equal(finResult.pendingPublicVerification.crmMirrorSynced, false);
  assert.equal(finPersistedStates.at(-1).crmMirrorSynced, false);

  // Finance verify_public in production also preserves pending state if syncMirror fails
  let finVerifyClears = 0;
  const finVerify = await runVerifyPublicAction({ ...fin.input, mode: "combined_price_and_vat" }, {
    environment: { VERCEL_ENV: "production" },
    buildPreview: async () => ({ ...finPreview, changedRecords: 0 }),
    verifyPublicWebsite: async () => ({ verified: true }),
    verifyRent2BuyCalculators: async () => ({ applicable: false, verified: true }),
    syncMirror: (reg, patch) => syncFinanceMirrorVat(reg, patch, mockMirrorReturn("facebook_adverts",
      [{ id: 501, title: reg, is_active: true }], [])),
    clearPendingState: async () => { finVerifyClears += 1; return { cleared: true }; },
    persistPendingState: async () => ({ persisted: true, actionId: "act-f1", affectedRows: 1 }),
    logAction: async () => {},
  });
  assert.equal(finVerify.verified, false);
  assert.equal(finVerify.crmMirrorSynced, false);
  assert.equal(finVerifyClears, 0);

  // 2. Rent2Buy applyRent2BuyPricePreview preserves pending state when rent_vehicles sync fails
  const r2b = mockRent2BuySetup({ registration: "CA20PVL" });
  const writeR2b = async (_config, _path, { body }) => {
    const row = r2b.rows.get(body.dataCollectionId);
    for (const mod of body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions?.value;
    }
    return { dataItem: row };
  };
  const r2bPreview = await buildRent2BuyPricePreview(r2b.input, {
    configuration: { siteId: "test", apiKey: "test" },
    query: r2b.query,
    fetchDetail: r2b.fetchDetail,
    loadManualSpecial: async () => null,
    currentYear: 2026,
  });
  let r2bClears = 0;
  const r2bResult = await applyRent2BuyPricePreview(r2b.input, r2bPreview, {
    query: r2b.query,
    request: writeR2b,
    syncMirror: async () => { throw new Error("rent_vehicles DB error"); },
    persistPendingState: async () => ({ persisted: true, actionId: "act-r1", affectedRows: 1 }),
    clearPendingState: async () => { r2bClears += 1; return { cleared: true }; },
    publicFetch: mockPublicRent2BuyFetch({
      vfcMonthly: 380, vfcInitial: 1430, vfcTerm: "x36",
      r2bMonthly: 380, r2bInitial: 1430, r2bTerm: "x36",
    }),
  });
  assert.equal(r2bResult.wixVerified, true);
  assert.equal(r2bResult.crmMirrorSynced, false);
  assert.equal(r2bResult.verified, false);
  assert.equal(r2bClears, 0);
  assert.equal(r2bResult.pendingPublicVerification.crmMirrorSynced, false);

  // Rent2Buy verify_public in production also preserves pending state if syncMirror fails
  let r2bVerifyClears = 0;
  const r2bVerify = await runRent2BuyVerifyPublicAction(r2b.input, {
    environment: { VERCEL_ENV: "production" },
    buildPreview: async () => ({ ...r2bPreview, changedRecords: 0 }),
    verifyPublicWebsites: async () => ({ verified: true, vfcVerified: true, standaloneVerified: true, vfcCalculatorVerified: true, standaloneCalculatorVerified: true }),
    syncMirror: (reg, patch) => syncRent2BuyMirrorPricing(reg, patch, mockMirrorReturn("rent_vehicles",
      [{ id: 502, registration: reg, is_active: true }],
      [{ id: 502, registration: reg, is_active: true, ...patch, monthly: "£1 PM" }])),
    clearPendingState: async () => { r2bVerifyClears += 1; return { cleared: true }; },
    persistPendingState: async () => ({ persisted: true, actionId: "act-r1", affectedRows: 1 }),
    logAction: async () => {},
  });
  assert.equal(r2bVerify.verified, false);
  assert.equal(r2bVerify.crmMirrorSynced, false);
  assert.equal(r2bVerifyClears, 0);
});

test("Finding 6: weeklyPrice1 legacy term field is patched and verified consistently across Rent2Buy collections", async () => {
  assert.ok(RENT2BUY_ALLOWED_PATCH_FIELDS.has("weeklyPrice1"));

  const pricing36 = calculatePublishedRent2BuyPricing({ retailPrice: 12995, mileage: 65000, registrationYear: 2023 });
  assert.equal(pricing36.followingPayments, 36);

  // When ALLRENT2BUYVANS has legacy weeklyPrice1: "x48", patch updates BOTH weekly and weeklyPrice1 to "x36"
  const patch = buildRent2BuyMatrixFieldPatch("ALLRENT2BUYVANS", {
    mth: "£535 PM",
    weekly: "x48",
    weeklyPrice1: "x48",
    monthlyPriceNumeric: 535,
    initialRental2250Vat: "INITIAL RENTAL £1,900 +VAT",
  }, { pricing: pricing36 });
  assert.equal(patch.fields.weekly, "x36");
  assert.equal(patch.fields.weeklyPrice1, "x36");
  assert.equal(patch.fields.mth, undefined);

  // End-to-end apply updates weeklyPrice1 and verifies it live
  const setup = mockRent2BuySetup({
    registration: "DE23XYZ",
    dealerRetail: 12995,
    dealerCashPrice: 15594,
    dealerCashVatAmount: 2599,
    year: 2023,
    mileage: 65000,
    wixMth: "£535 PM",
    wixWeekly: "x48",
    wixInitial: "INITIAL RENTAL £1,900 +VAT",
    wixNumeric: 535,
    detailMonthly: "£535 +Vat (£642 INC VAT)",
    detailInitial: "£1,900 +Vat (£2,280 INC VAT)",
    detailMonths: "48X MONTHLY PAYMENTS",
    detailWeeklyPrice: "£535 P/M",
  });
  setup.rows.get("ALLRENT2BUYVANS").data.weeklyPrice1 = "x48";

  const preview = await buildRent2BuyPricePreview(setup.input, {
    configuration: { siteId: "test", apiKey: "test" },
    query: setup.query,
    fetchDetail: setup.fetchDetail,
    loadManualSpecial: async () => null,
    currentYear: 2026,
  });
  assert.equal(preview.canApply, true);
  assert.equal(preview.listingDetailComparison.listing.weeklyPrice1, "x48");
  const masterTarget = preview.targets.find((t) => t.collectionId === "ALLRENT2BUYVANS");
  assert.equal(masterTarget.proposed.weekly, "x36");
  assert.equal(masterTarget.proposed.weeklyPrice1, "x36");

  const write = async (_config, _path, { body }) => {
    const row = setup.rows.get(body.dataCollectionId);
    for (const mod of body.patch.fieldModifications) {
      row.data[mod.fieldPath] = mod.setFieldOptions?.value;
    }
    return { dataItem: row };
  };
  const applied = await applyRent2BuyPricePreview(setup.input, preview, {
    query: setup.query,
    request: write,
    syncMirror: async () => ({ synced: true, updatedRows: 1 }),
    persistPendingState: async () => ({ persisted: true, actionId: "act-wk1", affectedRows: 1 }),
    clearPendingState: async () => ({ cleared: true }),
    publicFetch: mockPublicRent2BuyFetch({
      vfcMonthly: pricing36.monthly, vfcInitial: pricing36.upfront, vfcTerm: "x36",
      r2bMonthly: pricing36.monthly, r2bInitial: pricing36.upfront, r2bTerm: "x36",
      ladderRetail: 12995,
    }),
  });
  assert.equal(applied.verified, true);
  assert.equal(setup.rows.get("ALLRENT2BUYVANS").data.weeklyPrice1, "x36");
  assert.equal(applied.verifiedLive.weeklyPrice1Text, "x36");
});

test("Finding 4 (monitor): 15-minute monitor reads VANFINANCEPAGES in the same parallel pass and listing presence stays VANFINANCE-ALLVANS only", () => {
  const monitor = fs.readFileSync(new URL("../api/stock-watch-monitor-agent.js", import.meta.url), "utf8");
  assert.match(monitor, /FINANCE_DETAIL_COLLECTION = "VANFINANCEPAGES"/);
  assert.match(monitor, /queryWixPublishedRegistrations\(FINANCE_DETAIL_COLLECTION/);
  assert.match(monitor, /financeDetailOnlyDiscrepancies/);
  assert.match(monitor, /VANFINANCEPAGES Wix detail query failed/);

  const presence = fs.readFileSync(new URL("../api/stock-watch-wix-listing-presence.js", import.meta.url), "utf8");
  assert.doesNotMatch(presence, /VANFINANCEPAGES/);
});

test("Holding-deposit & reserved vehicles (LF19YVL, NU21YTK) are excluded from repricing and blocked even if DealerKit lags Wix status", async () => {
  assert.equal(isWixStatusReservedOrHeld("Reserved"), true);
  assert.equal(isWixStatusReservedOrHeld("Holding Deposit Taken"), true);
  assert.equal(isWixStatusReservedOrHeld("Deposit Paid"), true);
  assert.equal(isWixStatusReservedOrHeld("Available"), false);

  // 1. Excluded from Finance & Rent2Buy watch lists when DealerKit OR Wix indicates reserved/holding deposit
  const lfDealer = {
    supplierStockId: "dk-lf19",
    registration: "LF19YVL",
    title: "Ford Transit Custom",
    advertisedPrice: 10995,
    retailPrice: 10995,
    cashPrice: 13194,
    cashVatAmount: 2199,
    vatStatus: "plus_vat",
    year: 2019,
    mileage: 72000,
    status: "available", // simulate DealerKit briefly lagging behind Wix reserved status
  };
  const nuDealer = {
    supplierStockId: "dk-nu21",
    registration: "NU21YTK",
    title: "Vauxhall Vivaro",
    advertisedPrice: 11495,
    retailPrice: 11495,
    cashPrice: 13794,
    cashVatAmount: 2299,
    vatStatus: "plus_vat",
    year: 2021,
    mileage: 58000,
    status: "reserved", // DealerKit already marked reserved
  };

  assert.equal(
    buildFinancePriceDifferences(
      [lfDealer, nuDealer],
      [
        { registration: "LF19YVL", price: 11495, vat: "+VAT", status: "Reserved", publishStatus: "PUBLISHED" },
        { registration: "NU21YTK", price: 11995, vat: "+VAT", status: "Available", publishStatus: "PUBLISHED" },
      ],
      "finance",
    ).length,
    0,
  );
  assert.equal(
    buildRent2BuyPriceDifferences(
      [lfDealer, nuDealer],
      [
        { registration: "LF19YVL", monthly: 420, initialRental: 1550, termMonths: 36, status: "Holding Deposit", publishStatus: "PUBLISHED" },
        { registration: "NU21YTK", monthly: 430, initialRental: 1580, termMonths: 36, status: "Available", publishStatus: "PUBLISHED" },
      ],
      { pipeline: "rent2buy", currentYear: 2026 },
    ).length,
    0,
  );

  // 2. Both Finance and Rent2Buy preview endpoints reject with HTTP 409 when Wix shows reserved/holding deposit
  const finLf = mockFinanceSetup({ registration: "LF19YVL", dealerRetail: 10995, dealerCashPrice: 13194, dealerCashVatAmount: 2199, wixPrice: "£11,495", wixVat: "+VAT" });
  finLf.rows.get("VANFINANCE-ALLVANS").data.status = "Reserved";
  await assert.rejects(
    buildVatPreview({ ...finLf.input, mode: "price_only" }, {
      configuration: { siteId: "test", apiKey: "test" },
      query: finLf.query,
      fetchDetail: finLf.fetchDetail,
    }),
    (err) => err.status === 409 && err.details?.code === "vehicle_reserved_or_deposit_held",
  );

  const r2bNu = mockRent2BuySetup({ registration: "NU21YTK", dealerRetail: 11495, dealerCashPrice: 13794, dealerCashVatAmount: 2299, year: 2021, mileage: 58000 });
  r2bNu.rows.get("ALLRENT2BUYVANS").data.status = "Deposit Taken";
  await assert.rejects(
    buildRent2BuyPricePreview(r2bNu.input, {
      configuration: { siteId: "test", apiKey: "test" },
      query: r2bNu.query,
      fetchDetail: r2bNu.fetchDetail,
      loadManualSpecial: async () => null,
      currentYear: 2026,
    }),
    (err) => err.status === 409 && err.details?.code === "vehicle_reserved_or_deposit_held",
  );
});

function mockMirrorReturn(table, searchRows, returnedRows) {
  const writes = [];
  const getSupabase = () => ({
    from(actualTable) {
      assert.equal(actualTable, table);
      return {
        select: () => ({ eq: () => ({ limit: async () => ({ data: searchRows }) }) }),
        update(patch) {
          const write = { patch, filters: [] };
          writes.push(write);
          const query = {
            eq(field, value) { write.filters.push([field, value]); return query; },
            in(field, values) { write.filters.push([field, values]); return query; },
            async select(fields) { write.fields = fields.split(","); return { data: returnedRows, error: null }; },
          };
          return query;
        },
      };
    },
  });
  return { writes, getSupabase };
}

for (const [table, identity, sync, patch, changedField, changedValue] of [
  ["facebook_adverts", "title", syncFinanceMirrorVat, { price: 11995, vat: "+VAT", salePrice: "FROM £253 P/M" }, "price", "11994.99"],
  ["rent_vehicles", "registration", syncRent2BuyMirrorPricing, { monthly: "£435 PM", week: "x36", initialRental: "INITIAL RENTAL £1,460 +VAT" }, "week", "x48"],
]) {
  test(table + " requires the exact active rows and persisted mirror pricing", async () => {
    const search = [1, 2].map((id) => ({ id, [identity]: "AB23 CDE", is_active: true }));
    const saved = search.map((row) => ({ ...row, ...patch, ...(table === "facebook_adverts" ? { price: "11995.00" } : {}) }));
    for (const [input, returned, count, synced] of [
      [search, saved, 2, true],
      [[], [], 0, false],
      [search, null, 0, false],
      [search, [saved[0]], 1, false],
      [search, [saved[0], { ...saved[1], id: 99 }], 1, false],
      [search, [saved[0], { ...saved[1], [identity]: "ZZ23 ABC" }], 1, false],
      [search, [saved[0], { ...saved[1], is_active: false }], 1, false],
      [search, [saved[0], { ...saved[1], [changedField]: changedValue }], 1, false],
    ]) {
      const mock = mockMirrorReturn(table, input, returned);
      assert.deepEqual(await sync("AB23CDE", patch, mock), { synced, updatedRows: count });
      if (!input.length) assert.equal(mock.writes.length, 0);
      else {
        assert.deepEqual(mock.writes[0].filters, [["is_active", true], ["id", [1, 2]], [identity, ["AB23 CDE"]]]);
        assert.deepEqual(mock.writes[0].fields, ["id", identity, "is_active", ...Object.keys(mock.writes[0].patch)]);
      }
    }
  });
}
