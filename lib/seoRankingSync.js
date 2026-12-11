// Resumable, lease-protected, fail-closed storage-budgeted Google Search Console sync engine.
// Features:
// - Atomic per-date staged reconciliation (eliminates obsolete provisional rows on revision/removal)
// - Strict Preview write protection
// - Fail-closed storage measurement before EVERY backfill chunk + ongoing daily growth monitoring
// - Server-side backfill approval gate enforced across every entry point
// - Single shared execution time budget across daily sync + backfill
// - Incomplete/truncated imports are never reported as fully successful

import crypto from "node:crypto";
import {
  DB_CRITICAL_GIB,
  DB_WARNING_GIB,
  DEFAULT_DEVICE_QUERY_RETENTION_DAYS,
  DEFAULT_MAX_DB_GIB,
  DEFAULT_QUERY_PAGE_RETENTION_DAYS,
  DEFAULT_STORAGE_BUDGET_MB,
  DEVICE_CODES,
  GSC_DEVICE_TO_CODE,
  MAX_BACKFILL_DAYS,
  RECHECK_DAYS,
  SEO_SITE_LIST,
  SHARED_SYNC_TIME_BUDGET_MS,
  SYNC_LEASE_MS,
  assertDatabaseWriteAllowed,
  assertNoOverlappingProperties,
} from "./seoRankingConfig.js";
import { classifySeoKeyword } from "./seoRankingCategories.js";
import {
  addDaysIso,
  discoverLatestGscDates,
  mintGscAccessToken,
  querySearchAnalyticsAll,
} from "./seoRankingGsc.js";
import { toPosX100 } from "./seoRankingMath.js";

const UPSERT_CHUNK = 1000;
const DICT_RPC_CHUNK = 2000;
const FALLBACK_PROJECTED_DAY_MB = 1.5; // Conservative fallback per-day write allowance if sample report lacks bytes

export function classifySyncErrorKind(error) {
  if (error?.kind) return error.kind;
  const code = String(error?.code || "").trim();
  const msg = String(error?.message || error || "").toLowerCase();
  if (
    code === "57014" ||
    code.startsWith("53") ||
    code.startsWith("42") ||
    code.startsWith("23") ||
    msg.includes("statement timeout") ||
    msg.includes("canceling statement") ||
    msg.includes("database operation failed") ||
    msg.includes("snapshot refresh failed") ||
    msg.includes("atomic date reconciliation") ||
    msg.includes("could not stage") ||
    msg.includes("could not look up seo") ||
    msg.includes("could not insert new seo") ||
    msg.includes("could not upsert seo")
  ) {
    return "database";
  }
  return "api";
}

export function summarizeSyncOutcomeError(siteResults = []) {
  const issues = [];
  for (const r of siteResults) {
    if (!r) continue;
    if (["failed", "auth_failed", "rate_limited", "paused_budget", "incomplete", "blocked"].includes(r.status)) {
      const detail = r.error || r.incomplete_reason || r.reason || `status ${r.status}`;
      issues.push(`${r.site_key}: ${detail}`);
    } else if (r.status === "skipped" && r.reason === "already_running") {
      issues.push(`${r.site_key}: A synchronisation is already running for this website. Please wait for it to finish.`);
    }
  }
  return issues.join(" · ");
}

function checked(result, fallback = "Database operation failed.") {
  if (result?.error) {
    const err = new Error(result.error.message || fallback);
    if (result.error.code) err.code = result.error.code;
    err.kind = classifySyncErrorKind(err);
    throw err;
  }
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

/**
 * Strict numeric parser that rejects null, undefined, booleans, objects, empty strings,
 * NaN, Infinity, and negative values BEFORE numeric conversion (prevents Number(null) === 0).
 */
export function parseStrictStorageNumber(value, { positive = false } = {}) {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "object") {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return positive ? (parsed > 0 ? parsed : null) : (parsed >= 0 ? parsed : null);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return positive ? (value > 0 ? value : null) : (value >= 0 ? value : null);
  }
  return null;
}

/**
 * Fail-closed live storage measurement.
 * Rejects null, missing, empty, boolean, negative, or non-numeric fields BEFORE conversion.
 * Returns { ok: true, ... } or { ok: false, error }.
 */
