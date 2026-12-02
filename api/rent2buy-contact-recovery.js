import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import { createClient } from "@supabase/supabase-js";
import { sendSendGridEmail } from "../lib/emailProviders/sendgrid.js";
import { cleanEmail } from "../lib/marketingCustomerUpsert.js";
import { MAX_VERIFICATION_ROWS, downloadAllOutstanding, fetchDiscoveryProgress, parseRecoveryOutcomes, recoveryCsv, recoveryData, syncRecoveryContacts } from "../lib/rent2buyContactRecovery.js";

async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  const scheduled = request.method === "GET";
  if (!scheduled && request.method !== "POST") return response.status(405).json({ error: "Method not allowed." });
  const key = scheduled ? process.env.CRON_SECRET : process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  const supplied = scheduled ? request.headers.authorization : request.headers["x-marketing-customer-database-key"];
  if (!key || supplied !== (scheduled ? "Bearer " + key : key)) {
    return response.status(401).json({ error: "Recovery access denied." });
  }
  if (process.env.RENT2BUY_RECOVERY_ENABLED !== "true") {
    return response.status(scheduled ? 200 : 503).json({ message: "Rent2Buy Contact Recovery is disabled." });
  }
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    if (scheduled) {
      const recipient = cleanEmail(process.env.RENT2BUY_RECOVERY_SUMMARY_EMAIL);
      if (!recipient || !process.env.SENDGRID_API_KEY) throw new Error("The internal recovery summary recipient or sender is missing.");
      await syncRecoveryContacts(supabase);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", dateStyle: "short" }).format(new Date());
      const count = recoveryData(await supabase.rpc("claim_rent2buy_recovery_digest", { p_day: today }));
      if (!count) return response.status(200).json({ sent: false });
      const text = count + " new Rent2Buy contacts are awaiting email verification. Open Customer Database → Rent2Buy Contact Recovery to download the CSV.";
      const result = await sendSendGridEmail({ apiKey: process.env.SENDGRID_API_KEY, to: recipient,
        subject: "Rent2Buy Contact Recovery daily summary", text, html: "<p>" + text + "</p>",
        categories: ["rent2buy-recovery-summary"], customArgs: { rent2buy_summary_day: today } });
      recoveryData(await supabase.from("marketing_rent2buy_recovery_digests")
        .update({ provider_message_id: result.messageId }).eq("summary_day", today));
      return response.status(200).json({ sent: true, count });
    }
    const { action, rows, confirmEligibility, expectedReady } = request.body || {};
    if (action === "discovery_progress") {
      try {
        return response.status(200).json({ progress: await fetchDiscoveryProgress() });
      } catch {
        return response.status(502).json({ message: "Business Finder discovery progress is unavailable." });
      }
    }
    if (action === "status") {
      if (request.body.sync === true) await syncRecoveryContacts(supabase);
      const [counts] = recoveryData(await supabase.rpc("rent2buy_recovery_counts"));
      return response.status(200).json({ counts });
    }
    if (action === "download_all") {
      const { rows: outstanding, limited } = await downloadAllOutstanding(supabase);
      const [counts] = recoveryData(await supabase.rpc("rent2buy_recovery_counts"));
      if (!outstanding.length) return response.status(200).json({ count: 0, counts });
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", dateStyle: "short" }).format(new Date());
      return response.status(200).json({ csv: recoveryCsv(outstanding), count: outstanding.length, counts,
        limited, limit: MAX_VERIFICATION_ROWS, filename: "rent2buy-verification-" + day + ".csv" });
    }
    if (action === "download" || action === "redownload") {
      const exported = recoveryData(await supabase.rpc("export_rent2buy_recovery", { p_previous: action === "redownload" }));
      if (!exported.length) return response.status(200).json({ count: 0 });
      return response.status(200).json({ csv: recoveryCsv(exported), count: exported.length,
        filename: "rent2buy-verifalia-" + exported[0].batch_id + ".csv" });
    }
    if (action === "upload") {
      const outcomes = parseRecoveryOutcomes(rows);
      if (!outcomes) return response.status(400).json({ message: "Use a Verifalia results CSV with unique email addresses and classifications, up to " + MAX_VERIFICATION_ROWS + " rows." });
      const result = await supabase.rpc("record_rent2buy_recovery_results", { p_outcomes: outcomes });
      if (result.error?.code === "P0001") return response.status(409).json({ message: result.error.message });
      return response.status(200).json({ recorded: recoveryData(result) });
    }
    if (action === "import" && confirmEligibility === true && Number.isSafeInteger(expectedReady)) {
      const result = await supabase.rpc("import_verified_rent2buy_recovery", { p_expected: expectedReady });
      if (result.error?.code === "P0001") return response.status(409).json({ message: result.error.message });
      return response.status(200).json({ imported: recoveryData(result) });
    }
    return response.status(400).json({ message: "Unknown or unconfirmed recovery action." });
  } catch (error) {
    console.error("Rent2Buy Contact Recovery failed", error.name, error.cause?.code || "");
    return response.status(500).json({ message: "Rent2Buy Contact Recovery could not complete this action." });
  }
}

export default withCronHealth("/api/rent2buy-contact-recovery", handler);
