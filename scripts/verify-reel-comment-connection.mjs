// Read-only check of a Composio Facebook connection for Reel first comments. Uses ONE proxy call.
// Prints Page IDs and names only; never a token. Used by the revocation/reconnection procedure:
//
//   COMPOSIO_API_KEY=... COMPOSIO_USER_ID=... COMPOSIO_FACEBOOK_CONNECTED_ACCOUNT_ID=ca_... \
//     node scripts/verify-reel-comment-connection.mjs
//
// Expected for the NEW connection: both Pages "PASS". Expected for a REVOKED connection: both "FAIL".
import { BRANDS, BRAND_KEYS } from "../lib/reelComments/plan.js";
import { composioConfig, executeBatch, identityOp, okBody, errorOf, pageOnlyGateOp, pageTokenOp } from "../lib/reelComments/graphBatch.js";

const config = composioConfig(process.env);
if (!config.configured) {
  console.log(`Missing ${config.missing.join(", ")}.`);
  process.exit(2);
}
const ops = BRAND_KEYS.flatMap((b) => [
  pageTokenOp(`t_${b}`, BRANDS[b].pageId),
  identityOp(`me_${b}`, `t_${b}`),
  pageOnlyGateOp(`gate_${b}`, `t_${b}`, `me_${b}`),
]);
let failed = false;
try {
  const { results, credentialEcho } = await executeBatch(ops, { config });
  for (const b of BRAND_KEYS) {
    const me = okBody(results[`me_${b}`]);
    const gate = results[`gate_${b}`];
    const pass = me && String(me.id) === BRANDS[b].pageId && gate?.omitted;
    failed ||= !pass;
    const detail = me ? `authenticated as ${me.id}${String(me.id) === BRANDS[b].pageId ? ` (${BRANDS[b].pageName})` : " (NOT the Page)"}` : `no identity (${JSON.stringify(errorOf(results[`me_${b}`]))})`;
    console.log(`${BRANDS[b].label}: ${pass ? "PASS" : "FAIL"} - ${detail}; Page-only gate ${gate?.omitted ? "passed" : "failed"}`);
  }
  if (credentialEcho) console.log("WARNING: a credential-like value was returned and discarded.");
} catch (error) {
  failed = true;
  console.log(`FAIL - ${error.kind}: ${error.message}${error.graphError ? ` (Facebook code ${error.graphError.code})` : ""}`);
}
process.exit(failed ? 1 : 0);
