import assert from "node:assert/strict";
import test from "node:test";
import { deliverDailyCsv } from "../api/rent2buy-verifalia-csv.js";
import { sendSendGridEmail } from "../lib/emailProviders/sendgrid.js";
import { syncRecoveryContacts } from "../lib/rent2buyContactRecovery.js";

const batchId = "63dabc08-a9c7-4d03-a2e9-ff40bf3ba148";
const day = "2026-12-02";
const email = "office@example.com";

function deliveryDatabase(rows) {
  const updates = [];
  const database = {
    async rpc(name, args) {
      assert.equal(name, "claim_rent2buy_verifalia_csv");
      assert.deepEqual(args, { p_day: day });
      return { data: rows };
    },
    from(table) {
      assert.equal(table, "marketing_rent2buy_csv_deliveries");
      return { update(fields) {
        return { eq(column, id) {
          assert.deepEqual([column, id], ["export_id", batchId]);
          return { eq(stateColumn, state) {
            assert.deepEqual([stateColumn, state], ["delivery_state", "sending"]);
            updates.push(fields);
            return { data: null };
          } };
        } };
      } };
    },
  };
  return { database, updates };
}

test("daily CSV uses the real SendGrid payload builder and records provider acceptance", async () => {
  const { database, updates } = deliveryDatabase([{ email, batch_id: batchId, batch_day: day }]);
  const result = await deliverDailyCsv(database, {
    day, apiKey: "fake-key", recipient: "internal@example.com",
    sync: async (db, options) => {
      assert.equal(db, database);
      assert.deepEqual(options, { freshOnly: true });
    },
    send: (options) => sendSendGridEmail({ ...options, fetchImpl: async (url, request) => {
      assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
      const payload = JSON.parse(request.body);
      assert.equal(payload.personalizations[0].to[0].email, "internal@example.com");
      assert.deepEqual(payload.personalizations[0].custom_args, { rent2buy_summary_day: day, rent2buy_export_id: batchId });
      assert.equal(payload.attachments.length, 1);
      const [attachment] = payload.attachments;
      assert.equal(attachment.filename, "rent2buy-verifalia-" + batchId + ".csv");
      assert.equal(attachment.type, "text/csv");
      assert.equal(Buffer.from(attachment.content, "base64").toString("utf8"), "Email\r\n" + email + "\r\n");
      return new Response(null, { status: 202, headers: { "X-Message-Id": "fixture-receipt" } });
    } }),
  });
  assert.deepEqual(result, { sent: true, count: 1 });
  assert.deepEqual(updates, [{ provider_message_id: "fixture-receipt", delivery_state: "accepted" }]);
});

test("empty claims never send, and only a definite rate limit can automatically retry", async () => {
  const empty = deliveryDatabase([]);
  const options = { day, sync: async () => {}, send: () => assert.fail("Sending without a claim") };
  assert.deepEqual(await deliverDailyCsv(empty.database, options), { sent: false });

  for (const [providerStatusCode, ambiguous, expected] of [[429, false, [{ delivery_state: "retry" }]], [503, true, []]]) {
    const { database, updates } = deliveryDatabase([{ email, batch_id: batchId, batch_day: day }]);
    const failure = Object.assign(new Error("provider failure"), { providerStatusCode, ambiguous });
    await assert.rejects(deliverDailyCsv(database, { ...options, send: async () => { throw failure; } }), failure);
    assert.deepEqual(updates, expected);
  }
});

test("daily cursor advances only after durable staging and never skips a rejected page", async () => {
  const events = [];
  let rejectWrite = true;
  const row = { normalized_email: email, company: "Example", postcode: "SO40 2NN", trade_slug: "builders",
    result_id: batchId, feed_sequence: 42, source_kind: "daily_discovery" };
  const database = { from(table) {
    if (table === "marketing_rent2buy_recovery") return { upsert(rows, options) {
      assert.deepEqual(options, { onConflict: "email", ignoreDuplicates: true });
      assert.deepEqual(rows.map(({ email, source_kind }) => [email, source_kind]), [[row.normalized_email, "daily_discovery"]]);
      events.push("stage");
      return { select: async () => rejectWrite ? { error: { code: "fixture" } } : { data: [{ email }] } };
    } };
    assert.equal(table, "marketing_rent2buy_daily_feed");
    return {
      select: () => ({ eq: () => ({ single: async () => ({ data: { last_sequence: 41 } }) }) }),
      update: ({ last_sequence }) => ({ eq: () => ({ lt: async (field, expected) => {
        assert.deepEqual([field, expected], ["last_sequence", 42]);
        events.push(last_sequence);
        return { data: null };
      } }) }),
    };
  } };
  const env = { RENT2BUY_RECOVERY_FEED_URL: "https://finder.example/feed?after=unrelated", RENT2BUY_RECOVERY_FEED_KEY: "fixture" };
  const fetchImpl = async (source) => {
    assert.equal(source.search, "?fresh=1&afterSequence=41");
    return Response.json({ contacts: [row] });
  };
  const options = { env, fetchImpl, freshOnly: true };
  await assert.rejects(syncRecoveryContacts(database, options), /database operation failed/);
  assert.deepEqual(events, ["stage"]);
  rejectWrite = false;
  assert.equal(await syncRecoveryContacts(database, options), 1);
  assert.deepEqual(events, ["stage", "stage", 42]);
  await assert.rejects(syncRecoveryContacts(database, { ...options, fetchImpl: async () =>
    Response.json({ contacts: [{ ...row, normalized_email: "invalid" }] }) }), /Invalid email/);
  assert.deepEqual(events, ["stage", "stage", 42]);
});
