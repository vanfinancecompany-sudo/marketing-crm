// DealerKit Stock Watch Rent2Buy Vans underlying retail price discrepancy detection,
// Felix matrix recalculation, protected specials guard, persisted pending dual-website
// verification markers, and Wix patch planning.
// Strictly Rent2Buy Vans only: never alters Finance Vans pricing, protected specials,
// images, descriptions, or unrelated vehicle fields.

import { RENT2BUY_PRICE_COLLECTIONS, calculatePublishedRent2BuyPricing } from "./dealerKitPublishedPrice.js";
import {
  RENT2BUY_MATRIX_MILEAGE_BANDS,
  quoteRent2BuyMatrix,
  rent2BuyInitialRentalLadder,
  rent2BuyMaximumTerm,
} from "./rent2BuyFlexiblePricing.mjs";
import { pendingRent2BuySpecialDeal } from "./rent2BuyProtectedSpecialDeals.mjs";
import { rent2BuyRentalVatPolicy } from "./dealerKitVatPolicy.js";
import { verifyDealerKitInternalPriceBasis } from "./dealerKitVatWatch.js";
import { formatRetailPrice, normalizeFinanceRegistration } from "./vanscoWixPrice.js";
import { cashPriceNumber } from "./vfcFinancePriceMatrix.mjs";
import { parseRent2BuyMonthlyPrice } from "./rent2buyMonthlyPriceSync.js";

const clean = (value, limit = 5000) => String(value ?? "").trim().slice(0, limit);

export const RENT2BUY_WIX_COLLECTIONS = RENT2BUY_PRICE_COLLECTIONS;
export const RENT2BUY_CANONICAL_COLLECTIONS = Object.freeze(["ALLRENT2BUYVANS", "VANPAGES"]);
export const RENT2BUY_ALLOWED_PATCH_FIELDS = Object.freeze(new Set([
  "mth",
  "weekly",
  "weeklyPrice1",
  "monthlyPriceNumeric",
  "initialRental2250Vat",
  "initialRental2385Vat",
  "initialRental2085Vat",
  "intialRentalCharge",
  "numberOfMonths",
  "monthlyPayments",
  "weeklyPrice",
]));

const RESERVED_LIKE_STATUSES = new Set([
  "reserved",
  "sold",
  "deposit_taken",
  "deposit",
  "holding_deposit",
  "awaiting_delivery",
  "removed_from_dealerkit",
]);

export function parseStrictVehicleMileage(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(trimmed)) return null;
    const num = Number(trimmed.replace(/,/g, ""));
    return Number.isFinite(num) && num >= 0 && num <= 500000 ? Math.round(num) : null;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 && raw <= 500000 ? Math.round(raw) : null;
  }
  return null;
}

export function isWixStatusReservedOrHeld(statusValue) {
  const normalized = clean(statusValue, 100).toLowerCase().replace(/[\s-]+/g, "_");
  if (!normalized) return false;
  return RESERVED_LIKE_STATUSES.has(normalized) || /reserved|deposit|sold/.test(normalized);
}

const RENT2BUY_PENDING_MARKER_REGEX = /\s*\[RENT2BUY_PRICE_PUBLIC_VERIFY_PENDING:(\{[^\]]*\})\]\s*/g;
const BASE36_MONTHLY_FACTOR = (1 / 36) + (0.25 / 12);

export function normalizeRent2BuyRegistration(value) {
  return normalizeFinanceRegistration(value);
}

export function stripRent2BuyPendingVerificationMarker(notes = "") {
  return String(notes ?? "").replace(RENT2BUY_PENDING_MARKER_REGEX, " ").replace(/\s+/g, " ").trim();
}

