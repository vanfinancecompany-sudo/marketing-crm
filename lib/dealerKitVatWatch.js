// DealerKit Stock Watch Finance Vans VAT discrepancy detection, net/gross price basis verification,
// persisted pending public-website verification markers, and Wix patch planning.
// Strictly Finance Vans only: never alters Rent2Buy pricing, images, descriptions or unrelated vehicle fields.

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
export const FINANCE_PRICE_VAT_ALLOWED_PATCH_FIELDS = Object.freeze(new Set([
  "price",
  "vat",
  "priceVat",
  "salePrice",
  "mthPrice",
  VANFINANCE_CO_WAS_PRICE_FIELD,
]));
export const FINANCE_RECONCILIATION_MODES = Object.freeze([
  "vat_only",
  "price_only",
  "combined_price_and_vat",
]);

const RESERVED_LIKE_STATUSES = new Set([
  "reserved",
  "sold",
  "deposit_taken",
  "deposit",
  "holding_deposit",
  "awaiting_delivery",
  "removed_from_dealerkit",
]);

export function isFinanceWixStatusReservedOrHeld(statusValue = "") {
  const normalized = clean(statusValue, 100).toLowerCase().replace(/[\s-]+/g, "_");
  if (!normalized) return false;
  if (RESERVED_LIKE_STATUSES.has(normalized)) return true;
  return /\b(?:reserved|deposit|holding_deposit|sold|agreed|awaiting_delivery)\b/.test(normalized);
}

const WAS_PRICE_MARKER = /\s*\[\s*Was\s+£\s*[0-9][0-9,]*(?:\.\d+)?\s*\]\s*/i;
const SAFE_MIN_RETAIL_PRICE = 1000;
const SAFE_MAX_RETAIL_PRICE = 100000;
const PENNY_TOLERANCE = 0.01;
const VAT_PENDING_MARKER_REGEX = /\s*\[VAT_PUBLIC_VERIFY_PENDING:(\{[^\]]*\})\]\s*/g;

function parseStrictOptionalMoney(raw) {
  if (raw === null || raw === undefined) return { present: false, valid: true, value: null };
  if (typeof raw === "string" && !raw.trim()) return { present: false, valid: true, value: null };
  if (typeof raw === "boolean") return { present: true, valid: false, value: null };
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0
      ? { present: true, valid: true, value: raw }
      : { present: true, valid: false, value: null };
  }
  const text = String(raw).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    return { present: true, valid: false, value: null };
  }
  const num = Number(text);
  return Number.isFinite(num) && num >= 0
    ? { present: true, valid: true, value: num }
    : { present: true, valid: false, value: null };
}

export function stripVatPendingVerificationMarker(notes = "") {
  return String(notes ?? "").replace(VAT_PENDING_MARKER_REGEX, " ").replace(/\s+/g, " ").trim();
}

export function parseVatPendingVerification(notes = "") {
  const text = String(notes ?? "");
  let match = null;
  let lastJson = null;
  const regex = new RegExp(VAT_PENDING_MARKER_REGEX.source, "g");
  while ((match = regex.exec(text)) !== null) {
    lastJson = match[1];
  }
  if (!lastJson) return null;
  try {
    const parsed = JSON.parse(lastJson);
    if (!parsed || typeof parsed !== "object") return null;
    const targetWixVatText = clean(parsed.targetWixVatText, 20);
    if (!["+VAT", "N/A"].includes(targetWixVatText)) return null;
    const rawMode = clean(parsed.mode, 40).toLowerCase();
    const mode = FINANCE_RECONCILIATION_MODES.includes(rawMode) ? rawMode : "vat_only";
    return {
      mode,
      targetWixVatText,
      dealerVatStatus: clean(parsed.dealerVatStatus, 40) || "",
      wixVatRaw: clean(parsed.wixVatRaw, 40) || "",
      retailPrice: cashPriceNumber(parsed.retailPrice),
      previousRetailPrice: cashPriceNumber(parsed.previousRetailPrice),
      monthlyPrice: Number.isFinite(Number(parsed.monthlyPrice)) ? Number(parsed.monthlyPrice) : null,
      traceId: clean(parsed.traceId, 120) || "",
      updatedAt: clean(parsed.updatedAt, 80) || "",
      observedApiRetail: clean(parsed.observedApiRetail, 120) || null,
      observedApiVatStatus: clean(parsed.observedApiVatStatus, 120) || null,
      observedDepositHelp: clean(parsed.observedDepositHelp, 200) || null,
      crmMirrorSynced: typeof parsed.crmMirrorSynced === "boolean" ? parsed.crmMirrorSynced : null,
      rent2buyCalculatorVerified: typeof parsed.rent2buyCalculatorVerified === "boolean" ? parsed.rent2buyCalculatorVerified : null,
      error: clean(parsed.error, 400) || "Public Van Finance Company website/calculator has not yet confirmed the updated price and VAT treatment.",
    };
  } catch {
    return null;
  }
}

