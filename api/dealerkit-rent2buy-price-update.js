import { confirmDealerKitMirrorUpdate } from "../lib/dealerKitMirrorConfirmation.js";
import { createHash } from "node:crypto";
import { fetchDealerKitStockDetail } from "./_dealerkit-stock-adapter.js";
import {
  controlledWixConfiguration,
  controlledWixRequest,
  queryControlledRegistrationItems,
} from "./_dealerkit-controlled-publish-state.js";
import { wixItemPublishStatus } from "../lib/dealerKitControlledPublishPlan.js";
import {
  WATCH_TABLE,
  cacheRowToActionPayload,
  getSupabaseServiceAdmin,
  normalizeRegistration,
} from "./_vansco-cache-utils.js";
import { writeStockWatchActionLog, createStockWatchTraceId } from "./_stock-watch-action-log.js";
import { calculatePublishedRent2BuyPricing } from "../lib/dealerKitPublishedPrice.js";
import { pendingRent2BuySpecialDeal } from "../lib/rent2BuyProtectedSpecialDeals.mjs";
import { rent2BuyInitialRentalLadder } from "../lib/rent2BuyFlexiblePricing.mjs";
import { normalizeAdvertisedRent2BuyInitialRental } from "../lib/rent2BuyInitialRental.js";
import { formatRetailPrice } from "../lib/vanscoWixPrice.js";
import { parseRent2BuyMonthlyPrice } from "../lib/rent2buyMonthlyPriceSync.js";
import { verifyDealerKitInternalPriceBasis } from "../lib/dealerKitVatWatch.js";
import {
  RENT2BUY_ALLOWED_PATCH_FIELDS,
  RENT2BUY_CANONICAL_COLLECTIONS,
  RENT2BUY_WIX_COLLECTIONS,
  buildRent2BuyMatrixBandsPreview,
  buildRent2BuyMatrixFieldPatch,
  encodeRent2BuyPendingVerificationInNotes,
  extractRegistrationYear,
  inferPublishedRent2BuyUnderlyingRetail,
  isWixStatusReservedOrHeld,
  normalizeRent2BuyRegistration,
  parseRent2BuyInitialValue,
  parseRent2BuyMonthlyValue,
  parseRent2BuyTermValue,
  parseStrictVehicleMileage,
  stripRent2BuyPendingVerificationMarker,
} from "../lib/dealerKitRent2BuyPriceWatch.js";

const clean = (value, limit = 1000) => String(value ?? "").trim().slice(0, limit);
const API_KEY_HEADER = "x-marketing-customer-database-key";
const DEFAULT_VFC_ORIGIN = "https://www.vanfinancecompany.co.uk";
const DEFAULT_STANDALONE_R2B_ORIGIN = "https://www.rent2buyvans.co.uk";
const SPECIAL_DEALS_TABLE = "rent2buy_special_deals";

export class Rent2BuyPriceUpdateError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function isRent2BuyWriteEnvironmentAllowed(environment = process.env) {
  return clean(environment?.VERCEL_ENV, 40).toLowerCase() === "production"
    && environment?.DEALERKIT_RENT2BUY_PRICE_UPDATE_DISABLED !== "true";
}

function authorised(request, environment = process.env) {
  const expected = clean(environment.MARKETING_CUSTOMER_DATABASE_API_KEY, 2000);
  const header = clean(request.headers?.[API_KEY_HEADER], 2000);
  const bearer = clean(request.headers?.authorization, 2200).replace(/^Bearer\s+/i, "");
  return Boolean(expected && (header === expected || bearer === expected));
}

function parseBody(body) {
  if (!body) return {};
  if (typeof body === "string") {
    try { return JSON.parse(body); }
    catch { throw new Rent2BuyPriceUpdateError(400, "The request body is not valid JSON."); }
  }
  return body;
}

function checkedInput(body) {
  const request = parseBody(body);
  const pipeline = clean(request.pipeline || "rent2buy", 32).toLowerCase();
  if (pipeline !== "rent2buy") {
    throw new Rent2BuyPriceUpdateError(400, "Rent2Buy price updates are restricted to Rent2Buy Vans only.");
  }
  const registration = normalizeRent2BuyRegistration(request.registration);
  const supplierStockId = clean(request.supplierStockId || request.supplier_stock_id, 300);
  if (!/^[A-Z0-9]{5,8}$/.test(registration) || !supplierStockId) {
    throw new Rent2BuyPriceUpdateError(400, "A valid Rent2Buy Van registration and DealerKit stock ID are required.");
  }
  return { ...request, pipeline: "rent2buy", registration, supplierStockId };
}

export async function loadActiveManualSpecialDeal(registration, { getSupabase = getSupabaseServiceAdmin } = {}) {
  const reg = normalizeRent2BuyRegistration(registration);
  if (!reg) return null;
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from(SPECIAL_DEALS_TABLE)
    .select("registration,monthly_ex_vat,initial_ex_vat,term_months,enabled,source_stock_id,updated_at")
    .eq("registration", reg)
    .eq("enabled", true)
    .limit(1)
    .maybeSingle();
  if (error) {
    throw new Rent2BuyPriceUpdateError(
      503,
      `Could not verify Rent2Buy manual special deal protection for ${reg}. Failing closed so protected pricing is never overwritten.`,
      { code: "manual_special_lookup_failed", cause: clean(error?.message || error, 300) },
    );
  }
  return data || null;
}

async function assertNotProtectedSpecial(registration, dependencies = {}) {
  const legacySpecial = pendingRent2BuySpecialDeal(registration);
  if (legacySpecial) {
    return { protected: true, source: "protected_legacy", deal: legacySpecial };
  }
  const loader = dependencies.loadManualSpecial || loadActiveManualSpecialDeal;
  const manualSpecial = await loader(registration, dependencies);
  if (manualSpecial) {
    return { protected: true, source: "approved_manual_special", deal: manualSpecial };
  }
  return { protected: false, source: null, deal: null };
}

async function liveDealerKitVehicle(input, fetchDetail = fetchDealerKitStockDetail) {
  let vehicle;
  try {
    vehicle = await fetchDetail(input.supplierStockId, { specifications: false });
  } catch (error) {
    throw new Rent2BuyPriceUpdateError(502, `DealerKit could not be rechecked: ${clean(error?.message, 500) || "request failed"}`);
  }
  if (normalizeRent2BuyRegistration(vehicle?.registration) !== input.registration
    || clean(vehicle?.supplierStockId, 300) !== input.supplierStockId) {
    throw new Rent2BuyPriceUpdateError(409, "DealerKit stock ID or registration changed. Refresh Stock Watch before updating Rent2Buy price.");
  }
  const status = clean(vehicle?.status || vehicle?.sourceStatus, 80).toLowerCase().replace(/[\s-]+/g, "_");
  if (!["available", "in_stock", "due_in"].includes(status)) {
    throw new Rent2BuyPriceUpdateError(409, "DealerKit does not currently show this Rent2Buy van as available. Nothing was changed.");
  }
  return vehicle;
}

