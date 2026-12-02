import { createClient } from "@supabase/supabase-js";
import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import { sendSendGridEmail } from "../lib/emailProviders/sendgrid.js";
import { cleanEmail } from "../lib/marketingCustomerUpsert.js";
import { recoveryCsv, recoveryData, syncRecoveryContacts } from "../lib/rent2buyContactRecovery.js";

const DELIVERIES = "marketing_rent2buy_csv_deliveries";
const londonDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", dateStyle: "short" });

export async function deliverDailyCsv(supabase, { day, recipient, apiKey, sync = syncRecoveryContacts, send = sendSendGridEmail }) {
  await sync(supabase, { freshOnly: true });
  const rows = recoveryData(await supabase.rpc("claim_rent2buy_verifalia_csv", { p_day: day }));
  if (!rows.length) return { sent: false };

  const { batch_id: batchId, batch_day: batchDay } = rows[0];
  const text = rows.length + " newly discovered Rent2Buy contacts are attached for manual Verifalia cleaning.";
  let result;
  try {
    result = await send({ apiKey, to: recipient, subject: "Rent2Buy Business Finder daily CSV",
      text, html: "<p>" + text + "</p>",
      attachments: [{ content: Buffer.from(recoveryCsv(rows), "utf8").toString("base64"),
        filename: "rent2buy-verifalia-" + batchId + ".csv", type: "text/csv", disposition: "attachment" }],
      categories: ["rent2buy-recovery-summary"],
      customArgs: { rent2buy_summary_day: batchDay, rent2buy_export_id: batchId } });
  } catch (error) {
    if (error.providerStatusCode === 429 && !error.ambiguous) {
      recoveryData(await supabase.from(DELIVERIES)
        .update({ delivery_state: "retry" }).eq("export_id", batchId).eq("delivery_state", "sending"));
    }
    throw error;
  }
  recoveryData(await supabase.from(DELIVERIES)
    .update({ provider_message_id: result.messageId, delivery_state: "accepted" })
    .eq("export_id", batchId).eq("delivery_state", "sending"));
  return { sent: true, count: rows.length };
}

async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET") return response.status(405).json({ error: "Method not allowed." });
  const key = process.env.CRON_SECRET;
  if (!key || request.headers.authorization !== "Bearer " + key) {
    return response.status(401).json({ error: "Recovery access denied." });
  }
  if (process.env.RENT2BUY_RECOVERY_ENABLED !== "true" || process.env.RENT2BUY_DAILY_CSV_ENABLED !== "true") {
    return response.status(200).json({ sent: false, disabled: true });
  }
  try {
    const recipient = cleanEmail(process.env.RENT2BUY_RECOVERY_SUMMARY_EMAIL);
    const apiKey = process.env.SENDGRID_API_KEY;
    if (!recipient || !apiKey) throw new Error("The internal recovery summary recipient or sender is missing.");
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    const delivery = await deliverDailyCsv(supabase, {
      day: londonDay.format(new Date()), recipient, apiKey,
    });
    return response.status(200).json(delivery.sent ? delivery : { ...delivery, status: "idle" });
  } catch (error) {
    console.error("Rent2Buy daily CSV failed", error.name, error.cause?.code || "");
    return response.status(500).json({ message: "Rent2Buy daily CSV delivery could not complete." });
  }
}

export default withCronHealth("/api/rent2buy-verifalia-csv", handler);
