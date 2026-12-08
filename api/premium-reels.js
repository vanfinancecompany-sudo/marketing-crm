// Premium Reel Engine (manual workspace API). Isolated from the existing Reel Factory, the daily
// YouTube batch, the Buffer workers and the Instagram mirror: its own templates, its own private
// Blob store (per-environment namespace) and its own job history. It never publishes: there is no publish
// action, and every job records publishing as disabled with the template's blockers.
//
//   GET  ?action=templates                       brand templates and their status
//   GET  ?action=stock&brand=rent2buy            active stock to browse
//   GET  ?action=vehicle&brand=rent2buy&registration=KS23WGY
//                                                live vehicle facts, gallery and render checks
//   GET  ?action=jobs&brand=rent2buy             history (newest first)
//   GET  ?action=health                          renderer readiness (no secrets)
//   POST {action:"render", brand, registration, expectedFingerprint, display?, force?}  (first listing photo only)
//   POST {action:"delete", jobId}
//   GET  ?action=media&jobId=…&exp=…&sig=…[&download=1]
//                                                streams a stored video; needs a signed link that
//                                                only the access-key API issues (2 hour expiry)
import { createClient } from "@supabase/supabase-js";
import ffmpegPath from "ffmpeg-static";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { renderPremiumReel } from "../lib/premiumReels/pipeline.js";
import { checkTempCleanup, startResourceProbe } from "../lib/premiumReels/resources.js";
import { blobConfigured, createLedger, dedupeKey, newJobId } from "../lib/premiumReels/ledger.js";
import { brandTemplate, PREMIUM_REEL_SOURCE, renderableTemplate, templateSummaries } from "../lib/premiumReels/templates.js";
import { fetchRent2BuyVehicle, fetchVanFinanceVehicle, isActiveInCrm, isActiveInVanFinanceCrm, isAllowedPhotoUrl, listBrandStock, normaliseRegistration, priceFingerprint, vanFinanceFingerprint } from "../lib/premiumReels/stock.js";
import { automationHandlers } from "../lib/premiumReels/automationApi.js";
import { HANDOFF_LINK_GRACE_MS, HANDOFF_LINK_MAX_MS } from "../lib/premiumReels/automation.js";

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
const LIVE_CHECKS = Object.freeze({ "rent2buy-website": rent2buyLiveCheck, "vanfinance-website": vanFinanceLiveCheck });

async function liveVehicleCheck(supabase, brand, registration, options = {}) {
  const entry = brandTemplate(brand);
  const check = LIVE_CHECKS[entry.current?.liveSource];
  if (!check) throw new ApiError(409, `${entry.label} vehicles cannot be rendered until its template is approved.`, "template_not_ready");
  return check(supabase, registration, options);
}

/** The Reel's photograph: the first listing photograph, for every brand (website and legacy Reel rule). */
export function primaryPhoto(photos) {
  return Array.isArray(photos) && photos.length ? photos[0] : null;
}

async function rent2buyLiveCheck(supabase, registration) {
  const vehicle = await fetchRent2BuyVehicle(registration);
  const activeInCrm = await isActiveInCrm(supabase, vehicle.registration);
  const problems = [];
  if (!vehicle.available) problems.push(`The Rent2Buy website shows ${vehicle.registration} as "${vehicle.stockStatus || "unknown"}", not available.`);
  if (!activeInCrm) problems.push(`${vehicle.registration} is not active in the CRM's Rent2Buy stock.`);
  if (!(vehicle.monthlyExVat > 0) || !(vehicle.initialExVat > 0) || !(vehicle.termMonths > 0)) problems.push("The website does not show a complete monthly rental, initial rental and term.");
  if (!vehicle.photos.length) problems.push("No listing photograph was found on the van page.");
  return { vehicle, activeInCrm, problems, renderable: problems.length === 0, fingerprint: priceFingerprint(vehicle), primary: primaryPhoto(vehicle.photos) };
}

