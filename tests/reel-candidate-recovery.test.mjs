import assert from "node:assert/strict";
import test from "node:test";
import { candidateOverview } from "../api/youtube-daily-batch.js";
import { automationHandlers } from "../lib/premiumReels/automationApi.js";
import { rankPremiumCandidates } from "../lib/premiumReels/candidates.js";
import { readReelStock } from "../lib/reelActiveStock.js";
import { fetchVanFinanceVehicle } from "../lib/premiumReels/stock.js";
import { reelPublishingProgress } from "../lib/reelPublishingHealth.js";
import { classifyReceipt } from "../lib/cronHealthTelemetry.js";
import { DEFAULT_DAILY_TARGETS } from "../lib/marketingDailyOperations.js";

function fixture(options = {}) {
  const renders = [];
  const jobs = [];
  const rendered = (registration) => ({
    jobId: "job-" + registration, origin: "automation", brand: "vanfinance", registration,
    status: "ready", output: { blobUrl: "private" }, finishedAt: new Date().toISOString(),
  });
  const handlers = automationHandlers({
    getSupabase: () => ({}),
    listStock: async () => [{ registration: "AA11AAA" }, { registration: "ZZ11ZZZ" }],
    loadHistory: async () => [],
    signedHandoffPath: () => "/media",
    liveVehicleCheck: async () => ({ renderable: true }),
    ledger: {
      listJobs: async () => jobs,
      acquireLock: async () => ({ acquired: true }),
      releaseLock: async () => {},
    },
    render: async ({ registration }) => {
      renders.push(registration);
      const job = rendered(registration);
      jobs.push(job);
      return { job };
    },
    ...options,
  });
  return { handlers, renders };
}

test("immediate and advance Premium selection honor every exclusion, even after 200 entries", async () => {
  const excluded = [...Array.from({ length: 205 }, (_, i) => "TEST" + i), "AA11AAA"];
  for (const action of ["automation-reel", "automation-prepare"]) {
    const { handlers, renders } = fixture();
    const result = await handlers["POST " + action]({ brand: "vanfinance", excluded, target: 1 });
    assert.deepEqual(renders, ["ZZ11ZZZ"]);
    assert.equal(result.diagnostics.bufferExcluded, 1);
    assert.equal(result.diagnostics.eligible, 1);
    assert.equal((result.reel || result.rendered[0]).registration, "ZZ11ZZZ");
  }
});

test("ineligible live photos do not spend the real render-attempt limit", async () => {
  const registrations = ["AA11AAA", "AB11AAA", "AC11AAA", "AD11AAA", "ZZ11ZZZ"];
  const tried = [];
  const { handlers } = fixture({
    listStock: async () => registrations.map((registration) => ({ registration })),
    render: async ({ registration }) => {
      tried.push(registration);
      if (registration !== "ZZ11ZZZ") throw Object.assign(new Error("No approved first photo"), { code: "not_renderable" });
      return { job: { jobId: "ready", registration } };
    },
  });
  const result = await handlers["POST automation-reel"]({ brand: "vanfinance", maxAttempts: 1 });
  assert.deepEqual(tried, registrations);
  assert.equal(result.reel.registration, "ZZ11ZZZ");
  assert.equal(result.diagnostics.liveRejected, 4);
  assert.equal(result.diagnostics.renderAttempts, 1);
});

test("active stock pagination keeps records after the database page boundary", async () => {
  const ranges = [];
  const all = Array.from({ length: 501 }, (_, id) => ({ id }));
  const db = { from: () => ({ select: () => ({ eq: () => ({ order: () => ({
    range: async (start, end) => {
      ranges.push([start, end]);
      return { data: all.slice(start, end + 1) };
    },
  }) }) }) }) };
  assert.deepEqual(await readReelStock(db, "facebook_adverts", "id"), all);
  assert.deepEqual(ranges, [[0, 499], [500, 999]]);
});

