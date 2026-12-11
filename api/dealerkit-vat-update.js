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
import { formatRetailPrice, normalizeFinanceRegistration } from "../lib/vanscoWixPrice.js";
import { cashPriceNumber } from "../lib/vfcFinancePriceMatrix.mjs";
import { getVfcPricingReviewHold } from "../lib/vfcPricingReviewHolds.mjs";
import { calculatePublishedRent2BuyPricing } from "../lib/dealerKitPublishedPrice.js";
import { pendingRent2BuySpecialDeal } from "../lib/rent2BuyProtectedSpecialDeals.mjs";
import { rent2BuyInitialRentalLadder } from "../lib/rent2BuyFlexiblePricing.mjs";
import {
  extractRegistrationYear,
  isWixStatusReservedOrHeld,
  parseStrictVehicleMileage,
} from "../lib/dealerKitRent2BuyPriceWatch.js";
import {
  loadActiveManualSpecialDeal,
  verifyLivePublicRent2BuyCalculator,
} from "./dealerkit-rent2buy-price-update.js";
import {
  FINANCE_PRICE_VAT_ALLOWED_PATCH_FIELDS,
  FINANCE_RECONCILIATION_MODES,
  VAT_ALLOWED_PATCH_FIELDS,
  VAT_FINANCE_CANONICAL,
  VAT_FINANCE_COLLECTIONS,
  buildFinancePriceVatFieldPatch,
  buildFinanceVatFieldPatch,
  calculateFinanceIllustrationForVat,
  classifyDealerKitVat,
  classifyFinancePriceVatScenario,
  classifyPublishedFinanceVat,
  encodeVatPendingVerificationInNotes,
  extractDetailCashPrice,
  formatDealerKitVatLabel,
  formatPublishedVatLabel,
  isFinanceVatDiscrepancy,
  isFinanceWixStatusReservedOrHeld,
  isHighRiskUnderstatedVat,
  stripVatPendingVerificationMarker,
  targetWixVatTextForDealerKit,
  verifyDealerKitVatPriceBasis,
} from "../lib/dealerKitVatWatch.js";

const clean = (value, limit = 1000) => String(value ?? "").trim().slice(0, limit);
const API_KEY_HEADER = "x-marketing-customer-database-key";
const DEFAULT_PUBLIC_VFC_ORIGIN = "https://www.vanfinancecompany.co.uk";
const DEFAULT_PUBLIC_STANDALONE_R2B_ORIGIN = "https://www.rent2buyvans.co.uk";
const HOLD_APPROVAL_DECISIONS = Object.freeze(new Set([
  "reconcile_vat_with_verified_dealerkit_basis",
  "reconcile_price_vat_with_verified_dealerkit_basis",
]));
const REGISTRATION_EXTRACT_PATTERN = /\b([A-Z]{2}[0-9]{2}\s?[A-Z]{3}|[A-Z][0-9]{1,3}\s?[A-Z]{3}|[A-Z]{3}\s?[0-9]{1,3}[A-Z]|[0-9]{1,4}\s?[A-Z]{1,3})\b/i;

export class VatUpdateError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function isVatWriteEnvironmentAllowed(environment = process.env) {
  return clean(environment?.VERCEL_ENV, 40).toLowerCase() === "production"
    && environment?.DEALERKIT_VAT_UPDATE_DISABLED !== "true";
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
    catch { throw new VatUpdateError(400, "The request body is not valid JSON."); }
  }
  return body;
}

function checkedInput(body) {
  const request = parseBody(body);
  const pipeline = clean(request.pipeline || "finance", 32).toLowerCase();
  if (pipeline !== "finance") {
    throw new VatUpdateError(400, "Finance Vans price and VAT updates are restricted to Finance Vans only.");
  }
  const rawMode = clean(request.mode || "vat_only", 40).toLowerCase();
  if (!FINANCE_RECONCILIATION_MODES.includes(rawMode)) {
    throw new VatUpdateError(400, "Unsupported Finance Vans reconciliation mode.");
  }
  const registration = normalizeFinanceRegistration(request.registration);
  const supplierStockId = clean(request.supplierStockId || request.supplier_stock_id, 300);
  if (!/^[A-Z0-9]{5,8}$/.test(registration) || !supplierStockId) {
    throw new VatUpdateError(400, "A valid Finance Van registration and DealerKit stock ID are required.");
  }
  return { ...request, pipeline: "finance", mode: rawMode, registration, supplierStockId };
}

async function liveDealerKitVehicle(input, fetchDetail = fetchDealerKitStockDetail) {
  let vehicle;
  try {
    vehicle = await fetchDetail(input.supplierStockId, { specifications: false });
  } catch (error) {
    throw new VatUpdateError(502, `DealerKit could not be rechecked: ${clean(error?.message, 500) || "request failed"}`);
  }
  if (normalizeFinanceRegistration(vehicle?.registration) !== input.registration
    || clean(vehicle?.supplierStockId, 300) !== input.supplierStockId) {
    throw new VatUpdateError(409, "DealerKit stock ID or registration changed. Refresh Stock Watch before updating VAT.");
  }
  const status = clean(vehicle?.status || vehicle?.sourceStatus, 80).toLowerCase().replace(/[\s-]+/g, "_");
  if (!["available", "in_stock", "due_in"].includes(status)) {
    throw new VatUpdateError(409, "DealerKit does not currently show this Finance Van as available. Nothing was changed.");
  }
  const dealerVatStatus = classifyDealerKitVat(vehicle);
  const targetWixVatText = targetWixVatTextForDealerKit(vehicle);
  if (dealerVatStatus === "unknown" || !targetWixVatText) {
    throw new VatUpdateError(409, "DealerKit VAT status is not verified for this vehicle. Nothing was changed.");
  }
  return { vehicle, dealerVatStatus, targetWixVatText };
}

