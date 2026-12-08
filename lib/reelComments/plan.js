// Facebook Reel first comments: pure planning logic (no I/O).
//
// After Buffer confirms a Reel was published, the worker posts one comment from the brand's own
// Facebook Page linking to the vehicle's listing with UTM tracking. Every rule that decides what
// may be posted lives here so it can be tested without Facebook, Composio or Supabase.
import { normalizeBufferRegistration } from "../bufferPublishStatus.js";

export const BRANDS = Object.freeze({
  rent2buy: Object.freeze({
    brand: "rent2buy",
    label: "Rent2Buy",
    pageId: "344621956647239",
    pageName: "RENT to BUY VANS",
    activityType: "rent2buy_reel",
    origin: "https://www.rent2buyvans.co.uk",
    hosts: ["rent2buyvans.co.uk", "www.rent2buyvans.co.uk"],
    utmBrand: "rent2buy",
    copy: "Interested in this van? View full details, pricing and apply online:",
  }),
  vanfinance: Object.freeze({
    brand: "vanfinance",
    label: "Van Finance Company",
    pageId: "341614249262601",
    pageName: "Van Finance Company",
    activityType: "van_finance_reel",
    origin: "https://www.vanfinancecompany.co.uk",
    hosts: ["vanfinancecompany.co.uk", "www.vanfinancecompany.co.uk"],
    utmBrand: "vanfinance",
    copy: "View this van, explore finance options and apply online:",
  }),
});

export const BRAND_KEYS = Object.freeze(Object.keys(BRANDS));

export function brandForActivityType(activityType) {
  return BRAND_KEYS.find((key) => BRANDS[key].activityType === activityType) || "";
}

// Free Composio Hobby allowance: 1,000 proxy executions a month, and Hobby stops at its cap.
// The worker keeps a margin below it and counts every attempt, including failed ones, over a
// rolling 31-day window so a Composio billing month can never exceed the hard cap.
export const QUOTA = Object.freeze({
  providerMonthlyAllowance: 1000,
  hardMonthlyCap: 900,
  historyStopsAt: 600,
  warnAt: 700,
  dailyCap: 40,
  perRunCap: 3,
  windowDays: 31,
});

export const LIMITS = Object.freeze({
  maxOpsPerBatch: 50,
  maxWritesPerBrandPerRun: 5,
  historyTargetPerBrand: 30,
  historyLookbackDays: 60,
  newLookbackHours: 72,
  matchToleranceMs: 3 * 60 * 60 * 1000,
  commentReads: 5,
  maxResolveAttempts: 3,
  maxListingAttempts: 2,
  maxTransientAttempts: 5,
  maxUncertainReconciles: 3,
  blockedRecheckMs: 6 * 60 * 60 * 1000,
  retryDelayMs: 90 * 60 * 1000,
  leaseMs: 4 * 60 * 1000,
  maxReelIndex: 99,
});

export function monthlyCap(environment = process.env) {
  const configured = Number(environment.FACEBOOK_REEL_COMMENTS_MONTHLY_CAP);
  // The environment may lower the cap, never raise it above the hard limit.
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, QUOTA.hardMonthlyCap) : QUOTA.hardMonthlyCap;
}

export function quotaDecision({ used31d = 0, usedToday = 0, usedThisRun = 0, cap = QUOTA.hardMonthlyCap, purpose = "read", history = false }) {
  // A wrongly attributed comment can always be removed in the run that found it, even after the
  // run's normal calls (read, follow-up check, write); the daily and monthly caps still apply.
  if (usedThisRun >= QUOTA.perRunCap && purpose !== "delete") return { allowed: false, reason: "run_cap" };
  if (usedToday >= QUOTA.dailyCap) return { allowed: false, reason: "daily_cap" };
  if (used31d >= cap) return { allowed: false, reason: "monthly_cap" };
  // Deleting a wrongly attributed comment is always allowed while any allowance remains.
  if (purpose === "delete") return { allowed: true, reason: "" };
  if (history && used31d >= Math.min(QUOTA.historyStopsAt, cap)) return { allowed: false, reason: "history_reserve" };
  return { allowed: true, reason: "" };
}