export function parseRent2BuyPendingVerification(notes = "") {
  const text = String(notes ?? "");
  let match = null;
  let lastJson = null;
  const regex = new RegExp(RENT2BUY_PENDING_MARKER_REGEX.source, "g");
  while ((match = regex.exec(text)) !== null) {
    lastJson = match[1];
  }
  if (!lastJson) return null;
  try {
    const parsed = JSON.parse(lastJson);
    if (!parsed || typeof parsed !== "object") return null;
    const targetMonthlyExVat = Number(parsed.targetMonthlyExVat);
    if (!Number.isFinite(targetMonthlyExVat) || targetMonthlyExVat <= 0) return null;
    return {
      targetMonthlyExVat,
      targetInitialExVat: Number.isFinite(Number(parsed.targetInitialExVat)) ? Number(parsed.targetInitialExVat) : null,
      targetTermMonths: Number.isFinite(Number(parsed.targetTermMonths)) ? Number(parsed.targetTermMonths) : null,
      dealerRetailPrice: cashPriceNumber(parsed.dealerRetailPrice),
      previousUnderlyingRetailPrice: cashPriceNumber(parsed.previousUnderlyingRetailPrice),
      traceId: clean(parsed.traceId, 120) || "",
      updatedAt: clean(parsed.updatedAt, 80) || "",
      vfcVerified: parsed.vfcVerified === true,
      standaloneVerified: parsed.standaloneVerified === true,
      vfcCalculatorVerified: parsed.vfcCalculatorVerified === true,
      standaloneCalculatorVerified: parsed.standaloneCalculatorVerified === true,
      crmMirrorSynced: parsed.crmMirrorSynced === true,
      observedVfcMonthly: Number.isFinite(Number(parsed.observedVfcMonthly)) ? Number(parsed.observedVfcMonthly) : null,
      observedStandaloneMonthly: Number.isFinite(Number(parsed.observedStandaloneMonthly)) ? Number(parsed.observedStandaloneMonthly) : null,
      error: clean(parsed.error, 400) || "Public Rent2Buy websites and quote calculators have not yet confirmed the updated rental pricing.",
    };
  } catch {
    return null;
  }
}

export function encodeRent2BuyPendingVerificationInNotes(existingNotes = "", pendingState = {}) {
  const baseNotes = stripRent2BuyPendingVerificationMarker(existingNotes);
  const compact = {
    targetMonthlyExVat: Number(pendingState?.targetMonthlyExVat) || null,
    targetInitialExVat: Number.isFinite(Number(pendingState?.targetInitialExVat)) ? Number(pendingState.targetInitialExVat) : null,
    targetTermMonths: Number.isFinite(Number(pendingState?.targetTermMonths)) ? Number(pendingState.targetTermMonths) : null,
    dealerRetailPrice: cashPriceNumber(pendingState?.dealerRetailPrice),
    previousUnderlyingRetailPrice: cashPriceNumber(pendingState?.previousUnderlyingRetailPrice),
    traceId: clean(pendingState?.traceId, 120),
    updatedAt: clean(pendingState?.updatedAt, 80) || new Date().toISOString(),
    vfcVerified: pendingState?.vfcVerified === true,
    standaloneVerified: pendingState?.standaloneVerified === true,
    vfcCalculatorVerified: pendingState?.vfcCalculatorVerified === true,
    standaloneCalculatorVerified: pendingState?.standaloneCalculatorVerified === true,
    crmMirrorSynced: pendingState?.crmMirrorSynced === true,
    observedVfcMonthly: Number.isFinite(Number(pendingState?.observedVfcMonthly)) ? Number(pendingState.observedVfcMonthly) : null,
    observedStandaloneMonthly: Number.isFinite(Number(pendingState?.observedStandaloneMonthly)) ? Number(pendingState.observedStandaloneMonthly) : null,
    error: clean(pendingState?.error, 300).replace(/[\[\]]/g, ""),
  };
  const marker = `[RENT2BUY_PRICE_PUBLIC_VERIFY_PENDING:${JSON.stringify(compact)}]`;
  return baseNotes ? `${baseNotes} ${marker}` : marker;
}

