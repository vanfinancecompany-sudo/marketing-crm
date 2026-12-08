import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  BRANDS, LIMITS, QUOTA, commentMessage, evaluateExistingComments, listingBaseUrl, matchTasksToReels,
  followUpAffordable, monthlyCap, quotaDecision, reelIndexWindow, trackedListingUrl,
} from "../lib/reelComments/plan.js";
import { ProxyError, containsCredential, executeBatch, identityOp, isEndOfList, pageTokenOp, postCommentOp, redact } from "../lib/reelComments/graphBatch.js";
import { planReadBatch, readCommentThread, runReelComments } from "../lib/reelComments/worker.js";
import { createSupabaseStore } from "../lib/reelComments/store.js";
import { reelCommentHealthFromSnapshot } from "../lib/reelComments/health.js";

const R2B = BRANDS.rent2buy.pageId;
const USER = "10000000000000001";
const VFC = BRANDS.vanfinance.pageId;
const API_KEY = "ak_test_secret_value_123456";
const ENV = {
  FACEBOOK_REEL_COMMENTS_ENABLED: "true",
  COMPOSIO_API_KEY: API_KEY,
  COMPOSIO_USER_ID: "pg-test-user",
  COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID: "ca_test",
};
const NOW = Date.parse("2026-12-09T12:50:00Z");
const item = (key, label, category, state, detail, extra = {}) => ({ key, label, category, state, detail, ...extra });

// ---------------------------------------------------------------- pure rules

test("listing links and comment copy match the approved pilot comments exactly", () => {
  const vfcBase = listingBaseUrl("vanfinance", "BJ21 FZX");
  assert.equal(vfcBase, "https://www.vanfinancecompany.co.uk/vans/bj21fzx");
  assert.equal(commentMessage("vanfinance", trackedListingUrl("vanfinance", vfcBase, "2248179869408981")),
    "View this van, explore finance options and apply online: https://www.vanfinancecompany.co.uk/vans/bj21fzx?utm_source=facebook&utm_medium=organic_social&utm_campaign=reel_first_comment&utm_content=vanfinance_2248179869408981");
  const r2bBase = listingBaseUrl("rent2buy", "GK66OSW", "https://www.rent2buyvans.co.uk/van-pages/gk66osw");
  assert.equal(commentMessage("rent2buy", trackedListingUrl("rent2buy", r2bBase, "4696095717298287")),
    "Interested in this van? View full details, pricing and apply online: https://www.rent2buyvans.co.uk/van-pages/gk66osw?utm_source=facebook&utm_medium=organic_social&utm_campaign=reel_first_comment&utm_content=rent2buy_4696095717298287");
  // A legacy VFC link stored on a Rent2Buy row is never used.
  assert.equal(listingBaseUrl("rent2buy", "GK66OSW", "https://www.vanfinancecompany.co.uk/van-finance/GK66OSW"), "https://www.rent2buyvans.co.uk/van-pages/gk66osw");
  assert.equal(trackedListingUrl("rent2buy", r2bBase, "not-a-video"), "");
});

test("free-tier quota: hard caps, daily cap, per-run cap and history reserve", () => {
  assert.equal(monthlyCap({}), 900);
  assert.equal(monthlyCap({ FACEBOOK_REEL_COMMENTS_MONTHLY_CAP: "5000" }), 900, "environment can never raise the cap");
  assert.equal(monthlyCap({ FACEBOOK_REEL_COMMENTS_MONTHLY_CAP: "300" }), 300);
  assert.equal(quotaDecision({ used31d: 899 }).allowed, true);
  assert.equal(quotaDecision({ used31d: 900 }).reason, "monthly_cap");
  assert.equal(quotaDecision({ used31d: 10, usedToday: 40 }).reason, "daily_cap");
  assert.equal(quotaDecision({ used31d: 10, usedThisRun: 3 }).reason, "run_cap");
  assert.equal(quotaDecision({ used31d: 600, history: true }).reason, "history_reserve");
  assert.equal(quotaDecision({ used31d: 600, history: false }).allowed, true);
  assert.equal(quotaDecision({ used31d: 899, purpose: "delete", history: true }).allowed, true);
  assert.ok(QUOTA.hardMonthlyCap < QUOTA.providerMonthlyAllowance);
});

test("existing company comments are recognised, including legacy and untracked links", () => {
  const base = "https://www.vanfinancecompany.co.uk/vans/yr73orv";
  const legacy = [{ id: "1", from: { id: VFC }, message: "Finance this van: https://www.vanfinancecompany.co.uk/van-finance/YR73ORV" }];
  assert.equal(evaluateExistingComments("vanfinance", legacy, { registration: "YR73ORV", baseUrl: base }).verdict, "already_commented");
  const otherPage = [{ id: "2", from: { id: R2B }, message: base }];
  assert.equal(evaluateExistingComments("vanfinance", otherPage, { registration: "YR73ORV", baseUrl: base }).verdict, "clear");
  const customer = [{ id: "3", from: { id: "999" }, message: "is this still available? " + base }];
  assert.equal(evaluateExistingComments("vanfinance", customer, { registration: "YR73ORV", baseUrl: base }).verdict, "clear");
  const homepage = [{ id: "4", from: { id: VFC }, message: "https://www.vanfinancecompany.co.uk/" }];
  assert.equal(evaluateExistingComments("vanfinance", homepage, { registration: "YR73ORV", baseUrl: base }).verdict, "page_link_present");
  const elsewhere = [{ id: "5", from: { id: VFC }, message: "Watch more: https://www.youtube.com/@vfc" }];
  assert.equal(evaluateExistingComments("vanfinance", elsewhere, { registration: "YR73ORV", baseUrl: base }).verdict, "clear");
  const crowded = Array.from({ length: LIMITS.commentReads + 1 }, (_, i) => ({ id: String(i), from: { id: "1" }, message: "hi" }));
  assert.equal(evaluateExistingComments("vanfinance", crowded, { registration: "YR73ORV", baseUrl: base }).verdict, "crowded");
});

test("Reels are matched by owning Page, registration and Buffer time; closest wins", () => {
  const tasks = [{ id: 1, registration: "GK66OSW", sent_at: "2026-12-07T19:20:00Z" }];
  const reel = (id, reg, at, page = R2B) => ({ id, from: { id: page }, created_time: at, description: `X\nREGISTRATION: ${reg}\n` });
  const matches = matchTasksToReels(tasks, [
    reel("a", "GK66OSW", "2026-12-07T15:20:00Z"),
    reel("b", "GK66OSW", "2026-12-07T19:20:07Z", VFC),
    reel("c", "GK66OSW", "2026-12-07T19:20:07Z"),
    reel("d", "PJ66MUB", "2026-12-07T19:21:00Z"),
  ], R2B);
  assert.equal(matches.get(1).id, "c");
  assert.deepEqual(reelIndexWindow(0), [0, 1, 2]);
  assert.deepEqual(reelIndexWindow(5, 1), [3, 4, 5, 6, 7, 8, 9]);
});

