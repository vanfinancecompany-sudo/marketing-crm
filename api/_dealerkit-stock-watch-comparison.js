import { fetchCmsItems } from "./dealerkit-image-readiness.js";
import { loadLiveWixListingPresence } from "./stock-watch-wix-listing-presence.js";
import { normalizeRegistration } from "./_vansco-cache-utils.js";
import { classifyPublishedFinanceVat, extractDetailCashPrice } from "../lib/dealerKitVatWatch.js";
import { cashPriceNumber } from "../lib/vfcFinancePriceMatrix.mjs";

export const STOCK_WATCH_PIPELINES = Object.freeze(["finance", "rent2buy", "cars"]);

const WIX_QUERY_URL = "https://www.wixapis.com/wix-data/v2/items/query";
const FINANCE_WIX_SITE_ID = "85f11c52-ee54-495d-aaec-a351831709b5";
const FINANCE_DETAIL_COLLECTION = "VANFINANCEPAGES";
const PAGE_SIZE = 100;
const MAX_ROWS = 2000;

function clean(value, limit = 500) {
  return String(value ?? "").trim().slice(0, limit);
}

export async function loadFinanceDetailPricing({
  environment = process.env,
  fetchImplementation = fetch,
} = {}) {
  const headers = {
    "Content-Type": "application/json",
    "wix-site-id": FINANCE_WIX_SITE_ID,
  };
  const apiKey = clean(environment.WIX_FINANCE_API_KEY || environment.WIX_API_KEY, 4000);
  if (apiKey) headers.Authorization = apiKey;

  const byRegistration = new Map();
  let scanned = 0;

  for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
    const response = await fetchImplementation(WIX_QUERY_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dataCollectionId: FINANCE_DETAIL_COLLECTION,
        query: { paging: { limit: PAGE_SIZE, offset } },
        consistentRead: true,
      }),
      cache: "no-store",
    });
    if (!response.ok) {
      const detail = clean(await response.text(), 500);
      throw new Error(`${FINANCE_DETAIL_COLLECTION} returned ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    const payload = await response.json();
    const page = Array.isArray(payload?.dataItems) ? payload.dataItems : [];
    scanned += page.length;
    for (const item of page) {
      const data = item?.data || {};
      const publishStatus = clean(data._publishStatus || item?._publishStatus, 40).toUpperCase();
      if (publishStatus && publishStatus !== "PUBLISHED") continue;
      const registration = normalizeRegistration(data.title || data.registration || data.reg || "");
      if (!registration) continue;
      const detailPriceVat = clean(data.priceVat, 300);
      byRegistration.set(registration, {
        detailWixItemId: clean(item?.id || item?._id || data._id, 200),
        detailPriceVat,
        detailRetailPrice: extractDetailCashPrice(detailPriceVat),
        detailVatStatus: classifyPublishedFinanceVat(detailPriceVat),
        detailMonthlyPrice: cashPriceNumber(data.mthPrice),
        detailMthPriceRaw: clean(data.mthPrice, 120),
        detailStatus: clean(data.status, 80),
      });
    }
    if (page.length < PAGE_SIZE) break;
  }

  return {
    complete: true,
    scanned,
    byRegistration,
  };
}

function attachFinanceDetailPricing(list = [], detailByRegistration) {
  if (!Array.isArray(list) || !(detailByRegistration instanceof Map) || detailByRegistration.size === 0) {
    return list;
  }
  return list.map((entry) => {
    const reg = normalizeRegistration(entry?.registration || entry?.cmsTitle || entry?.title || "");
    const detail = reg ? detailByRegistration.get(reg) : null;
    if (!detail) return entry;
    return { ...entry, ...detail };
  });
}

export async function loadStockWatchComparisonInputs(pipeline, {
  loadPresence = loadLiveWixListingPresence,
  loadCms = fetchCmsItems,
  loadFinanceDetail,
} = {}) {
  if (!STOCK_WATCH_PIPELINES.includes(pipeline)) throw new Error("Unknown Stock Watch pipeline.");
  const startedAt = Date.now();
  const timings = { wixListingPresenceMs: 0, wixCmsImageMs: 0, wixFinanceDetailMs: 0 };
  const timed = async (key, work) => {
    const began = Date.now();
    try { return await work(); }
    finally { timings[key] = Date.now() - began; }
  };
  const shouldLoadFinanceDetail = pipeline === "finance"
    && (typeof loadFinanceDetail === "function" || loadPresence === loadLiveWixListingPresence);
  const financeDetailLoader = typeof loadFinanceDetail === "function"
    ? loadFinanceDetail
    : loadFinanceDetailPricing;

  const [presenceResult, cmsResult, financeDetailResult] = await Promise.allSettled([
    timed("wixListingPresenceMs", () => loadPresence(pipeline)),
    timed("wixCmsImageMs", () => loadCms(pipeline)),
    shouldLoadFinanceDetail
      ? timed("wixFinanceDetailMs", () => financeDetailLoader())
      : Promise.resolve(null),
  ]);
  let presence = presenceResult.status === "fulfilled" && presenceResult.value?.complete === true
    ? presenceResult.value
    : {
      complete: false,
      registrations: [],
      vehicles: [],
      errors: presenceResult.status === "rejected"
        ? [{ error: String(presenceResult.reason?.message || presenceResult.reason || "Wix listing read failed.") }]
        : presenceResult.value?.errors || [{ error: "Wix listing read was incomplete." }],
    };

  let financeDetailError = "";
  if (shouldLoadFinanceDetail) {
    if (financeDetailResult.status === "fulfilled" && financeDetailResult.value?.byRegistration instanceof Map) {
      const byRegistration = financeDetailResult.value.byRegistration;
      presence = {
        ...presence,
        vehicles: attachFinanceDetailPricing(presence.vehicles, byRegistration),
        publishedListings: attachFinanceDetailPricing(presence.publishedListings, byRegistration),
      };
    } else if (financeDetailResult.status === "rejected") {
      financeDetailError = String(financeDetailResult.reason?.message || financeDetailResult.reason || "Wix detail page pricing read failed.");
    }
  }

  const cmsError = cmsResult.status === "rejected"
    ? String(cmsResult.reason?.message || cmsResult.reason || "Wix image read failed.")
    : "";
  return {
    pipeline,
    presence,
    cmsItems: cmsError ? [] : (cmsResult.value?.items || []).map((item) => ({
      registration: item.registration,
      imageCount: item.imageCount,
    })),
    cmsRefreshedAt: cmsError ? "" : cmsResult.value?.refreshedAt || "",
    cmsError,
    ...(shouldLoadFinanceDetail ? { financeDetailError } : {}),
    timing: { ...timings, totalMs: Date.now() - startedAt },
  };
}
