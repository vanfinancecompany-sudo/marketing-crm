// Direct, read-only Google Search Console API v3 client.
// Reuses existing GOOGLE_SEARCH_CONSOLE_* OAuth credentials (read-only scope).
// Zero paid APIs, zero AI credits, paginated up to full GSC limits, rate-limited with backoff.

import {
  DEFAULT_COUNTRY_CODE,
  SEO_SITE_LIST,
  assertNoOverlappingProperties,
} from "./seoRankingConfig.js";
import { estimateSeoStorageProjection } from "./seoRankingMath.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const GSC_API_BASE = "https://www.googleapis.com/webmasters/v3";
const MAX_ROW_LIMIT = 25000;
const DEFAULT_PAGE_DELAY_MS = 120;
const MAX_RETRIES = 4;

const clean = (value, limit = 10000) => String(value ?? "").trim().slice(0, limit);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SeoGscError extends Error {
  constructor(message, { status = 502, kind = "api", retryable = false } = {}) {
    super(message);
    this.name = "SeoGscError";
    this.status = status;
    this.kind = kind; // auth | permission | rate_limit | api | configuration
    this.retryable = retryable;
  }
}

export function gscCredentials(environment = process.env) {
  const clientId = clean(environment.SEO_RANKING_GSC_CLIENT_ID || environment.GOOGLE_SEARCH_CONSOLE_CLIENT_ID);
  const clientSecret = clean(environment.SEO_RANKING_GSC_CLIENT_SECRET || environment.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET);
  const refreshToken = clean(environment.SEO_RANKING_GSC_REFRESH_TOKEN || environment.GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN);
  const missing = [
    !clientId && "GOOGLE_SEARCH_CONSOLE_CLIENT_ID",
    !clientSecret && "GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET",
    !refreshToken && "GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN",
  ].filter(Boolean);
  return { clientId, clientSecret, refreshToken, missing, configured: missing.length === 0 };
}

export async function mintGscAccessToken({ environment = process.env, fetchImpl = fetch } = {}) {
  const creds = gscCredentials(environment);
  if (!creds.configured) {
    throw new SeoGscError(
      `Google Search Console credentials are incomplete (missing: ${creds.missing.join(", ")}).`,
      { status: 503, kind: "auth" },
    );
  }
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    const desc = clean(payload.error_description || payload.error || "Google OAuth token exchange failed.", 400);
    throw new SeoGscError(`Google Search Console authentication failed: ${desc}`, {
      status: response.status === 400 || response.status === 401 ? 401 : 502,
      kind: "auth",
    });
  }
  return {
    accessToken: clean(payload.access_token, 8000),
    scope: clean(payload.scope, 2000),
    expiresIn: Number(payload.expires_in || 3600),
  };
}

function classifyGscHttpError(status, message) {
  const lower = String(message || "").toLowerCase();
  if (status === 401 || lower.includes("invalid credentials") || lower.includes("unauthenticated")) {
    return { kind: "auth", retryable: false };
  }
  if (status === 403 && (lower.includes("quota") || lower.includes("rate") || lower.includes("limit"))) {
    return { kind: "rate_limit", retryable: true };
  }
  if (status === 403 || lower.includes("sufficient permission") || lower.includes("not verified")) {
    return { kind: "permission", retryable: false };
  }
  if (status === 429) {
    return { kind: "rate_limit", retryable: true };
  }
  if (status >= 500) {
    return { kind: "api", retryable: true };
  }
  return { kind: "api", retryable: false };
}

async function gscFetchJson(url, { token, method = "GET", body, fetchImpl = fetch, retryDelayMs = 800 } = {}) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(25000),
      });
    } catch (error) {
      if (attempt <= MAX_RETRIES) {
        await sleep(retryDelayMs * Math.pow(2, attempt - 1));
        continue;
      }
      throw new SeoGscError(`Google Search Console network error: ${clean(error?.message, 250)}`, {
        status: 502,
        kind: "api",
        retryable: true,
      });
    }

    const payload = await response.json().catch(() => ({}));
    if (response.ok) return payload;

    const message = clean(payload?.error?.message || payload?.message || `GSC returned HTTP ${response.status}`, 500);
    const classified = classifyGscHttpError(response.status, message);
    if (classified.retryable && attempt <= MAX_RETRIES) {
      const retryAfterSec = Number(response.headers?.get?.("retry-after"));
      const delay = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 15000)
        : Math.min(retryDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250), 12000);
      await sleep(delay);
      continue;
    }
    throw new SeoGscError(message, { status: response.status, ...classified });
  }
}

