import { createHash } from "node:crypto";
import { retryTemporaryPublishOperation } from "../lib/dealerKitPublishRecovery.js";
import { fetchDealerKitStockDetail, fetchDealerKitStockSnapshot } from "./_dealerkit-stock-adapter.js";
import { approveDealerKitReviewIdentity, loadDealerKitReviewDecision } from "./_dealerkit-review-identity.js";
import { DEALERKIT_REVIEW_TABLE, rowToDealerKitReviewDecision } from "./_dealerkit-review-decisions.js";
import { getSupabaseServiceAdmin } from "./_vansco-cache-utils.js";
import { VAN_FINANCE_WIX_COLLECTIONS, normalizeFinanceRegistration } from "../lib/vanscoWixPrice.js";
import { DEALERKIT_MANUAL_MEDIA_TABLE, WIX_MEDIA_GET_FILE_URL, manualMediaRowToClient, manualMediaSiteConfiguration } from "../lib/dealerKitWixManualMedia.js";
import { buildDealerKitWixManualMediaReadiness } from "../lib/dealerKitWixManualMediaReadiness.js";
import { DEALERKIT_IMPORTED_MEDIA_TABLE, buildProductImageSets, importedMediaRowToClient } from "../lib/dealerKitWixVehicleMedia.js";
import { RENT2BUY_CATEGORY_COLLECTIONS } from "../lib/dealerKitRent2BuyPlan.js";
import { VAN_FINANCE_RENT2BUY_WIX_SITE_ID } from "../lib/dealerKitRent2BuyWixPlan.js";
import { buildControlledPublishConfirmation, buildControlledVehiclePublishPlan } from "../lib/dealerKitControlledPublishPlan.js";
import { registrationTitleVariants } from "../lib/wixRegistrationVariants.js";

const clean = (value, limit = 10000) => String(value ?? "").trim().slice(0, limit);

export class ControlledPublishError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function controlledWixConfiguration(environment = process.env) {
  const apiKey = clean(environment.WIX_API_KEY, 4000);
  const siteId = clean(environment.WIX_SITE_ID, 500);
  if (!apiKey || !siteId) throw new ControlledPublishError(500, "Controlled Wix publishing is not configured.");
  return { apiKey, siteId, apiBaseUrl: clean(environment.WIX_API_BASE_URL, 1000) || "https://www.wixapis.com" };
}

function firstConfiguredKey(environment, names = []) {
  for (const name of names) {
    const value = clean(environment?.[name], 4000);
    if (value) return { apiKey: value, apiKeySource: name };
  }
  return null;
}

export function controlledRent2BuyWixConfigurations(environment = process.env, primaryConfiguration = null) {
  const primary = primaryConfiguration || controlledWixConfiguration(environment);
  const apiBaseUrl = clean(environment.WIX_API_BASE_URL, 1000) || primary.apiBaseUrl || "https://www.wixapis.com";
  const financeKey = firstConfiguredKey(environment, ["WIX_API_KEY", "WIX_FINANCE_API_KEY", "WIX_RENT2BUY_API_KEY"])
    || (primary.siteId === VAN_FINANCE_RENT2BUY_WIX_SITE_ID ? { apiKey: primary.apiKey, apiKeySource: "WIX_API_KEY" } : null);
  if (!financeKey?.apiKey) throw new ControlledPublishError(500, "Van Finance Wix publishing credentials are not configured.");

  // Rent2BuyVans.co.uk reads these collections from the Van Finance Wix site.
  // The standalone Wix site's old CMS is no longer a write target.
  return [
    { ...financeKey, apiBaseUrl, siteId: VAN_FINANCE_RENT2BUY_WIX_SITE_ID, siteLabel: "VAN FINANCE Wix · Rent2Buy shared CMS", siteRole: "authoritative" },
  ];
}