export function parseRent2BuyMonthlyValue(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 && raw <= 10000 ? raw : null;
  }
  const fromText = parseRent2BuyMonthlyPrice(raw);
  if (fromText !== null) return fromText;
  const plain = Number(clean(raw, 100).replace(/,/g, ""));
  return Number.isFinite(plain) && plain > 0 && plain <= 10000 ? plain : null;
}

export function parseRent2BuyInitialValue(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  const text = clean(raw, 200);
  const match = text.match(/£\s*([0-9][0-9,]*(?:\.\d{1,2})?)/);
  const value = match ? Number(match[1].replace(/,/g, "")) : Number(text.replace(/[^0-9.]/g, ""));
  return Number.isFinite(value) && value > 0 && value <= 50000 ? value : null;
}

export function parseRent2BuyTermValue(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return [12, 18, 24, 30, 36, 42, 48].includes(raw) ? raw : null;
  const text = clean(raw, 100);
  const match = text.match(/(?:x\s*(\d{2})|(\d{2})\s*(?:x|m|mth|month))/i) || text.match(/^(\d{2})$/);
  const months = match ? Number(match[1] || match[2]) : null;
  return Number.isFinite(months) && [12, 18, 24, 30, 36, 42, 48].includes(months) ? months : null;
}

function isSourceUnavailable(record = {}) {
  const status = clean(record?.sourceLifecycleStatus || record?.sourceStatus || record?.status, 80)
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return RESERVED_LIKE_STATUSES.has(status);
}

export function extractRegistrationYear(vehicle = {}) {
  const direct = Number(vehicle?.year ?? vehicle?.registrationYear);
  if (Number.isInteger(direct) && direct >= 2000 && direct <= 2100) return direct;
  const yearText = clean(vehicle?.year || vehicle?.plateYear || "", 40);
  const fourDigit = yearText.match(/(20\d{2}|19\d{2})/);
  if (fourDigit) return Number(fourDigit[1]);
  const reg = normalizeRent2BuyRegistration(vehicle?.registration);
  const plateMatch = reg.match(/^[A-Z]{2}(\d{2})[A-Z]{3}$/);
  if (!plateMatch) return null;
  const code = Number(plateMatch[1]);
  if (code >= 51) return 2000 + (code - 50);
  return 2000 + code;
}

function roundToFive(value) {
  return Math.round(value / 5) * 5;
}

/**
 * Infers the existing underlying retail price used to calculate a published Rent2Buy rental price,
 * explicitly distinguishing confirmed historical retail prices from inferred estimates and legacy
 * pre-matrix pricing. Never compares DealerKit retail price against monthly rental payments.
 */
