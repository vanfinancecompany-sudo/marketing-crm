// Central website traffic reporting (ANALYTICS_RECOVERY_HANDOVER.md section 9).
//
// One server module owns: the site map, collection coverage, window arithmetic, the Vercel Web
// Analytics adapter, the bot measures and the metric contract. Every CRM consumer (Website
// Analytics page, business report, dashboard panel, Muse connector and the Main CRM headline
// proxy) reads this contract; no consumer recalculates traffic or holds the Vercel credential.
//
// Rules
//  - Vercel Web Analytics is the primary source for aggregate page views and estimated visitors
//    (per site, reversible: WEBSITE_TRAFFIC_PRIMARY_SOURCE, see primarySourceFor()).
//  - Unavailable data is null with a status and reason, never zero. A zero is shown only for a
//    covered, successfully measured window.
//  - Windows before the evidenced collection start are "outside_coverage" (the API returns 0 for
//    days before collection; that is not a measured zero).
//  - The Visits count endpoint only honours whole UTC days (a sub-day window silently returns 0),
//    so every window is a whole number of UTC days. London days equal UTC days in winter; in
//    British Summer Time the window is labelled UTC and London alignment is reported false.
//  - Estimated visitors are never added across sites or across separate windows.
//  - Bot requests and suspected automated sessions are separate measures, never subtracted from
//    or added to visitor traffic.
//  - No visitor IDs, applicant data, ad identifiers, full URLs or raw rows leave this module.

export const TRAFFIC_DEFINITION_VERSION = "website-traffic-v2";
export const TRAFFIC_COUNTRY_CODE = "GB";
export const VERCEL_PROVIDER = "vercel_web_analytics";
const VERCEL_COUNTRY_FILTER = `country eq '${TRAFFIC_COUNTRY_CODE}'`;
const VERCEL_API = "https://api.vercel.com";
const DEFAULT_TEAM_ID = "team_ksTUIV4nIPrPWebC9HWE2vND";
const DAY_MS = 86400000;
const VALIDATION_DAYS = 14; // handover section 10: Production validation period after collection starts
const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;

// Collection start = the first verified Production page view after the 2 December rollout
// (handover section 14). Earlier provider zeros are not measurements.
export const TRAFFIC_SITES = Object.freeze({
  vanFinance: Object.freeze({
    key: "vanFinance",
    label: "Van Finance Company",
    host: "www.vanfinancecompany.co.uk",
    vercelProjectId: "prj_BMEBuOXn6ECEHEULyA9abHF8KSeg",
    tokenEnv: "VERCEL_WEB_ANALYTICS_VFC_TOKEN",
    coverageStart: "2026-12-02T08:35:09.000Z",
    siteOrigin: "https://www.vanfinancecompany.co.uk",
  }),
  rent2buy: Object.freeze({
    key: "rent2buy",
    label: "Rent2Buy Vans",
    host: "www.rent2buyvans.co.uk",
    vercelProjectId: "prj_YtlFsSipFTvayzVhGyOxVVljAAzs",
    tokenEnv: "VERCEL_WEB_ANALYTICS_R2B_TOKEN",
    coverageStart: "2026-12-02T08:35:18.000Z",
    siteOrigin: "https://www.rent2buyvans.co.uk",
  }),
});

export const STATUSES = Object.freeze(["available", "provisional", "stale", "unavailable", "outside_coverage"]);

// ---------- configuration ----------

// WEBSITE_TRAFFIC_PRIMARY_SOURCE: "vercel" (default), "ga4", or per site,
// e.g. "vanFinance=vercel,rent2buy=ga4". Rollback = set "ga4" and redeploy (or Instant Rollback).
export function primarySourceFor(siteKey, env = process.env) {
  const raw = String(env?.WEBSITE_TRAFFIC_PRIMARY_SOURCE || "").trim().toLowerCase();
  if (!raw) return "vercel";
  const valid = (value) => (value === "ga4" || value === "vercel" ? value : null);
  if (!raw.includes("=")) return valid(raw) || "vercel";
  for (const part of raw.split(/[,;]/)) {
    const [key, value] = part.split("=").map((item) => item.trim());
    if (key === siteKey.toLowerCase()) return valid(value) || "vercel";
  }
  return "vercel";
}

export function coverageStartFor(site, env = process.env) {
  const override = String(env?.[`WEBSITE_TRAFFIC_COVERAGE_START_${site.key.toUpperCase()}`] || "").trim();
  const parsed = Date.parse(override);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : site.coverageStart;
}

