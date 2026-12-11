// DealerKit Stock Watch Finance Vans VAT discrepancy detection and Wix patch planning.
// Strictly Finance Vans only: never alters Rent2Buy pricing, images, descriptions or unrelated vehicle fields.

import { resolveVanFinanceVatText } from "./dealerKitVatPolicy.js";
import {
  VAN_FINANCE_WIX_COLLECTIONS,
  VANFINANCE_CO_WAS_PRICE_FIELD,
  formatRetailPrice,
  normalizeFinanceRegistration,
} from "./vanscoWixPrice.js";
import {
  VFC_PRICE_POLICY,
  calculateVfcAdvertisedMonthly,
  cashPriceNumber,
  hpMonthlyPayment,
  roundMonthlyUp,
} from "./vfcFinancePriceMatrix.mjs";

const clean = (value, limit = 5000) => String(value ?? "").trim().slice(0, limit);

export const VAT_FINANCE_COLLECTIONS = VAN_FINANCE_WIX_COLLECTIONS;
export const VAT_FINANCE_CANONICAL = Object.freeze(["VANFINANCE-ALLVANS", "VANFINANCEPAGES"]);
export const VAT_ALLOWED_PATCH_FIELDS = Object.freeze(new Set([
  "vat",
  "priceVat",
  "salePrice",
  "mthPrice",
  VANFINANCE_CO_WAS_PRICE_FIELD,
]));

const RESERVED_LIKE_STATUSES = new Set([
  "reserved",
  "sold",
  "deposit_taken",
  "awaiting_delivery",
  "removed_from_dealerkit",
]);

const WAS_PRICE_MARKER = /\s*\[\s*Was\s+£\s*[0-9][0-9,]*(?:\.\d+)?\s*\]\s*/i;

export function normalizeVatRegistration(value) {
  return normalizeFinanceRegistration(value);
}

export function classifyDealerKitVat(record = {}) {
  const normalized = clean(record?.vatStatus, 60).toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "plus_vat") return "plus_vat";
  if (normalized === "no_vat") return "no_vat";
  if (normalized === "inc_vat" || normalized === "vat_included") return "inc_vat";

  const sourceVat = clean(record?.sourceVatStatus, 100).toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^(?:ex|excluding|\+|plus)\s*vat$/.test(sourceVat)) return "plus_vat";
  if (/^(?:inc|including)\s*vat$|^vat\s*(?:inclusive|included)$/.test(sourceVat)) return "inc_vat";
  if (/^(?:no|non)\s*vat$|^vat\s*free$|^margin(?:\s*scheme)?$/.test(sourceVat)) return "no_vat";

  const resolved = resolveVanFinanceVatText(record);
  if (resolved === "+VAT") return "plus_vat";
  if (resolved === "N/A") return "no_vat";
  return "unknown";
}

export function targetWixVatTextForDealerKit(record = {}) {
  const dealerVat = classifyDealerKitVat(record);
  if (dealerVat === "plus_vat") return "+VAT";
  if (dealerVat === "no_vat" || dealerVat === "inc_vat") return "N/A";
  return "";
}

export function classifyPublishedFinanceVat(value) {
  if (typeof value === "boolean") return value ? "plus_vat" : "no_vat";
  const raw = clean(value, 300).replace(WAS_PRICE_MARKER, " ").replace(/\s+/g, " ").trim();
  if (!raw) return "unknown";
  const upper = raw.toUpperCase();

  // Check explicit VAT suffixes / standalone labels conservatively.
  if (/(?:^|\s)(?:\+\s*VAT|PLUS\s*VAT|EX(?:CLUDING|CLUSIVE)?\.?\s*VAT)(?:\s|$)/.test(upper) || /^\+?VAT$/.test(upper)) {
    return "plus_vat";
  }
  if (/(?:^|\s)(?:VAT\s*INCLUDED|VAT\s*INCLUSIVE|INC(?:LUDING|LUSIVE)?\.?\s*VAT)(?:\s|$)/.test(upper)) {
    return "inc_vat";
  }
  if (/(?:^|\s)(?:NO\s*VAT|NON[\s-]*VAT|VAT\s*FREE|MARGIN(?:\s*SCHEME)?|N\/?A)(?:\s|$)/.test(upper)) {
    return "no_vat";
  }
  return "unknown";
}

