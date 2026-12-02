import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import { createClient } from "@supabase/supabase-js";
import { sendSendGridEmail } from "../lib/emailProviders/sendgrid.js";
import { cleanEmail } from "../lib/marketingCustomerUpsert.js";
import { parseRecoveryOutcomes, recoveryCsv, recoveryData, syncRecoveryContacts } from "../lib/rent2buyContactRecovery.js";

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
      const now = new Date();
      if (now.getUTCHours() * 60 + now.getUTCMinutes() < 8 * 60 + 21) {
        return response.status(200).json({ sent: false });
      }
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", dateStyle: "short" }).format(now);
      const existing = recoveryData(await supabase.from("marketing_rent2buy_recovery_digests")
        .select("delivery_state").eq("summary_day", today).maybeSingle());
      if (existing && existing.delivery_state !== "retry") return response.status(200).json({ sent: false });
      await syncRecoveryContacts(supabase, { freshOnly: true });
      const rows = recoveryData(await supabase.rpc("claim_rent2buy_verifalia_csv", { p_day: today }));
      if (!rows.length) return response.status(200).json({ sent: false });
      const { batch_id: batchId, batch_day: batchDay } = rows[0];
      const filename = "rent2buy-verifalia-" + batchId + ".csv";
      const text = rows.length + " newly discovered Rent2Buy contacts are attached for manual Verifalia cleaning.";
      let result;
      try {
        result = await sendSendGridEmail({ apiKey: process.env.SENDGRID_API_KEY, to: recipient,
          subject: "Rent2Buy Business Finder daily CSV", text, html: "<p>" + text + "</p>",
          attachments: [{ content: Buffer.from(recoveryCsv(rows), "utf8").toString("base64"), filename,
            type: "text/csv", disposition: "attachment" }],
          categories: ["rent2buy-recovery-summary"],
          customArgs: { rent2buy_summary_day: batchDay, rent2buy_export_id: batchId } });
      } catch (error) {
        if (error.providerStatusCode === 429 && !error.ambiguous) {
          recoveryData(await supabase.from("marketing_rent2buy_recovery_digests")
            .update({ delivery_state: "retry" }).eq("export_id", batchId).eq("delivery_state", "sending"));
        }
        throw error;
      }
      recoveryData(await supabase.from("marketing_rent2buy_recovery_digests")
        .update({ provider_message_id: result.messageId, delivery_state: "accepted" }).eq("export_id", batchId));
      return response.status(200).json({ sent: true, count: rows.length });
    }
    const { action, rows, confirmEligibility, expectedReady } = request.body || {};
    if (action === "status") {
      if (request.body.sync === true) await syncRecoveryContacts(supabase);
      const [counts] = recoveryData(await supabase.rpc("rent2buy_recovery_counts"));
      return response.status(200).json({ counts });
    }
    if (action === "download" || action === "redownload") {
      const exported = recoveryData(await supabase.rpc("export_rent2buy_recovery", { p_previous: action === "redownload" }));
      if (!exported.length) return response.status(200).json({ count: 0 });
      return response.status(200).json({ csv: recoveryCsv(exported), count: exported.length,
        filename: "rent2buy-verifalia-" + exported[0].batch_id + ".csv" });
    }
    if (action === "upload") {
      const outcomes = parseRecoveryOutcomes(rows);
      if (!outcomes) return response.status(400).json({ message: "Use a Verifalia results CSV with unique email addresses and classifications, up to 500 rows." });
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
