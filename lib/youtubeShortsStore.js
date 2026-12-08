import { createClient } from "@supabase/supabase-js";
import { BlobNotFoundError, copy, del, get, head, list } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { createLedger } from "./premiumReels/ledger.js";
import { liveVehicleCheck } from "./premiumReels/liveVehicleCheck.js";
import { BRANDS, MAX_MEDIA_BYTES, ShortsError, suggestedMetadata, usableAsset } from "./youtubeShorts.js";

export const JOBS = "youtube_shorts_jobs";
export const SCHEDULES = "youtube_shorts_schedules";
export const CONNECTION = "youtube_shorts_connection";
export const HOUR = 3_600_000;
const PREFIX = "youtube-shorts/production/";
const REEL_ID = /^[0-9]{14}-[a-z0-9]+-[a-f0-9]{32}$/;

export function shortsDb() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function data(query) {
  const result = await query.abortSignal(AbortSignal.timeout(10_000));
  if (result.error) throw new Error("YouTube Shorts storage request failed.");
  return result.data;
}

export async function workerLease(db) {
  const id = randomUUID();
  const now = Date.now();
  // The lease exceeds the 300-second function deadline, so another worker cannot send bytes while this one is alive.
  const current = await data(db.from(CONNECTION).update({
    lease_id: id, lease_until: new Date(now + 330_000).toISOString(),
  }).eq("id", true).or(`lease_until.is.null,lease_until.lt.${new Date(now).toISOString()}`).select().maybeSingle());
  if (!current) return null;
  return {
    current,
    save: async (fields) => {
      await data(db.from(CONNECTION).update(fields).eq("id", true).eq("lease_id", id));
      Object.assign(current, fields);
    },
    release: () => data(db.from(CONNECTION).update({ lease_id: null, lease_until: null }).eq("id", true).eq("lease_id", id)),
  };
}

function blobOptions() {
  const token = process.env.PREMIUM_REELS_BLOB_READ_WRITE_TOKEN;
  if (!token) throw new ShortsError("Private Premium Reel storage is unavailable.");
  return { token, access: "private" };
}

export const premiumLedger = () => createLedger(undefined, { environment: "production" });