export async function measureLiveStorage(db) {
  try {
    const result = await db.rpc("seo_measure_storage_bytes");
    if (result?.error) {
      return { ok: false, error: result.error.message || "Storage measurement RPC failed." };
    }
    const d = result?.data;
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      return { ok: false, error: "Storage measurement returned an empty or malformed payload." };
    }
    const seoBytes = parseStrictStorageNumber(d.seo_total_bytes, { positive: false });
    const seoMb = parseStrictStorageNumber(d.seo_total_mb, { positive: false });
    const dbBytes = parseStrictStorageNumber(d.database_total_bytes, { positive: true });
    const dbGib = parseStrictStorageNumber(d.database_total_gib, { positive: true });
    if (seoBytes === null || seoMb === null || dbBytes === null || dbGib === null) {
      return { ok: false, error: "Storage measurement contained null, missing, negative, or invalid numeric metrics." };
    }
    return {
      ok: true,
      seo_total_bytes: seoBytes,
      seo_total_mb: seoMb,
      database_total_bytes: dbBytes,
      database_total_gib: dbGib,
      tables: d.tables || {},
      measured_at: d.measured_at || new Date().toISOString(),
    };
  } catch (error) {
    return { ok: false, error: String(error?.message || error || "Storage measurement unavailable.") };
  }
}

export function estimateProjectedDayMb(sampleReport, observedDayBytes = null) {
  if (Number.isFinite(observedDayBytes) && observedDayBytes > 0) {
    return Math.max(0.1, Math.round((observedDayBytes / 1048576) * 1000) / 1000);
  }
  const proj12m = Number(sampleReport?.storage_projection?.tiered_default?.months_12?.total_mb);
  if (Number.isFinite(proj12m) && proj12m > 0) {
    return Math.max(0.1, Math.round((proj12m / 365) * 1000) / 1000);
  }
  return FALLBACK_PROJECTED_DAY_MB;
}

/**
 * Fail-closed capacity evaluation covering BOTH SEO table ceiling and overall DB capacity
 * including projected next-chunk writes. Rejects null/missing/negative storage values.
 */
export function evaluateStorageCapacity(storage, {
  budgetMb = DEFAULT_STORAGE_BUDGET_MB,
  maxDbGib = DEFAULT_MAX_DB_GIB,
  projectedWriteMb = 0,
  mode = "backfill",
} = {}) {
  if (!storage || storage.ok !== true) {
    return {
      allowed: false,
      severity: "critical",
      reason: `Storage measurement failed (fail-closed): ${storage?.error || "unavailable"}.`,
    };
  }

  const seoMb = parseStrictStorageNumber(storage.seo_total_mb, { positive: false });
  const dbGib = parseStrictStorageNumber(storage.database_total_gib, { positive: true });
  const validBudgetMb = parseStrictStorageNumber(budgetMb, { positive: true });
  const validMaxDbGib = parseStrictStorageNumber(maxDbGib, { positive: true });
  const validProjectedMb = parseStrictStorageNumber(projectedWriteMb, { positive: false });

  if (seoMb === null || dbGib === null || validBudgetMb === null || validMaxDbGib === null || validProjectedMb === null) {
    return {
      allowed: false,
      severity: "critical",
      reason: "Storage capacity check failed (fail-closed): invalid, missing, or negative storage metrics.",
    };
  }

  const projectedSeoMb = Math.round((seoMb + validProjectedMb) * 100) / 100;
  const projectedDbGib = Math.round((dbGib + validProjectedMb / 1024) * 1000) / 1000;

  if (mode === "backfill") {
    if (projectedSeoMb >= validBudgetMb) {
      return {
        allowed: false,
        severity: "warning",
        reason: `Projected SEO storage (${projectedSeoMb} MiB) would reach/exceed budget ceiling (${validBudgetMb} MiB). Backfill halted.`,
      };
    }
    if (projectedDbGib >= validMaxDbGib) {
      return {
        allowed: false,
        severity: "critical",
        reason: `Projected total database size (${projectedDbGib} GiB) would reach/exceed safety ceiling (${validMaxDbGib} GiB). Backfill halted.`,
      };
    }
  } else {
    // Ongoing daily / manual sync: block writes only at critical 7.95 GiB emergency ceiling, warn above 7.85 GiB
    if (projectedDbGib >= DB_CRITICAL_GIB) {
      return {
        allowed: false,
        severity: "critical",
        reason: `Total database size (${dbGib} GiB) reached critical protection ceiling (${DB_CRITICAL_GIB} GiB). Sync halted.`,
      };
    }
    if (projectedDbGib >= DB_WARNING_GIB || projectedSeoMb >= validBudgetMb * 0.85) {
      return {
        allowed: true,
        severity: "warning",
        warning: `Storage approaching capacity: SEO ${seoMb}/${validBudgetMb} MiB, DB ${dbGib}/${validMaxDbGib} GiB.`,
      };
    }
  }

  return { allowed: true, severity: "healthy", warning: "" };
}

