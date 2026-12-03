import { createHash } from "node:crypto";
import { DEALERKIT_REVIEW_TABLE, rowToDealerKitReviewDecision } from "./_dealerkit-review-decisions.js";
import { stablePublishValue } from "../lib/dealerKitPublishRecovery.js";

// A registration can keep reviews for earlier DealerKit supplier stock IDs when the vehicle is
// re-listed. Those rows are history and are never changed or deleted. When DealerKit lists exactly
// one of the reviewed stock IDs as current, staff approve that review as the publishing identity
// once; the approval is recorded in the existing recovery audit and reused until anything changes.
const AUDIT_TABLE = "dealerkit_publish_recovery_audit";
const SUPERSEDED = "dealerkit_review_identity_superseded";
const AMBIGUOUS = "dealerkit_review_identity_ambiguous";
const auditProduct = product => (product === "cars" || product === "rent2buy" ? product : "finance");
const day = value => (value ? String(value).slice(0, 10) : "unknown date");

export class ReviewIdentityError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function planReviewIdentity(registration, rows, currentStockIds) {
  const current = rows.filter(row => currentStockIds.has(row.supplier_stock_id));
  const historical = rows.filter(row => !currentStockIds.has(row.supplier_stock_id))
    .map(row => ({ reviewId: row.id, supplierStockId: row.supplier_stock_id, reviewedAt: row.created_at }))
    .sort((a, b) => a.supplierStockId.localeCompare(b.supplierStockId));
  const problem = `${rows.length} saved DealerKit reviews use ${registration} (stock IDs ${rows.map(row => row.supplier_stock_id).sort().join(", ")}).`;
  if (currentStockIds.size !== 1 || current.length !== 1) {
    return {
      resolvable: false,
      summary: {
        kind: "review_identity", registration, website: "DealerKit review", problem,
        explanation: currentStockIds.size > 1
          ? "DealerKit currently lists more than one vehicle with this registration, so the correct review cannot be chosen safely."
          : "DealerKit does not currently list exactly one of these reviewed stock IDs, so the correct review cannot be chosen safely.",
        recommendation: "Correct the registration or stock record in DealerKit, then save the review again.",
      },
    };
  }
  const chosen = current[0];
  const proposal = { kind: "review_identity", registration, currentReviewId: chosen.id, currentStockId: chosen.supplier_stock_id, historical };
  const approval = createHash("sha256").update(JSON.stringify(stablePublishValue(proposal))).digest("hex");
  return {
    resolvable: true,
    decisionRow: chosen,
    proposal,
    summary: {
      kind: "review_identity", registration, website: "DealerKit review", problem, approval,
      explanation: `${registration} was re-listed in DealerKit. Its current stock ID is ${chosen.supplier_stock_id} (review saved ${day(chosen.created_at)}). `
        + historical.map(row => `${row.supplierStockId} (review saved ${day(row.reviewedAt)})`).join(", ") + " is no longer listed.",
      recommendation: `Approve using the current review for stock ID ${chosen.supplier_stock_id} when publishing ${registration}.`,
      retained: "The earlier review, its photographs and media records are kept unchanged as history. Nothing is published until the normal checks pass.",
    },
  };
}

async function currentStockIdsFor(registration, fetchSnapshot, normalize) {
  const snapshot = await fetchSnapshot({ allowPartial: true });
  return new Set((snapshot.vehicles || [])
    .filter(vehicle => normalize(vehicle?.registration || "") === registration)
    .map(vehicle => String(vehicle?.supplierStockId || "").trim())
    .filter(Boolean));
}

async function loadRows(supabase, registration, label) {
  const { data, error } = await supabase.from(DEALERKIT_REVIEW_TABLE).select("*").eq("registration", registration).limit(20);
  if (error) throw new ReviewIdentityError(502, `${label} read failed: ${error.message || error}`);
  return data || [];
}

async function resolveIdentity({ supabase, registration, label, fetchSnapshot, normalize }) {
  const rows = await loadRows(supabase, registration, label);
  if (!rows.length) throw new ReviewIdentityError(409, `Save the ${label} for ${registration} first.`);
  if (rows.length === 1) return { decisionRow: rows[0] };
  return { rows, plan: planReviewIdentity(registration, rows, await currentStockIdsFor(registration, fetchSnapshot, normalize)) };
}

async function approvalVerified(supabase, approval) {
  const { data, error } = await supabase.from(AUDIT_TABLE).select("id").eq("event", "verified").eq("approval", approval).limit(1);
  if (error) throw new ReviewIdentityError(503, "DealerKit could not check the review identity approval.", { code: "dealerkit_recovery_audit_unavailable", manualAttentionRequired: true });
  return Boolean(data?.length);
}

export async function loadDealerKitReviewDecision(supabase, registration, { label = "DealerKit review", fetchSnapshot, normalize }) {
  const resolved = await resolveIdentity({ supabase, registration, label, fetchSnapshot, normalize });
  if (resolved.decisionRow) return rowToDealerKitReviewDecision(resolved.decisionRow);
  const { plan } = resolved;
  if (plan.resolvable && await approvalVerified(supabase, plan.summary.approval)) return rowToDealerKitReviewDecision(plan.decisionRow);
  throw new ReviewIdentityError(409, plan.summary.problem + " " + plan.summary.explanation, {
    code: plan.resolvable ? SUPERSEDED : AMBIGUOUS,
    manualAttentionRequired: !plan.resolvable,
    recovery: plan.summary,
  });
}

// Records approval of the current review. Recomputed from fresh DealerKit and review data, so an
// approval for a changed situation is refused. Writes audit rows only; reviews are untouched.
export async function approveDealerKitReviewIdentity(supabase, registration, product, approval, { label = "DealerKit review", fetchSnapshot, normalize }) {
  const resolved = await resolveIdentity({ supabase, registration, label, fetchSnapshot, normalize });
  const plan = resolved.plan;
  if (!plan?.resolvable || typeof approval !== "string" || plan.summary.approval !== approval) {
    throw new ReviewIdentityError(409, "DealerKit or the saved reviews changed after approval. Submit again to review the current records.");
  }
  if (!await approvalVerified(supabase, approval)) {
    const details = { ...plan.proposal, recommendation: plan.summary.recommendation };
    // "verified" first: an "approved" row without one would be treated as an unverified Wix repair.
    for (const event of ["verified", "approved"]) {
      const { error } = await supabase.from(AUDIT_TABLE).insert({ registration, product: auditProduct(product), event, approval, details });
      if (error && !(event === "approved" && error.code === "23505")) {
        throw new ReviewIdentityError(503, "The review identity approval could not be recorded. Nothing was published.", { code: "dealerkit_recovery_audit_unavailable", manualAttentionRequired: true });
      }
    }
  }
  return { verified: true, recovery: plan.summary };
}
