// Premium Reels: job history, kept apart from every other Reel and publishing record.
//
// Stored in the CRM's Blob store under premium-reels/ only (no database table, no schema change,
// nothing the Buffer workers, the Instagram mirror or the daily activity counts read). Each job is
// a series of small immutable event files, premium-reels/jobs/<jobId>/<seq>-<status>.json, which
// are never overwritten, so a cached copy can never be stale; the latest event is found with
// list(), which reads the store directly rather than the CDN.
//
// A render takes a create-only lock, premium-reels/locks/<dedupeKey>.json, so the same vehicle,
// photo, prices and template cannot be rendered twice at once. A lock older than LOCK_TTL_MS is
// treated as abandoned (a render that crashed) and replaced.
import { createHash, randomUUID } from "node:crypto";
import { del, list, put } from "@vercel/blob";

export const PREFIX = "premium-reels/";
const JOBS = `${PREFIX}jobs/`;
const LOCKS = `${PREFIX}locks/`;
export const RENDERS = `${PREFIX}renders/`;
export const LOCK_TTL_MS = 8 * 60 * 1000;
export const KEEP_RENDERS_PER_BRAND = 40;

export function blobConfigured() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

export function dedupeKey({ brand, templateId, registration, photoId, fingerprint }) {
  return createHash("sha256").update([brand, templateId, registration, photoId, fingerprint].join("|")).digest("hex").slice(0, 24);
}

export function newJobId(registration) {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${stamp}-${String(registration).toLowerCase()}-${randomUUID().slice(0, 8)}`;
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

const defaultStore = { list, put, del, fetch: (...args) => fetch(...args) };

export function createLedger(store = defaultStore) {
  async function writeEvent(jobId, seq, status, body) {
    const pathname = `${JOBS}${jobId}/${String(seq).padStart(2, "0")}-${status}.json`;
    await store.put(pathname, JSON.stringify({ ...body, jobId, status, seq, at: new Date().toISOString() }), {
      access: "public",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: false,
      cacheControlMaxAge: 31536000,
    });
  }

  async function readJson(blob) {
    const response = await store.fetch(blob.url, { cache: "no-store" });
    if (!response.ok) throw new Error(`Job record unavailable (HTTP ${response.status}).`);
    return response.json();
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
    const pathname = `${LOCKS}${key}.json`;
    const write = () => store.put(pathname, JSON.stringify({ jobId, at: new Date().toISOString() }), {
      access: "public",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: false,
      cacheControlMaxAge: 60,
    });
    try {
      await write();
      return { acquired: true };
    } catch (error) {
      const existing = (await store.list({ prefix: pathname, limit: 5 }))?.blobs?.find((b) => b.pathname === pathname);
      if (!existing) throw error;
      const age = Date.now() - new Date(existing.uploadedAt).getTime();
      if (age < LOCK_TTL_MS) {
        const holder = await readJson(existing).catch(() => ({}));
        return { acquired: false, heldBy: holder.jobId || null, ageMs: age };
      }
      await store.del(existing.url);
      await write();
      return { acquired: true, replacedStaleLock: true };
    }
  }

  async function releaseLock(key) {
    const pathname = `${LOCKS}${key}.json`;
    const existing = (await store.list({ prefix: pathname, limit: 5 }))?.blobs?.find((b) => b.pathname === pathname);
    if (existing) await store.del(existing.url);
  }

  async function storeRender(pathname, body) {
    return store.put(pathname, body, {
      access: "public",
      contentType: "video/mp4",
      addRandomSuffix: false,
      allowOverwrite: false,
      cacheControlMaxAge: 31536000,
    });
  }

  /** Deletes a job's video (its history stays, marked deleted). */
  async function deleteRender(job, reason = "deleted_by_user") {
    if (job?.output?.url) await store.del(job.output.url);
    await writeEvent(job.jobId, (job.seq || 0) + 1, "deleted", { ...job, output: job.output ? { ...job.output, url: null, downloadUrl: null } : null, deletedReason: reason });
  }

  /** Keeps the newest KEEP_RENDERS_PER_BRAND videos per brand; older videos are removed. */
  async function enforceRetention(brand) {
    const jobs = (await listJobs({ brand, limit: 500 })).filter((job) => job.status === "ready" && job.output?.url);
    const surplus = jobs.slice(KEEP_RENDERS_PER_BRAND);
    for (const job of surplus) await deleteRender(job, "retention");
    return surplus.length;
  }

  return { writeEvent, listJobs, getJob, acquireLock, releaseLock, storeRender, deleteRender, enforceRetention };
}
