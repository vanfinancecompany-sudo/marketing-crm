import { BRANDS, publishingEnabled } from "./youtubeShorts.js";
import { CONNECTION, data, JOBS, SCHEDULES } from "./youtubeShortsStore.js";

export async function youtubeShortsHealthRows(item, db, environment) {
  const [connection, schedules] = await Promise.all([
    data(db.from(CONNECTION).select("ready,channel_name,checked_at,last_error,asset_evidence,upload_hold_until").eq("id", true).single()),
    data(db.from(SCHEDULES).select("brand,enabled,start_hour,end_hour,approved_channel_id")),
  ]);
  const category = "YouTube Shorts";
  const href = "/youtube-shorts";
  const rows = [item("youtube-shorts:connection", "Shared YouTube channel", category,
    connection.ready ? "healthy" : connection.checked_at ? "warning" : "unverified",
    connection.last_error || connection.channel_name || "Run the read-only credential and asset check.", { lastAt: connection.checked_at, href })];
  if (Date.parse(connection.upload_hold_until) > Date.now()) {
    rows.push(item("youtube-shorts:quota", "Shared channel upload hold", category, "warning",
      `New uploads deferred until ${connection.upload_hold_until} UTC following a YouTube limit.`, { href }));
  }
  for (const schedule of schedules) {
    const query = () => db.from(JOBS);
    const brand = schedule.brand;
    const now = new Date().toISOString();
    const statuses = ["queued", "uploading", "processing", "scheduled", "attention", "failed"];
    const counts = Promise.all(statuses.map(async (status) => {
      const result = await query().select("id", { count: "exact", head: true }).eq("brand", brand).eq("status", status)
        .abortSignal(AbortSignal.timeout(8000));
      if (result.error) throw new Error("Shorts counts unavailable");
      return result.count;
    }));
    const [totals, next, latest, issue, overdue] = await Promise.all([
      counts,
      data(query().select("publish_at").eq("brand", brand).in("status", ["uploading", "processing", "scheduled"])
        .gte("publish_at", new Date().toISOString()).order("publish_at").limit(1).maybeSingle()),
      data(query().select("video_id,confirmed_at").eq("brand", brand).eq("status", "published")
        .order("confirmed_at", { ascending: false }).limit(1).maybeSingle()),
      data(query().select("last_error").eq("brand", brand).in("status", ["attention", "failed"])
        .order("next_check_at", { ascending: false }).limit(1).maybeSingle()),
      query().select("id", { count: "exact", head: true }).eq("brand", brand).in("status", ["queued", "uploading", "processing", "scheduled"])
        .or(`publish_at.lte.${now},and(status.in.(queued,uploading),queue_deadline_at.lte.${now})`).abortSignal(AbortSignal.timeout(8000)),
    ]);
    if (overdue.error) throw new Error("Overdue Shorts count unavailable");
    const [queued, uploading, processing, scheduled, attention, failed] = totals;
    const enabled = publishingEnabled(environment) && schedule.enabled && schedule.approved_channel_id === environment.YOUTUBE_CHANNEL_ID;
    const evidence = connection.asset_evidence?.[brand];
    const state = attention || failed || overdue.count || evidence?.accessible === false ? "warning" : !enabled ? "disabled" : latest ? "healthy" : "idle";
    const detail = [
      enabled ? `${String(schedule.start_hour).padStart(2, "0")}:00–${String(schedule.end_hour).padStart(2, "0")}:00 London` : "Automatic uploads paused",
      `${queued} queued, ${uploading} uploading, ${processing} processing, ${scheduled} scheduled`,
      overdue.count > 0 && `${overdue.count} videos past their deadline`,
      next?.publish_at && `Next: ${next.publish_at}`,
      issue?.last_error || (evidence?.accessible === false && evidence.reason),
    ].filter(Boolean).join(". ");
    rows.push(item(`youtube-shorts:${brand}`, BRANDS[brand].name, category, state, detail, { lastAt: latest?.confirmed_at, href }));
    if (/^[A-Za-z0-9_-]{11}$/.test(latest?.video_id || "")) {
      rows.push(item(`youtube-shorts:${brand}:published`, `${BRANDS[brand].name} last confirmed Short`, category, "healthy",
        "YouTube confirmed processing and public visibility.", { lastAt: latest.confirmed_at, href: `https://www.youtube.com/shorts/${latest.video_id}` }));
    }
  }
  return rows;
}