// Each website has its own project-scoped token (VERCEL_WEB_ANALYTICS_VFC_TOKEN,
// VERCEL_WEB_ANALYTICS_R2B_TOKEN). A shared VERCEL_WEB_ANALYTICS_TOKEN is only a fallback.
// Tokens are read server-side and never returned to callers; only the variable name is reported.
export function vercelConfigFor(site, env = process.env) {
  const own = String(env?.[site.tokenEnv] || "").trim();
  const shared = String(env?.VERCEL_WEB_ANALYTICS_TOKEN || "").trim();
  const token = own || shared;
  const teamId = String(env?.VERCEL_WEB_ANALYTICS_TEAM_ID || DEFAULT_TEAM_ID).trim();
  return { token, teamId, configured: Boolean(token && teamId), tokenVariable: own ? site.tokenEnv : shared ? "VERCEL_WEB_ANALYTICS_TOKEN" : null };
}

// ---------- dates ----------

function londonParts(date) {
  return Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).map((part) => [part.type, part.value]));
}

export function londonDateKey(date) {
  const p = londonParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

export function shiftDateKey(key, days) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days, 12)).toISOString().slice(0, 10);
}

function utcMidnight(key) {
  return new Date(`${key}T00:00:00.000Z`);
}

// True when every London midnight inside [startKey, endKey] is a UTC midnight (GMT, not BST).
export function londonAligned(startKey, endExclusiveKey) {
  for (let key = startKey; key <= endExclusiveKey; key = shiftDateKey(key, 1)) {
    const offset = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", timeZoneName: "shortOffset" })
      .formatToParts(utcMidnight(key)).find((part) => part.type === "timeZoneName")?.value || "GMT";
    // Runtimes report winter as "GMT" or "GMT+0"; anything else (e.g. "GMT+1") is BST.
    if (!/^GMT(?:[+-]0+(?::?00)?)?$/.test(offset)) return false;
  }
  return true;
}

// Reporting windows, keyed by London calendar date and measured as whole UTC days.
export function trafficWindows(now = new Date()) {
  const today = londonDateKey(now);
  const make = (startKey, endExclusiveKey, partial = false) => ({
    startDate: startKey,
    endExclusive: endExclusiveKey,
    windowStart: utcMidnight(startKey).toISOString(),
    windowEndExclusive: utcMidnight(endExclusiveKey).toISOString(),
    partial,
  });
  return {
    today: make(today, shiftDateKey(today, 1), true),
    yesterday: make(shiftDateKey(today, -1), today),
    sevenDays: make(shiftDateKey(today, -7), today),
    previousSevenDays: make(shiftDateKey(today, -14), shiftDateKey(today, -7)),
    twentyEightDays: make(shiftDateKey(today, -28), today),
    previousTwentyEightDays: make(shiftDateKey(today, -56), shiftDateKey(today, -28)),
  };
}

// ---------- status ----------

// Status for a Vercel window, before any fetch outcome is applied.
export function windowCoverage(window, coverageStart, now = new Date()) {
  const start = Date.parse(window.windowStart);
  const end = Date.parse(window.windowEndExclusive);
  const covered = Date.parse(coverageStart);
  const validationEnds = covered + VALIDATION_DAYS * DAY_MS;
  if (end <= covered) return { status: "outside_coverage", coverageStatus: "before_coverage", reason: "BEFORE_COLLECTION_START" };
  if (start < covered) return { status: "provisional", coverageStatus: "partial", reason: "PARTIAL_COVERAGE" };
  if (end > now.getTime()) return { status: "provisional", coverageStatus: "covered", reason: "INCOMPLETE_DAY" };
  if (end <= validationEnds) return { status: "provisional", coverageStatus: "covered", reason: "VALIDATION_PERIOD" };
  return { status: "available", coverageStatus: "covered", reason: null };
}

export function makeMetric({ metricId, site, provider = VERCEL_PROVIDER, unit, value = null, window, status, coverageStatus = null, coverageStart = null, reason = null, observedAt = null, fetchedAt = null, timeZone = "UTC", aligned = null, label = "" }) {
  const numeric = value === null || value === undefined ? null : Number(value);
  const safe = Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
  const keepValue = status === "available" || status === "provisional" || status === "stale";
  return {
    metricId,
    siteKey: site.key,
    provider,
    label,
    unit,
    definitionVersion: TRAFFIC_DEFINITION_VERSION,
    value: keepValue ? safe : null,
    status: keepValue && safe === null ? "unavailable" : status,
    reason: keepValue && safe === null ? reason || "NO_VALUE" : reason,
    windowStart: window?.windowStart || null,
    windowEndExclusive: window?.windowEndExclusive || null,
    windowTimeZone: timeZone,
    londonAligned: aligned,
    observedAt,
    fetchedAt,
    settledThrough: window && !window.partial ? window.windowEndExclusive : null,
    asOf: fetchedAt,
    coverageStart,
    coverageStatus,
  };
}

