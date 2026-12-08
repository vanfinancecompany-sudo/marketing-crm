// Facebook Graph batch requests through Composio's authenticated proxy (free Hobby plan).
//
// Credential rules, all enforced here:
//  - The Composio API key is read from the server environment and sent only as a header.
//  - Page access tokens never leave Facebook: each batch fetches the Page token in a named
//    operation whose response is omitted, and later operations refer to it by JSONPath
//    ({result=name:$.access_token}). Composio stores request and response payloads on the free
//    plan, so neither ever contains a token.
//  - Facebook adds the token to a list's "next page" link. List responses are therefore always
//    omitted too; single items are read individually by index instead.
//  - Every response is scanned and any credential-like value is discarded before use, and the
//    incident is reported (without the value) so the design can be corrected.
const PROXY_URL = "https://backend.composio.dev/api/v3.1/tools/execute/proxy";
export const GRAPH_ENDPOINT = "https://graph.facebook.com/v26.0/";
const READ_TIMEOUT_MS = 25_000;
const WRITE_TIMEOUT_MS = 40_000;

export function composioConfig(environment = process.env) {
  const apiKey = String(environment.COMPOSIO_API_KEY || "").trim();
  const userId = String(environment.COMPOSIO_USER_ID || "").trim();
  const connectedAccountId = String(environment.COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID || "").trim();
  const missing = [
    !apiKey && "COMPOSIO_API_KEY",
    !userId && "COMPOSIO_USER_ID",
    !connectedAccountId && "COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID",
  ].filter(Boolean);
  return { apiKey, userId, connectedAccountId, configured: missing.length === 0, missing };
}

const TOKEN_PATTERNS = [
  /EAA[A-Za-z0-9]{10,}/g,
  /(access_token(?:["']?\s*[:=]\s*["']?|%3D))[^"'&\s,}]+/gi,
];

// A by-reference placeholder is not a credential.
const PLACEHOLDER = /access_token=\{result=[A-Za-z0-9_]+:\$\.access_token\}/g;

export function containsCredential(text) {
  const value = String(text || "").replace(PLACEHOLDER, "");
  return TOKEN_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(value);
  });
}

export function redact(value, secrets = []) {
  if (typeof value === "string") {
    let text = value;
    for (const secret of secrets) if (secret && secret.length >= 8) text = text.split(secret).join("[redacted]");
    text = text.replace(TOKEN_PATTERNS[0], "[redacted]").replace(TOKEN_PATTERNS[1], "$1[redacted]");
    return text;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [
      key,
      /token|secret|authorization|cookie|api[-_]?key/i.test(key) ? "[redacted]" : redact(v, secrets),
    ]));
  }
  return value;
}

// ---- Operation builders -------------------------------------------------------------------

const tokenRef = (tokenName) => `access_token={result=${tokenName}:$.access_token}`;

export function pageTokenOp(name, pageId) {
  return { method: "GET", name, relative_url: `${pageId}?fields=access_token`, omit_response_on_success: true };
}

export function identityOp(name, tokenName) {
  return { method: "GET", name, relative_url: `me?fields=id,name&${tokenRef(tokenName)}`, omit_response_on_success: false };
}

/** One page of the Page's Reels (ids only, response omitted). afterFrom chains from the previous page's cursor. */
export function reelsListOp(name, pageId, limit, tokenName, afterFrom = "") {
  const after = afterFrom ? `&after={result=${afterFrom}:$.paging.cursors.after}` : "";
  return { method: "GET", name, relative_url: `${pageId}/video_reels?limit=${limit}${after}&fields=id&${tokenRef(tokenName)}`, omit_response_on_success: true };
}

export function reelAtIndexOp(name, listName, index, tokenName) {
  return {
    method: "GET",
    name,
    relative_url: `{result=${listName}:$.data.${index}.id}?fields=id,description,created_time,permalink_url,from{id},published&${tokenRef(tokenName)}`,
    omit_response_on_success: false,
  };
}

/** objectRef is a numeric video ID or a {result=...} reference to one. */
export function commentsListOp(name, objectRef, count, tokenName) {
  return {
    method: "GET",
    name,
    relative_url: `${objectRef}/comments?filter=toplevel&order=chronological&limit=${count}&fields=id&${tokenRef(tokenName)}`,
    omit_response_on_success: true,
  };
}

export function commentAtIndexOp(name, listName, index, tokenName) {
  return {
    method: "GET",
    name,
    relative_url: `{result=${listName}:$.data.${index}.id}?fields=id,from{id},message&${tokenRef(tokenName)}`,
    omit_response_on_success: false,
  };
}

/**
 * Fail-closed identity gate for writes. Facebook does NOT fail a request whose token reference
 * is empty: it silently falls back to the connection's USER token (proven live 8 Dec 2026). The
 * Page token is read from the expected Page's own access_token field, so it is either that
 * Page's token or empty. This operation only succeeds for a Page identity (a person has no
 * video_reels edge), and every comment depends on it, so an empty or non-Page token aborts the
 * comments (Facebook code 960) before anything is posted.
 */
export function pageOnlyGateOp(name, tokenName, dependsOn) {
  return { method: "GET", name, depends_on: dependsOn, relative_url: `me/video_reels?limit=1&fields=id&${tokenRef(tokenName)}`, omit_response_on_success: true };
}

export function postCommentOp(name, videoId, message, tokenName, dependsOn) {
  return {
    method: "POST",
    name,
    depends_on: dependsOn,
    relative_url: `${videoId}/comments?${tokenRef(tokenName)}`,
    body: `message=${encodeURIComponent(message)}`,
    omit_response_on_success: false,
  };
}