/**
 * Derives final post-import status fail-closed:
 * A failed post-import storage check (!postCheck.allowed) MUST NEVER report "success".
 */
export function derivePostImportOutcome({
  pausedByBudget = false,
  incompleteReason = "",
  postCheck = { allowed: false, severity: "critical", reason: "Missing post-import storage check." },
  datesProcessed = 0,
  plannedDates = 0,
  mode = "daily",
  backfillCursorReachedEarliest = false,
} = {}) {
  const postBlocked = !postCheck || postCheck.allowed !== true;
  if (pausedByBudget || postBlocked) {
    const reason = pausedByBudget
      ? (incompleteReason || "Storage budget ceiling reached during import.")
      : (postCheck?.reason || "Post-import storage capacity check failed (fail-closed).");
    return {
      finalStatus: "paused_budget",
      lastErrorKind: "storage_budget",
      lastError: reason,
      storageWarning: reason,
      recordSuccessAt: false,
      backfillStatus: mode === "backfill" ? "paused_budget" : null,
      backfillComplete: false,
    };
  }
  if (incompleteReason) {
    return {
      finalStatus: "incomplete",
      lastErrorKind: "api",
      lastError: `Import incomplete (${datesProcessed}/${plannedDates} dates): ${incompleteReason}`,
      storageWarning: postCheck.warning || "",
      recordSuccessAt: false,
      backfillStatus: mode === "backfill" ? "running" : null,
      backfillComplete: false,
    };
  }
  if (postCheck.severity === "warning") {
    return {
      finalStatus: "warning",
      lastErrorKind: "none",
      lastError: postCheck.warning || "",
      storageWarning: postCheck.warning || "",
      recordSuccessAt: true,
      backfillStatus: mode === "backfill" ? (backfillCursorReachedEarliest ? "complete" : "running") : null,
      backfillComplete: mode === "backfill" && backfillCursorReachedEarliest,
    };
  }
  return {
    finalStatus: "success",
    lastErrorKind: "none",
    lastError: "",
    storageWarning: "",
    recordSuccessAt: true,
    backfillStatus: mode === "backfill" ? (backfillCursorReachedEarliest ? "complete" : "running") : null,
    backfillComplete: mode === "backfill" && backfillCursorReachedEarliest,
  };
}

/**
 * Server-side historical backfill eligibility gate enforced across EVERY entry point.
 * Never trusts client booleans alone: verifies persisted server-side property verification,
 * stored sample measurement, explicit persisted approval, and live fail-closed storage capacity.
 */
