import { createHash } from "node:crypto";
import { fetchDealerKitStockDetail } from "./_dealerkit-stock-adapter.js";
import {
  controlledWixConfiguration,
  controlledWixRequest,
  queryControlledRegistrationItems,
} from "./_dealerkit-controlled-publish-state.js";
import { wixItemPublishStatus } from "../lib/dealerKitControlledPublishPlan.js";
import { getSupabaseServiceAdmin, normalizeRegistration } from "./_vansco-cache-utils.js";
import { writeStockWatchActionLog, createStockWatchTraceId } from "./_stock-watch-action-log.js";
import { formatRetailPrice, normalizeFinanceRegistration } from "../lib/vanscoWixPrice.js";
import { cashPriceNumber } from "../lib/vfcFinancePriceMatrix.mjs";
import { getVfcPricingReviewHold } from "../lib/vfcPricingReviewHolds.mjs";
import {
  VAT_ALLOWED_PATCH_FIELDS,
  VAT_FINANCE_CANONICAL,
  VAT_FINANCE_COLLECTIONS,
  buildFinanceVatFieldPatch,
  calculateFinanceIllustrationForVat,
  classifyDealerKitVat,
  classifyPublishedFinanceVat,
  formatDealerKitVatLabel,
  formatPublishedVatLabel,
  isHighRiskUnderstatedVat,
  targetWixVatTextForDealerKit,
} from "../lib/dealerKitVatWatch.js";

const clean = (value, limit = 1000) => String(value ?? "").trim().slice(0, limit);
const API_KEY_HEADER = "x-marketing-customer-database-key";

export class VatUpdateError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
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
    throw new VatUpdateError(400, "VAT updates are restricted to Finance Vans only.");
  }
  const registration = normalizeFinanceRegistration(request.registration);
  const supplierStockId = clean(request.supplierStockId || request.supplier_stock_id, 300);
  if (!/^[A-Z0-9]{5,8}$/.test(registration) || !supplierStockId) {
    throw new VatUpdateError(400, "A valid Finance Van registration and DealerKit stock ID are required.");
  }
  return { ...request, pipeline: "finance", registration, supplierStockId };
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

