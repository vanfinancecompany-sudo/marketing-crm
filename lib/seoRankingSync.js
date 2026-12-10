// Resumable, lease-protected, storage-budgeted Google Search Console sync engine.
// Handles daily finalized updates, 7-day revision rechecks, provisional data tagging,
// sample-first storage verification, and chunked 16-month historical backfill.

import crypto from "node:crypto";
import {
  DEFAULT_DEVICE_QUERY_RETENTION_DAYS,
  DEFAULT_QUERY_PAGE_RETENTION_DAYS,
  DEFAULT_STORAGE_BUDGET_MB,
  DEVICE_CODES,
  GSC_DEVICE_TO_CODE,
  MAX_BACKFILL_DAYS,
  RECHECK_DAYS,
  SEO_SITE_LIST,
  SYNC_LEASE_MS,
  assertNoOverlappingProperties,
} from "./seoRankingConfig.js";
import { classifySeoKeyword } from "./seoRankingCategories.js";
import {
  addDaysIso,
  discoverLatestGscDates,
  isoUtcDate,
  mintGscAccessToken,
  querySearchAnalyticsAll,
} from "./seoRankingGsc.js";
import { toPosX100 } from "./seoRankingMath.js";

const UPSERT_CHUNK = 500;
const DEFAULT_RUN_TIME_BUDGET_MS = 210_000; // Safe margin inside Vercel 300s maxDuration

function checked(result, fallback = "Database operation failed.") {
  if (result?.error) throw new Error(result.error.message || fallback);
  return result?.data;
}