async function readPublishedWixRow(configuration, collectionId, registration, query = queryControlledRegistrationItems) {
  const rows = await query(configuration, collectionId, registration);
  const published = rows.filter((item) => wixItemPublishStatus(item) === "PUBLISHED");
  if (published.length > 1) {
    throw new Rent2BuyPriceUpdateError(409, `Multiple published Wix records found in ${collectionId} for ${registration}. Resolve duplicates before updating Rent2Buy price.`);
  }
  if (!published.length) {
    if (rows.some((item) => !wixItemPublishStatus(item))) {
      throw new Rent2BuyPriceUpdateError(409, `Wix publish status could not be verified in ${collectionId}.`);
    }
    return null;
  }
  const item = published[0];
  if (!item?.id) {
    throw new Rent2BuyPriceUpdateError(409, `Missing published Wix item ID in ${collectionId}.`);
  }
  return item;
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertAllowedFields(fields = {}) {
  for (const key of Object.keys(fields)) {
    if (!RENT2BUY_ALLOWED_PATCH_FIELDS.has(key)) {
      throw new Rent2BuyPriceUpdateError(500, `Field "${key}" is not permitted in a Rent2Buy price update.`);
    }
  }
}

function fingerprintFor(input, pricing, priceBasis, targets) {
  const payload = {
    pipeline: "rent2buy",
    registration: input.registration,
    supplierStockId: input.supplierStockId,
    dealerRetailPrice: priceBasis?.dealerRetailPrice ?? null,
    dealerCashPrice: priceBasis?.dealerCashPrice ?? null,
    priceBasisOk: Boolean(priceBasis?.ok),
    monthly: pricing?.monthly ?? null,
    upfront: pricing?.upfront ?? null,
    followingPayments: pricing?.followingPayments ?? null,
    targets: targets.map((item) => ({
      collectionId: item.collectionId,
      itemId: item.itemId,
      current: item.current,
      proposed: item.proposed,
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export async function buildRent2BuyPricePreview(input, dependencies = {}) {
  const checked = checkedInput(input);
  const config = dependencies.configuration || controlledWixConfiguration();
  const query = dependencies.query || queryControlledRegistrationItems;
  const currentYear = dependencies.currentYear || new Date().getUTCFullYear();

  const protection = await assertNotProtectedSpecial(checked.registration, dependencies);
  const vehicle = await liveDealerKitVehicle(checked, dependencies.fetchDetail);
  const priceBasis = verifyDealerKitInternalPriceBasis(vehicle);
  const registrationYear = extractRegistrationYear(vehicle);
  const mileage = parseStrictVehicleMileage(vehicle?.mileage);

  if (mileage === null) {
    priceBasis.blockers.push({
      code: "rent2buy_mileage_unverified",
      message: "DealerKit mileage is missing or invalid; Felix matrix term eligibility cannot be calculated safely.",
    });
    priceBasis.ok = false;
  }
  if (!registrationYear) {
    priceBasis.blockers.push({
      code: "rent2buy_vehicle_eligibility_unverified",
      message: "DealerKit registration year is missing or invalid; Felix matrix terms cannot be verified safely.",
    });
    priceBasis.ok = false;
  }
  if (protection.protected) {
    priceBasis.blockers.push({
      code: protection.source === "protected_legacy" ? "protected_special_deal" : "manual_special_deal",
      message: `This registration (${checked.registration}) has an active protected Rent2Buy special deal and cannot be overwritten with standard matrix pricing.`,
    });
    priceBasis.ok = false;
  }

  const pricing = (priceBasis.dealerRetailPrice !== null && registrationYear && mileage !== null)
    ? calculatePublishedRent2BuyPricing({
      retailPrice: priceBasis.dealerRetailPrice,
      registrationYear,
      mileage,
      currentYear,
    })
    : null;
  const matrixPreview = buildRent2BuyMatrixBandsPreview(vehicle, currentYear);

  if (!pricing || !matrixPreview) {
    priceBasis.blockers.push({
      code: "rent2buy_matrix_unavailable",
      message: "Authoritative Felix Rent2Buy pricing matrix could not compute terms for this vehicle.",
    });
    priceBasis.ok = false;
  }

  const foundRows = [];
  for (let index = 0; index < RENT2BUY_WIX_COLLECTIONS.length; index += 3) {
    const slice = RENT2BUY_WIX_COLLECTIONS.slice(index, index + 3);
    const batch = await Promise.all(slice.map(async (collection) => ({
      collection,
      row: await readPublishedWixRow(config, collection.id, checked.registration, query),
    })));
    foundRows.push(...batch);
  }

  const presentIds = new Set(foundRows.filter(({ row }) => Boolean(row)).map(({ collection }) => collection.id));
  const missingCanonical = RENT2BUY_CANONICAL_COLLECTIONS.filter((id) => !presentIds.has(id));
  if (missingCanonical.length) {
    throw new Rent2BuyPriceUpdateError(409, `Required published Rent2Buy Wix records are missing: ${missingCanonical.join(", ")}. Nothing was changed.`);
  }

  const masterEntry = foundRows.find(({ collection }) => collection.id === "ALLRENT2BUYVANS");
  const detailEntry = foundRows.find(({ collection }) => collection.id === "VANPAGES");

  if (isWixStatusReservedOrHeld(masterEntry?.row?.data?.status) || isWixStatusReservedOrHeld(detailEntry?.row?.data?.status)) {
    throw new Rent2BuyPriceUpdateError(
      409,
      `Published Rent2Buy Wix record for ${checked.registration} shows a reserved/deposit-held status. Existing agreed quotations and holding-deposit vehicles cannot be repriced.`,
      { code: "vehicle_reserved_or_deposit_held" },
    );
  }

  const currentMonthly = parseRent2BuyMonthlyValue(masterEntry?.row?.data?.mth ?? masterEntry?.row?.data?.monthlyPriceNumeric);
  const currentInitial = parseRent2BuyInitialValue(masterEntry?.row?.data?.initialRental2250Vat ?? detailEntry?.row?.data?.intialRentalCharge);
  const currentTerm = parseRent2BuyTermValue(masterEntry?.row?.data?.weekly ?? detailEntry?.row?.data?.numberOfMonths);
  const detailMonthly = parseRent2BuyMonthlyValue(detailEntry?.row?.data?.monthlyPayments ?? detailEntry?.row?.data?.weeklyPrice);
  const detailInitial = parseRent2BuyInitialValue(detailEntry?.row?.data?.intialRentalCharge);
  const detailTerm = parseRent2BuyTermValue(detailEntry?.row?.data?.numberOfMonths);

  const underlying = inferPublishedRent2BuyUnderlyingRetail({
    publishedMonthly: currentMonthly,
    publishedInitial: currentInitial,
    publishedTerm: currentTerm,
    registrationYear,
    mileage,
    currentYear,
  });

  const targets = [];
  if (pricing) {
    for (const { collection, row } of foundRows) {
      if (!row) continue;
      const patch = buildRent2BuyMatrixFieldPatch(collection, row.data || {}, { pricing });
      if (patch.error) throw new Rent2BuyPriceUpdateError(409, `${collection.id}: ${patch.error}`);
      if (!patch.changed) continue;
      assertAllowedFields(patch.fields);
      const proposed = patch.fields;
      const current = Object.fromEntries(Object.keys(proposed).map((key) => [key, row.data?.[key]]));
      targets.push({
        collectionId: collection.id,
        collectionLabel: collection.label,
        kind: collection.kind,
        itemId: row.id,
        current,
        proposed,
        changedFields: Object.keys(proposed),
      });
    }
  }

  const fingerprint = fingerprintFor(checked, pricing, priceBasis, targets);
  const confirmedRetailDelta = underlying.exact && underlying.confirmedAmount !== null && priceBasis.dealerRetailPrice !== null
    ? Number((priceBasis.dealerRetailPrice - underlying.confirmedAmount).toFixed(2))
    : null;
  const estimatedRetailDelta = !underlying.exact && underlying.estimatedAmount !== null && priceBasis.dealerRetailPrice !== null
    ? Number((priceBasis.dealerRetailPrice - underlying.estimatedAmount).toFixed(2))
    : null;
  const retailDelta = confirmedRetailDelta ?? estimatedRetailDelta;
  const termDiffers = currentTerm !== null && pricing?.followingPayments != null && currentTerm !== pricing.followingPayments;
  const priceBasisCategory = underlying.legacyPreMatrix
    ? "legacy_matrix_difference"
    : termDiffers
      ? "term_eligibility_change"
      : underlying.exact
        ? "confirmed_retail_change"
        : "estimated_retail_drift";

  return {
    ok: true,
    pipeline: "rent2buy",
    registration: checked.registration,
    supplierStockId: checked.supplierStockId,
    title: clean(vehicle?.title || detailEntry?.row?.data?.titleText || checked.registration, 400),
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
    legacyPreMatrix: underlying.legacyPreMatrix,
    dealerRetailPrice: priceBasis.dealerRetailPrice,
    dealerRetailPriceText: priceBasis.dealerRetailPrice !== null ? formatRetailPrice(priceBasis.dealerRetailPrice) : "Not available",
    dealerCashPrice: priceBasis.dealerCashPrice,
    dealerCashVatAmount: priceBasis.dealerCashVatAmount,
    confirmedRetailDelta,
    estimatedRetailDelta,
    retailPriceDelta: retailDelta,
    currentMonthlyExVat: currentMonthly,
    currentInitialExVat: currentInitial,
    currentTermMonths: currentTerm,
    proposedMonthlyExVat: pricing?.monthly ?? null,
    proposedMonthlyIncVat: pricing?.monthlyIncVat ?? null,
    proposedInitialExVat: pricing?.upfront ?? null,
    proposedInitialIncVat: pricing?.upfrontIncVat ?? null,
    proposedTermMonths: pricing?.followingPayments ?? null,
    matrixPreview,
    protectedSpecial: protection.protected ? protection : null,
    priceBasis,
    listingDetailComparison: {
      listing: {
        collectionId: "ALLRENT2BUYVANS",
        mth: clean(masterEntry?.row?.data?.mth, 100),
        monthlyPriceNumeric: masterEntry?.row?.data?.monthlyPriceNumeric ?? null,
        weekly: clean(masterEntry?.row?.data?.weekly, 100),
        weeklyPrice1: clean(masterEntry?.row?.data?.weeklyPrice1, 100) || null,
        initialRental: clean(masterEntry?.row?.data?.initialRental2250Vat, 200),
      },
      detail: {
        collectionId: "VANPAGES",
        monthlyPayments: clean(detailEntry?.row?.data?.monthlyPayments, 200),
        weeklyPrice: clean(detailEntry?.row?.data?.weeklyPrice, 200),
        intialRentalCharge: clean(detailEntry?.row?.data?.intialRentalCharge, 200),
        numberOfMonths: clean(detailEntry?.row?.data?.numberOfMonths, 200),
      },
      listingDetailDisagrees: (detailMonthly !== null && currentMonthly !== null && detailMonthly !== currentMonthly)
        || (detailInitial !== null && currentInitial !== null && detailInitial !== currentInitial)
        || (detailTerm !== null && currentTerm !== null && detailTerm !== currentTerm),
    },
    quotationNotice: "Existing agreed customer quotations in Main CRM are never modified. Both Van Finance Company Rent2Buy and Rent2BuyVans.co.uk share this authoritative Wix CMS and server-verified Felix matrix.",
    changedRecords: targets.length,
    checkedCollections: RENT2BUY_WIX_COLLECTIONS.length,
    fingerprint,
    canApply: targets.length > 0 && priceBasis.ok && !protection.protected,
    warning: "Rent2Buy Vans only. Only authoritative Felix matrix rental fields (monthly, payment count, initial rental, and numeric sort price) will change across the shared Rent2Buy Wix CMS. Finance Vans pricing, protected specials, images, descriptions, and agreed customer quotations will not be altered.",
    targets: targets.map((item) => ({
      collectionId: item.collectionId,
      collectionLabel: item.collectionLabel,
      kind: item.kind,
      itemId: item.itemId,
      current: item.current,
      proposed: item.proposed,
      changedFields: item.changedFields,
    })),
    _plan: {
      config,
      targets,
      vehicle,
      pricing,
      priceBasis,
      protection,
      underlying,
      registrationYear,
      mileage,
      currentYear,
      fingerprint,
    },
  };
}

async function patchItem(config, target, values, request = controlledWixRequest) {
  assertAllowedFields(values);
  const entries = Object.entries(values);
  if (!entries.length) return {};
  const fieldModifications = entries.map(([fieldPath, value]) => (
    value === undefined
      ? { fieldPath, action: "REMOVE_FIELD" }
      : { fieldPath, action: "SET_FIELD", setFieldOptions: { value } }
  ));
  return request(config, `/wix-data/v2/items/${encodeURIComponent(target.itemId)}`, {
    method: "PATCH",
    body: {
      dataCollectionId: target.collectionId,
      patch: { dataItemId: target.itemId, fieldModifications },
    },
  });
}

async function verifyRowValues(config, registration, target, expected, query = queryControlledRegistrationItems) {
  const row = await readPublishedWixRow(config, target.collectionId, registration, query);
  if (!row || row.id !== target.itemId) {
    throw new Rent2BuyPriceUpdateError(409, `Wix record identity changed in ${target.collectionId}.`);
  }
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (!sameValue(row.data?.[field], expectedValue)) {
      throw new Rent2BuyPriceUpdateError(409, `Wix ${field} did not match expected value in ${target.collectionId}.`);
    }
  }
  return row;
}

async function verifyCanonicalLiveRent2Buy(config, registration, pricing, query = queryControlledRegistrationItems) {
  const [masterRow, detailRow] = await Promise.all([
    readPublishedWixRow(config, "ALLRENT2BUYVANS", registration, query),
    readPublishedWixRow(config, "VANPAGES", registration, query),
  ]);
  if (!masterRow || !detailRow) {
    throw new Rent2BuyPriceUpdateError(502, "Live verification could not read both ALLRENT2BUYVANS and VANPAGES.");
  }
  const masterMonthly = parseRent2BuyMonthlyPrice(masterRow.data?.mth);
  const masterInitial = parseRent2BuyInitialValue(masterRow.data?.initialRental2250Vat);
  const masterTerm = parseRent2BuyTermValue(masterRow.data?.weekly);
  const hasWeeklyPrice1 = Object.prototype.hasOwnProperty.call(masterRow.data || {}, "weeklyPrice1") && clean(masterRow.data?.weeklyPrice1, 100) !== "";
  const masterWeeklyPrice1Term = hasWeeklyPrice1 ? parseRent2BuyTermValue(masterRow.data?.weeklyPrice1) : pricing.followingPayments;
  const detailMonthly = parseRent2BuyMonthlyPrice(detailRow.data?.monthlyPayments);
  const detailInitial = parseRent2BuyInitialValue(detailRow.data?.intialRentalCharge);
  const detailTerm = parseRent2BuyTermValue(detailRow.data?.numberOfMonths);

  if (masterMonthly !== pricing.monthly
    || Number(masterRow.data?.monthlyPriceNumeric) !== pricing.monthly
    || masterInitial !== pricing.upfront
    || masterTerm !== pricing.followingPayments
    || masterWeeklyPrice1Term !== pricing.followingPayments
    || detailMonthly !== pricing.monthly
    || detailInitial !== pricing.upfront
    || detailTerm !== pricing.followingPayments) {
    throw new Rent2BuyPriceUpdateError(502, "Live Wix verification did not confirm the updated Rent2Buy monthly, initial rental, and term across listing and detail records.");
  }

  return {
    monthlyText: clean(masterRow.data?.mth, 100),
    monthlyPriceNumeric: Number(masterRow.data?.monthlyPriceNumeric),
    weekText: clean(masterRow.data?.weekly, 100),
    weeklyPrice1Text: hasWeeklyPrice1 ? clean(masterRow.data?.weeklyPrice1, 100) : null,
    initialRentalText: clean(masterRow.data?.initialRental2250Vat, 200),
  };
}

function extractRent2BuyPageSnapshot(html) {
  const text = String(html || "");
  const mMonthly = text.match(/\\?"monthlyValue\\?":\s*(\d+)/);
  const mInit = text.match(/\\?"initialRentalValue\\?":\s*(\d+)/);
  const mTerm = text.match(/\\?"term\\?":\s*\\?"([^"\\]+)\\?"/);
  return {
    monthly: mMonthly ? Number(mMonthly[1]) : null,
    initial: mInit ? Number(mInit[1]) : null,
    termRaw: mTerm ? mTerm[1] : null,
    termMonths: mTerm ? parseRent2BuyTermValue(mTerm[1]) : null,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function arraysEqual(left = [], right = []) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((val, index) => Number(val) === Number(right[index]));
}

export async function verifyLivePublicRent2BuyCalculator(
  origin,
  { registration, pricing, expectedInitialLadder = null, fetchImplementation = fetch } = {},
) {
  const reg = normalizeRent2BuyRegistration(registration);
  const endpoint = `${clean(origin, 300).replace(/\/$/, "")}/api/rent2buy-quote-preview`;
  try {
    const choicesRes = await fetchImplementation(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ action: "choices", registration: reg }),
      cache: "no-store",
    });
    if (!choicesRes.ok) {
      return { endpoint, ok: false, stage: "choices", status: choicesRes.status, error: `Calculator choices returned HTTP ${choicesRes.status}` };
    }
    const choices = await choicesRes.json().catch(() => null);
    if (!choices?.ok) {
      return { endpoint, ok: false, stage: "choices", status: choicesRes.status, error: clean(choices?.error || "Calculator choices returned ok:false", 200) };
    }
    const band1000 = Array.isArray(choices.allowedMileageTerms)
      ? choices.allowedMileageTerms.find((row) => Number(row?.milesPerMonth) === 1000)
      : null;
    const maxTerm1000 = Array.isArray(band1000?.termMonths) && band1000.termMonths.length
      ? Math.max(...band1000.termMonths.map(Number))
      : null;
    const choicesInitialMatched = Number(choices.minimumInitialExVat) === Number(pricing.upfront);
    const choicesTermMatched = maxTerm1000 === Number(pricing.followingPayments);
    const ladderMatched = !expectedInitialLadder
      || arraysEqual(choices.initialRentalOptionsExVat, expectedInitialLadder);

    if (!choicesInitialMatched || !choicesTermMatched || !ladderMatched) {
      return {
        endpoint,
        ok: false,
        stage: "choices",
        status: choicesRes.status,
        observedMinimumInitial: choices.minimumInitialExVat ?? null,
        observedMaxTerm: maxTerm1000,
        observedLadder: choices.initialRentalOptionsExVat || null,
        error: `Live calculator choices mismatch (observed init £${choices.minimumInitialExVat ?? "?"}, maxTerm ${maxTerm1000 ?? "?"}m; expected £${pricing.upfront}, ${pricing.followingPayments}m).`,
      };
    }

    const issueRes = await fetchImplementation(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        action: "issue",
        registration: reg,
        selection: {
          termMonths: pricing.followingPayments,
          milesPerMonth: 1000,
          initialExVat: pricing.upfront,
        },
      }),
      cache: "no-store",
    });
    if (!issueRes.ok) {
      return { endpoint, ok: false, stage: "issue", status: issueRes.status, error: `Calculator quote issue returned HTTP ${issueRes.status}` };
    }
    const issued = await issueRes.json().catch(() => null);
    const quote = issued?.quote || null;
    const quoteMatched = Boolean(
      issued?.ok
      && quote
      && quote.pricingMode === "matrix"
      && Number(quote.monthlyExVat) === Number(pricing.monthly)
      && Number(quote.initialExVat) === Number(pricing.upfront)
      && Number(quote.termMonths) === Number(pricing.followingPayments)
      && (pricing.monthlyIncVat == null || Math.abs(Number(quote.monthlyIncVat) - Number(pricing.monthlyIncVat)) <= 0.01),
    );
    return {
      endpoint,
      ok: quoteMatched,
      stage: "issue",
      status: issueRes.status,
      observedMonthlyExVat: quote?.monthlyExVat ?? null,
      observedInitialExVat: quote?.initialExVat ?? null,
      observedTermMonths: quote?.termMonths ?? null,
      sourceRevision: quote?.sourceRevision || null,
      error: quoteMatched
        ? null
        : `Live calculator quote mismatch (observed £${quote?.monthlyExVat ?? "?"}/m, init £${quote?.initialExVat ?? "?"}, ${quote?.termMonths ?? "?"}m; expected £${pricing.monthly}/m, £${pricing.upfront}, ${pricing.followingPayments}m).`,
    };
  } catch (error) {
    return { endpoint, ok: false, stage: "network", status: 0, error: clean(error?.message || error, 300) };
  }
}

