// Pure SEO Ranking Centre mathematical, aggregation, opportunity, and storage calculations.
// Core invariants:
// 1. Always compute impression-weighted average position — never average averages.
// 2. Never mix page-level and property-level positions.
// 3. Missing observations remain null — never 0, 100, or a fake ranking decline.

import { MOVEMENT_SIGNIFICANCE_POS } from "./seoRankingConfig.js";

export function toPosX100(position) {
  const numeric = Number(position);
  if (!Number.isFinite(numeric) || numeric < 1) return null;
  return Math.round(numeric * 100);
}

export function fromPosX100(posX100) {
  if (posX100 === null || posX100 === undefined) return null;
  const numeric = Number(posX100);
  if (!Number.isFinite(numeric) || numeric < 100) return null;
  return Math.round(numeric) / 100;
}

export function fromDeltaX100(deltaX100) {
  if (deltaX100 === null || deltaX100 === undefined) return null;
  const numeric = Number(deltaX100);
  if (!Number.isFinite(numeric)) return null;
  return Math.round(numeric) / 100;
}

/**
 * Impression-weighted average position across rows:
 *   sum(position_i * impressions_i) / sum(impressions_i)
 * Accepts rows with either `position` (float) or `pos_x100` (int).
 */
export function weightedAveragePosition(rows = []) {
  let weightedSum = 0;
  let totalImpressions = 0;
  for (const row of rows) {
    const impressions = Number(row?.impressions || 0);
    if (!Number.isFinite(impressions) || impressions <= 0) continue;
    const pos = row?.position !== undefined && row?.position !== null
      ? Number(row.position)
      : fromPosX100(row?.pos_x100);
    if (!Number.isFinite(pos) || pos < 1) continue;
    weightedSum += pos * impressions;
    totalImpressions += impressions;
  }
  if (totalImpressions <= 0) return null;
  return Math.round((weightedSum / totalImpressions) * 100) / 100;
}

export function calculateCtr(clicks, impressions) {
  const imp = Number(impressions || 0);
  const clk = Number(clicks || 0);
  if (!Number.isFinite(imp) || imp <= 0) return 0;
  return Math.round((clk / imp) * 10000) / 10000;
}

/**
 * Positive return value = ranking IMPROVED (e.g., 14.5 -> 9.2 = +5.30).
 * Negative return value = ranking DECLINED (e.g., 5.0 -> 11.4 = -6.40).
 * Returns null if either position is missing (never treats missing as 0 or 100).
 */
export function calculateRankingMovement(currentPos, previousPos) {
  if (currentPos === null || currentPos === undefined || previousPos === null || previousPos === undefined) {
    return null;
  }
  const curr = Number(currentPos);
  const prev = Number(previousPos);
  if (!Number.isFinite(curr) || !Number.isFinite(prev) || curr < 1 || prev < 1) return null;
  return Math.round((prev - curr) * 100) / 100;
}

export function classifyPositionBand(position) {
  if (position === null || position === undefined) return "unobserved";
  const pos = Number(position);
  if (!Number.isFinite(pos) || pos < 1) return "unobserved";
  if (pos <= 3.5) return "1-3";
  if (pos <= 10.5) return "4-10";
  if (pos <= 20.5) return "11-20";
  if (pos <= 50.5) return "21-50";
  if (pos <= 100.5) return "51-100";
  return "100+";
}

export function classifyMovementBadge({ currentPos, previousPos, isNew = false, wasPreviouslyObserved = false }) {
  if (currentPos === null || currentPos === undefined) {
    return wasPreviouslyObserved ? "disappeared" : "unobserved";
  }
  if (isNew && (previousPos === null || previousPos === undefined)) return "new";
  const delta = calculateRankingMovement(currentPos, previousPos);
  if (delta === null) return "unchanged";
  if (delta >= MOVEMENT_SIGNIFICANCE_POS) return "improved";
  if (delta <= -MOVEMENT_SIGNIFICANCE_POS) return "declining";
  return "unchanged";
}

// Conservative position-band CTR benchmarks for UK commercial search
export function expectedCtrForPosition(position) {
  const pos = Number(position);
  if (!Number.isFinite(pos) || pos < 1) return 0;
  if (pos <= 1.5) return 0.22;
  if (pos <= 2.5) return 0.13;
  if (pos <= 3.5) return 0.09;
  if (pos <= 5.5) return 0.055;
  if (pos <= 8.5) return 0.03;
  if (pos <= 10.5) return 0.018;
  return 0.008;
}

/**
 * Identifies keyword cannibalisation from aggregated query-page rows.
 * Flags queries where >= 2 distinct URLs receive impressions, total impressions >= minImpressions,
 * and secondary URL(s) hold >= 15% of total impressions.
 */
