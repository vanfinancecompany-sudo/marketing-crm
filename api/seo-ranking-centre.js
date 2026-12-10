// Authenticated SEO Ranking Centre API (overview, keywords, keyword detail,
// opportunities & warnings, commercial watchlists, categories, GSC verification, and CSV export).
// Protected with constant-time comparison against MARKETING_CUSTOMER_DATABASE_API_KEY.

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  DEFAULT_MIN_IMPRESSIONS_OPPORTUNITY,
  DEVICE_LABELS,
  MANUAL_REFRESH_COOLDOWN_MS,
  SEO_SITE_LIST,
  SEO_SYNC_CRON_SCHEDULE,
  deviceKeyFromCode,
  resolveDeviceCode,
  resolveSeoSite,
} from "../lib/seoRankingConfig.js";
import {
  DEFAULT_SEO_CATEGORIES,
  classifySeoKeyword,
  slugifyCategory,
} from "../lib/seoRankingCategories.js";
import {
  buildSeoKeywordsCsv,
  calculateCtr,
  classifyPositionBand,
  detectKeywordCannibalisation,
  detectPagesLosingTraffic,
  expectedCtrForPosition,
  fromDeltaX100,
  fromPosX100,
  weightedAveragePosition,
} from "../lib/seoRankingMath.js";
import {
  addDaysIso,
  gscCredentials,
  verifyAndMeasureGscProperties,
} from "../lib/seoRankingGsc.js";
import {
  measureLiveStorage,
  runSeoSync,
} from "../lib/seoRankingSync.js";
import { nextDailyCronIso } from "../lib/seoRankingHealth.js";

export const config = { maxDuration: 60 };

const ACCESS_HEADER = "x-marketing-customer-database-key";
const clean = (value, limit = 500) => String(value ?? "").trim().slice(0, limit);

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return right.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function authorizeSeoCentre(request, environment = process.env) {
  const expected = clean(environment.MARKETING_CUSTOMER_DATABASE_API_KEY, 4000);
  if (!expected) return false;
  const header = clean(request?.headers?.[ACCESS_HEADER], 4000);
  const auth = clean(request?.headers?.authorization, 4200);
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return safeEqual(header, expected) || safeEqual(bearer, expected);
}