export function encodeVatPendingVerificationInNotes(existingNotes = "", pendingState = {}) {
  const baseNotes = stripVatPendingVerificationMarker(existingNotes);
  const rawMode = clean(pendingState?.mode, 40).toLowerCase();
  const compact = {
    mode: FINANCE_RECONCILIATION_MODES.includes(rawMode) ? rawMode : "vat_only",
    targetWixVatText: clean(pendingState?.targetWixVatText, 20),
    dealerVatStatus: clean(pendingState?.dealerVatStatus, 40),
    wixVatRaw: clean(pendingState?.wixVatRaw, 40),
    retailPrice: cashPriceNumber(pendingState?.retailPrice),
    previousRetailPrice: cashPriceNumber(pendingState?.previousRetailPrice),
    monthlyPrice: Number.isFinite(Number(pendingState?.monthlyPrice)) ? Number(pendingState.monthlyPrice) : null,
    traceId: clean(pendingState?.traceId, 120),
    updatedAt: clean(pendingState?.updatedAt, 80) || new Date().toISOString(),
    observedApiRetail: clean(pendingState?.observedApiRetail, 120) || null,
    observedApiVatStatus: clean(pendingState?.observedApiVatStatus, 120) || null,
    observedDepositHelp: clean(pendingState?.observedDepositHelp, 200) || null,
    ...(typeof pendingState?.crmMirrorSynced === "boolean" ? { crmMirrorSynced: pendingState.crmMirrorSynced } : {}),
    ...(typeof pendingState?.rent2buyCalculatorVerified === "boolean" ? { rent2buyCalculatorVerified: pendingState.rent2buyCalculatorVerified } : {}),
    error: clean(pendingState?.error, 300).replace(/[\[\]]/g, ""),
  };
  const marker = `[VAT_PUBLIC_VERIFY_PENDING:${JSON.stringify(compact)}]`;
  return baseNotes ? `${baseNotes} ${marker}` : marker;
}

export function normalizeVatRegistration(value) {
  return normalizeFinanceRegistration(value);
}

// Require structured DealerKit VAT status (vatStatus or sourceVatStatus).
// Never infer VAT treatment for live updates from free-text supplier descriptions.
export function classifyDealerKitVat(record = {}) {
  const normalized = clean(record?.vatStatus, 60).toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "plus_vat") return "plus_vat";
  if (normalized === "no_vat") return "no_vat";
  if (normalized === "inc_vat" || normalized === "vat_included") return "inc_vat";

  const sourceVat = clean(record?.sourceVatStatus, 100).toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^(?:ex|excluding|\+|plus)\s*vat$/.test(sourceVat)) return "plus_vat";
  if (/^(?:inc|including)\s*vat$|^vat\s*(?:inclusive|included)$/.test(sourceVat)) return "inc_vat";
  if (/^(?:no|non)\s*vat$|^vat\s*free$|^margin(?:\s*scheme)?$/.test(sourceVat)) return "no_vat";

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

/**
 * Verifies DealerKit's own internal net/gross price basis using penny-level (£0.01) rounding.
 * Used for VAT-only, Price-only, Combined Price & VAT, and Rent2Buy pricing safety checks.
 */
