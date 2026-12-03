import { acquireDealerKitPublishLease, blockDealerKitPreviewWrite } from "./_dealerkit-publish-safety.js";
import { controlledWixRequest } from "./_dealerkit-controlled-publish-state.js";
import { retryTemporaryPublishOperation } from "../lib/dealerKitPublishRecovery.js";
import { controlledCarWixConfiguration } from "./_dealerkit-car-controlled-publish-state.js";
import { fetchDealerKitStockDetail, fetchDealerKitStockSnapshot } from "./_dealerkit-stock-adapter.js";
import { loadDealerKitReviewDecision as loadReviewByRegistration } from "./_dealerkit-review-identity.js";
import { DEALERKIT_REVIEW_TABLE, rowToDealerKitReviewDecision } from "./_dealerkit-review-decisions.js";
import { getSupabaseServiceAdmin } from "./_vansco-cache-utils.js";
import { buildDealerKitWixMediaPlan } from "../lib/dealerKitWixMediaPlan.js";
import { normalizeFinanceRegistration } from "../lib/vanscoWixPrice.js";
import {
  DEALERKIT_IMPORTED_MEDIA_TABLE,
  WIX_MEDIA_GET_FILE_URL,
  WIX_MEDIA_IMPORT_URL,
  buildImportedMediaRow,
  importedMediaRowToClient,
} from "../lib/dealerKitWixVehicleMedia.js";

const API_KEY_HEADER = "x-marketing-customer-database-key";
const clean = (value, limit = 10000) => String(value ?? "").trim().slice(0, limit);