export function controlledWixCreateId(siteId, collectionId, registration) {
  const plate = normalizeFinanceRegistration(registration);
  if (!siteId || !collectionId || !plate) throw new ControlledPublishError(409, "Wix create identity is incomplete.");
  const hash = createHash("sha256").update(JSON.stringify(["dealerkit", siteId, collectionId, plate])).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), "8" + hash.slice(13, 16), "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}

export const WIX_CMS_ITEM_LIMIT_MESSAGE = "Wix CMS item limit reached. Vehicle not published. Free up CMS capacity before retrying.";

export function isWixCmsItemLimit(payload = {}) {
  const applicationError = payload.details?.applicationError || {};
  const details = [payload.code, applicationError.code, payload.message, applicationError.description,
    ...(payload.details?.validationError?.fieldViolations || []).map(field => field.description)]
    .filter(Boolean).join(" ").replaceAll("_", " ");
  return /(?:item(?: count| storage)?|data storage) (?:limit|quota) (?:has been )?(?:reached|exceeded)|(?:limit|quota) (?:of|for) (?:the )?(?:maximum number of )?(?:data |collection )?items|maximum number of (?:data |collection )?items|(?:reached|exceeded) (?:the )?(?:cms |data )?(?:item(?: count)? (?:limit|quota)|(?:limit|quota) of [\d,]+ items)|(?:item count|data item) (?:limit|quota)\b/i.test(details);
}

export async function controlledWixRequest(configuration, path, options = {}) {
  const method = options.method || "POST";
  const readOnly = method === "GET" || (method === "POST" && path === "/wix-data/v2/items/query");
  const run = () => sendControlledWixRequest(configuration, path, options);
  return readOnly ? retryTemporaryPublishOperation(run) : run();
}

// Draft-aware Wix PATCH protection: CARFINANCE/CARPAGES and the van collections
// may return WDE0197 if an existing draft item is patched without this option.
// Add it before the first write (including rollback), not by replaying a failed write.
// Respect an explicitly provided includeDraftItems value.
const WIX_ITEM_PATCH_PATH = new RegExp("^/wix-data/v2/items/[^/?]+$");

export function draftAwareControlledWixBody(path, method, body) {
  if (method !== "PATCH" || !WIX_ITEM_PATCH_PATH.test(path) ||
      !body?.dataCollectionId || !body?.patch?.dataItemId ||
      body?.publishPluginOptions?.includeDraftItems !== undefined) {
    return body;
  }
  return { ...body, publishPluginOptions: { ...(body.publishPluginOptions || {}), includeDraftItems: true } };
}