async function vanFinanceLiveCheck(supabase, registration) {
  const vehicle = await fetchVanFinanceVehicle(registration);
  const activeInCrm = await isActiveInVanFinanceCrm(supabase, vehicle.registration);
  const problems = [];
  if (!vehicle.available) problems.push(`The Van Finance Company website shows ${vehicle.registration} as "${vehicle.stockStatus || "unknown"}", not available.`);
  if (!activeInCrm) problems.push(`${vehicle.registration} is not active in the CRM's Van Finance stock.`);
  if (!vehicle.retail || !vehicle.monthly) problems.push("The website does not show both a retail price and a monthly finance figure.");
  if (!vehicle.vat) problems.push("The website does not show the vehicle's VAT treatment.");
  if (!vehicle.example) problems.push("The van page's finance example (term, deposit, total payable) could not be read.");
  if (!vehicle.photos.length) problems.push("No listing photograph was found on the van page.");
  return { vehicle, activeInCrm, problems, renderable: problems.length === 0, fingerprint: vanFinanceFingerprint(vehicle), primary: primaryPhoto(vehicle.photos) };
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

async function render(body, ledger, supabase, { origin = "manual", handoffDueAt = null } = {}) {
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
  // The FIRST listing photograph, banner included, exactly as the website and legacy Reels show it.
  // No other photograph can be chosen, manually or automatically.
  const photo = check.primary;
  if (!photo) throw new ApiError(422, "The listing has no photograph.", "photo_missing");
  const photoMethod = "first_listing_photo";

  // 2. duplicates: the same vehicle, photo, prices and template is made once
  const key = dedupeKey({ brand, templateId: template.id, registration, photoId: photo.id, fingerprint: check.fingerprint + (origin === "manual" ? "" : `|${origin}`) });
  if (!body.force) {
    const existing = (await ledger.listJobs({ brand, limit: 200 })).find((job) => job.dedupeKey === key && job.status === "ready" && job.output?.blobUrl && (job.origin || "manual") === origin);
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
      retail: live.retail, vat: live.vat, monthly: live.monthly, example: live.example,
    },
    priceFingerprint: check.fingerprint,
    checkedAt: live.checkedAt,
    sourceUrl: live.sourceUrl,
    photo: { id: photo.id, url: photo.url, method: photoMethod },
    origin,
    handoffDueAt,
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

    const pathname = `${ledger.rendersPrefix}${brand}/${template.id}/${registration}-${jobId}.mp4`;
    const stored = await ledger.storeRender(pathname, await fs.readFile(result.outputPath));
    await result.cleanup();
    cleanedUp = true;
    const tempCleanup = await checkTempCleanup(result.workDir);
    const resources = await probe.finish();
    const ready = {
      ...job,
      output: { blobUrl: stored.url, pathname, sizeBytes: result.sizeBytes, durationSeconds: result.checks.durationSeconds, width: template.width, height: template.height },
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

// Signed media links: the browser never receives a Blob URL. Links are issued only to requests that
// carry the access key, name one job, and expire. The signing key is derived from the access key, so
// no new secret is needed and the key itself never leaves the server.
const MEDIA_LINK_TTL_SECONDS = 2 * 60 * 60;

function mediaSigningKey() {
  const secret = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  if (!secret) throw new ApiError(500, "Media signing is not configured.");
  return createHash("sha256").update(`premium-reels-media|${secret}`).digest();
}

function mediaSignature(jobId, exp, download) {
  return createHmac("sha256", mediaSigningKey()).update(`${jobId}|${exp}|${download ? 1 : 0}`).digest("base64url");
}

export function signedMediaPath(jobId, { download = false, now = Date.now() } = {}) {
  const exp = Math.floor(now / 1000) + MEDIA_LINK_TTL_SECONDS;
  const params = new URLSearchParams({ action: "media", jobId, exp: String(exp), sig: mediaSignature(jobId, exp, download) });
  if (download) params.set("download", "1");
  return `/api/premium-reels?${params}`;
}

// Buffer handoff links: issued only to the automation worker for a Reel it is scheduling, valid until
// a few days after the slot (Buffer fetches the file when the post is created and again if it
// retries). Path-style so the URL ends in .mp4; signed with a different message so a workspace link
// can never be turned into a long-lived one.
function handoffSignature(jobId, exp) {
  return createHmac("sha256", mediaSigningKey()).update(`handoff|${jobId}|${exp}`).digest("base64url");
}

export function signedHandoffPath(jobId, dueAt, { now = Date.now() } = {}) {
  const due = new Date(dueAt).getTime();
  const expMs = Math.min((Number.isFinite(due) ? due : now) + HANDOFF_LINK_GRACE_MS, now + HANDOFF_LINK_MAX_MS);
  const exp = Math.floor(expMs / 1000);
  return `/api/premium-reels/media/${jobId}/${exp}/${handoffSignature(jobId, exp)}/reel.mp4`;
}

export function verifyHandoffLink(query, now = Date.now()) {
  const jobId = clean(query.jobId, 80);
  const exp = Number(query.exp);
  const sig = String(query.sig || "");
  if (!jobId || !Number.isFinite(exp) || !sig) return null;
  if (exp * 1000 < now || exp * 1000 > now + HANDOFF_LINK_MAX_MS + 60000) return null;
  const expected = Buffer.from(handoffSignature(jobId, exp));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { jobId, download: false, handoff: true };
}

export function verifyMediaLink(query, now = Date.now()) {
  if (query.handoff === "1") return verifyHandoffLink(query, now);
  const jobId = clean(query.jobId, 80);
  const exp = Number(query.exp);
  const download = query.download === "1";
  const sig = String(query.sig || "");
  if (!jobId || !Number.isFinite(exp) || !sig) return null;
  if (exp * 1000 < now || exp * 1000 > now + (MEDIA_LINK_TTL_SECONDS + 60) * 1000) return null;
  const expected = Buffer.from(mediaSignature(jobId, exp, download));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { jobId, download };
}

/** A job as the workspace sees it: internal Blob URLs removed, signed media links added. */
export function publicJob(job) {
  if (!job) return job;
  const { blobUrl, ...output } = job.output || {};
  const playable = Boolean(blobUrl) && job.status === "ready";
  return {
    ...job,
    output: job.output ? { ...output, url: playable ? signedMediaPath(job.jobId) : null, downloadUrl: playable ? signedMediaPath(job.jobId, { download: true }) : null } : job.output,
  };
}

// One byte range ("bytes=a-b", "bytes=a-" or "bytes=-n"). Anything else is served in full, as HTTP allows.
export function parseByteRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] !== "" && match[2] !== "" && Number(match[2]) < Number(match[1])) return null;
  return `bytes=${match[1]}-${match[2]}`;
}