export function inferPublishedRent2BuyUnderlyingRetail({
  publishedMonthly = null,
  publishedInitial = null,
  publishedTerm = null,
  knownFinanceRetailPrice = null,
  registrationYear = null,
  mileage = null,
  currentYear = new Date().getUTCFullYear(),
} = {}) {
  const monthly = parseRent2BuyMonthlyValue(publishedMonthly);
  const initial = parseRent2BuyInitialValue(publishedInitial);
  const term = parseRent2BuyTermValue(publishedTerm);
  const strictMileage = parseStrictVehicleMileage(mileage);
  const legacyThreeXInitial = Boolean(
    monthly !== null
    && initial !== null
    && initial > 1000
    && Math.abs(initial - monthly * 3) <= 3,
  );
  const legacyPreMatrix = Boolean(
    (monthly !== null && monthly % 5 !== 0)
    || (initial !== null && initial % 10 !== 0)
    || legacyThreeXInitial,
  );

  // 1. Check whether the known published Finance retail price exactly reproduces the published Rent2Buy terms.
  const financeRetail = cashPriceNumber(knownFinanceRetailPrice);
  if (!legacyPreMatrix && financeRetail !== null && registrationYear && strictMileage !== null && monthly !== null) {
    const candidate = quoteRent2BuyMatrix({
      retailPrice: financeRetail,
      registrationYear,
      vehicleMileage: strictMileage,
      termMonths: term || undefined,
      milesPerMonth: 1000,
      currentYear,
    });
    if (candidate?.status === "ok"
      && candidate.monthlyExVat === monthly
      && (initial === null || candidate.initialExVat === initial)) {
      return {
        amount: financeRetail,
        confirmedAmount: financeRetail,
        estimatedAmount: null,
        exact: true,
        source: "matched_published_retail",
        label: `${formatRetailPrice(financeRetail)} (confirmed published retail basis)`,
        legacyPreMatrix: false,
      };
    }
  }

  // 2. Legacy pre-matrix pricing (36m/48m pre-Felix formula where monthly did not include -£100 mileage offset, or 3x monthly upfront).
  if (legacyPreMatrix) {
    if (initial !== null && initial > 1000 && !legacyThreeXInitial) {
      const estimated = roundToFive(initial / (3 * BASE36_MONTHLY_FACTOR));
      return {
        amount: estimated,
        confirmedAmount: null,
        estimatedAmount: estimated,
        exact: false,
        source: "legacy_pre_matrix",
        label: `Legacy pre-matrix pricing (estimated ~${formatRetailPrice(estimated)} — not a stored historical retail price)`,
        legacyPreMatrix: true,
      };
    }
    if (monthly !== null) {
      const effectiveTerm = term || 36;
      const factor = (1 / effectiveTerm) + (0.25 / 12);
      const estimated = roundToFive(monthly / factor);
      return {
        amount: estimated,
        confirmedAmount: null,
        estimatedAmount: estimated,
        exact: false,
        source: "legacy_pre_matrix",
        label: `Legacy pre-matrix pricing (estimated ~${formatRetailPrice(estimated)} — not a stored historical retail price)`,
        legacyPreMatrix: true,
      };
    }
  }

  // 3. Invert the Felix matrix cleanly using initial rental (when above the £1,000 floor) and/or monthly payment.
  if (initial !== null && initial > 1000) {
    const derived = roundToFive(initial / (3 * BASE36_MONTHLY_FACTOR));
    return {
      amount: derived,
      confirmedAmount: null,
      estimatedAmount: derived,
      exact: false,
      source: "estimated_from_matrix",
      label: `Estimated ~${formatRetailPrice(derived)} (inferred from published Rent2Buy matrix — not an exact stored retail price)`,
      legacyPreMatrix: false,
    };
  }

  if (monthly !== null) {
    const effectiveTerm = term
      || (registrationYear && strictMileage !== null
        ? rent2BuyMaximumTerm({ registrationYear, vehicleMileage: strictMileage, milesPerMonth: 1000, currentYear })
        : null)
      || 36;
    const factor = (1 / effectiveTerm) + (0.25 / 12);
    // Monthly is rounded up to the next £5 from (retail * factor - 100), so midpoint is monthly - 2.5.
    const derived = roundToFive((monthly - 2.5 + 100) / factor);
    return {
      amount: derived > 0 ? derived : null,
      confirmedAmount: null,
      estimatedAmount: derived > 0 ? derived : null,
      exact: false,
      source: "estimated_from_matrix",
      label: derived > 0
        ? `Estimated ~${formatRetailPrice(derived)} (inferred from published Rent2Buy matrix — not an exact stored retail price)`
        : "Not determinable",
      legacyPreMatrix: false,
    };
  }

  return {
    amount: null,
    confirmedAmount: null,
    estimatedAmount: null,
    exact: false,
    source: "unavailable",
    label: "Not determinable",
    legacyPreMatrix: false,
  };
}