export async function verifyPublicRent2BuyWebsites({
  registration,
  pricing,
  vehicle = null,
  vfcOrigin = DEFAULT_VFC_ORIGIN,
  standaloneOrigin = DEFAULT_STANDALONE_R2B_ORIGIN,
  fetchImplementation = fetch,
  retryDelayMs = 1500,
} = {}) {
  const reg = normalizeRent2BuyRegistration(registration);
  const slug = reg.toLowerCase();
  const vfcBase = clean(vfcOrigin, 300).replace(/\/$/, "");
  const standaloneBase = clean(standaloneOrigin, 300).replace(/\/$/, "");
  const vfcUrl = `${vfcBase}/guaranteed-rent2buy-vans/${encodeURIComponent(slug)}`;
  const standaloneUrl = `${standaloneBase}/van-pages/${encodeURIComponent(slug)}`;
  const retailForLadder = vehicle ? Number(vehicle.retailPrice ?? vehicle.advertisedPrice) : null;
  const expectedInitialLadder = Number.isFinite(retailForLadder) && retailForLadder > 0
    ? rent2BuyInitialRentalLadder(retailForLadder)
    : null;

  const checkSite = async (url) => {
    try {
      const res = await fetchImplementation(url, { headers: { Accept: "text/html" }, cache: "no-store" });
      if (!res.ok) return { url, status: res.status, ok: false, error: `HTTP ${res.status}` };
      const html = await res.text();
      const parsed = extractRent2BuyPageSnapshot(html);
      const monthlyMatched = parsed.monthly === pricing.monthly;
      const initialMatched = parsed.initial === pricing.upfront;
      const termMatched = parsed.termMonths === pricing.followingPayments;
      return {
        url,
        status: res.status,
        ok: monthlyMatched && initialMatched && termMatched,
        monthlyMatched,
        initialMatched,
        termMatched,
        observedMonthly: parsed.monthly,
        observedInitial: parsed.initial,
        observedTerm: parsed.termRaw,
        error: monthlyMatched && initialMatched && termMatched
          ? null
          : `Observed £${parsed.monthly ?? "?"}/m, initial £${parsed.initial ?? "?"}, term ${parsed.termRaw || "?"} (expected £${pricing.monthly}/m, £${pricing.upfront}, ${pricing.followingPayments}m).`,
      };
    } catch (error) {
      return { url, status: 0, ok: false, error: clean(error?.message || error, 300) };
    }
  };

  let vfcResult = null;
  let standaloneResult = null;
  let vfcCalcResult = null;
  let standaloneCalcResult = null;
  const maxAttempts = retryDelayMs > 0 ? 2 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    [vfcResult, standaloneResult, vfcCalcResult, standaloneCalcResult] = await Promise.all([
      checkSite(vfcUrl),
      checkSite(standaloneUrl),
      verifyLivePublicRent2BuyCalculator(vfcBase, { registration: reg, pricing, expectedInitialLadder, fetchImplementation }),
      verifyLivePublicRent2BuyCalculator(standaloneBase, { registration: reg, pricing, expectedInitialLadder, fetchImplementation }),
    ]);
    if (vfcResult.ok && standaloneResult.ok && vfcCalcResult.ok && standaloneCalcResult.ok) break;
    if (attempt < maxAttempts) await sleep(retryDelayMs);
  }

  const calculatorConsistent = Boolean(vfcCalcResult?.ok && standaloneCalcResult?.ok);
  const verified = Boolean(vfcResult?.ok && standaloneResult?.ok && calculatorConsistent);
  const errors = [];
  if (!vfcResult?.ok) errors.push(`Van Finance Company Rent2Buy page: ${vfcResult?.error || "not yet matched"}`);
  if (!standaloneResult?.ok) errors.push(`Rent2BuyVans.co.uk page: ${standaloneResult?.error || "not yet matched"}`);
  if (!vfcCalcResult?.ok) errors.push(`Van Finance Company live quote calculator: ${vfcCalcResult?.error || "not verified"}`);
  if (!standaloneCalcResult?.ok) errors.push(`Rent2BuyVans.co.uk live quote calculator: ${standaloneCalcResult?.error || "not verified"}`);

  return {
    verified,
    pendingCacheRevalidation: !verified,
    vfcVerified: Boolean(vfcResult?.ok),
    standaloneVerified: Boolean(standaloneResult?.ok),
    vfcCalculatorVerified: Boolean(vfcCalcResult?.ok),
    standaloneCalculatorVerified: Boolean(standaloneCalcResult?.ok),
    calculatorConsistent,
    vfc: vfcResult,
    standalone: standaloneResult,
    vfcCalculator: vfcCalcResult,
    standaloneCalculator: standaloneCalcResult,
    observedVfcMonthly: vfcResult?.observedMonthly ?? null,
    observedStandaloneMonthly: standaloneResult?.observedMonthly ?? null,
    error: verified ? null : errors.join(" | "),
  };
}