export function formatDealerKitVatLabel(vatStatus, sourceVatStatus = "") {
  if (vatStatus === "plus_vat") return "+ VAT";
  if (vatStatus === "no_vat") return "No VAT";
  if (vatStatus === "inc_vat") return "VAT included";
  const raw = clean(sourceVatStatus, 80);
  return raw ? `Unverified (${raw})` : "Unknown";
}

export function formatPublishedVatLabel(vatStatus, rawValue = "") {
  const raw = clean(rawValue, 80);
  if (vatStatus === "plus_vat") return "+ VAT";
  if (vatStatus === "inc_vat") return "VAT included";
  if (vatStatus === "no_vat") return /^n\/?a$/i.test(raw) ? "No VAT (N/A)" : "No VAT";
  return raw ? `Unverified (${raw})` : "Not stated (blank)";
}

export function isFinanceVatDiscrepancy(dealerVatStatus, wixVatStatus) {
  if (!dealerVatStatus || dealerVatStatus === "unknown") return false;
  if (dealerVatStatus === "plus_vat") return wixVatStatus !== "plus_vat";
  if (dealerVatStatus === "no_vat") return wixVatStatus !== "no_vat";
  // DealerKit `inc_vat` maps to Van Finance Wix `"N/A"` per dealerKitVatPolicy:
  // no extra VAT is added on top of the retail figure. Flag if Wix advertises
  // +VAT or leaves VAT blank/unverified, while treating Wix N/A or inc_vat as reconciled.
  if (dealerVatStatus === "inc_vat") return wixVatStatus === "plus_vat" || wixVatStatus === "unknown";
  return false;
}

export function isHighRiskUnderstatedVat(dealerVatStatus, wixVatStatus) {
  return dealerVatStatus === "plus_vat" && wixVatStatus !== "plus_vat";
}

function isSourceUnavailable(record = {}) {
  const status = clean(record?.sourceLifecycleStatus || record?.sourceStatus || record?.status, 80)
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return RESERVED_LIKE_STATUSES.has(status);
}