export function buildRent2BuyMatrixBandsPreview(vehicle = {}, currentYear = new Date().getUTCFullYear()) {
  const retailPrice = cashPriceNumber(vehicle?.retailPrice ?? vehicle?.advertisedPrice);
  const registrationYear = extractRegistrationYear(vehicle);
  const mileage = parseStrictVehicleMileage(vehicle?.mileage);
  if (retailPrice === null || !registrationYear || mileage === null) {
    return null;
  }

  const defaultQuote = quoteRent2BuyMatrix({
    retailPrice,
    registrationYear,
    vehicleMileage: mileage,
    milesPerMonth: 1000,
    currentYear,
  });
  if (defaultQuote?.status !== "ok") return null;

  const initialLadder = rent2BuyInitialRentalLadder(retailPrice);
  const mileageBands = RENT2BUY_MATRIX_MILEAGE_BANDS.map((milesPerMonth) => {
    const maxTerm = rent2BuyMaximumTerm({ registrationYear, vehicleMileage: mileage, milesPerMonth, currentYear });
    const quote = maxTerm
      ? quoteRent2BuyMatrix({
        retailPrice,
        registrationYear,
        vehicleMileage: mileage,
        termMonths: maxTerm,
        milesPerMonth,
        currentYear,
      })
      : null;
    return {
      milesPerMonth,
      maximumTermMonths: maxTerm,
      monthlyExVat: quote?.status === "ok" ? quote.monthlyExVat : null,
      monthlyIncVat: quote?.status === "ok" ? quote.monthlyIncVat : null,
    };
  });

  return {
    retailPrice,
    registrationYear,
    mileage,
    vatPolicy: rent2BuyRentalVatPolicy(vehicle?.sourceVatStatus || vehicle?.vatStatus),
    defaultQuote,
    minimumInitialExVat: initialLadder?.minimumExVat ?? defaultQuote.minimumInitialExVat,
    initialRentalOptionsExVat: initialLadder?.optionsExVat ?? defaultQuote.initialRentalOptionsExVat,
    maximumTermMonths: defaultQuote.maximumTermMonths,
    mileageBands,
  };
}

function formatRent2BuyAmount(amount) {
  return Number(amount).toLocaleString("en-GB", { maximumFractionDigits: 0 });
}

