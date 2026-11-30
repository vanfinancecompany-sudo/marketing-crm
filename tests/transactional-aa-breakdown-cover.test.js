import { createSign, generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import signedWebhook from "../api/sendgrid-email-webhook.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createAaBreakdownCoverRelay } from "../api/transactional-aa-breakdown-cover.js";
import { buildApplicationReceivedCrmEvent } from "../lib/applicationReceivedEventForwarder.js";
import { normalizeSendGridEvent } from "../lib/emailProviders/sendgridWebhook.js";
import { sendSendGridEmail } from "../lib/emailProviders/sendgrid.js";

const id = "7dc8b95a-d931-451d-8e45-c47db85700b0";
const env = { MARKETING_CUSTOMER_DATABASE_API_KEY: "synthetic", SENDGRID_API_KEY: "synthetic-sendgrid", AA_BREAKDOWN_COVER_SEND_ENABLED: "true" };
const body = {
  attempt_id: id, pipeline: "vanFinance", to: "avery@example.test", to_name: "Avery Example",
  subject: "Your complimentary 12-month AA breakdown cover", html: '<img src="cid:aa-breakdown-cover">',
  text: "Synthetic cover message", logo: "iVBORw0KGgo=",
};

function request(handler, values = body, key = "synthetic") {
  const response = { setHeader() {}, status(code) { this.code = code; return this; }, json(data) { this.body = data; return this; } };
  return handler({ method: "POST", headers: { "x-marketing-customer-database-key": key }, body: values }, response);
}

test("Shared SendGrid relay uses the pipeline identity and sends the logo inline", async () => {
  const captures = [];
  const handler = createAaBreakdownCoverRelay({ env, send: (options) => sendSendGridEmail({
    ...options, fetchImpl: async (_url, call) => {
      captures.push(JSON.parse(call.body));
      return new Response("", { status: 202, headers: { "x-message-id": "mock-provider-id" } });
    },
  }) });
  for (const pipeline of ["vanFinance", "rent2buy"]) {
    const response = await request(handler, { ...body, pipeline });
    assert.equal(response.code, 200);
    assert.equal(response.body.provider_message_id, "mock-provider-id");
    assert.equal(response.body.attempt_id, id);
  }
  assert.deepEqual(captures.map((call) => call.from.name), ["Van Finance Company", "Rent2Buy Vans"]);
  assert.equal(captures[0].attachments[0].disposition, "inline");
  assert.equal(captures[0].attachments[0].content_id, "aa-breakdown-cover");
  assert.deepEqual(captures[0].personalizations[0].custom_args, { crm_aa_attempt_id: id });
  assert.deepEqual(captures[0].content.map((part) => part.type), ["text/plain", "text/html"]);
  assert.equal((await request(handler, body, "wrong-key")).code, 401);
  assert.equal((await request(createAaBreakdownCoverRelay({ env: { ...env, AA_BREAKDOWN_COVER_SEND_ENABLED: "false" } }))).code, 503);
  assert.equal(captures.length, 2);
});

test("Delivery callbacks map processed, delivery, bounce, and all drop reasons without treating opens as delivery", () => {
  for (const [event, reason, expected] of [
    ["processed", "", "accepted"], ["deferred", "", "deferred"], ["delivered", "", "delivered"],
    ["bounce", "Invalid address", "hard_bounce"], ["dropped", "Invalid address", "invalid_email"],
    ["dropped", "Unsubscribed address", "blocked"], ["dropped", "Spam Reporting Address", "blocked"],
    ["open", "", undefined], ["click", "", undefined],
  ]) {
    const payload = { event, reason, email: body.to, category: ["transactional", "aa-breakdown-cover"],
      crm_aa_attempt_id: id, sg_event_id: "mock-event", sg_message_id: "mock-provider-id", timestamp: 1796063160 };
    const callback = buildApplicationReceivedCrmEvent(payload, normalizeSendGridEvent(payload));
    assert.equal(callback?.event_type, expected, event + " " + reason);
    if (expected) {
      assert.equal(callback.aa_attempt_id, id);
      assert.equal(callback.recipient_email, body.to);
    }
  }
});

test("The signed SendGrid webhook persists AA events in the existing CRM retry queue", async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const variables = { ...env, SUPABASE_URL: "https://isolated-database.example.test",
    SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    MAIN_CRM_APPLICATION_EMAIL_EVENT_URL: "https://isolated-main.example.test/api/application-received-email-event",
    SENDGRID_WEBHOOK_VERIFICATION_KEY: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  for (const [key, value] of Object.entries(variables)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const original = JSON.stringify([{ event: "delivered", crm_aa_attempt_id: id, email: body.to,
    category: ["aa-breakdown-cover"], sg_event_id: "signed-test-event", sg_message_id: "synthetic-message",
    timestamp: Number(timestamp) }]);
  const signature = createSign("SHA256").update(timestamp).update(original).sign(privateKey, "base64");
  let stored;
  let forwarded;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const request = new Request(input, options);
    const url = new URL(request.url);
    if (url.hostname === "isolated-main.example.test") {
      forwarded = await request.json();
      return Response.json({ ok: true });
    }
    assert.equal(url.hostname, "isolated-database.example.test");
    if (url.pathname.endsWith("/rpc/marketing_claim_crm_email_event")) {
      return Response.json([{ event_key: stored.event_key, payload: stored.payload, attempts: 1, claim_id: "synthetic-claim" }]);
    }
    assert.ok(url.pathname.endsWith("/marketing_crm_email_event_outbox"));
    if (request.method === "POST") stored = await request.json();
    return Response.json({});
  });
  async function webhook(raw) {
    const req = Object.assign(Readable.from([Buffer.from(raw)]), { method: "POST", headers: {
      "x-twilio-email-event-webhook-signature": signature, "x-twilio-email-event-webhook-timestamp": timestamp,
    } });
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(data) { this.body = data; } };
    await signedWebhook(req, res);
    return res;
  }
  assert.equal((await webhook(original + " ")).code, 401);
  assert.equal(stored, undefined);
  assert.equal((await webhook(original)).code, 200);
  assert.equal(stored.event_key, "sendgrid:event:signed-test-event");
  assert.deepEqual(forwarded, stored.payload);
  assert.equal(forwarded.aa_attempt_id, id);
  assert.equal(forwarded.event_type, "delivered");
});
