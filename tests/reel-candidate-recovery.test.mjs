import assert from "node:assert/strict";
import test from "node:test";
import { candidateOverview } from "../api/youtube-daily-batch.js";
import { automationHandlers } from "../lib/premiumReels/automationApi.js";
import { rankPremiumCandidates } from "../lib/premiumReels/candidates.js";
import { readReelStock } from "../lib/reelActiveStock.js";
import { fetchVanFinanceVehicle } from "../lib/premiumReels/stock.js";
import { reelPublishingProgress, reelSyncEvidence } from "../lib/reelPublishingHealth.js";
import { DEFAULT_BUFFER_AUTOMATION_CONFIG, bufferAutomationSlots, londonDateKeyForValue } from "../lib/bufferAutomation.js";
import { alignBufferAutomationConfigToDailyTargets } from "../lib/bufferAutomationConfig.js";
import { classifyReceipt } from "../lib/cronHealthTelemetry.js";
import { DEFAULT_DAILY_TARGETS } from "../lib/marketingDailyOperations.js";

function automationLedger() {
  const jobs = new Map(), locks = new Set(), state = new Map();
  return {
    listJobs: async ({ brand }) => [...jobs.values()].filter((job) => job.brand === brand),
    getJob: async (id) => jobs.get(id),
    writeEvent: async (id, seq, status, job) => { jobs.set(id, { ...job, seq, status }); },
    acquireLock: async (key) => {
      if (locks.has(key)) return { acquired: false };
      locks.add(key);
      return { acquired: true };
    },
    releaseLock: async (key) => { locks.delete(key); },
    readAutomationState: async (key) => state.get(key),
    writeAutomationState: async (key, value) => { state.set(key, value); },
  };
}

