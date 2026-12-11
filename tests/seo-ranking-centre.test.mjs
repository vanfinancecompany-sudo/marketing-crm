import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  DEFAULT_STORAGE_BUDGET_MB,
  SEO_SITES,
  SEO_SITE_LIST,
  assertDatabaseWriteAllowed,
  assertNoOverlappingProperties,
  isPreviewWriteBlocked,
  resolveDeviceCode,
  resolveSeoSite,
  resolveSupabaseCredentials,
} from "../lib/seoRankingConfig.js";
import {
  assertBackfillEligibility,
  classifySyncErrorKind,
  derivePostImportOutcome,
  evaluateStorageCapacity,
  measureLiveStorage,
  parseStrictStorageNumber,
  summarizeSyncOutcomeError,
} from "../lib/seoRankingSync.js";
import { classifyReceipt } from "../lib/cronHealthTelemetry.js";
import {
  DEFAULT_SEO_CATEGORIES,
  classifySeoKeyword,
} from "../lib/seoRankingCategories.js";
import {
  buildSeoKeywordsCsv,
  calculateCtr,
  calculateRankingMovement,
  classifyMovementBadge,
  classifyPositionBand,
  detectKeywordCannibalisation,
  detectPagesLosingTraffic,
  estimateSeoStorageProjection,
  weightedAveragePosition,
} from "../lib/seoRankingMath.js";
import {
  discoverLatestGscDates,
  findMatchingGscPermission,
  querySearchAnalyticsAll,
} from "../lib/seoRankingGsc.js";
import { seoRankingHealthRows } from "../lib/seoRankingHealth.js";
import { authorizeSeoSync } from "../api/seo-ranking-sync.js";
import { authorizeSeoCentre, persistSampleVerificationResults } from "../api/seo-ranking-centre.js";

test("verified properties are strictly separated and overlapping domain/URL-prefix properties are rejected", () => {
  assert.equal(SEO_SITES.vanfinance.gscProperty, "https://www.vanfinancecompany.co.uk/");
  assert.equal(SEO_SITES.rent2buy.gscProperty, "sc-domain:rent2buyvans.co.uk");
  assert.equal(assertNoOverlappingProperties(SEO_SITE_LIST.map((s) => s.gscProperty)), true);

  assert.throws(
    () => assertNoOverlappingProperties(["https://www.rent2buyvans.co.uk/", "sc-domain:rent2buyvans.co.uk"]),
    /Overlapping Search Console properties/,
  );
  assert.throws(
    () => assertNoOverlappingProperties(["https://www.vanfinancecompany.co.uk/", "sc-domain:vanfinancecompany.co.uk"]),
    /Overlapping Search Console properties/,
  );
  assert.equal(resolveSeoSite("vanfinance").siteId, 1);
  assert.equal(resolveSeoSite("rent2buy").siteId, 2);
  assert.equal(resolveSeoSite("unknown"), null);
  assert.equal(resolveDeviceCode("mobile"), 2);
  assert.equal(resolveDeviceCode("tablet"), 3);
});

test("impression-weighted average position never averages averages", () => {
  const weighted = weightedAveragePosition([
    { position: 2.0, impressions: 900 },
    { position: 22.0, impressions: 100 },
  ]);
  // Simple average would be 12.0; impression-weighted must be (1800 + 2200) / 1000 = 4.0
  assert.equal(weighted, 4.0);
  assert.equal(weightedAveragePosition([{ position: 5.0, impressions: 0 }]), null);
  assert.equal(calculateCtr(15, 300), 0.05);
  assert.equal(calculateCtr(0, 0), 0);
});

test("missing data is never treated as position 0, position 100, or a confirmed decline", () => {
  assert.equal(calculateRankingMovement(null, 8.5), null);
  assert.equal(calculateRankingMovement(8.5, null), null);
  assert.equal(calculateRankingMovement(0, 8.5), null);
  assert.equal(classifyPositionBand(null), "unobserved");
  assert.equal(classifyPositionBand(0), "unobserved");
  assert.equal(classifyMovementBadge({ currentPos: null, previousPos: 5.0, wasPreviouslyObserved: false }), "unobserved");
  assert.equal(classifyMovementBadge({ currentPos: null, previousPos: 5.0, wasPreviouslyObserved: true }), "disappeared");

  // Positive movement = improved (position number decreased)
  assert.equal(calculateRankingMovement(6.2, 11.5), 5.3);
  assert.equal(classifyMovementBadge({ currentPos: 6.2, previousPos: 11.5 }), "improved");

  // Negative movement = declined (position number increased)
  assert.equal(calculateRankingMovement(14.8, 9.0), -5.8);
  assert.equal(classifyMovementBadge({ currentPos: 14.8, previousPos: 9.0 }), "declining");

  // Tiny noise < 0.3 stays unchanged
  assert.equal(classifyMovementBadge({ currentPos: 8.1, previousPos: 8.0 }), "unchanged");

  // Newly discovered keyword gets blue 'new' badge
  assert.equal(classifyMovementBadge({ currentPos: 12.4, previousPos: null, isNew: true }), "new");
});

