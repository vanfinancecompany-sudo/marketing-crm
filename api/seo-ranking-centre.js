// Authenticated SEO Ranking Centre API.
// Uses zero-truncation PostgreSQL RPCs for overview aggregates, paginated keyword search/export,
// and all 9 opportunity & warning reports. Strictly separates finalised vs provisional data,
// enforces server-side backfill approval, and blocks Vercel Preview from mutating live production DB.

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  DEFAULT_MIN_IMPRESSIONS_OPPORTUNITY,
  DEVICE_LABELS,
  MANUAL_REFRESH_COOLDOWN_MS,
  SEO_SYNC_CRON_SCHEDULE,
  assertDatabaseWriteAllowed,
  deviceKeyFromCode,
  isPreviewWriteBlocked,
  resolveDeviceCode,
  resolveSeoSite,
  resolveSupabaseCredentials,
} from "../lib/seoRankingConfig.js";
import {
  DEFAULT_SEO_CATEGORIES,
  classifySeoKeyword,
  slugifyCategory,
} from "../lib/seoRankingCategories.js";
import {
  buildSeoKeywordsCsv,
  calculateCtr,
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
  assertBackfillEligibility,
  measureLiveStorage,
  runSeoSync,
  summarizeSyncOutcomeError,
} from "../lib/seoRankingSync.js";
import { nextDailyCronIso } from "../lib/seoRankingHealth.js";

export const config = { maxDuration: 120 };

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

