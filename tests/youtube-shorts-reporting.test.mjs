import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";
import { readYouTubeReport, summarizeYouTubeReport, validYouTubeReportDate } from "../lib/youtubeShortsReporting.js";
import { youtubeShortsHealthRows } from "../lib/youtubeShortsHealth.js";

const date = "2026-07-09";
const channel = "UCoKzb708QIVPLO33HzUSA2A";
const video = "aBcD4fGhI-j";
const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");

test("London reporting counts only evidenced public videos on their actual publication date", () => {
  const evidence = { status: "published", video_id: video, published_at: "2026-07-08T23:02:00Z", confirmed_at: "2026-07-10T01:00:00Z" };
  const report = summarizeYouTubeReport(date, [
    { ...evidence, id: 1, brand: "vanfinance" },
    { ...evidence, id: 2, brand: "rent2buy", video_id: "vAlId1deNT2" },
    { ...evidence, id: 3, brand: "rent2buy", confirmed_at: null },
    { ...evidence, id: 4, brand: "vanfinance", published_at: "2026-07-08T22:59:59Z" },
    { ...evidence, id: 5, brand: "vanfinance", video_id: "https://example.com" },
  ]);
  assert.equal(report.brands.vanfinance.counts.published, 1);
  assert.equal(report.brands.rent2buy.counts.published, 1);
  assert.equal(report.brands.vanfinance.records[0].url, `https://www.youtube.com/shorts/${video}`);
});

test("private, failed and deferred rows retain their distinct status, reasons and overdue marker", () => {
  const rows = [
    { id: 1, status: "scheduled", video_id: video }, { id: 2, status: "processing", video_id: video },
    { id: 3, status: "deferred", reason: "Daily upload limit", overdue: true },
    { id: 4, status: "failed", reason: "Processing rejected" }, { id: 5, status: "uploading" },
  ].map((row) => ({ ...row, brand: "rent2buy" }));
  const { counts, records } = summarizeYouTubeReport(date, rows).brands.rent2buy;
  assert.deepEqual(counts, { queued: 1, scheduled: 1, processing: 1, published: 0, deferred: 1, failed: 1, overdue: 1 });
  assert.equal(records[0].url, `https://studio.youtube.com/video/${video}/edit`);
  assert.equal(records[2].reason, "Daily upload limit");
  assert.equal(records[2].overdue, true);
});

test("the reporting loader calls only the stored daily RPC and handles an unapplied schema", async () => {
  const calls = [];
  let missing = false;
  const db = {
    rpc(name, filters) {
      calls.push([name, filters]);
      return { range: () => ({ abortSignal: async () => missing ? { error: {} } : { data: [] } }) };
    },
  };
  const result = await readYouTubeReport(db, date, channel);
  assert.equal(result.brands.vanfinance.counts.published, 0);
  assert.deepEqual(calls, [["youtube_shorts_daily_report", { report_day: date, expected_channel: channel }]]);
  missing = true;
  assert.match((await readYouTubeReport(db, date, channel)).unavailable, /unavailable/);
  assert.equal(validYouTubeReportDate("2026-02-30", "2026-12-08"), false);
  assert.equal(validYouTubeReportDate("2026-12-09", "2026-12-08"), false);
});

test("Agent Health warns on overdue queued, uploading, processing and scheduled videos", async () => {
  const db = { from(table) {
    let deadlineFilter, statuses;
    return {
      select() { return this; }, eq() { return this; }, in(column, values) { if (column === "status") statuses = values; return this; },
      gte() { return this; }, order() { return this; }, limit() { return this; },
      single() { return this; }, maybeSingle() { return this; },
      or(filter) { deadlineFilter = filter; return this; },
      async abortSignal() {
        if (table === "youtube_shorts_connection") return { data: { ready: true } };
        if (table === "youtube_shorts_schedules") return { data: [{ brand: "rent2buy" }] };
        if (deadlineFilter) {
          assert.deepEqual(statuses, ["queued", "uploading", "processing", "scheduled"]);
          assert.match(deadlineFilter, /publish_at\.lte\..*,and\(status\.in\.\(queued,uploading\),queue_deadline_at\.lte\./);
        }
        return { data: null, count: deadlineFilter ? 2 : 0 };
      },
    };
  } };
  const rows = await youtubeShortsHealthRows((key, label, category, state, detail) => ({ key, state, detail }), db, {});
  const brand = rows.find((row) => row.key === "youtube-shorts:rent2buy");
  assert.equal(brand.state, "warning");
  assert.match(brand.detail, /2 videos past their deadline/);
});

test("both dashboard cards use the existing overview and historical reads avoid Buffer", async () => {
  const [page, endpoint, service, component] = await Promise.all([
    read("pages/DashboardPage.jsx"), read("api/marketing-daily-operations.js"),
    read("services/marketingDailyOperations.js"), read("components/YouTubeShortsReporting.jsx"),
  ]);
  assert.match(page, /YouTubeShortsDailyCard report=\{overview\?\.youtube\} brand=\{group\.key === "van-finance" \? "vanfinance" : "rent2buy"\}/);
  assert.match(endpoint, /\.\.\.result, youtube/);
  const history = service.match(/export async function getYouTubeShortsHistory[\s\S]*?\n}/)?.[0];
  assert.match(history, /requestDailyOperations\("youtubeShortsHistory"/);
  assert.doesNotMatch(history, /Buffer|syncBuffer|refreshBuffer/);
  assert.doesNotMatch(component, /useEffect|fetch\(/);
});