test("commercial keyword auto-classification covers both websites accurately", () => {
  assert.equal(DEFAULT_SEO_CATEGORIES.vanfinance.length, 10);
  assert.equal(DEFAULT_SEO_CATEGORIES.rent2buy.length, 10);

  assert.equal(classifySeoKeyword("vanfinance", "bad credit van finance uk"), "bad-credit-van-finance");
  assert.equal(classifySeoKeyword("vanfinance", "van finance with ccj and iva"), "ccj-and-iva");
  assert.equal(classifySeoKeyword("vanfinance", "no deposit van finance"), "no-deposit");
  assert.equal(classifySeoKeyword("vanfinance", "self employed van finance"), "self-employed");
  assert.equal(classifySeoKeyword("vanfinance", "ford transit custom finance"), "vehicle-specific-finance");
  assert.equal(classifySeoKeyword("vanfinance", "van dealers manchester"), "regional-finance-searches");
  assert.equal(classifySeoKeyword("vanfinance", "something completely unrelated"), "other-keywords");

  assert.equal(classifySeoKeyword("rent2buy", "rent to buy vans uk"), "rent-to-buy-vans");
  assert.equal(classifySeoKeyword("rent2buy", "rent to own van deals"), "rent-to-own-vans");
  assert.equal(classifySeoKeyword("rent2buy", "no credit check van hire"), "no-credit-check-vans");
  assert.equal(classifySeoKeyword("rent2buy", "bad credit van rental"), "bad-credit-van-rental");
  assert.equal(classifySeoKeyword("rent2buy", "long term van hire"), "long-term-rental");
  assert.equal(classifySeoKeyword("rent2buy", "vauxhall vivaro lwb"), "vehicle-specific-rental");
});

test("keyword cannibalisation and pages losing traffic apply impression thresholds", () => {
  const cannib = detectKeywordCannibalisation([
    { query_id: 1, query: "bad credit van finance", page_id: 10, url: "https://www.vanfinancecompany.co.uk/bad-credit", path: "/bad-credit", clicks: 12, impressions: 200, position: 6.1 },
    { query_id: 1, query: "bad credit van finance", page_id: 11, url: "https://www.vanfinancecompany.co.uk/poor-credit", path: "/poor-credit", clicks: 3, impressions: 80, position: 9.4 },
    // Below min secondary share (2%) — should NOT be flagged
    { query_id: 2, query: "van finance", page_id: 10, url: "https://www.vanfinancecompany.co.uk/", path: "/", clicks: 50, impressions: 500, position: 3.1 },
    { query_id: 2, query: "van finance", page_id: 12, url: "https://www.vanfinancecompany.co.uk/about", path: "/about", clicks: 0, impressions: 5, position: 18.0 },
  ], { minImpressions: 25, minSecondaryShare: 0.15 });

  assert.equal(cannib.length, 1);
  assert.equal(cannib[0].query_id, 1);
  assert.equal(cannib[0].page_count, 2);
  assert.ok(cannib[0].secondary_share > 0.25);

  const losing = detectPagesLosingTraffic([
    { page_id: 1, url: "https://www.vanfinancecompany.co.uk/bad-credit", path: "/bad-credit", clicks_28d: 40, clicks_prev_28d: 85, impressions_28d: 1200, impressions_prev_28d: 2400, pos_28d: 8.5, pos_prev_28d: 5.2 },
    { page_id: 2, url: "https://www.vanfinancecompany.co.uk/tiny", path: "/tiny", clicks_28d: 0, clicks_prev_28d: 2, impressions_28d: 5, impressions_prev_28d: 10, pos_28d: 15, pos_prev_28d: 14 },
  ]);
  assert.equal(losing.length, 1);
  assert.equal(losing[0].page_id, 1);
  assert.equal(losing[0].click_delta, -45);
});

