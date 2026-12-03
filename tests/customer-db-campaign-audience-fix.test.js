import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { applyAudiencePipeline, audiencePipelineMembers } from "../lib/marketingAudiencePipeline.js";
import { buildCampaignProgress, loadRecipientStatusCounts, summariseRecipientStatuses } from "../lib/marketingCampaignProgress.js";
import { loadCampaignContactExclusions } from "../lib/marketingCampaignContactControls.js";

const source = (path) => fs.readFileSync(new URL("../" + path, import.meta.url), "utf8");

function recordingQuery() {
  const calls = [];
  const query = {
    calls,
    eq(column, value) { calls.push(["eq", column, value]); return query; },
    in(column, value) { calls.push(["in", column, value]); return query; },
  };
  return query;
}

test("Rent2Buy and Finance audiences each include Both; All Pipelines applies no pipeline filter", () => {
  assert.deepEqual(audiencePipelineMembers("rent2buy"), ["rent2buy", "both"]);
  assert.equal(audiencePipelineMembers("all"), null);
  assert.deepEqual(audiencePipelineMembers("finance"), ["finance", "both"]);
  assert.deepEqual(audiencePipelineMembers("both"), ["both"]);

  const rent2buy = recordingQuery();
  applyAudiencePipeline(rent2buy, "rent2buy");
  assert.deepEqual(rent2buy.calls, [["in", "pipeline", ["rent2buy", "both"]]]);
  const all = recordingQuery();
  applyAudiencePipeline(all, "all");
  assert.deepEqual(all.calls, []);
  const finance = recordingQuery();
  applyAudiencePipeline(finance, "finance");
  assert.deepEqual(finance.calls, [["in", "pipeline", ["finance", "both"]]]);
  for (const [option, storedPipeline] of [["finance_only", "finance"], ["rent2buy_only", "rent2buy"], ["both", "both"]]) {
    const exact = recordingQuery();
    applyAudiencePipeline(exact, option);
    assert.deepEqual(exact.calls, [["eq", "pipeline", storedPipeline]]);
  }
});

test("preview, prepare, legacy and live queue paths all use the shared pipeline filter", () => {
  for (const file of [
    "api/marketing-template-campaigns.js",
    "api/marketing-template-campaign-sends.js",
    "api/marketing-template-campaign-sends-router.js",
    "api/marketing-template-campaign-sends-resilient.js",
  ]) {
    const code = source(file);
    assert.match(code, /query = applyAudiencePipeline\(query, rules\.pipeline\);/, file);
    assert.doesNotMatch(code, /query\.eq\("pipeline", rules\.pipeline\)/, file);
  }
});