export async function publishedCandidates(ledger, since, {
  includeUnavailable = false, knownReelIds, listPage = (options) => list({ ...options, ...blobOptions() }),
} = {}) {
  const ids = new Set();
  const jobs = [];
  let cursor;
  do {
    const page = await listPage({ prefix: `${ledger.namespace}jobs/`, limit: 1000, cursor, abortSignal: AbortSignal.timeout(10_000) });
    for (const blob of page.blobs) {
      if (+new Date(blob.uploadedAt) < since) continue;
      const [, id] = blob.pathname.slice(`${ledger.namespace}jobs/`.length).match(/^([^/]+)\/\d+-published\.json$/) || [];
      if (REEL_ID.test(id || "")) ids.add(id);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  const recent = [];
  const candidates = [...ids].sort().reverse();
  for (let index = 0; index < candidates.length; index += 35) {
    const batch = candidates.slice(index, index + 35);
    const known = knownReelIds ? await knownReelIds(batch) : new Set();
    recent.push(...batch.filter((id) => !known.has(id)));
  }
  for (let index = 0; index < recent.length; index += 8) {
    jobs.push(...await Promise.all(recent.slice(index, index + 8).map((id) => ledger.getJob(id))));
  }
  if (includeUnavailable && jobs.some((job) => !job)) throw new Error("A Premium Reel publication receipt could not be reconciled.");
  return jobs.filter((job) => job?.origin === "automation" &&
    Object.hasOwn(BRANDS, job.brand) && Date.parse(job.publishedAt) >= since &&
    (includeUnavailable || (job.status === "published" && usableAsset(job))));
}

export async function validateUploadStock(db, ledger, queued, checkLive = liveVehicleCheck) {
  const source = await ledger.getJob(queued.reel_id);
  if (!source?.registration || !source.priceFingerprint || source.brand !== queued.brand ||
      source.output?.pathname !== queued.asset_key) {
    throw new ShortsError("The original Reel stock and pricing record could not be verified.", "attention");
  }
  if (source.status !== "published" && !(source.status === "deleted" && source.deletedReason === "published_retention")) {
    throw new ShortsError("The source Premium Reel is no longer approved for reuse.", "attention");
  }
  let check;
  try {
    check = await checkLive(db, source.brand, source.registration);
  } catch (error) {
    if (error?.code === "not_advertised") {
      throw new ShortsError("The vehicle is no longer advertised. Upload withheld.", "attention");
    }
    throw new ShortsError("Live stock and pricing could not be checked. Upload deferred.", "retry");
  }
  if (!check?.renderable || check.fingerprint !== source.priceFingerprint) {
    throw new ShortsError("Vehicle stock or pricing changed since this Reel was rendered. Upload withheld.", "attention");
  }
}

export async function mp4Bytes(stream, expected) {
  if (!stream || !Number.isInteger(expected) || expected < 16 || expected > MAX_MEDIA_BYTES) {
    throw new ShortsError("Stored Reel size is outside the supported range.");
  }
  const bytes = Buffer.allocUnsafe(expected);
  let length = 0;
  for await (const chunk of stream) {
    if (length + chunk.byteLength > expected) throw new ShortsError("Stored Reel exceeds its recorded size.");
    bytes.set(chunk, length);
    length += chunk.byteLength;
  }
  if (length !== expected || bytes.toString("ascii", 4, 8) !== "ftyp") {
    throw new ShortsError("Stored Reel is truncated or is not an MP4.");
  }
  return bytes;
}

export async function verifyAsset(ledger, job) {
  const media = await ledger.openRender(job);
  return mp4Bytes(media?.stream, job.output.sizeBytes);
}

export async function retainAsset(ledger, job) {
  const path = `${PREFIX}${job.jobId}.mp4`;
  const options = { ...blobOptions(), abortSignal: AbortSignal.timeout(15_000) };
  if (!REEL_ID.test(job.jobId) || !job.output.pathname.startsWith(ledger.rendersPrefix)) {
    throw new ShortsError("The render is outside the expected private storage namespace.");
  }
  // A previous worker may have saved the copy before the database commit.
  try {
    const existing = await head(path, options);
    if (existing.size !== job.output.sizeBytes || existing.contentType !== "video/mp4") {
      throw new ShortsError("The retained asset conflicts with the existing render.");
    }
    return;
  } catch (error) {
    if (!(error instanceof BlobNotFoundError)) throw error;
  }
  try {
    const source = await head(job.output.pathname, options);
    if (source.size !== job.output.sizeBytes || source.contentType !== "video/mp4") {
      throw new ShortsError("The source render differs from its ledger metadata.");
    }
    await copy(job.output.pathname, path, { ...options, contentType: "video/mp4", addRandomSuffix: false, allowOverwrite: false });
  } catch (error) {
    if (error instanceof BlobNotFoundError) throw new ShortsError("The source Premium Reel MP4 was removed before it could be retained.");
    throw error;
  }
}

export async function readRetainedAsset(job) {
  const asset = await get(`${PREFIX}${job.reel_id}.mp4`, { ...blobOptions(), abortSignal: AbortSignal.timeout(25_000) });
  return mp4Bytes(asset?.stream, job.asset_size);
}

export async function releaseRetainedAsset(job) {
  await del(`${PREFIX}${job.reel_id}.mp4`, { token: blobOptions().token });
}

export function mirrorCandidate(job, schedule) {
  return schedule?.enabled === true && Boolean(schedule.approved_at) &&
    (Date.parse(job.publishedAt) >= Date.parse(schedule.approved_at) || schedule.initial_reel_ids.includes(job.jobId));
}

export function newMirrorJob(job, channel, syntheticMedia) {
  return {
    channel_id: channel, brand: job.brand, reel_id: job.jobId, asset_key: job.output?.pathname || null,
    asset_size: Number.isInteger(job.output?.sizeBytes) && job.output.sizeBytes > 0 ? job.output.sizeBytes : null,
    source_published_at: job.publishedAt,
    ...suggestedMetadata(job), made_for_kids: false, contains_synthetic_media: syntheticMedia,
  };
}

export function candidateSummary(job) {
  return {
    id: job.jobId, brand: job.brand, publishedAt: job.publishedAt,
    bytes: job.output.sizeBytes, width: job.output.width, height: job.output.height,
    seconds: job.output.durationSeconds, ...suggestedMetadata(job),
  };
}