test("Premium distinguishes successful empty stock from feed and history outages", async () => {
  for (const [options, expected] of [
    [{ listStock: async () => [] }, "no_candidate"],
    [{ listStock: async () => { throw Error("offline"); } }, "stock_unavailable"],
    [{ loadHistory: async () => { throw Error("offline"); } }, "history_unavailable"],
    [{ render: async () => { throw Object.assign(Error("offline"), { code: "gallery_unavailable", preflight: true }); } }, "feed_unavailable"],
  ]) {
    const { handlers } = fixture(options);
    assert.equal((await handlers["POST automation-reel"]({ brand: "vanfinance" })).skipped, expected);
    assert.equal((await handlers["POST automation-prepare"]({ brand: "vanfinance" })).skipped, expected);
  }
  await assert.rejects(fetchVanFinanceVehicle("AA11AAA", {
    fetchImpl: async (url) => url.includes("/api/")
      ? Response.json({ vehicle: {} }) : new Response(null, { status: 502 }),
  }), { code: "gallery_unavailable" });
});

test("Premium retains the exact 48-hour cross-brand history and oldest-first rotation", () => {
  const now = Date.parse("2026-12-11T08:00:00Z");
  const history = [["AA11AAA", 47], ["BB11BBB", 48], ["CC11CCC", 52]].map(([registration, hours]) => ({
    metadata: { registration, product_key: "rent2buy" }, occurred_at: new Date(now - hours * 3600000).toISOString(),
  }));
  const stock = ["AA11AAA", "BB11BBB", "CC11CCC", "DD11DDD", "ZZ11ZZZ"].map((registration) => ({ registration }));
  assert.deepEqual(rankPremiumCandidates(stock, history, ["DD11DDD"], now), {
    candidates: ["ZZ11ZZZ", "CC11CCC", "BB11BBB"],
    diagnostics: { stock: 5, bufferExcluded: 1, historyExcluded: 1, eligible: 3 },
  });
});

test("legacy Buffer shortlist fills from beyond the first ten and retains ten-image eligibility", async (t) => {
  const registrations = Array.from({ length: 12 }, (_, i) => "AA" + (10 + i) + "AAA");
  t.mock.method(globalThis, "fetch", async (url) => Response.json({
    items: url.includes("VanFinance") ? registrations.map((registration, index) => ({
      registration, images: Array.from({ length: index === 10 ? 9 : 10 }, (_, n) => "https://example.test/" + n),
    })) : [{ registration: "XY12XYZ", images: Array.from({ length: 10 }, (_, n) => "https://example.test/" + n) }],
  }));
  const db = { from: (table) => ({
    select: () => ({ eq: () => ({ order: () => ({ range: async () => ({
      data: table === "facebook_adverts" ? registrations.map((title) => ({ title })) : [],
    }) }) }) }),
  }) };
  const shortlist = await candidateOverview(db, []);
  assert.deepEqual(shortlist.finance.map(({ registration }) => registration), registrations.slice(0, 10));
  const recovered = await candidateOverview(db, [], { vanFinance: registrations.slice(0, 10), rent2buy: [] });
  assert.deepEqual(recovered.finance.map(({ registration }) => registration), [registrations[11]]);
});

test("Agent Health warns for missed Reel slots and only counts unique Buffer receipts", () => {
  const now = new Date("2026-12-10T23:55:00Z");
  const receipt = (type, id) => ({
    activity_type: type, source: "buffer_publish",
    metadata: { sent_at: "2026-12-10T12:00:00Z", buffer_post_id: id, buffer_status: "sent", media_kind: "video", status_event: "facebook_published" },
  });
  const sent = receipt("van_finance_instagram_reel", "one");
  const rows = reelPublishingProgress([sent, sent, {
    ...receipt("van_finance_reel", "two"), source: "youtube_daily_batch",
  }], DEFAULT_DAILY_TARGETS, now);
  assert.equal(rows[0].confirmed, 0);
  assert.equal(rows[2].confirmed, 1);
  assert.equal(rows[2].state, "critical");
  assert.ok(reelPublishingProgress([], {...DEFAULT_DAILY_TARGETS, off_day: true}, now).every(({ state }) => state === "idle"));
  const result = classifyReceipt("/api/buffer-facebook-automation-cron", 200, { worker: { results: {
    vanFinance: { video: { skipped: "no_candidate" }, reelEligibility: { premium: {
      outcome: "no_candidate", eligible: 0, stock: 20, bufferExcluded: 19, historyExcluded: 1,
    } } },
  } } });
  assert.equal(result.outcome, "warning");
  assert.match(result.detail, /0 eligible of 20 active/);
});