function fixture(options = {}) {
  const renders = [];
  const ledger = options.ledger || automationLedger();
  const rendered = (brand, registration) => ({
    jobId: "job-" + brand + "-" + registration, origin: "automation", brand, registration,
    status: "ready", output: { blobUrl: "private" }, finishedAt: new Date().toISOString(),
  });
  const handlers = automationHandlers({
    getSupabase: () => ({}),
    listStock: async () => [{ registration: "AA11AAA" }, { registration: "ZZ11ZZZ" }],
    loadHistory: async () => [],
    signedHandoffPath: () => "/media",
    liveVehicleCheck: async () => ({ renderable: true }),
    ledger,
    render: async ({ brand, registration }) => {
      renders.push(registration);
      const job = rendered(brand, registration);
      await ledger.writeEvent(job.jobId, 1, "ready", job);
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

test("a later invocation resumes past slow live checks in each scan lane", async () => {
  for (const action of ["automation-reel", "automation-prepare"]) {
    const ledger = automationLedger();
    const tried = [];
    let now = Date.now();
    const options = {
      ledger, clock: () => now,
      listStock: async () => ["AA11AAA", "AB11AAA", "ZZ11ZZZ"].map((registration) => ({ registration })),
      render: async ({ registration }) => {
        tried.push(registration);
        if (registration !== "ZZ11ZZZ") {
          now += 19_000;
          throw Object.assign(new Error("Slow unusable gallery"), { code: "not_renderable" });
        }
        const job = {
          brand: "vanfinance", registration, jobId: "eligible", origin: "automation",
          output: { blobUrl: "private" }, finishedAt: new Date(now).toISOString(),
        };
        await ledger.writeEvent(job.jobId, 1, "ready", job);
        return { job };
      },
    };
    const body = { brand: "vanfinance", target: 1 };
    for (let i = 0; i < 2; i++) {
      const { handlers } = fixture(options);
      assert.equal((await handlers["POST " + action](body)).skipped, "eligibility_deferred");
    }
    const { handlers } = fixture(options);
    const recovered = await handlers["POST " + action](body);
    assert.equal((recovered.reel || recovered.rendered[0]).registration, "ZZ11ZZZ");
    assert.deepEqual(tried, ["AA11AAA", "AB11AAA", "ZZ11ZZZ"]);
  }
});

test("cross-brand preparation and immediate generation cannot reserve or hand off the same registration", async () => {
  for (const firstAction of ["automation-prepare", "automation-reel"]) {
    const ledger = automationLedger();
    const registration = "AA11AAA";
    const listStock = async () => [{ registration }];
    const entered = deferred();
    const proceed = deferred();
    const first = fixture({
      ledger, listStock,
      render: async ({ brand }) => {
        entered.resolve();
        await proceed.promise;
        const job = {
          brand, registration, jobId: "first", origin: "automation", status: "ready",
          output: { blobUrl: "private" }, finishedAt: new Date().toISOString(),
        };
        await ledger.writeEvent(job.jobId, 1, "ready", job);
        return { job };
      },
    });
    const rival = fixture({ ledger, listStock });
    const firstBody = { brand: "vanfinance", target: 1 };
    const ongoing = first.handlers["POST " + firstAction](firstBody);
    await entered.promise;
    const otherAction = firstAction === "automation-prepare" ? "automation-reel" : "automation-prepare";
    try {
      assert.equal((await rival.handlers["POST " + otherAction]({ brand: "rent2buy", target: 1 })).skipped, "registration_reserved");
    } finally {
      proceed.resolve();
    }
    const result = await ongoing;
    const handoff = result.reel || (await first.handlers["POST automation-reel"](firstBody)).reel;
    assert.equal(handoff.registration, registration);
    await first.handlers["POST automation-handoff"]({
      jobId: handoff.jobId, bufferPostId: "buffer-1", dueAt: new Date().toISOString(),
    });
    await ledger.releaseLock("vehicle-" + registration); // Simulate expiry of the in-flight reservation.
    assert.equal((await rival.handlers["POST automation-reel"]({ brand: "rent2buy" })).skipped, "registration_reserved");
    assert.deepEqual(rival.renders, []);
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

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
  const config = alignBufferAutomationConfigToDailyTargets(DEFAULT_BUFFER_AUTOMATION_CONFIG, DEFAULT_DAILY_TARGETS);
  const rows = reelPublishingProgress([sent, sent, {
    ...receipt("van_finance_reel", "two"), source: "youtube_daily_batch",
  }], DEFAULT_DAILY_TARGETS, config, now, now);
  assert.equal(rows[0].confirmed, 0);
  assert.equal(rows[2].confirmed, 1);
  assert.equal(rows[2].state, "critical");
  assert.ok(reelPublishingProgress([], {...DEFAULT_DAILY_TARGETS, off_day: true}, config, now, now).every(({ state }) => state === "idle"));
  const result = classifyReceipt("/api/buffer-facebook-automation-cron", 200, { worker: { results: {
    vanFinance: { video: { skipped: "no_candidate" }, reelEligibility: { premium: {
      outcome: "no_candidate", eligible: 0, stock: 20, bufferExcluded: 19, historyExcluded: 1,
    } } },
  } } });
  assert.equal(result.outcome, "warning");
  assert.match(result.detail, /0 eligible of 20 active/);
});

test("Reel health uses saved slot times and separates stale receipts from a confirmed shortfall", () => {
  const targets = DEFAULT_DAILY_TARGETS;
  const early = alignBufferAutomationConfigToDailyTargets({ ...DEFAULT_BUFFER_AUTOMATION_CONFIG, firstPostLocalMinutes: 7 * 60 }, targets);
  const late = { ...early, firstPostLocalMinutes: 15 * 60 };
  const morning = new Date("2026-12-11T12:00:00Z");
  const latest = new Date("2026-12-11T23:10:00Z");
  const date = londonDateKeyForValue(morning);
  const dueMorning = bufferAutomationSlots(early, "vanFinance", date).filter((slot) => slot.mediaKind === "video" && Date.parse(slot.dueAt) + 3600000 <= +morning).length;
  assert.ok(dueMorning > 0);
  assert.equal(reelPublishingProgress([], targets, late, morning, morning)[0].expected, 0);
  const stale = reelPublishingProgress([], targets, early, morning, new Date("2026-12-11T07:00:00Z"))[0];
  assert.equal(stale.expected, dueMorning);
  assert.equal(stale.outcome, "receipts_delayed");
  const partial = reelPublishingProgress([], targets, early, latest, morning)[0];
  assert.equal(partial.outcome, "shortfall");
  assert.equal(partial.covered, dueMorning);
  assert.ok(partial.covered < partial.expected);
  const fresh = reelPublishingProgress([], targets, early, latest, latest)[0];
  assert.equal(fresh.outcome, "shortfall");
  assert.equal(fresh.state, "critical");
  assert.equal(reelPublishingProgress([], targets, { ...early, enabled: false }, latest, latest)[0].state, "idle");

  const retry = classifyReceipt("/api/buffer-publish-status", 200, { deferred: true, reason: "buffer_request_throttle" });
  assert.deepEqual(retry, { outcome: "warning", detail: "Buffer request throttling." });
  const receipt = { ...retry, completed_at: "2026-12-11T12:25:00Z", last_success_at: "2026-12-11T11:45:00Z" };
  const deferred = reelSyncEvidence(receipt, { checked_at: "2026-12-11T12:00:00Z" });
  assert.equal(deferred.lastSuccess.toISOString(), "2026-12-11T12:00:00.000Z");
  assert.equal(deferred.deferral, retry.detail);
  assert.equal(reelSyncEvidence(receipt, { checked_at: "2026-12-11T12:30:00Z" }).deferral, null);
});