export function verifyDealerKitInternalPriceBasis(vehicle = {}) {
  const dealerVatStatus = classifyDealerKitVat(vehicle);
  const dealerRetail = cashPriceNumber(vehicle?.retailPrice ?? vehicle?.advertisedRetailPrice ?? vehicle?.advertisedPrice);
  const parsedCashPrice = parseStrictOptionalMoney(vehicle?.cashPrice);
  const parsedCashVat = parseStrictOptionalMoney(vehicle?.cashVatAmount);
  const dealerCashPrice = parsedCashPrice.valid ? parsedCashPrice.value : null;
  const dealerCashVatAmount = parsedCashVat.valid ? parsedCashVat.value : null;
  const blockers = [];

  if (dealerVatStatus === "unknown") {
    blockers.push({
      code: "dealerkit_vat_unverified",
      message: "DealerKit VAT status is unverified. Nothing can be changed.",
    });
  }

  if (dealerRetail === null || dealerRetail < SAFE_MIN_RETAIL_PRICE || dealerRetail > SAFE_MAX_RETAIL_PRICE) {
    blockers.push({
      code: "dealerkit_retail_unverified",
      message: "DealerKit advertised retail price is missing or outside the safe Finance Vans range.",
    });
  }

  // Fail closed when DealerKit net/gross evidence is missing or malformed.
  if (!parsedCashPrice.valid || (parsedCashPrice.present && parsedCashPrice.value <= 0)) {
    blockers.push({
      code: "dealerkit_cash_price_invalid",
      message: "DealerKit gross/cash price is invalid. Verify DealerKit net/gross pricing before changing Wix.",
    });
  } else if (!parsedCashPrice.present) {
    blockers.push({
      code: "dealerkit_net_gross_evidence_missing",
      message: "DealerKit did not provide a gross/cash price to verify the net/gross VAT basis. Blocked to prevent inadvertently adding VAT twice.",
    });
  }

  if (!parsedCashVat.valid) {
    blockers.push({
      code: "dealerkit_vat_amount_invalid",
      message: "DealerKit cash VAT amount is invalid. Verify DealerKit net/gross pricing before changing Wix.",
    });
  }

  const vatRate = VFC_PRICE_POLICY.vatRate;
  const expectedNetPrice = dealerRetail === null
    ? null
    : dealerVatStatus === "inc_vat"
      ? Number((dealerRetail / (1 + vatRate)).toFixed(2))
      : dealerRetail;
  const expectedGrossPrice = dealerRetail === null
    ? null
    : dealerVatStatus === "plus_vat"
      ? Number((dealerRetail * (1 + vatRate)).toFixed(2))
      : dealerRetail;
  const expectedVatAmount = dealerRetail === null
    ? null
    : dealerVatStatus === "no_vat"
      ? 0
      : dealerVatStatus === "plus_vat"
        ? Number((dealerRetail * vatRate).toFixed(2))
        : Number((dealerRetail - (dealerRetail / (1 + vatRate))).toFixed(2));

  if (dealerRetail !== null && dealerVatStatus !== "unknown") {
    const tolerance = PENNY_TOLERANCE;

    if (dealerVatStatus === "plus_vat") {
      if (!parsedCashVat.present) {
        blockers.push({
          code: "dealerkit_vat_amount_missing",
          message: "DealerKit reports + VAT but did not provide a cash VAT amount to confirm the ex-VAT price basis. Blocked to prevent adding VAT twice.",
        });
      } else if (dealerCashVatAmount !== null) {
        if (dealerCashVatAmount <= 0) {
          blockers.push({
            code: "dealerkit_vat_basis_conflict",
            message: `DealerKit reports + VAT on ${formatRetailPrice(dealerRetail)}, but its cash VAT amount is £0. Verify DealerKit net/gross pricing before changing Wix.`,
          });
        } else if (Math.abs(dealerCashVatAmount - expectedVatAmount) > tolerance) {
          blockers.push({
            code: "dealerkit_vat_amount_mismatch",
            message: `DealerKit cash VAT amount (${formatRetailPrice(dealerCashVatAmount)}) does not match 20% of ${formatRetailPrice(dealerRetail)} (${formatRetailPrice(expectedVatAmount)}).`,
          });
        }
      }

      if (dealerCashPrice !== null && dealerCashPrice > 0) {
        if (Math.abs(dealerCashPrice - dealerRetail) <= tolerance) {
          blockers.push({
            code: "dealerkit_gross_equals_advertised",
            message: `DealerKit's advertised price (${formatRetailPrice(dealerRetail)}) equals its gross cash price (${formatRetailPrice(dealerCashPrice)}), indicating VAT may already be included. Blocked to prevent adding VAT twice.`,
          });
        } else if (Math.abs(dealerCashPrice - expectedGrossPrice) > tolerance) {
          blockers.push({
            code: "dealerkit_net_gross_mismatch",
            message: `DealerKit gross cash price (${formatRetailPrice(dealerCashPrice)}) does not match ${formatRetailPrice(dealerRetail)} + 20% VAT (${formatRetailPrice(expectedGrossPrice)}).`,
          });
        } else if (dealerCashVatAmount !== null && Math.abs((dealerCashPrice - dealerCashVatAmount) - dealerRetail) > tolerance) {
          blockers.push({
            code: "dealerkit_net_gross_mismatch",
            message: `DealerKit cash price minus VAT (${formatRetailPrice(dealerCashPrice - dealerCashVatAmount)}) does not equal advertised retail (${formatRetailPrice(dealerRetail)}).`,
          });
        }
      }
    } else if (dealerVatStatus === "no_vat") {
      if (dealerCashVatAmount !== null && dealerCashVatAmount > 0) {
        blockers.push({
          code: "dealerkit_vat_basis_conflict",
          message: `DealerKit reports No VAT on ${formatRetailPrice(dealerRetail)}, but its cash VAT amount is ${formatRetailPrice(dealerCashVatAmount)}.`,
        });
      }
      if (dealerCashPrice !== null && dealerCashPrice > 0 && Math.abs(dealerCashPrice - dealerRetail) > tolerance) {
        blockers.push({
          code: "dealerkit_net_gross_mismatch",
          message: `DealerKit cash price (${formatRetailPrice(dealerCashPrice)}) disagrees with No VAT advertised price (${formatRetailPrice(dealerRetail)}).`,
        });
      }
    } else if (dealerVatStatus === "inc_vat") {
      if (dealerCashPrice !== null && dealerCashPrice > 0 && Math.abs(dealerCashPrice - expectedGrossPrice) > tolerance) {
        if (Math.abs(dealerCashPrice - (dealerRetail * (1 + vatRate))) <= tolerance) {
          blockers.push({
            code: "dealerkit_inc_vat_conflict",
            message: `DealerKit reports VAT included on ${formatRetailPrice(dealerRetail)}, but its gross cash price (${formatRetailPrice(dealerCashPrice)}) is 20% higher. Verify net/gross basis before changing Wix.`,
          });
        } else {
          blockers.push({
            code: "dealerkit_net_gross_mismatch",
            message: `DealerKit cash price (${formatRetailPrice(dealerCashPrice)}) disagrees with VAT-inclusive advertised price (${formatRetailPrice(dealerRetail)}).`,
          });
        }
      }
      if (dealerCashVatAmount !== null && dealerCashVatAmount > expectedVatAmount + tolerance) {
        blockers.push({
          code: "dealerkit_vat_amount_mismatch",
          message: `DealerKit cash VAT amount (${formatRetailPrice(dealerCashVatAmount)}) exceeds the VAT included in ${formatRetailPrice(dealerRetail)}.`,
        });
      }
    }
  }

  return {
    ok: blockers.length === 0,
    dealerVatStatus,
    dealerRetailPrice: dealerRetail,
    dealerCashPrice,
    dealerCashVatAmount,
    expectedNetPrice,
    expectedGrossPrice,
    expectedVatAmount,
    cashFieldsProvided: parsedCashPrice.present && parsedCashPrice.valid && (dealerVatStatus !== "plus_vat" || (parsedCashVat.present && parsedCashVat.valid)),
    blockers,
  };
}