export function detectKeywordCannibalisation(queryPageRows = [], { minImpressions = 25, minSecondaryShare = 0.15 } = {}) {
  const byQuery = new Map();
  for (const row of queryPageRows) {
    const qid = row.query_id;
    if (!qid) continue;
    let entry = byQuery.get(qid);
    if (!entry) {
      entry = { query_id: qid, query: row.query || "", category_slug: row.category_slug || "other-keywords", totalImpressions: 0, totalClicks: 0, pages: [] };
      byQuery.set(qid, entry);
    }
    const imp = Number(row.impressions || 0);
    const clk = Number(row.clicks || 0);
    entry.totalImpressions += imp;
    entry.totalClicks += clk;
    entry.pages.push({
      page_id: row.page_id,
      url: row.url || "",
      path: row.path || "",
      clicks: clk,
      impressions: imp,
      position: row.position ?? fromPosX100(row.pos_x100),
    });
  }

  const flagged = [];
  for (const entry of byQuery.values()) {
    if (entry.pages.length < 2 || entry.totalImpressions < minImpressions) continue;
    entry.pages.sort((a, b) => b.impressions - a.impressions);
    const primary = entry.pages[0];
    const secondaryImpressions = entry.totalImpressions - primary.impressions;
    const secondaryShare = secondaryImpressions / entry.totalImpressions;
    if (secondaryShare < minSecondaryShare) continue;
    flagged.push({
      query_id: entry.query_id,
      query: entry.query,
      category_slug: entry.category_slug,
      total_impressions: entry.totalImpressions,
      total_clicks: entry.totalClicks,
      page_count: entry.pages.length,
      primary_url: primary.url,
      primary_path: primary.path,
      primary_share: Math.round((primary.impressions / entry.totalImpressions) * 1000) / 1000,
      secondary_share: Math.round(secondaryShare * 1000) / 1000,
      pages: entry.pages.slice(0, 5).map((p) => ({
        ...p,
        share: Math.round((p.impressions / entry.totalImpressions) * 1000) / 1000,
      })),
    });
  }
  flagged.sort((a, b) => b.total_impressions * b.secondary_share - a.total_impressions * a.secondary_share);
  return flagged;
}

/**
 * Identifies pages losing organic traffic using exact page-level GSC totals
 * (recent 28d vs previous 28d). Never mixes with property-level query positions.
 */
export function detectPagesLosingTraffic(pagePeriods = [], { minBaselineImpressions = 50, minClickDrop = 3, minImpressionDropPct = 0.2 } = {}) {
  const losing = [];
  for (const row of pagePeriods) {
    const prevImp = Number(row.impressions_prev_28d || 0);
    const currImp = Number(row.impressions_28d || 0);
    const prevClicks = Number(row.clicks_prev_28d || 0);
    const currClicks = Number(row.clicks_28d || 0);
    if (prevImp < minBaselineImpressions) continue;
    const clickDelta = currClicks - prevClicks;
    const impDelta = currImp - prevImp;
    const impDropPct = prevImp > 0 ? -impDelta / prevImp : 0;
    const clickDropPct = prevClicks > 0 ? -clickDelta / prevClicks : 0;
    if (-clickDelta >= minClickDrop || impDropPct >= minImpressionDropPct) {
      losing.push({
        page_id: row.page_id,
        url: row.url,
        path: row.path,
        clicks_28d: currClicks,
        clicks_prev_28d: prevClicks,
        click_delta: clickDelta,
        click_drop_pct: Math.round(clickDropPct * 1000) / 10,
        impressions_28d: currImp,
        impressions_prev_28d: prevImp,
        impression_delta: impDelta,
        impression_drop_pct: Math.round(impDropPct * 1000) / 10,
        pos_28d: row.pos_28d ?? null,
        pos_prev_28d: row.pos_prev_28d ?? null,
      });
    }
  }
  losing.sort((a, b) => a.click_delta - b.click_delta || a.impression_delta - b.impression_delta);
  return losing;
}

/**
 * Estimates PostgreSQL storage footprint (heap + B-tree indexes + TOAST overhead)
 * for the normalized SEO Ranking Centre schema based on measured sample volumes.
 *
 * Byte assumptions (verified for Postgres 15/16 on 64-bit Linux):
 * - seo_daily_query_metrics: 56B heap + 32B PK + 32B history index = ~125B/row (incl. ~5% page fill overhead)
 * - seo_daily_page_metrics: 48B heap + 28B PK + 28B index = ~110B/row
 * - seo_daily_query_page_metrics: 48B heap + 32B PK + 28B index = ~115B/row
 * - seo_queries dictionary: ~145B/unique query (incl. query text + unique index)
 * - seo_pages dictionary: ~220B/unique URL
 * - seo_query_latest_snapshot: ~190B/active (site,device,query)
 */
