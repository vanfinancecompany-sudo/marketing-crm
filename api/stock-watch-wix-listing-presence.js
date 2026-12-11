import { normalizeRegistration } from "./_vansco-cache-utils.js";
import { parseRent2BuyMonthlyPrice } from "../lib/rent2buyMonthlyPriceSync.js";
import { listingMileage } from "../lib/dealerKitMileageWatch.js";

const WIX_QUERY_URL = "https://www.wixapis.com/wix-data/v2/items/query";
const PAGE_SIZE = 100;
const MAX_ROWS_PER_COLLECTION = 2000;

const FINANCE_WIX_SITE_ID = "85f11c52-ee54-495d-aaec-a351831709b5";

const FINANCE_SOURCES = Object.freeze([
  {
    siteId: FINANCE_WIX_SITE_ID,
    siteLabel: "VAN FINANCE Wix · Finance CMS",
    collectionId: "VANFINANCE-ALLVANS",
    collectionLabel: "VAN FINANCE - ALL VANS",
  },
]);

const CAR_SOURCES = Object.freeze([
  { siteId: FINANCE_WIX_SITE_ID, siteLabel: "VAN FINANCE Wix", collectionId: "CARFINANCE", collectionLabel: "CAR FINANCE" },
]);

// ALLRENT2BUYVANS is the canonical live-card source for both current Rent2Buy
// frontends. Category collections are membership/detail helpers only and must not
// resurrect a vehicle that is already Draft in ALLRENT2BUYVANS.
const RENT2BUY_SOURCES = Object.freeze([
  {
    siteId: FINANCE_WIX_SITE_ID,
    siteLabel: "VAN FINANCE Wix · Rent2Buy CMS",
    collectionId: "ALLRENT2BUYVANS",
    collectionLabel: "ALL VANS",
  },
]);

function clean(value) {
  return String(value ?? "").trim();
}