export async function persistPendingRent2BuyPublicVerification(
  registration,
  vehicle = {},
  pendingState = {},
  { getSupabase = getSupabaseServiceAdmin } = {},
) {
  const reg = normalizeRegistration(registration);
  if (!reg) return { persisted: false, actionId: null, affectedRows: 0 };
  const supabase = getSupabase();
  const { data: existing, error: readError } = await supabase
    .from(WATCH_TABLE)
    .select("id,notes,workflow_status,match_status,source_status")
    .eq("pipeline", "rent2buy")
    .eq("registration", reg)
    .limit(1)
    .maybeSingle();
  if (readError) throw new Error(readError.message || "Could not read Rent2Buy Stock Watch action record.");

  const nextNotes = encodeRent2BuyPendingVerificationInNotes(existing?.notes || "", pendingState);
  const now = new Date().toISOString();

  if (existing?.id) {
    const { data: updated, error: updateError } = await supabase
      .from(WATCH_TABLE)
      .update({ notes: nextNotes, updated_at: now })
      .eq("id", existing.id)
      .select("id")
      .maybeSingle();
    if (updateError) throw new Error(updateError.message || "Could not persist pending Rent2Buy price verification.");
    if (!updated?.id) {
      return { persisted: false, actionId: null, affectedRows: 0, mode: "updated" };
    }
    return { persisted: true, actionId: updated.id, affectedRows: 1, mode: "updated" };
  }

  const insertPayload = cacheRowToActionPayload("rent2buy", {
    registration: reg,
    title: vehicle?.title || reg,
    stockUrl: vehicle?.sourceUrl || vehicle?.stockUrl || "",
    imageUrl: vehicle?.primaryImage?.url || vehicle?.imageUrl || "",
    price: pendingState?.dealerRetailPrice != null ? String(pendingState.dealerRetailPrice) : "",
    sourceStatus: "available",
    matchStatus: "listed",
  }, "new", nextNotes);
  insertPayload.source_status = "available";
  insertPayload.match_status = "listed";

  const { data: inserted, error: insertError } = await supabase
    .from(WATCH_TABLE)
    .insert(insertPayload)
    .select("id")
    .limit(1)
    .maybeSingle();
  if (insertError) throw new Error(insertError.message || "Could not create Rent2Buy Stock Watch action record.");
  if (!inserted?.id) {
    return { persisted: false, actionId: null, affectedRows: 0, mode: "inserted" };
  }
  return { persisted: true, actionId: inserted.id, affectedRows: 1, mode: "inserted" };
}

