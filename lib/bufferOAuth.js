import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { del, head, list, put } from "@vercel/blob";
import {
  BUFFER_API_URL,
  BUFFER_ORGANIZATION_ID,
} from "./bufferPublishing.js";

export const BUFFER_OAUTH_AUTH_URL = "https://auth.buffer.com/auth";
export const BUFFER_OAUTH_TOKEN_URL = "https://auth.buffer.com/token";
export const BUFFER_OAUTH_DEFAULT_REDIRECT_URI = "https://marketing-crm-six.vercel.app/api/buffer-oauth/callback";
export const BUFFER_OAUTH_SCOPE = "account:read posts:read posts:write offline_access";

const TOKEN_PATH = "buffer-runtime-v2/oauth/app-client-token.json";
const TRANSACTION_PREFIX = "buffer-runtime-v2/oauth/transactions/";
const REFRESH_LOCK_PREFIX = "buffer-runtime-v2/oauth/refresh-locks/";
const TRANSACTION_TTL_MS = 15 * 60 * 1000;
const ACCESS_TOKEN_SAFETY_MS = 2 * 60 * 1000;
const REFRESH_WAIT_INTERVAL_MS = 250;
const REFRESH_WAIT_ATTEMPTS = 40;
const RECOVERY_GRANT_PATH = "buffer-runtime-v2/oauth/recovered-grant.json";
// A refresh claim is a lease, not a permanent marker. A genuine refresh (token
// request plus encrypted save) completes in seconds; a claim older than the
// lease belongs to a runtime that was stopped part-way and may be taken over.
export const BUFFER_OAUTH_REFRESH_LEASE_MS = 90 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 20 * 1000;
const RELEASED_RETRY_AFTER_MS = 30 * 1000;
const SAVE_ATTEMPTS = 3;
// Monitoring never renews the token. If no publishing run has renewed it for
// this long after expiry, monitoring reports renewal as failing.
const RENEWAL_OVERDUE_MS = 20 * 60 * 1000;
let refreshPromise = null;

function clean(value) {
  return String(value ?? "").trim();
}

function blobAvailable() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

function oauthConfig() {
  return {
    clientId: clean(process.env.BUFFER_OAUTH_CLIENT_ID),
    clientSecret: clean(process.env.BUFFER_OAUTH_CLIENT_SECRET),
    redirectUri: clean(process.env.BUFFER_OAUTH_REDIRECT_URI) || BUFFER_OAUTH_DEFAULT_REDIRECT_URI,
  };
}

export function bufferOAuthConfigured() {
  const config = oauthConfig();
  return Boolean(config.clientId && config.clientSecret && config.redirectUri);
}

function requireOAuthConfig() {
  const config = oauthConfig();
  if (!config.clientId || !config.clientSecret) {
    throw new Error("Buffer App Client OAuth is not configured on the server.");
  }
  if (!/^https:\/\//i.test(config.redirectUri)) {
    throw new Error("BUFFER_OAUTH_REDIRECT_URI must be an HTTPS URL.");
  }
  return config;
}

function encryptionKey(secret) {
  return createHash("sha256")
    .update(`vfc-marketing-crm:buffer-oauth:${clean(secret)}`)
    .digest();
}