test("storage projection accurately compares tiered vs untiered footprints against 8 GiB threshold", () => {
  const proj = estimateSeoStorageProjection({
    avgDailyAllQueries: 1500,
    avgDailyDeviceQueries: 2000,
    avgDailyPages: 250,
    avgDailyQueryPages: 2500,
    uniqueQueries28d: 8000,
    uniquePages28d: 400,
    currentDatabaseGib: 7.65,
  });
  assert.ok(proj.tiered_default.months_12.total_mb < proj.untiered_comparison.months_12.total_mb);
  assert.ok(proj.tiered_default.months_24.total_mb < proj.untiered_comparison.months_24.total_mb);
  assert.equal(typeof proj.tiered_default.months_12.est_monthly_overage_usd, "number");
});

test("CSV export neutralizes spreadsheet formula injection", () => {
  const csv = buildSeoKeywordsCsv([
    {
      query: "=CMD|' /C calc'!A0",
      latest_position: 4.2,
      previous_position: 5.0,
      delta_1d: 0.8,
      delta_7d: 1.2,
      delta_28d: null,
      delta_90d: null,
      impressions_28d: 100,
      clicks_28d: 10,
      ranking_page: "https://www.vanfinancecompany.co.uk/",
      category_label: "Other keywords",
      is_favourite: true,
      movement_status: "improved",
    },
  ]);
  assert.ok(csv.includes("'=CMD"));
  assert.ok(csv.includes("10.00"));
});

test("GSC client paginates cleanly with UK filter and distinguishes finalized vs provisional dates", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (body.dimensions.includes("date")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rows: body.dataState === "final"
            ? [{ keys: ["2026-12-07"] }, { keys: ["2026-12-08"] }]
            : [{ keys: ["2026-12-07"] }, { keys: ["2026-12-08"] }, { keys: ["2026-12-09"] }],
        }),
      };
    }
    const count = body.startRow === 0 ? 25000 : 12;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        rows: Array.from({ length: count }, (_, i) => ({
          keys: [`query-${body.startRow + i}`],
          clicks: 1,
          impressions: 10,
          ctr: 0.1,
          position: 5.5,
        })),
      }),
    };
  };

  const dates = await discoverLatestGscDates({
    siteUrl: SEO_SITES.vanfinance.gscProperty,
    token: "test-token",
    fetchImpl,
  });
  assert.equal(dates.latestFinalizedDate, "2026-12-08");
  assert.equal(dates.latestProvisionalDate, "2026-12-09");

  const paged = await querySearchAnalyticsAll({
    siteUrl: SEO_SITES.rent2buy.gscProperty,
    token: "test-token",
    startDate: "2026-12-08",
    endDate: "2026-12-08",
    dimensions: ["query"],
    pageDelayMs: 0,
    fetchImpl,
  });
  assert.equal(paged.rows.length, 25012);
  assert.equal(paged.pagesFetched, 2);
  assert.equal(calls.at(-1).body.dimensionFilterGroups[0].filters[0].expression, "gbr");
});

test("all new API endpoints strictly enforce authentication", () => {
  const env = { CRON_SECRET: "cron-secret-value", MARKETING_CUSTOMER_DATABASE_API_KEY: "crm-secret-value" };
  assert.equal(authorizeSeoSync({ headers: {} }, env), "");
  assert.equal(authorizeSeoSync({ headers: { authorization: "Bearer wrong" } }, env), "");
  assert.equal(authorizeSeoSync({ headers: { authorization: "Bearer cron-secret-value" } }, env), "cron");
  assert.equal(authorizeSeoSync({ headers: { "x-marketing-customer-database-key": "crm-secret-value" } }, env), "operator");

  assert.equal(authorizeSeoCentre({ headers: {} }, env), false);
  assert.equal(authorizeSeoCentre({ headers: { "x-marketing-customer-database-key": "wrong" } }, env), false);
  assert.equal(authorizeSeoCentre({ headers: { "x-marketing-customer-database-key": "crm-secret-value" } }, env), true);
});

