import { bufferAutomationSlots, DEFAULT_BUFFER_AUTOMATION_CONFIG } from "./bufferAutomation.js";
import { alignBufferAutomationConfigToDailyTargets, loadContentOperationsTargets } from "./bufferAutomationConfig.js";
import { countFacebookReelsByDate, londonDateKey, londonDateRange } from "./marketingDailyOperations.js";

const CHANNELS = [
  ["van_finance_reel", "Van Finance Facebook Reels", "vanFinance", 0],
  ["rent2buy_reel", "Rent2Buy Facebook Reels", "rent2buy", 0],
  ["van_finance_instagram_reel", "Van Finance Instagram Reels", "vanFinance", 10],
];
const RECEIPT_GRACE_MS = 60 * 60 * 1000;

export function reelPublishingProgress(events, targets, now) {
  const dateKey = londonDateKey(now);
  const facebookCounts = countFacebookReelsByDate(events).get(dateKey) || {};
  const instagramPosts = new Set(events.flatMap((event) => {
    if (event.activity_type !== "van_finance_instagram_reel" || event.source !== "buffer_publish" ||
        event.metadata?.buffer_status !== "sent" || event.metadata?.media_kind !== "video") return [];
    const publishedAt = new Date(event.metadata.sent_at || event.occurred_at);
    if (!Number.isFinite(+publishedAt) || londonDateKey(publishedAt) !== dateKey) return [];
    const id = String(event.metadata.buffer_post_id || String(event.source_id || "").match(/^buffer:(.+)$/)?.[1] || "").trim();
    return id ? [id] : [];
  }));
  const config = alignBufferAutomationConfigToDailyTargets(DEFAULT_BUFFER_AUTOMATION_CONFIG, targets);
  return CHANNELS.map(([key, label, product, mirrorMinutes]) => {
    const target = targets.off_day ? 0 : Number(targets[key] || 0);
    const confirmed = mirrorMinutes ? instagramPosts.size : facebookCounts[key] || 0;
    const slots = bufferAutomationSlots(config, product, dateKey).filter(({ mediaKind }) => mediaKind === "video");
    const elapsed = slots.filter(({ dueAt }) => Number(now) >= Date.parse(dueAt) + mirrorMinutes * 60_000 + RECEIPT_GRACE_MS).length;
    const expected = slots.length ? Math.floor(target * elapsed / slots.length) : 0;
    return { key, label, target, confirmed, expected, state: target === 0 || expected === 0 && !confirmed
      ? "idle" : confirmed < expected ? (expected === target ? "critical" : "warning") : "healthy" };
  });
}

export async function reelPublishingHealthRows(item, db, now) {
  const date = londonDateKey(now);
  const { start, end } = londonDateRange(date);
  const [targets, result] = await Promise.all([
    loadContentOperationsTargets(date, db),
    db.from("marketing_daily_activity_events").select("activity_type,source,source_id,metadata,occurred_at")
      .eq("source", "buffer_publish").in("activity_type", CHANNELS.map(([key]) => key))
      .gte("occurred_at", start).lt("occurred_at", end),
  ]);
  if (result.error) throw result.error;
  return reelPublishingProgress(result.data || [], targets, now).map(({ key, label, target, confirmed, expected, state }) =>
    item("reel-publishing:" + key, label, "Reel publishing", state,
      confirmed + " of " + target + " confirmed today. " + expected + " due by now, with one hour allowed for Buffer receipts.",
      { href: "/", source: "CRM Buffer publication receipts" }));
}