/**
 * A same-run follow-up read is only worth making if the write after it is still affordable: the
 * read must pass now and the write must pass on the counts the read leaves behind (run, daily,
 * monthly and history reserve). Otherwise the follow-up could use the last call and deliver nothing.
 */
export function followUpAffordable({ used31d = 0, usedToday = 0, usedThisRun = 0, cap = QUOTA.hardMonthlyCap, history = false }) {
  const read = quotaDecision({ used31d, usedToday, usedThisRun, cap, purpose: "read", history });
  if (!read.allowed) return { allowed: false, reason: read.reason };
  const write = quotaDecision({ used31d: used31d + 1, usedToday: usedToday + 1, usedThisRun: usedThisRun + 1, cap, purpose: "write", history });
  return write.allowed ? { allowed: true, reason: "" } : { allowed: false, reason: `no_write_after_follow_up:${write.reason}` };
}

export function quotaState(used31d, cap = QUOTA.hardMonthlyCap) {
  if (used31d >= cap) return "critical";
  if (used31d >= Math.min(QUOTA.warnAt, cap)) return "warning";
  return "healthy";
}

export function normaliseRegistration(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** The vehicle's own listing (no tracking), or "" when no safe direct listing exists. */
export function listingBaseUrl(brandKey, registration, stockWebLink = "") {
  const brand = BRANDS[brandKey];
  const reg = normaliseRegistration(registration).toLowerCase();
  if (!brand || reg.length < 2) return "";
  if (brandKey === "rent2buy") {
    try {
      const url = new URL(String(stockWebLink || ""), brand.origin);
      if (brand.hosts.includes(url.hostname) && /^\/van-pages\/[a-z0-9-]+\/?$/i.test(url.pathname)) {
        return brand.origin + url.pathname.replace(/\/$/, "").toLowerCase();
      }
    } catch {
      // Fall through to the registration slug.
    }
    return `${brand.origin}/van-pages/${reg}`;
  }
  return `${brand.origin}/vans/${reg}`;
}

export function trackedListingUrl(brandKey, baseUrl, videoId) {
  const brand = BRANDS[brandKey];
  if (!brand || !baseUrl || !/^\d+$/.test(String(videoId || ""))) return "";
  const url = new URL(baseUrl);
  url.search = "";
  url.searchParams.set("utm_source", "facebook");
  url.searchParams.set("utm_medium", "organic_social");
  url.searchParams.set("utm_campaign", "reel_first_comment");
  url.searchParams.set("utm_content", `${brand.utmBrand}_${videoId}`);
  return url.toString();
}

export function commentMessage(brandKey, trackedUrl) {
  const brand = BRANDS[brandKey];
  if (!brand || !trackedUrl) return "";
  return `${brand.copy} ${trackedUrl}`;
}

/**
 * Index window to read in the Page's Reels list for a task. Reels are listed newest first, so
 * a Reel's position is roughly the number of the brand's Reels Buffer confirmed after it. The
 * window widens on each unsuccessful attempt to absorb Reels uploaded outside Buffer.
 */
export function reelIndexWindow(laterReelCount, attempts = 0) {
  const centre = Math.max(0, Number(laterReelCount) || 0);
  const start = Math.max(0, centre - 1 - attempts);
  const end = Math.min(LIMITS.maxReelIndex, centre + 2 + attempts * 2);
  const indices = [];
  for (let i = start; i <= end; i += 1) indices.push(i);
  return indices;
}

export function reelRegistration(description) {
  return normaliseRegistration(normalizeBufferRegistration(description));
}

/**
 * Picks the Reel for each task: owned by the brand's Page, published, carrying the task's
 * registration and created within the tolerance of Buffer's sent time. Closest time wins and a
 * Reel can belong to only one task.
 */
export function matchTasksToReels(tasks, reels, pageId, { taken = new Set() } = {}) {
  const used = new Set(taken);
  const matches = new Map();
  const ordered = [...tasks].sort((a, b) => Date.parse(b.sent_at) - Date.parse(a.sent_at));
  for (const task of ordered) {
    const sentMs = Date.parse(task.sent_at);
    let best = null;
    for (const reel of reels) {
      if (!reel?.id || used.has(String(reel.id))) continue;
      if (String(reel.from?.id || "") !== String(pageId)) continue;
      if (reel.published === false) continue;
      if (reelRegistration(reel.description) !== normaliseRegistration(task.registration)) continue;
      const delta = Math.abs(Date.parse(reel.created_time) - sentMs);
      if (!Number.isFinite(delta) || delta > LIMITS.matchToleranceMs) continue;
      if (!best || delta < best.delta) best = { reel, delta };
    }
    if (best) {
      used.add(String(best.reel.id));
      matches.set(task.id, best.reel);
    }
  }
  return matches;
}

function listingPathFor(brandKey, href) {
  const brand = BRANDS[brandKey];
  try {
    const url = new URL(href);
    if (!brand.hosts.includes(url.hostname.toLowerCase())) return null;
    return url.pathname.replace(/\/$/, "").toLowerCase() || "/";
  } catch {
    return null;
  }
}

/** Equivalent listing paths for a registration on each brand's website, tracking removed. */
export function equivalentListingPaths(brandKey, registration, baseUrl = "") {
  const reg = normaliseRegistration(registration).toLowerCase();
  const paths = new Set();
  if (brandKey === "rent2buy") {
    ["van-pages", "van-page", "guaranteed-rent2buy-vans", "guaranteed-rent2buy-van"].forEach((p) => paths.add(`/${p}/${reg}`));
  } else {
    ["vans", "van-finance"].forEach((p) => paths.add(`/${p}/${reg}`));
  }
  const base = baseUrl ? listingPathFor(brandKey, baseUrl) : null;
  if (base) paths.add(base);
  return paths;
}

/**
 * Reviews the Reel's first top-level comments. The list itself is never returned by Facebook to
 * us (it would carry the Page token in its paging link); the worker reads the first few comments
 * individually, plus one more to learn whether the thread is longer than what was checked.
 */
export function evaluateExistingComments(brandKey, comments, { registration, baseUrl, readLimit = LIMITS.commentReads }) {
  const brand = BRANDS[brandKey];
  const own = (comments || []).filter((c) => String(c?.from?.id || "") === brand.pageId);
  const wanted = equivalentListingPaths(brandKey, registration, baseUrl);
  for (const comment of own) {
    const links = String(comment.message || "").match(/https?:\/\/[^\s)]+/gi) || [];
    if (links.some((href) => wanted.has(listingPathFor(brandKey, href)))) {
      return { verdict: "already_commented", commentId: String(comment.id || "") };
    }
  }
  if ((comments || []).length > readLimit) return { verdict: "crowded" };
  // A Page comment linking elsewhere on the brand's site is still a company link: never add a second one.
  for (const comment of own) {
    const links = String(comment.message || "").match(/https?:\/\/[^\s)]+/gi) || [];
    if (links.some((href) => listingPathFor(brandKey, href) !== null)) return { verdict: "page_link_present", commentId: String(comment.id || "") };
  }
  return { verdict: "clear" };
}

export function classifyGraphError(error) {
  const code = Number(error?.code);
  const subcode = Number(error?.error_subcode);
  if (code === 190 || code === 102 || [458, 459, 460, 463, 467].includes(subcode)) return "auth";
  if (code === 10 || code === 200 || (code >= 200 && code <= 299)) return "permission";
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80001) return "rate_limit";
  if (code === 368) return "blocked_by_facebook";
  if (code === 100 || code === 803) return "invalid";
  if (code === 1 || code === 2) return "transient";
  return "unknown";
}

export function isTerminalStatus(status) {
  return ["posted", "already_commented", "skipped", "needs_review", "failed"].includes(status);
}
