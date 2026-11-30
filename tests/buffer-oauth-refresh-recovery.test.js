// Buffer OAuth refresh recovery: leased refresh claims, takeover of abandoned
// claims, single use of each refresh token, failed persistence and monitoring.
import test from "node:test";
import assert from "node:assert/strict";
import {
  BUFFER_OAUTH_REFRESH_LEASE_MS,
  __monitoringTokenDecisionForTest,
  __refreshBufferGrantForTest,
  __refreshLockPathForTest as refreshLockPathForTest,
  describeRefreshLock,
  createBlobLockStore,
} from "../lib/bufferOAuth.js";

const CONFIG = { clientId: "client", clientSecret: "secret", redirectUri: "https://marketing-crm-six.vercel.app/api/buffer-oauth/callback" };
const HOUR = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// One shared "Blob store" + "Buffer" seen by every simulated Vercel runtime.
function world({ refreshToken = "R1", saveFails = 0, recoveryFails = false } = {}) {
  const state = {
    grant: { access_token: "A1", refresh_token: refreshToken, expires_at: iso(Date.now() - 1000) },
    recovered: null,
    locks: new Map(), // pathname -> { marker, etag }
    etag: 0,
    validRefreshTokens: new Set([refreshToken]),
    tokenCalls: [],
    issued: 0,
    saveFailuresLeft: saveFails,
    bufferBehaviour: "ok", // ok | invalid_grant | http_503 | hang
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const lockStore = {
    async create(pathname, marker) {
      await tick();
      if (state.locks.has(pathname)) return null;
      const etag = `e${++state.etag}`;
      state.locks.set(pathname, { marker: structuredClone(marker), etag });
      return etag;
    },
    async currentEtag(pathname) {
      await tick();
      return state.locks.get(pathname)?.etag || null;
    },
    async read(pathname) {
      await tick();
      const entry = state.locks.get(pathname);
      return entry ? { marker: structuredClone(entry.marker), etag: entry.etag } : null;
    },
    async replace(pathname, marker, etag) {
      await tick();
      const entry = state.locks.get(pathname);
      if (!entry || entry.etag !== etag) return null;
      const next = `e${++state.etag}`;
      state.locks.set(pathname, { marker: structuredClone(marker), etag: next });
      return next;
    },
  };
  const deps = {
    lockStore,
    wait: tick,
    async loadGrant() { await tick(); return structuredClone(state.grant); },
    async saveGrant(grant) {
      await tick();
      if (state.saveFailuresLeft > 0) { state.saveFailuresLeft -= 1; throw new Error("Blob put failed"); }
      state.grant = structuredClone(grant);
    },
    async loadRecoveredGrant() { await tick(); return state.recovered ? structuredClone(state.recovered) : null; },
    async saveRecoveredGrant(grant) {
      await tick();
      if (recoveryFails) throw new Error("Blob put failed");
      state.recovered = structuredClone(grant);
    },
    async tokenRequest(form) {
      state.tokenCalls.push(form.refresh_token);
      await tick();
      if (state.bufferBehaviour === "http_503") {
        const error = new Error("Buffer OAuth returned HTTP 503."); error.code = "HTTP_503"; error.status = 503; throw error;
      }
      if (state.bufferBehaviour === "invalid_grant" || !state.validRefreshTokens.has(form.refresh_token)) {
        const error = new Error("invalid_grant"); error.code = "invalid_grant"; error.status = 400; throw error;
      }
      // Buffer rotates single-use refresh tokens: the old one is spent now.
      state.validRefreshTokens.delete(form.refresh_token);
      state.issued += 1;
      const next = `R${state.issued + 1}`;
      state.validRefreshTokens.add(next);
      return { access_token: `A${state.issued + 1}`, refresh_token: next, expires_in: 3600 };
    },
  };
  const refresh = (grant = state.grant, extra = {}) => __refreshBufferGrantForTest(CONFIG, structuredClone(grant), { ...deps, ...extra });
  const onlyLock = () => [...state.locks.values()][0];
  return { state, deps, refresh, onlyLock };
}

test("a normal refresh claims the token once, stores the replacement and settles the claim", async () => {
  const w = world();
  const next = await w.refresh();
  assert.equal(next.refresh_token, "R2");
  assert.equal(w.state.grant.refresh_token, "R2");
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  assert.equal(w.onlyLock().marker.state, "completed");
});

test("concurrent refreshes from several runtimes spend the single-use token exactly once", async () => {
  const w = world();
  const results = await Promise.allSettled([w.refresh(), w.refresh(), w.refresh(), w.refresh()]);
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  for (const result of results) {
    assert.equal(result.status, "fulfilled", String(result.reason?.message));
    assert.equal(result.value.refresh_token, "R2");
  }
});

test("29 Nov incident: a permanent v1 marker from a stopped refresh is taken over and the token renewed", async () => {
  const w = world();
  // What production holds now: a v1 marker created at ~12:03 and never released.
  w.state.locks.set(refreshLockPathForTest("R1"), { marker: { version: 1, created_at: iso(Date.now() - 20 * HOUR) }, etag: "e-old" });
  const next = await w.refresh();
  assert.equal(next.refresh_token, "R2");
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  const marker = w.onlyLock().marker;
  assert.equal(marker.state, "completed");
  assert.equal(marker.took_over, "abandoned");
});

test("if the stranded token was already spent, it is tried once and a reconnect is requested, never retried in a loop", async () => {
  const w = world();
  w.state.locks.set(refreshLockPathForTest("R1"), { marker: { version: 1, created_at: iso(Date.now() - 20 * HOUR) }, etag: "e-old" });
  w.state.validRefreshTokens.clear(); // Buffer consumed R1 but the replacement was never stored
  await assert.rejects(w.refresh(), (error) => {
    assert.equal(error.code, "BUFFER_OAUTH_REAUTHORIZE");
    assert.match(error.message, /\/api\/buffer-oauth\/connect/);
    return true;
  });
  assert.equal(w.onlyLock().marker.state, "reauthorize_required");
  await assert.rejects(w.refresh(), { code: "BUFFER_OAUTH_REAUTHORIZE" });
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
});

test("a genuine refresh in progress elsewhere is respected and its result is used", async () => {
  const w = world();
  w.state.locks.set(refreshLockPathForTest("R1"), {
    marker: { version: 2, state: "refreshing", claimed_at: iso(Date.now()), lease_expires_at: iso(Date.now() + BUFFER_OAUTH_REFRESH_LEASE_MS) },
    etag: "e-live",
  });
  let reads = 0;
  const loadGrant = async () => {
    reads += 1;
    // The other runtime finishes while this one waits.
    if (reads === 4) w.state.grant = { access_token: "A9", refresh_token: "R9", expires_at: iso(Date.now() + HOUR) };
    return structuredClone(w.state.grant);
  };
  const next = await w.refresh(w.state.grant, { loadGrant });
  assert.equal(next.refresh_token, "R9");
  assert.deepEqual(w.state.tokenCalls, []);
});

test("an active claim that does not finish while waiting reports 'in progress' without touching the token", async () => {
  const w = world();
  w.state.locks.set(refreshLockPathForTest("R1"), {
    marker: { version: 2, state: "refreshing", claimed_at: iso(Date.now()), lease_expires_at: iso(Date.now() + BUFFER_OAUTH_REFRESH_LEASE_MS) },
    etag: "e-live",
  });
  await assert.rejects(w.refresh(), { code: "BUFFER_OAUTH_REFRESH_IN_PROGRESS" });
  assert.deepEqual(w.state.tokenCalls, []);
});

test("an interrupted v2 refresh (runtime stopped after claiming) is recovered once its lease lapses", async () => {
  const w = world();
  w.state.locks.set(refreshLockPathForTest("R1"), {
    marker: { version: 2, state: "refreshing", attempts: 1, claimed_at: iso(Date.now() - 5 * 60 * 1000), lease_expires_at: iso(Date.now() - 3 * 60 * 1000) },
    etag: "e-dead",
  });
  const next = await w.refresh();
  assert.equal(next.refresh_token, "R2");
  assert.equal(w.onlyLock().marker.attempts, 2);
});

test("a transient Buffer failure releases the claim; retries wait for the cool-down, then succeed", async () => {
  const w = world();
  w.state.bufferBehaviour = "http_503";
  await assert.rejects(w.refresh(), { code: "HTTP_503" });
  assert.equal(w.onlyLock().marker.state, "released");
  assert.match(w.onlyLock().marker.last_error, /503/);
  // Straight away: cooling down, no second call to Buffer.
  await assert.rejects(w.refresh(), { code: "BUFFER_OAUTH_REFRESH_IN_PROGRESS" });
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  // After the cool-down the same (unspent) token is retried successfully.
  w.state.bufferBehaviour = "ok";
  w.onlyLock().marker.retry_after = iso(Date.now() - 1000);
  const next = await w.refresh();
  assert.equal(next.refresh_token, "R2");
  assert.deepEqual(w.state.tokenCalls, ["R1", "R1"]);
});

test("two runtimes racing to take over one abandoned claim: only one wins the conditional write", async () => {
  const w = world();
  w.state.locks.set(refreshLockPathForTest("R1"), { marker: { version: 1, created_at: iso(Date.now() - HOUR) }, etag: "e-old" });
  const results = await Promise.allSettled([w.refresh(), w.refresh(), w.refresh()]);
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  assert.ok(results.every((result) => result.status === "fulfilled" && result.value.refresh_token === "R2"));
});

test("token rotation: each new refresh token gets its own claim and hourly renewals keep working", async () => {
  const w = world();
  for (let hour = 0; hour < 5; hour += 1) {
    w.state.grant.expires_at = iso(Date.now() - 1000); // the hour has passed
    await w.refresh();
  }
  assert.deepEqual(w.state.tokenCalls, ["R1", "R2", "R3", "R4", "R5"]);
  assert.equal(w.state.grant.refresh_token, "R6");
  assert.equal(w.state.locks.size, 5);
});

test("failed persistence: a replacement grant that cannot be saved is kept in a recovery copy and adopted next time", async () => {
  const w = world({ saveFails: 3 });
  const next = await w.refresh();
  assert.equal(next.refresh_token, "R2");
  assert.equal(w.state.grant.refresh_token, "R1"); // main slot could not be written
  assert.equal(w.state.recovered.refresh_token, "R2");
  assert.equal(w.onlyLock().marker.state, "completed");
  // The next runtime still sees R1 in the main slot, but must not reuse the spent R1.
  const again = await w.refresh(w.state.grant);
  assert.equal(again.refresh_token, "R2");
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  assert.equal(w.state.grant.refresh_token, "R2"); // restored into the main slot
});

test("a save that fails once is retried before falling back", async () => {
  const w = world({ saveFails: 1 });
  await w.refresh();
  assert.equal(w.state.grant.refresh_token, "R2");
  assert.equal(w.state.recovered, null);
});

test("if neither the save nor the recovery copy can be written, the claim says reconnect is required", async () => {
  const w = world({ saveFails: 99, recoveryFails: true });
  const next = await w.refresh();
  assert.equal(next.refresh_token, "R2"); // this run can still publish
  assert.equal(w.onlyLock().marker.state, "reauthorize_required");
  assert.match(w.onlyLock().marker.last_error, /could not be stored/);
});

test("lock states: v1 and v2 markers are classified as active, abandoned, cooling or reconnect", () => {
  const now = Date.parse("2026-11-30T09:00:00Z");
  assert.equal(describeRefreshLock({ version: 1, created_at: iso(now - 10_000) }, now).status, "active");
  assert.equal(describeRefreshLock({ version: 1, created_at: iso(now - 21 * HOUR) }, now).status, "abandoned");
  assert.equal(describeRefreshLock({ version: 2, state: "refreshing", lease_expires_at: iso(now + 5000) }, now).status, "active");
  assert.equal(describeRefreshLock({ version: 2, state: "refreshing", lease_expires_at: iso(now - 5000) }, now).status, "abandoned");
  assert.equal(describeRefreshLock({ version: 2, state: "released", retry_after: iso(now + 5000) }, now).status, "cooling");
  assert.equal(describeRefreshLock({ version: 2, state: "released", retry_after: iso(now - 5000) }, now).status, "available");
  assert.equal(describeRefreshLock({ version: 2, state: "reauthorize_required" }, now).status, "reauthorize");
  assert.equal(describeRefreshLock({ version: 2, state: "completed", updated_at: iso(now - 5000) }, now).status, "completed");
  assert.equal(describeRefreshLock({ version: 2, state: "completed", updated_at: iso(now - HOUR) }, now).status, "available");
  assert.equal(describeRefreshLock(null, now).status, "abandoned");
});

test("monitoring never refreshes: it defers, reports overdue renewal in the day, stays quiet overnight and surfaces reconnects", () => {
  const day = Date.parse("2026-11-30T12:30:00Z"); // 12:30 London (GMT)
  const justExpired = { expires_at: iso(day - 60 * 1000) };
  assert.equal(__monitoringTokenDecisionForTest(justExpired, null, day).error.code, "BUFFER_OAUTH_REFRESH_DEFERRED");
  const longExpired = { expires_at: iso(day - 2 * HOUR) };
  const overdue = __monitoringTokenDecisionForTest(longExpired, { version: 2, state: "released", last_error: "Buffer OAuth returned HTTP 503.", retry_after: iso(day - 1000) }, day).error;
  assert.equal(overdue.code, "BUFFER_OAUTH_RENEWAL_OVERDUE");
  assert.match(overdue.message, /HTTP 503/);
  assert.match(overdue.message, /buffer-oauth\/connect/);
  const night = Date.parse("2026-11-30T02:00:00Z");
  assert.equal(__monitoringTokenDecisionForTest({ expires_at: iso(night - 3 * HOUR) }, null, night).error.code, "BUFFER_OAUTH_REFRESH_DEFERRED");
  const earlyMorning = Date.parse("2026-11-30T06:15:00Z"); // token expired overnight; first run due 06:05
  assert.equal(__monitoringTokenDecisionForTest({ expires_at: iso(earlyMorning - 8 * HOUR) }, null, earlyMorning).error.code, "BUFFER_OAUTH_REFRESH_DEFERRED");
  const lateMorning = Date.parse("2026-11-30T06:40:00Z");
  assert.equal(__monitoringTokenDecisionForTest({ expires_at: iso(lateMorning - 8 * HOUR) }, null, lateMorning).error.code, "BUFFER_OAUTH_RENEWAL_OVERDUE");
  const reconnect = __monitoringTokenDecisionForTest(justExpired, { version: 2, state: "reauthorize_required", last_error: "invalid_grant" }, day).error;
  assert.equal(reconnect.code, "BUFFER_OAUTH_REAUTHORIZE");
});

// ---- Ambiguous timeouts and stale owners (approval review, 30 Nov 2026) ----

function timeoutError() {
  const error = new Error("The operation was aborted due to timeout");
  error.name = "TimeoutError";
  return error;
}

test("ambiguous timeout where Buffer DID spend the token: one retry, then reconnect required, never a loop", async () => {
  const w = world();
  const tokenRequest = async (form) => {
    w.state.tokenCalls.push(form.refresh_token);
    // Buffer rotates R1 -> R2 but the reply never reaches this runtime.
    w.state.validRefreshTokens.delete(form.refresh_token);
    throw timeoutError();
  };
  await assert.rejects(w.refresh(w.state.grant, { tokenRequest }), { name: "TimeoutError" });
  const released = w.onlyLock().marker;
  assert.equal(released.state, "released");
  assert.equal(released.outcome_uncertain, true);
  // During the cool-down nobody touches the token.
  await assert.rejects(w.refresh(), { code: "BUFFER_OAUTH_REFRESH_IN_PROGRESS" });
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  // After the cool-down exactly one owner retries; Buffer says invalid_grant; stop.
  w.onlyLock().marker.retry_after = iso(Date.now() - 1000);
  const retries = await Promise.allSettled([w.refresh(), w.refresh(), w.refresh()]);
  assert.deepEqual(w.state.tokenCalls, ["R1", "R1"]);
  assert.ok(retries.some((r) => r.status === "rejected" && r.reason.code === "BUFFER_OAUTH_REAUTHORIZE"));
  assert.equal(w.onlyLock().marker.state, "reauthorize_required");
  await assert.rejects(w.refresh(), { code: "BUFFER_OAUTH_REAUTHORIZE" });
  assert.deepEqual(w.state.tokenCalls, ["R1", "R1"]);
});

test("ambiguous timeout where Buffer did NOT spend the token: the single retry recovers", async () => {
  const w = world();
  let first = true;
  const tokenRequest = async (form) => {
    if (first) { first = false; w.state.tokenCalls.push(form.refresh_token); throw timeoutError(); }
    return w.deps.tokenRequest(form);
  };
  await assert.rejects(w.refresh(w.state.grant, { tokenRequest }), { name: "TimeoutError" });
  w.onlyLock().marker.retry_after = iso(Date.now() - 1000);
  const next = await w.refresh(w.state.grant, { tokenRequest });
  assert.equal(next.refresh_token, "R2");
  assert.deepEqual(w.state.tokenCalls, ["R1", "R1"]);
});

test("a former owner whose lease lapsed cannot release or overwrite the claim another runtime now holds", async () => {
  const w = world();
  const path = refreshLockPathForTest("R1");
  const tokenRequest = async (form) => {
    w.state.tokenCalls.push(form.refresh_token);
    // While A's request is in flight its lease lapses and runtime B takes over.
    const entry = w.state.locks.get(path);
    w.state.locks.set(path, {
      marker: { version: 2, state: "refreshing", owner: "B", claimed_at: iso(Date.now()), lease_expires_at: iso(Date.now() + BUFFER_OAUTH_REFRESH_LEASE_MS) },
      etag: `${entry.etag}-B`,
    });
    const error = new Error("Buffer OAuth returned HTTP 503."); error.code = "HTTP_503"; error.status = 503; throw error;
  };
  await assert.rejects(w.refresh(w.state.grant, { tokenRequest }), { code: "HTTP_503" });
  const marker = w.state.locks.get(path).marker;
  assert.equal(marker.owner, "B");
  assert.equal(marker.state, "refreshing"); // A's "released" was not applied
  // So a third runtime still sees B's live claim and does not use the token.
  await assert.rejects(w.refresh(), { code: "BUFFER_OAUTH_REFRESH_IN_PROGRESS" });
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
});

test("a former owner cannot mark a taken-over claim completed or reconnect-required either", async () => {
  const w = world();
  const path = refreshLockPathForTest("R1");
  w.state.validRefreshTokens.clear();
  const tokenRequest = async (form) => {
    w.state.tokenCalls.push(form.refresh_token);
    const entry = w.state.locks.get(path);
    w.state.locks.set(path, { marker: { ...entry.marker, owner: "B", lease_expires_at: iso(Date.now() + BUFFER_OAUTH_REFRESH_LEASE_MS) }, etag: `${entry.etag}-B` });
    const error = new Error("invalid_grant"); error.code = "invalid_grant"; error.status = 400; throw error;
  };
  await assert.rejects(w.refresh(w.state.grant, { tokenRequest }), { code: "BUFFER_OAUTH_REAUTHORIZE" });
  assert.equal(w.state.locks.get(path).marker.owner, "B");
  assert.equal(w.state.locks.get(path).marker.state, "refreshing");
});

test("a runtime that stalls after claiming and is taken over never calls Buffer", async () => {
  const w = world();
  const path = refreshLockPathForTest("R1");
  let reads = 0;
  const loadGrant = async () => {
    reads += 1;
    if (reads === 2) {
      // Between claiming and the token request, A stalls; B takes the claim over.
      const entry = w.state.locks.get(path);
      w.state.locks.set(path, { marker: { ...entry.marker, owner: "B" }, etag: `${entry.etag}-B` });
    }
    return structuredClone(w.state.grant);
  };
  await assert.rejects(w.refresh(w.state.grant, { loadGrant }), { code: "BUFFER_OAUTH_REFRESH_IN_PROGRESS" });
  assert.deepEqual(w.state.tokenCalls, []);
});

test("a runtime whose own lease is nearly over does not start a token request it cannot finish inside the lease", async () => {
  const w = world();
  const path = refreshLockPathForTest("R1");
  let reads = 0;
  const loadGrant = async () => {
    reads += 1;
    if (reads === 2) {
      // This runtime stalls for 75 s after claiming: only 15 s of its 90 s lease remain.
      const realNow = Date.now.bind(Date);
      const start = realNow();
      Date.now = () => realNow() + 75_000 + (realNow() - start);
    }
    return structuredClone(w.state.grant);
  };
  const realNow = Date.now;
  try {
    await assert.rejects(w.refresh(w.state.grant, { loadGrant }), { code: "BUFFER_OAUTH_REFRESH_IN_PROGRESS" });
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(w.state.tokenCalls, []);
});

// ---- Real Blob lock store against a simulated Blob service with a lagging CDN (30 Nov production finding) ----

function blobService() {
  const objects = new Map(); // pathname -> { body, etag }
  let version = 0;
  const cdn = new Map(); // pathname -> { body, etag } possibly stale
  const svc = {
    objects, cdn, staleCdn: false,
    async putBlob(pathname, body, options) {
      const existing = objects.get(pathname);
      if (existing && options.allowOverwrite === false) throw new Error("Vercel Blob: This blob already exists");
      if (options.ifMatch !== undefined && (!existing || existing.etag !== options.ifMatch)) {
        const error = new Error("Precondition failed: ETag mismatch."); error.name = "BlobPreconditionFailedError"; throw error;
      }
      // Upload time matches the marker's own timestamp, as in production.
      let stamp = Date.now();
      try { const m = JSON.parse(body); stamp = Date.parse(m.updated_at || m.claimed_at || m.created_at) || stamp; } catch {}
      const entry = { body, etag: `"v${++version}"`, uploadedAt: new Date(stamp), contentType: options.contentType || "application/json" };
      objects.set(pathname, entry);
      if (!svc.staleCdn) cdn.set(pathname, entry);
      return { pathname, etag: entry.etag };
    },
    async headBlob(pathname) {
      const entry = objects.get(pathname);
      if (!entry) { const error = new Error("Vercel Blob: The requested blob does not exist"); error.name = "BlobNotFoundError"; throw error; }
      return { url: `https://store.public.blob.vercel-storage.com/${pathname}`, etag: entry.etag, uploadedAt: entry.uploadedAt, contentType: entry.contentType };
    },
    async fetchBlob(url) {
      const pathname = new URL(url).pathname.slice(1);
      const entry = cdn.get(pathname) || objects.get(pathname);
      if (!entry) return { status: 404, ok: false, headers: new Headers(), text: async () => "" };
      return { status: 200, ok: true, headers: new Headers({ etag: `W/cdn-${entry.etag}` }), text: async () => entry.body };
    },
  };
  return svc;
}

test("Blob lock store: create once, read content and ETag together, conditional replace", async () => {
  const svc = blobService();
  const store = createBlobLockStore(svc);
  assert.equal(await store.read("locks/a.json"), null);
  const created = await store.create("locks/a.json", { version: 2, owner: "A" });
  assert.equal(created, svc.objects.get("locks/a.json").etag);
  assert.equal(await store.create("locks/a.json", { version: 2, owner: "B" }), null);
  assert.equal(await store.currentEtag("locks/a.json"), created);
  const read = await store.read("locks/a.json");
  assert.equal(read.marker.state, "refreshing"); // from the content type
  assert.equal(svc.objects.get("locks/a.json").contentType, "application/vnd.vfc.buffer-claim.refreshing+json");
  assert.equal(read.etag, svc.objects.get("locks/a.json").etag); // metadata ETag, not the public copy's
  assert.equal(await store.replace("locks/a.json", { owner: "C" }, read.etag), svc.objects.get("locks/a.json").etag);
  assert.equal(await store.replace("locks/a.json", { owner: "D" }, read.etag), null); // stale ETag
});

test("09:29 race replayed: with a lagging CDN two runtimes can no longer both take over one abandoned claim", async () => {
  const svc = blobService();
  const store = createBlobLockStore(svc);
  const path = refreshLockPathForTest("R1");
  await svc.putBlob(path, JSON.stringify({ version: 1, created_at: iso(Date.now() - 20 * HOUR) }), { allowOverwrite: false });
  svc.staleCdn = true; // from now on the CDN keeps serving the old v1 marker and its old ETag
  const w = world();
  const results = await Promise.allSettled([w.refresh(w.state.grant, { lockStore: store }), w.refresh(w.state.grant, { lockStore: store })]);
  // Exactly one runtime wins the conditional takeover; it proves ownership by
  // the ETag it wrote (not by reading the stale copy) and renews the token once.
  assert.deepEqual(w.state.tokenCalls, ["R1"], `token used ${w.state.tokenCalls.length} times`);
  const owners = JSON.parse(svc.objects.get(path).body).owner;
  assert.ok(owners, "exactly one v2 claim was written");
  assert.ok(results.every((r) => r.status === "rejected" ? r.reason.code === "BUFFER_OAUTH_REFRESH_IN_PROGRESS" : r.value.refresh_token === "R2"));
});

test("with a fresh CDN the abandoned claim is taken over once and the token renewed once", async () => {
  const svc = blobService();
  const store = createBlobLockStore(svc);
  const path = refreshLockPathForTest("R1");
  await svc.putBlob(path, JSON.stringify({ version: 1, created_at: iso(Date.now() - 20 * HOUR) }), { allowOverwrite: false });
  const w = world();
  const results = await Promise.allSettled([w.refresh(w.state.grant, { lockStore: store }), w.refresh(w.state.grant, { lockStore: store }), w.refresh(w.state.grant, { lockStore: store })]);
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  assert.ok(results.every((r) => r.status === "fulfilled" && r.value.refresh_token === "R2"), JSON.stringify(results.map((r) => r.reason?.message)));
  assert.equal(JSON.parse(svc.objects.get(path).body).state, "completed");
});

test("a stale public copy cannot mislead claim decisions: state, time and ETag come from metadata", async () => {
  const svc = blobService();
  const store = createBlobLockStore(svc);
  await svc.putBlob("locks/b.json", JSON.stringify({ version: 1, created_at: iso(Date.now() - 20 * HOUR) }), { allowOverwrite: false });
  svc.staleCdn = true; // the public copy keeps showing the old v1 marker
  const live = { version: 2, state: "refreshing", owner: "X", claimed_at: iso(Date.now()), lease_expires_at: iso(Date.now() + 90_000) };
  await svc.putBlob("locks/b.json", JSON.stringify(live), { allowOverwrite: true, contentType: "application/vnd.vfc.buffer-claim.refreshing+json" });
  const read = await store.read("locks/b.json");
  assert.equal(read.marker.version, 2);
  assert.equal(read.marker.state, "refreshing");
  assert.equal(describeRefreshLock(read.marker).status, "active"); // not "abandoned" from the stale copy
});

test("legacy markers (plain JSON content type) are aged by upload time and then taken over", async () => {
  const svc = blobService();
  const store = createBlobLockStore(svc);
  const path = refreshLockPathForTest("R1");
  // A v2 marker written by the earlier build with a plain JSON content type, 12 minutes ago.
  await svc.putBlob(path, JSON.stringify({ version: 2, state: "refreshing", owner: "old", claimed_at: iso(Date.now() - 12 * 60 * 1000) }), { allowOverwrite: false });
  svc.staleCdn = true;
  const w = world();
  const next = await w.refresh(w.state.grant, { lockStore: store });
  assert.equal(next.refresh_token, "R2");
  assert.deepEqual(w.state.tokenCalls, ["R1"]);
  assert.equal(svc.objects.get(path).contentType, "application/vnd.vfc.buffer-claim.completed+json");
});