test("credentials: redaction, refusal to send tokens, and API errors never echo the key", async () => {
  assert.ok(containsCredential('{"next":"https://graph.facebook.com/x?access_token=EAABsecretsecretsecret&after=1"}'));
  assert.ok(!containsCredential("me?fields=id&access_token={result=t_r2b:$.access_token}"));
  assert.ok(!redact(`key ${API_KEY} EAABsecretsecretsecret`, [API_KEY]).includes("secret_value"));
  const config = { configured: true, apiKey: API_KEY, userId: "u", connectedAccountId: "ca" };
  await assert.rejects(executeBatch([{ name: "x", method: "GET", relative_url: "me?access_token=EAABsecretsecretsecret" }], { config, fetchImpl: async () => { throw new Error("must not send"); } }),
    (e) => e instanceof ProxyError && e.kind === "invalid");
  await assert.rejects(executeBatch([{ name: "x", method: "GET", relative_url: "me" }], { config, fetchImpl: async () => ({ status: 401, text: async () => `bad key ${API_KEY}` }) }),
    (e) => e.kind === "auth" && !e.message.includes(API_KEY));
  await assert.rejects(executeBatch([{ name: "x", method: "POST", relative_url: "1/comments" }], { config, write: true, fetchImpl: async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); } }),
    (e) => e.kind === "transient" && e.uncertain === true);
  let sent;
  const echoed = await executeBatch([{ name: "x", method: "GET", relative_url: "me" }], {
    config,
    fetchImpl: async (url, init) => {
      sent = init;
      return { status: 200, text: async () => JSON.stringify({ status: 200, data: [{ code: 200, body: JSON.stringify({ data: [], paging: { next: "https://g/x?access_token=EAABsecretsecretsecret" } }) }] }) };
    },
  });
  assert.equal(echoed.credentialEcho, true);
  assert.ok(!JSON.stringify(echoed.results).includes("EAABsecret"));
  assert.equal(sent.headers["x-api-key"], API_KEY);
  assert.ok(!sent.body.includes(API_KEY), "the API key travels only in the header");
});

// ---------------------------------------------------------------- simulated Facebook + Composio

function reelDescription(reg) {
  return `NO CREDIT CHECK\n\nREGISTRATION: ${reg}\nYEAR: 2020\n`;
}

function createFacebook() {
  const fb = {
    pages: { [R2B]: { name: "RENT to BUY VANS", reels: [] }, [VFC]: { name: "Van Finance Company", reels: [] } },
    comments: new Map(),
    seq: 100,
    lostPages: new Set(),
    tokenOverride: {},
    unreadable: new Set(),
    posts: [],
    deletes: [],
    batches: [],
    addReel(page, id, reg, at) {
      fb.pages[page].reels.unshift({ id, description: reelDescription(reg), created_time: at, permalink_url: `/reel/${id}/`, from: { id: page }, published: true });
      fb.comments.set(id, []);
    },
    addComment(videoId, fromId, message) {
      const id = `${videoId}_${fb.seq++}`;
      fb.comments.get(videoId).push({ id, from: { id: fromId }, message });
      return id;
    },
  };
  // Mirrors behaviour observed live on 8 Dec 2026:
  //  - an empty token reference silently runs as the USER (not an error);
  //  - a Page token cannot fetch another Page's token (no token, but no error either);
  //  - a person has no video_reels edge (code 100), so the Page-only gate fails for the user;
  //  - a request whose depends_on parent failed is aborted with code 960;
  //  - reading past the end of a list: code 100 / subcode 33 without an object ID.
  fb.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const ops = JSON.parse(body.parameters.find((p) => p.name === "batch").value);
    fb.batches.push(ops);
    fb.beforeBatch?.(ops);
    const named = {};
    const tokens = {};
    const items = [];
    const ok = (op, value) => {
      named[op.name] = { ok: true, value };
      return op.omit_response_on_success ? null : { code: 200, body: JSON.stringify(value) };
    };
    const err = (op, code, error) => {
      named[op.name] = { ok: false };
      return { code, body: JSON.stringify({ error }) };
    };
    const endOfList = (op) => err(op, 400, { message: "Unsupported get request. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api", type: "GraphMethodException", code: 100, error_subcode: 33 });
    const noObject = (op, id) => err(op, 400, { message: `Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation.`, type: "GraphMethodException", code: 100, error_subcode: 33 });
    for (const op of ops) {
      if (op.depends_on && !named[op.depends_on]?.ok) {
        items.push(err(op, 500, { message: "Request aborted. This could happen if a dependent request failed or the entire request timed out.", type: "FacebookApiException", code: 960 }));
        continue;
      }
      const tokenName = op.relative_url.match(/access_token=\{result=(\w+):\$\.access_token\}/)?.[1];
      const asPage = tokenName ? (tokens[tokenName] || null) : null; // null = USER fallback
      let path = op.relative_url.replace(/\{result=(\w+):\$\.data\.(\d+)\.id\}/g, (_, n, i) => named[n]?.value?.data?.[Number(i)]?.id ?? "");
      path = path.replace(/\{result=(\w+):\$\.id\}/g, (_, n) => named[n]?.value?.id ?? "");
      path = path.replace(/\{result=(\w+):\$\.paging\.cursors\.after\}/g, (_, n) => named[n]?.value?.paging?.cursors?.after ?? "");
      const [route, query] = path.split("?");
      const params = new URLSearchParams(query);
      if (!route || route.startsWith("/")) { items.push(endOfList(op)); continue; }
      let m;
      if ((m = route.match(/^(\d+)$/)) && params.get("fields") === "access_token") {
        const page = m[1];
        const allowed = asPage === null ? !fb.lostPages.has(page) : asPage === page;
        if (allowed) {
          tokens[op.name] = fb.tokenOverride[page] || page;
          items.push(ok(op, { access_token: "EAAB" + "x".repeat(20), id: page }));
        } else {
          items.push(ok(op, { id: page }));
        }
      } else if (route === "me") {
        const id = asPage || USER;
        items.push(ok(op, { id, name: fb.pages[id]?.name || "Personal profile" }));
      } else if (route === "me/video_reels") {
        if (!asPage) { items.push(err(op, 400, { message: "(#100) Tried accessing nonexisting field (video_reels)", type: "OAuthException", code: 100 })); continue; }
        items.push(ok(op, { data: fb.pages[asPage].reels.slice(0, 1).map((r) => ({ id: r.id })) }));
      } else if ((m = route.match(/^(\d+)\/video_reels$/))) {
        const limit = Math.min(25, Number(params.get("limit")));
        const offset = Number(params.get("after") || 0);
        items.push(ok(op, { data: fb.pages[m[1]].reels.slice(offset, offset + limit).map((r) => ({ id: r.id })), paging: { cursors: { after: String(offset + limit) }, next: "https://graph.facebook.com/next?access_token=EAABleakleakleakleak" } }));
      } else if ((m = route.match(/^(\d+)\/comments$/)) && op.method === "GET") {
        const list = fb.comments.get(m[1]);
        if (!list) { items.push(noObject(op, m[1])); continue; }
        items.push(ok(op, { data: list.slice(0, Number(params.get("limit"))).map((c) => ({ id: c.id })) }));
      } else if ((m = route.match(/^(\d+)\/comments$/)) && op.method === "POST") {
        const message = new URLSearchParams(op.body).get("message");
        const author = asPage || USER; // worst case: Facebook accepts a comment from the person
        const id = fb.addComment(m[1], author, message);
        fb.posts.push({ videoId: m[1], author, message });
        items.push(ok(op, { id }));
      } else if (op.method === "DELETE") {
        fb.deletes.push(route);
        items.push(ok(op, { success: true }));
      } else {
        const reel = Object.values(fb.pages).flatMap((p) => p.reels).find((r) => r.id === route);
        if (reel) { items.push(ok(op, reel)); continue; }
        const comment = [...fb.comments.values()].flat().find((c) => c.id === route);
        if (comment && fb.unreadable.has(comment.id)) { items.push(noObject(op, comment.id)); continue; }
        if (comment) {
          const [video, cid] = comment.id.split("_");
          const readBack = String(op.name || "").startsWith("rb_");
          if (readBack && fb.readBackFails?.has(video)) { items.push({ code: 500, headers: [], body: JSON.stringify({ error: { code: 2, message: "Service temporarily unavailable" } }) }); continue; }
          if (readBack && fb.readBackText?.[video]) { items.push(ok(op, { ...comment, message: fb.readBackText[video], id: `9${video}_${cid}`, from: { id: comment.from.id, name: fb.pages[comment.from.id]?.name }, permalink_url: `https://www.facebook.com/reel/${video}/?comment_id=${cid}` })); continue; }
          items.push(ok(op, { ...comment, id: `9${video}_${cid}`, from: { id: comment.from.id, name: fb.pages[comment.from.id]?.name || "Personal profile" }, permalink_url: `https://www.facebook.com/reel/${video}/?comment_id=${cid}` }));
          continue;
        }
        items.push(noObject(op, route));
      }
    }
    return { status: 200, text: async () => JSON.stringify({ status: 200, data: items }) };
  };
  return fb;
}

