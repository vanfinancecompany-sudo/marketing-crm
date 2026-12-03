import assert from "node:assert/strict";
import test from "node:test";
import campaigns from "../api/marketing-template-campaigns.js";
import sending from "../api/marketing-template-campaign-sends-resilient.js";

function contact(customer_id, pipeline, fields = {}) {
  return {
    id: customer_id, customer_id, pipeline, email: customer_id + "@example.test",
    lifecycle_status: "active", marketing_status: "active", email_ready: true,
    ...fields,
  };
}

function mockDatabase(t) {
  const recent = new Date().toISOString();
  const tables = {
    marketing_campaigns: [{
      id: "campaign", name: "Rent2Buy", campaign_type: "rent2buy", status: "ready",
      metadata: { source: "template_campaign_foundation" }, updated_at: "2026-12-02T09:00:00Z",
      template_snapshot: { name: "Rent2Buy", default_subject: "Rent2Buy offers" },
      audience_snapshot: { rules: { pipeline: "all" }, calculated_at: "2026-12-02T09:00:00Z" },
    }],
    marketing_contacts: [
      contact("r01", "rent2buy"), contact("r02", "rent2buy"),
      contact("r03", "rent2buy"), contact("r04", "rent2buy", { email_ready: false }),
      contact("r05", "rent2buy"), contact("r06", "rent2buy", { email: "r02@example.test" }),
      contact("r07", "rent2buy"), contact("f01", "finance"), contact("b01", "both"),
    ],
    marketing_suppression_identities: [{ email_normalized: "r05@example.test" }],
    marketing_email_sends: [{ id: "batch", campaign_id: "campaign", status: "completed", send_type: "production" }],
    marketing_email_send_recipients: [
      { id: "1", send_id: "batch", campaign_id: "campaign", customer_id: "r01", email: "r01@example.test", status: "delivered", send_type: "production", first_sent_at: recent },
      { id: "2", send_id: "batch", campaign_id: "campaign", customer_id: "f02", email: "f02@example.test", status: "delivered", send_type: "production", first_sent_at: recent },
      { id: "3", campaign_id: "other", customer_id: "r03", email: "r03@example.test", status: "delivered", send_type: "production", first_sent_at: recent },
    ],
  };
  const writes = [];
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://audience-fixture.invalid");
    const table = url.pathname.split("/").at(-1);
    let rows = tables[table];
    assert.ok(rows, table);
    for (const [column, filter] of url.searchParams) {
      const value = (row) => column === "metadata->>source" ? row.metadata?.source : row[column];
      const [operator, ...parts] = filter.split(".");
      const operand = parts.join(".");
      if (column === "or") {
        assert.equal(filter, "(status.eq.sending,and(status.eq.preparing,confirmation_token_hash.is.null))");
        rows = rows.filter((row) => row.status === "sending" || (row.status === "preparing" && row.confirmation_token_hash == null));
      } else if (operator === "eq") {
        rows = rows.filter((row) => value(row) === operand);
      } else if (operator === "in") {
        rows = rows.filter((row) => operand.slice(1, -1).split(",").includes(value(row)));
      } else if (operator === "gt") {
        rows = rows.filter((row) => value(row) > operand);
      } else if (filter === "not.is.null") {
        rows = rows.filter((row) => value(row) != null);
      }
    }
    if (options.method === "HEAD") {
      return new Response(null, { headers: { "content-range": "*/" + rows.length } });
    }
    if (options.method === "PATCH") {
      assert.equal(table, "marketing_campaigns");
      const patch = JSON.parse(options.body);
      writes.push(patch);
      rows.forEach((row) => Object.assign(row, patch, { updated_at: "2026-12-03T09:00:00Z" }));
    } else {
      assert.equal(options.method, "GET");
    }
    return Response.json(rows);
  });
  return { tables, writes };
}

async function call(handler, action, data = {}) {
  const response = {
    setHeader() {},
    status(code) { this.code = code; return this; },
    json(payload) { this.payload = payload; },
  };
  await handler({
    method: "POST", headers: { "x-marketing-customer-database-key": "test-key" },
    body: { action, id: "campaign", ...data },
  }, response);
  return response.payload;
}

test("a campaign with production history saves and reloads a narrower audience and recalculates progress", async (t) => {
  const env = { SUPABASE_URL: "https://audience-fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-role", MARKETING_CUSTOMER_DATABASE_API_KEY: "test-key" };
  for (const [name, value] of Object.entries(env)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const { tables, writes } = mockDatabase(t);
  const initial = await call(sending, "sendHistory");
  assert.equal(initial.progress.eligible_remaining, 4);
  const blockedUpdate = await call(campaigns, "update", { values: { audience_snapshot: { rules: { pipeline: "rent2buy_only" } } } });
  assert.match(blockedUpdate.message, /Production sending has started/);

  const saved = await call(campaigns, "saveAudience", { rules: { pipeline: "rent2buy_only" } });
  assert.equal(saved.ok, true, saved.message);
  const { audience_snapshot: audience } = saved.campaign;
  assert.equal(audience.rules.pipeline, "rent2buy_only");
  assert.equal(audience.total_matching_customers, 7);
  assert.equal(audience.suppressed_customers, 2);
  assert.equal(audience.skipped_duplicate_customers, 2);
  assert.equal(audience.minimum_frequency_lock_excluded_customers, 1);
  assert.equal(audience.final_send_count, 2);
  assert.deepEqual(writes, [{ audience_snapshot: audience }]);
  assert.deepEqual((await call(campaigns, "get")).campaign.audience_snapshot, audience);

  const { progress } = await call(sending, "sendHistory");
  assert.equal(progress.audience_pipeline, "rent2buy_only");
  assert.equal(progress.eligible_remaining, audience.final_send_count);
  assert.equal(progress.already_processed, 1);
  assert.equal(progress.processed_outside_audience, 1);
  assert.equal(progress.history.accepted, 2);

  tables.marketing_email_sends[0].status = "sending";
  const blockedSave = await call(campaigns, "saveAudience", { rules: { pipeline: "both" } });
  assert.match(blockedSave.message, /batch is in progress/);
  assert.equal(writes.length, 1);
});