export async function clearPendingRent2BuyPublicVerification(registration, { getSupabase = getSupabaseServiceAdmin } = {}) {
  const reg = normalizeRegistration(registration);
  if (!reg) return { cleared: false, updatedRows: 0 };
  const supabase = getSupabase();
  const { data: rows, error: readError } = await supabase
    .from(WATCH_TABLE)
    .select("id,notes")
    .eq("pipeline", "rent2buy")
    .eq("registration", reg)
    .limit(10);
  if (readError) throw new Error(readError.message || "Could not read Rent2Buy Stock Watch action record.");

  let updatedRows = 0;
  const now = new Date().toISOString();
  for (const row of rows || []) {
    const cleaned = stripRent2BuyPendingVerificationMarker(row?.notes || "");
    if (cleaned === String(row?.notes ?? "").trim()) continue;
    const { error: updateError } = await supabase
      .from(WATCH_TABLE)
      .update({ notes: cleaned, updated_at: now })
      .eq("id", row.id);
    if (updateError) throw new Error(updateError.message || "Could not clear pending Rent2Buy price verification.");
    updatedRows += 1;
  }
  return { cleared: true, updatedRows };
}

export async function syncRent2BuyMirrorPricing(registration, { monthly, week, initialRental }, { getSupabase = getSupabaseServiceAdmin } = {}) {
  const reg = normalizeRegistration(registration);
  if (!reg || !monthly) return { synced: false, updatedRows: 0 };
  const supabase = getSupabase();
  const { data: rows, error: readError } = await supabase
    .from("rent_vehicles")
    .select("id,registration,is_active")
    .eq("is_active", true)
    .limit(1000);
  if (readError) throw new Error(readError.message || "Could not read rent_vehicles.");

  const matchingRows = (rows || [])
    .filter((row) => normalizeRegistration(row?.registration) === reg && row?.id != null);
  if (!matchingRows.length) return { synced: false, updatedRows: 0 };

  const patch = { monthly };
  if (week) patch.week = week;
  if (initialRental) {
    patch.initialRental = normalizeAdvertisedRent2BuyInitialRental(initialRental, { vatStatus: "plus_vat" }) || initialRental;
  }

  const { data: updatedRows, error: updateError } = await supabase
    .from("rent_vehicles")
    .update(patch)
    .eq("is_active", true)
    .in("id", matchingRows.map((row) => row.id))
    .in("registration", [...new Set(matchingRows.map((row) => row.registration))])
    .select(["id", "registration", "is_active", ...Object.keys(patch)].join(","));
  if (updateError) throw new Error(updateError.message || "Could not update rent_vehicles.");
  return confirmDealerKitMirrorUpdate(matchingRows, updatedRows, "registration", patch);
}