function createMemoryStore({ events = {}, rentLinks = {}, stock = {}, stockError = "" } = {}) {
  let nextId = 1;
  const s = {
    tasks: [],
    calls: [],
    state: new Map(),
    async loadReelEvents(brand) { return (events[brand] || []).slice().sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt)); },
    async listTasks(brand) { return s.tasks.filter((t) => t.brand === brand); },
    async insertTasks(rows) {
      let n = 0;
      for (const row of rows) {
        if (s.tasks.some((t) => t.buffer_post_id === row.buffer_post_id)) continue;
        s.tasks.push({ id: nextId++, attempts: 0, resolve_attempts: 0, video_id: null, listing_url: null, ...row });
        n += 1;
      }
      return n;
    },
    async loadWorkTasks(nowIso) {
      const now = Date.parse(nowIso);
      return s.tasks.filter((t) => (["pending", "resolved", "ready", "uncertain"].includes(t.status) && Date.parse(t.next_attempt_at) <= now)
        || (t.status === "writing" && Date.parse(t.lease_until) < now)).map((t) => ({ ...t }));
    },
    async updateTask(id, patch, { fromStatus } = {}) {
      const task = s.tasks.find((t) => t.id === id);
      if (!task || (fromStatus && task.status !== fromStatus)) return null;
      if (patch.video_id && s.tasks.some((t) => t.id !== id && t.page_id === task.page_id && t.video_id === patch.video_id)) {
        throw Object.assign(new Error("duplicate"), { code: "23505" });
      }
      Object.assign(task, patch);
      return { ...task };
    },
    async proxyCallCounts(nowIso, days) {
      const now = Date.parse(nowIso);
      return {
        used31d: s.calls.filter((c) => now - Date.parse(c.called_at) < days * 86400000).length,
        usedToday: s.calls.filter((c) => now - Date.parse(c.called_at) < 86400000).length,
      };
    },
    async recordProxyCall(row) { s.calls.push({ ...row, called_at: new Date(s.clock).toISOString() }); },
    async getState(key) { return s.state.get(key) || null; },
    async setState(key, value) { s.state.set(key, value); },
    async acquireLock() { return true; },
    async releaseLock() {},
    stock,
    stockError,
    async stockAvailability(brand, regs) {
      if (s.stockError === brand) throw new Error("stock table unavailable");
      return new Map(regs.map((reg) => [reg, s.stock[reg] || { available: true, reason: "", webLink: rentLinks[reg] || "" }]));
    },
    clock: NOW,
  };
  return s;
}

function event(id, reg, sentAt) {
  return { sourceId: `buffer:${id}`, bufferPostId: id, registration: reg, sentAt, sent: true };
}

async function run(store, fb, { at = NOW, env = ENV, live = () => true, ...rest } = {}) {
  store.clock = at;
  return runReelComments({
    store,
    environment: env,
    now: () => new Date(at),
    execute: (ops, options) => executeBatch(ops, { ...options, fetchImpl: fb.fetch }),
    checkListing: async (url) => ({ live: live(url), status: live(url) ? 200 : 404 }),
    ...rest,
  });
}

function scenario() {
  const fb = createFacebook();
  fb.addReel(R2B, "4001", "KN70NUV", "2026-12-09T11:20:07Z");
  fb.addReel(VFC, "5001", "LD21EZH", "2026-12-09T11:30:05Z");
  const store = createMemoryStore({
    events: {
      rent2buy: [event("b-r1", "KN70NUV", "2026-12-09T11:20:00Z")],
      vanfinance: [event("b-v1", "LD21EZH", "2026-12-09T11:30:00Z")],
    },
    rentLinks: { KN70NUV: "https://www.rent2buyvans.co.uk/van-pages/kn70nuv" },
  });
  return { fb, store };
}

// ---------------------------------------------------------------- worker behaviour

test("new Reels for both brands: identity verified first, one comment each, read back, then no duplicates", async () => {
  const { fb, store } = scenario();
  const result = await run(store, fb);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.proxyCalls, 2, "one read batch and one write batch");
  assert.equal(fb.posts.length, 2);
  assert.deepEqual(fb.posts.map((p) => [p.videoId, p.author]).sort(), [["4001", R2B], ["5001", VFC]]);
  assert.ok(fb.posts.find((p) => p.videoId === "5001").message.endsWith("/vans/ld21ezh?utm_source=facebook&utm_medium=organic_social&utm_campaign=reel_first_comment&utm_content=vanfinance_5001"));
  assert.ok(fb.posts.find((p) => p.videoId === "4001").message.startsWith("Interested in this van? View full details, pricing and apply online: https://www.rent2buyvans.co.uk/van-pages/kn70nuv?"));
  assert.deepEqual(store.tasks.map((t) => t.status), ["posted", "posted"]);
  assert.ok(store.tasks.every((t) => t.author_id === t.page_id && t.canonical_comment_id && t.comment_permalink));
  // The identity read happened in the READ batch, before the write batch was sent.
  const [readOps, writeOps] = fb.batches;
  assert.ok(readOps.some((op) => op.relative_url.startsWith("me?")) && !readOps.some((op) => op.method === "POST"));
  for (const op of writeOps.filter((o) => o.method === "POST")) {
    assert.match(op.depends_on, /^gate_/);
    const gate = writeOps.find((o) => o.name === op.depends_on);
    assert.match(gate.relative_url, /^me\/video_reels\?/);
    assert.match(gate.depends_on, /^who_/);
  }
  // Every batch stays within limits and never carries a raw token; lists are always omitted.
  for (const ops of fb.batches) {
    assert.ok(ops.length <= 50);
    assert.ok(!containsCredential(JSON.stringify(ops)));
    for (const op of ops.filter((o) => /video_reels|\/comments\?filter/.test(o.relative_url))) assert.equal(op.omit_response_on_success, true);
  }
  assert.equal(result.errors.length, 0, "the paging link carrying a token is never returned");

  const again = await run(store, fb, { at: NOW + 2 * 3600000 });
  assert.equal(again.proxyCalls, 0, "no work, no proxy calls");
  assert.equal(fb.posts.length, 2, "never a second comment");
});

