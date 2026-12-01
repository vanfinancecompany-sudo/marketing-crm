import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "public/knowledge-hub-search/embed.html"), "utf8");

test("Knowledge Hub HTML embed is self-contained and uses the existing public search API", () => {
  assert.match(source, /public-knowledge-hub-search/);
  assert.match(source, /Knowledge Hub/);
  assert.match(source, /What do you need help with\?/);
  assert.match(source, /target="_top"/);
  assert.doesNotMatch(source, /SITE_PAGES|PAGES_CONTAINER|MutationObserver|insertBefore/);
});

test("Knowledge Hub HTML embed keeps balanced initial card spacing and hides empty result space", () => {
  assert.match(source, /\.shell\s*\{[^}]*padding:\s*20px 24px/);
  assert.match(source, /\.inline-status:empty\s*\{\s*display:\s*none/);
  assert.match(source, /\.hidden\s*\{\s*display:\s*none/);
  assert.match(source, /id="resultsView"[^>]*class="[^"]*hidden|class="[^"]*hidden[^"]*"[^>]*id="resultsView"|resultsView\.classList\.(?:add|toggle)\("hidden"/);
});

test("Knowledge Hub HTML embed preserves search and selection telemetry", () => {
  assert.match(source, /action:\s*"search"/);
  assert.match(source, /action:\s*"select"/);
  assert.match(source, /search_request_id/);
  assert.match(source, /const analyticsVisitor = analyticsVisitorId\(visitor, internalTest\)/);
  assert.equal(Array.from(source.matchAll(/visitor_id:\s*analyticsVisitor\b/g)).length, 2);
});