async function safeRollbackTarget(config, registration, entry, { query, write }) {
  const { target, phase } = entry;
  let liveRow;
  try {
    liveRow = await readPublishedWixRow(config, target.collectionId, registration, query);
  } catch (readError) {
    return {
      collectionId: target.collectionId,
      phase,
      outcome: "unverified_read_failed",
      restored: false,
      message: `Could not read ${target.collectionId} before rollback; avoided blind overwrite (${clean(readError?.message || readError, 300)}).`,
    };
  }

  if (!liveRow || liveRow.id !== target.itemId) {
    return {
      collectionId: target.collectionId,
      phase,
      outcome: "skipped_identity_changed",
      restored: false,
      message: `Wix item identity changed in ${target.collectionId}; rollback skipped to protect concurrent changes.`,
    };
  }

  const fieldsToRestore = {};
  const concurrentFields = [];
  for (const field of Object.keys(target.proposed)) {
    const liveValue = liveRow.data?.[field];
    const originalValue = target.current?.[field];
    const proposedValue = target.proposed?.[field];
    if (sameValue(liveValue, originalValue)) continue;
    if (sameValue(liveValue, proposedValue)) fieldsToRestore[field] = originalValue;
    else concurrentFields.push(field);
  }

  if (concurrentFields.length > 0) {
    return {
      collectionId: target.collectionId,
      phase,
      outcome: "skipped_concurrent_edit",
      restored: false,
      concurrentFields,
      message: `Concurrent edit detected on ${target.collectionId} (${concurrentFields.join(", ")}); rollback skipped to avoid overwriting it.`,
    };
  }

  if (Object.keys(fieldsToRestore).length === 0) {
    return { collectionId: target.collectionId, phase, outcome: "unchanged_confirmed", restored: true };
  }

  try {
    await patchItem(config, target, fieldsToRestore, write);
    await verifyRowValues(config, registration, target, target.current, query);
    return {
      collectionId: target.collectionId,
      phase,
      outcome: phase === "uncertain" ? "timed_out_commit_reverted_and_verified" : "reverted_and_verified",
      restored: true,
    };
  } catch (rollbackError) {
    return {
      collectionId: target.collectionId,
      phase,
      outcome: "rollback_write_or_verify_failed",
      restored: false,
      message: clean(rollbackError?.message || rollbackError, 500),
    };
  }
}

export async function applyRent2BuyPricePreview(input, preview, dependencies = {}) {
  const { config, targets, vehicle, pricing, priceBasis, protection, underlying, currentYear } = preview._plan;
  if (protection?.protected) {
    throw new Rent2BuyPriceUpdateError(
      409,
      `Protected Rent2Buy special deal (${input.registration}) cannot be overwritten with standard matrix pricing.`,
      { code: protection.source === "protected_legacy" ? "protected_special_deal" : "manual_special_deal" },
    );
  }
  if (!priceBasis?.ok || !pricing) {
    throw new Rent2BuyPriceUpdateError(
      409,
      priceBasis?.blockers?.[0]?.message || "DealerKit net/gross pricing or Felix matrix terms are not verified. Nothing was changed.",
      { blockers: priceBasis?.blockers || [] },
    );
  }

  const query = dependencies.query || queryControlledRegistrationItems;
  const write = dependencies.request || controlledWixRequest;
  const persistPending = dependencies.persistPendingState
    || ((reg, veh, state) => persistPendingRent2BuyPublicVerification(reg, veh, state));
  const clearPending = dependencies.clearPendingState
    || ((reg) => clearPendingRent2BuyPublicVerification(reg));

  const initialPendingState = {
    targetMonthlyExVat: pricing.monthly,
    targetInitialExVat: pricing.upfront,
    targetTermMonths: pricing.followingPayments,
    dealerRetailPrice: priceBasis.dealerRetailPrice,
    previousUnderlyingRetailPrice: underlying?.amount ?? null,
    traceId: clean(input.traceId, 120),
    updatedAt: new Date().toISOString(),
    vfcVerified: false,
    standaloneVerified: false,
    observedVfcMonthly: null,
    observedStandaloneMonthly: null,
    error: "Rent2Buy price update started; awaiting live Wix and dual public website verification.",
  };

  let preWritePersistResult = null;
  try {
    preWritePersistResult = await persistPending(input.registration, vehicle, initialPendingState);
  } catch (persistError) {
    throw new Rent2BuyPriceUpdateError(
      503,
      "Could not persist pending Rent2Buy public verification state before updating Wix. Nothing was changed.",
      { code: "pending_state_persist_failed", cause: clean(persistError?.message || persistError, 500) },
    );
  }
  const persistedRowConfirmed = Boolean(
    preWritePersistResult?.persisted === true
    && (preWritePersistResult?.actionId || Number(preWritePersistResult?.affectedRows || 0) > 0),
  );
  if (!persistedRowConfirmed) {
    throw new Rent2BuyPriceUpdateError(
      503,
      "Could not confirm a persisted pending verification database record before updating Wix. Nothing was changed.",
      { code: "pending_state_persist_failed" },
    );
  }

  const attempted = [];

  try {
    for (const target of targets) {
      await verifyRowValues(config, input.registration, target, target.current, query);
      const entry = { target, phase: "uncertain" };
      attempted.push(entry);
      await patchItem(config, target, target.proposed, write);
      entry.phase = "committed";
    }
    for (const { target } of attempted) {
      await verifyRowValues(config, input.registration, target, target.proposed, query);
    }
    const verifiedLive = await verifyCanonicalLiveRent2Buy(config, input.registration, pricing, query);

    let crmMirrorSynced = false;
    let crmMirrorError = "";
    try {
      const mirrorPatch = {
        monthly: verifiedLive.monthlyText,
        week: verifiedLive.weekText,
        initialRental: verifiedLive.initialRentalText,
      };
      const mirror = dependencies.syncMirror
        ? await dependencies.syncMirror(input.registration, mirrorPatch)
        : await syncRent2BuyMirrorPricing(input.registration, mirrorPatch);
      crmMirrorSynced = Boolean(mirror?.synced);
    } catch (error) {
      crmMirrorError = clean(error?.message || error, 500);
    }

    const publicWebsiteVerification = dependencies.verifyPublicWebsites
      ? await dependencies.verifyPublicWebsites({
        registration: input.registration,
        pricing,
        vehicle,
        currentYear,
      })
      : await verifyPublicRent2BuyWebsites({
        registration: input.registration,
        pricing,
        vehicle,
        currentYear,
        fetchImplementation: dependencies.publicFetch || fetch,
      });

    // Never clear pending state when the CRM mirror update (rent_vehicles) failed.
    const verified = Boolean(publicWebsiteVerification?.verified === true && crmMirrorSynced === true);
    const pendingReasons = [];
    if (!publicWebsiteVerification?.verified) {
      pendingReasons.push(publicWebsiteVerification?.error || "Both public Rent2Buy websites and quote calculators have not yet confirmed the updated pricing.");
    }
    if (!crmMirrorSynced) {
      pendingReasons.push(`CRM rent_vehicles mirror sync failed (${crmMirrorError || "unconfirmed"}); pending state preserved until CRM record is verified.`);
    }
    const pendingPublicVerification = verified
      ? null
      : {
        ...initialPendingState,
        updatedAt: new Date().toISOString(),
        vfcVerified: Boolean(publicWebsiteVerification?.vfcVerified),
        standaloneVerified: Boolean(publicWebsiteVerification?.standaloneVerified),
        vfcCalculatorVerified: Boolean(publicWebsiteVerification?.vfcCalculatorVerified),
        standaloneCalculatorVerified: Boolean(publicWebsiteVerification?.standaloneCalculatorVerified),
        crmMirrorSynced,
        observedVfcMonthly: publicWebsiteVerification?.observedVfcMonthly ?? null,
        observedStandaloneMonthly: publicWebsiteVerification?.observedStandaloneMonthly ?? null,
        error: pendingReasons.join(" | "),
      };

    let pendingStatePersisted = true;
    let pendingStateError = "";
    try {
      if (verified) await clearPending(input.registration);
      else await persistPending(input.registration, vehicle, pendingPublicVerification);
    } catch (error) {
      pendingStateError = clean(error?.message || error, 500);
    }

    return {
      wixVerified: true,
      verified,
      changedRecords: attempted.length,
      collections: attempted.map(({ target }) => target.collectionId),
      verifiedLive,
      publicWebsiteVerification,
      pendingPublicVerification,
      pendingStatePersisted,
      pendingStateError: pendingStateError || null,
      crmMirrorSynced,
      crmMirrorError: crmMirrorError || null,
    };
  } catch (error) {
    const rollback = [];
    for (const entry of [...attempted].reverse()) {
      rollback.push(await safeRollbackTarget(config, input.registration, entry, { query, write }));
    }
    const rollbackFullyVerified = rollback.every((item) => item.restored === true);
    try {
      await persistPending(input.registration, vehicle, {
        ...initialPendingState,
        updatedAt: new Date().toISOString(),
        error: rollbackFullyVerified
          ? `Rent2Buy price update did not complete (${clean(error?.message, 180)}). Wix rollback verified; review before retrying.`
          : `Rent2Buy price update did not complete and rollback requires manual Wix verification (${clean(error?.message, 160)}).`,
      });
    } catch {
      // Pre-write pending state remains persisted in vansco_stock_watch.
    }
    throw new Rent2BuyPriceUpdateError(
      502,
      rollbackFullyVerified
        ? "Rent2Buy price update did not complete and all affected Wix records were verified back in their original state. The discrepancy remains open."
        : "Rent2Buy price update did not complete and one or more Wix records could not be verified as restored (or had concurrent edits). Review Wix manually before retrying.",
      { cause: clean(error?.message, 1000), rollback, rollbackFullyVerified, pendingStatePreserved: true },
    );
  }
}