function formatRent2BuyIncVat(amount) {
  const value = Number(amount);
  return Number.isInteger(value)
    ? value.toLocaleString("en-GB")
    : value.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function buildRent2BuyMatrixFieldPatch(collection, rowData = {}, { pricing } = {}) {
  const collectionDef = typeof collection === "string"
    ? RENT2BUY_WIX_COLLECTIONS.find((item) => item.id === collection)
    : collection;
  if (!collectionDef || !RENT2BUY_WIX_COLLECTIONS.some((item) => item.id === collectionDef.id)) {
    return { error: "Collection is not approved for Rent2Buy price updates.", fields: {} };
  }
  if (!pricing || !Number.isFinite(Number(pricing.monthly)) || !Number.isFinite(Number(pricing.upfront))) {
    return { error: "Authoritative Felix matrix Rent2Buy pricing could not be calculated.", fields: {} };
  }

  const fields = {};
  if (collectionDef.kind === "detail") {
    const nextInitial = `£${formatRent2BuyAmount(pricing.upfront)} +Vat (£${formatRent2BuyIncVat(pricing.upfrontIncVat)} INC VAT)`;
    const nextMonths = `${pricing.followingPayments}X MONTHLY PAYMENTS`;
    const nextMonthly = `£${pricing.monthly} +Vat (£${formatRent2BuyIncVat(pricing.monthlyIncVat)} INC VAT)`;
    const nextWeeklyPrice = `£${pricing.monthly} P/M`;

    if (clean(rowData?.intialRentalCharge, 200) !== nextInitial) fields.intialRentalCharge = nextInitial;
    if (clean(rowData?.numberOfMonths, 200) !== nextMonths) fields.numberOfMonths = nextMonths;
    if (clean(rowData?.monthlyPayments, 200) !== nextMonthly) fields.monthlyPayments = nextMonthly;
    if (clean(rowData?.weeklyPrice, 200) !== nextWeeklyPrice) fields.weeklyPrice = nextWeeklyPrice;

    return { fields, changed: Object.keys(fields).length > 0 };
  }

  const nextMth = `£${pricing.monthly} PM`;
  const nextWeekly = `x${pricing.followingPayments}`;
  const nextInitial = `INITIAL RENTAL £${formatRent2BuyAmount(pricing.upfront)} +VAT`;

  if (clean(rowData?.mth, 100) !== nextMth) fields.mth = nextMth;
  if (clean(rowData?.weekly, 100) !== nextWeekly) fields.weekly = nextWeekly;
  // Keep legacy weeklyPrice1 term field consistent whenever present on the Wix listing row.
  const hasWeeklyPrice1 = Object.prototype.hasOwnProperty.call(rowData || {}, "weeklyPrice1") && clean(rowData?.weeklyPrice1, 100) !== "";
  if (hasWeeklyPrice1 && clean(rowData?.weeklyPrice1, 100) !== nextWeekly) {
    fields.weeklyPrice1 = nextWeekly;
  }
  if (collectionDef.initialField && clean(rowData?.[collectionDef.initialField], 200) !== nextInitial) {
    fields[collectionDef.initialField] = nextInitial;
  }
  if (collectionDef.id === "ALLRENT2BUYVANS" && Number(rowData?.monthlyPriceNumeric) !== Number(pricing.monthly)) {
    fields.monthlyPriceNumeric = Number(pricing.monthly);
  }

  return { fields, changed: Object.keys(fields).length > 0 };
}

export function inspectRent2BuyPriceDifferences(
  dealerKitRecords = [],
  wixListings = [],
  {
    pipeline = "rent2buy",
    activeManualSpecials = [],
    financeListings = [],
    currentYear = new Date().getUTCFullYear(),
  } = {},
) {
  if (clean(pipeline, 30).toLowerCase() !== "rent2buy") {
    return { discrepancies: [], protectedSpecials: [], ambiguousRecords: [] };
  }

  const manualSpecialByReg = new Map();
  for (const deal of Array.isArray(activeManualSpecials) ? activeManualSpecials : []) {
    if (deal?.enabled === false) continue;
    const reg = normalizeRent2BuyRegistration(deal?.registration);
    if (reg) manualSpecialByReg.set(reg, deal);
  }

  const financeRetailByReg = new Map();
  for (const fin of Array.isArray(financeListings) ? financeListings : []) {
    const reg = normalizeRent2BuyRegistration(fin?.registration || fin?.cmsTitle || fin?.title);
    const retail = cashPriceNumber(fin?.price ?? fin?.priceText ?? null);
    if (reg && retail !== null) financeRetailByReg.set(reg, retail);
  }

  const sourceByRegistration = new Map();
  for (const record of Array.isArray(dealerKitRecords) ? dealerKitRecords : []) {
    const registration = normalizeRent2BuyRegistration(record?.registration);
    if (!registration || record?.isCurrentlyOnVansco === false) continue;
    const stockId = clean(record?.supplierStockId, 300);
    if (!stockId) continue;
    const group = sourceByRegistration.get(registration) || new Map();
    group.set(stockId, record);
    sourceByRegistration.set(registration, group);
  }

  const seenRegistrations = new Set();
  const discrepancies = [];
  const protectedSpecials = [];
  const ambiguousRecords = [];

  for (const wix of Array.isArray(wixListings) ? wixListings : []) {
    const registration = normalizeRent2BuyRegistration(wix?.registration || wix?.cmsTitle || wix?.title);
    if (!registration || seenRegistrations.has(registration)) continue;
    if (wix?.publishStatus && clean(wix.publishStatus, 30).toUpperCase() !== "PUBLISHED") continue;
    seenRegistrations.add(registration);

    const legacySpecial = pendingRent2BuySpecialDeal(registration);
    const manualSpecial = manualSpecialByReg.get(registration) || null;
    if (legacySpecial || manualSpecial) {
      protectedSpecials.push({
        registration,
        source: legacySpecial ? "protected_legacy" : "approved_manual_special",
        special: legacySpecial || manualSpecial,
      });
      continue;
    }

    const group = sourceByRegistration.get(registration);
    if (!group || group.size === 0) {
      ambiguousRecords.push({
        registration,
        reason: "no_current_dealerkit_match",
        message: "Published on Rent2Buy Wix with no matching active DealerKit stock record.",
        wixMonthly: parseRent2BuyMonthlyValue(wix?.monthly ?? wix?.mth),
      });
      continue;
    }
    if (group.size > 1) {
      ambiguousRecords.push({
        registration,
        reason: "duplicate_dealerkit_identity",
        message: "Multiple DealerKit stock records matched this registration.",
      });
      continue;
    }

    const dealer = [...group.values()][0];
    if (isSourceUnavailable(dealer) || isWixStatusReservedOrHeld(wix?.status)) continue;

    const pendingPublicVerification = dealer?.rent2buyPublicVerificationPending
      || parseRent2BuyPendingVerification(dealer?.notes);

    const dealerRetailPrice = cashPriceNumber(dealer?.advertisedPrice ?? dealer?.retailPrice ?? null);
    const registrationYear = extractRegistrationYear(dealer);
    const dealerMileage = parseStrictVehicleMileage(dealer?.mileage);
    const wixMileage = parseStrictVehicleMileage(wix?.mileage);
    const mileage = dealerMileage ?? wixMileage;
    const publishedMonthly = parseRent2BuyMonthlyValue(wix?.monthly ?? wix?.mth);
    const publishedInitial = parseRent2BuyInitialValue(wix?.initialRental ?? wix?.initialRental2250Vat ?? null);
    const publishedTerm = parseRent2BuyTermValue(wix?.termMonths ?? wix?.weekly ?? wix?.week ?? null);

    if (dealerRetailPrice === null || !registrationYear || mileage === null || publishedMonthly === null) {
      ambiguousRecords.push({
        registration,
        reason: dealerMileage === null && wixMileage === null ? "missing_or_invalid_mileage" : "incomplete_pricing_inputs",
        message: dealerMileage === null && wixMileage === null
          ? "Vehicle mileage is missing or invalid; Felix matrix term eligibility cannot be calculated safely."
          : "Missing DealerKit retail price, registration year, mileage, or published Rent2Buy monthly figure.",
      });
      continue;
    }

    const expectedPricing = calculatePublishedRent2BuyPricing({
      retailPrice: dealerRetailPrice,
      registrationYear,
      mileage,
      currentYear,
    });
    if (!expectedPricing) {
      ambiguousRecords.push({
        registration,
        reason: "matrix_unavailable",
        message: "Authoritative Rent2Buy matrix could not calculate terms for this vehicle.",
      });
      continue;
    }

    const monthlyDiffers = publishedMonthly !== expectedPricing.monthly;
    const initialDiffers = publishedInitial !== null && publishedInitial !== expectedPricing.upfront;
    const termDiffers = publishedTerm !== null && publishedTerm !== expectedPricing.followingPayments;
    const hasMismatch = monthlyDiffers || initialDiffers || termDiffers;

    if (!hasMismatch && !pendingPublicVerification) continue;

    const underlying = inferPublishedRent2BuyUnderlyingRetail({
      publishedMonthly,
      publishedInitial,
      publishedTerm,
      knownFinanceRetailPrice: financeRetailByReg.get(registration) ?? null,
      registrationYear,
      mileage,
      currentYear,
    });

    const confirmedRetailDelta = underlying.exact && underlying.confirmedAmount !== null
      ? Number((dealerRetailPrice - underlying.confirmedAmount).toFixed(2))
      : null;
    const estimatedRetailDelta = !underlying.exact && underlying.estimatedAmount !== null
      ? Number((dealerRetailPrice - underlying.estimatedAmount).toFixed(2))
      : null;
    const retailPriceDelta = confirmedRetailDelta ?? estimatedRetailDelta;

    let priceBasisCategory = "estimated_retail_drift";
    if (underlying.legacyPreMatrix) {
      priceBasisCategory = "legacy_matrix_difference";
    } else if (termDiffers) {
      priceBasisCategory = "term_eligibility_change";
    } else if (underlying.exact) {
      priceBasisCategory = "confirmed_retail_change";
    }

    const retailPriceDirection = priceBasisCategory === "legacy_matrix_difference"
      ? "legacy_matrix_difference"
      : priceBasisCategory === "term_eligibility_change"
        ? "term_realignment"
        : retailPriceDelta === null || Math.abs(retailPriceDelta) < 25
          ? "matrix_realignment"
          : retailPriceDelta < 0
            ? "reduction"
            : "increase";

    const priceBasis = verifyDealerKitInternalPriceBasis(dealer);

    discrepancies.push({
      id: `price-difference-rent2buy-${registration}`,
      pipeline: "rent2buy",
      registration,
      title: clean(dealer?.title || wix?.vehicleDescription || wix?.title || registration, 400),
      supplierStockId: clean(dealer?.supplierStockId, 300),
      registrationYear,
      mileage,
      priceBasisCategory,
      retailPriceChangeConfirmed: underlying.exact,
      confirmedPriorRetailPrice: underlying.confirmedAmount,
      estimatedPriorRetailPrice: underlying.estimatedAmount,
      existingUnderlyingRetailPrice: underlying.amount,
      existingUnderlyingRetailText: underlying.amount !== null
        ? (underlying.exact ? formatRetailPrice(underlying.amount) : `~${formatRetailPrice(underlying.amount)} (estimated)`)
        : "Not determinable",
      existingUnderlyingRetailLabel: underlying.label,
      existingUnderlyingRetailSource: underlying.source,
      legacyPreMatrix: underlying.legacyPreMatrix,
      dealerRetailPrice,
      dealerRetailPriceText: formatRetailPrice(dealerRetailPrice),
      advertisedPrice: dealerRetailPrice,
      advertisedPriceText: formatRetailPrice(dealerRetailPrice),
      confirmedRetailDelta,
      estimatedRetailDelta,
      retailPriceDelta,
      retailPriceDifference: retailPriceDelta !== null ? Math.abs(retailPriceDelta) : null,
      retailPriceDirection,
      currentMonthlyExVat: publishedMonthly,
      proposedMonthlyExVat: expectedPricing.monthly,
      monthlyDelta: expectedPricing.monthly - publishedMonthly,
      currentInitialExVat: publishedInitial,
      proposedInitialExVat: expectedPricing.upfront,
      currentTermMonths: publishedTerm,
      proposedTermMonths: expectedPricing.followingPayments,
      monthlyDiffers,
      initialDiffers,
      termDiffers,
      priceBasisVerified: priceBasis.ok,
      priceBasisBlockers: priceBasis.blockers,
      pendingPublicVerification: pendingPublicVerification || null,
      verificationStatus: pendingPublicVerification && !hasMismatch ? "pending_public_website" : "discrepancy",
      sourceStatus: clean(dealer?.sourceStatus || dealer?.status, 80),
      imageUrl: clean(wix?.imageUrl || dealer?.imageUrl || dealer?.primaryImage?.url, 3000),
      localStockUrl: clean(wix?.advertUrl || wix?.weblink || wix?.webLink, 3000),
      stockUrl: clean(dealer?.stockUrl || dealer?.sourceUrl, 3000),
      displayStatus: "price_difference",
      matchStatus: "price_difference",
    });
  }

  discrepancies.sort((left, right) => {
    const leftDiff = Math.abs(left.monthlyDelta || 0);
    const rightDiff = Math.abs(right.monthlyDelta || 0);
    if (leftDiff !== rightDiff) return rightDiff - leftDiff;
    return left.registration.localeCompare(right.registration);
  });

  return { discrepancies, protectedSpecials, ambiguousRecords };
}

export function buildRent2BuyPriceDifferences(dealerKitRecords = [], wixListings = [], options = {}) {
  return inspectRent2BuyPriceDifferences(dealerKitRecords, wixListings, options).discrepancies;
}