/**
 * Verifies DealerKit's actual net/gross price basis against the published Wix retail price
 * before any VAT or Price & VAT change is allowed. Fails closed whenever net/gross evidence is
 * missing or invalid, on internal DealerKit contradictions, on double-VAT traps, or on ambiguous
 * retail drift when running a VAT-only update.
 */
export function verifyDealerKitVatPriceBasis(
  vehicle = {},
  publishedRetailPrice = null,
  currentWixVatStatus = "unknown",
  { allowPriceChange = false } = {},
) {
  const internal = verifyDealerKitInternalPriceBasis(vehicle);
  const publishedRetail = cashPriceNumber(publishedRetailPrice);
  const blockers = [...internal.blockers];
  const dealerVatStatus = internal.dealerVatStatus;
  const dealerRetail = internal.dealerRetailPrice;
  const dealerCashPrice = internal.dealerCashPrice;
  const expectedGrossPrice = internal.expectedGrossPrice;

  if (publishedRetail === null) {
    blockers.push({
      code: "wix_retail_unverified",
      message: "Published Wix retail price could not be verified safely.",
    });
  }

  let doubleVatRisk = false;
  let retailDiffersFromPublished = false;
  if (dealerRetail !== null && publishedRetail !== null && dealerVatStatus !== "unknown") {
    const grossReference = dealerCashPrice ?? expectedGrossPrice;
    retailDiffersFromPublished = Math.abs(publishedRetail - dealerRetail) > PENNY_TOLERANCE;

    if (dealerVatStatus === "plus_vat" && publishedRetail >= dealerRetail * 1.15) {
      doubleVatRisk = true;
      if (!allowPriceChange) {
        blockers.push({
          code: "double_vat_risk",
          message: `Published Wix retail (${formatRetailPrice(publishedRetail)}) appears VAT-inclusive compared to DealerKit's ex-VAT price (${formatRetailPrice(dealerRetail)}; gross ${formatRetailPrice(grossReference)}). Blocked to prevent adding VAT twice. Reconcile retail price and VAT together.`,
        });
      }
    } else if ((dealerVatStatus === "no_vat" || dealerVatStatus === "inc_vat")
      && currentWixVatStatus === "plus_vat"
      && publishedRetail <= dealerRetail / 1.15) {
      if (!allowPriceChange) {
        blockers.push({
          code: "inverse_vat_basis_risk",
          message: `Published Wix retail (${formatRetailPrice(publishedRetail)} +VAT) looks ex-VAT compared to DealerKit's gross/no-VAT price (${formatRetailPrice(dealerRetail)}). Removing +VAT without updating the retail price would understate the cash price.`,
        });
      }
    } else if (retailDiffersFromPublished) {
      if (!allowPriceChange) {
        blockers.push({
          code: "ambiguous_retail_price_basis",
          message: `Published Wix retail (${formatRetailPrice(publishedRetail)}) differs from DealerKit's current retail price (${formatRetailPrice(dealerRetail)} ${formatDealerKitVatLabel(dealerVatStatus)}). Reconcile the retail price and VAT basis together before applying a VAT-only change.`,
        });
      }
    }
  }

  const netGrossBasisVerified = blockers.length === 0;
  return {
    ok: netGrossBasisVerified,
    allowPriceChange: Boolean(allowPriceChange),
    doubleVatRisk,
    retailDiffersFromPublished,
    dealerVatStatus,
    dealerRetailPrice: dealerRetail,
    dealerCashPrice,
    dealerCashVatAmount: internal.dealerCashVatAmount,
    expectedNetPrice: internal.expectedNetPrice,
    expectedGrossPrice,
    expectedVatAmount: internal.expectedVatAmount,
    publishedRetailPrice: publishedRetail,
    cashFieldsProvided: internal.cashFieldsProvided,
    blockers,
  };
}