async function sendControlledWixRequest(configuration, path, { method = "POST", body, request = fetch } = {}) {
  const safeBody = draftAwareControlledWixBody(path, method, body);
  let result;
  try {
    result = await request(`${configuration.apiBaseUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: configuration.apiKey,
        "wix-site-id": configuration.siteId,
        ...(safeBody ? { "Content-Type": "application/json" } : {}),
      },
      ...(safeBody ? { body: JSON.stringify(safeBody) } : {}),
    });
  } catch {
    throw new ControlledPublishError(502, "Wix could not be reached.");
  }
  const payload = await result.json().catch(() => ({}));
  if (!result.ok) {
    if (/^\/wix-data\/v2\/items(?:\/|$)/.test(path) && ["POST", "PATCH", "PUT"].includes(method) && isWixCmsItemLimit(payload)) {
      throw new ControlledPublishError(409, WIX_CMS_ITEM_LIMIT_MESSAGE, { code: "wix_cms_item_limit", wixStatus: result.status });
    }
    const message = clean(payload?.message || payload?.details?.applicationError?.description || payload?.details?.validationError?.fieldViolations?.[0]?.description, 1000);
    const retryAfter = result.headers?.get?.("retry-after");
    const retryAfterMs = retryAfter && (Number.isFinite(Number(retryAfter))
      ? Number(retryAfter) * 1000 : Math.max(0, new Date(retryAfter).getTime() - Date.now()));
    throw new ControlledPublishError(result.status === 401 || result.status === 403 ? 502 : result.status, message || `Wix returned status ${result.status}.`, {
      wixStatus: result.status, wixSiteId: configuration.siteId,
      retryAfterMs: retryAfterMs || 0,
    });
  }
  return payload;
}

async function loadDecision(supabase, registration) {
  return loadDealerKitReviewDecision(supabase, registration, {
    label: "DealerKit review", fetchSnapshot: fetchDealerKitStockSnapshot, normalize: normalizeFinanceRegistration,
  });
}

export function approveVanReviewIdentity(registration, product, approval) {
  return approveDealerKitReviewIdentity(getSupabaseServiceAdmin(), normalizeFinanceRegistration(registration || ""), product, approval, {
    label: "DealerKit review", fetchSnapshot: fetchDealerKitStockSnapshot, normalize: normalizeFinanceRegistration,
  });
}

export async function assertDealerKitRegistrationUnambiguous(registration, { fetchSnapshot = fetchDealerKitStockSnapshot } = {}) {
  const snapshot = await fetchSnapshot({ allowPartial: true });
  const stockIds = new Set((snapshot.vehicles || [])
    .filter((vehicle) => normalizeFinanceRegistration(vehicle?.registration || "") === registration)
    .map((vehicle) => clean(vehicle?.supplierStockId, 300))
    .filter(Boolean));
  if (stockIds.size > 1) {
    throw new ControlledPublishError(409, "More than one DealerKit vehicle uses this registration. Resolve the duplicate before reconciling this advert.", {
      registration,
      supplierStockIds: Array.from(stockIds).sort(),
    });
  }
}

// Listing and detail rows use the same canonical identity, including legacy spaced titles.
export async function queryControlledRegistrationItems(configuration, collectionId, registration, { request = controlledWixRequest, includeDraftItems = true } = {}) {
  const matched = new Map();
  const missingIdentity = [];
  const limit = 100;
  for (const candidate of registrationTitleVariants(registration)) {
    let offset = 0;
    while (true) {
      const payload = await request(configuration, "/wix-data/v2/items/query", {
        method: "POST",
        body: { dataCollectionId: collectionId, query: { filter: { title: { $eq: candidate } }, paging: { limit, offset } }, consistentRead: true, publishPluginOptions: { includeDraftItems } },
      });
      if (!Array.isArray(payload.dataItems) && payload.pagingMetadata?.count !== 0) {
        throw new ControlledPublishError(502, "Wix returned an incomplete registration lookup for " + collectionId + ".");
      }
      const items = Array.isArray(payload.dataItems) ? payload.dataItems : [];
      for (const item of items) {
        if (normalizeFinanceRegistration(item?.data?.title || "") !== registration) continue;
        const id = clean(item?.id, 300);
        if (id) matched.set(id, item);
        else missingIdentity.push(item);
      }
      offset += items.length;
      if (items.length < limit) break;
    }
  }
  // Keep ID-less matches so the existing plan blockers cannot mistake them for absence.
  return [...matched.values(), ...missingIdentity];
}

async function queryRegistration(configuration, collectionId, registration, collection = null) {
  return {
    siteId: configuration.siteId,
    siteLabel: configuration.siteLabel || null,
    siteRole: configuration.siteRole || null,
    collectionId,
    collection: collection || { id: collectionId },
    items: await queryControlledRegistrationItems(configuration, collectionId, registration),
  };
}

async function verifyManualRow(row) {
  const stored = manualMediaRowToClient(row);
  const configuration = manualMediaSiteConfiguration(stored.purpose);
  const liveVerifiedAt = new Date().toISOString();
  if (!configuration?.configured || stored.wixSiteId !== configuration.siteId || !stored.wixFileId) return { ...stored, liveVerified: false, liveVerifiedAt, liveVerificationError: "Manual media identity does not match the authoritative Wix site." };
  try {
    const payload = await controlledWixRequest(configuration, `${WIX_MEDIA_GET_FILE_URL}?fileId=${encodeURIComponent(stored.wixFileId)}`, { method: "GET" });
    const file = payload?.file;
    if (!file?.id || clean(file.id, 500) !== stored.wixFileId || clean(file.mediaType, 80).toUpperCase() !== "IMAGE") throw new Error("Wix returned a different or non-image media item.");
    return { ...stored, url: clean(file.url, 3000) || stored.url, thumbnailUrl: clean(file.thumbnailUrl, 3000) || stored.thumbnailUrl, liveOperationStatus: clean(file.operationStatus, 80).toUpperCase() || "UNKNOWN", liveVerified: true, liveVerifiedAt, liveVerificationError: null };
  } catch (error) {
    return { ...stored, liveVerified: false, liveVerifiedAt, liveVerificationError: clean(error?.message, 1000) || "Manual media verification failed." };
  }
}

async function loadManualReadiness(supabase, registration) {
  const { data, error } = await supabase.from(DEALERKIT_MANUAL_MEDIA_TABLE).select("*").eq("registration", registration).in("purpose", ["van_finance_replacement", "rent2buy_template"]).order("created_at", { ascending: false }).limit(30);
  if (error) throw new ControlledPublishError(502, `Manual media read failed: ${error.message || error}`);
  return buildDealerKitWixManualMediaReadiness(await Promise.all((data || []).map(verifyManualRow)));
}

async function loadImportedReadiness(supabase, configuration, vehicle) {
  const { data, error } = await supabase.from(DEALERKIT_IMPORTED_MEDIA_TABLE).select("*").eq("supplier_stock_id", vehicle.supplierStockId).eq("wix_site_id", configuration.siteId);
  if (error) throw new ControlledPublishError(502, `DealerKit Wix media map read failed: ${error.message || error}`);
  const items = [];
  for (const row of data || []) {
    const stored = importedMediaRowToClient(row);
    try {
      const payload = await controlledWixRequest(configuration, `${WIX_MEDIA_GET_FILE_URL}?fileId=${encodeURIComponent(stored.wixFileId)}`, { method: "GET" });
      const file = payload?.file;
      const status = clean(file?.operationStatus, 80).toUpperCase() || "UNKNOWN";
      const validIdentity = Boolean(file?.id === stored.wixFileId && clean(file?.mediaType, 80).toUpperCase() === "IMAGE");
      items.push({ ...stored, wixUrl: clean(file?.url, 3000) || stored.wixUrl, operationStatus: status, ready: validIdentity && status === "READY", liveVerified: validIdentity });
    } catch {
      items.push({ ...stored, ready: false, liveVerified: false, operationStatus: "UNVERIFIED" });
    }
  }
  return items;
}

function allRent2BuyCollectionIds() {
  return Array.from(new Set([...Object.values(RENT2BUY_CATEGORY_COLLECTIONS), "VANPAGES"]));
}

function exactPublishedCollectionImage(results = [], collectionId, fields = []) {
  const matches = (Array.isArray(results) ? results : [])
    .filter((entry) => (entry?.collectionId || entry?.collection?.id) === collectionId)
    .flatMap((entry) => Array.isArray(entry?.items) ? entry.items : [])
    .filter((item) => clean(item?.data?._publishStatus, 80).toUpperCase() !== "DRAFT");
  if (matches.length !== 1) return "";
  const data = matches[0]?.data || {};
  for (const field of fields) {
    const value = clean(data?.[field], 3000);
    if (value) return value;
  }
  return "";
}

export function applyExistingRent2BuyMainImageFallback(imageSets = {}, rent2buyWixResults = [], vfcWixResults = []) {
  const current = imageSets?.rent2buy || {};
  if (clean(current.mainUrl, 3000)) return imageSets;

  const rent2buyMain = exactPublishedCollectionImage(
    rent2buyWixResults,
    "ALLRENT2BUYVANS",
    ["picture", "image", "addPicture", "additonalPicture"],
  );
  const financeMain = exactPublishedCollectionImage(vfcWixResults, "VANFINANCE-ALLVANS", ["picture"]);

  // Existing Rent2Buy adverts are allowed to reuse their own published card
  // image as the branded gallery lead. Never adopt the exact Van Finance
  // card image as a Rent2Buy fallback.
  if (!rent2buyMain || (financeMain && rent2buyMain === financeMain)) return imageSets;

  const galleryUrls = [
    rent2buyMain,
    ...(Array.isArray(current.galleryUrls) ? current.galleryUrls : [])
      .filter((url) => clean(url, 3000) && clean(url, 3000) !== rent2buyMain && (!financeMain || clean(url, 3000) !== financeMain)),
  ];

  return {
    ...imageSets,
    rent2buy: {
      ...current,
      mainUrl: rent2buyMain,
      listingImageUrl: rent2buyMain,
      mainSource: "existing_rent2buy_listing",
      galleryUrls,
      ready: Boolean(galleryUrls.length > 0 && !(current.unpreparedDealerKitImageIds || []).length),
    },
  };
}

export async function buildFreshControlledPublishState(registrationInput, environment = process.env, { productMode } = {}) {
  const registration = normalizeFinanceRegistration(registrationInput || "");
  if (!registration) throw new ControlledPublishError(400, "A valid registration is required.");
  const supabase = getSupabaseServiceAdmin();
  const decision = await loadDecision(supabase, registration);
  const vehicle = await fetchDealerKitStockDetail(decision.supplierStockId, { specifications: true });
  if (normalizeFinanceRegistration(vehicle?.registration || "") !== registration) throw new ControlledPublishError(409, "DealerKit registration changed. Re-open and save the review again.");
  await assertDealerKitRegistrationUnambiguous(registration);
  const configuration = controlledWixConfiguration(environment);
  const rent2buyConfigurations = controlledRent2BuyWixConfigurations(environment, configuration);

  const [manualMediaReadiness, importedDealerKitMedia, vfcWixResults, rent2buyNestedResults] = await Promise.all([
    loadManualReadiness(supabase, registration),
    loadImportedReadiness(supabase, configuration, vehicle),
    Promise.all(VAN_FINANCE_WIX_COLLECTIONS.map((collection) => queryRegistration(configuration, collection.id, registration, collection))),
    Promise.all(rent2buyConfigurations.map((siteConfiguration) => Promise.all(allRent2BuyCollectionIds().map((collectionId) => queryRegistration(siteConfiguration, collectionId, registration))))),
  ]);
  const rent2buyWixResults = rent2buyNestedResults.flat();
  const effectiveDecision = {
    ...decision,
    ...(productMode === "finance" ? { financeEnabled: true, rent2buyEnabled: false } : {}),
    ...(productMode === "rent2buy" ? { financeEnabled: false, rent2buyEnabled: true } : {}),
    ...(productMode === "both" ? { financeEnabled: true, rent2buyEnabled: true } : {}),
  };
  let imageSets = buildProductImageSets({ vehicle, decision: effectiveDecision, importedDealerKitMedia, manualMediaReadiness });
  if (typeof applyExistingRent2BuyMainImageFallback === "function") {
    imageSets = applyExistingRent2BuyMainImageFallback(imageSets, rent2buyWixResults, vfcWixResults);
  }
  const rent2buySites = rent2buyConfigurations.map(({ siteId, siteLabel, siteRole }) => ({ siteId, siteLabel, siteRole }));
  const plan = buildControlledVehiclePublishPlan({ vehicle, decision: effectiveDecision, imageSets, vfcWixResults, rent2buyWixResults, rent2buySites, productMode });
  plan.confirmation = buildControlledPublishConfirmation(plan);
  const configurationsBySiteId = Object.fromEntries([configuration, ...rent2buyConfigurations].map((item) => [item.siteId, item]));

  return { registration, supabase, configuration, rent2buyConfigurations, configurationsBySiteId, decision: effectiveDecision, vehicle, manualMediaReadiness, importedDealerKitMedia, imageSets, vfcWixResults, rent2buyWixResults, plan };
}