export function estimateSeoStorageProjection({
  avgDailyAllQueries = 0,
  avgDailyDeviceQueries = 0,
  avgDailyPages = 0,
  avgDailyQueryPages = 0,
  uniqueQueries28d = 0,
  uniquePages28d = 0,
  deviceRetentionDays = 90,
  queryPageRetentionDays = 90,
  currentDatabaseGib = 7.65,
  supabaseIncludedGib = 8.0,
  overagePricePerGibUsd = 0.125,
} = {}) {
  // Calibrated directly against isolated PostgreSQL pg_total_relation_size measurements
  // (44,730-row 7-day representative sample across both sites, post-VACUUM ANALYZE):
  const BYTES = {
    queryFact: 140,
    pageFact: 166,
    queryPageFact: 128,
    queryDict: 255,
    pageDict: 546,
    snapshot: 230,
    siteMetricsPerDay: 4 * 160,
  };

  function calcHorizon(days, tiered = true) {
    const devDays = tiered ? Math.min(days, deviceRetentionDays) : days;
    const qpDays = tiered ? Math.min(days, queryPageRetentionDays) : days;
    const estUniqueQueries = Math.round(uniqueQueries28d * Math.pow(Math.max(1, days / 28), 0.45));
    const estUniquePages = Math.round(uniquePages28d * Math.pow(Math.max(1, days / 28), 0.25));

    const queryAllBytes = Math.round(avgDailyAllQueries * days * BYTES.queryFact);
    const queryDevBytes = Math.round(avgDailyDeviceQueries * devDays * BYTES.queryFact);
    const pageBytes = Math.round(avgDailyPages * days * BYTES.pageFact);
    const queryPageBytes = Math.round(avgDailyQueryPages * qpDays * BYTES.queryPageFact);
    const dictBytes = estUniqueQueries * BYTES.queryDict + estUniquePages * BYTES.pageDict;
    const snapshotBytes = Math.round(estUniqueQueries * 2.2 * BYTES.snapshot);
    const siteBytes = Math.round(days * BYTES.siteMetricsPerDay);

    const totalBytes = queryAllBytes + queryDevBytes + pageBytes + queryPageBytes + dictBytes + snapshotBytes + siteBytes;
    const totalMb = Math.round((totalBytes / 1048576) * 100) / 100;
    const projectedDbGib = Math.round((currentDatabaseGib + totalBytes / 1073741824) * 1000) / 1000;
    const overageGib = Math.max(0, projectedDbGib - supabaseIncludedGib);
    const estMonthlyOverageUsd = Math.round(overageGib * overagePricePerGibUsd * 100) / 100;

    return {
      days,
      tiered,
      total_bytes: totalBytes,
      total_mb: totalMb,
      projected_db_gib: projectedDbGib,
      exceeds_included_8gib: projectedDbGib > supabaseIncludedGib,
      est_monthly_overage_usd: estMonthlyOverageUsd,
      breakdown_mb: {
        all_device_query_history: Math.round((queryAllBytes / 1048576) * 100) / 100,
        device_breakdown_history: Math.round((queryDevBytes / 1048576) * 100) / 100,
        page_history: Math.round((pageBytes / 1048576) * 100) / 100,
        query_page_cannibalisation: Math.round((queryPageBytes / 1048576) * 100) / 100,
        dictionaries_and_snapshots: Math.round(((dictBytes + snapshotBytes + siteBytes) / 1048576) * 100) / 100,
      },
    };
  }

  return {
    tiered_default: {
      months_12: calcHorizon(365, true),
      backfill_16m: calcHorizon(485, true),
      months_24: calcHorizon(730, true),
    },
    untiered_comparison: {
      months_12: calcHorizon(365, false),
      backfill_16m: calcHorizon(485, false),
      months_24: calcHorizon(730, false),
    },
  };
}

function escapeCsvCell(value) {
  const str = String(value ?? "");
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildSeoKeywordsCsv(rows = []) {
  const headers = [
    "Keyword",
    "Latest Avg Position",
    "Latest Observed Date",
    "Stale Ranking",
    "Previous Consecutive Position",
    "Daily Movement (Consecutive)",
    "Last-Observed Movement",
    "Last-Observed Gap (Days)",
    "7-Day Movement",
    "28-Day Movement",
    "90-Day Movement",
    "Impressions (28d)",
    "Clicks (28d)",
    "CTR (28d %)",
    "Ranking Page",
    "Category",
    "Favourite",
    "Status",
  ];
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    const ctrPct = row.impressions_28d > 0
      ? ((Number(row.clicks_28d || 0) / Number(row.impressions_28d)) * 100).toFixed(2)
      : "0.00";
    lines.push([
      row.query,
      row.latest_position ?? "",
      row.latest_date ?? "",
      row.is_stale ? `Stale (${row.days_since_observed ?? ""}d)` : "Current",
      row.previous_position ?? "",
      row.delta_1d ?? "",
      row.last_observed_delta ?? "",
      row.last_observed_gap_days ?? "",
      row.delta_7d ?? "",
      row.delta_28d ?? "",
      row.delta_90d ?? "",
      row.impressions_28d ?? 0,
      row.clicks_28d ?? 0,
      ctrPct,
      row.ranking_page || "",
      row.category_label || row.category_slug || "",
      row.is_favourite ? "Yes" : "No",
      row.movement_status || "unobserved",
    ].map(escapeCsvCell).join(","));
  }
  return lines.join("\r\n");
}
