import { bufferAutomationSlots } from "./bufferAutomation.js";
import { alignBufferAutomationConfigToDailyTargets, loadBufferAutomationConfig, loadContentOperationsTargets } from "./bufferAutomationConfig.js";
import { loadBufferStatusSnapshot } from "./bufferRuntimeGuard.js";
import { countFacebookReelsByDate, londonDateKey, londonDateRange } from "./marketingDailyOperations.js";

const CHANNELS = [
  ["van_finance_reel", "Van Finance Facebook Reels", "vanFinance", 0],
  ["rent2buy_reel", "Rent2Buy Facebook Reels", "rent2buy", 0],
  ["van_finance_instagram_reel", "Van Finance Instagram Reels", "vanFinance", 10],
];
const RECEIPT_GRACE_MS = 60 * 60 * 1000;

const UK_TIME = new Intl.DateTimeFormat("en-GB", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/London" });

export function reelSyncEvidence(receipt, snapshot) {
  const times = [receipt?.last_success_at, snapshot?.checked_at].map((time) => Date.parse(time)).filter(Number.isFinite);
  const lastSuccess = times.length ? new Date(Math.max(...times)) : null;
  const receiptIsLater = Date.parse(receipt?.completed_at) >= (lastSuccess?.getTime() ?? 0);
  const deferral = receiptIsLater && ["warning", "failed", "disabled"].includes(receipt?.outcome)
    ? receipt.detail || "Buffer receipt refresh is unavailable."
    : null;
  return { lastSuccess, deferral };
}

export function reelPublishingProgress(events, targets, config, now, lastSuccess) {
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
  return CHANNELS.map(([key, label, product, mirrorMinutes]) => {
    const enabled = config.enabled && dateKey >= config.startDate && !targets.off_day;
    const target = enabled ? Number(targets[key] || 0) : 0;
    const confirmed = mirrorMinutes ? instagramPosts.size : facebookCounts[key] || 0;
    const deadlines = bufferAutomationSlots(config, product, dateKey).filter(({ mediaKind }) => mediaKind === "video")
      .map(({ dueAt }) => Date.parse(dueAt) + mirrorMinutes * 60_000 + RECEIPT_GRACE_MS);
    const expectedAt = (time) => {
      const elapsed = deadlines.filter((deadline) => deadline <= time).length;
      return mirrorMinutes && deadlines.length ? Math.floor(target * elapsed / deadlines.length) : Math.min(elapsed, target);
    };
    const expected = expectedAt(+now);
    const covered = lastSuccess ? expectedAt(Math.min(+now, +lastSuccess)) : 0;
    const outcome = !target || !expected && !confirmed ? "idle"
      : confirmed < covered ? "shortfall" : confirmed < expected ? "receipts_delayed" : "on_track";
    const state = { idle: "idle", shortfall: covered === target ? "critical" : "warning", receipts_delayed: "warning", on_track: "healthy" }[outcome];
    return { key, label, target, confirmed, expected, covered, outcome, state };
  });
}

export async function reelPublishingHealthRows(item, db, now) {
  const date = londonDateKey(now);
  const { start, end } = londonDateRange(date);
  const [targets, storedConfig, result, sync, snapshot] = await Promise.all([
    loadContentOperationsTargets(date, db),
    loadBufferAutomationConfig({ useDailyTargets: false, strictStoredConfig: true }),
    db.from("marketing_daily_activity_events").select("activity_type,source,source_id,metadata,occurred_at")
      .eq("source", "buffer_publish").in("activity_type", CHANNELS.map(([key]) => key))
      .gte("occurred_at", start).lt("occurred_at", end),
    db.from("crm_worker_health").select("completed_at,last_success_at,outcome,detail")
      .eq("worker_key", "/api/buffer-publish-status").maybeSingle(),
    loadBufferStatusSnapshot({ force: true }),
  ]);
  if (result.error) throw result.error;
  if (sync.error) throw sync.error;
  const config = alignBufferAutomationConfigToDailyTargets(storedConfig, targets);
  const { lastSuccess, deferral } = reelSyncEvidence(sync.data, snapshot);
  const syncDetail = lastSuccess ? "Last successful Buffer sync " + UK_TIME.format(lastSuccess) + " UK time."
    : "No successful Buffer sync recorded.";
  return reelPublishingProgress(result.data || [], targets, config, now, lastSuccess)
    .map(({ key, label, target, confirmed, expected, covered, state, outcome }) => {
      const detail = confirmed + " of " + target + " confirmed today. " + expected + " due after the one-hour receipt window.";
      const finding = outcome === "shortfall" ? "Publishing shortfall as of the last successful sync. " + covered + " due by that sync."
        : outcome === "receipts_delayed" ? "Buffer receipts are delayed. Publishing for the latest slots is unverified." : "";
      const pending = outcome === "shortfall" && expected > covered
        ? (expected - covered) + " later slots are awaiting reconciliation." : "";
      return item("reel-publishing:" + key, label, "Reel publishing", state,
        [detail, finding, pending, syncDetail, deferral].filter(Boolean).join(" "),
        { lastAt: lastSuccess?.toISOString(), href: "/", source: "CRM Buffer publication receipts" });
    });
}