test("Agent Health Centre reports sync status, stale data, auth failures, and backfill progress", async () => {
  const item = (key, label, category, state, detail, extra = {}) => ({ key, label, category, state, detail, ...extra });
  const env = {
    GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "id",
    GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "sec",
    GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN: "ref",
  };
  const mockDb = {
    from(table) {
      return {
        select() {
          return {
            order: async () => table === "seo_sites"
              ? {
                  data: [
                    { site_id: 1, site_key: "vanfinance", label: "Van Finance Company", gsc_property: SEO_SITES.vanfinance.gscProperty, enabled: true, storage_budget_mb: 150 },
                    { site_id: 2, site_key: "rent2buy", label: "Rent2Buy Vans", gsc_property: SEO_SITES.rent2buy.gscProperty, enabled: true, storage_budget_mb: 150 },
                  ],
                  error: null,
                }
              : {
                  data: [
                    { site_id: 1, last_status: "success", last_success_at: "2026-12-10T06:05:00Z", latest_finalized_date: "2026-12-08", last_records_imported: 4200, backfill_status: "running", backfill_days_completed: 100, backfill_days_total: 485, last_storage_bytes: 25 * 1048576 },
                    { site_id: 2, last_status: "auth_failed", last_attempt_at: "2026-12-10T06:05:00Z", latest_finalized_date: "2026-12-01", last_records_imported: 0, last_error_kind: "auth", last_error: "Token expired", backfill_status: "sample_pending", backfill_days_completed: 0, backfill_days_total: 485 },
                  ],
                  error: null,
                },
          };
        },
      };
    },
  };

  const rows = await seoRankingHealthRows(item, mockDb, { now: new Date("2026-12-10T10:00:00Z"), environment: env });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, "healthy");
  assert.ok(rows[0].detail.includes("2026-12-08"));
  assert.ok(rows[0].detail.includes("21%"));
  assert.equal(rows[1].state, "critical");
  assert.ok(rows[1].detail.includes("Token expired"));
});

test("migration enforces RLS, revokes public/anon access, wires /seo-ranking-centre, and removes silent API truncation", () => {
  const sql = fs.readFileSync(new URL("../supabase/migrations/20261211090000_seo_ranking_centre.sql", import.meta.url), "utf8");
  assert.ok(sql.includes("enable row level security"));
  assert.ok(sql.includes("from public, anon, authenticated"));
  assert.ok(sql.includes("set search_path = ''"));
  assert.ok(sql.includes("seo_commit_staged_date"));
  assert.ok(sql.includes("seo_get_overview_aggregates"));
  assert.ok(sql.includes("seo_query_keywords_page"));
  assert.ok(sql.includes("seo_get_opportunities"));
  assert.ok(sql.includes("and is_finalized = true"));
  assert.ok(sql.includes("last_observed_delta_x100"));

  const apiSrc = fs.readFileSync(new URL("../api/seo-ranking-centre.js", import.meta.url), "utf8");
  assert.equal(apiSrc.includes("maxRows = 15000"), false, "Silent 15,000 snapshot cap must be removed");
  assert.equal(apiSrc.includes(".limit(10000)"), false, "Silent 10,000 opportunity cap must be removed");
  assert.ok(apiSrc.includes("assertDatabaseWriteAllowed"));
  assert.ok(apiSrc.includes("assertBackfillEligibility"));

  const nav = fs.readFileSync(new URL("../public/shared/sidebar-navigation.js", import.meta.url), "utf8");
  const app = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.ok(nav.includes('path: "/seo-ranking-centre"'));
  assert.ok(app.includes('case "SEO Ranking Centre":'));
});