test("a mismatched Page identity blocks posting for that brand and pauses retries", async () => {
  const { fb, store } = scenario();
  fb.tokenOverride[VFC] = R2B; // the VFC token resolves to Rent2Buy: VFC must not post
  const result = await run(store, fb);
  assert.equal(result.ok, false);
  assert.equal(result.identity.vanfinance.ok, false);
  assert.deepEqual(fb.posts.map((p) => p.videoId), ["4001"], "only the verified brand posts");
  assert.equal(store.tasks.find((t) => t.brand === "vanfinance").status, "pending");
  delete fb.tokenOverride[VFC];
  const soon = await run(store, fb, { at: NOW + 3600000 });
  assert.equal(soon.identity.vanfinance.paused, true);
  assert.equal(fb.posts.length, 1);
  const later = await run(store, fb, { at: NOW + 7 * 3600000 });
  assert.equal(later.identity.vanfinance.ok, true);
  assert.deepEqual(fb.posts.map((p) => p.videoId).sort(), ["4001", "5001"]);
});

test("an existing company comment (like the pilot comments) is respected and nothing is posted", async () => {
  const { fb, store } = scenario();
  fb.addComment("5001", "777", "Nice van");
  fb.addComment("5001", VFC, "View this van: https://www.vanfinancecompany.co.uk/vans/ld21ezh?utm_source=facebook");
  const result = await run(store, fb);
  assert.equal(result.alreadyCommented, 1);
  assert.equal(store.tasks.find((t) => t.brand === "vanfinance").status, "already_commented");
  assert.deepEqual(fb.posts.map((p) => p.videoId), ["4001"]);
});

test("an uncertain write is reconciled from Facebook before any retry", async () => {
  const { fb, store } = scenario();
  let failWrite = true;
  const flaky = (ops, options) => {
    if (options.write && failWrite) {
      failWrite = false;
      return executeBatch(ops, { ...options, fetchImpl: fb.fetch }).then(() => { throw new ProxyError("timeout", { kind: "transient", uncertain: true }); });
    }
    return executeBatch(ops, { ...options, fetchImpl: fb.fetch });
  };
  const first = await run(store, fb, { execute: flaky });
  assert.equal(first.ok, false);
  assert.deepEqual(store.tasks.map((t) => t.status), ["uncertain", "uncertain"]);
  assert.equal(fb.posts.length, 2, "Facebook did accept both comments");
  const second = await run(store, fb, { at: NOW + 2 * 3600000 });
  assert.equal(second.reconciled, 2);
  assert.deepEqual(store.tasks.map((t) => t.status), ["posted", "posted"]);
  assert.equal(fb.posts.length, 2, "no duplicate after the timeout");
});

test("a retired listing is skipped without spending proxy calls", async () => {
  const { fb, store } = scenario();
  const live = (url) => !url.includes("ld21ezh");
  await run(store, fb, { live });
  const vfc = () => store.tasks.find((t) => t.brand === "vanfinance");
  assert.equal(vfc().status, "pending");
  await run(store, fb, { live, at: NOW + 2 * 3600000 });
  assert.equal(vfc().status, "skipped");
  assert.equal(fb.posts.filter((p) => p.videoId === "5001").length, 0);
});

test("the hard cap stops every call; disabled and dry runs never call Composio", async () => {
  const { fb, store } = scenario();
  for (let i = 0; i < 900; i += 1) store.calls.push({ called_at: new Date(NOW - 3600000 - i * 2000000).toISOString() });
  const capped = await run(store, fb);
  assert.equal(capped.proxyCalls, 0);
  assert.ok(capped.deferred.some((d) => d.reason === "monthly_cap" || d.reason === "daily_cap"));
  assert.equal(fb.batches.length, 0);

  const off = await run(createMemoryStore(), fb, { env: { ...ENV, FACEBOOK_REEL_COMMENTS_ENABLED: "" } });
  assert.equal(off.state, "disabled");
  const dry = await run(scenario().store, fb, { env: {}, dryRun: true });
  assert.equal(dry.state, "dry_run");
  assert.equal(dry.wouldCreate.length, 2);
  assert.equal(fb.batches.length, 0);
});

test("history recovery: 30 per brand at most, after new Reels, and paused at the reserve", async () => {
  const fb = createFacebook();
  const r2bEvents = [];
  for (let i = 0; i < 40; i += 1) {
    const at = new Date(Date.parse("2026-12-08T22:00:00Z") - i * 90 * 60000).toISOString();
    r2bEvents.push(event(`h${i}`, `AB${String(i).padStart(2, "0")}CDE`, at));
  }
  [...r2bEvents].reverse().forEach((e, i) => fb.addReel(R2B, String(7000 + i), e.registration, e.sentAt));
  fb.addReel(R2B, "4001", "KN70NUV", "2026-12-09T11:20:07Z");
  const store = createMemoryStore({ events: { rent2buy: [...r2bEvents, event("b-r1", "KN70NUV", "2026-12-09T11:20:00Z")], vanfinance: [] } });
  const first = await run(store, fb);
  assert.equal(store.tasks.filter((t) => t.origin === "history").length, 30);
  assert.deepEqual(fb.posts.map((p) => p.videoId), ["4001"], "the new Reel goes first; history waits");
  assert.equal(first.proxyCalls, 2);
  let at = NOW;
  for (let i = 0; i < 12; i += 1) {
    at += 2 * 3600000;
    await run(store, fb, { at });
  }
  const posted = store.tasks.filter((t) => t.origin === "history" && t.status === "posted");
  assert.equal(posted.length, 30, JSON.stringify(store.tasks.filter((t) => t.status !== "posted").map((t) => [t.registration, t.status, t.last_error])));
  assert.equal(new Set(fb.posts.map((p) => p.videoId)).size, fb.posts.length, "one comment per Reel");
  for (const p of fb.posts) {
    const reel = fb.pages[R2B].reels.find((r) => r.id === p.videoId);
    const reg = reel.description.match(/REGISTRATION: (\w+)/)[1].toLowerCase();
    assert.ok(p.message.includes(`/van-pages/${reg}?`), "each comment links its own Reel's vehicle");
  }
  assert.ok(store.calls.length <= 2 + 12 * 2);

  // At the reserve, history stops while new Reels continue.
  const fb2 = createFacebook();
  fb2.addReel(R2B, "8000", "AB00CDE", r2bEvents[0].sentAt);
  const store2 = createMemoryStore({ events: { rent2buy: [r2bEvents[0]], vanfinance: [] } });
  for (let i = 0; i < 600; i += 1) store2.calls.push({ called_at: new Date(NOW - 2 * 86400000 - i * 3000000).toISOString() });
  const reserved = await run(store2, fb2);
  assert.equal(reserved.proxyCalls, 0);
  assert.ok(reserved.deferred.some((d) => d.reason === "history_reserve"));
});

