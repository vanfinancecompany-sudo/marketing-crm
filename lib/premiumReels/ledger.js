// Premium Reels: job history, kept apart from every other Reel and publishing record.
//
// Stored in a dedicated PRIVATE Blob store (premium-reels-private, connected to the project as
// PREMIUM_REELS_BLOB_READ_WRITE_TOKEN): no database table, no schema change, nothing the Buffer
// workers, the Instagram mirror or the daily activity counts read, and no file readable without the
// server token. The browser only ever receives short-lived signed links to the API (see media.js in
// the API), never a Blob URL.
//
// Every Vercel environment has its own namespace, premium-reels/<production|preview|development>/,
// so preview jobs never appear in production history, never block a production render through the
// duplicate lock and are never counted or removed by production retention (and vice versa).
//
// Each job is a series of small immutable event files, <ns>jobs/<jobId>/<seq>-<status>.json, never
// overwritten; the latest event is found with list(), which reads the store directly.
//
// A render takes a create-only lock, <ns>locks/<dedupeKey>.json, so the same vehicle,
// photo, prices and template cannot be rendered twice at once. A lock older than LOCK_TTL_MS is
// treated as abandoned (a render that crashed) and replaced.
import { createHash, randomUUID } from "node:crypto";
import { BlobPreconditionFailedError, del, get, list, put } from "@vercel/blob";

export const ROOT = "premium-reels/";
const ACCESS = "private";
export const LOCK_TTL_MS = 8 * 60 * 1000;
export const KEEP_RENDERS_PER_BRAND = 40;

export function blobConfigured() {
  return Boolean(process.env.PREMIUM_REELS_BLOB_READ_WRITE_TOKEN);
}

/** The namespace for this deployment: production, preview or development. */
export function premiumReelsEnvironment(vercelEnv = process.env.VERCEL_ENV) {
  return vercelEnv === "production" || vercelEnv === "preview" ? vercelEnv : "development";
}

export function namespaceFor(environment) {
  if (!["production", "preview", "development"].includes(environment)) throw new Error(`Unknown premium Reel environment "${environment}".`);
  return `${ROOT}${environment}/`;
}

export function dedupeKey({ brand, templateId, registration, photoId, fingerprint }) {
  return createHash("sha256").update([brand, templateId, registration, photoId, fingerprint].join("|")).digest("hex").slice(0, 24);
}

