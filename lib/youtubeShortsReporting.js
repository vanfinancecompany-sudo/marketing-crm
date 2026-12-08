import { londonDateKey } from "./marketingDailyOperations.js";

export const youtubeReportAllowed = Symbol("youtubeReportAllowed");
const BRANDS = ["vanfinance", "rent2buy"];
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const STATES = ["queued", "uploading", "scheduled", "processing", "published", "deferred", "failed"];

export function validYouTubeReportDate(date, today = londonDateKey()) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today) return false;
  const value = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(+value) && value.toISOString().slice(0, 10) === date;
}

export function summarizeYouTubeReport(date, records) {
  const brands = Object.fromEntries(BRANDS.map((brand) => [brand, {
    counts: { queued: 0, scheduled: 0, processing: 0, published: 0, deferred: 0, failed: 0, overdue: 0 },
    records: [],
  }]));
  for (const record of records || []) {
    if (!Object.hasOwn(brands, record.brand) || !STATES.includes(record.status)) continue;
    const epoch = Date.parse(record.published_at);
    const videoId = VIDEO_ID.test(record.video_id || "") ? record.video_id : null;
    const isPublic = record.status === "published" && videoId && Number.isFinite(epoch) &&
      Number.isFinite(Date.parse(record.confirmed_at)) && londonDateKey(new Date(epoch)) === date;
    if (record.status === "published" && !isPublic) continue;

    const brand = brands[record.brand];
    brand.counts[record.status === "uploading" ? "queued" : record.status] += 1;
    if (record.overdue) brand.counts.overdue += 1;
    brand.records.push({
      id: record.id, title: record.title, status: record.status, overdue: record.overdue,
      dueAt: record.publish_at, publishedAt: isPublic ? record.published_at : null,
      reason: record.reason, deferredUntil: record.deferred_until,
      url: videoId ? isPublic ? `https://www.youtube.com/shorts/${videoId}`
        : `https://studio.youtube.com/video/${videoId}/edit` : null,
    });
  }
  return { date, brands };
}

export async function readYouTubeReport(db, date, channel) {
  if (!CHANNEL_ID.test(channel || "")) return { date, unavailable: "YouTube reporting is not configured." };
  const rows = [];
  const size = 500;
  for (let start = 0; ; start += size) {
    const result = await db.rpc("youtube_shorts_daily_report", { report_day: date, expected_channel: channel })
      .range(start, start + size - 1).abortSignal(AbortSignal.timeout(8000));
    if (result.error || !Array.isArray(result.data)) {
      return { date, unavailable: "Stored YouTube reporting is currently unavailable." };
    }
    rows.push(...result.data);
    if (result.data.length < size) break;
  }
  return summarizeYouTubeReport(date, rows);
}