export async function runRent2BuyVerifyPublicAction(input, dependencies = {}) {
  const environment = dependencies.environment || process.env;
  const allowDbWrites = isRent2BuyWriteEnvironmentAllowed(environment);
  const startedAt = dependencies.startedAt || new Date();
  const buildPreview = dependencies.buildPreview || buildRent2BuyPricePreview;
  const verifyPublic = dependencies.verifyPublicWebsites || verifyPublicRent2BuyWebsites;
  const clearPending = dependencies.clearPendingState || ((reg) => clearPendingRent2BuyPublicVerification(reg));
  const persistPending = dependencies.persistPendingState
    || ((reg, vehicle, state) => persistPendingRent2BuyPublicVerification(reg, vehicle, state));
  const syncMirror = dependencies.syncMirror || syncRent2BuyMirrorPricing;
  const logAction = dependencies.logAction || writeStockWatchActionLog;

  const preview = await buildPreview(input);
  if (preview.changedRecords > 0) {
    return {
      ok: true,
      wixVerified: false,
      verified: false,
      previewOnly: !allowDbWrites,
      writesEnabled: allowDbWrites,
      registration: input.registration,
      proposedMonthlyExVat: preview.proposedMonthlyExVat,
      message: "Published Rent2Buy Wix collections do not yet match the authoritative Felix matrix.",
      publicWebsiteVerification: null,
      pendingStatePersisted: false,
    };
  }

  const publicWebsiteVerification = await verifyPublic({
    registration: input.registration,
    pricing: preview._plan?.pricing || {
      monthly: preview.proposedMonthlyExVat,
      upfront: preview.proposedInitialExVat,
      followingPayments: preview.proposedTermMonths,
    },
    vehicle: preview._plan?.vehicle || null,
    retryDelayMs: 0,
  });

  let crmMirrorSynced = !allowDbWrites;
  let crmMirrorError = "";
  let pendingStatePersisted = false;
  let verified = Boolean(publicWebsiteVerification?.verified);

  // Never perform any database writes outside production.
  if (allowDbWrites) {
    if (publicWebsiteVerification?.verified) {
      try {
        const listing = preview.listingDetailComparison?.listing || {};
        const mirror = await syncMirror(input.registration, {
          monthly: listing.mth || `£${preview.proposedMonthlyExVat} PM`,
          week: listing.weekly || `x${preview.proposedTermMonths}`,
          initialRental: listing.initialRental || `INITIAL RENTAL £${Number(preview.proposedInitialExVat).toLocaleString("en-GB")} +VAT`,
        });
        crmMirrorSynced = Boolean(mirror?.synced);
      } catch (mirrorError) {
        crmMirrorSynced = false;
        crmMirrorError = clean(mirrorError?.message || mirrorError, 500);
      }
      verified = Boolean(publicWebsiteVerification?.verified && crmMirrorSynced);
    }
  }

  const pendingPublicVerification = verified
    ? null
    : {
      targetMonthlyExVat: preview.proposedMonthlyExVat,
      targetInitialExVat: preview.proposedInitialExVat,
      targetTermMonths: preview.proposedTermMonths,
      dealerRetailPrice: preview.dealerRetailPrice,
      previousUnderlyingRetailPrice: preview.existingUnderlyingRetailPrice,
      updatedAt: new Date().toISOString(),
      vfcVerified: Boolean(publicWebsiteVerification?.vfcVerified),
      standaloneVerified: Boolean(publicWebsiteVerification?.standaloneVerified),
      vfcCalculatorVerified: Boolean(publicWebsiteVerification?.vfcCalculatorVerified),
      standaloneCalculatorVerified: Boolean(publicWebsiteVerification?.standaloneCalculatorVerified),
      crmMirrorSynced,
      observedVfcMonthly: publicWebsiteVerification?.observedVfcMonthly ?? null,
      observedStandaloneMonthly: publicWebsiteVerification?.observedStandaloneMonthly ?? null,
      error: !publicWebsiteVerification?.verified
        ? (publicWebsiteVerification?.error || "Both public Rent2Buy websites and quote calculators have not yet confirmed the updated pricing.")
        : `CRM rent_vehicles mirror sync failed (${crmMirrorError || "unconfirmed"}); pending state preserved until CRM record is verified.`,
    };

  if (allowDbWrites) {
    try {
      if (verified) {
        const cleared = await clearPending(input.registration);
        pendingStatePersisted = Boolean(cleared?.cleared);
        await logAction({
          traceId: createStockWatchTraceId(),
          pipeline: "rent2buy",
          action: "rent2buy_price_public_verify",
          registration: input.registration,
          authority: "Van Finance Company Rent2Buy & Rent2BuyVans.co.uk",
          status: "completed",
          startedAt,
          matchedRecords: 1,
          changedRecords: 0,
          failureCount: 0,
          result: {
            proposedMonthlyExVat: preview.proposedMonthlyExVat,
            proposedInitialExVat: preview.proposedInitialExVat,
            verified: true,
            crmMirrorSynced,
            publicWebsiteVerification,
          },
        });
      } else {
        const saved = await persistPending(input.registration, preview._plan?.vehicle, pendingPublicVerification);
        pendingStatePersisted = Boolean(saved?.persisted);
      }
    } catch (persistError) {
      console.warn("RENT2BUY PENDING STATE UPDATE FAILED", { registration: input.registration, message: clean(persistError?.message || persistError, 500) });
    }
  }

  return {
    ok: true,
    wixVerified: true,
    verified,
    crmMirrorSynced,
    crmMirrorError: crmMirrorError || null,
    previewOnly: !allowDbWrites,
    writesEnabled: allowDbWrites,
    registration: input.registration,
    proposedMonthlyExVat: preview.proposedMonthlyExVat,
    proposedInitialExVat: preview.proposedInitialExVat,
    proposedTermMonths: preview.proposedTermMonths,
    publicWebsiteVerification,
    pendingPublicVerification,
    pendingStatePersisted,
  };
}