export async function assertBackfillEligibility(db, siteId, { requireExistingApproval = true } = {}) {
  const [siteRes, stateRes, storage] = await Promise.all([
    db.from("seo_sites").select("site_id,site_key,label,storage_budget_mb,max_db_gib").eq("site_id", siteId).maybeSingle(),
    db.from("seo_sync_state").select("*").eq("site_id", siteId).maybeSingle(),
    measureLiveStorage(db),
  ]);
  if (siteRes.error) throw new Error(siteRes.error.message || "Could not load site configuration.");
  if (stateRes.error) throw new Error(stateRes.error.message || "Could not load sync state.");
  const siteCfg = siteRes.data;
  const state = stateRes.data;
  if (!siteCfg || !state) throw new Error("SEO site configuration or sync state is missing.");

  if (!state.property_verified_at) {
    const err = new Error(`Historical backfill blocked for ${siteCfg.label}: Google Search Console property access has not been verified server-side.`);
    err.status = 409;
    err.code = "property_not_verified";
    throw err;
  }
  if (!state.sample_verified_ok || !state.sample_measured_at || !state.sample_report) {
    const err = new Error(`Historical backfill blocked for ${siteCfg.label}: a successful server-side sample storage measurement is required first.`);
    err.status = 409;
    err.code = "sample_not_measured";
    throw err;
  }
  if (requireExistingApproval && !state.backfill_approved_at) {
    const err = new Error(`Historical backfill blocked for ${siteCfg.label}: explicit server-side backfill approval has not been recorded.`);
    err.status = 409;
    err.code = "backfill_not_approved";
    throw err;
  }

  const budgetMb = Number(siteCfg.storage_budget_mb || DEFAULT_STORAGE_BUDGET_MB);
  const maxDbGib = Number(siteCfg.max_db_gib || DEFAULT_MAX_DB_GIB);
  const projectedDayMb = estimateProjectedDayMb(state.sample_report);
  const capacity = evaluateStorageCapacity(storage, {
    budgetMb,
    maxDbGib,
    projectedWriteMb: projectedDayMb,
    mode: "backfill",
  });
  if (!capacity.allowed) {
    const err = new Error(capacity.reason);
    err.status = 409;
    err.code = "storage_budget_blocked";
    throw err;
  }

  return { siteCfg, state, storage, projectedDayMb };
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

async function ensureDictionaryIds({ db, site, categories, queries, pages, reportDate, isFinalized }) {
  const queryIdMap = new Map();
  const pageIdMap = new Map();

  const uniqueQueries = [...new Set(queries.map((q) => String(q || "").trim()).filter(Boolean))];
  const uniquePages = [...new Set(pages.map((p) => String(p || "").trim()).filter(Boolean))];

  // Fast atomic SQL path: single RPC round-trip per chunk (avoids 20+ sequential HTTP queries
  // and safely extends first_seen_date / last_seen_date via LEAST/GREATEST without touching identity id).
  if (typeof db.rpc === "function" && (uniqueQueries.length || uniquePages.length)) {
    let rpcSupported = true;
    const queryChunks = chunk(uniqueQueries, DICT_RPC_CHUNK);
    const pageChunks = chunk(uniquePages, DICT_RPC_CHUNK);
    const totalCalls = Math.max(queryChunks.length, pageChunks.length);

    for (let i = 0; i < totalCalls; i += 1) {
      const qBatch = (queryChunks[i] || []).map((q) => ({
        query: q,
        category_slug: classifySeoKeyword(site.key, q, categories),
      }));
      const pBatch = (pageChunks[i] || []).map((url) => ({
        url,
        path: extractUrlPath(url, site.canonicalOrigin),
      }));
      const rpcRes = await db.rpc("seo_upsert_dictionary_terms", {
        p_site_id: site.siteId,
        p_report_date: reportDate,
        p_is_finalized: isFinalized,
        p_queries: qBatch,
        p_pages: pBatch,
      });
      if (rpcRes?.error) {
        const msg = String(rpcRes.error.message || "").toLowerCase();
        const code = String(rpcRes.error.code || "");
        if (code === "42883" || code === "PGRST202" || msg.includes("could not find the function") || msg.includes("does not exist")) {
          rpcSupported = false;
          queryIdMap.clear();
          pageIdMap.clear();
          break;
        }
        checked(rpcRes, "Could not upsert SEO dictionary terms.");
      }
      const data = rpcRes?.data || {};
      for (const row of Array.isArray(data.queries) ? data.queries : []) {
        if (row?.query && row?.id) queryIdMap.set(row.query, row.id);
      }
      for (const row of Array.isArray(data.pages) ? data.pages : []) {
        if (row?.url && row?.id) pageIdMap.set(row.url, row.id);
      }
    }

    if (rpcSupported) {
      return { queryIdMap, pageIdMap };
    }
  }

  // Backward-compatible chunked fallback (never passes explicit `id` on GENERATED ALWAYS AS IDENTITY tables)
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
          // Only advance finalised first_seen / last_seen dates on finalised pulls
          if (isFinalized) {
            const needsFirst = !hit.first_seen_date || reportDate < hit.first_seen_date;
            const needsLast = !hit.last_seen_date || reportDate > hit.last_seen_date;
            if (needsFirst || needsLast) {
              toExtend.push({
                site_id: site.siteId,
                query: q,
                first_seen_date: needsFirst ? reportDate : hit.first_seen_date,
                last_seen_date: needsLast ? reportDate : hit.last_seen_date,
              });
            }
          }
        } else {
          toInsert.push({
            site_id: site.siteId,
            query: q,
            category_slug: classifySeoKeyword(site.key, q, categories),
            first_seen_date: isFinalized ? reportDate : null,
            last_seen_date: isFinalized ? reportDate : null,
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
          checked(
            await db.from("seo_queries").upsert(ext, { onConflict: "site_id,query" }),
            "Could not extend SEO query dates.",
          );
        }
      }
    }
  }

  if (uniquePages.length) {
    for (const group of chunk(uniquePages, 250)) {
      const existing = checked(
        await db.from("seo_pages").select("id,url,path,first_seen_date,last_seen_date").eq("site_id", site.siteId).in("url", group),
        "Could not look up SEO pages.",
      ) || [];
      const seen = new Map(existing.map((r) => [r.url, r]));
      const toInsert = [];
      const toExtend = [];
      for (const url of group) {
        const hit = seen.get(url);
        if (hit) {
          pageIdMap.set(url, hit.id);
          if (isFinalized) {
            const needsFirst = !hit.first_seen_date || reportDate < hit.first_seen_date;
            const needsLast = !hit.last_seen_date || reportDate > hit.last_seen_date;
            if (needsFirst || needsLast) {
              toExtend.push({
                site_id: site.siteId,
                url,
                path: hit.path || extractUrlPath(url, site.canonicalOrigin),
                first_seen_date: needsFirst ? reportDate : hit.first_seen_date,
                last_seen_date: needsLast ? reportDate : hit.last_seen_date,
              });
            }
          }
        } else {
          toInsert.push({
            site_id: site.siteId,
            url,
            path: extractUrlPath(url, site.canonicalOrigin),
            first_seen_date: isFinalized ? reportDate : null,
            last_seen_date: isFinalized ? reportDate : null,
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
      if (toExtend.length) {
        for (const ext of chunk(toExtend, 200)) {
          checked(
            await db.from("seo_pages").upsert(ext, { onConflict: "site_id,url" }),
            "Could not extend SEO page dates.",
          );
        }
      }
    }
  }

  return { queryIdMap, pageIdMap };
}

/**
 * Syncs one single calendar date atomically via staging tables + seo_commit_staged_date().
 * If ANY GSC query fails or hits pagination truncation, nothing is deleted or overwritten.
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

  // 1. Fetch COMPLETE datasets from GSC before touching permanent tables
  const [siteAllRes, siteDevRes, queryAllRes, pageRes] = await Promise.all([
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["date"], countryCode: site.countryCode, dataState, maxPages: 1, fetchImpl }),
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["device"], countryCode: site.countryCode, dataState, maxPages: 1, fetchImpl }),
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["query"], countryCode: site.countryCode, dataState, fetchImpl }),
    querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["page"], countryCode: site.countryCode, dataState, fetchImpl }),
  ]);

  const [queryDevRes, queryPageRes] = await Promise.all([
    keepDeviceQueries
      ? querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["query", "device"], countryCode: site.countryCode, dataState, fetchImpl })
      : Promise.resolve({ rows: [], truncated: false }),
    keepQueryPages
      ? querySearchAnalyticsAll({ siteUrl: site.gscProperty, token, startDate: reportDate, endDate: reportDate, dimensions: ["query", "page"], countryCode: site.countryCode, dataState, fetchImpl })
      : Promise.resolve({ rows: [], truncated: false }),
  ]);

  // Refuse atomic replacement if any GSC query hit the pagination ceiling (truncated)
  if (queryAllRes.truncated || pageRes.truncated || queryDevRes.truncated || queryPageRes.truncated) {
    const err = new Error(`GSC response for ${site.key} on ${reportDate} hit pagination truncation limit; date skipped to preserve existing data integrity.`);
    err.kind = "truncated";
    throw err;
  }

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
    db, site, categories, queries: allQueries, pages: allPages, reportDate, isFinalized,
  });

  const stageRunId = crypto.randomUUID();
  try {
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
        run_id: stageRunId,
        site_id: site.siteId,
        report_date: reportDate,
        query_id: qid,
        page_id: pid,
        clicks,
        impressions,
        pos_x100: posX100,
        is_finalized: isFinalized,
      });
    }

    const siteMetricRows = [];
    const allRow = siteAllRes.rows[0];
    if (allRow) {
      siteMetricRows.push({
        run_id: stageRunId,
        site_id: site.siteId,
        report_date: reportDate,
        device: DEVICE_CODES.all,
        is_finalized: isFinalized,
        clicks: Math.max(0, Math.round(Number(allRow.clicks || 0))),
        impressions: Math.max(0, Math.round(Number(allRow.impressions || 0))),
        pos_x100: toPosX100(allRow.position),
        total_keywords: queryAllRes.rows.length,
      });
    }
    for (const dRow of siteDevRes.rows) {
      const code = GSC_DEVICE_TO_CODE[String(dRow.keys?.[0] || "").toUpperCase()];
      if (!code) continue;
      siteMetricRows.push({
        run_id: stageRunId,
        site_id: site.siteId,
        report_date: reportDate,
        device: code,
        is_finalized: isFinalized,
        clicks: Math.max(0, Math.round(Number(dRow.clicks || 0))),
        impressions: Math.max(0, Math.round(Number(dRow.impressions || 0))),
        pos_x100: toPosX100(dRow.position),
        total_keywords: 0,
      });
    }

    const queryMetricRows = [];
    for (const row of queryAllRes.rows) {
      const qid = queryIdMap.get(row.keys?.[0]);
      const posX100 = toPosX100(row.position);
      if (!qid || !posX100) continue;
      queryMetricRows.push({
        run_id: stageRunId,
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
        run_id: stageRunId,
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

    const pageMetricRows = [];
    for (const row of pageRes.rows) {
      const pid = pageIdMap.get(row.keys?.[0]);
      const posX100 = toPosX100(row.position);
      if (!pid || !posX100) continue;
      pageMetricRows.push({
        run_id: stageRunId,
        site_id: site.siteId,
        report_date: reportDate,
        page_id: pid,
        clicks: Math.max(0, Math.round(Number(row.clicks || 0))),
        impressions: Math.max(0, Math.round(Number(row.impressions || 0))),
        pos_x100: posX100,
        is_finalized: isFinalized,
      });
    }

    // 2. Stage chunks into temporary staging tables in parallel across independent tables
    await Promise.all([
      (async () => {
        if (siteMetricRows.length) {
          checked(await db.from("seo_stage_daily_site_metrics").insert(siteMetricRows), "Could not stage site metrics.");
        }
      })(),
      (async () => {
        for (const batch of chunk(queryMetricRows)) {
          checked(await db.from("seo_stage_daily_query_metrics").insert(batch), "Could not stage query metrics.");
        }
      })(),
      (async () => {
        for (const batch of chunk(pageMetricRows)) {
          checked(await db.from("seo_stage_daily_page_metrics").insert(batch), "Could not stage page metrics.");
        }
      })(),
      (async () => {
        for (const batch of chunk(qpRows)) {
          checked(await db.from("seo_stage_daily_query_page_metrics").insert(batch), "Could not stage query-page metrics.");
        }
      })(),
    ]);

    // 3. Commit atomically inside a single PostgreSQL transaction (removes obsolete rows cleanly)
    const commitRes = checked(
      await db.rpc("seo_commit_staged_date", {
        p_run_id: stageRunId,
        p_site_id: site.siteId,
        p_report_date: reportDate,
        p_is_finalized: isFinalized,
        p_replace_devices: keepDeviceQueries,
        p_replace_query_pages: keepQueryPages,
      }),
      "Atomic date reconciliation commit failed.",
    );

    return {
      report_date: reportDate,
      is_finalized: isFinalized,
      queries_all: queryAllRes.rows.length,
      queries_device: queryDevRes.rows.length,
      pages: pageRes.rows.length,
      query_pages: qpRows.length,
      rows_written: Number(commitRes?.rows_written || 0),
      reconciliation: commitRes,
    };
  } catch (error) {
    await db.rpc("seo_clear_staged_run", { p_run_id: stageRunId }).catch(() => {});
    throw error;
  }
}

/**
 * Runs daily sync or resumable backfill using a single shared execution deadline.
 * Never reports incomplete/partial/truncated imports as fully successful.
 */
export async function runSeoSync({
  db,
  sites = SEO_SITE_LIST,
  mode = "daily", // daily | manual | backfill
  maxBackfillDaysPerRun = 10,
  deadlineMs = Date.now() + SHARED_SYNC_TIME_BUDGET_MS,
  environment = process.env,
  fetchImpl = fetch,
  now = new Date(),
} = {}) {
  assertDatabaseWriteAllowed(environment);
  assertNoOverlappingProperties(sites.map((s) => s.gscProperty));

  const auth = await mintGscAccessToken({ environment, fetchImpl });
  const siteResults = [];

  for (const site of sites) {
    if (Date.now() >= deadlineMs) {
      siteResults.push({ site_key: site.key, status: "incomplete", reason: "shared_time_budget_exhausted" });
      continue;
    }

    // Enforce server-side backfill eligibility BEFORE acquiring lease or writing anything
    if (mode === "backfill") {
      try {
        await assertBackfillEligibility(db, site.siteId, { requireExistingApproval: true });
      } catch (err) {
        siteResults.push({
          site_key: site.key,
          status: err.code === "storage_budget_blocked" ? "paused_budget" : "blocked",
          error_kind: err.code === "storage_budget_blocked" ? "storage_budget" : "permission",
          error: err.message,
        });
        continue;
      }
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
      const maxDbGib = Number(siteConfig.max_db_gib || DEFAULT_MAX_DB_GIB);
      let projectedDayMb = estimateProjectedDayMb(lease.state.sample_report);

      // Fail-closed storage check before starting any writes
      const preCapacity = evaluateStorageCapacity(storageBefore, {
        budgetMb,
        maxDbGib,
        projectedWriteMb: projectedDayMb,
        mode,
      });
      if (!preCapacity.allowed) {
        await releaseSiteLease(db, site.siteId, lease.leaseId, {
          last_status: "paused_budget",
          last_error_kind: "storage_budget",
          last_error: preCapacity.reason,
          ...(mode === "backfill" ? { backfill_status: "paused_budget" } : {}),
          last_storage_bytes: storageBefore.ok ? storageBefore.seo_total_bytes : lease.state.last_storage_bytes,
          last_db_total_bytes: storageBefore.ok ? storageBefore.database_total_bytes : lease.state.last_db_total_bytes,
        });
        if (runId) {
          await db.from("seo_sync_runs").update({
            completed_at: new Date().toISOString(),
            status: "paused_budget",
            storage_bytes: storageBefore.ok ? storageBefore.seo_total_bytes : null,
            db_total_bytes: storageBefore.ok ? storageBefore.database_total_bytes : null,
            error_kind: "storage_budget",
            error_message: preCapacity.reason,
          }).eq("id", runId);
        }
        siteResults.push({ site_key: site.key, status: "paused_budget", error_kind: "storage_budget", error: preCapacity.reason });
        continue;
      }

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
        const targetDays = Math.min(MAX_BACKFILL_DAYS, Number(siteConfig.backfill_target_days || MAX_BACKFILL_DAYS));
        const earliestTarget = addDaysIso(latestFinal, -(targetDays - 1));
        let cursor = lease.state.backfill_cursor_date || latestFinal;
        for (let i = 0; i < maxBackfillDaysPerRun && cursor >= earliestTarget; i += 1) {
          plan.push({ reportDate: cursor, isFinalized: true });
          cursor = addDaysIso(cursor, -1);
        }
      } else {
        for (let offset = 0; offset < RECHECK_DAYS; offset += 1) {
          plan.push({ reportDate: addDaysIso(latestFinal, -offset), isFinalized: true });
        }
        if (dates.latestProvisionalDate) {
          plan.push({ reportDate: dates.latestProvisionalDate, isFinalized: false });
        }
      }

      let lastCursor = lease.state.backfill_cursor_date;
      let incompleteReason = "";
      let pausedByBudget = false;
      let lastObservedBytes = storageBefore.ok ? storageBefore.seo_total_bytes : null;

      for (const step of plan) {
        if (Date.now() >= deadlineMs) {
          incompleteReason = "shared_time_budget_exhausted";
          break;
        }

        // Per-chunk fail-closed storage guard BEFORE every single backfill day chunk
        if (mode === "backfill" && datesProcessed > 0) {
          const midStorage = await measureLiveStorage(db);
          if (midStorage.ok && lastObservedBytes !== null) {
            const deltaBytes = midStorage.seo_total_bytes - lastObservedBytes;
            if (deltaBytes > 0) projectedDayMb = estimateProjectedDayMb(lease.state.sample_report, deltaBytes);
            lastObservedBytes = midStorage.seo_total_bytes;
          }
          const midCheck = evaluateStorageCapacity(midStorage, {
            budgetMb,
            maxDbGib,
            projectedWriteMb: projectedDayMb,
            mode: "backfill",
          });
          if (!midCheck.allowed) {
            pausedByBudget = true;
            incompleteReason = midCheck.reason;
            break;
          }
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

      // Refresh finalised-only snapshots for all 4 devices
      for (const devCode of [0, 1, 2, 3]) {
        const snapRes = await db.rpc("seo_refresh_query_snapshots", {
          p_site_id: site.siteId,
          p_device: devCode,
          p_as_of_date: latestFinal,
        });
        if (snapRes?.error) {
          const snapErr = new Error(snapRes.error.message || `Snapshot refresh failed for device ${devCode}.`);
          if (snapRes.error.code) snapErr.code = snapRes.error.code;
          snapErr.kind = "database";
          throw snapErr;
        }
      }

      // Enforce rolling retention pruning
      await db.rpc("seo_prune_retention", {
        p_site_id: site.siteId,
        p_device_days: Number(siteConfig.device_query_retention_days || DEFAULT_DEVICE_QUERY_RETENTION_DAYS),
        p_query_page_days: Number(siteConfig.query_page_retention_days || DEFAULT_QUERY_PAGE_RETENTION_DAYS),
      });

      const storageAfter = await measureLiveStorage(db);
      const postCheck = evaluateStorageCapacity(storageAfter, { budgetMb, maxDbGib, projectedWriteMb: 0, mode });
      const prevBytes = Number(lease.state.last_storage_bytes || 0);
      const growthBytes = storageAfter.ok && prevBytes > 0
        ? Math.max(0, storageAfter.seo_total_bytes - prevBytes)
        : null;

      const targetDays = Math.min(MAX_BACKFILL_DAYS, Number(siteConfig.backfill_target_days || MAX_BACKFILL_DAYS));
      const earliestTarget = addDaysIso(latestFinal, -(targetDays - 1));
      const nextBackfillCompleted = mode === "backfill"
        ? Math.min(targetDays, Number(lease.state.backfill_days_completed || 0) + datesProcessed)
        : Number(lease.state.backfill_days_completed || 0);
      const backfillCursorReachedEarliest = mode === "backfill" && (!lastCursor || lastCursor < earliestTarget);

      // Fail-closed post-import outcome: failed postCheck (!postCheck.allowed) NEVER reports "success"
      const outcome = derivePostImportOutcome({
        pausedByBudget,
        incompleteReason,
        postCheck,
        datesProcessed,
        plannedDates: plan.length,
        mode,
        backfillCursorReachedEarliest,
      });

      const statePatch = {
        ...(outcome.recordSuccessAt ? { last_success_at: new Date().toISOString() } : {}),
        ...(mode === "manual" ? { last_manual_refresh_at: new Date().toISOString() } : {}),
        ...(datesProcessed > 0 && !lease.state.property_verified_at ? { property_verified_at: new Date().toISOString() } : {}),
        latest_finalized_date: latestFinal,
        latest_provisional_date: dates.latestProvisionalDate,
        last_records_imported: totalRowsWritten,
        last_status: outcome.finalStatus,
        last_error: outcome.lastError,
        last_error_kind: outcome.lastErrorKind,
        last_storage_bytes: storageAfter.ok ? storageAfter.seo_total_bytes : lease.state.last_storage_bytes,
        last_db_total_bytes: storageAfter.ok ? storageAfter.database_total_bytes : lease.state.last_db_total_bytes,
        ...(growthBytes !== null ? { daily_growth_bytes: growthBytes } : {}),
        ...(mode === "backfill"
          ? {
              backfill_cursor_date: lastCursor,
              backfill_earliest_date: earliestTarget,
              backfill_days_completed: nextBackfillCompleted,
              backfill_days_total: targetDays,
              backfill_status: outcome.backfillStatus,
            }
          : {}),
      };

      await releaseSiteLease(db, site.siteId, lease.leaseId, statePatch);
      if (runId) {
        await db.from("seo_sync_runs").update({
          completed_at: new Date().toISOString(),
          status: outcome.finalStatus === "warning" ? "success" : outcome.finalStatus,
          dates_processed: datesProcessed,
          rows_written: totalRowsWritten,
          storage_bytes: storageAfter.ok ? storageAfter.seo_total_bytes : null,
          db_total_bytes: storageAfter.ok ? storageAfter.database_total_bytes : null,
          error_kind: statePatch.last_error_kind,
          error_message: statePatch.last_error,
        }).eq("id", runId);
      }

      siteResults.push({
        site_key: site.key,
        status: outcome.finalStatus,
        dates_processed: datesProcessed,
        dates_planned: plan.length,
        rows_written: totalRowsWritten,
        latest_finalized_date: latestFinal,
        latest_provisional_date: dates.latestProvisionalDate,
        storage: storageAfter.ok ? storageAfter : { ok: false, error: storageAfter.error },
        storage_warning: outcome.storageWarning,
        ...(incompleteReason ? { incomplete_reason: incompleteReason } : {}),
      });
    } catch (error) {
      const errorKind = classifySyncErrorKind(error);
      const mappedStatus = errorKind === "auth" || errorKind === "permission"
        ? "auth_failed"
        : errorKind === "rate_limit"
          ? "rate_limited"
          : errorKind === "truncated"
            ? "incomplete"
            : "failed";
      const message = String(error?.message || "SEO sync failed.").slice(0, 500);
      await releaseSiteLease(db, site.siteId, lease.leaseId, {
        last_status: mappedStatus,
        last_error: message,
        last_error_kind: errorKind,
        ...(datesProcessed > 0 ? { last_records_imported: totalRowsWritten } : {}),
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

  // Strictly true ONLY when every site completed without incomplete/partial/failed/budget-blocked states
  const allComplete = siteResults.every((r) => ["success", "warning"].includes(r.status));
  const hasFailures = siteResults.some((r) => ["failed", "auth_failed"].includes(r.status));
  const hasWarningsOrIncomplete = siteResults.some((r) => ["incomplete", "partial", "rate_limited", "paused_budget", "warning", "blocked", "skipped"].includes(r.status));

  const summaryError = summarizeSyncOutcomeError(siteResults);

  return {
    ok: allComplete,
    complete: allComplete && !hasWarningsOrIncomplete,
    state: hasFailures ? "failed" : hasWarningsOrIncomplete ? "partial" : "success",
    ...(summaryError ? { error: summaryError } : {}),
    mode,
    completed_at: new Date().toISOString(),
    sites: siteResults,
  };
}