export function buildFinanceVatDiscrepancies(dealerKitRecords = [], wixListings = [], pipeline = "finance") {
  if (clean(pipeline, 30).toLowerCase() !== "finance") return [];

  const sourceByRegistration = new Map();
  for (const record of Array.isArray(dealerKitRecords) ? dealerKitRecords : []) {
    const registration = normalizeVatRegistration(record?.registration);
    if (!registration || record?.isCurrentlyOnVansco === false || isSourceUnavailable(record)) continue;
    const stockId = clean(record?.supplierStockId, 300);
    if (!stockId) continue;
    const group = sourceByRegistration.get(registration) || new Map();
    group.set(stockId, record);
    sourceByRegistration.set(registration, group);
  }

  const seenRegistrations = new Set();
  const results = [];

  for (const wix of Array.isArray(wixListings) ? wixListings : []) {
    const registration = normalizeVatRegistration(wix?.registration || wix?.cmsTitle || wix?.title);
    if (!registration || seenRegistrations.has(registration)) continue;
    if (wix?.publishStatus && clean(wix.publishStatus, 30).toUpperCase() !== "PUBLISHED") continue;

    const group = sourceByRegistration.get(registration);
    if (!group || group.size !== 1) continue;
    seenRegistrations.add(registration);

    const dealer = [...group.values()][0];
    const dealerVatStatus = classifyDealerKitVat(dealer);
    const wixVatRaw = clean(wix?.vat ?? wix?.vatText ?? wix?.vat_text ?? "", 100);
    const wixVatStatus = classifyPublishedFinanceVat(wixVatRaw || wix?.priceVat || "");

    if (!isFinanceVatDiscrepancy(dealerVatStatus, wixVatStatus)) continue;

    const wixRetailPrice = cashPriceNumber(wix?.price ?? wix?.priceText ?? null);
    const dealerRetailPrice = cashPriceNumber(dealer?.advertisedPrice ?? dealer?.retailPrice ?? null);
    const displayRetailPrice = wixRetailPrice ?? dealerRetailPrice;
    const targetWixVatText = targetWixVatTextForDealerKit(dealer);
    const highRisk = isHighRiskUnderstatedVat(dealerVatStatus, wixVatStatus);

    results.push({
      id: `vat-discrepancy-finance-${registration}`,
      pipeline: "finance",
      registration,
      title: clean(wix?.vehicleDescription || wix?.title || dealer?.title || registration, 400),
      supplierStockId: clean(dealer?.supplierStockId, 300),
      retailPrice: displayRetailPrice,
      retailPriceText: displayRetailPrice !== null ? formatRetailPrice(displayRetailPrice) : "Not available",
      wixRetailPrice,
      wixRetailPriceText: wixRetailPrice !== null ? formatRetailPrice(wixRetailPrice) : "Not available",
      dealerRetailPrice,
      dealerRetailPriceText: dealerRetailPrice !== null ? formatRetailPrice(dealerRetailPrice) : "Not available",
      dealerVatStatus,
      dealerSourceVatStatus: clean(dealer?.sourceVatStatus, 100),
      dealerVatLabel: formatDealerKitVatLabel(dealerVatStatus, dealer?.sourceVatStatus),
      wixVatStatus,
      wixVatRaw,
      wixVatLabel: formatPublishedVatLabel(wixVatStatus, wixVatRaw),
      targetWixVatText,
      priority: highRisk ? "high" : "standard",
      highRiskUnderstatedVat: highRisk,
      sourceStatus: clean(dealer?.sourceStatus || dealer?.status, 80),
      imageUrl: clean(wix?.imageUrl || dealer?.imageUrl || dealer?.primaryImage?.url, 3000),
      localStockUrl: clean(wix?.advertUrl || wix?.weblink || wix?.webLink, 3000),
      stockUrl: clean(dealer?.stockUrl || dealer?.sourceUrl, 3000),
      displayStatus: "vat_discrepancy",
      matchStatus: "vat_discrepancy",
    });
  }

  return results.sort((left, right) => {
    if (left.highRiskUnderstatedVat !== right.highRiskUnderstatedVat) {
      return left.highRiskUnderstatedVat ? -1 : 1;
    }
    return left.registration.localeCompare(right.registration);
  });
}

export function calculateFinanceIllustrationForVat(retailPrice, vatStatus) {
  const retail = cashPriceNumber(retailPrice);
  if (retail === null) return null;
  if (!["plus_vat", "no_vat", "inc_vat"].includes(vatStatus)) return null;

  const netPrice = vatStatus === "inc_vat" ? retail / (1 + VFC_PRICE_POLICY.vatRate) : retail;
  const vatAmount = vatStatus === "no_vat" ? 0 : netPrice * VFC_PRICE_POLICY.vatRate;
  const cashPrice = netPrice + vatAmount;
  const defaultDeposit = vatAmount;
  const amountFinanced = cashPrice - defaultDeposit;
  const exactMonthly = hpMonthlyPayment(amountFinanced, VFC_PRICE_POLICY.months, VFC_PRICE_POLICY.apr);
  const monthlyRounded = roundMonthlyUp(exactMonthly);

  return {
    vatStatus,
    retailPrice: retail,
    cashPrice: Number(cashPrice.toFixed(2)),
    vatAmount: Number(vatAmount.toFixed(2)),
    defaultDeposit: Number(defaultDeposit.toFixed(2)),
    amountFinanced: Number(amountFinanced.toFixed(2)),
    exactMonthly: Number(exactMonthly.toFixed(2)),
    monthlyRounded,
    apr: VFC_PRICE_POLICY.apr,
    months: VFC_PRICE_POLICY.months,
  };
}

function rewriteWasPriceVat(existingWasValue, targetWixVatText) {
  const raw = clean(existingWasValue, 500);
  if (!raw) return null;
  const stripped = raw.replace(WAS_PRICE_MARKER, " ").replace(/\s+/g, " ").trim();
  const amount = cashPriceNumber(stripped);
  if (amount === null) return null;
  return `${formatRetailPrice(amount)} ${targetWixVatText}`.trim();
}