function getSupabase(environment = process.env) {
  if (!environment.SUPABASE_URL || !environment.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Supabase server credentials are not configured.");
  }
  return createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function parseBody(request) {
  if (!request?.body) return {};
  if (typeof request.body === "object") return request.body;
  try {
    return JSON.parse(String(request.body));
  } catch {
    return {};
  }
}

function checked(result, fallback = "Database query failed.") {
  if (result?.error) throw new Error(result.error.message || fallback);
  return result?.data;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function formatSnapshotRow(snap, queryMeta, pageMeta, categoryLabelMap) {
  const latestPos = fromPosX100(snap.latest_pos_x100);
  const prevPos = fromPosX100(snap.prev_pos_x100);
  const clicks28d = Number(snap.clicks_28d || 0);
  const impressions28d = Number(snap.impressions_28d || 0);
  const categorySlug = queryMeta?.category_slug || "other-keywords";
  return {
    query_id: snap.query_id,
    query: queryMeta?.query || "",
    category_slug: categorySlug,
    category_label: categoryLabelMap.get(categorySlug) || categorySlug,
    category_locked: Boolean(queryMeta?.category_locked),
    is_favourite: Boolean(queryMeta?.is_favourite),
    is_manual_target: Boolean(queryMeta?.is_manual_target),
    first_seen_date: queryMeta?.first_seen_date || null,
    last_seen_date: queryMeta?.last_seen_date || null,
    latest_date: snap.latest_date || null,
    latest_position: latestPos,
    previous_position: prevPos,
    pos_7d: fromPosX100(snap.pos_7d_x100),
    pos_28d: fromPosX100(snap.pos_28d_x100),
    pos_90d: fromPosX100(snap.pos_90d_x100),
    rolling_7d_position: fromPosX100(snap.rolling_7d_pos_x100),
    rolling_28d_position: fromPosX100(snap.rolling_28d_pos_x100),
    rolling_prev_28d_position: fromPosX100(snap.rolling_prev_28d_pos_x100),
    delta_1d: fromDeltaX100(snap.delta_1d_x100),
    delta_7d: fromDeltaX100(snap.delta_7d_x100),
    delta_28d: fromDeltaX100(snap.delta_28d_x100),
    delta_90d: fromDeltaX100(snap.delta_90d_x100),
    clicks_latest: Number(snap.clicks_latest || 0),
    impressions_latest: Number(snap.impressions_latest || 0),
    clicks_28d: clicks28d,
    impressions_28d: impressions28d,
    clicks_prev_28d: Number(snap.clicks_prev_28d || 0),
    impressions_prev_28d: Number(snap.impressions_prev_28d || 0),
    ctr_28d: calculateCtr(clicks28d, impressions28d),
    ranking_page: pageMeta?.url || "",
    ranking_path: pageMeta?.path || "",
    position_band: classifyPositionBand(latestPos),
    movement_status: snap.movement_status || "unobserved",
  };
}

async function fetchAllSnapshotsForSite(db, siteId, deviceCode, { maxRows = 15000 } = {}) {
  const rows = [];
  const pageSize = 1000;
  for (let from = 0; from < maxRows; from += pageSize) {
    const batch = checked(
      await db
        .from("seo_query_latest_snapshot")
        .select("*")
        .eq("site_id", siteId)
        .eq("device", deviceCode)
        .order("impressions_28d", { ascending: false })
        .order("query_id", { ascending: true })
        .range(from, from + pageSize - 1),
      "Could not load keyword snapshots.",
    ) || [];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return rows;
}

async function hydrateSnapshots(db, siteId, snapshots, categoryLabelMap) {
  if (!snapshots.length) return [];
  const queryIds = [...new Set(snapshots.map((s) => s.query_id))];
  const pageIds = [...new Set(snapshots.map((s) => s.top_page_id).filter(Boolean))];

  const queryMap = new Map();
  for (let i = 0; i < queryIds.length; i += 500) {
    const batch = checked(
      await db
        .from("seo_queries")
        .select("id,query,category_slug,category_locked,is_favourite,is_manual_target,first_seen_date,last_seen_date")
        .eq("site_id", siteId)
        .in("id", queryIds.slice(i, i + 500)),
      "Could not load keyword metadata.",
    ) || [];
    for (const q of batch) queryMap.set(q.id, q);
  }

  const pageMap = new Map();
  for (let i = 0; i < pageIds.length; i += 500) {
    const batch = checked(
      await db
        .from("seo_pages")
        .select("id,url,path")
        .eq("site_id", siteId)
        .in("id", pageIds.slice(i, i + 500)),
      "Could not load ranking page URLs.",
    ) || [];
    for (const p of batch) pageMap.set(p.id, p);
  }

  return snapshots.map((snap) => formatSnapshotRow(snap, queryMap.get(snap.query_id), pageMap.get(snap.top_page_id), categoryLabelMap));
}

async function handleOverview(db, site, query) {
  const deviceCode = resolveDeviceCode(query.device);
  const rangeDays = clampInt(query.days, 90, 7, 485);

  const [siteRowRes, syncStateRes, categoriesRes, storage, recentRunsRes] = await Promise.all([
    db.from("seo_sites").select("*").eq("site_id", site.siteId).maybeSingle(),
    db.from("seo_sync_state").select("*").eq("site_id", site.siteId).maybeSingle(),
    db.from("seo_categories").select("id,slug,label,is_commercial,sort_order,match_patterns").eq("site_id", site.siteId).order("sort_order"),
    measureLiveStorage(db),
    db.from("seo_sync_runs").select("id,run_mode,started_at,completed_at,status,dates_processed,rows_written,error_kind,error_message").eq("site_id", site.siteId).order("started_at", { ascending: false }).limit(8),
  ]);

  const syncState = syncStateRes.data || {};
  const categories = (categoriesRes.data || []).length ? categoriesRes.data : DEFAULT_SEO_CATEGORIES[site.key];
  const categoryLabelMap = new Map(categories.map((c) => [c.slug, c.label]));

  const anchorDate = syncState.latest_finalized_date || new Date().toISOString().slice(0, 10);
  const historyStart = addDaysIso(anchorDate, -(rangeDays - 1));

  const [dailySiteRes, snapshots] = await Promise.all([
    db
      .from("seo_daily_site_metrics")
      .select("report_date,is_finalized,clicks,impressions,pos_x100,total_keywords,pos_1_3,pos_4_10,pos_11_20,pos_21_50,pos_51_100,improved_count,declining_count,new_count,lost_count")
      .eq("site_id", site.siteId)
      .eq("device", deviceCode)
      .gte("report_date", historyStart)
      .order("report_date", { ascending: true }),
    fetchAllSnapshotsForSite(db, site.siteId, deviceCode),
  ]);

  const dailySeries = (dailySiteRes.data || []).map((row) => ({
    date: row.report_date,
    is_finalized: Boolean(row.is_finalized),
    clicks: Number(row.clicks || 0),
    impressions: Number(row.impressions || 0),
    ctr: calculateCtr(row.clicks, row.impressions),
    position: fromPosX100(row.pos_x100),
    total_keywords: Number(row.total_keywords || 0),
    pos_1_3: Number(row.pos_1_3 || 0),
    pos_4_10: Number(row.pos_4_10 || 0),
    pos_11_20: Number(row.pos_11_20 || 0),
    pos_21_50: Number(row.pos_21_50 || 0),
    pos_51_100: Number(row.pos_51_100 || 0),
  }));

  const hydrated = await hydrateSnapshots(db, site.siteId, snapshots, categoryLabelMap);
  const observed = hydrated.filter((r) => r.latest_position !== null);

  const bands = { "1-3": 0, "4-10": 0, "11-20": 0, "21-50": 0, "51-100": 0, "100+": 0 };
  let improved = 0;
  let declining = 0;
  let newlyDiscovered = 0;
  let disappeared = 0;
  for (const row of hydrated) {
    if (row.latest_position !== null && Object.hasOwn(bands, row.position_band)) {
      bands[row.position_band] += 1;
    }
    if (row.movement_status === "improved") improved += 1;
    else if (row.movement_status === "declining") declining += 1;
    else if (row.movement_status === "new") newlyDiscovered += 1;
    else if (row.movement_status === "disappeared") disappeared += 1;
  }

  // Exact sitewide 28-day totals from seo_daily_site_metrics (never summing query rows which under-report anonymized queries)
  const finalizedSeries = dailySeries.filter((d) => d.is_finalized);
  const last28Site = finalizedSeries.slice(-28);
  const totalClicks28d = last28Site.reduce((sum, d) => sum + d.clicks, 0);
  const totalImpressions28d = last28Site.reduce((sum, d) => sum + d.impressions, 0);
  const overallAvgPosition = weightedAveragePosition(last28Site);
  const overallCtr = calculateCtr(totalClicks28d, totalImpressions28d);

  // Commercial watchlist summary: favourites + per-category summaries
  const favourites = hydrated.filter((r) => r.is_favourite).slice(0, 40);
  const categoryStatsMap = new Map(categories.map((c) => [c.slug, {
    slug: c.slug,
    label: c.label,
    is_commercial: Boolean(c.is_commercial),
    keyword_count: 0,
    top_10_count: 0,
    improved: 0,
    declining: 0,
    clicks_28d: 0,
    impressions_28d: 0,
    pos_rows: [],
  }]));

  for (const row of hydrated) {
    const stat = categoryStatsMap.get(row.category_slug) || categoryStatsMap.get("other-keywords");
    if (!stat) continue;
    if (row.latest_position !== null || row.is_manual_target) stat.keyword_count += 1;
    if (row.latest_position !== null && row.latest_position <= 10.5) stat.top_10_count += 1;
    if (row.movement_status === "improved") stat.improved += 1;
    if (row.movement_status === "declining") stat.declining += 1;
    stat.clicks_28d += row.clicks_28d;
    stat.impressions_28d += row.impressions_28d;
    if (row.rolling_28d_position !== null && row.impressions_28d > 0) {
      stat.pos_rows.push({ position: row.rolling_28d_position, impressions: row.impressions_28d });
    }
  }

  const categorySummary = [...categoryStatsMap.values()].map(({ pos_rows, ...rest }) => ({
    ...rest,
    avg_position: weightedAveragePosition(pos_rows),
    ctr: calculateCtr(rest.clicks_28d, rest.impressions_28d),
  }));

  return {
    site: {
      ...site,
      ...(siteRowRes.data || {}),
    },
    device: { code: deviceCode, key: deviceKeyFromCode(deviceCode), label: DEVICE_LABELS[deviceCode] },
    range_days: rangeDays,
    position_disclosure: "Google Search Console reports impression-weighted average ranking position across UK searches — not an exact live SERP rank.",
    sync: {
      ...syncState,
      gsc_credentials_configured: gscCredentials().configured,
      schedule: `${SEO_SYNC_CRON_SCHEDULE} UTC`,
      next_scheduled_at: nextDailyCronIso(new Date(), 6, 0),
      has_provisional_data: Boolean(syncState.latest_provisional_date),
    },
    storage,
    recent_runs: recentRunsRes.data || [],
    headline: {
      total_observed_keywords: observed.length,
      pos_1_3: bands["1-3"],
      pos_4_10: bands["4-10"],
      pos_11_20: bands["11-20"],
      pos_21_50: bands["21-50"],
      pos_51_100: bands["51-100"],
      pos_100_plus: bands["100+"],
      improved_keywords: improved,
      declining_keywords: declining,
      newly_discovered_keywords: newlyDiscovered,
      disappeared_keywords: disappeared,
      total_impressions_28d: totalImpressions28d,
      total_clicks_28d: totalClicks28d,
      overall_avg_position: overallAvgPosition,
      overall_ctr: overallCtr,
    },
    daily_series: dailySeries,
    categories,
    category_summary: categorySummary,
    favourites,
  };
}

async function handleKeywords(db, site, query) {
  const deviceCode = resolveDeviceCode(query.device);
  const search = clean(query.search, 160).toLowerCase();
  const category = clean(query.category, 80);
  const movement = clean(query.movement, 40);
  const band = clean(query.band, 20);
  const favouritesOnly = query.favourites === "1" || query.favourites === "true";
  const manualOnly = query.manual === "1" || query.manual === "true";
  const minImpressions = clampInt(query.minImpressions, 0, 0, 1_000_000);
  const sortBy = clean(query.sortBy, 40) || "impressions_28d";
  const sortDir = query.sortDir === "asc" ? 1 : -1;
  const page = clampInt(query.page, 1, 1, 500);
  const pageSize = clampInt(query.pageSize, 50, 10, 200);
  const format = clean(query.format, 10).toLowerCase();

  const [categoriesRes, snapshots] = await Promise.all([
    db.from("seo_categories").select("slug,label").eq("site_id", site.siteId),
    fetchAllSnapshotsForSite(db, site.siteId, deviceCode),
  ]);
  const categories = (categoriesRes.data || []).length ? categoriesRes.data : DEFAULT_SEO_CATEGORIES[site.key];
  const categoryLabelMap = new Map(categories.map((c) => [c.slug, c.label]));

  let rows = await hydrateSnapshots(db, site.siteId, snapshots, categoryLabelMap);

  // Also include manual target keywords that don't yet have a snapshot row (awaiting Google data)
  const seenIds = new Set(rows.map((r) => r.query_id));
  const manualTargets = checked(
    await db
      .from("seo_queries")
      .select("id,query,category_slug,category_locked,is_favourite,is_manual_target,first_seen_date,last_seen_date")
      .eq("site_id", site.siteId)
      .eq("is_manual_target", true),
    "Could not load manual target keywords.",
  ) || [];
  for (const target of manualTargets) {
    if (seenIds.has(target.id)) continue;
    rows.push(formatSnapshotRow({ query_id: target.id, movement_status: "unobserved" }, target, null, categoryLabelMap));
  }

  if (search) {
    rows = rows.filter((r) =>
      r.query.toLowerCase().includes(search) ||
      r.ranking_page.toLowerCase().includes(search) ||
      r.category_label.toLowerCase().includes(search),
    );
  }
  if (category && category !== "all") rows = rows.filter((r) => r.category_slug === category);
  if (movement && movement !== "all") rows = rows.filter((r) => r.movement_status === movement);
  if (band && band !== "all") rows = rows.filter((r) => r.position_band === band);
  if (favouritesOnly) rows = rows.filter((r) => r.is_favourite);
  if (manualOnly) rows = rows.filter((r) => r.is_manual_target);
  if (minImpressions > 0) rows = rows.filter((r) => r.impressions_28d >= minImpressions);

  const numericSort = (val, missingHigh = false) => {
    if (val === null || val === undefined) return missingHigh ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    return Number(val);
  };

  rows.sort((a, b) => {
    if (sortBy === "query") return a.query.localeCompare(b.query) * sortDir;
    if (sortBy === "latest_position") return (numericSort(a.latest_position, true) - numericSort(b.latest_position, true)) * sortDir;
    if (sortBy === "previous_position") return (numericSort(a.previous_position, true) - numericSort(b.previous_position, true)) * sortDir;
    if (sortBy === "delta_1d") return (numericSort(a.delta_1d) - numericSort(b.delta_1d)) * sortDir;
    if (sortBy === "delta_7d") return (numericSort(a.delta_7d) - numericSort(b.delta_7d)) * sortDir;
    if (sortBy === "delta_28d") return (numericSort(a.delta_28d) - numericSort(b.delta_28d)) * sortDir;
    if (sortBy === "delta_90d") return (numericSort(a.delta_90d) - numericSort(b.delta_90d)) * sortDir;
    if (sortBy === "clicks_28d") return (a.clicks_28d - b.clicks_28d) * sortDir;
    if (sortBy === "ctr_28d") return (a.ctr_28d - b.ctr_28d) * sortDir;
    return (a.impressions_28d - b.impressions_28d) * sortDir;
  });

  if (format === "csv") {
    return {
      isCsv: true,
      filename: `seo-keywords-${site.key}-${deviceKeyFromCode(deviceCode)}-${new Date().toISOString().slice(0, 10)}.csv`,
      csv: buildSeoKeywordsCsv(rows.slice(0, 10000)),
    };
  }

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;

  return {
    site_key: site.key,
    device: deviceKeyFromCode(deviceCode),
    total,
    page: safePage,
    page_size: pageSize,
    total_pages: totalPages,
    rows: rows.slice(start, start + pageSize),
  };
}

async function handleKeywordDetail(db, site, query) {
  const queryId = clampInt(query.queryId, 0, 1, 2_000_000_000);
  const days = clampInt(query.days, 180, 14, 485);
  if (!queryId) throw new Error("A valid queryId is required.");

  const queryMeta = checked(
    await db
      .from("seo_queries")
      .select("id,site_id,query,category_slug,category_locked,is_favourite,is_manual_target,first_seen_date,last_seen_date,notes")
      .eq("site_id", site.siteId)
      .eq("id", queryId)
      .maybeSingle(),
    "Could not load keyword record.",
  );
  if (!queryMeta) throw new Error("Keyword not found for this website.");

  const sinceDate = addDaysIso(new Date().toISOString().slice(0, 10), -days);
  const recent28 = addDaysIso(new Date().toISOString().slice(0, 10), -31);

  const [historyRes, deviceSnapsRes, qpRes] = await Promise.all([
    db
      .from("seo_daily_query_metrics")
      .select("report_date,device,clicks,impressions,pos_x100,is_finalized,top_page_id")
      .eq("site_id", site.siteId)
      .eq("query_id", queryId)
      .gte("report_date", sinceDate)
      .order("report_date", { ascending: true }),
    db
      .from("seo_query_latest_snapshot")
      .select("*")
      .eq("site_id", site.siteId)
      .eq("query_id", queryId),
    db
      .from("seo_daily_query_page_metrics")
      .select("page_id,clicks,impressions,pos_x100,report_date")
      .eq("site_id", site.siteId)
      .eq("query_id", queryId)
      .gte("report_date", recent28),
  ]);

  const historyRows = historyRes.data || [];
  const allDeviceHistory = historyRows
    .filter((r) => r.device === 0)
    .map((r) => ({
      date: r.report_date,
      clicks: Number(r.clicks || 0),
      impressions: Number(r.impressions || 0),
      ctr: calculateCtr(r.clicks, r.impressions),
      position: fromPosX100(r.pos_x100),
      is_finalized: Boolean(r.is_finalized),
    }));

  const deviceBreakdown = [0, 1, 2, 3].map((code) => {
    const snap = (deviceSnapsRes.data || []).find((s) => s.device === code);
    return {
      device: deviceKeyFromCode(code),
      label: DEVICE_LABELS[code],
      latest_position: snap ? fromPosX100(snap.latest_pos_x100) : null,
      rolling_28d_position: snap ? fromPosX100(snap.rolling_28d_pos_x100) : null,
      clicks_28d: Number(snap?.clicks_28d || 0),
      impressions_28d: Number(snap?.impressions_28d || 0),
      ctr_28d: calculateCtr(snap?.clicks_28d || 0, snap?.impressions_28d || 0),
      delta_7d: snap ? fromDeltaX100(snap.delta_7d_x100) : null,
      delta_28d: snap ? fromDeltaX100(snap.delta_28d_x100) : null,
    };
  });

  // Aggregate ranking pages over last 28d using impression-weighted position
  const byPage = new Map();
  for (const r of qpRes.data || []) {
    let entry = byPage.get(r.page_id);
    if (!entry) {
      entry = { page_id: r.page_id, clicks: 0, impressions: 0, rows: [] };
      byPage.set(r.page_id, entry);
    }
    entry.clicks += Number(r.clicks || 0);
    entry.impressions += Number(r.impressions || 0);
    entry.rows.push(r);
  }
  const pageIds = [...byPage.keys()];
  const pageMap = new Map();
  if (pageIds.length) {
    const pRows = checked(
      await db.from("seo_pages").select("id,url,path").eq("site_id", site.siteId).in("id", pageIds),
      "Could not load ranking pages.",
    ) || [];
    for (const p of pRows) pageMap.set(p.id, p);
  }

  const totalPageImpressions = [...byPage.values()].reduce((s, e) => s + e.impressions, 0);
  const rankingPages = [...byPage.values()]
    .map((e) => ({
      page_id: e.page_id,
      url: pageMap.get(e.page_id)?.url || "",
      path: pageMap.get(e.page_id)?.path || "",
      clicks_28d: e.clicks,
      impressions_28d: e.impressions,
      ctr_28d: calculateCtr(e.clicks, e.impressions),
      avg_position_28d: weightedAveragePosition(e.rows),
      impression_share: totalPageImpressions > 0 ? Math.round((e.impressions / totalPageImpressions) * 1000) / 1000 : 0,
    }))
    .sort((a, b) => b.impressions_28d - a.impressions_28d);

  return {
    keyword: queryMeta,
    history: allDeviceHistory,
    device_breakdown: deviceBreakdown,
    ranking_pages: rankingPages,
  };
}

async function handleOpportunities(db, site, query) {
  const deviceCode = resolveDeviceCode(query.device);
  const minImpressions = clampInt(query.minImpressions, DEFAULT_MIN_IMPRESSIONS_OPPORTUNITY, 1, 100000);

  const [syncStateRes, categoriesRes, snapshots] = await Promise.all([
    db.from("seo_sync_state").select("latest_finalized_date").eq("site_id", site.siteId).maybeSingle(),
    db.from("seo_categories").select("slug,label").eq("site_id", site.siteId),
    fetchAllSnapshotsForSite(db, site.siteId, deviceCode),
  ]);
  const categories = (categoriesRes.data || []).length ? categoriesRes.data : DEFAULT_SEO_CATEGORIES[site.key];
  const categoryLabelMap = new Map(categories.map((c) => [c.slug, c.label]));
  const rows = await hydrateSnapshots(db, site.siteId, snapshots, categoryLabelMap);

  const anchorDate = syncStateRes.data?.latest_finalized_date || new Date().toISOString().slice(0, 10);
  const start56 = addDaysIso(anchorDate, -55);
  const split28 = addDaysIso(anchorDate, -27);

  // 1. Biggest ranking improvements (28d delta or 7d delta with min impressions threshold)
  const biggestImprovements = rows
    .filter((r) => r.impressions_28d >= minImpressions && (r.delta_28d ?? r.delta_7d ?? 0) >= 1.5)
    .sort((a, b) => (b.delta_28d ?? b.delta_7d ?? 0) - (a.delta_28d ?? a.delta_7d ?? 0))
    .slice(0, 40);

  // 2. Biggest ranking declines
  const biggestDeclines = rows
    .filter((r) => r.impressions_28d >= minImpressions && (r.delta_28d ?? r.delta_7d ?? 0) <= -1.5)
    .sort((a, b) => (a.delta_28d ?? a.delta_7d ?? 0) - (b.delta_28d ?? b.delta_7d ?? 0))
    .slice(0, 40);

  // 3. Newly discovered keywords
  const newlyDiscovered = rows
    .filter((r) => r.movement_status === "new" && r.impressions_28d >= Math.max(5, Math.floor(minImpressions / 2)))
    .sort((a, b) => b.impressions_28d - a.impressions_28d)
    .slice(0, 40);

  // 4. Previously observed keywords that have disappeared
  const disappearedKeywords = rows
    .filter((r) => r.movement_status === "disappeared" && r.impressions_prev_28d >= minImpressions)
    .sort((a, b) => b.impressions_prev_28d - a.impressions_prev_28d)
    .slice(0, 40);

  // 5. Page-one opportunities (positions 11–20 with meaningful impressions)
  const pageOneOpportunities = rows
    .filter((r) => {
      const pos = r.rolling_28d_position ?? r.latest_position;
      return pos !== null && pos > 10.5 && pos <= 20.5 && r.impressions_28d >= minImpressions;
    })
    .sort((a, b) => b.impressions_28d - a.impressions_28d)
    .slice(0, 40);

  // 6. High-impression keywords with low CTR (below 55% of position-band benchmark)
  const lowCtrOpportunities = rows
    .filter((r) => {
      const pos = r.rolling_28d_position ?? r.latest_position;
      if (pos === null || pos > 15 || r.impressions_28d < Math.max(50, minImpressions * 2)) return false;
      const expected = expectedCtrForPosition(pos);
      return r.ctr_28d < expected * 0.55;
    })
    .map((r) => {
      const pos = r.rolling_28d_position ?? r.latest_position;
      const expected = expectedCtrForPosition(pos);
      return {
        ...r,
        expected_ctr: expected,
        estimated_missed_clicks_28d: Math.max(0, Math.round(r.impressions_28d * (expected - r.ctr_28d))),
      };
    })
    .sort((a, b) => b.estimated_missed_clicks_28d - a.estimated_missed_clicks_28d)
    .slice(0, 40);

  // 7. Significant sustained ranking declines (rolling 7d vs rolling 28d & prior 28d)
  const sustainedDeclines = rows
    .filter((r) => {
      if (r.impressions_28d < minImpressions) return false;
      if (r.rolling_7d_position === null || r.rolling_prev_28d_position === null) return false;
      return (r.rolling_7d_position - r.rolling_prev_28d_position) >= 2.0 &&
        (r.rolling_28d_position === null || r.rolling_28d_position > r.rolling_prev_28d_position);
    })
    .map((r) => ({
      ...r,
      sustained_drop: Math.round((r.rolling_7d_position - r.rolling_prev_28d_position) * 100) / 100,
    }))
    .sort((a, b) => b.sustained_drop - a.sustained_drop || b.impressions_28d - a.impressions_28d)
    .slice(0, 40);

  // 8. Pages losing organic traffic (exact page-level metrics, never mixed with query positions)
  const pageMetrics = checked(
    await db
      .from("seo_daily_page_metrics")
      .select("page_id,report_date,clicks,impressions,pos_x100")
      .eq("site_id", site.siteId)
      .gte("report_date", start56)
      .lte("report_date", anchorDate)
      .limit(10000),
    "Could not load page-level traffic metrics.",
  ) || [];

  const pageBuckets = new Map();
  for (const r of pageMetrics) {
    let entry = pageBuckets.get(r.page_id);
    if (!entry) {
      entry = { page_id: r.page_id, clicks_28d: 0, impressions_28d: 0, clicks_prev_28d: 0, impressions_prev_28d: 0, currRows: [], prevRows: [] };
      pageBuckets.set(r.page_id, entry);
    }
    if (r.report_date >= split28) {
      entry.clicks_28d += Number(r.clicks || 0);
      entry.impressions_28d += Number(r.impressions || 0);
      entry.currRows.push(r);
    } else {
      entry.clicks_prev_28d += Number(r.clicks || 0);
      entry.impressions_prev_28d += Number(r.impressions || 0);
      entry.prevRows.push(r);
    }
  }

  const allPageIds = [...pageBuckets.keys()];
  const pageMetaMap = new Map();
  for (let i = 0; i < allPageIds.length; i += 500) {
    const batch = checked(
      await db.from("seo_pages").select("id,url,path").eq("site_id", site.siteId).in("id", allPageIds.slice(i, i + 500)),
      "Could not load page URLs.",
    ) || [];
    for (const p of batch) pageMetaMap.set(p.id, p);
  }

  const pagePeriods = [...pageBuckets.values()].map((e) => ({
    page_id: e.page_id,
    url: pageMetaMap.get(e.page_id)?.url || "",
    path: pageMetaMap.get(e.page_id)?.path || "",
    clicks_28d: e.clicks_28d,
    impressions_28d: e.impressions_28d,
    clicks_prev_28d: e.clicks_prev_28d,
    impressions_prev_28d: e.impressions_prev_28d,
    pos_28d: weightedAveragePosition(e.currRows),
    pos_prev_28d: weightedAveragePosition(e.prevRows),
  }));
  const pagesLosingTraffic = detectPagesLosingTraffic(pagePeriods, { minBaselineImpressions: Math.max(40, minImpressions * 2) }).slice(0, 40);

  // 9. Keyword cannibalisation (from rolling query-page table over last 28d)
  const qpRows = checked(
    await db
      .from("seo_daily_query_page_metrics")
      .select("query_id,page_id,clicks,impressions,pos_x100")
      .eq("site_id", site.siteId)
      .gte("report_date", split28)
      .lte("report_date", anchorDate)
      .limit(10000),
    "Could not load query-page cannibalisation data.",
  ) || [];

  const qpAgg = new Map();
  for (const r of qpRows) {
    const key = `${r.query_id}:${r.page_id}`;
    let entry = qpAgg.get(key);
    if (!entry) {
      entry = { query_id: r.query_id, page_id: r.page_id, clicks: 0, impressions: 0, rows: [] };
      qpAgg.set(key, entry);
    }
    entry.clicks += Number(r.clicks || 0);
    entry.impressions += Number(r.impressions || 0);
    entry.rows.push(r);
  }

  const queryMetaById = new Map(rows.map((r) => [r.query_id, r]));
  const missingPageIds = [...new Set([...qpAgg.values()].map((e) => e.page_id).filter((id) => !pageMetaMap.has(id)))];
  if (missingPageIds.length) {
    const extraPages = checked(
      await db.from("seo_pages").select("id,url,path").eq("site_id", site.siteId).in("id", missingPageIds.slice(0, 500)),
      "Could not load cannibalisation page URLs.",
    ) || [];
    for (const p of extraPages) pageMetaMap.set(p.id, p);
  }

  const cannibalisationInput = [...qpAgg.values()].map((e) => ({
    query_id: e.query_id,
    query: queryMetaById.get(e.query_id)?.query || "",
    category_slug: queryMetaById.get(e.query_id)?.category_slug || "other-keywords",
    page_id: e.page_id,
    url: pageMetaMap.get(e.page_id)?.url || "",
    path: pageMetaMap.get(e.page_id)?.path || "",
    clicks: e.clicks,
    impressions: e.impressions,
    position: weightedAveragePosition(e.rows),
  })).filter((e) => e.query && e.url);

  const keywordCannibalisation = detectKeywordCannibalisation(cannibalisationInput, {
    minImpressions: Math.max(25, minImpressions),
    minSecondaryShare: 0.15,
  }).slice(0, 40);

  return {
    site_key: site.key,
    device: deviceKeyFromCode(deviceCode),
    min_impressions_threshold: minImpressions,
    anchor_date: anchorDate,
    biggest_improvements: biggestImprovements,
    biggest_declines: biggestDeclines,
    newly_discovered: newlyDiscovered,
    disappeared_keywords: disappearedKeywords,
    page_one_opportunities: pageOneOpportunities,
    low_ctr_opportunities: lowCtrOpportunities,
    pages_losing_traffic: pagesLosingTraffic,
    keyword_cannibalisation: keywordCannibalisation,
    sustained_declines: sustainedDeclines,
  };
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (request.method !== "GET" && request.method !== "POST") {
    response.setHeader("Allow", "GET, POST");
    return response.status(405).json({ ok: false, error: "Method not allowed." });
  }
  if (!authorizeSeoCentre(request)) {
    return response.status(401).json({ ok: false, error: "Unlock the Marketing CRM to access the SEO Ranking Centre." });
  }

  try {
    const db = getSupabase();

    if (request.method === "GET") {
      const action = clean(request.query?.action || "overview", 40);
      if (action === "verify") {
        const storage = await measureLiveStorage(db);
        const currentDbGib = Number(storage?.database_total_gib || 7.65);
        const report = await verifyAndMeasureGscProperties({ currentDatabaseGib: currentDbGib });
        // Store sample measurement on seo_sync_state for Agent Health & Cost Control visibility
        for (const prop of report.properties) {
          const site = resolveSeoSite(prop.site_key);
          if (!site || !prop.accessible) continue;
          await db.from("seo_sync_state").update({
            sample_report: prop,
            backfill_status: "sample_measured",
            last_storage_bytes: storage?.seo_total_bytes ?? null,
            updated_at: new Date().toISOString(),
          }).eq("site_id", site.siteId).eq("backfill_status", "sample_pending");
        }
        return response.status(200).json({ ok: true, storage, verification: report });
      }

      const site = resolveSeoSite(request.query?.site || "vanfinance");
      if (!site) return response.status(400).json({ ok: false, error: "Unknown website key." });

      if (action === "overview") {
        const data = await handleOverview(db, site, request.query || {});
        return response.status(200).json({ ok: true, ...data });
      }
      if (action === "keywords") {
        const data = await handleKeywords(db, site, request.query || {});
        if (data.isCsv) {
          response.setHeader("Content-Type", "text/csv; charset=utf-8");
          response.setHeader("Content-Disposition", `attachment; filename="${data.filename}"`);
          return response.status(200).send(data.csv);
        }
        return response.status(200).json({ ok: true, ...data });
      }
      if (action === "keywordDetail") {
        const data = await handleKeywordDetail(db, site, request.query || {});
        return response.status(200).json({ ok: true, ...data });
      }
      if (action === "opportunities") {
        const data = await handleOpportunities(db, site, request.query || {});
        return response.status(200).json({ ok: true, ...data });
      }
      return response.status(400).json({ ok: false, error: `Unsupported SEO Ranking Centre action: ${action}` });
    }

    // POST mutations (all authenticated)
    const body = parseBody(request);
    const action = clean(body.action, 50);
    const site = resolveSeoSite(body.site || "vanfinance");
    if (!site) return response.status(400).json({ ok: false, error: "Unknown website key." });

    if (action === "toggleFavourite") {
      const queryId = clampInt(body.queryId, 0, 1, 2_000_000_000);
      const isFavourite = Boolean(body.isFavourite);
      if (!queryId) return response.status(400).json({ ok: false, error: "Valid queryId is required." });
      const updated = checked(
        await db.from("seo_queries").update({ is_favourite: isFavourite }).eq("site_id", site.siteId).eq("id", queryId).select("id,is_favourite").single(),
        "Could not update favourite status.",
      );
      return response.status(200).json({ ok: true, keyword: updated });
    }

    if (action === "setCategory") {
      const queryId = clampInt(body.queryId, 0, 1, 2_000_000_000);
      const categorySlug = slugifyCategory(body.categorySlug);
      if (!queryId) return response.status(400).json({ ok: false, error: "Valid queryId is required." });
      const updated = checked(
        await db
          .from("seo_queries")
          .update({ category_slug: categorySlug, category_locked: true })
          .eq("site_id", site.siteId)
          .eq("id", queryId)
          .select("id,category_slug,category_locked")
          .single(),
        "Could not update keyword category.",
      );
      return response.status(200).json({ ok: true, keyword: updated });
    }

    if (action === "addTargetKeyword") {
      const rawQuery = clean(body.query, 240).toLowerCase().replace(/\s+/g, " ");
      if (!rawQuery || rawQuery.length < 2) {
        return response.status(400).json({ ok: false, error: "Enter a keyword of at least 2 characters." });
      }
      const categories = checked(
        await db.from("seo_categories").select("slug,label,sort_order,match_patterns").eq("site_id", site.siteId).order("sort_order"),
        "Could not load categories.",
      ) || [];
      const categorySlug = body.categorySlug
        ? slugifyCategory(body.categorySlug)
        : classifySeoKeyword(site.key, rawQuery, categories);

      const saved = checked(
        await db
          .from("seo_queries")
          .upsert({
            site_id: site.siteId,
            query: rawQuery,
            category_slug: categorySlug,
            category_locked: Boolean(body.categorySlug),
            is_favourite: body.isFavourite !== false,
            is_manual_target: true,
            notes: clean(body.notes, 300),
          }, { onConflict: "site_id,query" })
          .select("id,query,category_slug,is_favourite,is_manual_target")
          .single(),
        "Could not add target keyword.",
      );
      return response.status(200).json({ ok: true, keyword: saved });
    }

    if (action === "saveCategory") {
      const label = clean(body.label, 80);
      if (!label) return response.status(400).json({ ok: false, error: "Category name is required." });
      const slug = body.slug ? slugifyCategory(body.slug) : slugifyCategory(label);
      const patterns = (Array.isArray(body.matchPatterns) ? body.matchPatterns : String(body.matchPatterns || "").split(","))
        .map((p) => clean(p, 80).toLowerCase())
        .filter(Boolean)
        .slice(0, 60);
      const sortOrder = clampInt(body.sortOrder, 50, 1, 99);
      const saved = checked(
        await db
          .from("seo_categories")
          .upsert({
            site_id: site.siteId,
            slug,
            label,
            is_commercial: body.isCommercial !== false,
            sort_order: sortOrder,
            match_patterns: patterns,
          }, { onConflict: "site_id,slug" })
          .select("*")
          .single(),
        "Could not save category.",
      );
      return response.status(200).json({ ok: true, category: saved });
    }

    if (action === "reclassifySite") {
      const categories = checked(
        await db.from("seo_categories").select("slug,sort_order,match_patterns").eq("site_id", site.siteId).order("sort_order"),
        "Could not load categories.",
      ) || [];
      const unlocked = checked(
        await db.from("seo_queries").select("id,query,category_slug").eq("site_id", site.siteId).eq("category_locked", false).limit(10000),
        "Could not load keywords for reclassification.",
      ) || [];
      let updatedCount = 0;
      for (const row of unlocked) {
        const nextSlug = classifySeoKeyword(site.key, row.query, categories);
        if (nextSlug !== row.category_slug) {
          await db.from("seo_queries").update({ category_slug: nextSlug }).eq("id", row.id);
          updatedCount += 1;
        }
      }
      return response.status(200).json({ ok: true, reclassified: updatedCount });
    }

    if (action === "manualRefresh") {
      const { data: state } = await db
        .from("seo_sync_state")
        .select("last_manual_refresh_at")
        .eq("site_id", site.siteId)
        .maybeSingle();
      const lastMs = state?.last_manual_refresh_at ? Date.parse(state.last_manual_refresh_at) : 0;
      if (lastMs && Date.now() - lastMs < MANUAL_REFRESH_COOLDOWN_MS) {
        const retrySec = Math.ceil((MANUAL_REFRESH_COOLDOWN_MS - (Date.now() - lastMs)) / 1000);
        response.setHeader("Retry-After", String(retrySec));
        return response.status(429).json({
          ok: false,
          error: `Please wait ${retrySec} seconds before requesting another manual refresh.`,
          retry_after_seconds: retrySec,
        });
      }
      const result = await runSeoSync({ db, sites: [site], mode: "manual", timeBudgetMs: 48_000 });
      return response.status(result.ok ? 200 : 207).json(result);
    }

    if (action === "setBackfillMode") {
      const enabled = Boolean(body.enabled);
      if (enabled && body.confirmSampleReviewed !== true) {
        return response.status(400).json({
          ok: false,
          error: "Confirm that sample storage measurements have been reviewed before enabling historical backfill.",
        });
      }
      const nextStatus = enabled ? "running" : "paused";
      const updated = checked(
        await db
          .from("seo_sync_state")
          .update({ backfill_status: nextStatus, updated_at: new Date().toISOString() })
          .eq("site_id", site.siteId)
          .select("site_id,backfill_status,backfill_days_completed,backfill_days_total")
          .single(),
        "Could not update backfill status.",
      );
      return response.status(200).json({ ok: true, sync_state: updated });
    }

    return response.status(400).json({ ok: false, error: `Unsupported SEO Ranking Centre action: ${action}` });
  } catch (error) {
    console.error("[seo-ranking-centre] request failed", { message: String(error?.message || error).slice(0, 250) });
    return response.status(500).json({
      ok: false,
      error: String(error?.message || "SEO Ranking Centre request failed.").slice(0, 300),
    });
  }
}
