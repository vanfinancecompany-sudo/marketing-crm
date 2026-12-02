import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fetchDiscoveryProgress } from "../lib/rent2buyContactRecovery.js";

const env = { RENT2BUY_RECOVERY_FEED_URL: "https://finder.example/api/contact-generator/rent2buy-recovery-feed?fresh=1&afterSequence=4", RENT2BUY_RECOVERY_FEED_KEY: "feed-key" };
const progress = { enabled: 19, awaiting: 18, inProgress: 1, exhausted: 0, notifications: [], industries: [{ slug: "builders" }] };

test("reads progress through the existing keyed feed, read-only", async () => {
  let seen;
  const result = await fetchDiscoveryProgress({ env, fetchImpl: async (url, init) => {
    seen = { url: new URL(url), init };
    return { ok: true, json: async () => ({ progress }) };
  } });
  assert.deepEqual(result, progress);
  assert.equal(seen.url.searchParams.get("progress"), "1");
  assert.equal(seen.url.searchParams.has("fresh"), false);
  assert.equal(seen.url.searchParams.has("afterSequence"), false);
  assert.equal(seen.init.headers.Authorization, "Bearer feed-key");
  assert.equal(seen.init.redirect, "error");
  assert.equal(seen.init.method, undefined, "GET only");
});

test("rejects an unavailable feed or a malformed response", async () => {
  await assert.rejects(fetchDiscoveryProgress({ env, fetchImpl: async () => ({ ok: false }) }), /unavailable/);
  await assert.rejects(fetchDiscoveryProgress({ env, fetchImpl: async () => ({ ok: true, json: async () => ({ progress: {} }) }) }), /Invalid/);
  await assert.rejects(fetchDiscoveryProgress({ env: { ...env, RENT2BUY_RECOVERY_FEED_KEY: "" } }), /unavailable/);
});

test("API serves progress behind the existing recovery access check", () => {
  const api = fs.readFileSync(new URL("../api/rent2buy-contact-recovery.js", import.meta.url), "utf8");
  assert.ok(api.indexOf("Recovery access denied.") < api.indexOf('action === "discovery_progress"'));
  assert.match(api, /status\(502\)\.json\(\{ message: "Business Finder discovery progress is unavailable\." \}\)/);
});

test("collapsible section shows the required progress and persistent exhaustion notices", () => {
  const panel = fs.readFileSync(new URL("../components/BusinessFinderDiscoveryProgress.jsx", import.meta.url), "utf8");
  assert.match(panel, /^  return <details className="panel"/m);
  assert.ok(panel.includes('item.state === "exhausted" && item.searchesFailed ? " (" + item.searchesFailed + " searches failed permanently)"'));
  for (const label of ["Searches completed", "Searches failed permanently", "Enabled industries", "Awaiting discovery", "In progress", "Exhausted", "Remaining searches", "Last successful activity", "Failed runs (7 days)"]) {
    assert.match(panel, new RegExp("<dt>" + label.replace(/[()]/g, "\\$&") + "</dt>"));
  }
  assert.match(panel, /programme_exhausted[\s\S]+National expansion is your decision; nothing has been expanded/);
  assert.match(panel, /has exhausted its configured searches within 100 miles of Southampton/);
  assert.match(panel, /Programme exhausted/, "the notice is visible while collapsed");
  const page = fs.readFileSync(new URL("../pages/SupabaseCustomerDatabasePage.jsx", import.meta.url), "utf8");
  assert.match(page, /<Rent2BuyContactRecovery \/>\n    <BusinessFinderDiscoveryProgress \/>/);
});
