import { cleanEmail, cleanImportRow } from "./marketingCustomerUpsert.js";

const TABLE = "marketing_rent2buy_recovery";
const VERIFIED = new Set(["deliverable", "risky", "undeliverable", "unknown"]);
const CSV_EMAIL = /^[a-z0-9._%][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}$/;

export function recoveryData(result) {
  if (result.error) throw new Error("Rent2Buy recovery database operation failed.", { cause: result.error });
  return result.data;
}

export const MAX_VERIFICATION_ROWS = 5000;
const OUTSTANDING_PAGE = 1000;

// Queues never-exported contacts, then reads outstanding emails in keyset pages.
// Nothing is removed: contacts stay outstanding until Verifalia results are uploaded.
// Above the upload limit, the first MAX_VERIFICATION_ROWS are returned with limited: true;
// the rest stay outstanding for the next download.
export async function downloadAllOutstanding(supabase) {
  recoveryData(await supabase.rpc("queue_rent2buy_outstanding_for_verification"));
  const rows = [];
  let after = "";
  for (;;) {
    const remaining = MAX_VERIFICATION_ROWS - rows.length;
    const limit = remaining > 0 ? Math.min(OUTSTANDING_PAGE, remaining) : 1;
    const page = recoveryData(await supabase.rpc("rent2buy_outstanding_verification_page", { p_after: after, p_limit: limit }));
    if (page.some(row => row.email <= after)) throw new Error("Outstanding contact pages are out of order.");
    if (remaining <= 0) return { rows, limited: page.length > 0 };
    rows.push(...page);
    if (page.length < limit) return { rows, limited: false };
    after = page.at(-1).email;
  }
}

export function parseRecoveryOutcomes(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_VERIFICATION_ROWS) return null;
  const seen = new Set();
  const outcomes = [];
  for (const row of rows) {
    const fields = Object.fromEntries(Object.entries(row || {}).map(([key, value]) => [
      key.toLowerCase().replace(/[^a-z]/g, ""), String(value || "").trim(),
    ]));
    const email = cleanEmail(fields.inputdata || fields.emailaddress || fields.email || fields.entry);
    const verification = (fields.classification || fields.verifaliaclassification || "").toLowerCase();
    if (!email || !VERIFIED.has(verification) || seen.has(email)) return null;
    seen.add(email);
    outcomes.push({ email, verification, verification_status: (fields.status || fields.verifaliastatus || "").slice(0, 100) });
  }
  return outcomes;
}

export function recoveryCsv(rows) {
  if (rows.some(row => !CSV_EMAIL.test(row.email))) throw new Error("A staged email cannot be represented safely in the CSV.");
  return ["Email", ...rows.map(row => row.email)].join("\r\n") + "\r\n";
}

// Business Finder discovery progress for the Rent2Buy Southampton programme, read through
// the existing keyed recovery feed (progress=1). Read-only.
export async function fetchDiscoveryProgress({ env = process.env, fetchImpl = fetch } = {}) {
  const source = new URL(env.RENT2BUY_RECOVERY_FEED_URL);
  const key = env.RENT2BUY_RECOVERY_FEED_KEY;
  if (source.protocol !== "https:" || !key) throw new Error("The Business Finder recovery feed is unavailable.");
  for (const name of ["fresh", "afterSequence", "after"]) source.searchParams.delete(name);
  source.searchParams.set("progress", "1");
  const response = await fetchImpl(source, { redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { Authorization: "Bearer " + key } });
  if (!response.ok) throw new Error("Business Finder discovery progress is unavailable.");
  const { progress } = await response.json();
  if (!progress || !Array.isArray(progress.industries) || !Array.isArray(progress.notifications)) {
    throw new Error("Invalid discovery progress response.");
  }
  return progress;
}

export async function syncRecoveryContacts(supabase, { env = process.env, fetchImpl = fetch, freshOnly = false } = {}) {
  const source = new URL(env.RENT2BUY_RECOVERY_FEED_URL);
  const key = env.RENT2BUY_RECOVERY_FEED_KEY;
  if (source.protocol !== "https:" || !key) throw new Error("The Business Finder recovery feed is unavailable.");
  source.searchParams.delete("fresh");
  source.searchParams.delete("afterSequence");
  source.searchParams.delete("after");
  let cursor = 0;
  if (freshOnly) {
    const saved = recoveryData(await supabase.from("marketing_rent2buy_daily_feed")
      .select("last_sequence").eq("id", true).single());
    cursor = saved.last_sequence;
    source.searchParams.set("fresh", "1");
  }
  let inserted = 0;
  for (let page = 0; page < 10; page++) {
    if (freshOnly) source.searchParams.set("afterSequence", String(cursor));
    const response = await fetchImpl(source, { redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + key } });
    if (!response.ok) throw new Error("The Business Finder recovery feed failed.");
    const { contacts } = await response.json();
    if (!Array.isArray(contacts) || contacts.length > 300) throw new Error("Invalid recovery feed response.");
    if (freshOnly) {
      for (const row of contacts) {
        if (!Number.isSafeInteger(row.feed_sequence) || row.feed_sequence <= cursor) throw new Error("Invalid daily discovery cursor.");
        cursor = row.feed_sequence;
      }
    }
    const staged = contacts.flatMap(row => {
      if (freshOnly && row.source_kind !== "daily_discovery") throw new Error("Unexpected historical row in daily discovery feed.");
      const name = String(row.contact_generator_results?.contact_name || "");
      const { contact } = cleanImportRow({ email: row.normalized_email, company: row.company,
        postcode: row.postcode, name, phone: row.contact_generator_results?.phone }, "rent2buy");
      if (!contact || !CSV_EMAIL.test(contact.email_normalized)) {
        if (freshOnly) throw new Error("Invalid email in daily discovery feed.");
        return [];
      }
      return [{ email: contact.email_normalized, finder_result_id: row.result_id, company: contact.company,
        postcode: contact.postcode, first_name: contact.first_name, last_name: contact.last_name,
        phone_normalized: contact.phone_normalized, trade_slug: row.trade_slug,
        ...(freshOnly ? { source_kind: "daily_discovery" } : {}) }];
    });
    if (staged.length) inserted += recoveryData(await supabase.from(TABLE)
      .upsert(staged, { onConflict: "email", ignoreDuplicates: true }).select("email")).length;
    if (freshOnly) {
      if (contacts.length) recoveryData(await supabase.from("marketing_rent2buy_daily_feed")
        .update({ last_sequence: cursor }).eq("id", true).lt("last_sequence", cursor));
      if (contacts.length < 300) return inserted;
      continue;
    }
    if (contacts.length < 300) return inserted;
    const after = contacts.at(-1).normalized_email;
    if (!after || after === source.searchParams.get("after")) throw new Error("Recovery feed pagination stalled.");
    source.searchParams.set("after", after);
  }
  if (freshOnly) return inserted;
  throw new Error("Recovery feed exceeded its page limit.");
}