export function classifyFinancePriceVatScenario({
  dealerRetailPrice = null,
  wixRetailPrice = null,
  dealerVatStatus = "unknown",
  wixVatStatus = "unknown",
} = {}) {
  const dealerRetail = cashPriceNumber(dealerRetailPrice);
  const wixRetail = cashPriceNumber(wixRetailPrice);
  const vatDiffers = isFinanceVatDiscrepancy(dealerVatStatus, wixVatStatus);
  const priceDiffers = dealerRetail !== null
    && wixRetail !== null
    && Math.abs(dealerRetail - wixRetail) > PENNY_TOLERANCE;
  const priceDelta = dealerRetail !== null && wixRetail !== null
    ? Number((dealerRetail - wixRetail).toFixed(2))
    : null;
  const priceDifference = priceDelta !== null ? Math.abs(priceDelta) : null;
  const priceDirection = !priceDiffers
    ? "unchanged"
    : priceDelta < 0
      ? "reduction"
      : "increase";

  let scenario = "aligned";
  if (dealerRetail === null || wixRetail === null || dealerVatStatus === "unknown") {
    scenario = vatDiffers ? "vat_only" : "ambiguous";
  } else if (priceDiffers && vatDiffers) {
    scenario = "combined_price_and_vat";
  } else if (priceDiffers) {
    scenario = "price_only";
  } else if (vatDiffers) {
    scenario = "vat_only";
  }

  return {
    scenario,
    priceDiffers,
    vatDiffers,
    priceDelta,
    priceDifference,
    priceDirection,
  };
}

