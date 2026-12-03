import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  summarizeRecipientStatuses,
  summarizeSendProgress,
} from "../api/marketing-template-campaign-send-progress.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

function source(path) {
  return readFileSync(resolve(root, path), "utf8");
}

test("send progress uses durable worker counters", () => {
  const progress = summarizeSendProgress({
    id: "send-1",
    campaign_id: "campaign-1",
    status: "sending",
    requested_count: 500,
    sent_count: 118,
    failed_count: 1,
    metadata: {
      queue_state: "sending",
      processed_count: 120,
      pending_count: 380,
      skipped_suppressed_count: 1,
      submission_unknown_count: 0,
    },
  });

  assert.equal(progress.requested, 500);
  assert.equal(progress.processed, 120);
  assert.equal(progress.pending, 380);
  assert.equal(progress.accepted, 118);
  assert.equal(progress.progress_percent, 24);
  assert.equal(progress.phase, "sending");
});

test("live recipient states advance the progress bar before the parent row refreshes", () => {
  const live = summarizeRecipientStatuses([
    { status: "accepted" },
    { status: "delivered" },
    { status: "skipped_suppressed" },
    { status: "failed" },
    { status: "pending" },
  ]);
  const progress = summarizeSendProgress({
    id: "send-2",
    campaign_id: "campaign-1",
    status: "sending",
    requested_count: 5,
    sent_count: 0,
    failed_count: 0,
    metadata: { queue_state: "sending", processed_count: 0, pending_count: 5 },
  }, live);

  assert.equal(progress.processed, 4);
  assert.equal(progress.pending, 1);
  assert.equal(progress.accepted, 2);
  assert.equal(progress.failed, 1);
  assert.equal(progress.suppressed, 1);
  assert.equal(progress.progress_percent, 80);
});