// Sends a stored render. Buffer (and the Facebook/Instagram fetchers behind it) probe a video URL with
// HEAD and read it with Range requests, so both are answered here, not only a plain GET.
export async function sendMedia(request, response, { open, filename, download = false }) {
  const head = request.method === "HEAD";
  // HEAD asks the store for one byte, which reports the total size without downloading the video.
  const range = head ? "bytes=0-0" : parseByteRange(request.headers?.range);
  let media;
  try {
    media = await open(range);
  } catch (error) {
    if (range && /\b416\b/.test(String(error?.message || ""))) return response.status(416).json({ ok: false, message: "Requested range not satisfiable." });
    throw error;
  }
  if (!media) return response.status(404).json({ ok: false, message: "Video not found." });
  const contentRange = String(media.headers?.get?.("content-range") || "");
  const total = Number(/\/(\d+)$/.exec(contentRange)?.[1]) || null;
  const partial = Boolean(contentRange) && !head;
  response.status(partial ? 206 : 200);
  response.setHeader("Content-Type", "video/mp4");
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Cache-Control", "private, no-store, max-age=0");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Robots-Tag", "noindex");
  response.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${filename}"`);
  if (head) {
    const length = contentRange ? total : media.blob?.size;
    if (length) response.setHeader("Content-Length", String(length));
    await media.stream?.cancel?.().catch(() => {});
    return response.end();
  }
  if (partial) response.setHeader("Content-Range", contentRange);
  if (media.blob?.size) response.setHeader("Content-Length", String(media.blob.size));
  await streamPipeline(Readable.fromWeb(media.stream), response);
  return undefined;
}

async function streamMedia(request, response) {
  const link = verifyMediaLink(request.query || {});
  if (!link) return response.status(403).json({ ok: false, message: "This video link is invalid or has expired." });
  const ledger = createLedger();
  const job = await ledger.getJob(link.jobId);
  const servable = link.handoff ? ["ready", "scheduled", "published"].includes(job?.status) && job?.origin === "automation" : job?.status === "ready";
  if (!job || job.source !== PREMIUM_REEL_SOURCE || !servable) return response.status(404).json({ ok: false, message: "Video not found." });
  return sendMedia(request, response, {
    open: (range) => ledger.openRender(job, { range }),
    filename: `${job.registration}-premium-reel-${job.templateId}.mp4`,
    download: link.download,
  });
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if ((request.method === "GET" || request.method === "HEAD") && request.query?.action === "media") {
    try {
      return await streamMedia(request, response);
    } catch (error) {
      console.error("[premium-reels] media", error?.message || error);
      if (!response.headersSent) return response.status(error.status || 500).json({ ok: false, message: "Video unavailable." });
      return response.end();
    }
  }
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
        renderer: { ffmpeg: Boolean(ffmpegPath), blob: blobConfigured(), blobAccess: "private", environment: ledger.environment, supabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) },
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
      return response.status(200).json({ ok: true, environment: ledger.environment, jobs: (await ledger.listJobs({ brand, limit: 100 })).map(publicJob) });
    }
    if (request.method === "POST" && action === "render") {
      if (!blobConfigured()) throw new ApiError(500, "Blob storage is not configured.");
      const result = await render(body, ledger, getSupabase());
      return response.status(200).json({ ok: true, ...result, job: publicJob(result.job) });
    }
    if (request.method === "POST" && action === "delete") {
      const job = await ledger.getJob(clean(body.jobId, 80));
      if (!job || job.source !== PREMIUM_REEL_SOURCE) throw new ApiError(404, "Job not found.");
      if (job.status === "rendering") throw new ApiError(409, "This job is still rendering.");
      await ledger.deleteRender(job);
      return response.status(200).json({ ok: true, jobId: job.jobId });
    }
    if (action.startsWith("automation-")) {
      const handlers = automationHandlers({ render, liveVehicleCheck, ApiError, getSupabase, signedHandoffPath, ledger });
      const run = handlers[`${request.method} ${action}`];
      if (!run) throw new ApiError(400, "Unknown premium Reel automation action.");
      return response.status(200).json({ ok: true, ...(await run(body, query)) });
    }
    if (action === "publish") throw new ApiError(403, "Premium Reel publishing is disabled during development and internal testing.", "publishing_disabled");
    throw new ApiError(400, "Unknown premium Reel action.");
  } catch (error) {
    console.error("[premium-reels]", error?.code || "", error?.message || error);
    return response.status(error.status || 500).json({ ok: false, code: error.code || null, message: error.message || "Premium Reel request failed." });
  }
}