export function readBackOp(name, commentOpName, tokenName) {
  return {
    method: "GET",
    name,
    relative_url: `{result=${commentOpName}:$.id}?fields=id,from{id,name},message,permalink_url&${tokenRef(tokenName)}`,
    omit_response_on_success: false,
  };
}

export function deleteCommentOp(name, commentId, tokenName, dependsOn) {
  return { method: "DELETE", name, depends_on: dependsOn, relative_url: `${commentId}?${tokenRef(tokenName)}`, omit_response_on_success: false };
}

// ---- Execution ----------------------------------------------------------------------------

export class ProxyError extends Error {
  constructor(message, { kind, status = 0, uncertain = false } = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.uncertain = uncertain;
  }
}

function parseItem(item, secrets) {
  if (item === null || item === undefined) return { code: 0, body: null, omitted: true, credentialEcho: false };
  const raw = typeof item.body === "string" ? item.body : JSON.stringify(item.body ?? null);
  const credentialEcho = containsCredential(raw);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  return { code: Number(item.code) || 0, body: credentialEcho ? redact(body, secrets) : body, omitted: false, credentialEcho };
}

/**
 * Runs one Graph batch as ONE Composio proxy execution. Returns results keyed by op name.
 * Throws ProxyError; for writes, a timeout or ambiguous failure is flagged uncertain because
 * Facebook may have accepted the comment.
 */
export async function executeBatch(ops, { config, write = false, fetchImpl = fetch } = {}) {
  if (!config?.configured) throw new ProxyError("Composio is not configured.", { kind: "config" });
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 50) throw new ProxyError("A batch needs 1 to 50 operations.", { kind: "invalid" });
  const names = ops.map((op) => op.name);
  if (names.some((n) => !n) || new Set(names).size !== names.length) throw new ProxyError("Every operation needs a unique name.", { kind: "invalid" });
  const serialised = JSON.stringify(ops);
  if (containsCredential(serialised)) {
    throw new ProxyError("Refusing to send a credential in a batch.", { kind: "invalid" });
  }
  const secrets = [config.apiKey];
  let response;
  let text;
  try {
    response = await fetchImpl(PROXY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": config.apiKey },
      body: JSON.stringify({
        connected_account_id: config.connectedAccountId,
        user_id: config.userId,
        endpoint: GRAPH_ENDPOINT,
        method: "POST",
        parameters: [
          { name: "batch", value: serialised, type: "query" },
          { name: "include_headers", value: "false", type: "query" },
        ],
      }),
      signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new ProxyError(`Composio request did not complete (${redact(String(error?.name || "error"), secrets)}).`, { kind: "transient", uncertain: write });
  }
  const status = response.status;
  if (status === 401 || status === 403) throw new ProxyError(`Composio rejected the API key or connection (HTTP ${status}).`, { kind: "auth", status });
  if (status === 429) throw new ProxyError("Composio rate or usage limit reached (HTTP 429).", { kind: "quota", status });
  if (status === 400 || status === 404 || status === 422) throw new ProxyError(`Composio refused the request (HTTP ${status}).`, { kind: "invalid", status });
  if (status >= 500 || status < 200 || status >= 300) throw new ProxyError(`Composio error (HTTP ${status}).`, { kind: "transient", status, uncertain: write });
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ProxyError("Composio returned an unreadable response.", { kind: "transient", status, uncertain: write });
  }
  const upstream = Number(json?.status) || 0;
  const items = Array.isArray(json?.data) ? json.data : null;
  if (!items) {
    const graphError = json?.data?.error;
    if (graphError) {
      const err = new ProxyError("Facebook rejected the batch.", { kind: "graph", status: upstream });
      err.graphError = { code: graphError.code, error_subcode: graphError.error_subcode, type: graphError.type };
      throw err;
    }
    throw new ProxyError(`Facebook batch response was not a list (upstream ${upstream}).`, { kind: "transient", status: upstream, uncertain: write });
  }
  const results = {};
  let credentialEcho = containsCredential(text);
  ops.forEach((op, index) => {
    const parsed = parseItem(items[index], secrets);
    credentialEcho = credentialEcho || parsed.credentialEcho;
    results[op.name] = parsed;
  });
  return { results, credentialEcho, upstreamStatus: upstream };
}

/** A successful single-object body, or null for omitted, failed or missing results. */
export function okBody(result) {
  if (!result || result.omitted || result.code < 200 || result.code >= 300) return null;
  return result.body && typeof result.body === "object" ? result.body : null;
}

/** Facebook code 960: a dependent request was aborted, so it never ran. */
export function wasAborted(result) {
  return Number(result?.body?.error?.code) === 960;
}

/**
 * Reading the comment at a position past the end of the list resolves to an empty path, which
 * Facebook answers with code 100 / subcode 33 "Unsupported get request" WITHOUT an object ID
 * (observed live). A real comment that cannot be read names its object ID. Only the former
 * means "the thread ended here".
 */
export function isEndOfList(result) {
  if (!result || result.omitted || result.code !== 400) return false;
  const error = result.body?.error || {};
  return Number(error.code) === 100 && Number(error.error_subcode) === 33
    && /^Unsupported get request\./.test(String(error.message || "")) && !/Object with ID/i.test(String(error.message || ""));
}

export function errorOf(result) {
  if (!result || result.omitted) return null;
  if (result.code >= 200 && result.code < 300) return null;
  const error = result.body?.error || {};
  return { code: error.code, error_subcode: error.error_subcode, type: error.type, httpCode: result.code };
}