// ---------- Vercel adapter ----------

const cache = new Map(); // key -> { at, data }

export function clearTrafficCache() {
  cache.clear();
}

async function vercelGet(path, params, config, fetchImpl) {
  const query = new URLSearchParams({ ...params, teamId: config.teamId, filter: VERCEL_COUNTRY_FILTER });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${VERCEL_API}${path}?${query}`, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`Vercel Web Analytics returned HTTP ${response.status}`);
      error.code = response.status === 429 ? "PROVIDER_RATE_LIMITED" : response.status === 401 || response.status === 403 ? "PROVIDER_AUTH" : "PROVIDER_UNAVAILABLE";
      throw error;
    }
    const payload = await response.json();
    if (!payload || payload.version !== 1 || payload.data == null) {
      const error = new Error("Unexpected Vercel Web Analytics response");
      error.code = "PROVIDER_UNEXPECTED_RESPONSE";
      throw error;
    }
    return payload;
  } catch (error) {
    if (error?.name === "AbortError") { const timeout = new Error("Vercel Web Analytics timed out"); timeout.code = "PROVIDER_TIMEOUT"; throw timeout; }
    if (!error.code) error.code = "PROVIDER_UNAVAILABLE";
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Cached read with last-good fallback: an upstream error never replaces data with nulls or zeros.
async function cachedVercel(cacheKey, loader, nowMs) {
  cacheKey = `${TRAFFIC_DEFINITION_VERSION}|${VERCEL_COUNTRY_FILTER}|${cacheKey}`;
  const hit = cache.get(cacheKey);
  if (hit && nowMs - hit.at < CACHE_TTL_MS) return { data: hit.data, fetchedAt: new Date(hit.at).toISOString(), stale: false };
  try {
    const data = await loader();
    cache.set(cacheKey, { at: nowMs, data });
    return { data, fetchedAt: new Date(nowMs).toISOString(), stale: false };
  } catch (error) {
    if (hit) return { data: hit.data, fetchedAt: new Date(hit.at).toISOString(), stale: true, error };
    throw error;
  }
}

async function vercelCount(site, window, config, fetchImpl, nowMs) {
  return cachedVercel(`count|${site.key}|${window.windowStart}|${window.windowEndExclusive}`, async () => {
    const payload = await vercelGet("/v1/query/web-analytics/visits/count", { projectId: site.vercelProjectId, since: window.windowStart, until: window.windowEndExclusive }, config, fetchImpl);
    const visitors = Number(payload.data.visitors);
    const pageviews = Number(payload.data.pageviews);
    if (!Number.isFinite(visitors) || !Number.isFinite(pageviews)) { const error = new Error("Unexpected count shape"); error.code = "PROVIDER_UNEXPECTED_RESPONSE"; throw error; }
    return { visitors, pageviews };
  }, nowMs);
}

async function vercelAggregate(site, window, by, config, fetchImpl, nowMs) {
  return cachedVercel(`agg|${by}|${site.key}|${window.windowStart}|${window.windowEndExclusive}`, async () => {
    const payload = await vercelGet("/v1/query/web-analytics/visits/aggregate", { projectId: site.vercelProjectId, since: window.windowStart, until: window.windowEndExclusive, by }, config, fetchImpl);
    if (!Array.isArray(payload.data)) { const error = new Error("Unexpected aggregate shape"); error.code = "PROVIDER_UNEXPECTED_RESPONSE"; throw error; }
    return payload.data;
  }, nowMs);
}

function trafficBreakdown(outcome, window, dimension, rowKey) {
  if (!outcome.data) return { status: "unavailable", reason: outcome.error?.code || "PROVIDER_UNAVAILABLE", rows: [] };
  return {
    status: outcome.stale ? "stale" : "provisional",
    reason: outcome.stale ? outcome.error?.code || "PROVIDER_UNAVAILABLE" : "VALIDATION_PERIOD",
    fetchedAt: outcome.fetchedAt,
    windowStart: window.windowStart,
    windowEndExclusive: window.windowEndExclusive,
    rows: outcome.data.map((row) => ({
      [rowKey]: String(row[dimension] || "").slice(0, 120) || null,
      pageViews: Number(row.pageviews),
      estimatedVisitors: Number(row.visitors),
    })).filter((row) => Number.isFinite(row.pageViews) && row[rowKey] !== "Others")
      .sort((a, b) => b.pageViews - a.pageViews).slice(0, 10),
  };
}

function vercelMetrics(site, window, outcome, coverage, coverageStart, aligned) {
  const base = { site, window, coverageStart, coverageStatus: coverage.coverageStatus, timeZone: aligned ? "Europe/London" : "UTC", aligned };
  const fail = (status, reason) => [
    makeMetric({ ...base, metricId: "estimated_public_visitors", unit: "estimated_visitors", label: "UK estimated visitors · Vercel", status, reason }),
    makeMetric({ ...base, metricId: "public_page_views", unit: "page_views", label: "UK page views · Vercel", status, reason }),
  ];
  if (coverage.status === "outside_coverage") return fail("outside_coverage", coverage.reason);
  if (!outcome) return fail("unavailable", "SOURCE_NOT_CONFIGURED");
  if (outcome.error && !outcome.data) return fail("unavailable", outcome.error.code || "PROVIDER_UNAVAILABLE");
  const status = outcome.stale ? "stale" : coverage.status;
  const reason = outcome.stale ? outcome.error?.code || "PROVIDER_UNAVAILABLE" : coverage.reason;
  const shared = { ...base, status, reason, observedAt: outcome.fetchedAt, fetchedAt: outcome.fetchedAt };
  return [
    makeMetric({ ...shared, metricId: "estimated_public_visitors", unit: "estimated_visitors", label: "UK estimated visitors · Vercel", value: outcome.data.visitors }),
    makeMetric({ ...shared, metricId: "public_page_views", unit: "page_views", label: "UK page views · Vercel", value: outcome.data.pageviews }),
  ];
}

// ---------- first-party heuristic (bot-related, separate measure) ----------

async function zeroSignalSessions(supabase, site, window) {
  if (!supabase) return null;
  try {
    const { count, error } = await supabase.from("site_analytics_sessions").select("session_id", { count: "exact", head: true })
      .eq("site_origin", site.siteOrigin).gte("started_at", window.windowStart).lt("started_at", window.windowEndExclusive)
      .eq("page_view_count", 0).eq("meaningful_event_count", 0);
    return !error && Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

// ---------- public loader ----------

const SUMMARY_PERIODS = ["today", "yesterday", "sevenDays", "previousSevenDays", "twentyEightDays", "previousTwentyEightDays"];

export async function loadWebsiteTraffic({ now = new Date(), env = process.env, fetchImpl = globalThis.fetch, supabase = null, periods = SUMMARY_PERIODS } = {}) {
  const nowMs = now.getTime();
  const windows = trafficWindows(now);
  const sites = {};
  for (const site of Object.values(TRAFFIC_SITES)) {
    const config = vercelConfigFor(site, env);
    const coverageStart = coverageStartFor(site, env);
    const coverageDay = londonDateKey(new Date(coverageStart));
    const periodResults = {};
    await Promise.all(periods.map(async (period) => {
      const window = windows[period];
      const coverage = windowCoverage(window, coverageStart, now);
      const aligned = londonAligned(window.startDate, window.endExclusive);
      let outcome = null;
      if (coverage.status !== "outside_coverage" && config.configured) {
        outcome = await vercelCount(site, window, config, fetchImpl, nowMs).catch((error) => ({ error, data: null }));
      }
      const [visitors, pageViews] = vercelMetrics(site, window, outcome, coverage, coverageStart, aligned);
      periodResults[period] = { startDate: window.startDate, endExclusive: window.endExclusive, partial: window.partial, estimatedVisitors: visitors, pageViews };
    }));

    // Trends and breakdowns share the covered window, including today so far.
    const seriesStartKey = coverageDay > shiftDateKey(windows.today.startDate, -27) ? coverageDay : shiftDateKey(windows.today.startDate, -27);
    const seriesWindow = { startDate: seriesStartKey, endExclusive: windows.today.endExclusive, windowStart: utcMidnight(seriesStartKey).toISOString(), windowEndExclusive: windows.today.windowEndExclusive, partial: true };
    let daily = { status: "unavailable", reason: "SOURCE_NOT_CONFIGURED", rows: [] };
    let referrals = { status: "unavailable", reason: "SOURCE_NOT_CONFIGURED", rows: [] };
    let devices = { ...referrals };
    let popularPages = { ...referrals };
    if (config.configured && seriesStartKey < seriesWindow.endExclusive) {
      const [dayOutcome, refOutcome, deviceOutcome, pageOutcome] = await Promise.all(
        ["day", "referrerHostname", "deviceType", "requestPath"].map((dimension) =>
          vercelAggregate(site, seriesWindow, dimension, config, fetchImpl, nowMs).catch((error) => ({ error, data: null }))),
      );
      daily = dayOutcome.data ? {
        status: dayOutcome.stale ? "stale" : "provisional",
        reason: dayOutcome.stale ? dayOutcome.error?.code || "PROVIDER_UNAVAILABLE" : "VALIDATION_PERIOD",
        fetchedAt: dayOutcome.fetchedAt,
        rows: dayOutcome.data.map((row) => {
          const dayKey = String(row.timestamp || "").slice(0, 10);
          const dayWindow = { windowStart: `${dayKey}T00:00:00.000Z`, windowEndExclusive: utcMidnight(shiftDateKey(dayKey, 1)).toISOString() };
          const coverage = windowCoverage(dayWindow, coverageStart, now);
          const measured = coverage.status !== "outside_coverage";
          return { date: dayKey, estimatedVisitors: measured ? Number(row.visitors) : null, pageViews: measured ? Number(row.pageviews) : null, status: measured ? coverage.status : "outside_coverage", reason: coverage.reason };
        }).filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && row.date >= seriesStartKey && row.date < windows.today.endExclusive),
      } : { status: "unavailable", reason: dayOutcome.error?.code || "PROVIDER_UNAVAILABLE", rows: [] };
      referrals = trafficBreakdown(refOutcome, seriesWindow, "referrerHostname", "referrerHost");
      devices = trafficBreakdown(deviceOutcome, seriesWindow, "deviceType", "deviceType");
      popularPages = trafficBreakdown(pageOutcome, seriesWindow, "requestPath", "path");
    }

    // Bot measures: separate from visitors, never subtracted or added.
    const bot = {
      botRequests: makeMetric({ site, provider: "vercel_firewall", metricId: "bot_requests", unit: "requests", label: "Bot requests · Vercel", window: windows.yesterday, status: "unavailable", reason: "PROVIDER_API_UNSUPPORTED" }),
      zeroSignalSessions: {},
    };
    for (const period of ["today", "yesterday", "sevenDays"]) {
      const window = windows[period];
      const value = await zeroSignalSessions(supabase, site, window);
      bot.zeroSignalSessions[period] = makeMetric({
        site, provider: "first_party_heuristic", metricId: "suspected_automated_sessions", unit: "sessions",
        label: "Zero-signal sessions · first-party heuristic (unverified)", window, value,
        status: value === null ? "unavailable" : window.partial ? "provisional" : "available",
        reason: value === null ? (supabase ? "SOURCE_UNAVAILABLE" : "SOURCE_NOT_CONFIGURED") : window.partial ? "INCOMPLETE_DAY" : null,
        timeZone: "UTC", aligned: londonAligned(window.startDate, window.endExclusive), observedAt: value === null ? null : new Date(nowMs).toISOString(), fetchedAt: new Date(nowMs).toISOString(),
      });
    }

    sites[site.key] = {
      key: site.key,
      label: site.label,
      host: site.host,
      configured: config.configured,
      tokenVariable: config.tokenVariable,
      primarySource: primarySourceFor(site.key, env),
      coverageStart,
      validationEndsAt: new Date(Date.parse(coverageStart) + VALIDATION_DAYS * DAY_MS).toISOString(),
      periods: periodResults,
      daily,
      referrals,
      devices,
      popularPages,
      bot,
    };
  }
  const missing = Object.values(TRAFFIC_SITES).filter((site) => !sites[site.key].configured);
  return {
    ok: true,
    version: TRAFFIC_DEFINITION_VERSION,
    provider: VERCEL_PROVIDER,
    countryCode: TRAFFIC_COUNTRY_CODE,
    configured: missing.length < Object.keys(TRAFFIC_SITES).length,
    message: missing.length
      ? `Vercel Web Analytics reporting is not configured for ${missing.map((site) => `${site.label} (${site.tokenEnv})`).join(" and ")}. Those figures are unavailable, not zero.`
      : "",
    generatedAt: new Date(nowMs).toISOString(),
    notes: [
      "Estimated visitors are Vercel's request-derived estimates for covered public pages. They are not unique people and are never added across sites or windows.",
      "Bot requests and zero-signal sessions are separate measures. They are never subtracted from or added to visitor figures.",
    ],
    sites,
  };
}

// Compact projection used by the business report and the Main CRM headline proxy.
export function trafficValue(metric) {
  return metric && (metric.status === "available" || metric.status === "provisional" || metric.status === "stale") && Number.isFinite(metric.value) ? metric.value : null;
}
