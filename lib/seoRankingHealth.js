// Agent Health Centre integration for the SEO Ranking Centre.
// Reports per-website sync status, next scheduled run, latest Google data date,
// auth/rate-limit/import/incomplete failures, backfill progress, stale warnings, and DB storage growth.

import { DB_CRITICAL_GIB, DB_WARNING_GIB, SEO_SITES, SEO_SYNC_CRON_SCHEDULE } from "./seoRankingConfig.js";
import { gscCredentials } from "./seoRankingGsc.js";

const STALE_DATA_DAYS = 5;
const OVERDUE_SYNC_HOURS = 26;

export function nextDailyCronIso(now = new Date(), utcHour = 6, utcMinute = 0) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), utcHour, utcMinute, 0, 0));
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.toISOString();
}

function daysSinceIsoDate(isoDate, now) {
  if (!isoDate) return null;
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  return Math.floor((now.getTime() - parsed) / 86400000);
}

export async function seoRankingHealthRows(item, db, { now = new Date(), environment = process.env } = {}) {
  const category = "SEO Ranking Centre";
  const href = "/seo-ranking-centre";
  const creds = gscCredentials(environment);
  const nextScheduled = nextDailyCronIso(now, 6, 0);

  if (!creds.configured) {
    return [
      item("seo-ranking:credentials", "Google Search Console connection", category, "critical",
        `Missing Search Console credentials (${creds.missing.join(", ")}). Daily SEO imports cannot run.`,
        { href, schedule: `${SEO_SYNC_CRON_SCHEDULE} UTC` }),
    ];
  }

  const [statesRes, sitesRes] = await Promise.all([
    db.from("seo_sync_state").select("*").order("site_id"),
    db.from("seo_sites").select("site_id,site_key,label,gsc_property,enabled,storage_budget_mb,max_db_gib").order("site_id"),
  ]);

  if (statesRes.error || sitesRes.error) {
    return [
      item("seo-ranking:schema", "SEO Ranking Centre tables", category, "unverified",
        "SEO Ranking Centre database tables are not yet available. Apply the migration before enabling sync.",
        { href, schedule: `${SEO_SYNC_CRON_SCHEDULE} UTC` }),
    ];
  }

  const stateById = new Map((statesRes.data || []).map((r) => [r.site_id, r]));
  const siteList = (sitesRes.data || []).length
    ? sitesRes.data
    : [
        { site_id: 1, site_key: "vanfinance", label: SEO_SITES.vanfinance.label, gsc_property: SEO_SITES.vanfinance.gscProperty, enabled: true, storage_budget_mb: 150, max_db_gib: 7.90 },
        { site_id: 2, site_key: "rent2buy", label: SEO_SITES.rent2buy.label, gsc_property: SEO_SITES.rent2buy.gscProperty, enabled: true, storage_budget_mb: 150, max_db_gib: 7.90 },
      ];

  const rows = [];
  for (const site of siteList) {
    const st = stateById.get(site.site_id);
    if (!st || st.last_status === "never_run") {
      rows.push(item(`seo-ranking:${site.site_key}`, `${site.label} · Search Console sync`, category, "unverified",
        `Not yet synchronised. Run Verify & Sample Measure in SEO Ranking Centre. Next scheduled run: ${nextScheduled}.`,
        { href, schedule: `${SEO_SYNC_CRON_SCHEDULE} UTC`, nextScheduledAt: nextScheduled }));
      continue;
    }

    const lastSuccessMs = st.last_success_at ? Date.parse(st.last_success_at) : NaN;
    const syncAgeHours = Number.isFinite(lastSuccessMs) ? (now.getTime() - lastSuccessMs) / 3600000 : null;
    const dataAgeDays = daysSinceIsoDate(st.latest_finalized_date, now);
    const staleData = dataAgeDays !== null && dataAgeDays > STALE_DATA_DAYS;
    const overdueSync = syncAgeHours !== null && syncAgeHours > OVERDUE_SYNC_HOURS;

    const storageMb = st.last_storage_bytes ? Number(st.last_storage_bytes) / 1048576 : null;
    const dbGib = st.last_db_total_bytes ? Number(st.last_db_total_bytes) / 1073741824 : null;
    const growthMb = st.daily_growth_bytes ? Number(st.daily_growth_bytes) / 1048576 : null;
    const dbCritical = dbGib !== null && dbGib >= DB_CRITICAL_GIB;
    const dbWarn = dbGib !== null && dbGib >= DB_WARNING_GIB;

    let state = "healthy";
    if (st.last_status === "auth_failed" || st.last_status === "failed" || dbCritical) state = "critical";
    else if (["rate_limited", "paused_budget", "partial", "incomplete", "warning"].includes(st.last_status) || staleData || overdueSync || dbWarn) state = "warning";
    else if (st.last_status === "running") state = "running";
    else if (!site.enabled) state = "disabled";

    const backfillPct = st.backfill_days_total > 0
      ? Math.min(100, Math.round((Number(st.backfill_days_completed || 0) / Number(st.backfill_days_total)) * 100))
      : 0;

    const parts = [
      st.latest_finalized_date ? `Latest finalised Google date: ${st.latest_finalized_date}` : "No finalised Google date yet",
      st.latest_provisional_date ? `Provisional: ${st.latest_provisional_date}` : null,
      `${Number(st.last_records_imported || 0).toLocaleString("en-GB")} records in last run`,
      `Backfill: ${st.backfill_status} (${backfillPct}%)`,
      storageMb !== null ? `SEO storage: ${storageMb.toFixed(1)} / ${site.storage_budget_mb || 150} MiB` : null,
      dbGib !== null ? `DB total: ${dbGib.toFixed(2)} GiB` : null,
      growthMb !== null && growthMb > 0 ? `Last growth: +${growthMb.toFixed(2)} MiB` : null,
      `Next run: ${nextScheduled.slice(0, 16).replace("T", " ")} UTC`,
      staleData ? `Stale data warning (${dataAgeDays}d old)` : null,
      overdueSync ? `Sync overdue (${Math.round(syncAgeHours)}h since last success)` : null,
      st.last_error ? `Issue (${st.last_error_kind}): ${st.last_error}` : null,
    ].filter(Boolean);

    rows.push(item(`seo-ranking:${site.site_key}`, `${site.label} · Search Console sync`, category, state, parts.join(" · "), {
      href,
      lastAt: st.last_success_at || st.last_attempt_at || null,
      schedule: `${SEO_SYNC_CRON_SCHEDULE} UTC`,
      nextScheduledAt: nextScheduled,
      source: "Google Search Console sync state",
    }));
  }

  return rows;
}