function getSupabase(environment = process.env, { forWrite = false } = {}) {
  const { url, serviceRoleKey } = resolveSupabaseCredentials(environment, { forWrite });
  if (!url || !serviceRoleKey) {
    throw new Error("Supabase server credentials are not configured.");
  }
  return createClient(url, serviceRoleKey, {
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

function buildFallbackCoverage(series = [], rangeDays = 90) {
  const dates = (Array.isArray(series) ? series : [])
    .filter((d) => d?.is_finalized !== false && d?.date)
    .map((d) => d.date)
    .sort();
  const earliest = dates[0] || null;
  const latest = dates[dates.length - 1] || null;
  const importedDays = dates.length;
  const countWithin = (daysBack, endOffset = 0) => {
    if (!latest) return 0;
    const endDate = endOffset === 0 ? latest : addDaysIso(latest, -endOffset);
    const startExclusive = addDaysIso(latest, -daysBack);
    return dates.filter((d) => d > startExclusive && d <= endDate).length;
  };
  const days7 = countWithin(7);
  const days28 = countWithin(28);
  const daysPrev28 = countWithin(56, 28);
  const days90 = countWithin(90);
  const daysRange = countWithin(rangeDays);
  const hasPrevDay = latest ? dates.includes(addDaysIso(latest, -1)) : false;
  return {
    earliest_finalized_date: earliest,
    latest_finalized_date: latest,
    imported_finalized_days: importedDays,
    days_in_7d_window: days7,
    days_in_28d_window: days28,
    days_in_prev_28d_window: daysPrev28,
    days_in_90d_window: days90,
    days_in_selected_range: daysRange,
    selected_range_days: rangeDays,
    is_7d_complete: days7 >= 7,
    is_28d_complete: days28 >= 28,
    has_prev_28d_baseline: daysPrev28 >= 7,
    is_90d_complete: days90 >= 90,
    is_selected_range_complete: daysRange >= rangeDays,
    has_consecutive_prior_day: hasPrevDay,
  };
}

export async function persistSampleVerificationResults({ db, report, storage, nowIso = new Date().toISOString() }) {
  const persistedSites = [];
  const persistenceErrors = [];

  for (const prop of report?.properties || []) {
    const site = resolveSeoSite(prop.site_key);
    if (!site) continue;
    if (!prop.accessible || !prop.sample_metrics) {
      persistenceErrors.push({
        site_key: site.key,
        error: prop.error || `Property ${site.gscProperty} was not accessible or returned no sample metrics.`,
      });
      continue;
    }

    const existingRes = await db
      .from("seo_sync_state")
      .select("site_id,backfill_status")
      .eq("site_id", site.siteId)
      .maybeSingle();

    if (existingRes?.error) {
      persistenceErrors.push({
        site_key: site.key,
        error: existingRes.error.message || "Could not load existing sync state before saving verification.",
      });
      continue;
    }

    const currentBackfillStatus = existingRes?.data?.backfill_status || "sample_pending";
    const patch = {
      site_id: site.siteId,
      property_verified_at: nowIso,
      sample_measured_at: nowIso,
      sample_verified_ok: true,
      sample_report: prop,
      // Only promote sample_pending -> sample_measured; never auto-enable historical backfill
      ...(currentBackfillStatus === "sample_pending" ? { backfill_status: "sample_measured" } : {}),
      ...(storage?.ok ? {
        last_storage_bytes: storage.seo_total_bytes,
        last_db_total_bytes: storage.database_total_bytes,
      } : {}),
      updated_at: nowIso,
    };

    const saveRes = existingRes?.data
      ? await db
          .from("seo_sync_state")
          .update(patch)
          .eq("site_id", site.siteId)
          .select("site_id,property_verified_at,sample_measured_at,sample_verified_ok,backfill_status")
          .single()
      : await db
          .from("seo_sync_state")
          .insert({ ...patch, backfill_status: "sample_measured" })
          .select("site_id,property_verified_at,sample_measured_at,sample_verified_ok,backfill_status")
          .single();

    if (saveRes?.error || !saveRes?.data) {
      persistenceErrors.push({
        site_key: site.key,
        error: saveRes?.error?.message || "Database update affected 0 rows while saving sample verification.",
      });
      continue;
    }

    persistedSites.push({
      site_key: site.key,
      ...saveRes.data,
    });
  }

  return { persistedSites, persistenceErrors };
}

async function handleOverview(db, site, query) {
  const deviceCode = resolveDeviceCode(query.device);
  const rangeDays = clampInt(query.days, 90, 7, 485);

  const [siteRowRes, allStatesRes, categoriesRes, storage, recentRunsRes, aggRes] = await Promise.all([
    db.from("seo_sites").select("*").eq("site_id", site.siteId).maybeSingle(),
    db.from("seo_sync_state").select("*").order("site_id"),
    db.from("seo_categories").select("id,slug,label,is_commercial,sort_order,match_patterns").eq("site_id", site.siteId).order("sort_order"),
    measureLiveStorage(db),
    db.from("seo_sync_runs").select("id,run_mode,started_at,completed_at,status,dates_processed,rows_written,storage_bytes,db_total_bytes,error_kind,error_message").eq("site_id", site.siteId).order("started_at", { ascending: false }).limit(8),
    db.rpc("seo_get_overview_aggregates", {
      p_site_id: site.siteId,
      p_device: deviceCode,
      p_days: rangeDays,
    }),
  ]);

  const agg = checked(aggRes, "Could not load SEO overview aggregates.") || {};
  const allStates = allStatesRes.data || [];
  const syncState = allStates.find((s) => s.site_id === site.siteId) || {};
  const categories = (categoriesRes.data || []).length ? categoriesRes.data : DEFAULT_SEO_CATEGORIES[site.key];
  const coverage = agg.coverage || buildFallbackCoverage(agg.daily_series, rangeDays);
  const persistedSamples = allStates
    .map((s) => s.sample_report)
    .filter((r) => r && typeof r === "object" && r.site_key);

  return {
    site: { ...site, ...(siteRowRes.data || {}) },
    device: { code: deviceCode, key: deviceKeyFromCode(deviceCode), label: DEVICE_LABELS[deviceCode] },
    range_days: rangeDays,
    preview_read_only: isPreviewWriteBlocked(process.env),
    position_disclosure: "Google Search Console reports impression-weighted average ranking position across UK searches — not an exact live SERP rank. Finalised dashboards strictly exclude unfinalised provisional records.",
    sync: {
      ...syncState,
      gsc_credentials_configured: gscCredentials().configured,
      schedule: `${SEO_SYNC_CRON_SCHEDULE} UTC`,
      next_scheduled_at: nextDailyCronIso(new Date(), 6, 0),
      has_provisional_data: Boolean(agg.provisional_latest || syncState.latest_provisional_date),
    },
    persisted_samples: persistedSamples,
    storage: storage.ok ? storage : { ok: false, error: storage.error },
    recent_runs: recentRunsRes.data || [],
    coverage,
    headline: agg.headline || {},
    daily_series: agg.daily_series || [],
    provisional_latest: agg.provisional_latest || null,
    categories,
    category_summary: agg.category_summary || [],
    favourites: agg.favourites || [],
  };
}

async function handleKeywords(db, site, query) {
  const deviceCode = resolveDeviceCode(query.device);
  const search = clean(query.search, 160);
  const category = clean(query.category, 80) || "all";
  const movement = clean(query.movement, 40) || "all";
  const band = clean(query.band, 20) || "all";
  const favouritesOnly = query.favourites === "1" || query.favourites === "true";
  const manualOnly = query.manual === "1" || query.manual === "true";
  const minImpressions = clampInt(query.minImpressions, 0, 0, 1_000_000);
  const sortBy = clean(query.sortBy, 40) || "impressions_28d";
  const sortDir = query.sortDir === "asc" ? "asc" : "desc";
  const page = clampInt(query.page, 1, 1, 5000);
  const pageSize = clampInt(query.pageSize, 50, 10, 200);
  const format = clean(query.format, 10).toLowerCase();

  // Paginated full-dataset CSV export (iterates SQL RPC in 1,000-row pages — zero silent truncation!)
  if (format === "csv") {
    const allRows = [];
    let total = 0;
    const batchSize = 1000;
    for (let offset = 0; ; offset += batchSize) {
      const res = checked(
        await db.rpc("seo_query_keywords_page", {
          p_site_id: site.siteId,
          p_device: deviceCode,
          p_search: search,
          p_category: category,
          p_movement: movement,
          p_band: band,
          p_favourites_only: favouritesOnly,
          p_manual_only: manualOnly,
          p_min_impressions: minImpressions,
          p_sort_by: sortBy,
          p_sort_dir: sortDir,
          p_limit: batchSize,
          p_offset: offset,
        }),
        "Could not export SEO keywords.",
      );
      total = Number(res?.total || 0);
      const batch = Array.isArray(res?.rows) ? res.rows : [];
      allRows.push(...batch);
      if (batch.length < batchSize || allRows.length >= total) break;
    }
    return {
      isCsv: true,
      total,
      exported: allRows.length,
      filename: `seo-keywords-${site.key}-${deviceKeyFromCode(deviceCode)}-${new Date().toISOString().slice(0, 10)}.csv`,
      csv: buildSeoKeywordsCsv(allRows),
    };
  }

  const offset = (page - 1) * pageSize;
  const pageRes = checked(
    await db.rpc("seo_query_keywords_page", {
      p_site_id: site.siteId,
      p_device: deviceCode,
      p_search: search,
      p_category: category,
      p_movement: movement,
      p_band: band,
      p_favourites_only: favouritesOnly,
      p_manual_only: manualOnly,
      p_min_impressions: minImpressions,
      p_sort_by: sortBy,
      p_sort_dir: sortDir,
      p_limit: pageSize,
      p_offset: offset,
    }),
    "Could not load SEO keywords.",
  );

  const total = Number(pageRes?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return {
    site_key: site.key,
    device: deviceKeyFromCode(deviceCode),
    total,
    page: Math.min(page, totalPages),
    page_size: pageSize,
    total_pages: totalPages,
    rows: Array.isArray(pageRes?.rows) ? pageRes.rows : [],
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
      .eq("is_finalized", true)
      .gte("report_date", recent28),
  ]);

  const historyRows = historyRes.data || [];
  // Strictly separate finalised daily history from any unfinalised provisional observation
  const allDeviceHistory = historyRows
    .filter((r) => r.device === 0 && r.is_finalized === true)
    .map((r) => ({
      date: r.report_date,
      clicks: Number(r.clicks || 0),
      impressions: Number(r.impressions || 0),
      ctr: calculateCtr(r.clicks, r.impressions),
      position: fromPosX100(r.pos_x100),
      is_finalized: true,
    }));

  const provisionalObs = historyRows
    .filter((r) => r.device === 0 && r.is_finalized === false)
    .map((r) => ({
      date: r.report_date,
      clicks: Number(r.clicks || 0),
      impressions: Number(r.impressions || 0),
      ctr: calculateCtr(r.clicks, r.impressions),
      position: fromPosX100(r.pos_x100),
      is_finalized: false,
    }));

  const deviceBreakdown = [0, 1, 2, 3].map((code) => {
    const snap = (deviceSnapsRes.data || []).find((s) => s.device === code);
    return {
      device: deviceKeyFromCode(code),
      label: DEVICE_LABELS[code],
      latest_date: snap?.latest_date || null,
      is_stale: Boolean(snap?.is_stale),
      latest_position: snap ? fromPosX100(snap.latest_pos_x100) : null,
      rolling_28d_position: snap ? fromPosX100(snap.rolling_28d_pos_x100) : null,
      clicks_28d: Number(snap?.clicks_28d || 0),
      impressions_28d: Number(snap?.impressions_28d || 0),
      ctr_28d: calculateCtr(snap?.clicks_28d || 0, snap?.impressions_28d || 0),
      delta_1d: snap ? fromDeltaX100(snap.delta_1d_x100) : null,
      delta_7d: snap ? fromDeltaX100(snap.delta_7d_x100) : null,
      delta_28d: snap ? fromDeltaX100(snap.delta_28d_x100) : null,
    };
  });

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
    provisional_observations: provisionalObs,
    device_breakdown: deviceBreakdown,
    ranking_pages: rankingPages,
  };
}

async function handleOpportunities(db, site, query) {
  const deviceCode = resolveDeviceCode(query.device);
  const minImpressions = clampInt(query.minImpressions, DEFAULT_MIN_IMPRESSIONS_OPPORTUNITY, 1, 100000);

  const oppRes = checked(
    await db.rpc("seo_get_opportunities", {
      p_site_id: site.siteId,
      p_device: deviceCode,
      p_min_impressions: minImpressions,
    }),
    "Could not compute SEO opportunities and warnings.",
  );

  return {
    site_key: site.key,
    device: deviceKeyFromCode(deviceCode),
    ...(oppRes || {}),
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
    if (request.method === "GET") {
      const db = getSupabase(process.env, { forWrite: false });
      const action = clean(request.query?.action || "overview", 40);
      if (action === "verify") {
        const previewBlocked = isPreviewWriteBlocked(process.env);
        const verifyDb = previewBlocked ? db : getSupabase(process.env, { forWrite: true });
        const storage = await measureLiveStorage(verifyDb);
        const currentDbGib = storage.ok ? storage.database_total_gib : 7.65;
        const report = await verifyAndMeasureGscProperties({ currentDatabaseGib: currentDbGib });

        let persistedSites = [];
        let persistenceErrors = [];
        // Persist server-side verification & sample state ONLY when DB writes are allowed
        if (!previewBlocked) {
          const persisted = await persistSampleVerificationResults({ db: verifyDb, report, storage });
          persistedSites = persisted.persistedSites;
          persistenceErrors = persisted.persistenceErrors;
        }
        return response.status(200).json({
          ok: true,
          preview_read_only: previewBlocked,
          storage: storage.ok ? storage : { ok: false, error: storage.error },
          verification: report,
          persisted_sites: persistedSites,
          persistence_errors: persistenceErrors,
        });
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
          response.setHeader("X-SEO-Export-Total", String(data.total));
          response.setHeader("X-SEO-Export-Count", String(data.exported));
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

    // ALL POST mutations enforce Preview write protection and never fall back to production credentials
    assertDatabaseWriteAllowed(process.env);
    const db = getSupabase(process.env, { forWrite: true });

    const body = parseBody(request);
    const action = clean(body.action, 50);

    if (action === "verifySample") {
      const storage = await measureLiveStorage(db);
      const currentDbGib = storage.ok ? storage.database_total_gib : 7.65;
      const report = await verifyAndMeasureGscProperties({ currentDatabaseGib: currentDbGib });
      const { persistedSites, persistenceErrors } = await persistSampleVerificationResults({ db, report, storage });
      if (persistenceErrors.length && persistedSites.length === 0) {
        const detail = persistenceErrors.map((e) => `${e.site_key}: ${e.error}`).join(" · ");
        return response.status(500).json({
          ok: false,
          error: `Could not persist sample verification: ${detail}`,
          preview_read_only: false,
          storage: storage.ok ? storage : { ok: false, error: storage.error },
          verification: report,
          persisted_sites: persistedSites,
          persistence_errors: persistenceErrors,
        });
      }
      return response.status(200).json({
        ok: true,
        preview_read_only: false,
        storage: storage.ok ? storage : { ok: false, error: storage.error },
        verification: report,
        persisted_sites: persistedSites,
        persistence_errors: persistenceErrors,
      });
    }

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
      let updatedCount = 0;
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const unlocked = checked(
          await db
            .from("seo_queries")
            .select("id,query,category_slug")
            .eq("site_id", site.siteId)
            .eq("category_locked", false)
            .order("id", { ascending: true })
            .range(from, from + pageSize - 1),
          "Could not load keywords for reclassification.",
        ) || [];
        const idsBySlug = new Map();
        for (const row of unlocked) {
          const nextSlug = classifySeoKeyword(site.key, row.query, categories);
          if (nextSlug !== row.category_slug) {
            const list = idsBySlug.get(nextSlug) || [];
            list.push(row.id);
            idsBySlug.set(nextSlug, list);
          }
        }
        for (const [slug, ids] of idsBySlug.entries()) {
          for (let i = 0; i < ids.length; i += 200) {
            const batch = ids.slice(i, i + 200);
            checked(
              await db.from("seo_queries").update({ category_slug: slug }).eq("site_id", site.siteId).in("id", batch),
              "Could not update reclassified keywords.",
            );
            updatedCount += batch.length;
          }
        }
        if (unlocked.length < pageSize) break;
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
      const result = await runSeoSync({ db, sites: [site], mode: "manual", deadlineMs: Date.now() + 95_000 });
      const status = result.state === "failed" ? 500 : result.complete ? 200 : 207;
      const topError = result.error || summarizeSyncOutcomeError(result.sites) || (!result.ok ? "Synchronisation did not complete cleanly." : "");
      return response.status(status).json({
        ...result,
        ...(topError ? { error: topError, message: topError } : {}),
      });
    }

    if (action === "setBackfillMode") {
      const enabled = Boolean(body.enabled);
      if (enabled) {
        if (body.confirmSampleReviewed !== true) {
          return response.status(400).json({
            ok: false,
            error: "Explicit confirmation of sample review is required.",
          });
        }
        // Server-side enforcement: requires verified property access, stored sample measurement, and fail-closed storage capacity
        const { siteCfg } = await assertBackfillEligibility(db, site.siteId, { requireExistingApproval: false });
        const approvedBy = clean(body.approvedBy || "CRM operator", 120) || "CRM operator";
        const updated = checked(
          await db
            .from("seo_sync_state")
            .update({
              backfill_status: "running",
              backfill_approved_at: new Date().toISOString(),
              backfill_approved_by: approvedBy,
              backfill_approved_budget_mb: siteCfg.storage_budget_mb,
              updated_at: new Date().toISOString(),
            })
            .eq("site_id", site.siteId)
            .select("site_id,backfill_status,backfill_approved_at,backfill_approved_by,backfill_days_completed,backfill_days_total")
            .single(),
          "Could not record backfill approval.",
        );
        return response.status(200).json({ ok: true, sync_state: updated });
      }

      const updated = checked(
        await db
          .from("seo_sync_state")
          .update({ backfill_status: "paused", updated_at: new Date().toISOString() })
          .eq("site_id", site.siteId)
          .select("site_id,backfill_status,backfill_days_completed,backfill_days_total")
          .single(),
        "Could not pause backfill.",
      );
      return response.status(200).json({ ok: true, sync_state: updated });
    }

    return response.status(400).json({ ok: false, error: `Unsupported SEO Ranking Centre action: ${action}` });
  } catch (error) {
    const code = Number(error?.status) || 500;
    console.error("[seo-ranking-centre] request failed", { status: code, message: String(error?.message || error).slice(0, 250) });
    return response.status(code).json({
      ok: false,
      error: String(error?.message || "SEO Ranking Centre request failed.").slice(0, 350),
    });
  }
}