function buildFinanceReconciliationRecords(dealerKitRecords = [], wixListings = [], pipeline = "finance") {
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
    if (isFinanceWixStatusReservedOrHeld(wix?.status) || isFinanceWixStatusReservedOrHeld(wix?.detailStatus)) continue;

    const group = sourceByRegistration.get(registration);
    if (!group || group.size !== 1) continue;
    seenRegistrations.add(registration);

    const dealer = [...group.values()][0];
    const dealerVatStatus = classifyDealerKitVat(dealer);
    const wixVatRaw = clean(wix?.vat ?? wix?.vatText ?? wix?.vat_text ?? "", 100);
    const wixVatStatus = classifyPublishedFinanceVat(wixVatRaw || wix?.priceVat || "");
    const pendingPublicVerification = dealer?.vatPublicVerificationPending || parseVatPendingVerification(dealer?.notes);

    const wixRetailPrice = cashPriceNumber(wix?.price ?? wix?.priceText ?? null);
    const dealerRetailPrice = cashPriceNumber(dealer?.advertisedPrice ?? dealer?.retailPrice ?? null);
    const scenarioInfo = classifyFinancePriceVatScenario({
      dealerRetailPrice,
      wixRetailPrice,
      dealerVatStatus,
      wixVatStatus,
    });

    const detailPriceVat = clean(wix?.detailPriceVat, 300);
    const detailRetailPrice = cashPriceNumber(
      wix?.detailRetailPrice ?? (detailPriceVat ? extractDetailCashPrice(detailPriceVat) : null),
    );
    const detailVatStatus = wix?.detailVatStatus && wix.detailVatStatus !== "unknown"
      ? wix.detailVatStatus
      : (detailPriceVat ? classifyPublishedFinanceVat(detailPriceVat) : "unknown");
    const detailMonthlyPrice = cashPriceNumber(wix?.detailMonthlyPrice ?? wix?.detailMthPriceRaw ?? null);
    const expectedMonthly = dealerRetailPrice !== null ? calculateVfcAdvertisedMonthly(dealerRetailPrice) : null;

    const detailRetailDisagrees = dealerRetailPrice !== null
      && detailRetailPrice !== null
      && Math.abs(detailRetailPrice - dealerRetailPrice) > PENNY_TOLERANCE;
    const detailVatDisagrees = detailVatStatus !== "unknown"
      && isFinanceVatDiscrepancy(dealerVatStatus, detailVatStatus);
    const detailMonthlyDisagrees = expectedMonthly !== null
      && detailMonthlyPrice !== null
      && detailMonthlyPrice !== expectedMonthly;
    const hasDetailDiscrepancy = detailRetailDisagrees || detailVatDisagrees || detailMonthlyDisagrees;
    const detailOnlyMismatch = hasDetailDiscrepancy && !scenarioInfo.priceDiffers && !scenarioInfo.vatDiffers;

    const hasVatMismatch = scenarioInfo.vatDiffers || detailVatDisagrees;
    const hasPriceMismatch = scenarioInfo.priceDiffers || detailRetailDisagrees || detailMonthlyDisagrees;
    if (!hasVatMismatch && !hasPriceMismatch && !pendingPublicVerification) continue;

    let reconciliationMode = "vat_only";
    if (hasPriceMismatch && hasVatMismatch) {
      reconciliationMode = "combined_price_and_vat";
    } else if (hasPriceMismatch) {
      reconciliationMode = "price_only";
    } else if (hasVatMismatch) {
      reconciliationMode = "vat_only";
    } else if (pendingPublicVerification?.mode && FINANCE_RECONCILIATION_MODES.includes(pendingPublicVerification.mode)) {
      reconciliationMode = pendingPublicVerification.mode;
    }

    const effectivePriceDelta = scenarioInfo.priceDiffers
      ? scenarioInfo.priceDelta
      : (detailRetailDisagrees && dealerRetailPrice !== null && detailRetailPrice !== null
        ? Number((dealerRetailPrice - detailRetailPrice).toFixed(2))
        : scenarioInfo.priceDelta);
    const effectivePriceDifference = effectivePriceDelta !== null ? Math.abs(effectivePriceDelta) : null;
    const effectivePriceDirection = effectivePriceDelta === null || Math.abs(effectivePriceDelta) <= PENNY_TOLERANCE
      ? "unchanged"
      : effectivePriceDelta < 0
        ? "reduction"
        : "increase";

    const displayRetailPrice = wixRetailPrice ?? detailRetailPrice ?? dealerRetailPrice;
    const targetWixVatText = targetWixVatTextForDealerKit(dealer) || pendingPublicVerification?.targetWixVatText || "";
    const highRisk = isHighRiskUnderstatedVat(dealerVatStatus, wixVatStatus)
      || (detailVatDisagrees && isHighRiskUnderstatedVat(dealerVatStatus, detailVatStatus))
      || Boolean(!hasVatMismatch && pendingPublicVerification?.targetWixVatText === "+VAT");
    const priceBasis = verifyDealerKitVatPriceBasis(dealer, wixRetailPrice, wixVatStatus, { allowPriceChange: false });
    const combinedPriceBasis = verifyDealerKitVatPriceBasis(dealer, wixRetailPrice, wixVatStatus, { allowPriceChange: true });

    results.push({
      id: `vat-discrepancy-finance-${registration}`,
      pipeline: "finance",
      registration,
      title: clean(wix?.vehicleDescription || wix?.title || dealer?.title || registration, 400),
      supplierStockId: clean(dealer?.supplierStockId, 300),
      reconciliationMode,
      hasPriceDiscrepancy: hasPriceMismatch,
      hasVatDiscrepancy: hasVatMismatch,
      detailOnlyMismatch,
      hasDetailDiscrepancy,
      detailRetailDisagrees,
      detailVatDisagrees,
      detailMonthlyDisagrees,
      detailPriceVat: detailPriceVat || null,
      detailRetailPrice,
      detailRetailPriceText: detailRetailPrice !== null ? formatRetailPrice(detailRetailPrice) : null,
      detailVatStatus,
      detailVatLabel: detailVatStatus !== "unknown" ? formatPublishedVatLabel(detailVatStatus, detailPriceVat) : null,
      detailMonthlyPrice,
      expectedMonthlyPrice: expectedMonthly,
      retailPrice: displayRetailPrice,
      retailPriceText: displayRetailPrice !== null ? formatRetailPrice(displayRetailPrice) : "Not available",
      wixRetailPrice,
      wixRetailPriceText: wixRetailPrice !== null ? formatRetailPrice(wixRetailPrice) : "Not available",
      dealerRetailPrice,
      dealerRetailPriceText: dealerRetailPrice !== null ? formatRetailPrice(dealerRetailPrice) : "Not available",
      advertisedPrice: dealerRetailPrice,
      advertisedPriceText: dealerRetailPrice !== null ? formatRetailPrice(dealerRetailPrice) : "Not available",
      localPrice: detailOnlyMismatch && detailRetailPrice !== null ? detailRetailPrice : wixRetailPrice,
      localPriceText: detailOnlyMismatch && detailRetailPrice !== null
        ? formatRetailPrice(detailRetailPrice)
        : (wixRetailPrice !== null ? formatRetailPrice(wixRetailPrice) : "Not available"),
      priceDelta: effectivePriceDelta,
      priceDifference: effectivePriceDifference,
      priceDirection: effectivePriceDirection,
      vanscoIsLower: effectivePriceDirection === "reduction",
      dealerVatStatus,
      dealerSourceVatStatus: clean(dealer?.sourceVatStatus, 100),
      dealerVatLabel: formatDealerKitVatLabel(dealerVatStatus, dealer?.sourceVatStatus),
      wixVatStatus,
      wixVatRaw,
      wixVatLabel: formatPublishedVatLabel(wixVatStatus, wixVatRaw),
      targetWixVatText,
      priority: highRisk ? "high" : "standard",
      highRiskUnderstatedVat: highRisk,
      priceBasisVerified: priceBasis.ok,
      doubleVatRisk: priceBasis.doubleVatRisk,
      priceBasisBlockers: priceBasis.blockers,
      combinedPriceBasisVerified: combinedPriceBasis.ok,
      combinedPriceBasisBlockers: combinedPriceBasis.blockers,
      pendingPublicVerification: pendingPublicVerification || null,
      verificationStatus: pendingPublicVerification && !hasVatMismatch && !hasPriceMismatch
        ? "pending_public_website"
        : "discrepancy",
      sourceStatus: clean(dealer?.sourceStatus || dealer?.status, 80),
      mileage: Number.isFinite(Number(dealer?.mileage)) ? Number(dealer.mileage) : null,
      imageUrl: clean(wix?.imageUrl || dealer?.imageUrl || dealer?.primaryImage?.url, 3000),
      localStockUrl: clean(wix?.advertUrl || wix?.weblink || wix?.webLink, 3000),
      stockUrl: clean(dealer?.stockUrl || dealer?.sourceUrl, 3000),
      displayStatus: hasVatMismatch ? "vat_discrepancy" : "price_difference",
      matchStatus: hasVatMismatch ? "vat_discrepancy" : "price_difference",
    });
  }

  return results.sort((left, right) => {
    if (left.highRiskUnderstatedVat !== right.highRiskUnderstatedVat) {
      return left.highRiskUnderstatedVat ? -1 : 1;
    }
    if ((left.reconciliationMode === "combined_price_and_vat") !== (right.reconciliationMode === "combined_price_and_vat")) {
      return left.reconciliationMode === "combined_price_and_vat" ? -1 : 1;
    }
    return left.registration.localeCompare(right.registration);
  });
}

