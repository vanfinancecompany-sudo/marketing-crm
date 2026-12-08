// Agent Health Centre rows for Facebook Reel first comments. Read-only.
import { BRANDS, BRAND_KEYS, LIMITS, QUOTA, monthlyCap, quotaState } from "./plan.js";
import { createSupabaseStore } from "./store.js";
import { composioConfig } from "./graphBatch.js";
import { reelCommentsEnabled } from "./worker.js";

const CATEGORY = "Reel first comments";
const SOURCE = "Reel comment task ledger";
const HOUR = 3600000;
// One full two-hour cycle plus margin: a new Reel waiting longer than this was missed by a run.
export const DELIVERY_OVERDUE_MS = 3 * HOUR;

function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "–";
  return ms >= 48 * HOUR ? `${Math.round(ms / 86400000)} days` : `${Math.max(1, Math.round(ms / HOUR))} h`;
}

export function reelCommentHealthFromSnapshot(item, snapshot, { now = new Date(), environment = process.env } = {}) {
  const nowMs = now.getTime();
  const enabled = reelCommentsEnabled(environment);
  const config = composioConfig(environment);
  const rows = [];
  if (!enabled) {
    rows.push(item("reel-comments:status", "Reel first comments", CATEGORY, "disabled",
      "Not enabled. Set FACEBOOK_REEL_COMMENTS_ENABLED=true after the Composio settings are added.", { source: "Server configuration" }));
  } else if (!config.configured) {
    rows.push(item("reel-comments:status", "Reel first comments", CATEGORY, "critical",
      `Enabled but Composio is not configured (missing ${config.missing.join(", ")}).`, { source: "Server configuration" }));
  }
  if (snapshot?.halt?.at) {
    rows.push(item("reel-comments:halt", "Reel first comments HALTED", CATEGORY, "critical",
      `All Reel comment calls and posts are stopped: ${snapshot.halt.reason}. Check the Facebook connection, then clear the halt as described in the release notes.`,
      { lastAt: snapshot.halt.at, source: "Worker identity gate" }));
  }
  const tasks = snapshot?.tasks || [];
  for (const brandKey of BRAND_KEYS) {
    const brand = BRANDS[brandKey];
    const mine = tasks.filter((t) => t.brand === brandKey);
    const count = (status) => mine.filter((t) => t.status === status).length;
    const posted24List = mine.filter((t) => t.status === "posted" && nowMs - Date.parse(t.posted_at) < 24 * HOUR);
    const posted24 = posted24List.length;
    // Only a read-back showing the right Page and the exact text counts as verified (a reconciled
    // uncertain write was confirmed the same way, from the Page's own comment).
    const unverified24 = posted24List.filter((t) => t.last_error_kind === "readback_missing").length;
    const mismatched24 = posted24List.filter((t) => t.last_error_kind === "message_mismatch").length;
    const verified24 = posted24 - unverified24 - mismatched24;
    const lastPosted = mine.filter((t) => t.posted_at).map((t) => t.posted_at).sort().pop() || null;
    const waiting = mine.filter((t) => ["pending", "resolved", "ready", "uncertain", "writing"].includes(t.status));
    const oldestNew = waiting.filter((t) => t.origin === "new").map((t) => nowMs - Date.parse(t.sent_at)).sort((a, b) => b - a)[0];
    const recentProblems = mine.filter((t) => ["needs_review", "failed"].includes(t.status) && nowMs - Date.parse(t.updated_at) < 7 * 86400000);
    const history = mine.filter((t) => t.origin === "history");
    const historyPosted = history.filter((t) => t.status === "posted").length;
    const identity = snapshot?.identity?.[brandKey];
    const wrongAuthor = mine.some((t) => ["wrong_author", "wrong_author_removed"].includes(t.last_error_kind) && t.status === "needs_review");
    let state = "idle";
    if (!enabled) state = "disabled";
    else if (identity?.ok === false || wrongAuthor) state = "critical";
    else if (recentProblems.length || count("uncertain") || unverified24 || mismatched24 || (Number.isFinite(oldestNew) && oldestNew > DELIVERY_OVERDUE_MS)) state = "warning";
    else if (posted24) state = "healthy";
    const problems = [
      identity?.ok === false ? `Page identity not confirmed: ${identity.error || "check the Composio Facebook connection"}.` : "",
      wrongAuthor ? "A comment was attributed to the wrong Page; check the task ledger." : "",
      recentProblems.length ? `${recentProblems.length} need review or failed in 7 days (latest: ${recentProblems[0].last_error || recentProblems[0].status}).` : "",
    ].filter(Boolean).join(" ");
    rows.push(item(`reel-comments:${brandKey}`, `${brand.label} Reel first comments`, CATEGORY, state,
      (Number.isFinite(oldestNew) && oldestNew > DELIVERY_OVERDUE_MS ? `Delivery overdue: a new Reel has waited ${ageText(oldestNew)} without its comment. ` : "") +
      `${verified24} delivered and verified on Facebook in 24 h${lastPosted ? ` (last post ${new Date(lastPosted).toISOString().slice(11, 16)} UTC)` : ""}` +
      (unverified24 ? `; ${unverified24} posted but NOT verified (read-back failed)` : "") +
      (mismatched24 ? `; ${mismatched24} posted with different text on Facebook` : "") + `. Ready ${count("ready")}, waiting ${count("pending") + count("resolved")}, retrying ${count("uncertain")}, needs review ${count("needs_review")}, failed ${count("failed")}. ` +
      `Oldest waiting new Reel: ${ageText(oldestNew)}. History recovery: ${historyPosted} of ${Math.min(LIMITS.historyTargetPerBrand, history.length) || LIMITS.historyTargetPerBrand} posted. ` +
      (identity?.checkedAt ? `Identity ${identity.ok ? "confirmed as " + (identity.name || brand.pageName) : "FAILED"} ${ageText(nowMs - Date.parse(identity.checkedAt))} ago. ` : "") + problems,
      { lastAt: lastPosted, source: SOURCE }));
  }
  const cap = monthlyCap(environment);
  const used = snapshot?.counts?.used31d ?? 0;
  const today = snapshot?.counts?.usedToday ?? 0;
  rows.push(item("reel-comments:quota", "Composio free proxy allowance", CATEGORY, enabled ? quotaState(used, cap) : "idle",
    `${used} of the ${cap} hard cap used in the last ${QUOTA.windowDays} days (free plan allowance ${QUOTA.providerMonthlyAllowance} a month). ${today} of ${QUOTA.dailyCap} today. ` +
    `Historical recovery pauses at ${QUOTA.historyStopsAt}; all calls stop at ${cap}.`, { source: "Proxy call ledger" }));
  const echo = snapshot?.security?.credentialEchoAt;
  if (echo && nowMs - Date.parse(echo) < 7 * 86400000) {
    rows.push(item("reel-comments:security", "Reel comment credential guard", CATEGORY, "warning",
      "Facebook returned a credential-like value in a response. It was discarded and never stored, but Composio's log may hold it: review the batch design and consider reconnecting the Facebook connection.",
      { lastAt: echo, source: "Worker security check" }));
  }
  if (snapshot?.lastRun?.at) {
    // Execution and delivery are reported separately: a run can complete cleanly and still deliver
    // nothing while new Reels wait.
    const newWaiting = tasks.filter((t) => t.origin === "new" && ["pending", "resolved", "ready", "uncertain", "writing"].includes(t.status));
    const overdue = newWaiting.filter((t) => nowMs - Date.parse(t.sent_at) > DELIVERY_OVERDUE_MS).length;
    const run = snapshot.lastRun;
    const posted = Number(run.posted) || 0;
    // Runs recorded before outcomes were split carry only "posted": none of those count as verified.
    const verifiedCount = Number.isFinite(Number(run.verified)) ? Number(run.verified) : 0;
    const unverified = Number(run.unverified) || (Number.isFinite(Number(run.verified)) ? 0 : posted);
    const mismatched = Number(run.mismatched) || 0;
    const partial = run.ok === false || run.state === "partial" || Boolean(run.errors?.length);
    // Any partial run, unverified post or overdue new Reel is a warning, even if other comments landed.
    const state = partial || unverified || mismatched || overdue > 0 ? "warning" : "healthy";
    rows.push(item("reel-comments:last-run", "Reel comment worker last run", CATEGORY, state,
      `Execution: ${partial ? "partial (completed with errors)" : "completed"} (${run.state}, ${run.proxyCalls} proxy calls). ` +
      `Delivery: ${verifiedCount} verified on Facebook` +
      (unverified ? `, ${unverified} posted but not verified` : "") +
      (mismatched ? `, ${mismatched} posted with different text` : "") +
      (newWaiting.length ? `; ${newWaiting.length} new Reel${newWaiting.length === 1 ? "" : "s"} still waiting${overdue ? ` (${overdue} overdue)` : ""}` : "") + "." +
      (run.errors?.length ? ` ${run.errors[0]}` : ""),
      { lastAt: run.at, source: "Worker run summary" }));
  }
  return rows;
}

export async function reelCommentHealthRows(item, db, { now = new Date(), environment = process.env } = {}) {
  const store = createSupabaseStore(db);
  try {
    const snapshot = await store.healthSnapshot(now.toISOString(), QUOTA.windowDays);
    snapshot.security = await store.getState("security");
    snapshot.halt = await store.getState("halt");
    return reelCommentHealthFromSnapshot(item, snapshot, { now, environment });
  } catch (error) {
    if (String(error?.code) === "42P01" || /does not exist/i.test(String(error?.message))) {
      return [item("reel-comments:status", "Reel first comments", CATEGORY, reelCommentsEnabled(environment) ? "critical" : "disabled",
        "Database migration 20261208090000_facebook_reel_first_comments.sql has not been applied.", { source: "Supabase" })];
    }
    throw error;
  }
}