export function encryptBufferOAuthPayload(value, secret) {
  if (!clean(secret)) throw new Error("An encryption secret is required.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(secret), iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

export function decryptBufferOAuthPayload(envelope, secret) {
  if (!envelope || Number(envelope.version) !== 1 || envelope.algorithm !== "aes-256-gcm") {
    throw new Error("Unsupported Buffer OAuth storage envelope.");
  }
  if (!clean(secret)) throw new Error("An encryption secret is required.");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(secret),
    Buffer.from(String(envelope.iv || ""), "base64url"),
  );
  decipher.setAuthTag(Buffer.from(String(envelope.tag || ""), "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(String(envelope.ciphertext || ""), "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

async function findBlob(pathname) {
  if (!blobAvailable()) return null;
  const result = await list({ prefix: pathname, limit: 10 });
  return (result?.blobs || []).find((item) => item?.pathname === pathname) || null;
}

async function readEncryptedBlob(pathname, clientSecret) {
  if (!blobAvailable()) return null;
  try {
    const blob = await findBlob(pathname);
    if (!blob?.url) return null;
    const response = await fetch(`${blob.url}?oauth=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) return null;
    const envelope = await response.json();
    return decryptBufferOAuthPayload(envelope, clientSecret);
  } catch (error) {
    console.warn("[buffer-oauth] encrypted state read deferred", {
      pathname,
      message: error?.message || String(error),
    });
    return null;
  }
}

async function writeEncryptedBlob(pathname, value, clientSecret) {
  if (!blobAvailable()) {
    throw new Error("Vercel Blob is required for Buffer OAuth token storage.");
  }
  const envelope = encryptBufferOAuthPayload(value, clientSecret);
  await put(pathname, JSON.stringify(envelope), {
    access: "public",
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 1,
  });
}

async function deleteBlob(pathname) {
  if (!blobAvailable()) return;
  try {
    const blob = await findBlob(pathname);
    if (blob?.url) await del(blob.url);
  } catch (error) {
    console.warn("[buffer-oauth] transaction cleanup deferred", {
      pathname,
      message: error?.message || String(error),
    });
  }
}

function transactionPath(state) {
  return `${TRANSACTION_PREFIX}${state}.json`;
}

function refreshLockPath(refreshToken) {
  const fingerprint = createHash("sha256")
    .update(clean(refreshToken))
    .digest("hex")
    .slice(0, 32);
  return `${REFRESH_LOCK_PREFIX}${fingerprint}.json`;
}

function reconnectUrl(config = oauthConfig()) {
  try {
    return new URL("/api/buffer-oauth/connect", config.redirectUri || BUFFER_OAUTH_DEFAULT_REDIRECT_URI).toString();
  } catch {
    return new URL("/api/buffer-oauth/connect", BUFFER_OAUTH_DEFAULT_REDIRECT_URI).toString();
  }
}

function reauthorizeError(config, detail = "") {
  const error = new Error(
    `Buffer authorization needs to be reconnected${detail ? ` (${detail})` : ""}. `
      + `Open ${reconnectUrl(config)} and connect the Van Finance Company Buffer account.`,
  );
  error.code = "BUFFER_OAUTH_REAUTHORIZE";
  error.reconnectUrl = reconnectUrl(config);
  return error;
}

function inProgressError(detail = "") {
  const error = new Error("Buffer authorization refresh is already in progress. Please retry shortly.");
  error.code = "BUFFER_OAUTH_REFRESH_IN_PROGRESS";
  if (detail) error.detail = detail;
  return error;
}

function lockOwnerId() {
  return `${process.env.VERCEL_REGION || "local"}:${randomBytes(6).toString("hex")}`;
}

// Normalise old (v1, permanent) and new (v2, leased) markers to one shape.
export function describeRefreshLock(marker, now = Date.now()) {
  if (!marker || typeof marker !== "object") return { status: "abandoned", marker: null };
  if (Number(marker.version) !== 2) {
    // v1 markers carried only created_at and were never released.
    const created = new Date(marker.created_at || 0).getTime();
    const leaseEnds = Number.isFinite(created) ? created + BUFFER_OAUTH_REFRESH_LEASE_MS : 0;
    return { status: now < leaseEnds ? "active" : "abandoned", marker, leaseEnds };
  }
  const state = clean(marker.state);
  if (state === "reauthorize_required") return { status: "reauthorize", marker };
  if (state === "completed") {
    // Normally a completed claim is never seen again (the token rotated). If the
    // same refresh token is still stored after the lease, Buffer re-issued it,
    // so the claim may be reused rather than blocking renewal.
    const settled = new Date(marker.updated_at || marker.claimed_at || 0).getTime();
    return { status: Number.isFinite(settled) && now < settled + BUFFER_OAUTH_REFRESH_LEASE_MS ? "completed" : "available", marker };
  }
  if (state === "released") {
    const retryAt = new Date(marker.retry_after || 0).getTime();
    return { status: Number.isFinite(retryAt) && now < retryAt ? "cooling" : "available", marker, retryAt };
  }
  const leaseEnds = new Date(marker.lease_expires_at || 0).getTime();
  return { status: Number.isFinite(leaseEnds) && now < leaseEnds ? "active" : "abandoned", marker, leaseEnds };
}

function refreshingMarker(previous = null, takeoverFrom = "") {
  const now = Date.now();
  return {
    version: 2,
    state: "refreshing",
    owner: lockOwnerId(),
    claimed_at: new Date(now).toISOString(),
    lease_expires_at: new Date(now + BUFFER_OAUTH_REFRESH_LEASE_MS).toISOString(),
    attempts: Number(previous?.attempts || (previous ? 1 : 0)) + 1,
    ...(takeoverFrom ? { took_over: takeoverFrom } : {}),
    ...(previous?.last_error ? { previous_error: clean(previous.last_error).slice(0, 300) } : {}),
  };
}

function isPreconditionFailure(error) {
  return error?.name === "BlobPreconditionFailedError"
    || error?.constructor?.name === "BlobPreconditionFailedError"
    || /precondition/i.test(String(error?.message || ""));
}

// Blob-backed lock store. Every write to an existing marker is conditional on
// the ETag that was read, so two runtimes can never both take over one claim.
// The marker content and its ETag always come from the SAME response: a stale
// cached copy then carries its stale ETag, and the conditional write fails.
// (30 Nov: taking the ETag from head() and the content from a separate fetch
// let a stale copy pair with a fresh ETag. get() is not usable here: it
// returned HTTP 400 for this public store, as does a "cache=0" query.)
function isNotFound(error) {
  return error?.constructor?.name === "BlobNotFoundError" || /not found|does not exist/i.test(String(error?.message || ""));
}

// Store contract: create -> new ETag (or null if the claim exists);
// read -> { marker, etag } where every decision field comes from the blob's
// metadata (authoritative, never cached); replace(ifMatch) -> new ETag (or
// null if the ETag no longer matches); currentEtag -> the current ETag.
//
// 30 Nov production finding: public copies of a claim were served up to 14+
// minutes stale, and differently per edge location, so claim decisions must
// not depend on reading content. The claim state is carried in the blob's
// content type and its time is the blob's upload time, both returned by the
// metadata API together with the ETag that conditional writes check.
const CLAIM_CONTENT_TYPE_PREFIX = "application/vnd.vfc.buffer-claim.";
const CLAIM_STATES = new Set(["refreshing", "released", "completed", "reauthorize_required"]);

export function claimContentType(state) {
  return `${CLAIM_CONTENT_TYPE_PREFIX}${CLAIM_STATES.has(state) ? state : "refreshing"}+json`;
}

function claimStateFromContentType(contentType) {
  const match = String(contentType || "").match(/^application\/vnd\.vfc\.buffer-claim\.([a-z_]+)\+json/i);
  return match && CLAIM_STATES.has(match[1]) ? match[1] : null;
}

// Rebuild the decision fields of a marker from metadata alone. Content (when it
// is provably the current version) only adds detail such as last_error.
export function markerFromMetadata(meta, content = null) {
  const uploaded = new Date(meta?.uploadedAt || 0).getTime();
  const at = Number.isFinite(uploaded) ? new Date(uploaded).toISOString() : null;
  const state = claimStateFromContentType(meta?.contentType);
  if (!state) return { version: 1, created_at: at }; // legacy permanent marker
  const stamped = Date.parse(content?.updated_at || content?.claimed_at || "");
  const detail = Number.isFinite(stamped) && Number.isFinite(uploaded) && Math.abs(stamped - uploaded) <= 15_000 ? content : {};
  return {
    ...detail,
    version: 2,
    state,
    claimed_at: state === "refreshing" ? at : (detail.claimed_at || at),
    updated_at: at,
    lease_expires_at: Number.isFinite(uploaded) ? new Date(uploaded + BUFFER_OAUTH_REFRESH_LEASE_MS).toISOString() : null,
    ...(state === "released" && Number.isFinite(uploaded) ? { retry_after: new Date(uploaded + RELEASED_RETRY_AFTER_MS).toISOString() } : {}),
  };
}

export function createBlobLockStore({ putBlob = put, headBlob = head, fetchBlob = (...args) => fetch(...args) } = {}) {
  const writeOptions = (marker) => ({
    access: "public",
    contentType: claimContentType(marker?.state),
    addRandomSuffix: false,
    cacheControlMaxAge: 60,
  });
  const headOrNull = async (pathname) => {
    try {
      return await headBlob(pathname);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };
  const store = {
    async create(pathname, marker) {
      try {
        const result = await putBlob(pathname, JSON.stringify(marker), { ...writeOptions(marker), allowOverwrite: false });
        return result?.etag || (await store.currentEtag(pathname));
      } catch (error) {
        if (await store.currentEtag(pathname)) return null;
        throw error;
      }
    },
    async currentEtag(pathname) {
      return (await headOrNull(pathname))?.etag || null;
    },
    async read(pathname) {
      const meta = await headOrNull(pathname);
      if (!meta) return null;
      // Optional detail only (last_error, attempts); never used for decisions.
      let content = null;
      try {
        const url = new URL(meta.url);
        url.searchParams.set("claim", String(Date.now()));
        const response = await fetchBlob(url.toString(), { cache: "no-store" });
        if (response.ok) content = JSON.parse(await response.text());
      } catch {}
      return { marker: markerFromMetadata(meta, content), etag: meta.etag || "" };
    },
    async replace(pathname, marker, etag) {
      if (!etag) return null;
      try {
        const result = await putBlob(pathname, JSON.stringify(marker), { ...writeOptions(marker), allowOverwrite: true, ifMatch: etag });
        return result?.etag || (await store.currentEtag(pathname));
      } catch (error) {
        if (isPreconditionFailure(error)) return null;
        throw error;
      }
    },
  };
  return store;
}

const blobLockStore = createBlobLockStore();

// Claim the single-use refresh token. Returns { owned, status, pathname, etag, marker }.
// Ownership afterwards is proved by the ETag this runtime wrote, never by
// reading the (possibly cached) marker back.
async function claimRefreshLock(refreshToken, store) {
  const pathname = refreshLockPath(refreshToken);
  const fresh = refreshingMarker();
  const createdEtag = await store.create(pathname, fresh);
  if (createdEtag) return { owned: true, status: "claimed", pathname, etag: createdEtag, marker: fresh };

  // A fixed pathname per refresh-token fingerprint is shared by every Vercel
  // runtime. An existing marker is honoured while its lease is live; once the
  // lease has lapsed (or the previous attempt released it) it is taken over
  // with a write conditional on the ETag of the copy that was read, so a
  // stale copy can never be taken over and only one runtime wins.
  const existing = await store.read(pathname);
  if (!existing) return { owned: false, status: "active", pathname };
  const { status, marker } = describeRefreshLock(existing.marker);
  if (status !== "abandoned" && status !== "available") return { owned: false, status, marker, pathname };
  const takeover = refreshingMarker(marker, status);
  const newEtag = await store.replace(pathname, takeover, existing.etag);
  if (!newEtag) {
    console.warn("[buffer-oauth] refresh claim takeover not applied", {
      from: status,
      reason: "claim changed since it was read",
    });
    return { owned: false, status: "active", pathname };
  }
  console.warn("[buffer-oauth] recovered refresh claim", {
    from: status,
    previousClaimAt: marker?.claimed_at || marker?.created_at || null,
    previousError: marker?.last_error || null,
  });
  return { owned: true, status: `took-over-${status}`, pathname, etag: newEtag, marker: takeover };
}

// True only while this runtime's claim is still the current one (the ETag it
// wrote is unchanged) and enough lease remains for a full token request. A
// runtime that stalled past its lease, or was taken over, must not call Buffer.
async function claimStillUsable(claim, store) {
  const current = await store.currentEtag(claim.pathname);
  if (!current || current !== claim.etag) return false;
  const leaseEnds = new Date(claim.marker?.lease_expires_at || 0).getTime();
  return Number.isFinite(leaseEnds) && leaseEnds - Date.now() > TOKEN_REQUEST_TIMEOUT_MS + 5000;
}

// Record the outcome on our own claim (best effort; the lease covers failures
// here). The write is conditional on the ETag this runtime wrote, so a former
// owner whose lease lapsed can never release or overwrite a claim another
// runtime now holds.
async function settleRefreshLock(claim, store, fields) {
  try {
    const next = { ...(claim.marker || {}), version: 2, ...fields, updated_at: new Date().toISOString() };
    const etag = await store.replace(claim.pathname, next, claim.etag);
    if (etag) {
      claim.etag = etag;
      claim.marker = next;
    } else {
      console.warn("[buffer-oauth] refresh claim now held by another runtime; outcome not recorded", { fields: Object.keys(fields) });
    }
  } catch (error) {
    console.warn("[buffer-oauth] refresh claim update deferred", { message: error?.message || String(error) });
  }
}

function base64UrlSha256(value) {
  return createHash("sha256").update(value).digest("base64url");
}

export function buildBufferOAuthAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
  scope = BUFFER_OAUTH_SCOPE,
} = {}) {
  const params = new URLSearchParams({
    client_id: clean(clientId),
    redirect_uri: clean(redirectUri),
    response_type: "code",
    scope: clean(scope),
    state: clean(state),
    code_challenge: clean(codeChallenge),
    code_challenge_method: "S256",
    prompt: "consent",
  });
  return `${BUFFER_OAUTH_AUTH_URL}?${params.toString()}`;
}

export async function createBufferOAuthAuthorization() {
  const config = requireOAuthConfig();
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = base64UrlSha256(codeVerifier);
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + TRANSACTION_TTL_MS).toISOString();

  await writeEncryptedBlob(transactionPath(state), {
    state,
    codeVerifier,
    redirectUri: config.redirectUri,
    createdAt,
    expiresAt,
  }, config.clientSecret);

  return {
    authorizeUrl: buildBufferOAuthAuthorizeUrl({
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      state,
      codeChallenge,
    }),
    expiresAt,
  };
}

async function tokenRequest(form) {
  const response = await fetch(BUFFER_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(form),
    // A hung request must end well inside the refresh lease.
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) {
    const error = new Error(
      clean(payload?.error_description) || clean(payload?.error) || `Buffer OAuth returned HTTP ${response.status}.`,
    );
    error.code = clean(payload?.error) || `HTTP_${response.status}`;
    error.status = response.status;
    throw error;
  }
  if (!clean(payload?.access_token)) throw new Error("Buffer OAuth did not return an access token.");
  return payload;
}

function normaliseGrant(tokens, previous = {}) {
  const expiresIn = Math.max(60, Number(tokens?.expires_in) || 3600);
  const refreshToken = clean(tokens?.refresh_token) || clean(previous?.refresh_token);
  if (!refreshToken) {
    throw new Error("Buffer OAuth did not return a refresh token. Reconnect with offline access enabled.");
  }
  return {
    access_token: clean(tokens?.access_token),
    refresh_token: refreshToken,
    token_type: clean(tokens?.token_type) || "Bearer",
    scope: clean(tokens?.scope) || clean(previous?.scope) || BUFFER_OAUTH_SCOPE,
    expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  };
}

async function loadGrant(config = oauthConfig()) {
  if (!config.clientSecret) return null;
  return readEncryptedBlob(TOKEN_PATH, config.clientSecret);
}

async function saveGrant(grant, config) {
  await writeEncryptedBlob(TOKEN_PATH, grant, config.clientSecret);
  return grant;
}

async function assertExpectedBufferOrganization(accessToken) {
  const response = await fetch(BUFFER_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      query: `query VerifyBufferAccount { account { id email organizations { id name } } }`,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  const graphMessage = clean(payload?.errors?.[0]?.message);
  if (!response.ok || graphMessage) {
    throw new Error(graphMessage || `Could not verify the Buffer account (HTTP ${response.status}).`);
  }
  const organizations = Array.isArray(payload?.data?.account?.organizations)
    ? payload.data.account.organizations
    : [];
  const matched = organizations.some((organization) => clean(organization?.id) === BUFFER_ORGANIZATION_ID);
  if (!matched) {
    throw new Error("This Buffer account is not the Van Finance Company Buffer organization.");
  }
  return true;
}

export async function exchangeBufferOAuthCode({ code, state } = {}) {
  const config = requireOAuthConfig();
  const cleanCode = clean(code);
  const cleanState = clean(state);
  if (!cleanCode || !cleanState) throw new Error("Buffer did not return a valid authorization code and state.");

  const path = transactionPath(cleanState);
  const transaction = await readEncryptedBlob(path, config.clientSecret);
  if (!transaction || transaction.state !== cleanState) {
    throw new Error("Buffer OAuth state could not be verified. Start the connection again.");
  }
  const expiresAtMs = new Date(transaction.expiresAt || 0).getTime();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs < Date.now()) {
    await deleteBlob(path);
    throw new Error("Buffer OAuth setup expired. Start the connection again.");
  }

  try {
    const tokens = await tokenRequest({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "authorization_code",
      code: cleanCode,
      redirect_uri: transaction.redirectUri || config.redirectUri,
      code_verifier: clean(transaction.codeVerifier),
    });
    const grant = normaliseGrant(tokens);
    await assertExpectedBufferOrganization(grant.access_token);
    await saveGrant(grant, config);
    return {
      connected: true,
      expiresAt: grant.expires_at,
      scope: grant.scope,
    };
  } finally {
    await deleteBlob(path);
  }
}

function grantHasRotated(grant, originalRefreshToken) {
  return Boolean(
    grant?.refresh_token
      && clean(grant.refresh_token) !== clean(originalRefreshToken)
      && new Date(grant.expires_at || 0).getTime() > Date.now() + ACCESS_TOKEN_SAFETY_MS,
  );
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRotatedGrant(config, originalRefreshToken, deps = defaultRefreshDeps) {
  for (let attempt = 0; attempt < REFRESH_WAIT_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await deps.wait(REFRESH_WAIT_INTERVAL_MS);
    const latest = await deps.loadGrant(config);
    if (grantHasRotated(latest, originalRefreshToken)) return latest;
  }
  return null;
}

// A replacement grant must never be lost once Buffer has issued it: the old
// refresh token is already spent. Retry the save, then keep a recovery copy.
async function persistGrant(nextGrant, config, deps) {
  for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
    try {
      await deps.saveGrant(nextGrant, config);
      return { saved: true };
    } catch (error) {
      console.error("[buffer-oauth] replacement grant save failed", { attempt, message: error?.message || String(error) });
      if (attempt < SAVE_ATTEMPTS) await deps.wait(400 * attempt);
    }
  }
  try {
    await deps.saveRecoveredGrant(nextGrant, config);
    return { saved: false, recovered: true };
  } catch (error) {
    console.error("[buffer-oauth] replacement grant recovery copy failed", { message: error?.message || String(error) });
    return { saved: false, recovered: false };
  }
}

async function refreshGrantOnce(config, grant, deps = defaultRefreshDeps) {
  const originalRefreshToken = clean(grant?.refresh_token);
  if (!originalRefreshToken) throw reauthorizeError(config, "refresh token missing");

  const latestBeforeLock = await deps.loadGrant(config);
  if (grantHasRotated(latestBeforeLock, originalRefreshToken)) return latestBeforeLock;

  // A previous runtime may have been issued a replacement grant but failed to
  // store it in the main slot; adopt the recovery copy instead of reusing the
  // spent refresh token.
  const recovered = await deps.loadRecoveredGrant(config);
  if (grantHasRotated(recovered, originalRefreshToken)) {
    const stored = await persistGrant(recovered, config, deps);
    if (stored.saved) console.info("[buffer-oauth] restored replacement grant from recovery copy", { expiresAt: recovered.expires_at });
    return recovered;
  }

  const claim = await claimRefreshLock(originalRefreshToken, deps.lockStore);
  if (!claim.owned) {
    if (claim.status === "reauthorize") {
      throw reauthorizeError(config, clean(claim.marker?.last_error) || "the refresh token was rejected");
    }
    const latest = await waitForRotatedGrant(config, originalRefreshToken, deps);
    if (latest) return latest;
    throw inProgressError(claim.status);
  }

  // Re-read after claiming the token so a refresh completed by an older
  // deployment during rollout cannot make this runtime reuse a stale token.
  const latestAfterLock = await deps.loadGrant(config);
  if (grantHasRotated(latestAfterLock, originalRefreshToken)) {
    await settleRefreshLock(claim, deps.lockStore, { state: "completed" });
    return latestAfterLock;
  }

  if (!(await claimStillUsable(claim, deps.lockStore))) {
    // This runtime stalled long enough that its lease may lapse during the
    // request, or another runtime has taken the claim over: do not use the token.
    const latest = await waitForRotatedGrant(config, originalRefreshToken, deps);
    if (latest) return latest;
    throw inProgressError("claim lapsed before the token request");
  }

  let tokens;
  try {
    tokens = await deps.tokenRequest({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "refresh_token",
      refresh_token: originalRefreshToken,
    });
  } catch (error) {
    if (error?.code === "invalid_grant") {
      // Another runtime may have rotated the single-use token immediately
      // before this deployment became active. Give its encrypted grant time
      // to become visible before declaring the authorization dead.
      const latest = await waitForRotatedGrant(config, originalRefreshToken, deps);
      if (latest) {
        await settleRefreshLock(claim, deps.lockStore, { state: "completed" });
        return latest;
      }
      await settleRefreshLock(claim, deps.lockStore, {
        state: "reauthorize_required",
        last_error: clean(error?.message) || "invalid_grant",
      });
      console.error("[buffer-oauth] refresh token rejected; reconnect required", { reconnectUrl: reconnectUrl(config) });
      throw reauthorizeError(config, "Buffer rejected the stored refresh token");
    }
    // No replacement grant reached this runtime. With an HTTP error reply Buffer
    // refused the request; with a timeout or network failure the outcome is
    // uncertain (Buffer may have spent the token). Either way the claim is
    // released for ONE owner at a time to retry the same token after a cool-down:
    // if Buffer had spent it, the retry gets invalid_grant and the flow stops at
    // "reconnect required". A grant Buffer issued but this runtime never received
    // cannot be stored or used by anyone, so the retry cannot lose a usable grant.
    const uncertain = !Number.isFinite(Number(error?.status)) || error?.name === "TimeoutError" || error?.name === "AbortError";
    await settleRefreshLock(claim, deps.lockStore, {
      state: "released",
      retry_after: new Date(Date.now() + RELEASED_RETRY_AFTER_MS).toISOString(),
      ...(uncertain ? { outcome_uncertain: true } : {}),
      last_error: clean(error?.message || String(error)).slice(0, 300),
    });
    console.warn("[buffer-oauth] refresh attempt failed; claim released for retry", {
      message: error?.message || String(error),
      code: error?.code || error?.name || null,
    });
    throw error;
  }

  const nextGrant = normaliseGrant(tokens, grant);
  const stored = await persistGrant(nextGrant, config, deps);
  await settleRefreshLock(claim, deps.lockStore, stored.saved || stored.recovered
    ? { state: "completed", ...(stored.saved ? {} : { stored_in: "recovery" }) }
    : { state: "reauthorize_required", last_error: "the replacement grant could not be stored" });
  if (stored.saved) {
    console.info("[buffer-oauth] access token refreshed safely", { expiresAt: nextGrant.expires_at });
  } else if (!stored.recovered) {
    console.error("[buffer-oauth] replacement grant could not be stored; reconnect will be required after expiry", {
      expiresAt: nextGrant.expires_at,
      reconnectUrl: reconnectUrl(config),
    });
  }
  return nextGrant;
}

async function loadRecoveredGrant(config = oauthConfig()) {
  if (!config.clientSecret) return null;
  return readEncryptedBlob(RECOVERY_GRANT_PATH, config.clientSecret);
}

async function saveRecoveredGrant(grant, config) {
  await writeEncryptedBlob(RECOVERY_GRANT_PATH, grant, config.clientSecret);
}

const defaultRefreshDeps = {
  loadGrant,
  saveGrant,
  loadRecoveredGrant,
  saveRecoveredGrant,
  tokenRequest,
  lockStore: blobLockStore,
  wait,
};

// Test seam: runs the real refresh flow against injected storage and Buffer.
export function __refreshBufferGrantForTest(config, grant, deps) {
  return refreshGrantOnce(config, grant, { ...defaultRefreshDeps, ...deps });
}

// Test seam: the monitoring (no-refresh) decision against an injected lock read.
export function __monitoringTokenDecisionForTest(grant, lockMarker, now = Date.now()) {
  return monitoringTokenDecision(grant, lockMarker ? describeRefreshLock(lockMarker, now) : { status: "idle" }, now);
}

async function refreshGrant(config, grant) {
  if (!refreshPromise) {
    refreshPromise = refreshGrantOnce(config, grant).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

// Read-only view of the refresh claim for monitoring (never claims or refreshes).
async function inspectRefreshState(grant) {
  const refreshToken = clean(grant?.refresh_token);
  if (!refreshToken) return { status: "missing" };
  let current;
  try {
    current = await blobLockStore.read(refreshLockPath(refreshToken));
  } catch (error) {
    return { status: "unreadable", lastError: clean(error?.message || String(error)).slice(0, 200) };
  }
  if (!current) return { status: "idle" };
  const described = describeRefreshLock(current.marker);
  return {
    status: described.status,
    claimedAt: current.marker?.claimed_at || current.marker?.created_at || null,
    lastError: clean(current.marker?.last_error) || null,
  };
}

// Publishing runs (which renew the token) are scheduled 06:00-22:59 London
// time. Overnight an expired token is normal, so renewal is only "due" from
// expiry or from the first morning run, whichever is later.
function londonParts(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return { hour: Number(parts.hour), minute: Number(parts.minute) };
}

function renewalDueSince(expiresAtMs, now) {
  if (!Number.isFinite(expiresAtMs) || now <= expiresAtMs) return NaN;
  const { hour, minute } = londonParts(now);
  if (hour < 6 || hour > 22) return NaN;
  const morningRun = now - ((hour - 6) * 60 + minute - 5) * 60 * 1000; // 06:05 today
  return Math.max(expiresAtMs, morningRun);
}

// Monitoring must never spend the single-use refresh token: a short-lived
// health request stopped mid-refresh is exactly how a claim gets stranded.
function monitoringTokenDecision(grant, state, now = Date.now(), config = oauthConfig()) {
  if (state?.status === "reauthorize") {
    return { error: reauthorizeError(config, clean(state.lastError || state.marker?.last_error) || "the refresh token was rejected") };
  }
  const expiresAtMs = new Date(grant?.expires_at || 0).getTime();
  const lastError = clean(state?.lastError || state?.marker?.last_error);
  const dueSince = renewalDueSince(expiresAtMs, now);
  if (Number.isFinite(dueSince) && now - dueSince > RENEWAL_OVERDUE_MS) {
    const overdue = new Error(
      `Buffer authorization renewal is overdue: the access token expired at ${grant.expires_at}`
        + `${lastError ? ` and the last renewal attempt failed (${lastError})` : ""}`
        + `${state?.status && state.status !== "idle" ? ` [refresh claim: ${state.status}${state.claimedAt ? ` since ${state.claimedAt}` : ""}]` : ""}. `
        + `Publishing runs retry automatically; reconnect Buffer if this persists: ${reconnectUrl(config)}`,
    );
    overdue.code = "BUFFER_OAUTH_RENEWAL_OVERDUE";
    return { error: overdue };
  }
  const deferred = new Error("The Buffer access token is due for renewal; the next publishing run renews it.");
  deferred.code = "BUFFER_OAUTH_REFRESH_DEFERRED";
  deferred.expiresAt = grant?.expires_at || null;
  return { error: deferred };
}

export async function getBufferAppClientAccessToken({ allowRefresh = true } = {}) {
  if (!bufferOAuthConfigured()) return null;
  const config = requireOAuthConfig();
  let grant = await loadGrant(config);
  if (!grant?.access_token) return null;

  const expiresAtMs = new Date(grant.expires_at || 0).getTime();
  if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now() + ACCESS_TOKEN_SAFETY_MS) {
    return grant.access_token;
  }

  if (!allowRefresh) {
    throw monitoringTokenDecision(grant, await inspectRefreshState(grant), Date.now(), config).error;
  }

  grant = await refreshGrant(config, grant);
  return clean(grant?.access_token) || null;
}

export async function resolveBufferCredential(fallbackToken = "", { allowRefresh = true } = {}) {
  if (bufferOAuthConfigured()) {
    const appClientToken = await getBufferAppClientAccessToken({ allowRefresh });
    if (appClientToken) {
      return {
        token: appClientToken,
        source: "app_client_oauth",
      };
    }
  }

  const personalToken = clean(fallbackToken) || clean(process.env.BUFFER_API_KEY);
  if (!personalToken) {
    throw new Error("No Buffer API credential is configured on the server.");
  }
  return {
    token: personalToken,
    source: "personal_access",
  };
}

export async function getBufferOAuthStatus() {
  const configured = bufferOAuthConfigured();
  const config = oauthConfig();
  const grant = configured ? await loadGrant(config) : null;
  const refresh = grant?.refresh_token ? await inspectRefreshState(grant).catch(() => ({ status: "unknown" })) : null;
  return {
    configured,
    authorized: Boolean(grant?.access_token && grant?.refresh_token),
    credentialSource: grant?.access_token ? "app_client_oauth" : "personal_access",
    expiresAt: grant?.expires_at || null,
    scope: grant?.scope || null,
    redirectUri: config.redirectUri || BUFFER_OAUTH_DEFAULT_REDIRECT_URI,
    refresh,
    reconnectRequired: refresh?.status === "reauthorize",
    reconnectUrl: reconnectUrl(config),
  };
}

// Test seam: the shared claim pathname for a refresh token.
export { refreshLockPath as __refreshLockPathForTest };