test("a comment attributed to the wrong Page is removed and flagged critical", async () => {
  const { fb, store } = scenario();
  // Only in the write batch, the VFC token turns out to be Rent2Buy (cannot happen on Facebook, simulated).
  fb.beforeBatch = (ops) => { if (ops.some((o) => o.method === "POST")) fb.tokenOverride[VFC] = R2B; };
  const result = await run(store, fb);
  assert.equal(result.ok, false);
  const vfc = store.tasks.find((t) => t.brand === "vanfinance");
  assert.equal(vfc.status, "needs_review");
  assert.equal(fb.deletes.length, 1);
  assert.equal(result.proxyCalls, 3);
  const rows = reelCommentHealthFromSnapshot(item, { tasks: store.tasks.map((t) => ({ ...t, updated_at: new Date(NOW).toISOString() })), counts: { used31d: 3, usedToday: 3 }, identity: {} }, { now: new Date(NOW), environment: ENV });
  assert.equal(rows.find((r) => r.key === "reel-comments:vanfinance").state, "critical");
});

test("read batches never exceed 50 operations, even with a large backlog", () => {
  const tasks = Array.from({ length: 80 }, (_, i) => ({ id: i, brand: i % 2 ? "rent2buy" : "vanfinance", status: i % 3 ? "pending" : "resolved", video_id: i % 3 ? null : String(9000 + i), origin: "history", sent_at: new Date(NOW - i * 3600000).toISOString(), resolve_attempts: 0, registration: "AB12CDE" }));
  const plan = planReadBatch({ tasks, brandsAllowed: new Set(["rent2buy", "vanfinance"]), eventsByBrand: { rent2buy: [], vanfinance: [] } });
  assert.ok(plan.ops.length <= 50 && plan.ops.length > 0);
  assert.equal(new Set(plan.ops.map((o) => o.name)).size, plan.ops.length);
});

test("health rows report quota and disabled state; cron is registered", () => {
  const rows = reelCommentHealthFromSnapshot(item, { tasks: [], counts: { used31d: 750, usedToday: 2 }, identity: {} }, { now: new Date(NOW), environment: ENV });
  assert.equal(rows.find((r) => r.key === "reel-comments:quota").state, "warning");
  const off = reelCommentHealthFromSnapshot(item, { tasks: [] }, { now: new Date(NOW), environment: {} });
  assert.equal(off.find((r) => r.key === "reel-comments:status").state, "disabled");
  const config = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url)));
  assert.ok(config.crons.some((c) => c.path === "/api/facebook-reel-comments"));
  const source = fs.readFileSync(new URL("../api/facebook-reel-comments.js", import.meta.url), "utf8");
  assert.ok(source.includes('withCronHealth("/api/facebook-reel-comments"'));
  assert.ok(!/COMPOSIO_API_KEY/.test(source), "the endpoint never touches the key directly");
});

// ---------------------------------------------------------------- review findings (8 Dec 2026)

const endResult = { code: 400, omitted: false, body: { error: { code: 100, error_subcode: 33, type: "GraphMethodException", message: "Unsupported get request. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api" } } };
const objectError = { code: 400, omitted: false, body: { error: { code: 100, error_subcode: 33, type: "GraphMethodException", message: "Unsupported get request. Object with ID '1_2' does not exist, cannot be loaded due to missing permissions, or does not support this operation." } } };
const commentResult = (id) => ({ code: 200, omitted: false, body: { id, from: { id: "1" }, message: "hi" } });
const thread = (list, reads) => readCommentThread(
  { cl: list, ...Object.fromEntries(reads.map((r, i) => [`c${i}`, r])) },
  { listName: "cl", reads: reads.map((_, i) => `c${i}`) },
);

test("finding 1: comment reads fail closed; only Facebook's end-of-list answer ends a thread", () => {
  const listOk = { omitted: true, code: 0, body: null };
  assert.equal(isEndOfList(endResult), true);
  assert.equal(isEndOfList(objectError), false, "an unreadable real comment is not the end of the list");
  assert.deepEqual(thread(listOk, [commentResult("a"), endResult, endResult]).complete, true);
  assert.equal(thread(listOk, [endResult, endResult]).comments.length, 0, "a genuinely empty thread");
  assert.equal(thread(listOk, [commentResult("a"), objectError, endResult]).complete, false);
  assert.equal(thread(listOk, [endResult, commentResult("b")]).complete, false, "a comment after the end means a gap");
  assert.equal(thread(listOk, [commentResult("a"), null]).complete, false, "a missing result");
  assert.equal(thread(listOk, [commentResult("a"), { code: 500, omitted: false, body: { error: { code: 1 } } }]).complete, false, "a transient error");
  assert.equal(thread({ code: 400, omitted: false, body: { error: { code: 100 } } }, [endResult]).complete, false, "the list itself failed");
});

test("finding 1: an unreadable comment blocks posting instead of looking like an empty thread", async () => {
  const { fb, store } = scenario();
  const hidden = fb.addComment("5001", VFC, "https://www.vanfinancecompany.co.uk/vans/ld21ezh");
  fb.unreadable.add(hidden); // the company's own link exists but cannot be read this time
  const result = await run(store, fb);
  assert.deepEqual(fb.posts.map((p) => p.videoId), ["4001"], "VFC is not posted on an incomplete read");
  const vfc = store.tasks.find((t) => t.brand === "vanfinance");
  assert.equal(vfc.last_error_kind, "comment_read_incomplete");
  assert.notEqual(vfc.status, "ready");
  assert.equal(result.posted.length, 1);
  fb.unreadable.delete(hidden);
  await run(store, fb, { at: NOW + 2 * 3600000 });
  assert.equal(store.tasks.find((t) => t.brand === "vanfinance").status, "already_commented");
  assert.equal(fb.posts.length, 1, "still no duplicate once the comment can be read");
});

test("finding 2: a stale ready task is re-checked and a comment added meanwhile prevents posting", async () => {
  const { fb, store } = scenario();
  // 39 calls already today: the read batch is the 40th, so the write is deferred and both tasks stay ready.
  for (let i = 0; i < 39; i += 1) store.calls.push({ called_at: new Date(NOW - 3600000).toISOString() });
  const first = await run(store, fb);
  assert.ok(first.deferred.some((d) => d.purpose === "write" && d.reason === "daily_cap"));
  const r2b = () => store.tasks.find((t) => t.brand === "rent2buy");
  assert.equal(r2b().status, "ready");
  assert.equal(fb.posts.length, 0);
  // Someone posts the company link manually before the next run.
  fb.addComment("4001", R2B, "Details: https://www.rent2buyvans.co.uk/van-pages/kn70nuv");
  await run(store, fb, { at: NOW + 25 * 3600000 });
  assert.equal(r2b().status, "already_commented");
  assert.deepEqual(fb.posts.map((p) => p.videoId), ["5001"], "the stale ready task was re-checked, not posted");
  const lastRead = fb.batches.filter((ops) => !ops.some((o) => o.method === "POST")).pop();
  assert.ok(lastRead.some((o) => o.relative_url.startsWith("4001/comments?")), "the read batch re-read 4001 comments");
});

