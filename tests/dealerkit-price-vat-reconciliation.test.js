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
import {
  RENT2BUY_ALLOWED_PATCH_FIELDS,
  buildRent2BuyMatrixBandsPreview,
  buildRent2BuyMatrixFieldPatch,
  buildRent2BuyPriceDifferences,
  encodeRent2BuyPendingVerificationInNotes,
  inferPublishedRent2BuyUnderlyingRetail,
  inspectRent2BuyPriceDifferences,
  parseRent2BuyPendingVerification,
  stripRent2BuyPendingVerificationMarker,
} from "../lib/dealerKitRent2BuyPriceWatch.js";
import {
  applyVatPreview,
  buildVatPreview,
  syncFinanceMirrorVat,
} from "../api/dealerkit-vat-update.js";
import {
  applyRent2BuyPricePreview,
  buildRent2BuyPricePreview,
  clearPendingRent2BuyPublicVerification,
  isRent2BuyWriteEnvironmentAllowed,
  persistPendingRent2BuyPublicVerification,
  runRent2BuyVerifyPublicAction,
  syncRent2BuyMirrorPricing,
  verifyPublicRent2BuyWebsites,
} from "../api/dealerkit-rent2buy-price-update.js";
import { buildDealerKitComparison, safePriceDifference } from "../api/dealerkit-stock-comparison.js";
import { handleVanscoWatchAction } from "../api/vansco-watch-action.js";
import { vehicleRecord } from "../api/dealerkit-stock-watch-list.js";
import { buildStockWatchMonitorIssues } from "../api/_stock-watch-monitor.js";
import { calculatePublishedRent2BuyPricing } from "../lib/dealerKitPublishedPrice.js";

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

function mockPublicRent2BuyFetch({ vfcMonthly, vfcInitial, vfcTerm, r2bMonthly, r2bInitial, r2bTerm }) {
  return async (url) => {
    const isVfc = String(url).includes("vanfinancecompany.co.uk");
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

  const r2bCard = fs.readFileSync(new URL("../components/StockWatchRent2BuyPriceCard.jsx", import.meta.url), "utf8");
  assert.match(r2bCard, /Existing underlying retail price/);
  assert.match(r2bCard, /Latest DealerKit retail price/);
  assert.match(r2bCard, /Re-check both Rent2Buy websites/);
  assert.match(r2bCard, /Confirm Update Price/);
});