test("campaign contact exclusion pagination uses immutable recipient ordering", () => {
  const controls = source("lib/marketingCampaignContactControls.js");
  const orderedPages = controls.match(/\.order\("id", \{ ascending: true \}\)\s*\.range\(from, from \+ 999\)/g) || [];
  assert.equal(orderedPages.length, 1, "previous-campaign pages stay ordered by the immutable id");
  assert.match(controls, /if \(afterId\) query = query\.gt\("id", afterId\);\s+const result = assertResult\(\s+await query\.order\("id", \{ ascending: true \}\)\.range\(0, 999\)/, "recent-contact history is keyset-paged on the immutable id");
});

test("one-click send automatically prepares then confirms the same batch", () => {
  const ui = source("public/campaigns/simple-send-flow.js");
  assert.match(ui, /prepareProductionSend/);
  assert.match(ui, /confirmProductionSend/);
  assert.match(ui, /confirmation_phrase:\s*preparation\.confirmation_phrase/);
  assert.match(ui, /simpleSendBatchButton/);
  assert.match(ui, /simpleBatchProgress/);
  assert.match(ui, /marketing-template-campaign-send-progress/);
  assert.match(ui, /oldPrepare\.hidden = true/);
  assert.match(ui, /oldConfirm\.hidden = true/);
  assert.match(ui, /oldCancel\.hidden = true/);
});

test("one-click production send calls the resilient dispatcher directly", () => {
  const ui = source("public/campaigns/simple-send-flow.js");
  assert.match(ui, /const SEND_API = "\/api\/marketing-template-campaign-sends-resilient";/);
  assert.doesNotMatch(ui, /const SEND_API = "\/api\/marketing-template-campaign-sends";/);
});

test("campaign page loader enables the simple send experience after the legacy foundation loads", () => {
  const loader = source("public/campaigns/campaign-send-payload.js");
  assert.match(loader, /simple-send-flow\.js/);
  assert.match(loader, /20261203-audience-applied/);
  assert.match(loader, /DOMContentLoaded/);
});

test("one-click Campaigns UI supports all or custom quantities and keeps worker limits", () => {
  const simple = source("public/campaigns/simple-send-flow.js");
  const form = source("public/campaigns/sending-foundation.js");
  assert.match(simple, /recipient_quantity: quantity/);
  assert.match(simple, /return "all"/);
  assert.match(simple, /restore_latest: true/);
  assert.match(simple, /Overall campaign email progress/);
  assert.match(form, /id="productionAllEligible"/);
  assert.match(form, /id="productionBatchSize" type="number" min="1" step="1"/);
  assert.match(source("api/marketing-template-campaign-send-worker.js"), /const WORKER_BATCH_SIZE = 40;/);
  assert.match(source("api/marketing-template-campaign-send-worker.js"), /const WORKER_CONCURRENCY = 8;/);
  assert.match(source("api/marketing-template-campaign-sends.js"), /manualCustomerIds.length > 500/);
});

test("one click confirms the server's prepared count for a custom quantity or all recipients", async () => {
  for (const selection of [{ quantity: 2000, count: 2000 }, { quantity: "all", count: 18000 }]) {
    const requests = [];
    const elements = {
      productionBatchSize: { value: "2000" },
      productionAllEligible: { checked: selection.quantity === "all" },
    };
    const sourceCode = source("public/campaigns/simple-send-flow.js").replace(
      /\}\)\(\);\s*$/, "globalThis.sendOnce = sendBatch; })();");
    const context = vm.createContext({
      document: { readyState: "loading", addEventListener() {},
        getElementById(id) { return elements[id]; },
        querySelector() { return { dataset: { open: "fixture-campaign" } }; } },
      window: { localStorage: { getItem: () => "synthetic-key" } },
      setInterval() {},
      fetch: async (_url, options) => {
        const body = JSON.parse(options.body);
        requests.push(body);
        const result = body.action === "prepareProductionSend" ? { preparation: {
          send_id: "fixture-send", confirmation_token: "synthetic-token",
          confirmation_phrase: "SEND " + selection.count, proposed_batch_size: selection.count,
        } } : body.action === "confirmProductionSend" ? {
          queued_count: selection.count, send: { id: "fixture-send", status: "sending" },
        } : { found: false };
        return { ok: true, json: async () => result };
      },
    });
    vm.runInContext(sourceCode, context);
    await context.sendOnce();
    assert.deepEqual(requests, [
      { action: "prepareProductionSend", id: "fixture-campaign", recipient_quantity: selection.quantity },
      { action: "confirmProductionSend", send_id: "fixture-send", confirmation_token: "synthetic-token",
        confirmation_phrase: "SEND " + selection.count, batch_size: selection.count },
      { send_id: "fixture-send" },
    ]);
  }
});

test("campaign progress reflects the confirmed total during provider cooldown", () => {
  const progress = summarizeSendProgress({ status: "sending", requested_count: 18000,
    metadata: { queue_state: "cooldown", cooldown_until: "2026-12-01T12:15:00Z" },
  }, { processed: 1340, accepted: 1300, suppressed: 31, duplicates: 9 });
  assert.equal(progress.phase, "cooldown");
  assert.equal(progress.processed, 1340);
  assert.equal(progress.pending, 16660);
  assert.equal(progress.skipped_duplicates, 9);
  assert.equal(progress.cooldown_until, "2026-12-01T12:15:00Z");
});

test("reopening Campaigns discovers the latest send and opens its campaign", async () => {
  const requests = [];
  const events = [];
  const js = source("public/campaigns/simple-send-flow.js").replace(
    /\}\)\(\);\s*$/, "globalThis.restoreOnOpen = restoreCampaignOnOpen; })();");
  const context = vm.createContext({
    document: { readyState: "loading", addEventListener() {}, querySelector: () => null },
    window: { localStorage: { getItem: () => "synthetic-key" }, dispatchEvent: (event) => events.push(event) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setInterval() {},
    fetch: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ progress: { campaign_id: "fixture-campaign" } }) };
    },
  });
  vm.runInContext(js, context);
  context.restoreOnOpen();
  await new Promise((resolve) => setImmediate(resolve));
  context.restoreOnOpen();
  assert.deepEqual(requests, [{ restore_latest: true }]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "marketing:restore-campaign-send");
  assert.equal(events[0].detail, "fixture-campaign");
});