function publicPreview(preview, environment = process.env) {
  const { _plan, ...publicData } = preview;
  const vercelEnv = clean(environment?.VERCEL_ENV, 40).toLowerCase() || "development";
  return {
    ...publicData,
    writesEnabled: isRent2BuyWriteEnvironmentAllowed(environment),
    previewOnly: vercelEnv !== "production",
    environmentMode: vercelEnv,
  };
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (request.method !== "POST") return response.status(405).json({ ok: false, message: "Method not allowed." });
  if (!authorised(request)) return response.status(401).json({ ok: false, message: "Marketing CRM access is required." });

  let input = null;
  let traceId = "";
  const startedAt = new Date();

  try {
    input = checkedInput(request.body);
    const action = clean(input.action, 20).toLowerCase();
    if (!["preview", "apply", "verify_public"].includes(action)) {
      throw new Rent2BuyPriceUpdateError(400, "Unsupported Rent2Buy price action.");
    }

    if (action === "verify_public") {
      return response.status(200).json(await runRent2BuyVerifyPublicAction(input, { startedAt }));
    }

    if (action === "apply") {
      if (clean(process.env.VERCEL_ENV, 40).toLowerCase() !== "production") {
        throw new Rent2BuyPriceUpdateError(
          409,
          "Preview and development environments are read-only. Live Rent2Buy price updates are only permitted from an approved production deployment.",
          { previewOnly: true, vercelEnv: clean(process.env.VERCEL_ENV, 40) || "development" },
        );
      }
      if (process.env.DEALERKIT_RENT2BUY_PRICE_UPDATE_DISABLED === "true") {
        throw new Rent2BuyPriceUpdateError(423, "Rent2Buy price writes are temporarily disabled by configuration.");
      }
    }

    const preview = await buildRent2BuyPricePreview(input);
    if (action === "preview") {
      return response.status(200).json(publicPreview(preview));
    }

    if (!/^[a-f0-9]{64}$/.test(clean(input.fingerprint, 100)) || preview.fingerprint !== input.fingerprint) {
      throw new Rent2BuyPriceUpdateError(409, "DealerKit or Wix data changed after preview. Preview Rent2Buy price again before applying.");
    }
    if (normalizeRent2BuyRegistration(input.confirmRegistration) !== input.registration) {
      throw new Rent2BuyPriceUpdateError(400, "Type the full registration to confirm the Rent2Buy price update.");
    }
    if (preview.protectedSpecial) {
      throw new Rent2BuyPriceUpdateError(
        409,
        `Protected Rent2Buy special deal (${input.registration}) cannot be overwritten with standard matrix pricing.`,
        { code: preview.protectedSpecial.source === "protected_legacy" ? "protected_special_deal" : "manual_special_deal" },
      );
    }
    if (!preview.priceBasis?.ok) {
      throw new Rent2BuyPriceUpdateError(
        409,
        preview.priceBasis?.blockers?.[0]?.message || "DealerKit net/gross price basis is not verified. Nothing was changed.",
        { blockers: preview.priceBasis?.blockers || [] },
      );
    }

    if (!preview.canApply) {
      const publicWebsiteVerification = await verifyPublicRent2BuyWebsites({
        registration: input.registration,
        pricing: preview._plan.pricing,
        vehicle: preview._plan.vehicle,
        retryDelayMs: 0,
      });
      return response.status(200).json({
        ok: true,
        wixVerified: true,
        verified: Boolean(publicWebsiteVerification.verified),
        registration: input.registration,
        proposedMonthlyExVat: preview.proposedMonthlyExVat,
        changedRecords: 0,
        collections: [],
        publicWebsiteVerification,
      });
    }

    traceId = createStockWatchTraceId();
    await writeStockWatchActionLog({
      traceId,
      pipeline: "rent2buy",
      action: "rent2buy_price_update",
      registration: input.registration,
      authority: "DealerKit to Shared Rent2Buy Wix CMS",
      status: "started",
      matchedRecords: preview.changedRecords,
      result: {
        existingUnderlyingRetailPrice: preview.existingUnderlyingRetailPrice,
        dealerRetailPrice: preview.dealerRetailPrice,
        fromMonthlyExVat: preview.currentMonthlyExVat,
        toMonthlyExVat: preview.proposedMonthlyExVat,
        toInitialExVat: preview.proposedInitialExVat,
        toTermMonths: preview.proposedTermMonths,
      },
    });

    const result = await applyRent2BuyPricePreview({ ...input, traceId }, preview);
    await writeStockWatchActionLog({
      traceId,
      pipeline: "rent2buy",
      action: "rent2buy_price_update",
      registration: input.registration,
      authority: "DealerKit to Shared Rent2Buy Wix CMS",
      status: "completed",
      startedAt,
      matchedRecords: preview.changedRecords,
      changedRecords: result.changedRecords,
      failureCount: 0,
      result: {
        dealerRetailPrice: preview.dealerRetailPrice,
        proposedMonthlyExVat: preview.proposedMonthlyExVat,
        proposedInitialExVat: preview.proposedInitialExVat,
        proposedTermMonths: preview.proposedTermMonths,
        collections: result.collections,
        wixVerified: result.wixVerified,
        verified: result.verified,
        verifiedLive: result.verifiedLive,
        publicWebsiteVerification: result.publicWebsiteVerification,
        crmMirrorSynced: result.crmMirrorSynced,
      },
    });

    return response.status(200).json({
      ok: true,
      registration: input.registration,
      dealerRetailPrice: preview.dealerRetailPrice,
      proposedMonthlyExVat: preview.proposedMonthlyExVat,
      proposedInitialExVat: preview.proposedInitialExVat,
      proposedTermMonths: preview.proposedTermMonths,
      ...result,
    });
  } catch (error) {
    if (traceId && input) {
      await writeStockWatchActionLog({
        traceId,
        pipeline: "rent2buy",
        action: "rent2buy_price_update",
        registration: input.registration,
        authority: "DealerKit to Shared Rent2Buy Wix CMS",
        status: "failed",
        startedAt,
        failureCount: 1,
        error: clean(error?.message),
        result: error?.details || null,
      });
    }
    return response.status(error?.status || 502).json({
      ok: false,
      message: clean(error?.message || "Rent2Buy price update could not be completed."),
      details: error?.details || {},
    });
  }
}