test("an unapplied audience selection never shows stale counts and blocks sending", () => {
  const page = source("public/campaigns/index.html");
  assert.match(page, /function hasUnappliedAudienceChanges\(\)/);
  assert.match(page, /Selection changed but not applied\./);
  assert.match(page, /hasUnappliedChanges: \(\) => state\.audienceSaving \|\| hasUnappliedAudienceChanges\(\)/);
  assert.doesNotMatch(page, /renderAudienceCounts\(state\.selectedCampaign\?\.audience_snapshot \|\| null, true\)/);
  assert.match(page, /<option value="rent2buy">Rent2Buy \(includes Both\)<\/option>/);
  assert.match(page, /<option value="all">All Pipelines<\/option>/);
  assert.match(page, /<option value="finance_only">Finance only<\/option>/);
  assert.match(page, /<option value="rent2buy_only">Rent2Buy only<\/option>/);
  assert.match(page, /<option value="both">Both only<\/option>/);
  const foundation = source("public/campaigns/sending-foundation.js");
  assert.match(foundation, /async function prepareSend\(\) \{\n    assertAudienceApplied\(\);/);
  assert.match(foundation, /throw new Error\("Prepare the send first\."\);\n    assertAudienceApplied\(\);/);
  const simple = source("public/campaigns/simple-send-flow.js");
  assert.ok(simple.indexOf("hasUnappliedChanges") < simple.indexOf('sendApi("prepareProductionSend"'));
});

test("audience change detection matches the rules the server stores", () => {
  const page = source("public/campaigns/index.html");
  const body = page.match(/function audienceRulesKey\(rules = \{\}\) \{[\s\S]+?\n      \}\n/)[0];
  const audienceRulesKey = new Function(body + "; return audienceRulesKey;")();
  const saved = { pipeline: "all", mode: "standard", search: "", manual_customer_ids: [], recent_contact_days: 7, exclude_campaign_ids: [] };
  assert.equal(audienceRulesKey({ ...saved, search: "ignored unless custom search" }), audienceRulesKey(saved));
  assert.equal(audienceRulesKey({}), audienceRulesKey(saved), "no saved audience equals the form defaults");
  assert.notEqual(audienceRulesKey({ ...saved, pipeline: "rent2buy" }), audienceRulesKey(saved));
  assert.equal(audienceRulesKey({ ...saved, exclude_campaign_ids: ["B", "a"] }), audienceRulesKey({ ...saved, exclude_campaign_ids: ["a", "b"] }));
});

test("progress counts every provider-accepted outcome, including later bounces and unsubscribes", () => {
  // Rent2buy campaign, 2 Dec batch: 993 delivered/opened/clicked plus 7 accepted then bounced or unsubscribed.
  const batch = summariseRecipientStatuses({ delivered: 950, opened: 37, clicked: 6, soft_bounced: 5, hard_bounced: 1, unsubscribed: 1 });
  assert.deepEqual([batch.processed, batch.accepted, batch.failed, batch.suppressed], [1000, 1000, 0, 0]);
  assert.deepEqual([batch.delivered, batch.bounced, batch.unsubscribed], [993, 6, 1]);
  const mixed = summariseRecipientStatuses({ delivered: 3, failed: 2, skipped_suppressed: 4, pending: 1, submission_unknown: 1 });
  assert.equal(mixed.processed, mixed.accepted + mixed.failed + mixed.suppressed + mixed.pending);
});

test("progress reflects the saved audience and reports earlier-selection history separately", () => {
  const progress = buildCampaignProgress({
    counts: { audience_processed_count: 4, final_eligible_count: 600, recent_contact_excluded_count: 30 },
    campaignUniqueRecipients: 1969,
    history: { delivered: 1902, opened: 61, clicked: 6, soft_bounced: 29, hard_bounced: 1, unsubscribed: 1 },
    lastBatch: { completed_at: "2026-12-02T10:00:00Z" },
    lastBatchStatuses: { delivered: 993, soft_bounced: 7 },
    rules: { pipeline: "rent2buy", mode: "standard" },
  });
  assert.equal(progress.total_audience, 634);
  assert.equal(progress.total_audience, progress.already_processed + progress.eligible_remaining + progress.waiting_recent_contact);
  assert.equal(progress.processed_outside_audience, 1965);
  assert.equal(progress.history.processed, 2000);
  assert.equal(progress.history.accepted, 2000);
  assert.deepEqual([progress.last_batch.processed, progress.last_batch.sent, progress.last_batch.accepted], [1000, 1000, 1000]);
  assert.equal(progress.audience_pipeline, "rent2buy");
  assert.equal(progress.progress_percent, 1);
});

function pagedSupabase(totalRows, calls) {
  const rows = Array.from({ length: totalRows }, (_, index) => ({ id: String(index).padStart(6, "0"), status: index % 2 ? "delivered" : "opened", email: "x" + index + "@example.com", first_sent_at: new Date().toISOString(), send_type: "production" }));
  return {
    from() {
      const call = { filters: [] };
      calls.push(call);
      const query = {
        select(value) { call.select = value; return query; },
        eq(column, value) { call.filters.push(["eq", column, value]); return query; },
        in(column, value) { call.filters.push(["in", column, value]); return query; },
        not(column, op, value) { call.filters.push(["not", column, op, value]); return query; },
        gt(column, value) { call.filters.push(["gt", column, value]); return query; },
        order() { return query; },
        async range(from, to) {
          call.range = [from, to];
          const after = call.filters.find((filter) => filter[0] === "gt" && filter[1] === "id")?.[2] || "";
          return { data: rows.filter((row) => row.id > after).slice(from, to + 1), error: null };
        },
      };
      return query;
    },
  };
}

test("recipient status counts have no 1,000-row cap and page by id", async () => {
  const calls = [];
  const counts = await loadRecipientStatusCounts(pagedSupabase(2500, calls), (query) => query.eq("send_id", "s1"));
  assert.equal(counts.delivered + counts.opened, 2500);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.range[0] === 0), "keyset pages, never offsets");
});

test("recent-contact history pages by id instead of growing offsets", async () => {
  const calls = [];
  const exclusions = await loadCampaignContactExclusions(pagedSupabase(2300, calls), { recent_contact_days: 7 }, "c1");
  assert.equal(exclusions.recentContactEmails.size, 2300);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.range[0] === 0 && call.range[1] === 999));
  assert.deepEqual(calls[1].filters.find((filter) => filter[1] === "id"), ["gt", "id", "000999"]);
});

test("import reports are scoped to one import (latest by default), never the whole table", () => {
  const api = source("api/marketing-contact-import.js");
  assert.match(api, /async function latestImportId\(supabase\)/);
  assert.match(api, /const importId = String\(body\.importId \|\| ""\)\.trim\(\) \|\| await latestImportId\(supabase\);/);
  assert.match(api, /\.eq\("import_id", importId\)\.order\("created_at", \{ ascending: true \}\)/);
  assert.doesNotMatch(api, /if \(importId\) query = query\.eq\("import_id", importId\)/);
});

test("health-check index migration is additive only", () => {
  const sql = source("supabase/migrations/20261203120000_email_recipient_health_index.sql");
  assert.match(sql, /create index if not exists marketing_email_send_recipients_type_status_event_idx\s+on public\.marketing_email_send_recipients \(send_type, status, last_event_at desc\);/);
  assert.doesNotMatch(sql, /\b(drop|delete|update|alter|truncate)\b/i);
});