export async function listAccessibleGscSites(token, { fetchImpl = fetch } = {}) {
  const payload = await gscFetchJson(`${GSC_API_BASE}/sites`, { token, fetchImpl });
  return Array.isArray(payload?.siteEntry) ? payload.siteEntry : [];
}

/**
 * Paginated Search Analytics query returning ALL rows permitted by Google Search Console
 * (25,000 rows per page; no arbitrary keyword cap).
 */
export async function querySearchAnalyticsAll({
  siteUrl,
  token,
  startDate,
  endDate,
  dimensions = ["query"],
  countryCode = DEFAULT_COUNTRY_CODE,
  dataState = "final",
  extraFilters = [],
  pageDelayMs = DEFAULT_PAGE_DELAY_MS,
  maxPages = 40,
  fetchImpl = fetch,
}) {
  const filters = [];
  if (countryCode && countryCode !== "all") {
    filters.push({ dimension: "country", operator: "equals", expression: countryCode.toLowerCase() });
  }
  for (const f of extraFilters) filters.push(f);

  const url = `${GSC_API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const rows = [];
  let pagesFetched = 0;

  for (let startRow = 0; pagesFetched < maxPages; startRow += MAX_ROW_LIMIT) {
    if (pagesFetched > 0 && pageDelayMs > 0) await sleep(pageDelayMs);
    const body = {
      startDate,
      endDate,
      dimensions,
      type: "web",
      dataState,
      rowLimit: MAX_ROW_LIMIT,
      startRow,
      ...(filters.length ? { dimensionFilterGroups: [{ groupType: "and", filters }] } : {}),
    };
    const payload = await gscFetchJson(url, { token, method: "POST", body, fetchImpl });
    const batch = Array.isArray(payload?.rows) ? payload.rows : [];
    rows.push(...batch);
    pagesFetched += 1;
    if (batch.length < MAX_ROW_LIMIT) break;
  }

  return { rows, pagesFetched, truncated: pagesFetched >= maxPages && rows.length === maxPages * MAX_ROW_LIMIT };
}

export function isoUtcDate(date = new Date()) {
  return new Date(date).toISOString().slice(0, 10);
}

export function addDaysIso(isoDate, deltaDays) {
  const base = new Date(`${isoDate}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

/**
 * Queries GSC for the latest available finalised and provisional (fresh) dates
 * over the trailing 14 days while preserving Google's exact reporting calendar dates.
 */
export async function discoverLatestGscDates({
  siteUrl,
  token,
  countryCode = DEFAULT_COUNTRY_CODE,
  now = new Date(),
  fetchImpl = fetch,
}) {
  const endDate = isoUtcDate(now);
  const startDate = addDaysIso(endDate, -14);
  const [finalRes, allRes] = await Promise.all([
    querySearchAnalyticsAll({
      siteUrl, token, startDate, endDate, dimensions: ["date"], countryCode, dataState: "final", maxPages: 1, fetchImpl,
    }),
    querySearchAnalyticsAll({
      siteUrl, token, startDate, endDate, dimensions: ["date"], countryCode, dataState: "all", maxPages: 1, fetchImpl,
    }),
  ]);
  const finalDates = finalRes.rows.map((r) => r.keys?.[0]).filter(Boolean).sort();
  const allDates = allRes.rows.map((r) => r.keys?.[0]).filter(Boolean).sort();
  const latestFinalizedDate = finalDates[finalDates.length - 1] || null;
  const latestAllDate = allDates[allDates.length - 1] || null;
  const latestProvisionalDate = latestAllDate && (!latestFinalizedDate || latestAllDate > latestFinalizedDate)
    ? latestAllDate
    : null;
  return { latestFinalizedDate, latestProvisionalDate, finalDates, allDates };
}

/**
 * Matches a configured GSC property against Google's sites list while strictly separating
 * domain properties (`sc-domain:`) from URL-prefix properties (never cross-matching).
 */
export function findMatchingGscPermission(accessibleEntries = [], site) {
  const target = String(site?.gscProperty || "").trim();
  if (!target) return null;
  const isDomain = target.toLowerCase().startsWith("sc-domain:");
  const normalize = (raw) => {
    const val = String(raw || "").trim();
    if (!val) return "";
    if (val.toLowerCase().startsWith("sc-domain:")) {
      return `sc-domain:${val.slice("sc-domain:".length).trim().toLowerCase().replace(/\/+$/, "")}`;
    }
    try {
      const parsed = new URL(val);
      return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "") || ""}/`;
    } catch {
      return val.toLowerCase().replace(/\/+$/, "") + "/";
    }
  };
  const targetNorm = normalize(target);
  for (const entry of accessibleEntries) {
    const entryUrl = String(entry?.siteUrl || "").trim();
    if (!entryUrl) continue;
    const entryIsDomain = entryUrl.toLowerCase().startsWith("sc-domain:");
    if (entryIsDomain !== isDomain) continue; // Strict separation: never match domain <-> url_prefix
    if (entryUrl === target || normalize(entryUrl) === targetNorm) {
      return {
        matchedSiteUrl: entryUrl,
        permissionLevel: entry.permissionLevel || "siteRestrictedUser",
      };
    }
  }
  return null;
}

/**
 * Read-only verification of direct Google Search Console access to both properties
 * plus genuine 7-day sample volume measurement and 12m/16m/24m storage projections.
 */
export async function verifyAndMeasureGscProperties({
  environment = process.env,
  fetchImpl = fetch,
  currentDatabaseGib = 7.65,
  sites = SEO_SITE_LIST,
} = {}) {
  assertNoOverlappingProperties(sites.map((s) => s.gscProperty));
  const auth = await mintGscAccessToken({ environment, fetchImpl });
  const accessible = await listAccessibleGscSites(auth.accessToken, { fetchImpl });

  const results = [];
  for (const site of sites) {
    const match = findMatchingGscPermission(accessible, site);
    const permissionLevel = match?.permissionLevel || null;
    if (!permissionLevel) {
      results.push({
        site_key: site.key,
        label: site.label,
        gsc_property: site.gscProperty,
        accessible: false,
        permission_level: null,
        accessible_count: accessible.length,
        error: `Property "${site.gscProperty}" is not accessible to the configured Google Search Console account.`,
      });
      continue;
    }

    try {
      const dates = await discoverLatestGscDates({
        siteUrl: site.gscProperty,
        token: auth.accessToken,
        countryCode: site.countryCode,
        fetchImpl,
      });

      const anchorDate = dates.latestFinalizedDate || addDaysIso(isoUtcDate(), -4);
      const sampleStart = addDaysIso(anchorDate, -6);
      const m28Start = addDaysIso(anchorDate, -27);

      const [q7, qd7, p7, qp7, q28, p28] = await Promise.all([
        querySearchAnalyticsAll({ siteUrl: site.gscProperty, token: auth.accessToken, startDate: sampleStart, endDate: anchorDate, dimensions: ["date", "query"], countryCode: site.countryCode, dataState: "final", fetchImpl }),
        querySearchAnalyticsAll({ siteUrl: site.gscProperty, token: auth.accessToken, startDate: sampleStart, endDate: anchorDate, dimensions: ["date", "query", "device"], countryCode: site.countryCode, dataState: "final", fetchImpl }),
        querySearchAnalyticsAll({ siteUrl: site.gscProperty, token: auth.accessToken, startDate: sampleStart, endDate: anchorDate, dimensions: ["date", "page"], countryCode: site.countryCode, dataState: "final", fetchImpl }),
        querySearchAnalyticsAll({ siteUrl: site.gscProperty, token: auth.accessToken, startDate: sampleStart, endDate: anchorDate, dimensions: ["date", "query", "page"], countryCode: site.countryCode, dataState: "final", fetchImpl }),
        querySearchAnalyticsAll({ siteUrl: site.gscProperty, token: auth.accessToken, startDate: m28Start, endDate: anchorDate, dimensions: ["query"], countryCode: site.countryCode, dataState: "final", fetchImpl }),
        querySearchAnalyticsAll({ siteUrl: site.gscProperty, token: auth.accessToken, startDate: m28Start, endDate: anchorDate, dimensions: ["page"], countryCode: site.countryCode, dataState: "final", fetchImpl }),
      ]);

      const sampleMetrics = {
        sample_window: { start_date: sampleStart, end_date: anchorDate, days: 7 },
        avg_daily_all_queries: Math.round((q7.rows.length / 7) * 10) / 10,
        avg_daily_device_queries: Math.round((qd7.rows.length / 7) * 10) / 10,
        avg_daily_pages: Math.round((p7.rows.length / 7) * 10) / 10,
        avg_daily_query_pages: Math.round((qp7.rows.length / 7) * 10) / 10,
        unique_queries_28d: q28.rows.length,
        unique_pages_28d: p28.rows.length,
      };

      const storageProjection = estimateSeoStorageProjection({
        avgDailyAllQueries: sampleMetrics.avg_daily_all_queries,
        avgDailyDeviceQueries: sampleMetrics.avg_daily_device_queries,
        avgDailyPages: sampleMetrics.avg_daily_pages,
        avgDailyQueryPages: sampleMetrics.avg_daily_query_pages,
        uniqueQueries28d: sampleMetrics.unique_queries_28d,
        uniquePages28d: sampleMetrics.unique_pages_28d,
        currentDatabaseGib,
      });

      const topQueries = q28.rows.slice(0, 5).map((r) => ({
        query: r.keys?.[0] || "",
        clicks: Number(r.clicks || 0),
        impressions: Number(r.impressions || 0),
        ctr: Math.round(Number(r.ctr || 0) * 10000) / 10000,
        position: Math.round(Number(r.position || 0) * 100) / 100,
      }));

      results.push({
        site_key: site.key,
        label: site.label,
        gsc_property: site.gscProperty,
        property_type: site.propertyType,
        accessible: true,
        permission_level: permissionLevel,
        latest_finalized_date: dates.latestFinalizedDate,
        latest_provisional_date: dates.latestProvisionalDate,
        sample_metrics: sampleMetrics,
        storage_projection: storageProjection,
        top_queries_28d: topQueries,
      });
    } catch (error) {
      results.push({
        site_key: site.key,
        label: site.label,
        gsc_property: site.gscProperty,
        accessible: false,
        permission_level: permissionLevel,
        error_kind: error?.kind || "api",
        error: clean(error?.message || "Verification query failed.", 400),
      });
    }
  }

  const combinedSample = results.filter((r) => r.accessible && r.sample_metrics).reduce((acc, r) => ({
    avgDailyAllQueries: acc.avgDailyAllQueries + r.sample_metrics.avg_daily_all_queries,
    avgDailyDeviceQueries: acc.avgDailyDeviceQueries + r.sample_metrics.avg_daily_device_queries,
    avgDailyPages: acc.avgDailyPages + r.sample_metrics.avg_daily_pages,
    avgDailyQueryPages: acc.avgDailyQueryPages + r.sample_metrics.avg_daily_query_pages,
    uniqueQueries28d: acc.uniqueQueries28d + r.sample_metrics.unique_queries_28d,
    uniquePages28d: acc.uniquePages28d + r.sample_metrics.unique_pages_28d,
  }), {
    avgDailyAllQueries: 0, avgDailyDeviceQueries: 0, avgDailyPages: 0,
    avgDailyQueryPages: 0, uniqueQueries28d: 0, uniquePages28d: 0,
  });

  return {
    verified_at: new Date().toISOString(),
    oauth_scope: auth.scope,
    all_properties_verified: results.every((r) => r.accessible),
    properties: results,
    combined_storage_projection: estimateSeoStorageProjection({
      ...combinedSample,
      currentDatabaseGib,
    }),
  };
}