test("Preview write protection requires distinct URL and distinct credentials with zero fallback to production", () => {
  const sharedPreviewEnv = {
    VERCEL_ENV: "preview",
    SUPABASE_URL: "https://prod.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "prod-key",
  };
  assert.equal(isPreviewWriteBlocked(sharedPreviewEnv), true);
  assert.throws(() => assertDatabaseWriteAllowed(sharedPreviewEnv), /Database writes are blocked in Vercel Preview/);
  assert.throws(() => resolveSupabaseCredentials(sharedPreviewEnv, { forWrite: true }), /Refusing to fall back to production/);

  // Distinct URL WITHOUT distinct Preview service key must still block and never fall back to prod credentials
  const urlWithoutKey = {
    ...sharedPreviewEnv,
    SEO_ALLOW_PREVIEW_DB_WRITES: "true",
    SEO_PREVIEW_SUPABASE_URL: "https://preview-isolated.supabase.co",
  };
  assert.equal(isPreviewWriteBlocked(urlWithoutKey), true);
  assert.throws(() => assertDatabaseWriteAllowed(urlWithoutKey), /Database writes are blocked in Vercel Preview/);
  assert.throws(() => resolveSupabaseCredentials(urlWithoutKey, { forWrite: false }), /Refusing to fall back to production/);
  assert.throws(() => resolveSupabaseCredentials(urlWithoutKey, { forWrite: true }), /Refusing to fall back to production/);

  // Distinct URL WITH production service key reused must still block
  const reusedProdKey = {
    ...urlWithoutKey,
    SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY: "prod-key",
  };
  assert.equal(isPreviewWriteBlocked(reusedProdKey), true);
  assert.throws(() => resolveSupabaseCredentials(reusedProdKey, { forWrite: true }), /Refusing to fall back to production/);

  // Same URL even with distinct key must still block
  const sameUrl = {
    ...sharedPreviewEnv,
    SEO_ALLOW_PREVIEW_DB_WRITES: "true",
    SEO_PREVIEW_SUPABASE_URL: "https://prod.supabase.co",
    SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY: "preview-key",
  };
  assert.equal(isPreviewWriteBlocked(sameUrl), true);
  assert.throws(() => resolveSupabaseCredentials(sameUrl, { forWrite: true }), /Refusing to fall back to production/);

  // Distinct isolated Preview DB URL + distinct matching key + explicit allow flag permits writes
  const isolatedPreviewEnv = {
    ...sharedPreviewEnv,
    SEO_ALLOW_PREVIEW_DB_WRITES: "true",
    SEO_PREVIEW_SUPABASE_URL: "https://preview-isolated.supabase.co",
    SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY: "preview-key",
  };
  assert.equal(isPreviewWriteBlocked(isolatedPreviewEnv), false);
  assert.equal(assertDatabaseWriteAllowed(isolatedPreviewEnv), true);
  const resolved = resolveSupabaseCredentials(isolatedPreviewEnv, { forWrite: true });
  assert.equal(resolved.url, "https://preview-isolated.supabase.co");
  assert.equal(resolved.serviceRoleKey, "preview-key");
  assert.equal(resolved.isolatedPreview, true);
  assert.equal(isPreviewWriteBlocked({ VERCEL_ENV: "production", SUPABASE_URL: "https://prod.supabase.co" }), false);
});

