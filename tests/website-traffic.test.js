import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  TRAFFIC_SITES, trafficWindows, windowCoverage, londonAligned, primarySourceFor, loadWebsiteTraffic, clearTrafficCache, makeMetric, trafficValue,
} from "../lib/websiteTraffic.js";
import { withBusinessReportTraffic } from "../api/ga4-pipeline-summary.js";
import { pickVercelTraffic } from "../lib/museConnector.js";

const ENV = { VERCEL_WEB_ANALYTICS_TOKEN: "test-token" };
const NOW = new Date("2026-12-02T15:00:00Z"); // collection began 2 Dec 08:35 UTC

// Fake Vercel API: counts by window and aggregates, mirroring the verified live response shapes.
function fakeVercel({ counts = {}, fail = false, status = 200 } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization });
    if (fail) return { ok: false, status, json: async () => ({}) };
    const u = new URL(url);
    const project = u.searchParams.get("projectId");
    const since = u.searchParams.get("since");
    const until = u.searchParams.get("until");
    if (u.pathname.endsWith("/visits/count")) {
      const key = `${project}|${since.slice(0, 10)}|${until.slice(0, 10)}`;
      const data = counts[key] || { visitors: 0, pageviews: 0 };
      return { ok: true, status: 200, json: async () => ({ version: 1, query: { since, until }, data }) };
    }
    if (u.searchParams.get("by") === "day") {
      return { ok: true, status: 200, json: async () => ({ version: 1, data: [
        { timestamp: "2026-12-01T00:00:00.000Z", visitors: 0, pageviews: 0 },
        { timestamp: "2026-12-02T00:00:00.000Z", visitors: 5, pageviews: 9 },
        { timestamp: "2026-12-03T00:00:00.000Z", visitors: 0, pageviews: 0 },
      ] }) };
    }
    if (u.searchParams.get("by") === "referrerHostname") {
      return { ok: true, status: 200, json: async () => ({ version: 1, data: [
        { referrerHostname: "", visitors: 3, pageviews: 4 },
        { referrerHostname: "google.co.uk", visitors: 1, pageviews: 3 },
        { referrerHostname: "l.facebook.com", visitors: 1, pageviews: 2 },
      ] }) };
    }
    if (u.searchParams.get("by") === "deviceType") {
      return { ok: true, json: async () => ({ version: 1, data: [{ deviceType: "mobile", visitors: 4, pageviews: 8 }] }) };
    }
    if (u.searchParams.get("by") === "requestPath") {
      return { ok: true, json: async () => ({ version: 1, data: [
        { requestPath: "Others", visitors: 9, pageviews: 19 },
        { requestPath: "/vans", visitors: 3, pageviews: 7 },
      ] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { impl, calls };
}

const VFC = TRAFFIC_SITES.vanFinance.vercelProjectId;
const R2B = TRAFFIC_SITES.rent2buy.vercelProjectId;

test("both sites request and cache UK totals and every breakdown at the source", async () => {
  clearTrafficCache();
  const now = new Date("2027-02-05T12:00:00Z");
  const { impl, calls } = fakeVercel();
  const first = await loadWebsiteTraffic({ now, env: ENV, fetchImpl: impl });
  assert.equal(first.countryCode, "GB");
  const queries = calls.map(({ url }) => new URL(url).searchParams);
  for (const project of [VFC, R2B]) {
    const scoped = queries.filter((query) => query.get("projectId") === project);
    assert.equal(scoped.length, 10);
    assert.ok(scoped.every((query) => query.get("filter") === "country eq 'GB'"));
    assert.deepEqual(scoped.filter((query) => !query.has("by")).map((query) => [query.get("since"), query.get("until")]),
      Object.values(trafficWindows(now)).map(({ windowStart, windowEndExclusive }) => [windowStart, windowEndExclusive]));
    assert.deepEqual(scoped.map((query) => query.get("by")).filter(Boolean), ["day", "referrerHostname", "deviceType", "requestPath"]);
  }
  const providerDown = fakeVercel({ fail: true });
  const cached = await loadWebsiteTraffic({ now, env: ENV, fetchImpl: providerDown.impl });
  assert.equal(providerDown.calls.length, 0);
  assert.deepEqual(cached.sites, first.sites);
  const stale = await loadWebsiteTraffic({ now: new Date(now.getTime() + 6 * 60 * 1000), env: ENV, fetchImpl: providerDown.impl });
  for (const site of Object.values(stale.sites)) {
    assert.equal(site.periods.today.pageViews.status, "stale");
    assert.equal(site.devices.status, "stale");
    assert.deepEqual(site.devices.rows, [{ deviceType: "mobile", pageViews: 8, estimatedVisitors: 4 }]);
    assert.deepEqual(site.popularPages.rows, [{ path: "/vans", pageViews: 7, estimatedVisitors: 3 }]);
  }
});

test("windows are whole UTC days keyed by London date; London alignment is reported", () => {
  const w = trafficWindows(NOW);
  assert.equal(w.today.windowStart, "2026-12-02T00:00:00.000Z");
  assert.equal(w.today.windowEndExclusive, "2026-12-03T00:00:00.000Z");
  assert.equal(w.yesterday.startDate, "2026-12-01");
  assert.equal(w.sevenDays.windowStart, "2026-11-25T00:00:00.000Z");
  assert.equal(w.sevenDays.windowEndExclusive, "2026-12-02T00:00:00.000Z");
  assert.equal(londonAligned("2026-12-01", "2026-12-02"), true);
  assert.equal(londonAligned("2026-07-01", "2026-07-02"), false, "BST: London days are not UTC days");
});

test("coverage: before collection is outside coverage; straddling, today and validation are provisional; later is settled", () => {
  const start = "2026-12-02T08:35:09.000Z";
  const at = (s, e) => ({ windowStart: s, windowEndExclusive: e });
  assert.deepEqual(windowCoverage(at("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"), start, NOW).status, "outside_coverage");
  assert.equal(windowCoverage(at("2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"), start, NOW).reason, "PARTIAL_COVERAGE");
  assert.equal(windowCoverage(at("2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"), start, new Date("2026-12-03T12:00:00Z")).reason, "INCOMPLETE_DAY");
  assert.equal(windowCoverage(at("2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"), start, new Date("2026-12-05T12:00:00Z")).reason, "VALIDATION_PERIOD");
  const late = windowCoverage(at("2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z"), start, new Date("2026-12-22T12:00:00Z"));
  assert.equal(late.status, "available");
  assert.equal(late.reason, null);
});

test("primary source is Vercel by default and reversible per site (rollback switch)", () => {
  assert.equal(primarySourceFor("vanFinance", {}), "vercel");
  assert.equal(primarySourceFor("vanFinance", { WEBSITE_TRAFFIC_PRIMARY_SOURCE: "ga4" }), "ga4");
  assert.equal(primarySourceFor("rent2buy", { WEBSITE_TRAFFIC_PRIMARY_SOURCE: "vanFinance=ga4,rent2buy=vercel" }), "vercel");
  assert.equal(primarySourceFor("vanFinance", { WEBSITE_TRAFFIC_PRIMARY_SOURCE: "vanFinance=ga4,rent2buy=vercel" }), "ga4");
  assert.equal(primarySourceFor("vanFinance", { WEBSITE_TRAFFIC_PRIMARY_SOURCE: "nonsense" }), "vercel");
});

test("today is provisional with the measured value; periods before collection are outside coverage (null, not the API's 0)", async () => {
  clearTrafficCache();
  const { impl } = fakeVercel({ counts: { [`${VFC}|2026-12-02|2026-12-03`]: { visitors: 5, pageviews: 9 } } });
  const traffic = await loadWebsiteTraffic({ now: NOW, env: ENV, fetchImpl: impl });
  const vfc = traffic.sites.vanFinance;
  assert.equal(vfc.periods.today.estimatedVisitors.value, 5);
  assert.equal(vfc.periods.today.estimatedVisitors.status, "provisional");
  assert.equal(vfc.periods.today.pageViews.value, 9);
  for (const period of ["yesterday", "sevenDays", "previousSevenDays", "twentyEightDays", "previousTwentyEightDays"]) {
    assert.equal(vfc.periods[period].estimatedVisitors.status, "outside_coverage", period);
    assert.equal(vfc.periods[period].estimatedVisitors.value, null, period);
    assert.equal(vfc.periods[period].pageViews.value, null, period);
  }
  // The daily series drops pre-coverage rows and keeps today's measured value.
  assert.deepEqual(vfc.daily.rows.map((row) => [row.date, row.estimatedVisitors, row.status]), [["2026-12-02", 5, "provisional"]]);
  // Referral hosts are hostnames only; a missing referrer stays missing.
  assert.deepEqual(vfc.referrals.rows.map((row) => row.referrerHost), [null, "google.co.uk", "l.facebook.com"]);
});

test("a covered, settled window with zero traffic is a true zero", async () => {
  clearTrafficCache();
  const now = new Date("2026-12-30T12:00:00Z");
  const { impl } = fakeVercel({ counts: { [`${VFC}|2026-12-29|2026-12-30`]: { visitors: 0, pageviews: 0 } } });
  const traffic = await loadWebsiteTraffic({ now, env: ENV, fetchImpl: impl, periods: ["yesterday"] });
  const metric = traffic.sites.vanFinance.periods.yesterday.estimatedVisitors;
  assert.equal(metric.status, "available");
  assert.equal(metric.value, 0);
});

test("without the Vercel token every figure is unavailable with a reason, never zero, and nothing is fetched", async () => {
  clearTrafficCache();
  const { impl, calls } = fakeVercel();
  const traffic = await loadWebsiteTraffic({ now: NOW, env: {}, fetchImpl: impl });
  assert.equal(traffic.configured, false);
  assert.match(traffic.message, /unavailable, not zero/);
  assert.match(traffic.message, /VERCEL_WEB_ANALYTICS_VFC_TOKEN/);
  assert.equal(calls.length, 0);
  const today = traffic.sites.rent2buy.periods.today.estimatedVisitors;
  assert.equal(today.value, null);
  assert.equal(today.status, "unavailable");
  assert.equal(today.reason, "SOURCE_NOT_CONFIGURED");
});

test("a provider failure with no earlier result is unavailable; after a success it is stale with the original timestamp", async () => {
  clearTrafficCache();
  const failing = fakeVercel({ fail: true, status: 503 });
  const first = await loadWebsiteTraffic({ now: NOW, env: ENV, fetchImpl: failing.impl, periods: ["today"] });
  assert.equal(first.sites.vanFinance.periods.today.estimatedVisitors.status, "unavailable");
  assert.equal(first.sites.vanFinance.periods.today.estimatedVisitors.reason, "PROVIDER_UNAVAILABLE");
  assert.equal(first.sites.vanFinance.periods.today.estimatedVisitors.value, null);

  clearTrafficCache();
  const good = fakeVercel({ counts: { [`${VFC}|2026-12-02|2026-12-03`]: { visitors: 4, pageviews: 6 } } });
  await loadWebsiteTraffic({ now: NOW, env: ENV, fetchImpl: good.impl, periods: ["today"] });
  const later = new Date(NOW.getTime() + 10 * 60 * 1000); // cache expired, provider down
  const stale = await loadWebsiteTraffic({ now: later, env: ENV, fetchImpl: fakeVercel({ fail: true, status: 429 }).impl, periods: ["today"] });
  const metric = stale.sites.vanFinance.periods.today.estimatedVisitors;
  assert.equal(metric.status, "stale");
  assert.equal(metric.value, 4);
  assert.equal(metric.reason, "PROVIDER_RATE_LIMITED");
  assert.equal(metric.observedAt, NOW.toISOString(), "stale value keeps its original timestamp");
});

test("the Vercel credential stays server-side and requests are bounded to known projects", async () => {
  clearTrafficCache();
  const { impl, calls } = fakeVercel();
  await loadWebsiteTraffic({ now: NOW, env: ENV, fetchImpl: impl });
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.auth, "Bearer test-token");
    const u = new URL(call.url);
    assert.equal(u.origin, "https://api.vercel.com");
    assert.ok([VFC, R2B].includes(u.searchParams.get("projectId")));
    assert.equal(u.searchParams.get("filter"), "country eq 'GB'");
  }
});

test("bot measures are separate: Vercel bot requests unavailable, zero-signal sessions from first-party data", async () => {
  clearTrafficCache();
  const queries = [];
  // Like the Supabase query builder, the chain is awaitable after any filter.
  const supabase = { from(table) { const q = { table, filters: [] }; queries.push(q); const chain = { select() { return chain; }, eq(k, v) { q.filters.push([k, v]); return chain; }, gte() { return chain; }, lt() { return chain; }, then(resolve) { resolve({ count: 7, error: null }); } }; return chain; } };
  const { impl } = fakeVercel({ counts: { [`${VFC}|2026-12-02|2026-12-03`]: { visitors: 5, pageviews: 9 } } });
  const traffic = await loadWebsiteTraffic({ now: NOW, env: ENV, fetchImpl: impl, supabase });
  const bot = traffic.sites.vanFinance.bot;
  assert.equal(bot.botRequests.status, "unavailable");
  assert.equal(bot.botRequests.reason, "PROVIDER_API_UNSUPPORTED");
  assert.equal(bot.botRequests.value, null);
  assert.equal(bot.zeroSignalSessions.yesterday.value, 7);
  assert.equal(bot.zeroSignalSessions.today.status, "provisional");
  assert.ok(queries.every((q) => q.table === "site_analytics_sessions"));
  assert.ok(queries.some((q) => q.filters.some(([k, v]) => k === "page_view_count" && v === 0)));
  // Visitors are untouched by the heuristic.
  assert.equal(traffic.sites.vanFinance.periods.today.estimatedVisitors.value, 5);
});

test("metric contract carries source, window, freshness and coverage; values are never coerced", () => {
  const site = TRAFFIC_SITES.vanFinance;
  const m = makeMetric({ metricId: "public_page_views", site, unit: "page_views", value: "12", window: trafficWindows(NOW).today, status: "provisional", coverageStatus: "partial", coverageStart: site.coverageStart, reason: "PARTIAL_COVERAGE", observedAt: NOW.toISOString(), fetchedAt: NOW.toISOString() });
  for (const key of ["metricId", "siteKey", "provider", "unit", "definitionVersion", "windowStart", "windowEndExclusive", "windowTimeZone", "observedAt", "fetchedAt", "asOf", "coverageStart", "coverageStatus", "status", "reason"]) assert.ok(key in m, key);
  assert.equal(m.value, 12);
  assert.equal(makeMetric({ metricId: "x", site, unit: "u", value: undefined, status: "provisional" }).status, "unavailable");
  assert.equal(makeMetric({ metricId: "x", site, unit: "u", value: 5, status: "outside_coverage" }).value, null);
  assert.equal(trafficValue({ status: "outside_coverage", value: 0 }), null);
});

test("business report gains Vercel figures per period without altering first-party columns", () => {
  const report = { sites: { vanFinance: { periods: { sevenDays: { sessions: 100, sourceLabelledSessions: 10, crmApplications: 2 } } } } };
  const traffic = { version: "website-traffic-v1", configured: true, sites: { vanFinance: { primarySource: "vercel", coverageStart: "2026-12-02T08:35:09.000Z", periods: { sevenDays: { estimatedVisitors: { status: "outside_coverage", value: null }, pageViews: { status: "outside_coverage", value: null } } } } } };
  const merged = withBusinessReportTraffic(report, traffic);
  const period = merged.sites.vanFinance.periods.sevenDays;
  assert.equal(period.sessions, 100);
  assert.equal(period.vercelEstimatedVisitors.status, "outside_coverage");
  assert.equal(merged.trafficConfigured, true);
  assert.equal(withBusinessReportTraffic(report, null).sites.vanFinance.periods.sevenDays.vercelEstimatedVisitors, null);
});

test("Muse receives numbers and fixed codes only, with null for unavailable", () => {
  const out = pickVercelTraffic({ configured: true, version: "website-traffic-v1", sites: { vanFinance: { primarySource: "vercel", coverageStart: "2026-12-02T08:35:09.000Z", periods: { today: { estimatedVisitors: { status: "provisional", value: 3, reason: "PARTIAL_COVERAGE" }, pageViews: { status: "provisional", value: 5 } }, yesterday: { estimatedVisitors: { status: "outside_coverage", value: 0, reason: "BEFORE_COLLECTION_START" } } } } } });
  assert.equal(out.sites.vanFinance.today.estimated_visitors.value, 3);
  assert.equal(out.sites.vanFinance.yesterday.estimated_visitors.value, null);
  assert.equal(out.sites.vanFinance.yesterday.estimated_visitors.status, "outside_coverage");
  assert.equal(out.sites.vanFinance.coverage_start, "2026-12-02T08:35:09.000Z");
  assert.equal(out.sites.vanFinance.last_7_days.page_views.status, "unavailable");
});

test("pages display the traffic contract without summing visitors or substituting zero", () => {
  const page = fs.readFileSync(new URL("../public/website-analytics/website-traffic.js", import.meta.url), "utf8");
  assert.doesNotMatch(page, /reduce\(|\+= *[a-z]*\.value/);
  assert.match(page, /outside_coverage: 'Outside coverage'/);
  assert.match(page, /shown\(metric\) \? nf\.format\(metric\.value\) : label/);
  const panel = fs.readFileSync(new URL("../components/Ga4PipelinePanel.jsx", import.meta.url), "utf8");
  assert.match(panel, /Estimated visitors today · Vercel/);
  assert.match(panel, /'Outside coverage':'Unavailable'/);
  const report = fs.readFileSync(new URL("../public/website-analytics/business-report.js", import.meta.url), "utf8");
  assert.doesNotMatch(report, /vercelEstimatedVisitors/);
});

test("each website uses its own project-scoped token; values never leave the server", async () => {
  clearTrafficCache();
  const { impl, calls } = fakeVercel({ counts: { [`${VFC}|2026-12-02|2026-12-03`]: { visitors: 5, pageviews: 9 } } });
  const env = { VERCEL_WEB_ANALYTICS_VFC_TOKEN: "vfc-secret", VERCEL_WEB_ANALYTICS_R2B_TOKEN: "r2b-secret" };
  const traffic = await loadWebsiteTraffic({ now: NOW, env, fetchImpl: impl });
  for (const call of calls) {
    const project = new URL(call.url).searchParams.get("projectId");
    assert.equal(call.auth, project === VFC ? "Bearer vfc-secret" : "Bearer r2b-secret", project);
  }
  assert.equal(traffic.configured, true);
  assert.equal(traffic.sites.vanFinance.tokenVariable, "VERCEL_WEB_ANALYTICS_VFC_TOKEN");
  assert.equal(traffic.sites.rent2buy.tokenVariable, "VERCEL_WEB_ANALYTICS_R2B_TOKEN");
  const serialised = JSON.stringify(traffic);
  assert.doesNotMatch(serialised, /vfc-secret|r2b-secret/);
});

test("a missing token affects only its own website, named by variable, unavailable not zero", async () => {
  clearTrafficCache();
  const { impl, calls } = fakeVercel({ counts: { [`${VFC}|2026-12-02|2026-12-03`]: { visitors: 5, pageviews: 9 } } });
  const traffic = await loadWebsiteTraffic({ now: NOW, env: { VERCEL_WEB_ANALYTICS_VFC_TOKEN: "vfc-secret" }, fetchImpl: impl });
  assert.ok(calls.every((call) => new URL(call.url).searchParams.get("projectId") === VFC), "no Rent2Buy request without its token");
  assert.equal(traffic.sites.vanFinance.periods.today.estimatedVisitors.value, 5);
  assert.equal(traffic.sites.rent2buy.configured, false);
  assert.equal(traffic.sites.rent2buy.periods.today.estimatedVisitors.value, null);
  assert.equal(traffic.sites.rent2buy.periods.today.estimatedVisitors.reason, "SOURCE_NOT_CONFIGURED");
  assert.match(traffic.message, /Rent2Buy Vans \(VERCEL_WEB_ANALYTICS_R2B_TOKEN\)/);
  assert.doesNotMatch(traffic.message, /Van Finance Company/);
});