test("finding 2: an ambiguous write is retried only after a fresh check shows it did not land", async () => {
  const { fb, store } = scenario();
  let failWrite = true;
  const lostInTransit = (ops, options) => {
    if (options.write && failWrite) {
      failWrite = false; // the request never reached Facebook
      return Promise.reject(new ProxyError("timeout", { kind: "transient", uncertain: true }));
    }
    return executeBatch(ops, { ...options, fetchImpl: fb.fetch });
  };
  await run(store, fb, { execute: lostInTransit });
  assert.deepEqual(store.tasks.map((t) => t.status), ["uncertain", "uncertain"]);
  assert.equal(fb.posts.length, 0);
  await run(store, fb, { at: NOW + 2 * 3600000 });
  const reads = fb.batches.filter((ops) => !ops.some((o) => o.method === "POST"));
  assert.ok(reads.at(-1).some((o) => o.relative_url.startsWith("4001/comments?")) && reads.at(-1).some((o) => o.relative_url.startsWith("5001/comments?")));
  assert.deepEqual(store.tasks.map((t) => t.status), ["posted", "posted"]);
  assert.equal(fb.posts.length, 2, "exactly one comment each after the verified retry");
});

test("finding 3: posting needs active CRM stock, not just a live page", async () => {
  // Listing returns 200 but the van is not an active stock row: skipped, no Composio calls for it.
  const a = scenario();
  a.store.stock.LD21EZH = { available: false, reason: "not_in_active_stock" };
  await run(a.store, a.fb);
  await run(a.store, a.fb, { at: NOW + 2 * 3600000 });
  const vfcA = a.store.tasks.find((t) => t.brand === "vanfinance");
  assert.equal(vfcA.status, "skipped");
  assert.equal(vfcA.last_error_kind, "not_in_active_stock");
  assert.ok(!a.fb.batches.flat().some((o) => o.relative_url.includes("vanfinance") || o.name?.endsWith("_vanfinance")), "VFC never reached Facebook");

  // Reserved in DealerKit.
  const b = scenario();
  b.store.stock.KN70NUV = { available: false, reason: "reserved" };
  await run(b.store, b.fb);
  assert.equal(b.store.tasks.find((t) => t.brand === "rent2buy").last_error_kind, "reserved");
  assert.ok(!b.fb.posts.some((p) => p.videoId === "4001"));

  // Stock source unreadable: that brand fails closed.
  const c = scenario();
  c.store.stockError = "vanfinance";
  const result = await run(c.store, c.fb);
  assert.ok(result.errors.some((e) => /stock availability could not be read/.test(e)));
  assert.deepEqual(c.fb.posts.map((p) => p.videoId), ["4001"]);

  // Sold after the task became ready (write deferred), before the next run: not posted.
  const d = scenario();
  for (let i = 0; i < 39; i += 1) d.store.calls.push({ called_at: new Date(NOW - 3600000).toISOString() });
  await run(d.store, d.fb);
  assert.equal(d.store.tasks.find((t) => t.brand === "vanfinance").status, "ready");
  d.store.stock.LD21EZH = { available: false, reason: "sold_or_removed" };
  await run(d.store, d.fb, { at: NOW + 25 * 3600000 });
  await run(d.store, d.fb, { at: NOW + 28 * 3600000 });
  const vfcD = d.store.tasks.find((t) => t.brand === "vanfinance");
  assert.ok(!d.fb.posts.some((p) => p.videoId === "5001"));
  assert.equal(vfcD.status, "skipped");
  assert.equal(vfcD.last_error_kind, "sold_or_removed");
});

test("finding 3: stock availability reads the active CRM tables and DealerKit status", async () => {
  const tables = {
    rent_vehicles: [{ registration: "KN70 NUV", webLink: "/van-pages/kn70nuv", is_active: true }, { registration: "AB12CDE", webLink: "", is_active: true }],
    facebook_adverts: [{ title: "Ford Transit LD21 EZH", weblink: "", is_active: true }],
    dealerkit_stock_state: [
      { registration: "AB12CDE", supplier_stock_id: "9", source_status: "reserved", last_seen_at: new Date().toISOString() },
    ],
  };
  const db = { from(table) {
    const q = { select: () => q, eq: () => q, gte: () => q, order: () => q, limit: () => q, then: (resolve) => resolve({ data: tables[table], error: null }) };
    return q;
  } };
  const store = createSupabaseStore(db);
  const r2b = await store.stockAvailability("rent2buy", ["KN70NUV", "AB12CDE", "ZZ99ZZZ"]);
  assert.deepEqual(r2b.get("KN70NUV"), { available: true, reason: "", webLink: "/van-pages/kn70nuv" });
  assert.equal(r2b.get("AB12CDE").reason, "reserved");
  assert.equal(r2b.get("ZZ99ZZZ").reason, "not_in_active_stock");
  const vfc = await store.stockAvailability("vanfinance", ["LD21EZH", "KN70NUV"]);
  assert.equal(vfc.get("LD21EZH").available, true);
  assert.equal(vfc.get("KN70NUV").available, false, "a Rent2Buy van is not VFC stock");
  const failing = createSupabaseStore({ from() { const q = { select: () => q, eq: () => q, gte: () => q, order: () => q, limit: () => q, then: (r) => r({ data: null, error: new Error("down") }) }; return q; } });
  await assert.rejects(failing.stockAvailability("vanfinance", ["LD21EZH"]));
});

test("finding 4: an empty Page token falls back to the person, and the Page-only gate stops the comment", async () => {
  // Without the gate (what depends_on /me alone gives): the simulated Facebook posts as the person.
  const fb = createFacebook();
  fb.addReel(VFC, "5001", "LD21EZH", "2026-12-09T11:30:05Z");
  fb.lostPages.add(VFC);
  const config = { configured: true, apiKey: API_KEY, userId: "u", connectedAccountId: "ca" };
  await executeBatch([pageTokenOp("t", VFC), identityOp("who", "t"), postCommentOp("p", "5001", "x", "t", "who")], { config, fetchImpl: fb.fetch });
  assert.equal(fb.posts[0].author, USER, "the hazard is real: /me succeeding is not an identity check");

  // With the worker: the Page token disappears between the read and the write batch.
  const { fb: fb2, store } = scenario();
  fb2.beforeBatch = (ops) => { if (ops.some((o) => o.method === "POST")) fb2.lostPages.add(VFC); };
  const result = await run(store, fb2);
  assert.equal(result.ok, false);
  assert.ok(!fb2.posts.some((p) => p.author === USER), "nothing was posted as the person");
  assert.deepEqual(fb2.posts.map((p) => p.videoId), ["4001"]);
  const vfc = store.tasks.find((t) => t.brand === "vanfinance");
  assert.equal(vfc.status, "ready", "returned to the queue unsent");
  assert.equal(store.state.get("identity:vanfinance").ok, false);
  assert.match(store.state.get("halt").reason, /authenticated as/, "a person at write time halts everything");
  const again = await run(store, fb2, { at: NOW + 2 * 3600000 });
  assert.equal(again.state, "halted");
  assert.equal(fb2.posts.length, 1);
});

