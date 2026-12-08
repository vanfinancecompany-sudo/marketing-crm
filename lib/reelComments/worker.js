// Facebook Reel first comments: one scheduled run.
//
// A run that has work makes at most two Composio proxy executions (three only to remove a
// wrongly attributed comment):
//   1. READ  - for each brand: the Page token by reference, GET /me with that token (the identity
//      gate), the Page's recent Reels (list omitted, items read one by one) and the first
//      top-level comments of each candidate Reel (list omitted, items read one by one).
//   2. WRITE - only for brands whose Page identity was confirmed in step 1 of this same run:
//      the Page token by reference, /me again, each comment (depends_on /me) and its read-back.
// Newly published Reels always go before historical recovery, which also stops early to keep
// part of the free allowance in reserve.
import { randomUUID } from "node:crypto";
import {
  BRANDS,
  BRAND_KEYS,
  LIMITS,
  QUOTA,
  followUpAffordable,
  classifyGraphError,
  commentMessage,
  evaluateExistingComments,
  listingBaseUrl,
  matchTasksToReels,
  monthlyCap,
  normaliseRegistration,
  quotaDecision,
  reelIndexWindow,
  trackedListingUrl,
} from "./plan.js";
import {
  ProxyError,
  commentAtIndexOp,
  commentsListOp,
  composioConfig,
  deleteCommentOp,
  errorOf,
  executeBatch,
  identityOp,
  isEndOfList,
  okBody,
  pageOnlyGateOp,
  pageTokenOp,
  postCommentOp,
  readBackOp,
  reelAtIndexOp,
  reelsListOp,
  wasAborted,
} from "./graphBatch.js";

const NEW_GRACE_MS = 12 * 60 * 60 * 1000;
const INCOMPLETE_REVIEW_AFTER_MS = 48 * 60 * 60 * 1000;
const COMMENT_OPS = 2 + LIMITS.commentReads; // omitted list + reads + one extra read to detect a longer thread

export function reelCommentsEnabled(environment = process.env) {
  return String(environment.FACEBOOK_REEL_COMMENTS_ENABLED || "").trim() === "true";
}