function fingerprintFor(input, dealerVatStatus, targetWixVatText, retailPrice, targets) {
  const payload = {
    pipeline: "finance",
    registration: input.registration,
    supplierStockId: input.supplierStockId,
    dealerVatStatus,
    targetWixVatText,
    retailPrice,
    targets: targets.map((item) => ({
      collectionId: item.collectionId,
      itemId: item.itemId,
      current: item.current,
      proposed: item.proposed,
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function assertAllowedFields(fields = {}) {
  for (const key of Object.keys(fields)) {
    if (!VAT_ALLOWED_PATCH_FIELDS.has(key)) {
      throw new VatUpdateError(500, `Field "${key}" is not permitted in a Finance Vans VAT update.`);
    }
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
  const masterRetail = cashPriceNumber(masterEntry?.row?.data?.price);
  if (masterRetail === null) {
    throw new VatUpdateError(409, "VANFINANCE-ALLVANS retail price could not be parsed safely. Review Wix before updating VAT.");
  }

  const wixVatRaw = clean(masterEntry?.row?.data?.vat, 100);
  const wixVatStatus = classifyPublishedFinanceVat(wixVatRaw);
  const detailVatStatus = classifyPublishedFinanceVat(detailEntry?.row?.data?.priceVat);

  const targets = [];
  let monthlyPrice = null;

  for (const { collection, row } of foundRows) {
    if (!row) continue;
    const patch = buildFinanceVatFieldPatch(collection, row.data || {}, {
      dealerVatStatus,
      expectedRetailPrice: masterRetail,
    });
    if (patch.error) throw new VatUpdateError(409, `${collection.id}: ${patch.error}`);
    if (monthlyPrice === null && patch.monthlyPrice !== null) monthlyPrice = patch.monthlyPrice;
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

  const financeBefore = calculateFinanceIllustrationForVat(
    masterRetail,
    wixVatStatus !== "unknown" ? wixVatStatus : detailVatStatus,
  );
  const targetEffectiveVatStatus = targetWixVatText === "+VAT" ? "plus_vat" : "no_vat";
  const financeAfter = calculateFinanceIllustrationForVat(masterRetail, targetEffectiveVatStatus);
  const fingerprint = fingerprintFor(checked, dealerVatStatus, targetWixVatText, masterRetail, targets);

  return {
    ok: true,
    pipeline: "finance",
    registration: checked.registration,
    supplierStockId: checked.supplierStockId,
    title: clean(masterEntry?.row?.data?.vanDescription || vehicle?.title || checked.registration, 400),
    retailPrice: masterRetail,
    retailPriceText: formatRetailPrice(masterRetail),
    dealerRetailPrice: cashPriceNumber(vehicle?.retailPrice),
    monthlyPrice,
    dealerVatStatus,
    dealerVatLabel: formatDealerKitVatLabel(dealerVatStatus, vehicle?.sourceVatStatus),
    wixVatStatus,
    wixVatRaw,
    wixVatLabel: formatPublishedVatLabel(wixVatStatus, wixVatRaw),
    detailVatStatus,
    targetWixVatText,
    highRiskUnderstatedVat: isHighRiskUnderstatedVat(dealerVatStatus, wixVatStatus),
    financeBefore,
    financeAfter,
    reviewHold: getVfcPricingReviewHold(checked.registration),
    changedRecords: targets.length,
    checkedCollections: VAT_FINANCE_COLLECTIONS.length,
    fingerprint,
    canApply: targets.length > 0,
    warning: "Finance Vans only. Only VAT treatment and linked finance price display fields will change. Rent2Buy pricing, images, descriptions and unrelated vehicle information will not be altered.",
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
      targets,
      vehicle,
      masterRetail,
      monthlyPrice,
      dealerVatStatus,
      targetWixVatText,
      fingerprint,
    },
  };
}

async function patchItem(config, target, values, request = controlledWixRequest) {
  assertAllowedFields(values);
  const fieldModifications = Object.entries(values).map(([fieldPath, value]) => (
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

async function verifyCanonicalLiveVat(config, registration, targetWixVatText, masterRetail, monthlyPrice, query = queryControlledRegistrationItems) {
  const [masterRow, detailRow] = await Promise.all([
    readPublishedWixRow(config, "VANFINANCE-ALLVANS", registration, query),
    readPublishedWixRow(config, "VANFINANCEPAGES", registration, query),
  ]);
  if (!masterRow || !detailRow) {
    throw new VatUpdateError(502, "Live verification could not read both VANFINANCE-ALLVANS and VANFINANCEPAGES.");
  }
  const liveMasterVat = clean(masterRow.data?.vat, 100);
  const liveDetailPriceVat = clean(detailRow.data?.priceVat, 500);
  const expectedDetailPriceVat = `${formatRetailPrice(masterRetail)} ${targetWixVatText}`;
  const expectedSalePrice = `FROM £${monthlyPrice} P/M`;
  const expectedMthPrice = `£${monthlyPrice}`;

  if (liveMasterVat !== targetWixVatText
    || liveDetailPriceVat !== expectedDetailPriceVat
    || clean(masterRow.data?.salePrice, 200) !== expectedSalePrice
    || clean(detailRow.data?.mthPrice, 200) !== expectedMthPrice) {
    throw new VatUpdateError(502, "Live Wix verification did not confirm the corrected VAT and finance display across listing and detail records.");
  }

  return {
    masterVat: liveMasterVat,
    detailPriceVat: liveDetailPriceVat,
    salePrice: clean(masterRow.data?.salePrice, 200),
    mthPrice: clean(detailRow.data?.mthPrice, 200),
  };
}

const REGISTRATION_EXTRACT_PATTERN = /\b([A-Z]{2}[0-9]{2}\s?[A-Z]{3}|[A-Z][0-9]{1,3}\s?[A-Z]{3}|[A-Z]{3}\s?[0-9]{1,3}[A-Z]|[0-9]{1,4}\s?[A-Z]{1,3})\b/i;

function rowMatchesRegistration(title, targetReg) {
  if (normalizeRegistration(title) === targetReg) return true;
  const match = clean(title, 500).toUpperCase().match(REGISTRATION_EXTRACT_PATTERN);
  return Boolean(match && normalizeRegistration(match[1]) === targetReg);
}

export async function syncFinanceMirrorVat(registration, { vat, salePrice }, { getSupabase = getSupabaseServiceAdmin } = {}) {
  const reg = normalizeRegistration(registration);
  if (!reg || !vat) return { synced: false, updatedRows: 0 };
  const supabase = getSupabase();
  const { data: rows, error: readError } = await supabase
    .from("facebook_adverts")
    .select("id,title,is_active")
    .eq("is_active", true)
    .limit(1000);
  if (readError) throw new Error(readError.message || "Could not read facebook_adverts.");

  const matchingIds = (rows || [])
    .filter((row) => rowMatchesRegistration(row?.title, reg) && row?.id != null)
    .map((row) => row.id);
  if (!matchingIds.length) return { synced: true, updatedRows: 0 };

  const patch = { vat };
  if (salePrice) patch.salePrice = salePrice;

  const { error: updateError } = await supabase
    .from("facebook_adverts")
    .update(patch)
    .in("id", matchingIds);
  if (updateError) throw new Error(updateError.message || "Could not update facebook_adverts.");
  return { synced: true, updatedRows: matchingIds.length };
}

export async function applyVatPreview(input, preview, dependencies = {}) {
  const { config, targets, targetWixVatText, masterRetail, monthlyPrice } = preview._plan;
  const query = dependencies.query || queryControlledRegistrationItems;
  const write = dependencies.request || controlledWixRequest;
  const applied = [];

  try {
    for (const target of targets) {
      await verifyRowValues(config, input.registration, target, target.current, query);
      await patchItem(config, target, target.proposed, write);
      applied.push(target);
    }
    for (const target of targets) {
      await verifyRowValues(config, input.registration, target, target.proposed, query);
    }
    const verifiedLive = await verifyCanonicalLiveVat(
      config,
      input.registration,
      targetWixVatText,
      masterRetail,
      monthlyPrice,
      query,
    );

    let crmMirrorSynced = false;
    let crmMirrorError = "";
    try {
      const mirror = dependencies.syncMirror
        ? await dependencies.syncMirror(input.registration, { vat: verifiedLive.masterVat, salePrice: verifiedLive.salePrice })
        : await syncFinanceMirrorVat(input.registration, { vat: verifiedLive.masterVat, salePrice: verifiedLive.salePrice });
      crmMirrorSynced = Boolean(mirror?.synced);
    } catch (error) {
      crmMirrorError = clean(error?.message || error, 500);
    }

    return {
      verified: true,
      changedRecords: applied.length,
      collections: applied.map((item) => item.collectionId),
      verifiedLive,
      crmMirrorSynced,
      crmMirrorError: crmMirrorError || null,
    };
  } catch (error) {
    const rollback = [];
    for (const target of [...applied].reverse()) {
      try {
        await patchItem(config, target, target.current, write);
        await verifyRowValues(config, input.registration, target, target.current, query);
        rollback.push({ collectionId: target.collectionId, restored: true });
      } catch (rollbackError) {
        rollback.push({
          collectionId: target.collectionId,
          restored: false,
          message: clean(rollbackError?.message || rollbackError, 500),
        });
      }
    }
    throw new VatUpdateError(
      502,
      "VAT update could not be verified live on Wix. Previously changed records were rolled back where possible. The discrepancy remains open.",
      { cause: clean(error?.message, 1000), rollback },
    );
  }
}

function publicPreview(preview, environment = process.env) {
  const { _plan, ...publicData } = preview;
  return {
    ...publicData,
    writesEnabled: environment.DEALERKIT_VAT_UPDATE_DISABLED !== "true",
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
    if (!["preview", "apply"].includes(action)) {
      throw new VatUpdateError(400, "Unsupported VAT action.");
    }
    if (action === "apply" && process.env.DEALERKIT_VAT_UPDATE_DISABLED === "true") {
      throw new VatUpdateError(423, "Finance Vans VAT writes are temporarily disabled by configuration.");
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
    if (!preview.canApply) {
      return response.status(200).json({
        ok: true,
        verified: true,
        registration: input.registration,
        targetWixVatText: preview.targetWixVatText,
        changedRecords: 0,
        collections: [],
      });
    }

    traceId = createStockWatchTraceId();
    await writeStockWatchActionLog({
      traceId,
      pipeline: "finance",
      action: "vat_update",
      registration: input.registration,
      authority: "DealerKit to Van Finance Wix",
      status: "started",
      matchedRecords: preview.changedRecords,
      result: {
        fromVat: preview.wixVatRaw || preview.wixVatStatus,
        toVat: preview.targetWixVatText,
        dealerVatStatus: preview.dealerVatStatus,
        retailPrice: preview.retailPrice,
      },
    });

    const result = await applyVatPreview(input, preview);
    await writeStockWatchActionLog({
      traceId,
      pipeline: "finance",
      action: "vat_update",
      registration: input.registration,
      authority: "DealerKit to Van Finance Wix",
      status: "completed",
      startedAt,
      matchedRecords: preview.changedRecords,
      changedRecords: result.changedRecords,
      failureCount: 0,
      result: {
        targetWixVatText: preview.targetWixVatText,
        collections: result.collections,
        verified: result.verified,
        verifiedLive: result.verifiedLive,
        crmMirrorSynced: result.crmMirrorSynced,
      },
    });

    return response.status(200).json({
      ok: true,
      registration: input.registration,
      targetWixVatText: preview.targetWixVatText,
      dealerVatStatus: preview.dealerVatStatus,
      retailPrice: preview.retailPrice,
      monthlyPrice: preview.monthlyPrice,
      ...result,
    });
  } catch (error) {
    if (traceId && input) {
      await writeStockWatchActionLog({
        traceId,
        pipeline: "finance",
        action: "vat_update",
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