test("finding 4: a write-time identity mismatch halts all further calls and writes", async () => {
  const { fb, store } = scenario();
  fb.beforeBatch = (ops) => { if (ops.some((o) => o.method === "POST")) fb.tokenOverride[VFC] = R2B; };
  const first = await run(store, fb);
  assert.equal(first.halted, true);
  assert.ok(store.state.get("halt")?.reason);
  const postsAfterFirst = fb.posts.length;
  const batchesAfterFirst = fb.batches.length;
  delete fb.tokenOverride[VFC];
  fb.beforeBatch = null;
  store.tasks.push({ ...store.tasks[0], id: 99, buffer_post_id: "b-new", status: "pending", video_id: null, sent_at: new Date(NOW).toISOString() });
  const second = await run(store, fb, { at: NOW + 2 * 3600000 });
  assert.equal(second.state, "halted");
  assert.equal(second.proxyCalls, 0);
  assert.equal(fb.posts.length, postsAfterFirst);
  assert.equal(fb.batches.length, batchesAfterFirst, "no Composio call at all while halted");
});

test("a halt is shown as critical in Agent Health", () => {
  const rows = reelCommentHealthFromSnapshot(item, { tasks: [], counts: { used31d: 1, usedToday: 1 }, identity: {}, halt: { at: new Date(NOW).toISOString(), reason: "test" } }, { now: new Date(NOW), environment: ENV });
  assert.equal(rows.find((r) => r.key === "reel-comments:halt").state, "critical");
});

// ---------------------------------------------------------------- delivery incident (8 Dec 2026, 11:53 run)

function incidentScenario() {
  // Facebook already shows the 11:30/11:40 Reels, but Buffer's receipts for them are not in the CRM yet
  // (Buffer's monitoring reserve delayed reconciliation), so every recorded Reel sits one place lower
  // in the Page's list than the receipt count predicts.
  const fb = createFacebook();
  fb.addReel(R2B, "3170167136519675", "LA24WZJ", "2026-12-09T09:40:00Z");
  fb.addReel(R2B, "2209732543283628", "YJ66XCZ", "2026-12-09T10:40:04Z");
  fb.addReel(R2B, "1426761007195202", "BG72FBV", "2026-12-09T11:40:02Z");
  fb.addReel(VFC, "1819718519237519", "MK73HZV", "2026-12-09T10:30:20Z");
  fb.addReel(VFC, "30303920019210821", "BJ72PLF", "2026-12-09T11:30:16Z");
  const store = createMemoryStore({
    events: {
      rent2buy: [event("b-r2", "YJ66XCZ", "2026-12-09T10:40:15Z"), event("b-r1", "LA24WZJ", "2026-12-09T09:40:10Z")],
      vanfinance: [event("b-v1", "MK73HZV", "2026-12-09T10:30:32Z")],
    },
  });
  return { fb, store };
}

test("delivery: Reels found away from the estimated position are checked and commented in the same run", async () => {
  const { fb, store } = incidentScenario();
  const result = await run(store, fb, { at: Date.parse("2026-12-09T11:53:03Z") });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.proxyCalls, 3, "read, follow-up comment check, write: within the 3-call run cap");
  assert.equal(result.followUpChecks, 3);
  assert.deepEqual(fb.posts.map((p) => [p.videoId, p.author]).sort(), [
    ["1819718519237519", VFC], ["2209732543283628", R2B], ["3170167136519675", R2B],
  ], "each comment lands on its own Reel, by its own Page; the unrecorded Reels are untouched");
  assert.ok(store.tasks.every((t) => t.status === "posted" && t.author_id === t.page_id));
  // The follow-up batch only reads (by video ID) and re-verifies identity; it never posts.
  const follow = fb.batches[1];
  assert.ok(follow.some((op) => op.relative_url.startsWith("me?")) && !follow.some((op) => op.method === "POST"));
  assert.ok(follow.some((op) => op.relative_url.startsWith("2209732543283628/comments?")));

  const again = await run(store, fb, { at: Date.parse("2026-12-09T13:50:00Z") });
  assert.equal(fb.posts.length, 3, "no duplicates on the next run");
  assert.equal(again.posted.length, 0);
});

test("delivery: a manual comment seen in the follow-up check still prevents posting", async () => {
  const { fb, store } = incidentScenario();
  fb.addComment("2209732543283628", R2B, "View this van: https://www.rent2buyvans.co.uk/van-pages/yj66xcz");
  await run(store, fb, { at: Date.parse("2026-12-09T11:53:03Z") });
  assert.ok(!fb.posts.some((p) => p.videoId === "2209732543283628"));
  assert.equal(store.tasks.find((t) => t.registration === "YJ66XCZ").status, "already_commented");
});

test("delivery: without room for a follow-up and a write, the follow-up waits for the next run", async () => {
  const { fb, store } = incidentScenario();
  for (let i = 0; i < 39; i += 1) store.calls.push({ called_at: "2026-12-09T08:00:00.000Z" });
  const result = await run(store, fb, { at: Date.parse("2026-12-09T11:53:03Z") });
  assert.equal(result.proxyCalls, 1, "the daily cap leaves one call: the read");
  assert.equal(fb.posts.length, 0);
  assert.ok(store.tasks.every((t) => ["resolved", "pending"].includes(t.status)));
});

test("quota: removing a wrongly attributed comment is not blocked by the per-run cap", () => {
  assert.equal(quotaDecision({ usedThisRun: 3, purpose: "delete" }).allowed, true);
  assert.equal(quotaDecision({ usedThisRun: 3, purpose: "read" }).reason, "run_cap");
  assert.equal(quotaDecision({ usedThisRun: 3, usedToday: 40, purpose: "delete" }).reason, "daily_cap");
});

test("health: execution and delivery are reported separately; overdue new Reels are flagged", () => {
  const now = Date.parse("2026-12-09T13:00:00Z");
  const tasks = [
    { brand: "rent2buy", status: "resolved", origin: "new", sent_at: "2026-12-09T09:40:10Z" },
    { brand: "rent2buy", status: "pending", origin: "new", sent_at: "2026-12-09T12:40:10Z" },
    { brand: "rent2buy", status: "posted", origin: "new", sent_at: "2026-12-09T08:40:00Z", posted_at: "2026-12-09T08:50:34Z" },
  ];
  const rows = reelCommentHealthFromSnapshot(item, { tasks, counts: { used31d: 4, usedToday: 4 }, identity: {}, lastRun: { at: "2026-12-09T11:53:05Z", ok: true, state: "checked", posted: 0, proxyCalls: 1, errors: [] } }, { now: new Date(now), environment: ENV });
  const last = rows.find((r) => r.key === "reel-comments:last-run");
  assert.equal(last.state, "warning", "a clean run that delivered nothing while a Reel is overdue is not healthy");
  assert.match(last.detail, /^Execution: completed \(checked, 1 proxy calls\)\. Delivery: 0 verified on Facebook; 2 new Reels still waiting \(1 overdue\)\./);
  const brand = rows.find((r) => r.key === "reel-comments:rent2buy");
  assert.equal(brand.state, "warning");
  assert.match(brand.detail, /^Delivery overdue: a new Reel has waited 3 h without its comment\. 1 delivered and verified on Facebook in 24 h \(last post 08:50 UTC\)\./);
  const fine = reelCommentHealthFromSnapshot(item, { tasks: tasks.slice(1), counts: {}, identity: {}, lastRun: { at: "2026-12-09T12:50:00Z", ok: true, state: "posted", posted: 1, verified: 1, unverified: 0, mismatched: 0, proxyCalls: 2, errors: [] } }, { now: new Date(now), environment: ENV });
  assert.equal(fine.find((r) => r.key === "reel-comments:last-run").state, "healthy");
});

