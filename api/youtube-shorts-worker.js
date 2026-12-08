import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import { confirmShort, publishingEnabled, publishTime, secureMatch, ShortsError, uploadShort, verifyYouTube } from "../lib/youtubeShorts.js";
import {
  CONNECTION, data, HOUR, JOBS, mirrorCandidate, newMirrorJob, premiumLedger, publishedCandidates,
  readRetainedAsset, releaseRetainedAsset, retainAsset, SCHEDULES, shortsDb, workerLease,
} from "../lib/youtubeShortsStore.js";

const minutes = (value) => value * 60_000;
const iso = (value = Date.now()) => new Date(value).toISOString();

async function mirrorPublished(db, schedules, auth, lease) {
  const now = Date.now();
  if (now - Date.parse(lease.current.last_scan_at) < HOUR) return 0;
  const ledger = premiumLedger();
  const jobs = (await publishedCandidates(ledger, now - 72 * HOUR)).reverse();
  const seen = new Set();
  for (let index = 0; index < jobs.length; index += 35) {
    const existing = await data(db.from(JOBS).select("asset_key").eq("channel_id", auth.id)
      .in("asset_key", jobs.slice(index, index + 35).map((job) => job.output.pathname)));
    for (const job of existing) seen.add(job.asset_key);
  }
  let queued = 0;
  let remaining = false;
  for (const job of jobs) {
    const schedule = schedules.get(job.brand);
    if (!mirrorCandidate(job, schedule) || seen.has(job.output.pathname)) continue;
    if (queued >= 12 || Date.now() - now > 55_000) {
      remaining = true;
      break;
    }
    const row = newMirrorJob(job, auth.id, schedule.synthetic_media);
    try {
      await retainAsset(ledger, job);
    } catch (error) {
      if (!(error instanceof ShortsError) && error?.name !== "BlobNotFoundError") throw error;
      row.status = "attention";
      row.last_error = "The existing Premium Reel could not be retained. Check its original private MP4.";
    }
    await data(db.from(JOBS).upsert(row, { onConflict: "channel_id,reel_id", ignoreDuplicates: true }));
    seen.add(job.output.pathname);
    queued += 1;
  }
  if (!remaining) await lease.save({ last_scan_at: iso(now) });
  return queued;
}

async function updateJob(db, job, fields) {
  await data(db.from(JOBS).update(fields).eq("id", job.id));
  Object.assign(job, fields);
}

async function recordFailure(db, lease, job, error) {
  const known = error instanceof ShortsError;
  const hold = error.dailyLimit === true;
  if (hold) await lease.save({ upload_hold_until: iso(Date.now() + 24 * HOUR) });
  // Unknown errors can happen after a completed PUT. Keep the saved session so the next run asks Google for its receipt.
  const reschedule = error.disposition === "reschedule";
  const status = reschedule ? "queued" : known && error.disposition !== "retry" ? error.disposition : job.status;
  const reason = known ? error.message : "Temporary worker or storage failure. Existing upload state was preserved.";
  const nextCheck = iso(Date.now() + (hold ? 24 * HOUR : minutes(15)));
  const deferred = ["queued", "uploading"].includes(status);
  await updateJob(db, job, {
    status, checked_at: iso(), next_check_at: nextCheck, last_error: reason,
    deferred_until: deferred ? nextCheck : null, deferred_reason: deferred ? reason : null,
    ...(reschedule ? { session_url: null, publish_at: null } : {}),
  });
}

async function monitorDelivery(db, lease, auth) {
  const check = await data(db.from(JOBS).select("*").eq("channel_id", auth.id)
    .in("status", ["processing", "scheduled"]).lte("next_check_at", iso()).order("next_check_at").limit(8));
  let failures = 0;
  const started = Date.now();
  for (const job of check) {
    if (Date.now() - started > 40_000) break;
    try {
      const receipt = await confirmShort(job, auth);
      const { status } = receipt;
      const overdue = Date.now() - Date.parse(job.publish_at) > HOUR;
      if (overdue && status !== "published") throw new ShortsError("YouTube has not made the video public after its approved time.", "attention");
      const next = status === "scheduled" ? Math.max(Date.now() + minutes(15), Date.parse(job.publish_at)) : Date.now() + minutes(15);
      await updateJob(db, job, {
        ...receipt, confirmed_at: status === "published" ? iso() : null, checked_at: iso(), next_check_at: iso(next), last_error: null,
      });
      if (status === "published") await releaseRetainedAsset(job).catch(() => {});
    } catch (error) {
      await recordFailure(db, lease, job, error);
      failures += 1;
      if (error.dailyLimit) break;
    }
  }
  return failures;
}

async function deferUploads(db, channel, until, reason) {
  if (Date.parse(until) <= Date.now() || !until) return;
  await data(db.from(JOBS).update({ deferred_until: until, deferred_reason: reason })
    .eq("channel_id", channel).in("status", ["queued", "uploading"])
    .or(`deferred_until.is.null,deferred_until.lt.${until}`));
}