export function historyEnabled(environment = process.env) {
  return String(environment.FACEBOOK_REEL_COMMENTS_HISTORY || "").trim().toLowerCase() !== "off";
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function shortError(text) {
  return String(text || "").replace(/\s+/g, " ").slice(0, 240);
}

/** Creates tasks for confirmed Reels: new ones first, then the historical backlog. */
export async function seedTasks({ store, nowMs, activationMs, history, dryRun }) {
  const planned = [];
  const eventsByBrand = {};
  for (const brandKey of BRAND_KEYS) {
    const brand = BRANDS[brandKey];
    const events = await store.loadReelEvents(brandKey, { sinceIso: iso(nowMs - LIMITS.historyLookbackDays * 86400000) });
    eventsByBrand[brandKey] = events;
    const existing = await store.listTasks(brandKey);
    const known = new Set(existing.map((t) => String(t.buffer_post_id)));
    const newCutoff = Math.max(activationMs - NEW_GRACE_MS, nowMs - LIMITS.newLookbackHours * 3600000);
    const toRow = (event, origin) => ({
      brand: brandKey,
      page_id: brand.pageId,
      buffer_post_id: event.bufferPostId,
      activity_source_id: event.sourceId,
      registration: event.registration,
      sent_at: event.sentAt,
      origin,
      status: "pending",
      next_attempt_at: iso(nowMs),
    });
    for (const event of events) {
      if (known.has(event.bufferPostId)) continue;
      if (Date.parse(event.sentAt) >= newCutoff) {
        planned.push(toRow(event, "new"));
        known.add(event.bufferPostId);
      }
    }
    if (!history) continue;
    const eligibleHistory = existing.filter((t) => t.origin === "history" && !["skipped", "already_commented"].includes(t.status)).length;
    let needed = LIMITS.historyTargetPerBrand - eligibleHistory;
    const historyCutoff = activationMs - NEW_GRACE_MS;
    for (const event of events) {
      if (needed <= 0) break;
      if (known.has(event.bufferPostId) || Date.parse(event.sentAt) >= historyCutoff) continue;
      planned.push(toRow(event, "history"));
      known.add(event.bufferPostId);
      needed -= 1;
    }
  }
  const inserted = dryRun ? 0 : await store.insertTasks(planned);
  return { planned, inserted, eventsByBrand };
}

function priority(task) {
  const statusRank = { uncertain: 0, ready: 1, resolved: 2, pending: 3, writing: 0 }[task.status] ?? 4;
  return [task.origin === "new" ? 0 : 1, statusRank, -Date.parse(task.sent_at)];
}

function byPriority(a, b) {
  const pa = priority(a);
  const pb = priority(b);
  for (let i = 0; i < pa.length; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function laterReelCount(events, sentAt) {
  const ms = Date.parse(sentAt);
  return events.filter((e) => Date.parse(e.sentAt) > ms + 60_000).length;
}

// Facebook may cap a list page at 25 items, so deeper positions are reached by chaining cursors.
const LIST_PAGE = 25;
const listPages = (maxIndex) => (maxIndex >= 0 ? Math.floor(maxIndex / LIST_PAGE) + 1 : 0);
const listName = (brandKey, pageNo) => `rl_${brandKey}_${pageNo}`;

/** Plans the READ batch within the 50-operation limit, highest priority first. */
export function planReadBatch({ tasks, brandsAllowed, eventsByBrand }) {
  const perBrand = new Map();
  const included = [];
  let opCount = 0;
  const brandState = (brandKey) => {
    if (!perBrand.has(brandKey)) perBrand.set(brandKey, { indices: new Set(), maxIndex: -1, commentChecks: [], needsList: false });
    return perBrand.get(brandKey);
  };
  for (const task of [...tasks].sort(byPriority)) {
    if (!brandsAllowed.has(task.brand)) continue;
    const isNewBrand = !perBrand.has(task.brand);
    let cost = isNewBrand ? 2 : 0; // token + identity
    const state = perBrand.get(task.brand) || { indices: new Set(), needsList: false, maxIndex: -1 };
    let plan;
    // "ready" tasks left from an earlier run are re-checked too: nothing is posted on a check
    // older than this run.
    if (["resolved", "uncertain", "ready"].includes(task.status) && task.video_id) {
      cost += COMMENT_OPS;
      plan = { task, kind: "check", ref: task.video_id };
    } else if (task.status === "pending") {
      const centre = laterReelCount(eventsByBrand[task.brand] || [], task.sent_at);
      const window = reelIndexWindow(centre, Number(task.resolve_attempts) || 0);
      const fresh = window.filter((i) => !state.indices.has(i));
      const pagesNow = state.needsList ? listPages(state.maxIndex) : 0;
      cost += fresh.length + Math.max(0, listPages(Math.max(state.maxIndex ?? -1, ...window)) - pagesNow) + COMMENT_OPS;
      plan = { task, kind: "resolve", window, estimate: Math.min(centre, LIMITS.maxReelIndex) };
    } else {
      continue;
    }
    if (opCount + cost > LIMITS.maxOpsPerBatch) continue;
    opCount += cost;
    const s = brandState(task.brand);
    if (plan.kind === "resolve") {
      s.needsList = true;
      plan.window.forEach((i) => s.indices.add(i));
      s.maxIndex = Math.max(s.maxIndex, ...plan.window);
    }
    included.push(plan);
  }

  const ops = [];
  const names = { tokens: {}, identity: {}, reels: {}, checks: [] };
  for (const [brandKey, s] of perBrand) {
    const page = BRANDS[brandKey].pageId;
    const t = `t_${brandKey}`;
    names.tokens[brandKey] = t;
    names.identity[brandKey] = `me_${brandKey}`;
    ops.push(pageTokenOp(t, page), identityOp(`me_${brandKey}`, t));
    if (s.needsList) {
      for (let pageNo = 0; pageNo < listPages(s.maxIndex); pageNo += 1) {
        ops.push(reelsListOp(listName(brandKey, pageNo), page, LIST_PAGE, t, pageNo ? listName(brandKey, pageNo - 1) : ""));
      }
      names.reels[brandKey] = {};
      for (const i of [...s.indices].sort((a, b) => a - b)) {
        const name = `v_${brandKey}_${i}`;
        names.reels[brandKey][i] = name;
        ops.push(reelAtIndexOp(name, listName(brandKey, Math.floor(i / LIST_PAGE)), i % LIST_PAGE, t));
      }
    }
  }
  included.forEach((plan, n) => {
    const t = names.tokens[plan.task.brand];
    const commentList = `cl_${n}`;
    const ref = plan.kind === "check" ? plan.ref : `{result=${listName(plan.task.brand, Math.floor(plan.estimate / LIST_PAGE))}:$.data.${plan.estimate % LIST_PAGE}.id}`;
    ops.push(commentsListOp(commentList, ref, LIMITS.commentReads + 1, t));
    const reads = [];
    for (let i = 0; i <= LIMITS.commentReads; i += 1) {
      const name = `c_${n}_${i}`;
      reads.push(name);
      ops.push(commentAtIndexOp(name, commentList, i, t));
    }
    names.checks.push({ plan, listName: commentList, reads });
  });
  return { ops, names, included, brands: [...perBrand.keys()] };
}

/**
 * Fail closed: the thread counts as read only if the list succeeded and every position is
 * either a readable comment or Facebook's end-of-list answer, with all readable comments
 * before the end. Any other failure (a comment that could not be read, a missing result, a
 * gap) makes the read incomplete, and an incomplete read is never treated as an empty thread.
 */
export function readCommentThread(results, check) {
  const listResult = results[check.listName];
  if (!listResult || !listResult.omitted) return { complete: false, reason: "comment list failed" };
  const comments = [];
  let ended = false;
  for (const name of check.reads) {
    const result = results[name];
    const body = okBody(result);
    if (body?.id && !ended) {
      comments.push(body);
      continue;
    }
    if (isEndOfList(result)) {
      ended = true;
      continue;
    }
    return { complete: false, reason: body?.id ? "comment after end of list" : "a comment could not be read" };
  }
  return { complete: true, comments };
}

export async function runReelComments({
  store,
  environment = process.env,
  now = () => new Date(),
  execute = executeBatch,
  checkListing,
  dryRun = false,
  runId = randomUUID(),
} = {}) {
  const startedMs = now().getTime();
  const summary = {
    ok: true,
    state: "idle",
    runId,
    dryRun,
    enabled: reelCommentsEnabled(environment),
    created: 0,
    proxyCalls: 0,
    posted: [],
    reconciled: 0,
    alreadyCommented: 0,
    skipped: 0,
    needsReview: 0,
    failed: 0,
    deferred: [],
    errors: [],
    identity: {},
  };
  if (!summary.enabled && !dryRun) return { ...summary, state: "disabled", disabled: true };
  const config = composioConfig(environment);
  if (!config.configured && !dryRun) {
    return { ...summary, ok: false, state: "failed", errors: [`Composio is not configured (missing ${config.missing.join(", ")}).`] };
  }
  if (!dryRun && !(await store.acquireLock(runId, iso(startedMs), LIMITS.leaseMs))) {
    return { ...summary, state: "skipped", skipped: true, detail: "Another run holds the lock." };
  }
  try {
    return await runLocked();
  } finally {
    if (!dryRun) await store.releaseLock(runId).catch(() => {});
  }

  async function runLocked() {
    const nowMs = startedMs;
    let activation = await store.getState("activation");
    if (!activation?.at) {
      activation = { at: iso(nowMs) };
      if (!dryRun) await store.setState("activation", activation);
    }
    const seed = await seedTasks({ store, nowMs, activationMs: Date.parse(activation.at), history: historyEnabled(environment), dryRun });
    summary.created = seed.inserted;
    if (dryRun) {
      return {
        ...summary,
        state: "dry_run",
        wouldCreate: seed.planned.map((t) => ({ brand: t.brand, origin: t.origin, registration: t.registration, sentAt: t.sent_at })),
      };
    }

    // A write-time identity mismatch halts every brand until an operator clears it by hand.
    const halt = await store.getState("halt");
    if (halt?.at) {
      summary.ok = false;
      summary.state = "halted";
      summary.errors.push(`Halted since ${halt.at}: ${halt.reason}. No calls or comments until the halt is cleared (see the release notes).`);
      return finish();
    }

    const cap = monthlyCap(environment);
    const usage = await store.proxyCallCounts(iso(nowMs), QUOTA.windowDays);
    summary.quota = { used31d: usage.used31d, usedToday: usage.usedToday, cap, allowance: QUOTA.providerMonthlyAllowance };
    let usedThisRun = 0;
    const spend = async (purpose, ops, history) => {
      const decision = quotaDecision({ used31d: usage.used31d, usedToday: usage.usedToday, usedThisRun, cap, purpose, history });
      if (!decision.allowed) {
        summary.deferred.push({ purpose, reason: decision.reason });
        return null;
      }
      // Count the attempt before making it, so a crash can never under-count.
      await store.recordProxyCall({ run_id: runId, purpose, op_count: ops.length, outcome: "attempted" });
      usage.used31d += 1;
      usage.usedToday += 1;
      usedThisRun += 1;
      summary.proxyCalls += 1;
      return execute(ops, { config, write: purpose !== "read" });
    };

    let tasks = await store.loadWorkTasks(iso(nowMs));
    // A write whose lease ran out may or may not have reached Facebook: reconcile before any retry.
    for (const task of tasks.filter((t) => t.status === "writing")) {
      const updated = await store.updateTask(task.id, { status: task.video_id ? "uncertain" : "pending", lease_until: null }, { fromStatus: "writing" });
      if (updated) Object.assign(task, updated);
    }

    // Brands whose identity check failed recently are paused instead of retried every run.
    const brandsAllowed = new Set();
    for (const brandKey of BRAND_KEYS) {
      const identity = await store.getState(`identity:${brandKey}`);
      if (identity && identity.ok === false && nowMs - Date.parse(identity.checkedAt || 0) < LIMITS.blockedRecheckMs) {
        summary.identity[brandKey] = { ok: false, paused: true, error: identity.error };
        continue;
      }
      brandsAllowed.add(brandKey);
    }

    // Stock gate: an active CRM stock row, not reserved or sold in DealerKit. If stock cannot be
    // read, that brand fails closed for this run.
    const stock = {};
    for (const brandKey of BRAND_KEYS) {
      try {
        stock[brandKey] = await store.stockAvailability(brandKey, tasks.filter((t) => t.brand === brandKey).map((t) => t.registration));
      } catch (error) {
        brandsAllowed.delete(brandKey);
        summary.errors.push(`${BRANDS[brandKey].label}: stock availability could not be read; nothing posted for this brand (${shortError(error?.message)}).`);
      }
    }
    const availability = (task) => stock[task.brand]?.get(normaliseRegistration(task.registration)) || { available: false, reason: "not_in_active_stock" };
    // Both must hold: the van is in active stock AND its own listing page is live (HTTP 200).
    const vehicleGate = async (task) => {
      const inStock = availability(task);
      if (!inStock.available) return { ok: false, reason: inStock.reason, status: 0 };
      const base = listingBaseUrl(task.brand, task.registration, inStock.webLink || "");
      const check = base ? await checkListing(base) : { live: false, status: 0 };
      return check.live ? { ok: true, base } : { ok: false, reason: "listing_unavailable", status: check.status, transient: check.transient };
    };
    const recordUnavailable = async (task, gate) => {
      const attempts = (Number(task.attempts) || 0) + 1;
      const giveUp = !gate.transient && attempts >= LIMITS.maxListingAttempts;
      const what = { not_in_active_stock: "not in active stock", reserved: "reserved in DealerKit", sold_or_removed: "sold or removed in DealerKit", listing_unavailable: `listing not live (HTTP ${gate.status})` }[gate.reason] || gate.reason;
      await store.updateTask(task.id, {
        attempts,
        status: giveUp ? "skipped" : task.status,
        lease_until: null,
        last_error: giveUp ? `Vehicle ${what}; no comment posted.` : `Vehicle ${what}; will check again.`,
        last_error_kind: gate.reason,
        next_attempt_at: iso(nowMs + LIMITS.retryDelayMs),
      }, { fromStatus: task.status });
      if (giveUp) summary.skipped += 1;
    };
    const live = [];
    // History waits while newer work exists for the brand and stops once the reserve is reached.
    const allowHistory = usage.used31d < Math.min(QUOTA.historyStopsAt, cap);
    const newWork = new Set(tasks.filter((t) => t.origin === "new").map((t) => t.brand));
    tasks = tasks.filter((t) => t.origin === "new" || t.status === "uncertain" || (allowHistory && !newWork.has(t.brand)));
    if (!allowHistory) summary.deferred.push({ purpose: "history", reason: "history_reserve" });
    for (const task of tasks.sort(byPriority)) {
      if (!brandsAllowed.has(task.brand)) continue;
      if (task.status !== "pending" && task.listing_url) {
        live.push(task);
        continue;
      }
      const gate = await vehicleGate(task);
      if (gate.ok) {
        if (task.listing_url !== gate.base) Object.assign(task, await store.updateTask(task.id, { listing_url: gate.base }) || { listing_url: gate.base });
        live.push(task);
        continue;
      }
      await recordUnavailable(task, gate);
    }

    const read = planReadBatch({ tasks: live, brandsAllowed, eventsByBrand: seed.eventsByBrand });
    if (!read.ops.length) {
      summary.state = "idle";
      return finish();
    }
    const historyOnly = read.included.every((p) => p.task.origin === "history");
    let readResult;
    try {
      readResult = await spend("read", read.ops, historyOnly);
    } catch (error) {
      return failRun(error, "read");
    }
    if (!readResult) {
      summary.state = "deferred";
      return finish();
    }
    if (readResult.credentialEcho) {
      summary.errors.push("Facebook returned a credential-like value; it was discarded and not stored.");
      await store.setState("security", { credentialEchoAt: iso(nowMs), runId });
    }
    const verified = new Set();
    const readyForWrite = [];
    const recheck = [];
    const review = async (read, results, { followUp = false } = {}) => {
      // 1. Identity gate per brand.
      for (const brandKey of read.brands) {
        const brand = BRANDS[brandKey];
        const me = okBody(results[read.names.identity[brandKey]]);
        const ok = me && String(me.id) === brand.pageId;
        const error = ok ? null : me ? `Authenticated as ${me.name || "another Page"} (${me.id}), expected ${brand.pageName}.` : graphErrorText(results[read.names.identity[brandKey]]);
        summary.identity[brandKey] = { ok: Boolean(ok), pageId: me?.id || null, name: me?.name || null, error };
        await store.setState(`identity:${brandKey}`, { ok: Boolean(ok), checkedAt: iso(nowMs), pageId: me?.id || null, name: me?.name || null, error });
        if (ok) verified.add(brandKey);
        else {
          verified.delete(brandKey);
          summary.ok = false;
          summary.errors.push(`${brand.label}: Page identity not confirmed. ${error} No comments posted for this brand.`);
        }
      }

      // 2. Match Reels and review existing comments.
      for (const brandKey of verified) {
        const brand = BRANDS[brandKey];
        const indexNames = read.names.reels[brandKey] || {};
        const reelsByIndex = new Map();
        for (const [index, name] of Object.entries(indexNames)) {
          const body = okBody(results[name]);
          if (body?.id) reelsByIndex.set(Number(index), body);
        }
        const resolvePlans = read.included.filter((p) => p.task.brand === brandKey && p.kind === "resolve");
        const taken = new Set(tasks.filter((t) => t.video_id).map((t) => String(t.video_id)));
        const matches = matchTasksToReels(resolvePlans.map((p) => p.task), [...reelsByIndex.values()], brand.pageId, { taken });

        for (const plan of read.included.filter((p) => p.task.brand === brandKey)) {
          const task = plan.task;
          const check = read.names.checks.find((c) => c.plan === plan);
          if (plan.kind === "resolve") {
            const reel = matches.get(task.id);
            if (!reel) {
              const resolveAttempts = (Number(task.resolve_attempts) || 0) + 1;
              const giveUp = resolveAttempts >= LIMITS.maxResolveAttempts;
              await store.updateTask(task.id, {
                resolve_attempts: resolveAttempts,
                status: giveUp ? "needs_review" : "pending",
                last_error: giveUp ? "No published Reel on the Page matched this Buffer post (registration and time)." : "Reel not found yet; widening the search next run.",
                last_error_kind: "reel_not_found",
                next_attempt_at: iso(nowMs),
              });
              if (giveUp) summary.needsReview += 1;
              continue;
            }
            const index = [...reelsByIndex.entries()].find(([, r]) => r === reel)?.[0];
            const patch = { video_id: String(reel.id), video_permalink: reel.permalink_url ? `https://www.facebook.com${reel.permalink_url}` : null, resolve_attempts: (Number(task.resolve_attempts) || 0) + 1 };
            let updated;
            try {
              updated = await store.updateTask(task.id, { ...patch, status: "resolved", last_error: null, last_error_kind: null }, { fromStatus: "pending" });
            } catch (error) {
              if (String(error?.code) === "23505") {
                await store.updateTask(task.id, { status: "needs_review", last_error: "Another Buffer record already owns this Reel.", last_error_kind: "duplicate_reel" });
                summary.needsReview += 1;
                continue;
              }
              throw error;
            }
            if (!updated) continue;
            Object.assign(task, updated);
            // The comment check ran at the estimated position; it only counts if the Reel was there.
            if (index !== plan.estimate) {
              // The Reel sat elsewhere in the list (e.g. newer Reels whose Buffer receipts are not recorded
              // yet): its comments are read by video ID in a follow-up check below, not left for next run.
              if (!followUp) recheck.push(task);
              continue;
            }
          }
          const thread = readCommentThread(results, check);
          if (!thread.complete) {
            // Fail closed: never post on an incomplete read. Escalate if it keeps happening.
            const stale = nowMs - Date.parse(task.sent_at) > INCOMPLETE_REVIEW_AFTER_MS;
            await store.updateTask(task.id, {
              status: stale ? "needs_review" : task.status,
              last_error: `Existing comments could not be fully read (${thread.reason}); nothing posted.`,
              last_error_kind: "comment_read_incomplete",
              next_attempt_at: iso(nowMs + LIMITS.retryDelayMs),
            }, { fromStatus: task.status });
            if (stale) summary.needsReview += 1;
            continue;
          }
          const verdict = evaluateExistingComments(brandKey, thread.comments, { registration: task.registration, baseUrl: task.listing_url });
          const outcome = await applyCommentVerdict(task, verdict);
          if (outcome === "ready") readyForWrite.push(task);
        }
      }
    };
    await review(read, readResult.results);

    // 2b. Follow-up comment check, same run, for Reels found away from the estimated position. Only
    // when the run can still afford the write afterwards; otherwise they are checked next run.
    const followTasks = recheck.filter((t) => verified.has(t.brand));
    const followBudget = followUpAffordable({
      used31d: usage.used31d,
      usedToday: usage.usedToday,
      usedThisRun,
      cap,
      // The write is a history write (subject to the history reserve) only if nothing new is in it.
      history: [...readyForWrite, ...followTasks].every((t) => t.origin === "history"),
    });
    if (followTasks.length && !followBudget.allowed) summary.deferred.push({ purpose: "follow_up", reason: followBudget.reason });
    if (followTasks.length && followBudget.allowed) {
      const follow = planReadBatch({ tasks: followTasks, brandsAllowed: verified, eventsByBrand: seed.eventsByBrand });
      if (follow.ops.length) {
        let followResult = null;
        try {
          followResult = await spend("read", follow.ops, follow.included.every((p) => p.task.origin === "history"));
        } catch (error) {
          summary.errors.push(`Follow-up comment check failed (${shortError(error?.message)}); those Reels are checked next run.`);
        }
        if (followResult) {
          summary.followUpChecks = follow.included.length;
          if (followResult.credentialEcho) {
            summary.errors.push("Facebook returned a credential-like value; it was discarded and not stored.");
            await store.setState("security", { credentialEchoAt: iso(nowMs), runId });
          }
          await review(follow, followResult.results, { followUp: true });
        }
      }
    }

    // 3. Writes, newest first, only for brands verified above.
    const writable = readyForWrite.filter((t) => verified.has(t.brand)).sort(byPriority);
    const perBrand = {};
    const batchTasks = [];
    for (const task of writable) {
      perBrand[task.brand] = perBrand[task.brand] || 0;
      if (perBrand[task.brand] >= LIMITS.maxWritesPerBrandPerRun) continue;
      // Stock and listing re-checked right before posting: the van may have sold since queueing.
      const gate = await vehicleGate(task);
      if (!gate.ok) {
        await recordUnavailable(task, gate);
        continue;
      }
      if (gate.base !== task.listing_url) task.listing_url = gate.base;
      const message = commentMessage(task.brand, trackedListingUrl(task.brand, task.listing_url, task.video_id));
      if (!message) continue;
      const claimed = await store.updateTask(task.id, {
        status: "writing",
        message,
        listing_url: task.listing_url,
        attempts: (Number(task.attempts) || 0) + 1,
        lease_until: iso(nowMs + LIMITS.leaseMs),
        correlation_id: runId,
      }, { fromStatus: "ready" });
      if (!claimed) continue;
      perBrand[task.brand] += 1;
      batchTasks.push(claimed);
    }
    if (!batchTasks.length) {
      summary.state = summary.errors.length ? "partial" : "checked";
      return finish();
    }

    const writeOps = [];
    const writeNames = new Map();
    for (const brandKey of [...new Set(batchTasks.map((t) => t.brand))]) {
      const t = `wt_${brandKey}`;
      writeOps.push(
        pageTokenOp(t, BRANDS[brandKey].pageId),
        identityOp(`who_${brandKey}`, t),
        pageOnlyGateOp(`gate_${brandKey}`, t, `who_${brandKey}`),
      );
    }
    batchTasks.forEach((task, n) => {
      const t = `wt_${task.brand}`;
      // Every comment depends on the Page-only gate: an empty token (user fallback) aborts it.
      writeOps.push(postCommentOp(`p_${n}`, task.video_id, task.message, t, `gate_${task.brand}`));
      writeOps.push(readBackOp(`rb_${n}`, `p_${n}`, t));
      writeNames.set(task.id, { post: `p_${n}`, readBack: `rb_${n}` });
    });

    let writeResult;
    try {
      writeResult = await spend("write", writeOps, batchTasks.every((t) => t.origin === "history"));
    } catch (error) {
      for (const task of batchTasks) {
        if (error instanceof ProxyError && error.uncertain) {
          await store.updateTask(task.id, { status: "uncertain", lease_until: null, last_error: shortError(error.message), last_error_kind: "uncertain_write", next_attempt_at: iso(nowMs) }, { fromStatus: "writing" });
        } else {
          await releaseToReady(task, error?.kind || "transient", error?.message);
        }
      }
      return failRun(error, "write");
    }
    if (!writeResult) {
      for (const task of batchTasks) await store.updateTask(task.id, { status: "ready", lease_until: null, attempts: Math.max(0, (Number(task.attempts) || 1) - 1) }, { fromStatus: "writing" });
      summary.state = "deferred";
      return finish();
    }

    // Write-time identity, checked for every brand in the batch. A mismatch halts everything.
    const writeBrands = [...new Set(batchTasks.map((t) => t.brand))];
    const gateFailed = new Set();
    for (const brandKey of writeBrands) {
      const brand = BRANDS[brandKey];
      const who = okBody(writeResult.results[`who_${brandKey}`]);
      const gate = writeResult.results[`gate_${brandKey}`];
      const gatePassed = Boolean(gate?.omitted);
      if (who && String(who.id) !== brand.pageId) {
        await raiseHalt(`${brand.label} write batch authenticated as ${who.id}, not ${brand.pageId}`);
      }
      if (!gatePassed || !who) {
        gateFailed.add(brandKey);
        const error = `Write identity gate failed for ${brand.label}; comments were not sent. Reconnect the Facebook Page in Composio.`;
        summary.ok = false;
        summary.errors.push(error);
        await store.setState(`identity:${brandKey}`, { ok: false, checkedAt: iso(nowMs), error });
      }
    }

    const wrongAuthor = [];
    for (const task of batchTasks) {
      const brand = BRANDS[task.brand];
      const names = writeNames.get(task.id);
      const post = writeResult.results[names.post];
      const posted = okBody(post);
      if (!posted?.id) {
        if (!post || post.omitted || post.body === null || wasAborted(post) || gateFailed.has(task.brand)) {
          // Not executed (the gate or identity operation failed): nothing reached Facebook.
          await releaseToReady(task, "identity", gateFailed.has(task.brand) ? "Write identity gate failed; not sent." : "Comment request was aborted; not sent.");
          continue;
        }
        const graphError = errorOf(post);
        const kind = classifyGraphError(graphError);
        if (kind === "invalid" || kind === "blocked_by_facebook") {
          await store.updateTask(task.id, { status: "needs_review", lease_until: null, last_error: `Facebook refused the comment (${kind}, code ${graphError?.code}).`, last_error_kind: kind }, { fromStatus: "writing" });
          summary.needsReview += 1;
        } else {
          await releaseToReady(task, kind, `Facebook error code ${graphError?.code}.`);
        }
        continue;
      }
      const back = okBody(writeResult.results[names.readBack]);
      const authorId = String(back?.from?.id || "");
      const patch = {
        lease_until: null,
        comment_id: String(posted.id),
        canonical_comment_id: back?.id ? String(back.id) : null,
        comment_permalink: back?.permalink_url || null,
        author_id: authorId || null,
        posted_at: iso(nowMs),
      };
      if (!back) {
        // Posted, but the read-back failed: keep it recorded as posted with a warning.
        await store.updateTask(task.id, { ...patch, status: "posted", last_error: "Comment posted; read-back unavailable.", last_error_kind: "readback_missing" }, { fromStatus: "writing" });
        summary.posted.push({ brand: task.brand, registration: task.registration, videoId: task.video_id, commentId: patch.comment_id, verified: false, outcome: "unverified" });
        summary.errors.push(`${brand.label}: comment on Reel ${task.video_id} posted but not read back.`);
        continue;
      }
      if (authorId !== brand.pageId) {
        await store.updateTask(task.id, { ...patch, status: "needs_review", last_error: `Comment attributed to ${back?.from?.name || authorId}, not ${brand.pageName}.`, last_error_kind: "wrong_author" }, { fromStatus: "writing" });
        wrongAuthor.push({ task, commentId: patch.canonical_comment_id || patch.comment_id, authorId });
        await raiseHalt(`${brand.label} comment on Reel ${task.video_id} was attributed to ${authorId}`);
        summary.ok = false;
        summary.needsReview += 1;
        continue;
      }
      const messageOk = String(back.message || "") === task.message;
      await store.updateTask(task.id, { ...patch, status: "posted", last_error: messageOk ? null : "Posted; Facebook shows different text.", last_error_kind: messageOk ? null : "message_mismatch" }, { fromStatus: "writing" });
      // Verified = read back from Facebook with the right Page as author AND the exact text sent.
      summary.posted.push({ brand: task.brand, registration: task.registration, videoId: task.video_id, commentId: patch.canonical_comment_id || patch.comment_id, verified: messageOk, outcome: messageOk ? "verified" : "mismatch" });
      if (!messageOk) summary.errors.push(`${brand.label}: comment on Reel ${task.video_id} posted, but Facebook shows different text.`);
    }

    // 4. A comment under the wrong Page is removed immediately, using that Page's own token.
    const deletable = wrongAuthor.filter((w) => BRAND_KEYS.some((b) => BRANDS[b].pageId === w.authorId));
    if (deletable.length) {
      const ops = [];
      deletable.forEach((w, n) => {
        const t = `dt_${n}`;
        ops.push(pageTokenOp(t, w.authorId), identityOp(`dme_${n}`, t), deleteCommentOp(`d_${n}`, w.commentId, t, `dme_${n}`));
      });
      let deleted = null;
      try {
        deleted = await spend("delete", ops.slice(0, 48), false);
      } catch (error) {
        summary.errors.push(`Could not remove a wrongly attributed comment: ${shortError(error.message)}`);
      }
      for (const [n, w] of deletable.entries()) {
        const ok = deleted && okBody(deleted.results[`d_${n}`])?.success === true;
        await store.updateTask(w.task.id, { last_error: ok ? "Wrongly attributed comment removed; review the Page connection." : "Wrongly attributed comment NOT removed; remove it manually.", last_error_kind: ok ? "wrong_author_removed" : "wrong_author" });
        summary.errors.push(`${BRANDS[w.task.brand].label}: comment on Reel ${w.task.video_id} was attributed to another Page (${ok ? "removed" : "not removed"}).`);
      }
    }
    summary.state = summary.errors.length ? "partial" : summary.posted.length ? "posted" : "checked";
    return finish();
  }

  async function applyCommentVerdict(task, verdict) {
    if (verdict.verdict === "clear") {
      if (task.status === "uncertain" && (Number(task.attempts) || 0) >= LIMITS.maxUncertainReconciles) {
        await store.updateTask(task.id, { status: "needs_review", last_error: "Repeated uncertain writes; check the Reel before retrying.", last_error_kind: "uncertain_write" });
        summary.needsReview += 1;
        return "review";
      }
      const updated = await store.updateTask(task.id, { status: "ready", last_error: null, last_error_kind: null }, { fromStatus: task.status });
      if (updated) Object.assign(task, updated);
      return updated ? "ready" : "none";
    }
    if (["already_commented", "page_link_present"].includes(verdict.verdict)) {
      const reconciled = task.status === "uncertain" && verdict.verdict === "already_commented";
      await store.updateTask(task.id, reconciled
        ? { status: "posted", comment_id: verdict.commentId, author_id: BRANDS[task.brand].pageId, posted_at: iso(startedMs), last_error: "Posted; confirmed by reconciliation after an uncertain write.", last_error_kind: "reconciled" }
        : { status: "already_commented", comment_id: verdict.commentId, last_error: null, last_error_kind: null });
      if (reconciled) summary.reconciled += 1;
      else summary.alreadyCommented += 1;
      return "done";
    }
    await store.updateTask(task.id, { status: "needs_review", last_error: "The Reel has more comments than were checked; confirm there is no company link, then requeue.", last_error_kind: "crowded_thread" });
    summary.needsReview += 1;
    return "review";
  }

  /** Stops every future call and comment until an operator removes the "halt" state row. */
  async function raiseHalt(reason) {
    summary.ok = false;
    summary.halted = true;
    summary.errors.push(`HALTED: ${reason}. All Reel comments are stopped until the halt is cleared.`);
    const existing = await store.getState("halt");
    if (!existing?.at) await store.setState("halt", { at: iso(startedMs), runId, reason });
  }

  async function releaseToReady(task, kind, message) {
    const attempts = Number(task.attempts) || 1;
    const giveUp = attempts >= LIMITS.maxTransientAttempts;
    await store.updateTask(task.id, {
      status: giveUp ? "failed" : "ready",
      lease_until: null,
      last_error: shortError(message || `Not posted (${kind}).`),
      last_error_kind: kind,
      next_attempt_at: iso(startedMs + LIMITS.retryDelayMs),
    }, { fromStatus: "writing" });
    if (giveUp) summary.failed += 1;
  }

  function graphErrorText(result) {
    const error = errorOf(result);
    if (!error) return "No identity response.";
    return `Facebook error ${error.code ?? "?"} (${classifyGraphError(error)}).`;
  }

  async function failRun(error, stage) {
    summary.ok = false;
    summary.state = "failed";
    const kind = error instanceof ProxyError ? error.kind : "internal";
    summary.errors.push(`${stage} failed (${kind}): ${shortError(error?.message)}`);
    if (error?.graphError && ["auth", "permission"].includes(classifyGraphError(error.graphError))) {
      for (const brandKey of BRAND_KEYS) {
        await store.setState(`identity:${brandKey}`, { ok: false, checkedAt: iso(startedMs), error: "Facebook authorisation rejected; reconnect the Facebook connection in Composio." });
      }
    }
    return finish();
  }

  async function finish() {
    const lite = {
      at: iso(startedMs),
      runId,
      state: summary.state,
      ok: summary.ok,
      proxyCalls: summary.proxyCalls,
      posted: summary.posted.length,
      verified: summary.posted.filter((p) => p.outcome === "verified").length,
      unverified: summary.posted.filter((p) => p.outcome === "unverified").length,
      mismatched: summary.posted.filter((p) => p.outcome === "mismatch").length,
      errors: summary.errors.slice(0, 5),
      deferred: summary.deferred,
    };
    await store.setState("last_run", lite).catch(() => {});
    return summary;
  }
}