export function newJobId(registration) {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${stamp}-${String(registration).toLowerCase()}-${randomUUID().replace(/-/g, "")}`;
}

async function listAll(prefix, store) {
  const blobs = [];
  let cursor;
  do {
    const page = await store.list({ prefix, cursor, limit: 1000 });
    blobs.push(...(page?.blobs || []));
    cursor = page?.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

// The dedicated private store only; the CRM's other Blob store (BLOB_*) is never used here.
const token = () => process.env.PREMIUM_REELS_BLOB_READ_WRITE_TOKEN;
const defaultStore = {
  list: (options) => list({ ...options, token: token() }),
  put: (pathname, body, options) => put(pathname, body, { ...options, token: token() }),
  del: (url) => del(url, { token: token() }),
  get: (url, options) => get(url, { ...options, token: token() }),
};

export function createLedger(store = defaultStore, { environment = premiumReelsEnvironment() } = {}) {
  const NS = namespaceFor(environment);
  const JOBS = `${NS}jobs/`;
  const LOCKS = `${NS}locks/`;
  const RENDERS = `${NS}renders/`;

  async function writeEvent(jobId, seq, status, body) {
    const pathname = `${JOBS}${jobId}/${String(seq).padStart(2, "0")}-${status}.json`;
    await store.put(pathname, JSON.stringify({ ...body, jobId, status, seq, at: new Date().toISOString() }), {
      access: ACCESS,
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: false,
      cacheControlMaxAge: 31536000,
    });
  }

  async function readJson(blob) {
    const result = await store.get(blob.url, { access: ACCESS, useCache: false });
    if (!result || result.statusCode !== 200 || !result.stream) throw new Error("Job record unavailable.");
    return JSON.parse(await new Response(result.stream).text());
  }

  /** Opens a job's stored video for streaming to an authorised request. */
  async function openRender(job, { range = null } = {}) {
    const url = job?.output?.blobUrl;
    if (!url) return null;
    // A Range request comes back as 206 with a content-range header (the SDK still reports 200).
    const result = await store.get(url, { access: ACCESS, ...(range ? { headers: { Range: range } } : {}) });
    return result && result.statusCode === 200 && result.stream ? result : null;
  }

  /** Latest state of every job, newest first. */
  async function listJobs({ brand, limit = 100 } = {}) {
    const blobs = await listAll(JOBS, store);
    const latest = new Map();
    for (const blob of blobs) {
      const match = blob.pathname.slice(JOBS.length).match(/^([^/]+)\/(\d+)-([a-z_]+)\.json$/);
      if (!match) continue;
      const [, jobId, seq] = match;
      const current = latest.get(jobId);
      if (!current || Number(seq) > current.seq) latest.set(jobId, { seq: Number(seq), blob });
    }
    const newest = [...latest.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, Math.max(limit * 2, limit));
    const jobs = await Promise.all(newest.map(([, entry]) => readJson(entry.blob).catch(() => null)));
    return jobs.filter(Boolean).filter((job) => !brand || job.brand === brand).slice(0, limit);
  }

  async function getJob(jobId) {
    const blobs = await listAll(`${JOBS}${jobId}/`, store);
    const last = blobs.sort((a, b) => (a.pathname < b.pathname ? 1 : -1))[0];
    return last ? readJson(last) : null;
  }

  async function acquireLock(key, jobId) {
    const pathname = LOCKS + key + ".json";
    const write = (ifMatch) => store.put(pathname, JSON.stringify({ jobId, at: new Date().toISOString() }), {
      access: ACCESS,
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: Boolean(ifMatch),
      ...(ifMatch ? { ifMatch } : {}),
      cacheControlMaxAge: 60,
    });
    try {
      await write();
      return { acquired: true };
    } catch (error) {
      const current = await store.get(pathname, { access: ACCESS, useCache: false });
      if (!current?.stream) throw error;
      const age = Date.now() - new Date(current.blob.uploadedAt).getTime();
      if (age < LOCK_TTL_MS) {
        const holder = await new Response(current.stream).json().catch(() => ({}));
        return { acquired: false, heldBy: holder.jobId || null, ageMs: age };
      }
      // A stale lease may have several contenders. Never delete another contender's new lock.
      try {
        await write(current.blob.etag);
        return { acquired: true, replacedStaleLock: true };
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) return { acquired: false };
        throw error;
      }
    }
  }

  async function readAutomationState(key) {
    const result = await store.get(NS + "automation/" + key + ".json", { access: ACCESS, useCache: false });
    if (!result) return null;
    if (result.statusCode !== 200 || !result.stream) throw new Error("Reel automation state unavailable.");
    return new Response(result.stream).json();
  }

  async function writeAutomationState(key, value) {
    await store.put(NS + "automation/" + key + ".json", JSON.stringify(value), {
      access: ACCESS,
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
    });
  }

  async function releaseLock(key) {
    const pathname = `${LOCKS}${key}.json`;
    const existing = (await store.list({ prefix: pathname, limit: 5 }))?.blobs?.find((b) => b.pathname === pathname);
    if (existing) await store.del(existing.url);
  }

  async function storeRender(pathname, body) {
    return store.put(pathname, body, {
      access: ACCESS,
      contentType: "video/mp4",
      addRandomSuffix: false,
      allowOverwrite: false,
      cacheControlMaxAge: 31536000,
    });
  }

  /** Deletes a job's video (its history stays, marked deleted). */
  async function deleteRender(job, reason = "deleted_by_user") {
    if (job?.output?.blobUrl) await store.del(job.output.blobUrl);
    await writeEvent(job.jobId, (job.seq || 0) + 1, "deleted", { ...job, output: job.output ? { ...job.output, blobUrl: null } : null, deletedReason: reason });
  }

  /** Keeps the newest KEEP_RENDERS_PER_BRAND videos per brand; older videos are removed. */
  async function enforceRetention(brand) {
    const jobs = (await listJobs({ brand, limit: 500 })).filter((job) => job.status === "ready" && job.output?.blobUrl);
    const surplus = jobs.slice(KEEP_RENDERS_PER_BRAND);
    for (const job of surplus) await deleteRender(job, "retention");
    return surplus.length;
  }

  return { environment, namespace: NS, rendersPrefix: RENDERS, writeEvent, listJobs, getJob, openRender, acquireLock, releaseLock, readAutomationState, writeAutomationState, storeRender, deleteRender, enforceRetention };
}