export function buildFinancePriceVatDiscrepancies(dealerKitRecords = [], wixListings = [], pipeline = "finance") {
  return buildFinanceReconciliationRecords(dealerKitRecords, wixListings, pipeline);
}

export function buildFinanceVatDiscrepancies(dealerKitRecords = [], wixListings = [], pipeline = "finance") {
  return buildFinanceReconciliationRecords(dealerKitRecords, wixListings, pipeline)
    .filter((item) => item.hasVatDiscrepancy || (
      item.pendingPublicVerification && item.pendingPublicVerification.mode !== "price_only"
    ))
    .map((item) => ({
      ...item,
      id: `vat-discrepancy-finance-${item.registration}`,
      displayStatus: "vat_discrepancy",
      matchStatus: "vat_discrepancy",
    }));
}

export function buildFinancePriceDifferences(dealerKitRecords = [], wixListings = [], pipeline = "finance") {
  return buildFinanceReconciliationRecords(dealerKitRecords, wixListings, pipeline)
    .filter((item) => item.hasPriceDiscrepancy || (
      item.pendingPublicVerification && ["price_only", "combined_price_and_vat"].includes(item.pendingPublicVerification.mode)
    ))
    .map((item) => ({
      ...item,
      id: `price-difference-finance-${item.registration}`,
      displayStatus: "price_difference",
      matchStatus: "price_difference",
    }));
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

function computeReconciledWasPriceVat({
  currentRowRetail,
  existingWasValue,
  existingDisplayValue,
  targetRetail,
  targetVatText,
  vatBasisChanged,
}) {
  const currentWas = clean(existingWasValue, 500);
  // Never keep or manufacture a cross-VAT "Was" price (e.g. comparing No VAT £12,795 to £11,995 +VAT).
  if (vatBasisChanged) {
    return currentWas ? "" : null;
  }

  const markerMatch = clean(existingDisplayValue, 500).match(WAS_PRICE_MARKER);
  const markerWas = markerMatch ? cashPriceNumber(markerMatch[0].replace(/^[^\d£]*/, "")) : null;
  const hiddenWas = currentWas ? cashPriceNumber(currentWas.replace(WAS_PRICE_MARKER, " ").trim()) : null;
  const storedWas = Math.max(hiddenWas || 0, markerWas || 0) || null;

  if (currentRowRetail !== null && targetRetail < currentRowRetail) {
    const original = Math.max(currentRowRetail, storedWas || 0);
    const nextWas = `${formatRetailPrice(original)} ${targetVatText}`.trim();
    return nextWas !== currentWas ? nextWas : null;
  }
  if (currentRowRetail !== null && targetRetail === currentRowRetail && storedWas && storedWas > targetRetail) {
    const nextWas = `${formatRetailPrice(storedWas)} ${targetVatText}`.trim();
    return nextWas !== currentWas ? nextWas : null;
  }
  if (currentRowRetail !== null && targetRetail > currentRowRetail) {
    return currentWas ? "" : null;
  }
  return null;
}

export function buildFinancePriceVatFieldPatch(
  collection,
  rowData = {},
  {
    dealerVatStatus,
    targetRetailPrice,
    currentWixVatStatus = "unknown",
    mode = "combined_price_and_vat",
    wasReferenceRetail = null,
  } = {},
) {
  const safeMode = FINANCE_RECONCILIATION_MODES.includes(mode) ? mode : "combined_price_and_vat";
  if (safeMode === "vat_only") {
    return buildFinanceVatFieldPatch(collection, rowData, {
      dealerVatStatus,
      expectedRetailPrice: targetRetailPrice,
    });
  }

  const collectionDef = typeof collection === "string"
    ? VAT_FINANCE_COLLECTIONS.find((item) => item.id === collection)
    : collection;
  if (!collectionDef || !VAT_FINANCE_COLLECTIONS.some((item) => item.id === collectionDef.id)) {
    return { error: "Collection is not approved for Finance Vans price/VAT updates.", fields: {} };
  }

  const targetVatText = dealerVatStatus === "plus_vat"
    ? "+VAT"
    : (dealerVatStatus === "no_vat" || dealerVatStatus === "inc_vat")
      ? "N/A"
      : "";
  if (!targetVatText) {
    return { error: "DealerKit VAT status is unverified. Nothing can be updated.", fields: {} };
  }

  const targetRetail = cashPriceNumber(targetRetailPrice);
  if (targetRetail === null || targetRetail < SAFE_MIN_RETAIL_PRICE || targetRetail > SAFE_MAX_RETAIL_PRICE) {
    return { error: "DealerKit retail price is missing or outside the safe Finance Vans range.", fields: {} };
  }

  const rowRetail = collectionDef.kind === "detail"
    ? extractDetailCashPrice(rowData?.priceVat)
    : cashPriceNumber(rowData?.price);
  const rowVatStatus = collectionDef.kind === "detail"
    ? classifyPublishedFinanceVat(rowData?.priceVat)
    : classifyPublishedFinanceVat(rowData?.vat);
  const effectiveCurrentVat = rowVatStatus !== "unknown" ? rowVatStatus : currentWixVatStatus;
  const vatBasisChanged = isFinanceVatDiscrepancy(dealerVatStatus, effectiveCurrentVat);

  if (safeMode === "price_only" && vatBasisChanged) {
    return {
      error: "Published VAT status differs from DealerKit. Use the combined Update Price & VAT workflow to reconcile both safely.",
      fields: {},
    };
  }

  const monthly = calculateVfcAdvertisedMonthly(targetRetail);
  if (monthly === null) {
    return { error: "Could not calculate the Finance monthly payment from DealerKit's retail price.", fields: {} };
  }

  const fields = {};

  if (collectionDef.kind === "detail") {
    const currentPriceVat = clean(rowData?.priceVat, 500);
    const nextPriceVat = `${formatRetailPrice(targetRetail)} ${targetVatText}`;
    if (currentPriceVat !== nextPriceVat) fields.priceVat = nextPriceVat;

    const currentMonthly = clean(rowData?.mthPrice, 200);
    const nextMonthly = `£${monthly}`;
    if (currentMonthly !== nextMonthly) fields.mthPrice = nextMonthly;

    const referenceRetail = cashPriceNumber(wasReferenceRetail);
    const nextWas = computeReconciledWasPriceVat({
      // A stale detail-only figure that was never advertised on the listing must not become a "Was" price.
      currentRowRetail: referenceRetail ?? rowRetail,
      existingWasValue: rowData?.[VANFINANCE_CO_WAS_PRICE_FIELD],
      existingDisplayValue: currentPriceVat,
      targetRetail,
      targetVatText,
      vatBasisChanged,
    });
    if (nextWas !== null) fields[VANFINANCE_CO_WAS_PRICE_FIELD] = nextWas;

    return {
      fields,
      retailPrice: targetRetail,
      previousRetailPrice: rowRetail,
      monthlyPrice: monthly,
      targetVatText,
      previousVatStatus: rowVatStatus,
      vatBasisChanged,
      changed: Object.keys(fields).length > 0,
    };
  }

  const currentPrice = clean(rowData?.price, 200);
  const nextPrice = formatRetailPrice(targetRetail);
  if (currentPrice !== nextPrice) fields.price = nextPrice;

  const currentVat = clean(rowData?.vat, 200);
  if (safeMode === "combined_price_and_vat" && currentVat !== targetVatText) {
    fields.vat = targetVatText;
  }

  const currentSalePrice = clean(rowData?.salePrice, 200);
  const nextSalePrice = `FROM £${monthly} P/M`;
  if (currentSalePrice !== nextSalePrice) fields.salePrice = nextSalePrice;

  if (collectionDef.id === "VANFINANCE-ALLVANS") {
    const nextWas = computeReconciledWasPriceVat({
      currentRowRetail: rowRetail,
      existingWasValue: rowData?.[VANFINANCE_CO_WAS_PRICE_FIELD],
      existingDisplayValue: `${currentPrice} ${currentVat}`.trim(),
      targetRetail,
      targetVatText,
      vatBasisChanged,
    });
    if (nextWas !== null) fields[VANFINANCE_CO_WAS_PRICE_FIELD] = nextWas;
  }

  return {
    fields,
    retailPrice: targetRetail,
    previousRetailPrice: rowRetail,
    monthlyPrice: monthly,
    targetVatText,
    previousVatStatus: rowVatStatus,
    vatBasisChanged,
    changed: Object.keys(fields).length > 0,
  };
}