function chunk(items, size = UPSERT_CHUNK) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function extractUrlPath(url, canonicalOrigin) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname || "/"}${parsed.search || ""}`.slice(0, 1000);
  } catch {
    const stripped = String(url || "").replace(canonicalOrigin || "", "");
    return (stripped.startsWith("/") ? stripped : `/${stripped}`).slice(0, 1000);
  }
}

export async function measureLiveStorage(db) {
  const result = await db.rpc("seo_measure_storage_bytes");
  if (result?.error) return null;
  return result.data || null;
}

export async function acquireSiteLease(db, siteId, { now = new Date(), leaseMs = SYNC_LEASE_MS } = {}) {
  const leaseId = crypto.randomUUID();
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
  const result = await db
    .from("seo_sync_state")
    .update({
      lease_id: leaseId,
      lease_until: leaseUntil,
      last_attempt_at: nowIso,
      last_status: "running",
      updated_at: nowIso,
    })
    .eq("site_id", siteId)
    .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
    .select("*")
    .maybeSingle();
  if (result.error) throw new Error(result.error.message || "Could not acquire SEO sync lease.");
  if (!result.data) return null;
  return { leaseId, state: result.data };
}

export async function releaseSiteLease(db, siteId, leaseId, patch = {}) {
  await db
    .from("seo_sync_state")
    .update({
      ...patch,
      lease_id: null,
      lease_until: null,
      updated_at: new Date().toISOString(),
    })
    .eq("site_id", siteId)
    .eq("lease_id", leaseId);
}

async function ensureDictionaryIds({ db, site, categories, queries, pages, reportDate }) {
  const queryIdMap = new Map();
  const pageIdMap = new Map();

  const uniqueQueries = [...new Set(queries.map((q) => String(q || "").trim()).filter(Boolean))];
  if (uniqueQueries.length) {
    for (const group of chunk(uniqueQueries, 250)) {
      const existing = checked(
        await db.from("seo_queries").select("id,query,first_seen_date,last_seen_date").eq("site_id", site.siteId).in("query", group),
        "Could not look up SEO queries.",
      ) || [];
      const seen = new Map(existing.map((r) => [r.query, r]));
      const toInsert = [];
      const toExtend = [];

      for (const q of group) {
        const hit = seen.get(q);
        if (hit) {
          queryIdMap.set(q, hit.id);
          const needsFirst = !hit.first_seen_date || reportDate < hit.first_seen_date;
          const needsLast = !hit.last_seen_date || reportDate > hit.last_seen_date;
          if (needsFirst || needsLast) {
            toExtend.push({
              id: hit.id,
              site_id: site.siteId,
              query: q,
              first_seen_date: needsFirst ? reportDate : hit.first_seen_date,
              last_seen_date: needsLast ? reportDate : hit.last_seen_date,
            });
          }
        } else {
          toInsert.push({
            site_id: site.siteId,
            query: q,
            category_slug: classifySeoKeyword(site.key, q, categories),
            first_seen_date: reportDate,
            last_seen_date: reportDate,
          });
        }
      }

      if (toInsert.length) {
        const inserted = checked(
          await db.from("seo_queries").upsert(toInsert, { onConflict: "site_id,query" }).select("id,query"),
          "Could not insert new SEO queries.",
        ) || [];
        for (const row of inserted) queryIdMap.set(row.query, row.id);
      }

      if (toExtend.length) {
        for (const ext of chunk(toExtend, 200)) {
          await db.from("seo_queries").upsert(ext, { onConflict: "site_id,query" });
        }
      }
    }
  }

  const uniquePages = [...new Set(pages.map((p) => String(p || "").trim()).filter(Boolean))];
  if (uniquePages.length) {
    for (const group of chunk(uniquePages, 250)) {
      const existing = checked(
        await db.from("seo_pages").select("id,url,first_seen_date,last_seen_date").eq("site_id", site.siteId).in("url", group),
        "Could not look up SEO pages.",
      ) || [];
      const seen = new Map(existing.map((r) => [r.url, r]));
      const toInsert = [];
      for (const url of group) {
        const hit = seen.get(url);
        if (hit) {
          pageIdMap.set(url, hit.id);
        } else {
          toInsert.push({
            site_id: site.siteId,
            url,
            path: extractUrlPath(url, site.canonicalOrigin),
            first_seen_date: reportDate,
            last_seen_date: reportDate,
          });
        }
      }
      if (toInsert.length) {
        const inserted = checked(
          await db.from("seo_pages").upsert(toInsert, { onConflict: "site_id,url" }).select("id,url"),
          "Could not insert new SEO pages.",
        ) || [];
        for (const row of inserted) pageIdMap.set(row.url, row.id);
      }
    }
  }

  return { queryIdMap, pageIdMap };
}

/**
 * Syncs one single calendar date for one website from Google Search Console.
 * Strictly separates property-level query rankings from page-level metrics.
 * Respects device & query-page retention windows so historical backfill stays lean.
 */
export async function syncSingleDateForSite({
  db,
  site,
  siteConfig,
  categories,
  token,
  reportDate,
  isFinalized = true,
  anchorDate,
  fetchImpl = fetch,
}) {
  const dataState = isFinalized ? "final" : "all";
  const ageDays = Math.max(0, Math.round((Date.parse(`${anchorDate}T00:00:00Z`) - Date.parse(`${reportDate}T00:00:00Z`)) / 86400000));
  const keepDeviceQueries = ageDays <= Number(siteConfig?.device_query_retention_days || DEFAULT_DEVICE_QUERY_RETENTION_DAYS);
  const keepQueryPages = ageDays <= Number(siteConfig?.query_page_retention_days || DEFAULT_QUERY_PAGE_RETENTION_DAYS);

  // 1. Sitewide totals (all-device + per-device — always kept for full 16-24m at negligible storage)
  const [siteAllRes, siteDevRes, queryAllRes, pageRes] = await Promise.all([
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["date"], countryCode: site.countryCode, dataState, maxPages: 1, fetchImpl }),
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["device"], countryCode: site.countryCode, dataState, maxPages: 1, fetchImpl }),
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["query"], countryCode: site.countryCode, dataState, fetchImpl }),
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["page"], countryCode: site.countryCode, dataState, fetchImpl }),
  ]);

  // 2. Optional sub-breakdowns within retention window (keeps DB well under 8 GiB!)
  const [queryDevRes, queryPageRes] = await Promise.all([
    keepDeviceQueries
      ? querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["query", "device"], countryCode: site.countryCode, dataState, fetchImpl })
      : Promise.resolve({ rows: [] }),
    keepQueryPages
      ? querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["query", "page"], countryCode: site.countryCode, dataState, fetchImpl })
      : Promise.resolve({ rows: [] }),
  ]);

  // Build dictionary inputs
  const allQueries = [
    ...queryAllRes.rows.map((r) => r.keys?.[0]),
    ...queryDevRes.rows.map((r) => r.keys?.[0]),
    ...queryPageRes.rows.map((r) => r.keys?.[0]),
  ];
  const allPages = [
    ...pageRes.rows.map((r) => r.keys?.[0]),
    ...queryPageRes.rows.map((r) => r.keys?.[1]),
  ];

  const { queryIdMap, pageIdMap } = await ensureDictionaryIds({
    db, site, categories, queries: allQueries, pages: allPages, reportDate,
  });

  // Determine primary ranking page per query (highest impressions on that day)
  const topPageByQueryId = new Map();
  const qpRows = [];
  for (const row of queryPageRes.rows) {
    const qid = queryIdMap.get(row.keys?.[0]);
    const pid = pageIdMap.get(row.keys?.[1]);
    const posX100 = toPosX100(row.position);
    if (!qid || !pid || !posX100) continue;
    const impressions = Math.max(0, Math.round(Number(row.impressions || 0)));
    const clicks = Math.max(0, Math.round(Number(row.clicks || 0)));
    const currentBest = topPageByQueryId.get(qid);
    if (!currentBest || impressions > currentBest.impressions || (impressions === currentBest.impressions && clicks > currentBest.clicks)) {
      topPageByQueryId.set(qid, { pageId: pid, impressions, clicks });
    }
    qpRows.push({
      site_id: site.siteId,
      report_date: reportDate,
      query_id: qid,
      page_id: pid,
      clicks,
      impressions,
      pos_x100: posX100,
    });
  }

  let rowsWritten = 0;

  // 3. Upsert sitewide daily totals (device 0, 1, 2, 3)
  const siteMetricRows = [];
  const allRow = siteAllRes.rows[0];
  if (allRow) {
    siteMetricRows.push({
      site_id: site.siteId,
      report_date: reportDate,
      device: DEVICE_CODES.all,
      is_finalized: isFinalized,
      clicks: Math.max(0, Math.round(Number(allRow.clicks || 0))),
      impressions: Math.max(0, Math.round(Number(allRow.impressions || 0))),
      pos_x100: toPosX100(allRow.position),
      total_keywords: queryAllRes.rows.length,
      updated_at: new Date().toISOString(),
    });
  }
  for (const dRow of siteDevRes.rows) {
    const code = GSC_DEVICE_TO_CODE[String(dRow.keys?.[0] || "").toUpperCase()];
    if (!code) continue;
    siteMetricRows.push({
      site_id: site.siteId,
      report_date: reportDate,
      device: code,
      is_finalized: isFinalized,
      clicks: Math.max(0, Math.round(Number(dRow.clicks || 0))),
      impressions: Math.max(0, Math.round(Number(dRow.impressions || 0))),
      pos_x100: toPosX100(dRow.position),
      updated_at: new Date().toISOString(),
    });
  }
  if (siteMetricRows.length) {
    checked(
      await db.from("seo_daily_site_metrics").upsert(siteMetricRows, { onConflict: "site_id,device,report_date" }),
      "Could not save sitewide daily SEO metrics.",
    );
    rowsWritten += siteMetricRows.length;
  }

  // 4. Upsert property-level query metrics (device 0 + optionally 1,2,3)
  const queryMetricRows = [];
  for (const row of queryAllRes.rows) {
    const qid = queryIdMap.get(row.keys?.[0]);
    const posX100 = toPosX100(row.position);
    if (!qid || !posX100) continue;
    queryMetricRows.push({
      site_id: site.siteId,
      report_date: reportDate,
      device: DEVICE_CODES.all,
      query_id: qid,
      top_page_id: topPageByQueryId.get(qid)?.pageId || null,
      clicks: Math.max(0, Math.round(Number(row.clicks || 0))),
      impressions: Math.max(0, Math.round(Number(row.impressions || 0))),
      pos_x100: posX100,
      is_finalized: isFinalized,
    });
  }
  for (const row of queryDevRes.rows) {
    const qid = queryIdMap.get(row.keys?.[0]);
    const devCode = GSC_DEVICE_TO_CODE[String(row.keys?.[1] || "").toUpperCase()];
    const posX100 = toPosX100(row.position);
    if (!qid || !devCode || !posX100) continue;
    queryMetricRows.push({
      site_id: site.siteId,
      report_date: reportDate,
      device: devCode,
      query_id: qid,
      top_page_id: topPageByQueryId.get(qid)?.pageId || null,
      clicks: Math.max(0, Math.round(Number(row.clicks || 0))),
      impressions: Math.max(0, Math.round(Number(row.impressions || 0))),
      pos_x100: posX100,
      is_finalized: isFinalized,
    });
  }
  for (const batch of chunk(queryMetricRows)) {
    checked(
      await db.from("seo_daily_query_metrics").upsert(batch, { onConflict: "site_id,device,report_date,query_id" }),
      "Could not save daily query metrics.",
    );
    rowsWritten += batch.length;
  }

  // 5. Upsert exact page-level metrics
  const pageMetricRows = [];
  for (const row of pageRes.rows) {
    const pid = pageIdMap.get(row.keys?.[0]);
    const posX100 = toPosX100(row.position);
    if (!pid || !posX100) continue;
    pageMetricRows.push({
      site_id: site.siteId,
      report_date: reportDate,
      page_id: pid,
      clicks: Math.max(0, Math.round(Number(row.clicks || 0))),
      impressions: Math.max(0, Math.round(Number(row.impressions || 0))),
      pos_x100: posX100,
      is_finalized: isFinalized,
    });
  }
  for (const batch of chunk(pageMetricRows)) {
    checked(
      await db.from("seo_daily_page_metrics").upsert(batch, { onConflict: "site_id,report_date,page_id" }),
      "Could not save daily page metrics.",
    );
    rowsWritten += batch.length;
  }

  // 6. Upsert rolling query-page rows (within retention window)
  for (const batch of chunk(qpRows)) {
    checked(
      await db.from("seo_daily_query_page_metrics").upsert(batch, { onConflict: "site_id,report_date,query_id,page_id" }),
      "Could not save daily query-page metrics.",
    );
    rowsWritten += batch.length;
  }

  return {
    report_date: reportDate,
    is_finalized: isFinalized,
    queries_all: queryAllRes.rows.length,
    queries_device: queryDevRes.rows.length,
    pages: pageRes.rows.length,
    query_pages: qpRows.length,
    rows_written: rowsWritten,
  };
}

/**
 * Runs a daily sync or resumable backfill step for one or both websites.
 * Enforces:
 * - Atomic DB lease (prevents overlapping jobs)
 * - Storage ceiling check before backfill writes
 * - 7-day finalized recheck + optional latest provisional date
 * - Snapshot refresh + retention pruning
 */
export async function runSeoSync({
  db,
  sites = SEO_SITE_LIST,
  mode = "daily", // daily | manual | backfill
  maxBackfillDaysPerRun = 10,
  timeBudgetMs = DEFAULT_RUN_TIME_BUDGET_MS,
  environment = process.env,
  fetchImpl = fetch,
  now = new Date(),
} = {}) {
  assertNoOverlappingProperties(sites.map((s) => s.gscProperty));
  const startedAtMs = Date.now();
  const auth = await mintGscAccessToken({ environment, fetchImpl });

  const siteResults = [];

  for (const site of sites) {
    if (Date.now() - startedAtMs > timeBudgetMs) {
      siteResults.push({ site_key: site.key, status: "deferred", reason: "time_budget_reached" });
      continue;
    }

    const lease = await acquireSiteLease(db, site.siteId, { now });
    if (!lease) {
      siteResults.push({ site_key: site.key, status: "skipped", reason: "already_running" });
      continue;
    }

    const runInsert = await db
      .from("seo_sync_runs")
      .insert({ site_id: site.siteId, run_mode: mode, status: "running" })
      .select("id")
      .single();
    const runId = runInsert.data?.id || null;

    let datesProcessed = 0;
    let totalRowsWritten = 0;

    try {
      const [siteConfigRow, categoriesRows, storageBefore] = await Promise.all([
        db.from("seo_sites").select("*").eq("site_id", site.siteId).single(),
        db.from("seo_categories").select("slug,label,is_commercial,sort_order,match_patterns").eq("site_id", site.siteId).order("sort_order"),
        measureLiveStorage(db),
      ]);
      const siteConfig = siteConfigRow.data || {};
      const categories = categoriesRows.data || [];
      const budgetMb = Number(siteConfig.storage_budget_mb || DEFAULT_STORAGE_BUDGET_MB);
      const currentSeoMb = Number(storageBefore?.seo_total_mb || 0);

      const dates = await discoverLatestGscDates({
        siteUrl: site.gscProperty,
        token: auth.accessToken,
        countryCode: site.countryCode,
        now,
        fetchImpl,
      });

      const latestFinal = dates.latestFinalizedDate;
      if (!latestFinal) {
        throw new Error(`Google Search Console returned no finalised dates for ${site.gscProperty}.`);
      }

      const plan = [];
      if (mode === "backfill") {
        // Hard storage-budget stop BEFORE writing backfill history
        if (currentSeoMb >= budgetMb) {
          await releaseSiteLease(db, site.siteId, lease.leaseId, {
            last_status: "paused_budget",
            last_error_kind: "storage_budget",
            last_error: `SEO storage (${currentSeoMb} MiB) reached the configured safety ceiling (${budgetMb} MiB). Backfill paused to protect Supabase capacity.`,
            backfill_status: "paused_budget",
            last_storage_bytes: storageBefore?.seo_total_bytes ?? null,
          });
          if (runId) {
            await db.from("seo_sync_runs").update({
              completed_at: new Date().toISOString(),
              status: "paused_budget",
              storage_bytes: storageBefore?.seo_total_bytes ?? null,
              error_kind: "storage_budget",
              error_message: `Paused at ${currentSeoMb} MiB / ${budgetMb} MiB ceiling.`,
            }).eq("id", runId);
          }
          siteResults.push({ site_key: site.key, status: "paused_budget", seo_total_mb: currentSeoMb, budget_mb: budgetMb });
          continue;
        }

        const targetDays = Math.min(MAX_BACKFILL_DAYS, Number(siteConfig.backfill_target_days || MAX_BACKFILL_DAYS));
        const earliestTarget = addDaysIso(latestFinal, -(targetDays - 1));
        let cursor = lease.state.backfill_cursor_date || latestFinal;
        for (let i = 0; i < maxBackfillDaysPerRun && cursor >= earliestTarget; i += 1) {
          plan.push({ reportDate: cursor, isFinalized: true });
          cursor = addDaysIso(cursor, -1);
        }
      } else {
        // Daily / manual sync: recheck trailing 7 finalised days + latest provisional date (if newer)
        for (let offset = 0; offset < RECHECK_DAYS; offset += 1) {
          plan.push({ reportDate: addDaysIso(latestFinal, -offset), isFinalized: true });
        }
        if (dates.latestProvisionalDate) {
          plan.push({ reportDate: dates.latestProvisionalDate, isFinalized: false });
        }
      }

      let lastCursor = lease.state.backfill_cursor_date;
      let partial = false;
      for (const step of plan) {
        if (Date.now() - startedAtMs > timeBudgetMs) {
          partial = true;
          break;
        }
        const dayRes = await syncSingleDateForSite({
          db,
          site,
          siteConfig,
          categories,
          token: auth.accessToken,
          reportDate: step.reportDate,
          isFinalized: step.isFinalized,
          anchorDate: latestFinal,
          fetchImpl,
        });
        datesProcessed += 1;
        totalRowsWritten += dayRes.rows_written;
        if (mode === "backfill") {
          lastCursor = addDaysIso(step.reportDate, -1);
        }
      }

      // Refresh precomputed snapshots for all 4 device buckets (fast SQL set-based)
      for (const devCode of [0, 1, 2, 3]) {
        const snapRes = await db.rpc("seo_refresh_query_snapshots", {
          p_site_id: site.siteId,
          p_device: devCode,
          p_as_of_date: latestFinal,
        });
        if (snapRes?.error) {
          throw new Error(snapRes.error.message || `Snapshot refresh failed for device ${devCode}.`);
        }
      }

      // Enforce storage retention pruning on high-volume sub-breakdowns
      await db.rpc("seo_prune_retention", {
        p_site_id: site.siteId,
        p_device_days: Number(siteConfig.device_query_retention_days || DEFAULT_DEVICE_QUERY_RETENTION_DAYS),
        p_query_page_days: Number(siteConfig.query_page_retention_days || DEFAULT_QUERY_PAGE_RETENTION_DAYS),
      });

      const storageAfter = await measureLiveStorage(db);
      const targetDays = Math.min(MAX_BACKFILL_DAYS, Number(siteConfig.backfill_target_days || MAX_BACKFILL_DAYS));
      const earliestTarget = addDaysIso(latestFinal, -(targetDays - 1));
      const nextBackfillCompleted = mode === "backfill"
        ? Math.min(targetDays, Number(lease.state.backfill_days_completed || 0) + datesProcessed)
        : Number(lease.state.backfill_days_completed || 0);
      const backfillComplete = mode === "backfill" && (!lastCursor || lastCursor < earliestTarget);

      const statePatch = {
        last_success_at: new Date().toISOString(),
        ...(mode === "manual" ? { last_manual_refresh_at: new Date().toISOString() } : {}),
        latest_finalized_date: latestFinal,
        latest_provisional_date: dates.latestProvisionalDate,
        last_records_imported: totalRowsWritten,
        last_status: partial ? "partial" : "success",
        last_error: "",
        last_error_kind: "none",
        last_storage_bytes: storageAfter?.seo_total_bytes ?? null,
        ...(mode === "backfill"
          ? {
              backfill_cursor_date: lastCursor,
              backfill_earliest_date: earliestTarget,
              backfill_days_completed: nextBackfillCompleted,
              backfill_days_total: targetDays,
              backfill_status: backfillComplete ? "complete" : "running",
            }
          : {}),
      };

      await releaseSiteLease(db, site.siteId, lease.leaseId, statePatch);
      if (runId) {
        await db.from("seo_sync_runs").update({
          completed_at: new Date().toISOString(),
          status: partial ? "partial" : "success",
          dates_processed: datesProcessed,
          rows_written: totalRowsWritten,
          storage_bytes: storageAfter?.seo_total_bytes ?? null,
        }).eq("id", runId);
      }

      siteResults.push({
        site_key: site.key,
        status: partial ? "partial" : "success",
        dates_processed: datesProcessed,
        rows_written: totalRowsWritten,
        latest_finalized_date: latestFinal,
        latest_provisional_date: dates.latestProvisionalDate,
        storage: storageAfter,
      });
    } catch (error) {
      const errorKind = error?.kind || "api";
      const mappedStatus = errorKind === "auth" || errorKind === "permission"
        ? "auth_failed"
        : errorKind === "rate_limit"
          ? "rate_limited"
          : "failed";
      const message = String(error?.message || "SEO sync failed.").slice(0, 500);
      await releaseSiteLease(db, site.siteId, lease.leaseId, {
        last_status: mappedStatus,
        last_error: message,
        last_error_kind: errorKind,
      });
      if (runId) {
        await db.from("seo_sync_runs").update({
          completed_at: new Date().toISOString(),
          status: mappedStatus,
          dates_processed: datesProcessed,
          rows_written: totalRowsWritten,
          error_kind: errorKind,
          error_message: message,
        }).eq("id", runId);
      }
      siteResults.push({
        site_key: site.key,
        status: mappedStatus,
        error_kind: errorKind,
        error: message,
        dates_processed: datesProcessed,
        rows_written: totalRowsWritten,
      });
    }
  }

  return {
    ok: siteResults.every((r) => ["success", "partial", "skipped"].includes(r.status)),
    mode,
    completed_at: new Date().toISOString(),
    sites: siteResults,
  };
}