async function sendNext(db, lease, auth, schedules, enabled) {
  if (!enabled.length) return 0;
  const holdReason = "Shared YouTube upload allowance is on hold.";
  if (Date.parse(lease.current.upload_hold_until) > Date.now()) {
    await deferUploads(db, auth.id, lease.current.upload_hold_until, holdReason);
    return 0;
  }
  const [jobs, config] = await Promise.all([
    data(db.from(JOBS).select("*").eq("channel_id", auth.id).in("brand", enabled)
      .in("status", ["queued", "uploading"]).lte("next_check_at", iso()).order("status", { ascending: false })
      .order("source_published_at").limit(1)),
    data(db.from(CONNECTION).select("upload_hold_until").eq("id", true).single()),
  ]);
  const job = jobs[0];
  if (Date.parse(config.upload_hold_until) > Date.now()) {
    await deferUploads(db, auth.id, config.upload_hold_until, holdReason);
    return 0;
  }
  if (!job) return 0;
  try {
    if (!job.session_url) {
      const count = await db.from(JOBS).select("id", { count: "exact", head: true }).eq("channel_id", auth.id)
        .gte("upload_started_at", iso(Date.now() - 24 * HOUR)).abortSignal(AbortSignal.timeout(10_000));
      if (count.error || !Number.isInteger(count.count)) throw new Error("Upload counter unavailable.");
      const configured = Number(process.env.YOUTUBE_SHORTS_CHANNEL_DAILY_CAP);
      const cap = Number.isInteger(configured) && configured > 0 ? Math.min(configured, 90) : 90;
      if (count.count >= cap) {
        const oldest = await data(db.from(JOBS).select("upload_started_at").eq("channel_id", auth.id)
          .gte("upload_started_at", iso(Date.now() - 24 * HOUR)).order("upload_started_at").limit(1).maybeSingle());
        const until = iso(Math.max(Date.now() + minutes(1), Date.parse(oldest?.upload_started_at || iso()) + 24 * HOUR));
        await lease.save({ upload_hold_until: until });
        await deferUploads(db, auth.id, until, "The configured channel upload cap has been reached.");
        return 0;
      }
      const occupied = await data(db.from(JOBS).select("publish_at").eq("channel_id", auth.id)
        .gte("publish_at", iso()).limit(700));
      const when = publishTime(schedules.get(job.brand), occupied.filter((row) => row.publish_at !== job.publish_at).map((row) => row.publish_at));
      await updateJob(db, job, { publish_at: when, upload_started_at: iso(), status: "uploading" });
    }
    const current = await data(db.from(SCHEDULES).select("enabled,approved_channel_id").eq("brand", job.brand).single());
    if (!current.enabled || current.approved_channel_id !== auth.id) return 0;
    const receipt = await uploadShort(job, auth, {
      persist: (fields) => updateJob(db, job, fields), readAsset: readRetainedAsset,
    });
    await updateJob(db, job, { ...receipt, checked_at: iso(), next_check_at: iso(Date.now() + minutes(15)), deferred_until: null, deferred_reason: null });
    return 0;
  } catch (error) {
    await recordFailure(db, lease, job, error);
    if (error.dailyLimit) await deferUploads(db, auth.id, lease.current.upload_hold_until, holdReason);
    return 1;
  }
}

async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.CRON_SECRET || !secureMatch(req.headers?.authorization, `Bearer ${process.env.CRON_SECRET}`)) {
    return res.status(401).json({ error: "Cron authorisation required" });
  }
  if (!publishingEnabled(process.env)) return res.status(200).json({ ok: true, disabled: true });
  let lease;
  try {
    const db = shortsDb();
    lease = await workerLease(db);
    if (!lease) return res.status(200).json({ ok: true, skipped: true });
    const rows = await data(db.from(SCHEDULES).select("*"));
    const schedules = new Map(rows.map((row) => [row.brand, row]));
    let auth;
    try {
      auth = await verifyYouTube(process.env);
      await lease.save({ ready: true, channel_name: auth.name, checked_at: iso(), last_error: null });
    } catch (error) {
      await lease.save({ ready: false, checked_at: iso(), last_error: error instanceof ShortsError ? error.message : "YouTube authorisation could not be verified." });
      return res.status(503).json({ error: "YouTube authorisation could not be verified." });
    }
    const enabled = rows.filter((row) => row.enabled && row.approved_at && row.approved_channel_id === auth.id).map((row) => row.brand);
    const failures = await monitorDelivery(db, lease, auth);
    const approved = new Map(enabled.map((brand) => [brand, schedules.get(brand)]));
    const queued = enabled.length ? await mirrorPublished(db, approved, auth, lease) : 0;
    const failed = failures + await sendNext(db, lease, auth, schedules, enabled);
    return res.status(failed ? 207 : 200).json({ ok: !failed, queued, failed });
  } catch {
    return res.status(503).json({ error: "YouTube Shorts worker unavailable." });
  } finally {
    await lease?.release().catch(() => {});
  }
}

export default withCronHealth("/api/youtube-shorts-worker", handler);
