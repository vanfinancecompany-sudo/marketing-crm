import { timingSafeEqual } from "node:crypto";
import { sendSendGridEmail } from "../lib/emailProviders/sendgrid.js";

const SENDER_NAMES = { vanFinance: "Van Finance Company", rent2buy: "Rent2Buy Vans" };
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUBJECT = "Your complimentary 12-month AA breakdown cover";
const CONTENT_ID = "aa-breakdown-cover";

function authorised(value, expected) {
  const a = Buffer.from(typeof value === "string" ? value : "");
  const b = Buffer.from(expected || "");
  return Boolean(b.length && a.length === b.length && timingSafeEqual(a, b));
}

export function createAaBreakdownCoverRelay({ send = sendSendGridEmail, env = process.env } = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const reject = (status, message, ambiguous = false) => res.status(status).json({ ok: false, message, ambiguous });
    if (req.method !== "POST") return reject(405, "Method not allowed.");
    if (!authorised(req.headers?.["x-marketing-customer-database-key"], env.MARKETING_CUSTOMER_DATABASE_API_KEY)) {
      return reject(401, "Transactional email access denied.");
    }
    if (env.AA_BREAKDOWN_COVER_SEND_ENABLED !== "true" || !env.SENDGRID_API_KEY) {
      return reject(503, "AA breakdown cover email is unavailable.");
    }
    let body;
    try {
      body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    } catch {
      return reject(400, "Invalid email request.");
    }
    if (!body || !UUID.test(body.attempt_id) || !Object.hasOwn(SENDER_NAMES, body.pipeline) ||
      typeof body.to !== "string" || body.to.length > 254 || !EMAIL.test(body.to) || body.subject !== SUBJECT ||
      typeof body.to_name !== "string" || !body.to_name.trim() || body.to_name.length > 200 ||
      typeof body.html !== "string" || !body.html.includes("cid:" + CONTENT_ID) || Buffer.byteLength(body.html) > 180000 ||
      typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > 40000 ||
      typeof body.logo !== "string" || body.logo.length > 400000 || !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(body.logo)) {
      return reject(400, "Invalid AA breakdown cover email.");
    }

    try {
      const result = await send({
        apiKey: env.SENDGRID_API_KEY, to: body.to, toName: body.to_name,
        fromName: SENDER_NAMES[body.pipeline],
        subject: body.subject, html: body.html, text: body.text,
        categories: ["transactional", "aa-breakdown-cover"],
        customArgs: { crm_aa_attempt_id: body.attempt_id },
        attachments: [{
          filename: "aa-breakdown-cover.png", content: body.logo, type: "image/png",
          disposition: "inline", contentId: CONTENT_ID,
        }],
      });
      return res.status(200).json({ ok: true, provider: "sendgrid", attempt_id: body.attempt_id, provider_message_id: result.messageId });
    } catch (error) {
      const ambiguous = error?.ambiguous !== false;
      return reject(502, ambiguous ? "AA email submission could not be confirmed." : "SendGrid rejected the AA email.", ambiguous);
    }
  };
}

export default createAaBreakdownCoverRelay();
