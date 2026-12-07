// Rent2Buy Premium Reel automation: the rules shared by the Buffer worker, the engine API and the
// Agent Health Centre. The worker keeps its own vehicle rotation, slots, cooldowns, queue limits and
// caption; only the video changes. Everything here is off unless the owner has chosen the premium
// renderer AND recorded the activation approval (the £99 + VAT wording confirmation).
//
// Job lifecycle for automation jobs (origin "automation"), as immutable ledger events:
//   rendering → ready → scheduled (handed to Buffer) → published (Buffer reports it sent)
//                     ↘ deleted (stale price/stock, withdrawn, retention)   ↘ handoff_failed

export const RENDERERS = Object.freeze(["legacy", "premium"]);
export const HANDOFF_LINK_GRACE_MS = 3 * 24 * 60 * 60 * 1000; // Buffer fetch window after the slot
export const HANDOFF_LINK_MAX_MS = 14 * 24 * 60 * 60 * 1000;
export const PUBLISHED_KEEP_MS = 3 * 24 * 60 * 60 * 1000; // kept after Buffer reports it sent
export const READY_MAX_AGE_MS = 36 * 60 * 60 * 1000; // a ready Reel older than this is not posted
export const PREPARE_TARGET = 3; // Reels kept rendered ahead of the schedule
export const REVALIDATE_WITHIN_MS = 3 * 60 * 60 * 1000; // live re-check of posts due this soon
export const APPROVAL_PHRASE = "APPROVE_RENT2BUY_PREMIUM_REELS";
export const VFC_APPROVAL_PHRASE = "APPROVE_VFC_PREMIUM_REELS";

/** Each brand's switch in the shared Buffer automation config, and its activation phrase. */
export const AUTOMATION_BRANDS = Object.freeze({
  rent2buy: Object.freeze({ rendererKey: "rent2buyReelRenderer", approvedKey: "rent2buyPremiumApproved", phrase: APPROVAL_PHRASE, prepareLock: "automation-prepare" }),
  vanfinance: Object.freeze({ rendererKey: "vanFinanceReelRenderer", approvedKey: "vanFinancePremiumApproved", phrase: VFC_APPROVAL_PHRASE, prepareLock: "automation-prepare-vanfinance" }),
});

export function automationBrand(value) {
  return value === "vanfinance" ? "vanfinance" : "rent2buy";
}

/** Whether the worker may use the premium renderer for a brand, and why not if not. */
export function premiumAutomationGate(config = {}, brand = "rent2buy") {
  const keys = AUTOMATION_BRANDS[automationBrand(brand)];
  if (config?.[keys.rendererKey] !== "premium") return { premium: false, reason: "legacy_selected" };
  if (config?.[keys.approvedKey] !== true) return { premium: false, reason: "activation_not_approved" };
  return { premium: true, reason: "premium_selected" };
}

export function isAutomationJob(job) {
  return job?.origin === "automation";
}

/** Ready automation Reels that may still be handed to Buffer, best rotation rank first. */
export function usableReadyJobs(jobs, { candidates = [], excluded = [], now = Date.now() } = {}) {
  const rank = new Map(candidates.map((reg, index) => [reg, index]));
  const skip = new Set(excluded);
  return (jobs || [])
    .filter((job) => isAutomationJob(job) && job.status === "ready" && job.output?.blobUrl)
    .filter((job) => !skip.has(job.registration) && (!candidates.length || rank.has(job.registration)))
    .filter((job) => now - new Date(job.finishedAt || job.startedAt || 0).getTime() < READY_MAX_AGE_MS)
    .sort((a, b) => (rank.get(a.registration) ?? 1e9) - (rank.get(b.registration) ?? 1e9));
}

/**
 * What to do with each scheduled automation job given Buffer's current posts:
 * published, failed, withdraw (needs a live re-check), expire (media no longer needed) or keep.
 */
export function classifyScheduledJobs(jobs, posts, now = Date.now()) {
  const byId = new Map((posts || []).map((post) => [String(post?.id || ""), post]));
  const out = { published: [], failed: [], recheck: [], expire: [], purge: [] };
  for (const job of jobs || []) {
    if (!isAutomationJob(job)) continue;
    if (job.status === "published") {
      if (job.output?.blobUrl && now - new Date(job.publishedAt || job.at || 0).getTime() > PUBLISHED_KEEP_MS) out.purge.push(job);
      continue;
    }
    if (job.status !== "scheduled") continue;
    const dueAt = new Date(job.handoff?.dueAt || 0).getTime();
    const post = byId.get(String(job.handoff?.bufferPostId || ""));
    const status = String(post?.status || "").toLowerCase();
    if (status === "sent") out.published.push({ job, post });
    else if (status === "error") out.failed.push({ job, post });
    else if (dueAt && now > dueAt + HANDOFF_LINK_GRACE_MS) out.expire.push(job);
    else if (post && ["scheduled", "draft"].includes(status) && dueAt > now && dueAt - now <= REVALIDATE_WITHIN_MS) out.recheck.push({ job, post });
  }
  return out;
}

/** Counts for the Agent Health Centre and the workspace. */
export function automationStats(jobs, now = Date.now()) {
  const day = 24 * 60 * 60 * 1000;
  const recent = (jobs || []).filter((job) => isAutomationJob(job) && now - new Date(job.at || job.startedAt || 0).getTime() < 7 * day);
  const within24 = (job) => now - new Date(job.at || job.startedAt || 0).getTime() < day;
  const count = (predicate) => recent.filter(predicate).length;
  const renders = recent.filter((job) => job.processingMs && job.output);
  const storedBytes = (jobs || []).filter((job) => job.output?.blobUrl).reduce((sum, job) => sum + (job.output?.sizeBytes || 0), 0);
  return {
    rendered24h: count((job) => within24(job) && Boolean(job.output) && job.status !== "failed"),
    failed24h: count((job) => within24(job) && job.status === "failed"),
    ready: count((job) => job.status === "ready" && Boolean(job.output?.blobUrl)),
    scheduled: count((job) => job.status === "scheduled"),
    published24h: count((job) => within24(job) && job.status === "published"),
    handoffFailures24h: count((job) => within24(job) && (job.status === "handoff_failed" || Boolean(job.lastHandoffError))),
    validationFailures24h: count((job) => within24(job) && (job.status === "needs_review" || ["stale_price_or_stock", "withdrawn_price_or_stock"].includes(job.deletedReason))),
    needsReview: count((job) => job.status === "needs_review"),
    averageRenderSeconds: renders.length ? Math.round(renders.reduce((sum, job) => sum + job.processingMs, 0) / renders.length / 100) / 10 : null,
    storedMegabytes: Math.round(storedBytes / 1e5) / 10,
  };
}
