import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BRANDS, publishingEnabled, secureMatch, ShortsError, usableAsset, verifyYouTube } from "../lib/youtubeShorts.js";
import {
  candidateSummary, CONNECTION, data, HOUR, JOBS, newMirrorJob, premiumLedger, publishedCandidates, retainAsset, SCHEDULES, shortsDb, verifyAsset,
} from "../lib/youtubeShortsStore.js";

const iso = () => new Date().toISOString();
const SAFE_JOB_COLUMNS = "brand,reel_id,title,source_published_at,publish_at,status,video_id,confirmed_at,last_error";

async function candidates() {
  return publishedCandidates(premiumLedger(), Date.now() - 48 * HOUR);
}

async function checkReadiness(db) {
  let auth;
  try {
    auth = await verifyYouTube(process.env);
  } catch (error) {
    const message = error instanceof ShortsError ? error.message : "YouTube verification failed.";
    await data(db.from(CONNECTION).update({ ready: false, checked_at: iso(), last_error: message }).eq("id", true));
    throw new ShortsError(message);
  }

  let assets;
  try {
    const ledger = premiumLedger();
    const available = await candidates();
    assets = {};
    for (const brand of Object.keys(BRANDS)) {
      const job = available.find((item) => item.brand === brand);
      if (!job) {
        assets[brand] = { accessible: false, reason: "No retained, confirmed Premium Reel was found." };
        continue;
      }
      try {
        await verifyAsset(ledger, job);
        assets[brand] = { accessible: true, ...candidateSummary(job) };
      } catch {
        assets[brand] = { accessible: false, reason: "The stored MP4 could not be read or failed validation." };
      }
    }
  } catch {
    assets = Object.fromEntries(Object.keys(BRANDS).map((brand) => [brand, { accessible: false, reason: "The Premium Reel ledger could not be read." }]));
  }
  await data(db.from(CONNECTION).update({
    ready: true, checked_at: iso(), channel_name: auth.name, last_error: null, asset_evidence: assets,
  }).eq("id", true));
  return { channel: { id: auth.id, name: auth.name }, scopes: ["youtube.readonly", "youtube.upload"], assets };
}

async function saveBrand(db, body) {
  const { brand, enabled, startHour, endHour, initialReelIds, syntheticMedia } = body;
  if (!Object.hasOwn(BRANDS, brand) || typeof enabled !== "boolean") throw new ShortsError("Choose a brand and publishing state.");
  if (!enabled) {
    await data(db.from(SCHEDULES).update({ enabled: false }).eq("brand", brand));
    return { brand, enabled: false };
  }
  if (!Number.isInteger(startHour) || !Number.isInteger(endHour) || startHour < 6 || endHour > 23 || startHour >= endHour ||
      !Array.isArray(initialReelIds) || initialReelIds.length < 1 || initialReelIds.length > 100 ||
      typeof syntheticMedia !== "boolean" || body.jasmineReviewed !== true || body.stuartApproved !== true ||
      body.communityGuidelinesAccepted !== true || body.automaticPublicUploadsApproved !== true) {
    throw new ShortsError("Confirm the named reviews, select the initial Reels, and approve the recurring London window and public YouTube uploads.");
  }
  const connection = await data(db.from(CONNECTION).select("ready,asset_evidence").eq("id", true).single());
  if (!connection.ready || connection.asset_evidence?.[brand]?.accessible !== true) {
    throw new ShortsError("Run the read-only OAuth and MP4 verification before approving the mirror.");
  }
  const available = new Map((await candidates()).filter((job) => job.brand === brand).map((job) => [job.jobId, job]));
  if (initialReelIds.some((id) => !available.has(id))) throw new ShortsError("One or more selected Reels are no longer available.");
  const ledger = premiumLedger();
  const ids = [...new Set(initialReelIds)];
  const matched = await data(db.from(JOBS).select("reel_id").eq("channel_id", process.env.YOUTUBE_CHANNEL_ID).in("reel_id", ids));
  const queued = new Set(matched.map((job) => job.reel_id));
  const staged = [];
  for (const id of ids) {
    if (queued.has(id)) continue;
    const job = available.get(id);
    await retainAsset(ledger, job);
    staged.push(newMirrorJob(job, process.env.YOUTUBE_CHANNEL_ID, syntheticMedia));
  }
  if (staged.length) await data(db.from(JOBS).upsert(staged, { onConflict: "channel_id,reel_id", ignoreDuplicates: true }));
  const existing = await data(db.from(SCHEDULES).select("approved_at,approved_channel_id,initial_reel_ids").eq("brand", brand).single());
  const sameChannel = existing.approved_channel_id === process.env.YOUTUBE_CHANNEL_ID;
  await data(db.from(SCHEDULES).update({
    enabled: true, start_hour: startHour, end_hour: endHour, synthetic_media: syntheticMedia,
    approved_channel_id: process.env.YOUTUBE_CHANNEL_ID,
    approved_at: (sameChannel && existing.approved_at) || iso(),
    initial_reel_ids: [...new Set([...(sameChannel ? existing.initial_reel_ids : []), ...ids])],
  }).eq("brand", brand));
  return { brand, enabled: true };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!secureMatch(req.headers?.["x-marketing-customer-database-key"], process.env.MARKETING_CUSTOMER_DATABASE_API_KEY)) {
    return res.status(401).json({ error: "CRM access key required" });
  }
  if (process.env.VERCEL_ENV !== "production") return res.status(403).json({ error: "The live Shorts workspace requires the Marketing CRM production environment." });
  if (!["GET", "POST"].includes(req.method)) return res.status(405).json({ error: "Method not allowed" });
  try {
    const db = shortsDb();
    if (req.method === "GET") {
      if (req.query?.preview) {
        const reelId = req.query.preview;
        if (typeof reelId !== "string" || !/^[0-9]{14}-[a-z0-9]+-[a-f0-9]{32}$/.test(reelId)) throw new ShortsError("Invalid Reel ID.");
        const ledger = premiumLedger();
        const job = await ledger.getJob(reelId);
        if (job?.status !== "published" || job.origin !== "automation" || !usableAsset(job)) {
          return res.status(404).json({ error: "The rendered Premium Reel is unavailable." });
        }
        const media = await ledger.openRender(job);
        if (!media?.stream) return res.status(404).json({ error: "The rendered Premium Reel is unavailable." });
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Content-Length", job.output.sizeBytes);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.status(200);
        await pipeline(Readable.fromWeb(media.stream), res);
        return;
      }
      const [schedules, connection, jobs] = await Promise.all([
        data(db.from(SCHEDULES).select("*").order("brand")),
        data(db.from(CONNECTION).select("ready,channel_name,checked_at,last_error,asset_evidence,upload_hold_until").eq("id", true).single()),
        data(db.from(JOBS).select(SAFE_JOB_COLUMNS).order("source_published_at", { ascending: false }).limit(50)),
      ]);
      const previews = req.query?.candidates === "true" ? (await candidates()).map(candidateSummary) : [];
      return res.status(200).json({ publicationEnabled: publishingEnabled(process.env), schedules, connection, jobs, previews });
    }
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    if (body.action === "verify") return res.status(200).json(await checkReadiness(db));
    if (body.action === "schedule") return res.status(200).json(await saveBrand(db, body));
    return res.status(400).json({ error: "Unknown YouTube Shorts action" });
  } catch (error) {
    if (res.headersSent) return res.end();
    return res.status(error instanceof ShortsError ? 400 : 503).json({
      error: error instanceof ShortsError ? error.message : "YouTube Shorts workspace temporarily unavailable.",
    });
  }
}
