// Campaign Progress figures, reconciled with production recipient records.
// Display only: eligibility, suppression, duplicate protection and contact-frequency
// rules are unchanged and still decided by the send resolver.

// Statuses the provider accepted. Bounces, complaints and unsubscribes arrive after
// acceptance, so they still count as accepted (previously they were missing from every figure).
export const PROVIDER_ACCEPTED_STATUSES = Object.freeze([
  "accepted", "sent", "delivered", "opened", "clicked",
  "soft_bounced", "hard_bounced", "blocked", "complained", "unsubscribed", "deferred",
]);
const BOUNCED = new Set(["soft_bounced", "hard_bounced", "blocked"]);

export function summariseRecipientStatuses(statusCounts = {}) {
  const count = (status) => Number(statusCounts[status] || 0);
  const total = Object.values(statusCounts).reduce((sum, value) => sum + Number(value || 0), 0);
  const accepted = PROVIDER_ACCEPTED_STATUSES.reduce((sum, status) => sum + count(status), 0);
  return {
    processed: total,
    accepted,
    delivered: count("delivered") + count("opened") + count("clicked"),
    bounced: [...BOUNCED].reduce((sum, status) => sum + count(status), 0),
    unsubscribed: count("unsubscribed") + count("complained"),
    failed: count("failed"),
    suppressed: count("skipped_suppressed"),
    skipped_duplicate: count("skipped_duplicate"),
    pending: count("pending") + count("submission_unknown"),
  };
}

// Counts recipient statuses without the 1,000-row API cap, paging on the immutable id.
export async function loadRecipientStatusCounts(supabase, applyFilters, assertResult = (result) => result) {
  const counts = {};
  let afterId = "";
  while (true) {
    let query = applyFilters(supabase.from("marketing_email_send_recipients").select("id,status"));
    if (afterId) query = query.gt("id", afterId);
    const result = assertResult(await query.order("id", { ascending: true }).range(0, 999),
      "Could not load campaign recipient records.");
    const rows = result.data || [];
    for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
    if (rows.length < 1000) break;
    afterId = rows[rows.length - 1].id;
  }
  return counts;
}

// total = processed in the saved audience + every contact the saved audience can still send to
// (eligible now, or waiting only on the recent-contact rule). Contacts this campaign reached under
// an earlier audience selection are reported separately instead of inflating the total.
export function buildCampaignProgress({ counts = {}, campaignUniqueRecipients = 0, history = null, lastBatch = null, lastBatchStatuses = null, rules = {} }) {
  const processedInAudience = Number(counts.audience_processed_count || 0);
  const eligibleRemaining = Number(counts.final_eligible_count || 0);
  const waiting = Number(counts.recent_contact_excluded_count || 0);
  const totalAudience = processedInAudience + eligibleRemaining + waiting;
  return {
    audience_pipeline: rules.pipeline || "all",
    audience_mode: rules.mode || "standard",
    total_audience: totalAudience,
    already_processed: processedInAudience,
    eligible_remaining: eligibleRemaining,
    waiting_recent_contact: waiting,
    processed_outside_audience: Math.max(0, Number(campaignUniqueRecipients || 0) - processedInAudience),
    campaign_unique_recipients: Number(campaignUniqueRecipients || 0),
    progress_percent: totalAudience > 0 ? Math.min(100, Math.round((processedInAudience / totalAudience) * 100)) : 0,
    history: history ? summariseRecipientStatuses(history) : null,
    last_batch: lastBatch ? {
      ...summariseRecipientStatuses(lastBatchStatuses || {}),
      sent: summariseRecipientStatuses(lastBatchStatuses || {}).processed,
      completed_at: lastBatch.completed_at || "",
    } : null,
  };
}