async function readPublishedWixRow(configuration, collectionId, registration, query = queryControlledRegistrationItems) {
  const rows = await query(configuration, collectionId, registration);
  const published = rows.filter((item) => wixItemPublishStatus(item) === "PUBLISHED");
  if (published.length > 1) {
    throw new VatUpdateError(409, `Multiple published Wix records found in ${collectionId} for ${registration}. Resolve duplicates before updating VAT.`);
  }
  if (!published.length) {
    if (rows.some((item) => !wixItemPublishStatus(item))) {
      throw new VatUpdateError(409, `Wix publish status could not be verified in ${collectionId}.`);
    }
    return null;
  }
  const item = published[0];
  if (!item?.id) {
    throw new VatUpdateError(409, `Missing published Wix item ID in ${collectionId}.`);
  }
  return item;
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function fingerprintFor(input, dealerVatStatus, targetWixVatText, targetRetail, currentRetail, priceBasis, targets) {
  const payload = {
    pipeline: "finance",
    mode: input.mode || "vat_only",
    registration: input.registration,
    supplierStockId: input.supplierStockId,
    dealerVatStatus,
    targetWixVatText,
    retailPrice: targetRetail,
    currentRetailPrice: currentRetail,
    priceBasisOk: Boolean(priceBasis?.ok),
    dealerRetailPrice: priceBasis?.dealerRetailPrice ?? null,
    dealerCashPrice: priceBasis?.dealerCashPrice ?? null,
    targets: targets.map((item) => ({
      collectionId: item.collectionId,
      itemId: item.itemId,
      current: item.current,
      proposed: item.proposed,
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function assertAllowedFields(fields = {}, mode = "vat_only") {
  const allowlist = mode === "vat_only" ? VAT_ALLOWED_PATCH_FIELDS : FINANCE_PRICE_VAT_ALLOWED_PATCH_FIELDS;
  for (const key of Object.keys(fields)) {
    if (!allowlist.has(key)) {
      throw new VatUpdateError(500, `Field "${key}" is not permitted in a Finance Vans ${mode} update.`);
    }
  }
}

export function verifyHeldVatReview(input, preview) {
  if (!preview?.reviewHold) return;
  const approval = input?.holdReview || input?.hold_review || null;
  const typedReg = normalizeFinanceRegistration(approval?.registration);
  if (typedReg !== preview.registration
    || approval?.confirmed !== true
    || !HOLD_APPROVAL_DECISIONS.has(clean(approval?.decision, 100))) {
    throw new VatUpdateError(
      409,
      `This vehicle (${preview.registration}) has a historic pricing review hold. Inspect the live listing/detail comparison and DealerKit net/gross price basis, confirm reconciliation, and type the registration before updating.`,
      { code: "historic_pricing_review_hold", registration: preview.registration, reviewHold: preview.reviewHold },
    );
  }
  if (!preview.priceBasis?.ok) {
    throw new VatUpdateError(
      409,
      "This held vehicle still has an unverified or ambiguous DealerKit net/gross price basis. Reconcile retail price and VAT together before applying.",
      { code: "held_vehicle_price_basis_blocked", blockers: preview.priceBasis?.blockers || [] },
    );
  }
}

export async function buildVatPreview(input, dependencies = {}) {
  const checked = checkedInput(input);
  const config = dependencies.configuration || controlledWixConfiguration();
  const query = dependencies.query || queryControlledRegistrationItems;
  const { vehicle, dealerVatStatus, targetWixVatText } = await liveDealerKitVehicle(checked, dependencies.fetchDetail);

  const foundRows = [];
  // Query in small bounded batches to respect Wix rate limits.
  for (let index = 0; index < VAT_FINANCE_COLLECTIONS.length; index += 3) {
    const slice = VAT_FINANCE_COLLECTIONS.slice(index, index + 3);
    const batch = await Promise.all(slice.map(async (collection) => ({
      collection,
      row: await readPublishedWixRow(config, collection.id, checked.registration, query),
    })));
    foundRows.push(...batch);
  }

  const presentIds = new Set(foundRows.filter(({ row }) => Boolean(row)).map(({ collection }) => collection.id));
  const missingCanonical = VAT_FINANCE_CANONICAL.filter((id) => !presentIds.has(id));
  if (missingCanonical.length) {
    throw new VatUpdateError(409, `Required published Finance Wix records are missing: ${missingCanonical.join(", ")}. Nothing was changed.`);
  }

  const masterEntry = foundRows.find(({ collection }) => collection.id === "VANFINANCE-ALLVANS");
  const detailEntry = foundRows.find(({ collection }) => collection.id === "VANFINANCEPAGES");
  const masterStatus = clean(masterEntry?.row?.data?.status, 100);
  const detailStatus = clean(detailEntry?.row?.data?.status, 100);
  if (isFinanceWixStatusReservedOrHeld(masterStatus) || isFinanceWixStatusReservedOrHeld(detailStatus)) {
    throw new VatUpdateError(
      409,
      `Wix currently marks ${checked.registration} as reserved, deposit taken, or sold (${masterStatus || detailStatus}). Existing agreed customer quotations and holding deposits must not be altered.`,
      { code: "vehicle_reserved_or_deposit_held", registration: checked.registration, masterStatus, detailStatus },
    );
  }
  const masterRetail = cashPriceNumber(masterEntry?.row?.data?.price);
  if (masterRetail === null) {
    throw new VatUpdateError(409, "VANFINANCE-ALLVANS retail price could not be parsed safely. Review Wix before updating VAT.");
  }

  const mode = checked.mode || "vat_only";
  const allowPriceChange = mode !== "vat_only";
  const wixVatRaw = clean(masterEntry?.row?.data?.vat, 100);
  const wixVatStatus = classifyPublishedFinanceVat(wixVatRaw);
  const detailVatStatus = classifyPublishedFinanceVat(detailEntry?.row?.data?.priceVat);
  const detailRetail = extractDetailCashPrice(detailEntry?.row?.data?.priceVat);
  const priceBasis = verifyDealerKitVatPriceBasis(vehicle, masterRetail, wixVatStatus, { allowPriceChange });
  const vatDiffers = isFinanceVatDiscrepancy(dealerVatStatus, wixVatStatus);
  const detailVatDiffers = isFinanceVatDiscrepancy(dealerVatStatus, detailVatStatus);
  if (mode === "price_only" && (vatDiffers || detailVatDiffers)) {
    priceBasis.blockers.push({
      code: "vat_mismatch_requires_combined_update",
      message: "Published VAT status disagrees with DealerKit. Use the combined Update Price & VAT workflow so price and VAT are reconciled together.",
    });
    priceBasis.ok = false;
  }

  const targetRetail = allowPriceChange
    ? (priceBasis.dealerRetailPrice ?? masterRetail)
    : masterRetail;
  const scenarioInfo = classifyFinancePriceVatScenario({
    dealerRetailPrice: priceBasis.dealerRetailPrice,
    wixRetailPrice: masterRetail,
    dealerVatStatus,
    wixVatStatus,
  });

  const targets = [];
  let monthlyPrice = null;
  const priceOnlyVatConflict = mode === "price_only" && (vatDiffers || detailVatDiffers);

  if (!priceOnlyVatConflict) {
    for (const { collection, row } of foundRows) {
      if (!row) continue;
      const patch = allowPriceChange
        ? buildFinancePriceVatFieldPatch(collection, row.data || {}, {
          dealerVatStatus,
          targetRetailPrice: targetRetail,
          currentWixVatStatus: wixVatStatus,
          mode,
          wasReferenceRetail: masterRetail,
        })
        : buildFinanceVatFieldPatch(collection, row.data || {}, {
          dealerVatStatus,
          expectedRetailPrice: masterRetail,
        });
      if (patch.error) throw new VatUpdateError(409, `${collection.id}: ${patch.error}`);
      if (monthlyPrice === null && patch.monthlyPrice !== null) monthlyPrice = patch.monthlyPrice;
      if (!patch.changed) continue;
      assertAllowedFields(patch.fields, mode);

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

  const financeBefore = calculateFinanceIllustrationForVat(
    masterRetail,
    wixVatStatus !== "unknown" ? wixVatStatus : detailVatStatus,
  );
  const targetEffectiveVatStatus = targetWixVatText === "+VAT" ? "plus_vat" : "no_vat";
  const financeAfter = calculateFinanceIllustrationForVat(targetRetail, targetEffectiveVatStatus);
  if (monthlyPrice === null && financeAfter?.monthlyRounded != null) {
    monthlyPrice = financeAfter.monthlyRounded;
  }
  const fingerprint = fingerprintFor(checked, dealerVatStatus, targetWixVatText, targetRetail, masterRetail, priceBasis, targets);
  const reviewHold = getVfcPricingReviewHold(checked.registration);

  const listingMonthly = cashPriceNumber(clean(masterEntry?.row?.data?.salePrice, 200).replace(/^FROM\s+/i, ""));
  const detailMonthly = cashPriceNumber(detailEntry?.row?.data?.mthPrice);
  const listingDetailComparison = {
    listing: {
      collectionId: "VANFINANCE-ALLVANS",
      price: clean(masterEntry?.row?.data?.price, 200),
      vat: wixVatRaw,
      salePrice: clean(masterEntry?.row?.data?.salePrice, 200),
    },
    detail: {
      collectionId: "VANFINANCEPAGES",
      priceVat: clean(detailEntry?.row?.data?.priceVat, 300),
      mthPrice: clean(detailEntry?.row?.data?.mthPrice, 200),
    },
    listingDetailVatDisagrees: wixVatStatus !== detailVatStatus,
    listingDetailRetailDisagrees: detailRetail !== null && detailRetail !== masterRetail,
    listingDetailMonthlyDisagrees: listingMonthly !== null && detailMonthly !== null && listingMonthly !== detailMonthly,
  };

  return {
    ok: true,
    pipeline: "finance",
    mode,
    reconciliationMode: mode,
    registration: checked.registration,
    supplierStockId: checked.supplierStockId,
    title: clean(masterEntry?.row?.data?.vanDescription || vehicle?.title || checked.registration, 400),
    currentRetailPrice: masterRetail,
    currentRetailPriceText: formatRetailPrice(masterRetail),
    retailPrice: targetRetail,
    retailPriceText: formatRetailPrice(targetRetail),
    dealerRetailPrice: priceBasis.dealerRetailPrice,
    dealerRetailPriceText: priceBasis.dealerRetailPrice !== null ? formatRetailPrice(priceBasis.dealerRetailPrice) : "Not available",
    priceDelta: scenarioInfo.priceDelta,
    priceDifference: scenarioInfo.priceDifference,
    priceDirection: scenarioInfo.priceDirection,
    dealerCashPrice: priceBasis.dealerCashPrice,
    dealerCashVatAmount: priceBasis.dealerCashVatAmount,
    monthlyPrice,
    dealerVatStatus,
    dealerVatLabel: formatDealerKitVatLabel(dealerVatStatus, vehicle?.sourceVatStatus),
    wixVatStatus,
    wixVatRaw,
    wixVatLabel: formatPublishedVatLabel(wixVatStatus, wixVatRaw),
    detailVatStatus,
    targetWixVatText,
    highRiskUnderstatedVat: isHighRiskUnderstatedVat(dealerVatStatus, wixVatStatus),
    priceBasis,
    listingDetailComparison,
    financeBefore,
    financeAfter,
    reviewHold,
    changedRecords: targets.length,
    checkedCollections: VAT_FINANCE_COLLECTIONS.length,
    fingerprint,
    canApply: targets.length > 0 && priceBasis.ok,
    warning: allowPriceChange
      ? "Finance Vans only. Only retail price, VAT treatment, and linked finance price display fields will change. Rent2Buy pricing, images, descriptions and unrelated vehicle information will not be altered."
      : "Finance Vans only. Only VAT treatment and linked finance price display fields will change. Rent2Buy pricing, images, descriptions and unrelated vehicle information will not be altered.",
    targets: targets.map((item) => ({
      collectionId: item.collectionId,
      collectionLabel: item.collectionLabel,
      kind: item.kind,
      itemId: item.itemId,
      current: item.current,
      proposed: item.proposed,
      changedFields: item.changedFields,
    })),
    // Server-only write plan, stripped before returning HTTP preview.
    _plan: {
      config,
      mode,
      targets,
      vehicle,
      masterRetail,
      targetRetail,
      monthlyPrice,
      dealerVatStatus,
      targetWixVatText,
      priceBasis,
      financeAfter,
      fingerprint,
    },
  };
}

async function patchItem(config, target, values, request = controlledWixRequest, mode = "vat_only") {
  assertAllowedFields(values, mode);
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
    throw new VatUpdateError(409, `Wix record identity changed in ${target.collectionId}.`);
  }
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (!sameValue(row.data?.[field], expectedValue)) {
      throw new VatUpdateError(409, `Wix ${field} did not match expected value in ${target.collectionId}.`);
    }
  }
  return row;
}

async function verifyCanonicalLiveVat(config, registration, targetWixVatText, targetRetail, monthlyPrice, query = queryControlledRegistrationItems) {
  const [masterRow, detailRow] = await Promise.all([
    readPublishedWixRow(config, "VANFINANCE-ALLVANS", registration, query),
    readPublishedWixRow(config, "VANFINANCEPAGES", registration, query),
  ]);
  if (!masterRow || !detailRow) {
    throw new VatUpdateError(502, "Live verification could not read both VANFINANCE-ALLVANS and VANFINANCEPAGES.");
  }
  const liveMasterPrice = cashPriceNumber(masterRow.data?.price);
  const liveMasterVat = clean(masterRow.data?.vat, 100);
  const liveDetailPriceVat = clean(detailRow.data?.priceVat, 500);
  const expectedDetailPriceVat = `${formatRetailPrice(targetRetail)} ${targetWixVatText}`;
  const expectedSalePrice = `FROM £${monthlyPrice} P/M`;
  const expectedMthPrice = `£${monthlyPrice}`;

  if (liveMasterPrice !== targetRetail
    || liveMasterVat !== targetWixVatText
    || liveDetailPriceVat !== expectedDetailPriceVat
    || clean(masterRow.data?.salePrice, 200) !== expectedSalePrice
    || clean(detailRow.data?.mthPrice, 200) !== expectedMthPrice) {
    throw new VatUpdateError(502, "Live Wix verification did not confirm the corrected retail price, VAT, and finance display across listing and detail records.");
  }

  return {
    masterPrice: formatRetailPrice(liveMasterPrice),
    masterVat: liveMasterVat,
    detailPriceVat: liveDetailPriceVat,
    salePrice: clean(masterRow.data?.salePrice, 200),
    mthPrice: clean(detailRow.data?.mthPrice, 200),
  };
}

function formatGbp2(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return `£${number.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function verifyPublicWebsiteVat({
  registration,
  retailPrice,
  targetWixVatText,
  monthlyPrice,
  expectedFinanceAfter,
  environment = process.env,
  fetchImplementation = fetch,
  retryDelayMs = 1500,
} = {}) {
  const reg = normalizeFinanceRegistration(registration);
  const origin = clean(environment?.VFC_PUBLIC_SITE_ORIGIN, 500).replace(/\/+$/, "") || DEFAULT_PUBLIC_VFC_ORIGIN;
  const pageUrl = `${origin}/vans/${reg.toLowerCase()}`;
  const apiUrl = `${origin}/api/jasmine-vehicle?registration=${encodeURIComponent(reg)}`;
  const expectPlusVat = targetWixVatText === "+VAT";
  const expectedDepositText = formatGbp2(expectedFinanceAfter?.defaultDeposit ?? 0);
  const expectedCashText = formatGbp2(expectedFinanceAfter?.cashPrice ?? retailPrice);
  const expectedRetailFormatted = formatRetailPrice(retailPrice);
  const expectedMonthlyText = `£${monthlyPrice}`;

  async function probeOnce() {
    let pageStatus = 0;
    let apiStatus = 0;
    let html = "";
    let apiPayload = null;
    try {
      const [pageResponse, apiResponse] = await Promise.all([
        fetchImplementation(pageUrl, { method: "GET", cache: "no-store", signal: AbortSignal.timeout(10000) }),
        fetchImplementation(apiUrl, { method: "GET", cache: "no-store", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) }),
      ]);
      pageStatus = pageResponse.status;
      apiStatus = apiResponse.status;
      html = pageResponse.ok ? await pageResponse.text() : "";
      apiPayload = apiResponse.ok ? await apiResponse.json().catch(() => null) : null;
    } catch (error) {
      return {
        verified: false,
        url: pageUrl,
        apiUrl,
        pageHttpStatus: pageStatus,
        apiHttpStatus: apiStatus,
        calculatorPresent: false,
        calculatorVatMatched: false,
        retailVatMatched: false,
        monthlyMatched: false,
        observedDepositHelp: null,
        observedApiVatStatus: null,
        observedApiRetail: null,
        observedApiMonthly: null,
        pendingCacheRevalidation: false,
        error: clean(error?.message || error, 500) || "Public Van Finance Company website could not be reached.",
      };
    }

    const calculatorPresent = /YOUR FINANCE ILLUSTRATION|Estimated monthly repayment/i.test(html);
    const hasVatLine = /VAT included in cash price/i.test(html);
    const depositHelpMatch = html.match(/Defaults to £[0-9,.]+[^<.]*/i);
    const observedDepositHelp = depositHelpMatch ? depositHelpMatch[0] : null;
    const htmlContainsCashPrice = expectedCashText ? html.includes(expectedCashText) : false;

    const apiVehicle = apiPayload?.vehicle || null;
    const observedApiVatStatus = clean(apiVehicle?.vat_status, 120) || null;
    const observedApiRetail = clean(apiVehicle?.pricing?.finance_retail_vat ?? apiVehicle?.pricing?.retail, 200) || null;
    const observedApiMonthly = clean(apiVehicle?.pricing?.finance_monthly ?? apiVehicle?.pricing?.monthly, 120) || null;

    const apiVatNorm = classifyPublishedFinanceVat(observedApiVatStatus || observedApiRetail || "");
    const apiRetailAmount = cashPriceNumber(observedApiRetail);
    const retailPriceMatches = apiRetailAmount === cashPriceNumber(retailPrice);

    const calculatorVatMatched = expectPlusVat
      ? Boolean(
        calculatorPresent
        && hasVatLine
        && observedDepositHelp
        && observedDepositHelp.includes(expectedDepositText)
        && /the VAT amount/i.test(observedDepositHelp)
        && htmlContainsCashPrice,
      )
      : Boolean(
        calculatorPresent
        && !hasVatLine
        && observedDepositHelp
        && observedDepositHelp.includes("£0.00")
        && !/the VAT amount/i.test(observedDepositHelp)
        && htmlContainsCashPrice,
      );

    const retailVatMatched = expectPlusVat
      ? Boolean(
        retailPriceMatches
        && apiVatNorm === "plus_vat"
        && /\+\s*VAT/i.test(observedApiRetail || "")
        && html.includes(expectedRetailFormatted),
      )
      : Boolean(
        retailPriceMatches
        && apiVatNorm === "no_vat"
        && !/\+\s*VAT/i.test(observedApiRetail || "")
        && html.includes(expectedRetailFormatted),
      );

    const monthlyMatched = Boolean(
      observedApiMonthly
      && observedApiMonthly.replace(/\s+/g, "") === expectedMonthlyText,
    );

    const verified = pageStatus === 200 && apiStatus === 200 && calculatorVatMatched && retailVatMatched && monthlyMatched;
    const pendingCacheRevalidation = pageStatus === 200 && apiStatus === 200 && !verified;

    return {
      verified,
      url: pageUrl,
      apiUrl,
      pageHttpStatus: pageStatus,
      apiHttpStatus: apiStatus,
      calculatorPresent,
      calculatorVatMatched,
      retailVatMatched,
      monthlyMatched,
      observedDepositHelp,
      observedApiVatStatus,
      observedApiRetail,
      observedApiMonthly,
      expectedDepositText,
      expectedCashText,
      expectedMonthlyText,
      pendingCacheRevalidation,
      error: verified
        ? null
        : pageStatus !== 200 || apiStatus !== 200
          ? `Public website returned page HTTP ${pageStatus}, API HTTP ${apiStatus}.`
          : "Public Van Finance Company website/calculator has not yet reflected the updated VAT treatment (may be awaiting cache refresh).",
    };
  }

  let check = await probeOnce();
  if (!check.verified && check.pendingCacheRevalidation && retryDelayMs > 0) {
    await sleep(retryDelayMs);
    check = await probeOnce();
  }
  return check;
}

/**
 * Read-only verification of both public Rent2Buy live quote calculators
 * (vanfinancecompany.co.uk and rent2buyvans.co.uk) after a Finance Vans price change.
 * Never modifies Rent2Buy Wix CMS or protected specials.
 */
export async function verifyPostFinanceRent2BuyCalculators({
  registration,
  vehicle = {},
  targetRetail,
  config,
  query = queryControlledRegistrationItems,
  fetchImplementation = fetch,
  loadManualSpecial = loadActiveManualSpecialDeal,
  environment = process.env,
  currentYear = new Date().getUTCFullYear(),
} = {}) {
  const reg = normalizeFinanceRegistration(registration);
  let r2bRow = null;
  try {
    r2bRow = await readPublishedWixRow(config, "ALLRENT2BUYVANS", reg, query);
  } catch (error) {
    return {
      applicable: true,
      verified: false,
      error: `Could not check whether ${reg} is also listed on Rent2Buy (${clean(error?.message || error, 240)}).`,
    };
  }
  if (!r2bRow) {
    return { applicable: false, verified: true, reason: "not_published_on_rent2buy" };
  }
  if (isWixStatusReservedOrHeld(r2bRow.data?.status)) {
    return { applicable: false, verified: true, reason: "rent2buy_reserved_or_deposit_held" };
  }
  if (pendingRent2BuySpecialDeal(reg)) {
    return { applicable: false, verified: true, reason: "protected_legacy_special" };
  }
  try {
    const manualSpecial = await loadManualSpecial(reg);
    if (manualSpecial) {
      return { applicable: false, verified: true, reason: "approved_manual_special" };
    }
  } catch (error) {
    return {
      applicable: true,
      verified: false,
      error: `Could not verify Rent2Buy manual special status for ${reg} (${clean(error?.message || error, 240)}).`,
    };
  }

  const mileage = parseStrictVehicleMileage(vehicle?.mileage);
  const registrationYear = extractRegistrationYear({ ...(vehicle || {}), registration: vehicle?.registration || reg });
  if (mileage === null || !registrationYear) {
    return {
      applicable: true,
      verified: false,
      error: "Could not verify live Rent2Buy quote calculators because vehicle mileage or registration year is missing or invalid.",
    };
  }

  const pricing = calculatePublishedRent2BuyPricing({
    retailPrice: targetRetail,
    registrationYear,
    mileage,
  });
  if (!pricing) {
    return {
      applicable: true,
      verified: false,
      error: "Could not derive expected Rent2Buy matrix pricing for live calculator verification.",
    };
  }

  const expectedInitialLadder = rent2BuyInitialRentalLadder(targetRetail);
  const vfcOrigin = clean(environment?.VFC_PUBLIC_SITE_ORIGIN, 300).replace(/\/+$/, "") || DEFAULT_PUBLIC_VFC_ORIGIN;
  const standaloneOrigin = clean(environment?.RENT2BUYVANS_PUBLIC_SITE_ORIGIN, 300).replace(/\/+$/, "") || DEFAULT_PUBLIC_STANDALONE_R2B_ORIGIN;

  const [vfc, standalone] = await Promise.all([
    verifyLivePublicRent2BuyCalculator(vfcOrigin, {
      registration: reg,
      pricing,
      expectedInitialLadder,
      fetchImplementation,
    }),
    verifyLivePublicRent2BuyCalculator(standaloneOrigin, {
      registration: reg,
      pricing,
      expectedInitialLadder,
      fetchImplementation,
    }),
  ]);
  const verified = Boolean(vfc?.ok && standalone?.ok);
  const reasons = [];
  if (!vfc?.ok) reasons.push(`Van Finance Company Rent2Buy calculator: ${vfc?.error || "unverified"}`);
  if (!standalone?.ok) reasons.push(`Rent2BuyVans.co.uk calculator: ${standalone?.error || "unverified"}`);

  return {
    applicable: true,
    verified,
    expectedPricing: {
      retailPrice: targetRetail,
      monthlyExVat: pricing.monthly,
      initialExVat: pricing.upfront,
      termMonths: pricing.followingPayments,
    },
    vanfinancecompany: vfc,
    rent2buyvans: standalone,
    error: verified ? null : reasons.join(" | "),
  };
}

function rowMatchesRegistration(title, targetReg) {
  if (normalizeRegistration(title) === targetReg) return true;
  const match = clean(title, 500).toUpperCase().match(REGISTRATION_EXTRACT_PATTERN);
  return Boolean(match && normalizeRegistration(match[1]) === targetReg);
}

export async function persistPendingVatPublicVerification(
  registration,
  vehicle = {},
  pendingState = {},
  { getSupabase = getSupabaseServiceAdmin } = {},
) {
  const reg = normalizeRegistration(registration);
  if (!reg) return { persisted: false, actionId: null };
  const supabase = getSupabase();
  const { data: existing, error: readError } = await supabase
    .from(WATCH_TABLE)
    .select("id,notes,workflow_status,match_status,source_status")
    .eq("pipeline", "finance")
    .eq("registration", reg)
    .limit(1)
    .maybeSingle();
  if (readError) throw new Error(readError.message || "Could not read Finance Stock Watch action record.");

  const nextNotes = encodeVatPendingVerificationInNotes(existing?.notes || "", pendingState);
  const now = new Date().toISOString();

  if (existing?.id) {
    const { data: updated, error: updateError } = await supabase
      .from(WATCH_TABLE)
      .update({ notes: nextNotes, updated_at: now })
      .eq("id", existing.id)
      .select("id")
      .maybeSingle();
    if (updateError) throw new Error(updateError.message || "Could not persist pending public VAT verification.");
    if (!updated?.id) {
      return { persisted: false, actionId: null, affectedRows: 0, mode: "updated" };
    }
    return { persisted: true, actionId: updated.id, affectedRows: 1, mode: "updated" };
  }

  const insertPayload = cacheRowToActionPayload("finance", {
    registration: reg,
    title: vehicle?.title || reg,
    stockUrl: vehicle?.sourceUrl || vehicle?.stockUrl || "",
    imageUrl: vehicle?.primaryImage?.url || vehicle?.imageUrl || "",
    price: pendingState?.retailPrice != null ? String(pendingState.retailPrice) : "",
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
  if (insertError) throw new Error(insertError.message || "Could not create Finance Stock Watch action record for pending VAT verification.");
  if (!inserted?.id) {
    return { persisted: false, actionId: null, affectedRows: 0, mode: "inserted" };
  }
  return { persisted: true, actionId: inserted.id, affectedRows: 1, mode: "inserted" };
}

export async function clearPendingVatPublicVerification(registration, { getSupabase = getSupabaseServiceAdmin } = {}) {
  const reg = normalizeRegistration(registration);
  if (!reg) return { cleared: false, updatedRows: 0 };
  const supabase = getSupabase();
  const { data: rows, error: readError } = await supabase
    .from(WATCH_TABLE)
    .select("id,notes")
    .eq("pipeline", "finance")
    .eq("registration", reg)
    .limit(10);
  if (readError) throw new Error(readError.message || "Could not read Finance Stock Watch action record.");

  let updatedRows = 0;
  const now = new Date().toISOString();
  for (const row of rows || []) {
    const cleaned = stripVatPendingVerificationMarker(row?.notes || "");
    if (cleaned === String(row?.notes ?? "").trim()) continue;
    const { error: updateError } = await supabase
      .from(WATCH_TABLE)
      .update({ notes: cleaned, updated_at: now })
      .eq("id", row.id);
    if (updateError) throw new Error(updateError.message || "Could not clear pending public VAT verification.");
    updatedRows += 1;
  }
  return { cleared: true, updatedRows };
}

export async function syncFinanceMirrorVat(registration, { vat, salePrice, price }, { getSupabase = getSupabaseServiceAdmin } = {}) {
  const reg = normalizeRegistration(registration);
  if (!reg || (!vat && price == null) || (price != null && (!String(price).trim() || !Number.isFinite(Number(price))))) {
    return { synced: false, updatedRows: 0 };
  }
  const supabase = getSupabase();
  const { data: rows, error: readError } = await supabase
    .from("facebook_adverts")
    .select("id,title,is_active")
    .eq("is_active", true)
    .limit(1000);
  if (readError) throw new Error(readError.message || "Could not read facebook_adverts.");

  const matchingRows = (rows || [])
    .filter((row) => rowMatchesRegistration(row?.title, reg) && row?.id != null);
  if (!matchingRows.length) return { synced: false, updatedRows: 0 };

  const patch = {};
  if (vat) patch.vat = vat;
  if (salePrice) patch.salePrice = salePrice;
  if (price !== undefined && price !== null && Number.isFinite(Number(price))) {
    patch.price = Number(price);
  }

  const { data: updatedRows, error: updateError } = await supabase
    .from("facebook_adverts")
    .update(patch)
    .eq("is_active", true)
    .in("id", matchingRows.map((row) => row.id))
    .in("title", [...new Set(matchingRows.map((row) => row.title))])
    .select(["id", "title", "is_active", ...Object.keys(patch)].join(","));
  if (updateError) throw new Error(updateError.message || "Could not update facebook_adverts.");
  return confirmDealerKitMirrorUpdate(matchingRows, updatedRows, "title", patch);
}

async function safeRollbackTarget(config, registration, entry, { query, write, mode = "vat_only" }) {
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
    if (sameValue(liveValue, proposedValue)) {
      fieldsToRestore[field] = originalValue;
    } else {
      concurrentFields.push(field);
    }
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
    return {
      collectionId: target.collectionId,
      phase,
      outcome: "unchanged_confirmed",
      restored: true,
    };
  }

  try {
    await patchItem(config, target, fieldsToRestore, write, mode);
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

export async function applyVatPreview(input, preview, dependencies = {}) {
  const { config, mode = "vat_only", targets, targetWixVatText, masterRetail, targetRetail = masterRetail, monthlyPrice, priceBasis, financeAfter } = preview._plan;
  if (!priceBasis?.ok) {
    throw new VatUpdateError(
      409,
      priceBasis?.blockers?.[0]?.message || "DealerKit net/gross price basis is not verified. Nothing was changed.",
      { blockers: priceBasis?.blockers || [] },
    );
  }
  const query = dependencies.query || queryControlledRegistrationItems;
  const write = dependencies.request || controlledWixRequest;
  const persistPending = dependencies.persistPendingState
    || ((reg, vehicle, state) => persistPendingVatPublicVerification(reg, vehicle, state));
  const clearPending = dependencies.clearPendingState
    || ((reg) => clearPendingVatPublicVerification(reg));

  // Persist pending verification state BEFORE any Wix mutation.
  // If persistence fails, block the update completely so an unverified correction
  // can never be silently dropped across failures or Stock Watch refreshes.
  const initialPendingState = {
    mode,
    targetWixVatText,
    dealerVatStatus: preview._plan.dealerVatStatus,
    wixVatRaw: preview.wixVatRaw || "",
    retailPrice: targetRetail,
    previousRetailPrice: masterRetail,
    monthlyPrice,
    traceId: clean(input.traceId, 120),
    updatedAt: new Date().toISOString(),
    observedApiRetail: null,
    observedApiVatStatus: null,
    observedDepositHelp: null,
    error: mode === "vat_only"
      ? "Finance Vans VAT update started; awaiting live Wix and public website verification."
      : "Finance Vans Price & VAT update started; awaiting live Wix and public website verification.",
  };

  let preWritePersistResult = null;
  try {
    preWritePersistResult = await persistPending(input.registration, preview._plan.vehicle, initialPendingState);
  } catch (persistError) {
    throw new VatUpdateError(
      503,
      "Could not persist pending public verification state before updating Wix. Nothing was changed.",
      { code: "pending_state_persist_failed", cause: clean(persistError?.message || persistError, 500) },
    );
  }
  const persistedRowConfirmed = Boolean(
    preWritePersistResult?.persisted === true
    && (preWritePersistResult?.actionId || Number(preWritePersistResult?.affectedRows || 0) > 0),
  );
  if (!persistedRowConfirmed) {
    throw new VatUpdateError(
      503,
      "Could not confirm a persisted pending verification database record before updating Wix. Nothing was changed.",
      { code: "pending_state_persist_failed" },
    );
  }

  const attempted = [];

  try {
    for (const target of targets) {
      await verifyRowValues(config, input.registration, target, target.current, query);
      // Record BEFORE sending PATCH so a request that times out after committing on Wix
      // is still inspected and safely rolled back if it actually committed.
      const entry = { target, phase: "uncertain" };
      attempted.push(entry);
      await patchItem(config, target, target.proposed, write, mode);
      entry.phase = "committed";
    }
    for (const { target } of attempted) {
      await verifyRowValues(config, input.registration, target, target.proposed, query);
    }
    const verifiedLive = await verifyCanonicalLiveVat(
      config,
      input.registration,
      targetWixVatText,
      targetRetail,
      monthlyPrice,
      query,
    );

    let crmMirrorSynced = false;
    let crmMirrorError = "";
    try {
      const mirrorPatch = mode === "vat_only"
        ? { vat: verifiedLive.masterVat, salePrice: verifiedLive.salePrice }
        : { price: targetRetail, vat: verifiedLive.masterVat, salePrice: verifiedLive.salePrice };
      const mirror = dependencies.syncMirror
        ? await dependencies.syncMirror(input.registration, mirrorPatch)
        : await syncFinanceMirrorVat(input.registration, mirrorPatch);
      crmMirrorSynced = Boolean(mirror?.synced);
    } catch (error) {
      crmMirrorError = clean(error?.message || error, 500);
    }

    // Verify the live public Van Finance Company website and its finance calculator.
    // Do not roll back an already-verified Wix update if the public edge cache is still refreshing.
    const publicWebsiteVerification = dependencies.verifyPublicWebsite
      ? await dependencies.verifyPublicWebsite({
        registration: input.registration,
        retailPrice: targetRetail,
        targetWixVatText,
        monthlyPrice,
        expectedFinanceAfter: financeAfter,
      })
      : await verifyPublicWebsiteVat({
        registration: input.registration,
        retailPrice: targetRetail,
        targetWixVatText,
        monthlyPrice,
        expectedFinanceAfter: financeAfter,
        fetchImplementation: dependencies.publicFetch || fetch,
      });

    // After any Finance retail price change, also verify read-only that both live Rent2Buy quote
    // calculators reflect the updated underlying retail source if this van is dual-listed on Rent2Buy.
    let rent2buyCalculatorVerification = null;
    if (mode !== "vat_only") {
      rent2buyCalculatorVerification = dependencies.verifyRent2BuyCalculators
        ? await dependencies.verifyRent2BuyCalculators({
          registration: input.registration,
          vehicle: preview._plan.vehicle,
          targetRetail,
        })
        : await verifyPostFinanceRent2BuyCalculators({
          registration: input.registration,
          vehicle: preview._plan.vehicle,
          targetRetail,
          config,
          query,
          fetchImplementation: dependencies.publicFetch || fetch,
          loadManualSpecial: dependencies.loadManualSpecial || loadActiveManualSpecialDeal,
          environment: dependencies.environment || process.env,
        });
    }

    const rent2buyCalculatorVerified = !rent2buyCalculatorVerification?.applicable
      || rent2buyCalculatorVerification.verified === true;
    const verified = Boolean(
      publicWebsiteVerification?.verified === true
      && crmMirrorSynced === true
      && rent2buyCalculatorVerified,
    );

    const failureReasons = [];
    if (publicWebsiteVerification?.verified !== true) {
      failureReasons.push(publicWebsiteVerification?.error || "Public Van Finance Company website/calculator has not yet confirmed the updated price and VAT treatment.");
    }
    if (!crmMirrorSynced) {
      failureReasons.push(`CRM Finance mirror (facebook_adverts) failed to sync${crmMirrorError ? `: ${crmMirrorError}` : "."}`);
    }
    if (!rent2buyCalculatorVerified) {
      failureReasons.push(rent2buyCalculatorVerification?.error || "Live Rent2Buy quote calculators have not yet confirmed the updated underlying retail price.");
    }

    const pendingPublicVerification = verified
      ? null
      : {
        ...initialPendingState,
        updatedAt: new Date().toISOString(),
        observedApiRetail: publicWebsiteVerification?.observedApiRetail || null,
        observedApiVatStatus: publicWebsiteVerification?.observedApiVatStatus || null,
        observedDepositHelp: publicWebsiteVerification?.observedDepositHelp || null,
        crmMirrorSynced,
        rent2buyCalculatorVerified: rent2buyCalculatorVerification?.applicable ? rent2buyCalculatorVerified : null,
        error: failureReasons.join(" | "),
      };

    let pendingStatePersisted = true;
    let pendingStateError = "";
    try {
      if (verified) {
        await clearPending(input.registration);
      } else {
        // Refresh persisted pending state with observed public-site / CRM mirror diagnostics;
        // even if this refresh fails, the pre-write persisted marker remains safely stored.
        await persistPending(input.registration, preview._plan.vehicle, pendingPublicVerification);
      }
    } catch (error) {
      pendingStateError = clean(error?.message || error, 500);
    }

    return {
      mode,
      wixVerified: true,
      verified,
      changedRecords: attempted.length,
      collections: attempted.map(({ target }) => target.collectionId),
      verifiedLive,
      publicWebsiteVerification,
      rent2buyCalculatorVerification,
      pendingPublicVerification,
      pendingStatePersisted,
      pendingStateError: pendingStateError || null,
      crmMirrorSynced,
      crmMirrorError: crmMirrorError || null,
    };
  } catch (error) {
    const rollback = [];
    for (const entry of [...attempted].reverse()) {
      rollback.push(await safeRollbackTarget(config, input.registration, entry, { query, write, mode }));
    }
    const rollbackFullyVerified = rollback.every((item) => item.restored === true);
    // Preserve pending verification state through failures (never clear on error or rollback).
    try {
      await persistPending(input.registration, preview._plan.vehicle, {
        ...initialPendingState,
        updatedAt: new Date().toISOString(),
        error: rollbackFullyVerified
          ? `VAT update did not complete (${clean(error?.message, 180)}). Wix rollback verified; review before retrying.`
          : `VAT update did not complete and rollback requires manual Wix verification (${clean(error?.message, 160)}).`,
      });
    } catch {
      // Pre-write pending state is already persisted in vansco_stock_watch.
    }
    throw new VatUpdateError(
      502,
      rollbackFullyVerified
        ? "VAT update did not complete and all affected Wix records were verified back in their original state. The discrepancy remains open."
        : "VAT update did not complete and one or more Wix records could not be verified as restored (or had concurrent edits). Review Wix manually before retrying.",
      { cause: clean(error?.message, 1000), rollback, rollbackFullyVerified, pendingStatePreserved: true },
    );
  }
}

export async function runVerifyPublicAction(input, dependencies = {}) {
  const environment = dependencies.environment || process.env;
  const allowDbWrites = isVatWriteEnvironmentAllowed(environment);
  const startedAt = dependencies.startedAt || new Date();
  const buildPreview = dependencies.buildPreview || buildVatPreview;
  const verifyPublic = dependencies.verifyPublicWebsite || verifyPublicWebsiteVat;
  const clearPending = dependencies.clearPendingState || ((reg) => clearPendingVatPublicVerification(reg));
  const persistPending = dependencies.persistPendingState
    || ((reg, vehicle, state) => persistPendingVatPublicVerification(reg, vehicle, state));
  const logAction = dependencies.logAction || writeStockWatchActionLog;

  const preview = await buildPreview(input);
  const mode = preview.mode || input.mode || "vat_only";
  if (preview.changedRecords > 0) {
    return {
      ok: true,
      mode,
      wixVerified: false,
      verified: false,
      previewOnly: !allowDbWrites,
      writesEnabled: allowDbWrites,
      registration: input.registration,
      targetWixVatText: preview.targetWixVatText,
      message: "Published Wix collections do not yet match DealerKit retail price and VAT status.",
      publicWebsiteVerification: null,
      pendingStatePersisted: false,
    };
  }

  const publicWebsiteVerification = await verifyPublic({
    registration: input.registration,
    retailPrice: preview.retailPrice,
    targetWixVatText: preview.targetWixVatText,
    monthlyPrice: preview.monthlyPrice,
    expectedFinanceAfter: preview.financeAfter,
    retryDelayMs: 0,
  });

  let rent2buyCalculatorVerification = null;
  if (mode !== "vat_only") {
    if (dependencies.verifyRent2BuyCalculators) {
      rent2buyCalculatorVerification = await dependencies.verifyRent2BuyCalculators({
        registration: input.registration,
        vehicle: preview._plan?.vehicle,
        targetRetail: preview.retailPrice,
      });
    } else if (preview._plan?.config) {
      rent2buyCalculatorVerification = await verifyPostFinanceRent2BuyCalculators({
        registration: input.registration,
        vehicle: preview._plan.vehicle,
        targetRetail: preview.retailPrice,
        config: preview._plan.config,
        query: dependencies.query || queryControlledRegistrationItems,
        fetchImplementation: dependencies.publicFetch || fetch,
        loadManualSpecial: dependencies.loadManualSpecial || loadActiveManualSpecialDeal,
        environment,
      });
    }
  }
  const rent2buyCalculatorVerified = !rent2buyCalculatorVerification?.applicable
    || rent2buyCalculatorVerification.verified === true;

  let crmMirrorSynced = true;
  let crmMirrorError = "";
  const shouldSyncMirror = allowDbWrites
    && publicWebsiteVerification?.verified === true
    && rent2buyCalculatorVerified
    && (typeof dependencies.syncMirror === "function" || !dependencies.clearPendingState);
  if (shouldSyncMirror) {
    try {
      const mirrorPatch = mode === "vat_only"
        ? { vat: preview.targetWixVatText, salePrice: `FROM £${preview.monthlyPrice} P/M` }
        : { price: preview.retailPrice, vat: preview.targetWixVatText, salePrice: `FROM £${preview.monthlyPrice} P/M` };
      const mirror = dependencies.syncMirror
        ? await dependencies.syncMirror(input.registration, mirrorPatch)
        : await syncFinanceMirrorVat(input.registration, mirrorPatch);
      crmMirrorSynced = Boolean(mirror?.synced);
      if (!crmMirrorSynced) {
        crmMirrorError = "CRM Finance mirror (facebook_adverts) did not confirm sync.";
      }
    } catch (error) {
      crmMirrorSynced = false;
      crmMirrorError = clean(error?.message || error, 500);
    }
  }

  const verified = Boolean(
    publicWebsiteVerification?.verified === true
    && rent2buyCalculatorVerified
    && crmMirrorSynced,
  );
  const failureReasons = [];
  if (publicWebsiteVerification?.verified !== true) {
    failureReasons.push(publicWebsiteVerification?.error || "Public Van Finance Company website/calculator has not yet confirmed the updated price and VAT treatment.");
  }
  if (!rent2buyCalculatorVerified) {
    failureReasons.push(rent2buyCalculatorVerification?.error || "Live Rent2Buy quote calculators have not yet confirmed the updated underlying retail price.");
  }
  if (!crmMirrorSynced) {
    failureReasons.push(`CRM Finance mirror (facebook_adverts) failed to sync${crmMirrorError ? `: ${crmMirrorError}` : "."}`);
  }

  const pendingPublicVerification = verified
    ? null
    : {
      mode,
      targetWixVatText: preview.targetWixVatText,
      dealerVatStatus: preview.dealerVatStatus,
      wixVatRaw: preview.wixVatRaw || "",
      retailPrice: preview.retailPrice,
      previousRetailPrice: preview.currentRetailPrice ?? preview.retailPrice,
      monthlyPrice: preview.monthlyPrice,
      updatedAt: new Date().toISOString(),
      observedApiRetail: publicWebsiteVerification?.observedApiRetail || null,
      observedApiVatStatus: publicWebsiteVerification?.observedApiVatStatus || null,
      observedDepositHelp: publicWebsiteVerification?.observedDepositHelp || null,
      crmMirrorSynced,
      rent2buyCalculatorVerified: rent2buyCalculatorVerification?.applicable ? rent2buyCalculatorVerified : null,
      error: failureReasons.join(" | "),
    };

  let pendingStatePersisted = false;
  // Never perform any database writes outside production.
  if (allowDbWrites) {
    try {
      if (verified) {
        const cleared = await clearPending(input.registration);
        pendingStatePersisted = Boolean(cleared?.cleared);
        await logAction({
          traceId: createStockWatchTraceId(),
          pipeline: "finance",
          action: "vat_public_verify",
          registration: input.registration,
          authority: "Van Finance Company public website & calculator",
          status: "completed",
          startedAt,
          matchedRecords: 1,
          changedRecords: 0,
          failureCount: 0,
          result: {
            targetWixVatText: preview.targetWixVatText,
            verified: true,
            crmMirrorSynced,
            publicWebsiteVerification,
            rent2buyCalculatorVerification,
          },
        });
      } else {
        const saved = await persistPending(input.registration, preview._plan?.vehicle, pendingPublicVerification);
        pendingStatePersisted = Boolean(saved?.persisted);
      }
    } catch (persistError) {
      console.warn("VAT PENDING STATE UPDATE FAILED", { registration: input.registration, message: clean(persistError?.message || persistError, 500) });
    }
  }

  return {
    ok: true,
    wixVerified: true,
    verified,
    previewOnly: !allowDbWrites,
    writesEnabled: allowDbWrites,
    registration: input.registration,
    targetWixVatText: preview.targetWixVatText,
    retailPrice: preview.retailPrice,
    monthlyPrice: preview.monthlyPrice,
    crmMirrorSynced,
    crmMirrorError: crmMirrorError || null,
    publicWebsiteVerification,
    rent2buyCalculatorVerification,
    pendingPublicVerification,
    pendingStatePersisted,
  };
}

function publicPreview(preview, environment = process.env) {
  const { _plan, ...publicData } = preview;
  const vercelEnv = clean(environment?.VERCEL_ENV, 40).toLowerCase() || "development";
  return {
    ...publicData,
    writesEnabled: isVatWriteEnvironmentAllowed(environment),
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
      throw new VatUpdateError(400, "Unsupported VAT action.");
    }

    if (action === "verify_public") {
      return response.status(200).json(await runVerifyPublicAction(input, { startedAt }));
    }

    if (action === "apply") {
      if (clean(process.env.VERCEL_ENV, 40).toLowerCase() !== "production") {
        throw new VatUpdateError(
          409,
          "Preview and development environments are read-only. Live Finance Vans VAT updates are only permitted from an approved production deployment.",
          { previewOnly: true, vercelEnv: clean(process.env.VERCEL_ENV, 40) || "development" },
        );
      }
      if (process.env.DEALERKIT_VAT_UPDATE_DISABLED === "true") {
        throw new VatUpdateError(423, "Finance Vans VAT writes are temporarily disabled by configuration.");
      }
    }

    const preview = await buildVatPreview(input);
    if (action === "preview") {
      return response.status(200).json(publicPreview(preview));
    }

    if (!/^[a-f0-9]{64}$/.test(clean(input.fingerprint, 100)) || preview.fingerprint !== input.fingerprint) {
      throw new VatUpdateError(409, "DealerKit or Wix data changed after preview. Preview VAT again before applying.");
    }
    if (normalizeFinanceRegistration(input.confirmRegistration) !== input.registration) {
      throw new VatUpdateError(400, "Type the full registration to confirm the Finance Vans VAT update.");
    }
    if (!preview.priceBasis?.ok) {
      throw new VatUpdateError(
        409,
        preview.priceBasis?.blockers?.[0]?.message || "DealerKit net/gross price basis is not verified. Nothing was changed.",
        { blockers: preview.priceBasis?.blockers || [] },
      );
    }
    verifyHeldVatReview(input, preview);

    if (!preview.canApply) {
      const publicWebsiteVerification = await verifyPublicWebsiteVat({
        registration: input.registration,
        retailPrice: preview.retailPrice,
        targetWixVatText: preview.targetWixVatText,
        monthlyPrice: preview.monthlyPrice,
        expectedFinanceAfter: preview.financeAfter,
        retryDelayMs: 0,
      });
      return response.status(200).json({
        ok: true,
        wixVerified: true,
        verified: Boolean(publicWebsiteVerification.verified),
        registration: input.registration,
        targetWixVatText: preview.targetWixVatText,
        changedRecords: 0,
        collections: [],
        publicWebsiteVerification,
      });
    }

    traceId = createStockWatchTraceId();
    const auditAction = preview.mode === "vat_only"
      ? "vat_update"
      : preview.mode === "price_only"
        ? "finance_price_update"
        : "finance_price_vat_update";
    await writeStockWatchActionLog({
      traceId,
      pipeline: "finance",
      action: auditAction,
      registration: input.registration,
      authority: "DealerKit to Van Finance Wix",
      status: "started",
      matchedRecords: preview.changedRecords,
      result: {
        mode: preview.mode,
        fromRetailPrice: preview.currentRetailPrice,
        toRetailPrice: preview.retailPrice,
        fromVat: preview.wixVatRaw || preview.wixVatStatus,
        toVat: preview.targetWixVatText,
        dealerVatStatus: preview.dealerVatStatus,
        retailPrice: preview.retailPrice,
        historicHoldReconciled: Boolean(preview.reviewHold),
      },
    });

    const result = await applyVatPreview({ ...input, traceId }, preview);
    await writeStockWatchActionLog({
      traceId,
      pipeline: "finance",
      action: auditAction,
      registration: input.registration,
      authority: "DealerKit to Van Finance Wix",
      status: "completed",
      startedAt,
      matchedRecords: preview.changedRecords,
      changedRecords: result.changedRecords,
      failureCount: 0,
      result: {
        mode: preview.mode,
        fromRetailPrice: preview.currentRetailPrice,
        toRetailPrice: preview.retailPrice,
        targetWixVatText: preview.targetWixVatText,
        collections: result.collections,
        wixVerified: result.wixVerified,
        verified: result.verified,
        verifiedLive: result.verifiedLive,
        publicWebsiteVerification: result.publicWebsiteVerification,
        crmMirrorSynced: result.crmMirrorSynced,
        historicHoldReconciled: Boolean(preview.reviewHold),
      },
    });

    return response.status(200).json({
      ok: true,
      mode: preview.mode,
      registration: input.registration,
      currentRetailPrice: preview.currentRetailPrice,
      targetWixVatText: preview.targetWixVatText,
      dealerVatStatus: preview.dealerVatStatus,
      retailPrice: preview.retailPrice,
      monthlyPrice: preview.monthlyPrice,
      ...result,
    });
  } catch (error) {
    if (traceId && input) {
      const failedAction = input.mode === "price_only"
        ? "finance_price_update"
        : input.mode === "combined_price_and_vat"
          ? "finance_price_vat_update"
          : "vat_update";
      await writeStockWatchActionLog({
        traceId,
        pipeline: "finance",
        action: failedAction,
        registration: input.registration,
        authority: "DealerKit to Van Finance Wix",
        status: "failed",
        startedAt,
        failureCount: 1,
        error: clean(error?.message),
        result: error?.details || null,
      });
    }
    return response.status(error?.status || 502).json({
      ok: false,
      message: clean(error?.message || "Finance Vans VAT update could not be completed."),
      details: error?.details || {},
    });
  }
}
