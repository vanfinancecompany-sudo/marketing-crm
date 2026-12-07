// Premium Reel Engine (manual workspace API). Isolated from the existing Reel Factory, the daily
// YouTube batch, the Buffer workers and the Instagram mirror: its own templates, its own Blob
// prefix (premium-reels/) and its own job history. It never publishes: there is no publish
// action, and every job records publishing as disabled with the template's blockers.
//
//   GET  ?action=templates                       brand templates and their status
//   GET  ?action=stock&brand=rent2buy            active stock to browse
//   GET  ?action=vehicle&brand=rent2buy&registration=KS23WGY
//                                                live vehicle facts, gallery and render checks
//   GET  ?action=jobs&brand=rent2buy             history (newest first)
//   GET  ?action=health                          renderer readiness (no secrets)
//   POST {action:"render", brand, registration, photoId, expectedFingerprint, display?, force?}
//   POST {action:"delete", jobId}
import { createClient } from "@supabase/supabase-js";
import ffmpegPath from "ffmpeg-static";
import { promises as fs } from "node:fs";
import { renderPremiumReel } from "../lib/premiumReels/pipeline.js";
import { checkTempCleanup, startResourceProbe } from "../lib/premiumReels/resources.js";
import { blobConfigured, createLedger, dedupeKey, newJobId, RENDERS } from "../lib/premiumReels/ledger.js";
import { brandTemplate, PREMIUM_REEL_SOURCE, renderableTemplate, templateSummaries } from "../lib/premiumReels/templates.js";
import { fetchRent2BuyVehicle, isActiveInCrm, isAllowedPhotoUrl, listBrandStock, normaliseRegistration, priceFingerprint } from "../lib/premiumReels/stock.js";

export const config = { maxDuration: 300 };

const ACCESS_HEADER = "x-marketing-customer-database-key";
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const DISPLAY_LIMITS = { make: 30, model: 24, derivative: 60, sizeLabel: 24 };

class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function authorize(request) {
  const expected = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  const header = request.headers[ACCESS_HEADER] || "";
  const auth = request.headers.authorization || "";
  return Boolean(expected && (header === expected || (auth.startsWith("Bearer ") && auth.slice(7) === expected)));
}

function getSupabase() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new ApiError(500, "Supabase is not configured.");
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}

function parseBody(request) {
  if (!request.body) return {};
  if (typeof request.body === "string") {
    try {
      return JSON.parse(request.body);
    } catch {
      throw new ApiError(400, "Request body must be JSON.");
    }
  }
  return request.body;
}