function parsePrice(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(String(value).replace(/[^0-9.]/g, ""));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function wixHeaders(siteId) {
  const headers = {
    "Content-Type": "application/json",
    "wix-site-id": siteId,
  };
  const apiKey = clean(process.env.WIX_FINANCE_API_KEY || process.env.WIX_API_KEY);
  if (apiKey) headers.Authorization = apiKey;
  return headers;
}

function itemRegistration(item) {
  const data = item?.data || {};
  return normalizeRegistration(data.title || data.registration || data.reg || data.vehicleRegistration || "");
}

function itemPublishStatus(item) {
  return clean(item?.data?._publishStatus || item?._publishStatus || "").toUpperCase();
}

function itemRetailPrice(item) {
  const data = item?.data || {};
  // Listing price is the cash-price authority. salePrice is intentionally not a
  // fallback because on Finance it is the monthly-payment display field.
  return parsePrice(data.price ?? data.priceVat ?? null);
}

function itemRent2BuyMonthly(item) {
  const data = item?.data || {};
  // The visible mth field is updated by the controlled Rent2Buy Wix price write,
  // so it is the immediate published authority. monthlyPriceNumeric can lag until
  // the numeric sync runs and is therefore fallback-only here.
  const visible = parseRent2BuyMonthlyPrice(data.mth)
    ?? parseRent2BuyMonthlyPrice(data.monthlyPayments)
    ?? parseRent2BuyMonthlyPrice(data.weeklyPrice);
  if (visible !== null) return visible;

  const numeric = Number(data.monthlyPriceNumeric);
  return Number.isFinite(numeric) && numeric > 0 && numeric <= 10000 ? numeric : null;
}

function itemRent2BuyInitialRental(item) {
  const data = item?.data || {};
  const raw = data.initialRental2250Vat
    ?? data.initialRental2385Vat
    ?? data.initialRental2085Vat
    ?? data.intialRentalCharge
    ?? data.initialRental
    ?? null;
  if (raw === null || raw === undefined || raw === "") return null;
  const text = clean(raw);
  const match = text.match(/£\s*([0-9][0-9,]*(?:\.\d{1,2})?)/);
  const parsed = match ? Number(match[1].replace(/,/g, "")) : parsePrice(text);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 50000 ? parsed : null;
}

function itemRent2BuyTermMonths(item) {
  const data = item?.data || {};
  const raw = clean(data.weekly ?? data.numberOfMonths ?? data.week ?? "");
  if (!raw) return null;
  const match = raw.match(/(?:x\s*(\d{2})|(\d{2})\s*(?:x|m|mth|month))/i) || raw.match(/^(\d{2})$/);
  const months = match ? Number(match[1] || match[2]) : null;
  return Number.isFinite(months) && [12, 18, 24, 30, 36, 42, 48].includes(months) ? months : null;
}

function itemUpdatedAt(item) {
  const value = item?.data?._updatedDate?.$date || item?.data?._updatedDate || item?._updatedDate?.$date || item?._updatedDate || null;
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

export function publishedListingVehicle(item, pipelineValue, source = {}) {
  const data = item?.data || {};
  const pipeline = clean(pipelineValue).toLowerCase();
  const registration = itemRegistration(item);
  if (!registration) return null;

  return {
    registration,
    title: clean(data.vanDescription || data.title || registration),
    price: pipeline === "rent2buy" ? null : itemRetailPrice(item),
    monthly: pipeline === "rent2buy" ? itemRent2BuyMonthly(item) : null,
    initialRental: pipeline === "rent2buy" ? itemRent2BuyInitialRental(item) : null,
    termMonths: pipeline === "rent2buy" ? itemRent2BuyTermMonths(item) : null,
    vat: clean(data.vat ?? data.vatText ?? data.vat_text ?? ""),
    mileage: listingMileage(data, pipeline),
    updated_at: itemUpdatedAt(item),
    collection_id: source.collectionId || "",
  };
}

export function publishedListingRecord(item, pipeline, source = {}) {
  const vehicle = publishedListingVehicle(item, pipeline, source);
  if (!vehicle || itemPublishStatus(item) !== "PUBLISHED") return null;
  const data = item?.data || {};
  return {
    ...vehicle,
    wixItemId: clean(item?.id || item?._id || data._id),
    cmsTitle: clean(data.title),
    vehicleDescription: clean(data.vanDescription || data.vehicleDescription || data.description || data.title),
    picture: data.picture ?? "",
    advertUrl: clean(data.webLink || data.weblink || data.link || data.url
      || Object.entries(data).find(([key, value]) => key.startsWith("link-") && typeof value === "string")?.[1]),
    priceText: clean(data.price ?? data.priceVat),
    salePrice: clean(data.salePrice),
    status: clean(data.status),
    publishStatus: itemPublishStatus(item),
    site_id: source.siteId || "",
  };
}

async function loadSource(source, pipeline, fetchImplementation = fetch) {
  const vehiclesByRegistration = new Map();
  const publishedListingsById = new Map();
  let publishedListingsComplete = true;
  let exhausted = false;
  let scanned = 0;

  for (let offset = 0; offset < MAX_ROWS_PER_COLLECTION; offset += PAGE_SIZE) {
    const response = await fetchImplementation(WIX_QUERY_URL, {
      method: "POST",
      headers: wixHeaders(source.siteId),
      body: JSON.stringify({
        dataCollectionId: source.collectionId,
        query: { paging: { limit: PAGE_SIZE, offset } },
        consistentRead: true,
      }),
      cache: "no-store",
    });

    if (!response.ok) {
      const detail = clean(await response.text()).slice(0, 500);
      throw new Error(`${source.siteLabel} / ${source.collectionLabel} returned ${response.status}${detail ? `: ${detail}` : ""}`);
    }

    const payload = await response.json();
    if (!Array.isArray(payload?.dataItems)) publishedListingsComplete = false;
    const page = Array.isArray(payload?.dataItems) ? payload.dataItems : [];
    scanned += page.length;

    for (const item of page) {
      const status = itemPublishStatus(item);
      if (status && status !== "PUBLISHED") continue;
      const vehicle = publishedListingVehicle(item, pipeline, source);
      if (!vehicle) { publishedListingsComplete = false; continue; }
      vehiclesByRegistration.set(vehicle.registration, vehicle);
      const listing = publishedListingRecord(item, pipeline, source);
      if (!listing?.wixItemId) publishedListingsComplete = false;
      else {
        if (publishedListingsById.has(listing.wixItemId)) publishedListingsComplete = false;
        publishedListingsById.set(listing.wixItemId, listing);
      }
    }

    if (page.length < PAGE_SIZE) { exhausted = true; break; }
    const total = Number(payload?.pagingMetadata?.total);
    if (offset + page.length === MAX_ROWS_PER_COLLECTION && Number.isFinite(total) && total === scanned) exhausted = true;
  }

  const vehicles = Array.from(vehiclesByRegistration.values());
  return {
    ...source,
    registrations: vehicles.map((vehicle) => vehicle.registration),
    vehicles,
    publishedListings: Array.from(publishedListingsById.values()),
    publishedListingsComplete: publishedListingsComplete && exhausted,
    scanned,
  };
}

export function sourcesForPipeline(pipelineValue) {
  const pipeline = clean(pipelineValue).toLowerCase();
  if (pipeline === "finance") return FINANCE_SOURCES;
  if (pipeline === "cars") return CAR_SOURCES;
  if (pipeline === "rent2buy") return RENT2BUY_SOURCES;
  return [];
}

export async function loadLiveWixListingPresence(pipelineValue, { fetchImplementation = fetch } = {}) {
  const pipeline = clean(pipelineValue).toLowerCase();
  const sources = sourcesForPipeline(pipeline);
  if (!sources.length) {
    return {
      ok: false,
      pipeline,
      complete: false,
      registrations: [],
      vehicles: [],
      publishedListings: [],
      publishedListingsComplete: false,
      registrationCount: 0,
      sources: [],
      errors: [{ error: "Live Wix listing presence is not configured for this pipeline." }],
      authority: "Not configured",
    };
  }

  const settled = await Promise.allSettled(sources.map((source) => loadSource(source, pipeline, fetchImplementation)));
  const vehiclesByRegistration = new Map();
  const results = settled.map((result, index) => {
    const source = sources[index];
    if (result.status === "rejected") {
      return {
        ...source,
        ok: false,
        scanned: 0,
        registrations: [],
        vehicles: [],
        publishedListings: [],
        publishedListingsComplete: false,
        error: clean(result.reason?.message || result.reason || "Wix listing check failed."),
      };
    }
    result.value.vehicles.forEach((vehicle) => vehiclesByRegistration.set(vehicle.registration, vehicle));
    return { ...result.value, ok: true, error: "" };
  });

  const errors = results.filter((result) => !result.ok);
  const vehicles = Array.from(vehiclesByRegistration.values()).sort((a, b) => a.registration.localeCompare(b.registration));
  const authority = pipeline === "cars"
    ? "Live CARFINANCE Wix listing state"
    : pipeline === "finance"
      ? "Published VANFINANCE-ALLVANS rows in the VAN FINANCE Wix CMS only"
      : "Published ALLRENT2BUYVANS rows in the VAN FINANCE Wix CMS only";

  return {
    ok: true,
    pipeline,
    complete: errors.length === 0,
    registrations: vehicles.map((vehicle) => vehicle.registration),
    vehicles,
    publishedListings: results.flatMap((result) => result.publishedListings || []),
    publishedListingsComplete: errors.length === 0 && results.every((result) => result.publishedListingsComplete),
    registrationCount: vehicles.length,
    sources: results,
    errors: errors.map((item) => ({ siteLabel: item.siteLabel, collectionLabel: item.collectionLabel, error: item.error })),
    authority,
  };
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return response.status(405).json({ ok: false, message: "Method not allowed." });
  }

  const pipeline = clean(request.query?.pipeline).toLowerCase();
  const presence = await loadLiveWixListingPresence(pipeline);
  if (!presence.ok && presence.authority === "Not configured") {
    return response.status(400).json({ ok: false, message: "Live Wix listing presence is only available for Finance, Cars and Rent2Buy." });
  }
  return response.status(200).json(presence);
}