test("storage protection fails closed on null, missing, empty, boolean, negative, or zero-DB measurements", async () => {
  // Strict number parser rejects JS coercible falsy/negative/non-numeric values before Number()
  for (const bad of [null, undefined, "", "   ", false, true, -1, -0.01, NaN, Infinity, {}, [], "12abc"]) {
    assert.equal(parseStrictStorageNumber(bad), null, `Expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseStrictStorageNumber(0, { positive: false }), 0);
  assert.equal(parseStrictStorageNumber(0, { positive: true }), null);
  assert.equal(parseStrictStorageNumber("12.5", { positive: true }), 12.5);

  // measureLiveStorage fails closed on null, missing, negative, empty string, or zero total DB size
  const badPayloads = [
    null,
    {},
    { seo_total_bytes: null, seo_total_mb: 5, database_total_bytes: 1000, database_total_gib: 7.65 },
    { seo_total_bytes: "", seo_total_mb: "", database_total_bytes: 1000, database_total_gib: 7.65 },
    { seo_total_bytes: false, seo_total_mb: 0, database_total_bytes: 1000, database_total_gib: 7.65 },
    { seo_total_bytes: -10, seo_total_mb: -1, database_total_bytes: 1000, database_total_gib: 7.65 },
    { seo_total_bytes: 100, seo_total_mb: 0.1, database_total_bytes: 0, database_total_gib: 0 },
  ];
  for (const payload of badPayloads) {
    const res = await measureLiveStorage({ rpc: async () => ({ data: payload, error: null }) });
    assert.equal(res.ok, false, `Expected fail-closed for payload ${JSON.stringify(payload)}`);
  }

  // evaluateStorageCapacity also fails closed if malformed values are passed directly
  assert.equal(evaluateStorageCapacity({ ok: true, seo_total_mb: null, database_total_gib: 7.65 }, { mode: "backfill" }).allowed, false);
  assert.equal(evaluateStorageCapacity({ ok: true, seo_total_mb: -5, database_total_gib: 7.65 }, { mode: "backfill" }).allowed, false);
  assert.equal(evaluateStorageCapacity({ ok: true, seo_total_mb: 10, database_total_gib: 0 }, { mode: "backfill" }).allowed, false);

  // Measurement failure must halt backfill fail-closed (never coerce to 0)
  const failed = evaluateStorageCapacity({ ok: false, error: "RPC timeout" }, { mode: "backfill" });
  assert.equal(failed.allowed, false);
  assert.match(failed.reason, /fail-closed/i);

  // Projected next chunk pushing SEO tables over 150 MiB ceiling must halt backfill
  const seoOver = evaluateStorageCapacity(
    { ok: true, seo_total_mb: 149.2, database_total_gib: 7.70 },
    { budgetMb: 150, maxDbGib: 7.90, projectedWriteMb: 1.5, mode: "backfill" },
  );
  assert.equal(seoOver.allowed, false);

  // Projected next chunk pushing overall DB over 7.90 GiB must halt backfill even if SEO tables are small
  const dbOver = evaluateStorageCapacity(
    { ok: true, seo_total_mb: 25, database_total_gib: 7.899 },
    { budgetMb: 150, maxDbGib: 7.90, projectedWriteMb: 2.0, mode: "backfill" },
  );
  assert.equal(dbOver.allowed, false);

  // Ongoing daily sync warns at 7.86 GiB and halts at 7.95 GiB critical ceiling
  const dailyWarn = evaluateStorageCapacity(
    { ok: true, seo_total_mb: 40, database_total_gib: 7.86 },
    { budgetMb: 150, maxDbGib: 7.90, projectedWriteMb: 0.5, mode: "daily" },
  );
  assert.equal(dailyWarn.allowed, true);
  assert.equal(dailyWarn.severity, "warning");

  const dailyCrit = evaluateStorageCapacity(
    { ok: true, seo_total_mb: 40, database_total_gib: 7.95 },
    { budgetMb: 150, maxDbGib: 7.90, projectedWriteMb: 0.5, mode: "daily" },
  );
  assert.equal(dailyCrit.allowed, false);
});

test("server-side backfill approval gate enforces property verification, sample report, approval, and storage", async () => {
  function mockDbForState(state, storageResult) {
    return {
      from(table) {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => table === "seo_sites"
                    ? { data: { site_id: 1, site_key: "vanfinance", label: "Van Finance Company", storage_budget_mb: 150, max_db_gib: 7.90 }, error: null }
                    : { data: state, error: null },
                };
              },
            };
          },
        };
      },
      rpc: async () => storageResult,
    };
  }
  const okStorage = { data: { seo_total_bytes: 5_000_000, seo_total_mb: 4.8, database_total_bytes: 8_214_000_000, database_total_gib: 7.65 }, error: null };

  await assert.rejects(
    () => assertBackfillEligibility(mockDbForState({ property_verified_at: null, sample_verified_ok: true, sample_measured_at: "2026-12-10T00:00Z", sample_report: {}, backfill_approved_at: "2026-12-10T00:00Z" }, okStorage), 1),
    /property access has not been verified/i,
  );
  await assert.rejects(
    () => assertBackfillEligibility(mockDbForState({ property_verified_at: "2026-12-10T00:00Z", sample_verified_ok: false, sample_measured_at: null, sample_report: null, backfill_approved_at: "2026-12-10T00:00Z" }, okStorage), 1),
    /sample storage measurement is required/i,
  );
  await assert.rejects(
    () => assertBackfillEligibility(mockDbForState({ property_verified_at: "2026-12-10T00:00Z", sample_verified_ok: true, sample_measured_at: "2026-12-10T00:00Z", sample_report: {}, backfill_approved_at: null }, okStorage), 1),
    /explicit server-side backfill approval/i,
  );
  await assert.rejects(
    () => assertBackfillEligibility(mockDbForState({ property_verified_at: "2026-12-10T00:00Z", sample_verified_ok: true, sample_measured_at: "2026-12-10T00:00Z", sample_report: {}, backfill_approved_at: "2026-12-10T00:00Z" }, { data: null, error: { message: "rpc offline" } }), 1),
    /fail-closed/i,
  );

  const passed = await assertBackfillEligibility(
    mockDbForState({ property_verified_at: "2026-12-10T00:00Z", sample_verified_ok: true, sample_measured_at: "2026-12-10T00:00Z", sample_report: {}, backfill_approved_at: "2026-12-10T00:00Z" }, okStorage),
    1,
  );
  assert.equal(passed.storage.ok, true);
});

test("failed post-import storage capacity check never reports success", () => {
  const failedRpcPost = derivePostImportOutcome({
    pausedByBudget: false,
    incompleteReason: "",
    postCheck: evaluateStorageCapacity({ ok: false, error: "RPC unavailable" }, { mode: "daily" }),
    datesProcessed: 7,
    plannedDates: 7,
    mode: "daily",
  });
  assert.equal(failedRpcPost.finalStatus, "paused_budget");
  assert.equal(failedRpcPost.lastErrorKind, "storage_budget");
  assert.equal(failedRpcPost.recordSuccessAt, false);
  assert.match(failedRpcPost.lastError, /fail-closed/i);

  const criticalDbPost = derivePostImportOutcome({
    pausedByBudget: false,
    incompleteReason: "",
    postCheck: evaluateStorageCapacity({ ok: true, seo_total_mb: 80, database_total_gib: 7.96 }, { mode: "daily" }),
    datesProcessed: 7,
    plannedDates: 7,
    mode: "daily",
  });
  assert.equal(criticalDbPost.finalStatus, "paused_budget");
  assert.equal(criticalDbPost.recordSuccessAt, false);

  const backfillPostOver = derivePostImportOutcome({
    pausedByBudget: false,
    incompleteReason: "",
    postCheck: evaluateStorageCapacity({ ok: true, seo_total_mb: 151, database_total_gib: 7.75 }, { budgetMb: 150, mode: "backfill" }),
    datesProcessed: 5,
    plannedDates: 5,
    mode: "backfill",
    backfillCursorReachedEarliest: true,
  });
  assert.equal(backfillPostOver.finalStatus, "paused_budget");
  assert.equal(backfillPostOver.backfillStatus, "paused_budget");
  assert.equal(backfillPostOver.backfillComplete, false);
});

test("cron telemetry never reports incomplete or budget-paused SEO sync as fully successful", () => {
  const incomplete = classifyReceipt("/api/seo-ranking-sync", 207, {
    ok: false,
    complete: false,
    daily: { sites: [{ site_key: "vanfinance", status: "incomplete", rows_written: 120 }] },
  });
  assert.equal(incomplete.outcome, "warning");

  const pausedBudget = classifyReceipt("/api/seo-ranking-sync", 207, {
    ok: false,
    complete: false,
    daily: { sites: [{ site_key: "vanfinance", status: "success", rows_written: 120 }] },
    backfill: { sites: [{ site_key: "vanfinance", status: "paused_budget", rows_written: 0 }] },
  });
  assert.equal(pausedBudget.outcome, "warning");
});

test("database timeout errors are classified accurately and surfaced to clients without generic save fallback", () => {
  assert.equal(classifySyncErrorKind(new Error("canceling statement due to statement timeout")), "database");
  assert.equal(classifySyncErrorKind({ code: "57014", message: "query canceled" }), "database");
  assert.equal(classifySyncErrorKind({ kind: "rate_limit", message: "429" }), "rate_limit");

  const summary = summarizeSyncOutcomeError([
    { site_key: "rent2buy", status: "failed", error: "canceling statement due to statement timeout" },
  ]);
  assert.match(summary, /rent2buy: canceling statement due to statement timeout/);

  const runningSummary = summarizeSyncOutcomeError([
    { site_key: "rent2buy", status: "skipped", reason: "already_running" },
  ]);
  assert.match(runningSummary, /already running/i);

  // Client service must not rely on a generic "Could not save SEO Ranking Centre change." error for sync failures
  const clientSrc = fs.readFileSync(new URL("../services/seoRankingCentre.js", import.meta.url), "utf8");
  assert.equal(clientSrc.includes("Could not save SEO Ranking Centre change."), false);
  assert.ok(clientSrc.includes("manualRefresh:"));
});

test("GSC property matching handles trailing slash / casing without ever cross-matching domain and URL-prefix properties", () => {
  const entries = [
    { siteUrl: "https://www.vanfinancecompany.co.uk", permissionLevel: "siteOwner" },
    { siteUrl: "sc-domain:Rent2BuyVans.co.uk", permissionLevel: "siteFullUser" },
    { siteUrl: "https://www.rent2buyvans.co.uk/", permissionLevel: "siteOwner" },
  ];
  const vfcMatch = findMatchingGscPermission(entries, SEO_SITES.vanfinance);
  assert.equal(vfcMatch?.permissionLevel, "siteOwner");

  const r2bMatch = findMatchingGscPermission(entries, SEO_SITES.rent2buy);
  assert.equal(r2bMatch?.permissionLevel, "siteFullUser");

  // Strict separation: a URL-prefix entry MUST NEVER satisfy a domain property or vice versa
  assert.equal(
    findMatchingGscPermission([{ siteUrl: "https://www.rent2buyvans.co.uk/", permissionLevel: "siteOwner" }], SEO_SITES.rent2buy),
    null,
  );
  assert.equal(
    findMatchingGscPermission([{ siteUrl: "sc-domain:vanfinancecompany.co.uk", permissionLevel: "siteOwner" }], SEO_SITES.vanfinance),
    null,
  );
});

test("sample verification persists explicitly, keeps backfill disabled, preserves storage on measurement failure, and reports DB errors", async () => {
  const savedPatches = [];
  const mockDb = {
    from() {
      return {
        select() {
          return {
            eq(_col, siteId) {
              return {
                maybeSingle: async () => ({
                  data: { site_id: siteId, backfill_status: siteId === 1 ? "sample_pending" : "paused_budget" },
                  error: null,
                }),
              };
            },
          };
        },
        update(patch) {
          savedPatches.push(patch);
          return {
            eq(_col, siteId) {
              return {
                select() {
                  return {
                    single: async () => (siteId === 2
                      ? { data: { site_id: 2, backfill_status: "paused_budget", sample_verified_ok: true }, error: null }
                      : { data: { site_id: 1, backfill_status: "sample_measured", sample_verified_ok: true }, error: null }),
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const report = {
    properties: [
      { site_key: "vanfinance", accessible: true, sample_metrics: { avg_daily_all_queries: 100 } },
      { site_key: "rent2buy", accessible: true, sample_metrics: { avg_daily_all_queries: 350 } },
    ],
  };

  const res = await persistSampleVerificationResults({
    db: mockDb,
    report,
    storage: { ok: false, error: "storage unavailable" },
    nowIso: "2026-12-11T01:10:00Z",
  });
  assert.equal(res.persistenceErrors.length, 0);
  assert.equal(res.persistedSites.length, 2);
  // Site 1 promoted from sample_pending -> sample_measured (still NOT running backfill)
  assert.equal(savedPatches[0].backfill_status, "sample_measured");
  assert.equal(Object.hasOwn(savedPatches[0], "last_storage_bytes"), false, "Must not overwrite last_storage_bytes with null when storage check fails");
  // Site 2 preserves existing paused_budget backfill_status while still persisting sample_verified_ok
  assert.equal(Object.hasOwn(savedPatches[1], "backfill_status"), false);
  assert.equal(savedPatches[1].sample_verified_ok, true);
});

test("hardening migration resolves snapshot timeout, preserves 150 MiB ceiling, and keeps layout changes scoped to SEO Ranking Centre", () => {
  assert.equal(DEFAULT_STORAGE_BUDGET_MB, 150);

  const sql = fs.readFileSync(
    new URL("../supabase/migrations/20261211120000_seo_ranking_centre_timeout_and_coverage.sql", import.meta.url),
    "utf8",
  );
  assert.equal(/\bdrop\s+table\b|\btruncate\b/i.test(sql), false, "Migration must be strictly non-destructive");
  assert.ok(sql.includes("seo_upsert_dictionary_terms"));
  assert.ok(sql.includes("set statement_timeout = '45s'"));
  assert.ok(sql.includes("win56_raw"));
  assert.ok(sql.includes("on conflict (site_id, device, query_id) do update"));
  assert.ok(sql.includes("and device in (0, 1, 2, 3)"));
  assert.ok(sql.includes("'imported_finalized_days'"));
  assert.ok(sql.includes("'is_28d_complete'"));
  assert.ok(sql.includes("'fresh_observed_keywords'"));

  const appSrc = fs.readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.ok(appSrc.includes("app-main--seo-ranking-centre"));

  const cssSrc = fs.readFileSync(new URL("../styles/seo-ranking-centre.css", import.meta.url), "utf8");
  assert.ok(cssSrc.includes(".app-main--seo-ranking-centre"));
  assert.ok(cssSrc.includes("align-content: start;"));
  assert.ok(cssSrc.includes("@media (max-width: 960px)"));
  assert.ok(cssSrc.includes("@media (max-width: 640px)"));
});