export function extractDetailCashPrice(priceVatValue) {
  const stripped = clean(priceVatValue, 500).replace(WAS_PRICE_MARKER, " ").replace(/\s+/g, " ").trim();
  if (!stripped) return null;
  return cashPriceNumber(stripped);
}

export function buildFinanceVatFieldPatch(collection, rowData = {}, { dealerVatStatus, expectedRetailPrice } = {}) {
  const collectionDef = typeof collection === "string"
    ? VAT_FINANCE_COLLECTIONS.find((item) => item.id === collection)
    : collection;
  if (!collectionDef || !VAT_FINANCE_COLLECTIONS.some((item) => item.id === collectionDef.id)) {
    return { error: "Collection is not approved for Finance Vans VAT updates.", fields: {} };
  }

  const targetVatText = dealerVatStatus === "plus_vat"
    ? "+VAT"
    : (dealerVatStatus === "no_vat" || dealerVatStatus === "inc_vat")
      ? "N/A"
      : "";
  if (!targetVatText) {
    return { error: "DealerKit VAT status is unverified. Nothing can be updated.", fields: {} };
  }

  const referenceRetail = cashPriceNumber(expectedRetailPrice);
  const rowRetail = collectionDef.kind === "detail"
    ? extractDetailCashPrice(rowData?.priceVat)
    : cashPriceNumber(rowData?.price);

  if (rowRetail === null) {
    return {
      error: collectionDef.kind === "detail"
        ? "Published detail page priceVat could not be parsed safely. Review Wix before updating VAT."
        : "Published listing price could not be parsed safely. Review Wix before updating VAT.",
      fields: {},
    };
  }
  if (referenceRetail !== null && rowRetail !== referenceRetail) {
    return {
      error: `Published retail price (${formatRetailPrice(rowRetail)}) disagrees with VANFINANCE-ALLVANS (${formatRetailPrice(referenceRetail)}). Reconcile the price before updating VAT.`,
      fields: {},
    };
  }

  const monthly = calculateVfcAdvertisedMonthly(rowRetail);
  if (monthly === null) {
    return { error: "Could not calculate the Finance monthly payment from the published retail price.", fields: {} };
  }

  const fields = {};

  if (collectionDef.kind === "detail") {
    const currentPriceVat = clean(rowData?.priceVat, 500);
    const nextPriceVat = `${formatRetailPrice(rowRetail)} ${targetVatText}`;
    if (currentPriceVat !== nextPriceVat) fields.priceVat = nextPriceVat;

    const currentMonthly = clean(rowData?.mthPrice, 200);
    const nextMonthly = `£${monthly}`;
    if (currentMonthly !== nextMonthly) fields.mthPrice = nextMonthly;

    const currentWas = clean(rowData?.[VANFINANCE_CO_WAS_PRICE_FIELD], 500);
    const nextWas = rewriteWasPriceVat(currentWas, targetVatText);
    if (nextWas && nextWas !== currentWas) fields[VANFINANCE_CO_WAS_PRICE_FIELD] = nextWas;

    return {
      fields,
      retailPrice: rowRetail,
      monthlyPrice: monthly,
      targetVatText,
      previousVatStatus: classifyPublishedFinanceVat(currentPriceVat),
      changed: Object.keys(fields).length > 0,
    };
  }

  const currentVat = clean(rowData?.vat, 200);
  if (currentVat !== targetVatText) fields.vat = targetVatText;

  const currentSalePrice = clean(rowData?.salePrice, 200);
  const nextSalePrice = `FROM £${monthly} P/M`;
  if (currentSalePrice !== nextSalePrice) fields.salePrice = nextSalePrice;

  if (collectionDef.id === "VANFINANCE-ALLVANS") {
    const currentWas = clean(rowData?.[VANFINANCE_CO_WAS_PRICE_FIELD], 500);
    const nextWas = rewriteWasPriceVat(currentWas, targetVatText);
    if (nextWas && nextWas !== currentWas) fields[VANFINANCE_CO_WAS_PRICE_FIELD] = nextWas;
  }

  return {
    fields,
    retailPrice: rowRetail,
    monthlyPrice: monthly,
    targetVatText,
    previousVatStatus: classifyPublishedFinanceVat(currentVat),
    changed: Object.keys(fields).length > 0,
  };
}