class ApiError extends Error {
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

function wixConfiguration(environment = process.env) {
  const apiKey = clean(environment.WIX_API_KEY, 4000);
  const siteId = clean(environment.WIX_SITE_ID, 500);
  if (!apiKey || !siteId) throw new ApiError(500, "Wix Media preparation is not configured.");
  return { apiKey, siteId, apiBaseUrl: clean(environment.WIX_API_BASE_URL, 1000) || "https://www.wixapis.com" };
}

// Same approval-gated review identity as the controlled publish flow: a re-listed vehicle's
// historical reviews are kept, and the current review is used once staff have approved it.
async function loadDecision(supabase, registration) {
  const rows = await supabase.from(DEALERKIT_REVIEW_TABLE).select("id").eq("registration", registration).limit(1);
  if (rows.error) throw new ApiError(502, `DealerKit review state read failed: ${rows.error.message || rows.error}`);
  if (!rows.data?.length) throw new ApiError(409, `Save the DealerKit review for ${registration} first.`);
  try {
    return await loadReviewByRegistration(supabase, registration, { fetchSnapshot: fetchDealerKitStockSnapshot, normalize: normalizeFinanceRegistration });
  } catch (error) {
    throw new ApiError(error?.status || 502, error?.message || "DealerKit review state read failed.", error?.details || {});
  }
}

async function loadMappings(supabase, supplierStockId, wixSiteId) {
  const { data, error } = await supabase.from(DEALERKIT_IMPORTED_MEDIA_TABLE).select("*").eq("supplier_stock_id", supplierStockId).eq("wix_site_id", wixSiteId);
  if (error) throw new ApiError(502, `Imported media map read failed: ${error.message || error}`);
  return data || [];
}

async function verifyExisting(configuration, row) {
  try {
    const payload = await controlledWixRequest(configuration, `${WIX_MEDIA_GET_FILE_URL}?fileId=${encodeURIComponent(row.wix_file_id)}`, { method: "GET" });
    const file = payload?.file;
    if (!file?.id || clean(file.id, 500) !== clean(row.wix_file_id, 500) || clean(file.mediaType, 80).toUpperCase() !== "IMAGE") {
      throw new ApiError(409, "The existing Wix Media file identity could not be verified.");
    }
    return ["FAILED", "ERROR"].includes(clean(file.operationStatus, 80).toUpperCase()) ? null : file;
  } catch (error) {
    if (error?.details?.wixStatus === 404) return null;
    throw error;
  }
}

async function persistMapping(supabase, row) {
  const { data, error } = await supabase.from(DEALERKIT_IMPORTED_MEDIA_TABLE).upsert(row, { onConflict: "supplier_stock_id,dealerkit_image_id,wix_site_id" }).select("*").single();
  if (error) throw new ApiError(502, `Imported media map save failed: ${error.message || error}`);
  return importedMediaRowToClient(data);
}

async function prepareImages(supabase, configuration, vehicle, decision) {
  const mediaPlan = buildDealerKitWixMediaPlan({ vehicle, decision });
  const identityBlockers = (mediaPlan.blockers || []).filter((item) => [
    "missing_registration", "missing_source_id", "missing_image_id", "duplicate_image_id", "unstable_image_identity",
    "invalid_image_url", "no_images", "missing_primary", "primary_not_included",
  ].includes(item.code));
  if (identityBlockers.length) throw new ApiError(409, "DealerKit image review is not safe to import yet.", { blockers: identityBlockers });

  const existingRows = await loadMappings(supabase, vehicle.supplierStockId, configuration.siteId);
  const byImageId = new Map(existingRows.map((row) => [clean(row.dealerkit_image_id, 300), row]));
  const results = [];

  for (const sourceImage of mediaPlan.items) {
    let wixFile = null;
    const existing = byImageId.get(sourceImage.id);
    if (existing) wixFile = await verifyExisting(configuration, existing);

    if (!wixFile) {
      const requestBody = { url: sourceImage.sourceUrl, displayName: sourceImage.proposedBaseName || `${vehicle.registration}-${sourceImage.position}` };
      if (sourceImage.sourceMimeType) requestBody.mimeType = sourceImage.sourceMimeType;
      // An explicit Wix rate-limit response means the import was rejected.
      // With transport failures Wix may already have accepted the import.
      const imported = await retryTemporaryPublishOperation(
        () => controlledWixRequest(configuration, WIX_MEDIA_IMPORT_URL, { method: "POST", body: requestBody }),
        { retry: error => error?.details?.wixStatus === 429 },
      );
      wixFile = imported?.file;
      if (!wixFile?.id || !wixFile?.url) throw new ApiError(502, `Wix did not return a usable media identity for DealerKit image ${sourceImage.id}.`);
    }

    const mapped = await persistMapping(supabase, buildImportedMediaRow({ vehicle, sourceImage, wixFile, wixSiteId: configuration.siteId }));
    results.push(mapped);
  }

  return {
    mediaPlan,
    images: results,
    ready: results.length > 0 && results.every((item) => item.ready),
    pending: results.filter((item) => !item.ready).map((item) => ({ dealerKitImageId: item.dealerKitImageId, status: item.operationStatus })),
  };
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (!authorised(request)) return response.status(401).json({ ok: false, message: "Marketing CRM access is required." });
  if (request.method !== "POST") return response.status(405).json({ ok: false, message: "Method not allowed." });

  if (blockDealerKitPreviewWrite(request, response)) return;
  let releaseLease;
  try {
    const registration = normalizeFinanceRegistration(request.body?.registration || "");
    const confirmRegistration = normalizeFinanceRegistration(request.body?.confirmRegistration || "");
    if (!registration || registration !== confirmRegistration) throw new ApiError(400, "Type the vehicle registration exactly to prepare its Wix images.");

    const supabase = getSupabaseServiceAdmin();
    releaseLease = await acquireDealerKitPublishLease(registration, supabase);
    const decision = await loadDecision(supabase, registration);
    const productMode = clean(request.body?.productMode, 30);
    const effectiveDecision = {
      ...decision,
      ...(productMode === "finance" ? { financeEnabled: true, rent2buyEnabled: false } : {}),
      ...(productMode === "rent2buy" ? { financeEnabled: false, rent2buyEnabled: true } : {}),
      ...(productMode === "both" ? { financeEnabled: true, rent2buyEnabled: true } : {}),
      // Cars keeps its own CMS lane but reuses the legacy reviewed image ordering/primary slot for media preparation only.
      ...(productMode === "cars" ? { financeEnabled: true, rent2buyEnabled: false } : {}),
    };
    const vehicle = await fetchDealerKitStockDetail(decision.supplierStockId, { specifications: false });
    if (normalizeFinanceRegistration(vehicle?.registration || "") !== registration) throw new ApiError(409, "DealerKit registration changed. Re-open and review the vehicle before preparing media.");
    const configuration = productMode === "cars" ? controlledCarWixConfiguration() : wixConfiguration();
    const prepared = await prepareImages(supabase, configuration, vehicle, effectiveDecision);

    await releaseLease();
    response.status(200).json({
      ok: true,
      registration,
      mediaOnly: true,
      cmsWritesAttempted: false,
      categoryWritesAttempted: false,
      ready: prepared.ready,
      images: prepared.images,
      pending: prepared.pending,
      message: prepared.ready
        ? `All ${prepared.images.length} reviewed DealerKit images are READY in Wix Media. No vehicle CMS rows were changed.`
        : `Prepared ${prepared.images.length} DealerKit image(s) in Wix Media. Some secondary photos are still processing; once the chosen primary is READY, the advert can publish with the READY photos.`,
    });
  } catch (error) {
    await releaseLease?.();
    response.status(error?.status || 502).json({ ok: false, cmsWritesAttempted: false, message: error?.message || "Could not prepare DealerKit images.", details: error?.details || null });
  } finally {
    await releaseLease?.();
  }
}