function clean(value, limit = 200) {
  return String(value ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

/** Display text only (never prices). Anything empty falls back to the live data. */
function displayOverrides(display, live) {
  const out = {};
  for (const [field, limit] of Object.entries(DISPLAY_LIMITS)) {
    const value = clean(display?.[field], limit);
    out[field] = value || live[field] || "";
  }
  return out;
}

// Live availability and price checks, by the source a brand template names in `liveSource`.
// The Van Finance Company source is added with its approved template.
const LIVE_CHECKS = Object.freeze({ "rent2buy-website": rent2buyLiveCheck });

async function liveVehicleCheck(supabase, brand, registration) {
  const entry = brandTemplate(brand);
  const check = LIVE_CHECKS[entry.current?.liveSource];
  if (!check) throw new ApiError(409, `${entry.label} vehicles cannot be rendered until its template is approved.`, "template_not_ready");
  return check(supabase, registration);
}

async function rent2buyLiveCheck(supabase, registration) {
  const vehicle = await fetchRent2BuyVehicle(registration);
  const activeInCrm = await isActiveInCrm(supabase, vehicle.registration);
  const problems = [];
  if (!vehicle.available) problems.push(`The Rent2Buy website shows ${vehicle.registration} as "${vehicle.stockStatus || "unknown"}", not available.`);
  if (!activeInCrm) problems.push(`${vehicle.registration} is not active in the CRM's Rent2Buy stock.`);
  if (!(vehicle.monthlyExVat > 0) || !(vehicle.initialExVat > 0) || !(vehicle.termMonths > 0)) problems.push("The website does not show a complete monthly rental, initial rental and term.");
  if (!vehicle.photos.some((photo) => photo.kind === "gallery")) problems.push("No clean gallery photograph was found on the van page.");
  return { vehicle, activeInCrm, problems, renderable: problems.length === 0, fingerprint: priceFingerprint(vehicle) };
}

async function downloadPhoto(url) {
  if (!isAllowedPhotoUrl(url)) throw new ApiError(422, "The photograph must come from the vehicle's own gallery.", "photo_not_allowed");
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new ApiError(502, `The photograph could not be downloaded (HTTP ${response.status}).`, "photo_download");
  const length = Number(response.headers.get("content-length") || 0);
  if (length > MAX_PHOTO_BYTES) throw new ApiError(422, "The photograph is too large.", "photo_too_large");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_PHOTO_BYTES) throw new ApiError(422, "The photograph is too large.", "photo_too_large");
  return buffer;
}

async function render(body, ledger, supabase) {
  const brand = clean(body.brand, 20);
  const template = renderableTemplate(brand);
  const registration = normaliseRegistration(body.registration);
  if (!registration) throw new ApiError(400, "A registration is required.");

  // 1. availability and prices, live, before anything is rendered
  const check = await liveVehicleCheck(supabase, brand, registration);
  if (!check.renderable) throw new ApiError(409, check.problems.join(" "), "not_renderable");
  if (body.expectedFingerprint && body.expectedFingerprint !== check.fingerprint) {
    throw new ApiError(409, "The price or availability changed since this vehicle was loaded. Reload it and check the new figures before rendering.", "price_changed");
  }
  const live = check.vehicle;
  const photo = live.photos.find((item) => item.id === clean(body.photoId, 120)) || live.photos.find((item) => item.kind === "gallery");
  if (!photo) throw new ApiError(422, "Choose a photograph from the vehicle's gallery.", "photo_missing");
  if (photo.kind !== "gallery") throw new ApiError(422, "Listing heroes carry a baked-in banner; choose a clean gallery photograph.", "photo_listing_hero");

  // 2. duplicates: the same vehicle, photo, prices and template is made once
  const key = dedupeKey({ brand, templateId: template.id, registration, photoId: photo.id, fingerprint: check.fingerprint });
  if (!body.force) {
    const existing = (await ledger.listJobs({ brand, limit: 200 })).find((job) => job.dedupeKey === key && job.status === "ready" && job.output?.url);
    if (existing) return { duplicate: true, job: existing };
  }
  const jobId = newJobId(registration);
  const lock = await ledger.acquireLock(key, jobId);
  if (!lock.acquired) throw new ApiError(409, `This Reel is already being rendered (job ${lock.heldBy || "in progress"}).`, "duplicate_in_progress");

  const display = displayOverrides(body.display, live);
  const vehicle = { ...live, ...display };
  const job = {
    jobId,
    source: PREMIUM_REEL_SOURCE,
    brand,
    templateId: template.id,
    templateVersion: template.version,
    dedupeKey: key,
    registration,
    plate: live.plate,
    title: live.title,
    vehicle: {
      make: vehicle.make, model: vehicle.model, derivative: vehicle.derivative, sizeLabel: vehicle.sizeLabel,
      year: vehicle.year, mileage: vehicle.mileage, transmission: vehicle.transmission, fuel: vehicle.fuel,
      monthlyExVat: live.monthlyExVat, initialExVat: live.initialExVat, termMonths: live.termMonths, priceBasis: live.priceBasis,
    },
    priceFingerprint: check.fingerprint,
    checkedAt: live.checkedAt,
    sourceUrl: live.sourceUrl,
    photo: { id: photo.id, url: photo.url },
    publishing: { enabled: false, published: false, blockers: template.publishBlockers },
    startedAt: new Date().toISOString(),
  };
  let seq = 1;
  await ledger.writeEvent(jobId, seq, "rendering", job);

  let result = null;
  let cleanedUp = false;
  const probe = await startResourceProbe();
  try {
    const photoBuffer = await downloadPhoto(photo.url);
    result = await renderPremiumReel({ template, vehicle, photoBuffer, ffmpegPath });

    // 3. recheck before the file is kept: a van sold or repriced mid-render is not stored
    const recheck = await liveVehicleCheck(supabase, brand, registration);
    if (!recheck.renderable || recheck.fingerprint !== check.fingerprint) {
      throw new ApiError(409, "The vehicle's availability or price changed while the Reel was rendering, so it was not kept.", "stock_changed_during_render");
    }

    const pathname = `${RENDERS}${brand}/${template.id}/${registration}-${jobId}.mp4`;
    const stored = await ledger.storeRender(pathname, await fs.readFile(result.outputPath));
    await result.cleanup();
    cleanedUp = true;
    const tempCleanup = await checkTempCleanup(result.workDir);
    const resources = await probe.finish();
    const ready = {
      ...job,
      output: { url: stored.url, downloadUrl: stored.downloadUrl || `${stored.url}?download=1`, pathname, sizeBytes: result.sizeBytes, durationSeconds: result.checks.durationSeconds, width: template.width, height: template.height },
      checks: result.checks,
      timings: result.timings,
      resources,
      tempCleanup,
      finishedAt: new Date().toISOString(),
      processingMs: Date.now() - new Date(job.startedAt).getTime(),
    };
    seq += 1;
    await ledger.writeEvent(jobId, seq, "ready", ready);
    await ledger.enforceRetention(brand).catch((error) => console.warn("[premium-reels] retention deferred", error?.message));
    return { duplicate: false, job: { ...ready, status: "ready", seq } };
  } catch (error) {
    seq += 1;
    const resources = await probe.finish().catch(() => null);
    const failed = { ...job, resources, error: { message: error?.message || "Render failed.", code: error?.code || "render_failed" }, finishedAt: new Date().toISOString(), processingMs: Date.now() - new Date(job.startedAt).getTime() };
    await ledger.writeEvent(jobId, seq, "failed", failed).catch(() => {});
    throw error;
  } finally {
    if (result?.cleanup && !cleanedUp) await result.cleanup().catch(() => {});
    await ledger.releaseLock(key).catch((error) => console.warn("[premium-reels] lock release deferred", error?.message));
  }
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (!authorize(request)) return response.status(401).json({ ok: false, message: "Marketing access key not recognised." });
  try {
    const query = request.query || {};
    const body = request.method === "POST" ? parseBody(request) : {};
    const action = clean(body.action || query.action || "templates", 30);
    const ledger = createLedger();

    if (request.method === "GET" && action === "templates") return response.status(200).json({ ok: true, templates: templateSummaries() });
    if (request.method === "GET" && action === "health") {
      return response.status(200).json({
        ok: true,
        renderer: { ffmpeg: Boolean(ffmpegPath), blob: blobConfigured(), supabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) },
        publishing: { enabled: false },
      });
    }
    if (request.method === "GET" && action === "stock") {
      const brand = clean(query.brand, 20);
      brandTemplate(brand);
      return response.status(200).json({ ok: true, brand, vehicles: await listBrandStock(getSupabase(), brand) });
    }
    if (request.method === "GET" && action === "vehicle") {
      const brand = clean(query.brand, 20);
      brandTemplate(brand);
      const check = await liveVehicleCheck(getSupabase(), brand, query.registration);
      return response.status(200).json({ ok: true, ...check });
    }
    if (request.method === "GET" && action === "jobs") {
      if (!blobConfigured()) throw new ApiError(500, "Blob storage is not configured.");
      const brand = query.brand ? clean(query.brand, 20) : undefined;
      return response.status(200).json({ ok: true, jobs: await ledger.listJobs({ brand, limit: 100 }) });
    }
    if (request.method === "POST" && action === "render") {
      if (!blobConfigured()) throw new ApiError(500, "Blob storage is not configured.");
      const result = await render(body, ledger, getSupabase());
      return response.status(200).json({ ok: true, ...result });
    }
    if (request.method === "POST" && action === "delete") {
      const job = await ledger.getJob(clean(body.jobId, 80));
      if (!job || job.source !== PREMIUM_REEL_SOURCE) throw new ApiError(404, "Job not found.");
      if (job.status === "rendering") throw new ApiError(409, "This job is still rendering.");
      await ledger.deleteRender(job);
      return response.status(200).json({ ok: true, jobId: job.jobId });
    }
    if (action === "publish") throw new ApiError(403, "Premium Reel publishing is disabled during development and internal testing.", "publishing_disabled");
    throw new ApiError(400, "Unknown premium Reel action.");
  } catch (error) {
    console.error("[premium-reels]", error?.code || "", error?.message || error);
    return response.status(error.status || 500).json({ ok: false, code: error.code || null, message: error.message || "Premium Reel request failed." });
  }
}