// ---------------------------------------------------------------- PR #752 review corrections

test("follow-up budget: the extra read is made only if the write after it is still affordable", () => {
  // Counts are as the worker holds them after the first read of the run.
  assert.equal(followUpAffordable({ usedThisRun: 1, usedToday: 38, used31d: 38 }).allowed, true, "follow-up 39th, write 40th");
  assert.equal(followUpAffordable({ usedThisRun: 1, usedToday: 39, used31d: 39 }).reason, "no_write_after_follow_up:daily_cap");
  assert.equal(followUpAffordable({ usedThisRun: 1, usedToday: 40, used31d: 40 }).reason, "daily_cap");
  assert.equal(followUpAffordable({ usedThisRun: 1, usedToday: 5, used31d: 899 }).reason, "no_write_after_follow_up:monthly_cap");
  assert.equal(followUpAffordable({ usedThisRun: 1, usedToday: 5, used31d: 599, history: true }).reason, "no_write_after_follow_up:history_reserve");
  assert.equal(followUpAffordable({ usedThisRun: 1, usedToday: 5, used31d: 599, history: false }).allowed, true, "new Reels are not held by the history reserve");
  assert.equal(followUpAffordable({ usedThisRun: 2, usedToday: 5, used31d: 5 }).reason, "no_write_after_follow_up:run_cap");
});

test("follow-up budget: with one daily call left after the read, no follow-up is spent and the Reels wait", async () => {
  const { fb, store } = incidentScenario();
  for (let i = 0; i < 38; i += 1) store.calls.push({ called_at: "2026-12-09T08:00:00.000Z" });
  const result = await run(store, fb, { at: Date.parse("2026-12-09T11:53:03Z") });
  assert.equal(result.proxyCalls, 1, "only the read; the 40th call is kept rather than spent on a read that cannot lead to a post");
  assert.ok(result.deferred.some((d) => d.purpose === "follow_up" && d.reason === "no_write_after_follow_up:daily_cap"));
  assert.equal(fb.posts.length, 0);
  assert.ok(store.tasks.filter((t) => t.status === "resolved").length >= 3, "matched, checked and posted on a later run");
  // Next day the budget is back: the resolved Reels are checked by video ID and posted, once each.
  const next = await run(store, fb, { at: Date.parse("2026-12-10T08:50:00Z") });
  assert.equal(next.posted.length, 3);
  assert.equal(new Set(fb.posts.map((p) => p.videoId)).size, 3);
});

test("follow-up budget: two calls short of the monthly cap, the follow-up is not made", async () => {
  const { fb, store } = incidentScenario();
  for (let i = 0; i < 898; i += 1) store.calls.push({ called_at: "2026-12-01T08:00:00.000Z" });
  const result = await run(store, fb, { at: Date.parse("2026-12-09T11:53:03Z") });
  assert.equal(result.proxyCalls, 1);
  assert.ok(result.deferred.some((d) => d.reason === "no_write_after_follow_up:monthly_cap"));
  assert.equal(fb.posts.length, 0);
});

test("delivery outcomes: verified, unverified (no read-back) and text mismatches are kept apart", async () => {
  const { fb, store } = scenario();
  fb.readBackFails = new Set(["4001"]);
  fb.readBackText = { "5001": "edited by Facebook" };
  const result = await run(store, fb);
  assert.deepEqual(result.posted.map((p) => [p.videoId, p.outcome, p.verified]).sort(), [["4001", "unverified", false], ["5001", "mismatch", false]]);
  assert.equal(result.state, "partial");
  const lastRun = await store.getState("last_run");
  assert.deepEqual([lastRun.posted, lastRun.verified, lastRun.unverified, lastRun.mismatched], [2, 0, 1, 1]);
  const snapshot = { tasks: store.tasks.map((t) => ({ ...t, origin: t.origin, updated_at: t.updated_at || new Date(NOW).toISOString() })), counts: {}, identity: {}, lastRun };
  const rows = reelCommentHealthFromSnapshot(item, snapshot, { now: new Date(NOW + 60000), environment: ENV });
  const r2b = rows.find((r) => r.key === "reel-comments:rent2buy");
  assert.equal(r2b.state, "warning");
  assert.match(r2b.detail, /^0 delivered and verified on Facebook in 24 h \(last post \d\d:\d\d UTC\); 1 posted but NOT verified \(read-back failed\)\./);
  const vfc = rows.find((r) => r.key === "reel-comments:vanfinance");
  assert.equal(vfc.state, "warning");
  assert.match(vfc.detail, /1 posted with different text on Facebook/);
  const last = rows.find((r) => r.key === "reel-comments:last-run");
  assert.equal(last.state, "warning");
  assert.match(last.detail, /^Execution: partial \(completed with errors\) \(partial, 2 proxy calls\)\. Delivery: 0 verified on Facebook, 1 posted but not verified, 1 posted with different text\./);
});

test("health: a partial run or an overdue Reel warns even when other comments were delivered", () => {
  const now = Date.parse("2026-12-09T13:00:00Z");
  const delivered = { brand: "vanfinance", status: "posted", origin: "new", sent_at: "2026-12-09T12:30:00Z", posted_at: "2026-12-09T12:50:30Z" };
  const overdue = { brand: "rent2buy", status: "resolved", origin: "new", sent_at: "2026-12-09T09:40:00Z" };
  const base = { at: "2026-12-09T12:50:00Z", ok: true, state: "posted", posted: 1, verified: 1, unverified: 0, mismatched: 0, proxyCalls: 2, errors: [] };
  const lastRow = (tasks, lastRun) => reelCommentHealthFromSnapshot(item, { tasks, counts: {}, identity: {}, lastRun }, { now: new Date(now), environment: ENV }).find((r) => r.key === "reel-comments:last-run");
  assert.equal(lastRow([delivered], base).state, "healthy");
  const withOverdue = lastRow([delivered, overdue], base);
  assert.equal(withOverdue.state, "warning");
  assert.match(withOverdue.detail, /Delivery: 1 verified on Facebook; 1 new Reel still waiting \(1 overdue\)\./);
  const partial = lastRow([delivered], { ...base, ok: false, state: "partial", errors: ["Rent2Buy: stock availability could not be read; nothing posted for this brand."] });
  assert.equal(partial.state, "warning");
  assert.match(partial.detail, /^Execution: partial \(completed with errors\).*Delivery: 1 verified on Facebook\. Rent2Buy: stock availability/);
  // A run recorded before outcomes were split is not presented as verified.
  const legacy = lastRow([delivered], { at: base.at, ok: true, state: "posted", posted: 2, proxyCalls: 2, errors: [] });
  assert.equal(legacy.state, "warning");
  assert.match(legacy.detail, /Delivery: 0 verified on Facebook, 2 posted but not verified/);
});
