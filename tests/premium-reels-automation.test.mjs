import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  automationStats,
  classifyScheduledJobs,
  HANDOFF_LINK_GRACE_MS,
  PUBLISHED_KEEP_MS,
  premiumAutomationGate,
  READY_MAX_AGE_MS,
  usableReadyJobs,
} from "../lib/premiumReels/automation.js";
import { DEFAULT_BUFFER_AUTOMATION_CONFIG, extractBufferRegistration, normalizeBufferAutomationConfig } from "../lib/bufferAutomation.js";
import { buildPremiumVanFinanceReelCaption, VFC_PREMIUM_REEL_APR, VFC_PREMIUM_REEL_SMALL_PRINT_TAIL } from "../lib/facebookAutomationContent.js";
import { buildInstagramMirrorCaption } from "../lib/bufferInstagramMirror.js";
import { PREMIUM_REEL_BRANDS } from "../lib/premiumReels/templates.js";

process.env.MARKETING_CUSTOMER_DATABASE_API_KEY ||= "test-access-key";
const { primaryPhoto, signedHandoffPath, signedMediaPath, verifyMediaLink } = await import("../api/premium-reels.js");

test("the Reel photograph is the FIRST listing photograph, banner included (website and legacy rule)", () => {
  const hero = { id: "h~mv2.png", kind: "listing_hero" };
  const gallery = { id: "g~mv2.jpeg", kind: "gallery" };
  assert.equal(primaryPhoto([hero, gallery]), hero);
  assert.equal(primaryPhoto([gallery, hero]), gallery);
  assert.equal(primaryPhoto([]), null);
});

test("premium automation needs both the premium renderer and the recorded approval; legacy by default", () => {
  assert.equal(DEFAULT_BUFFER_AUTOMATION_CONFIG.rent2buyReelRenderer, "legacy");
  assert.equal(DEFAULT_BUFFER_AUTOMATION_CONFIG.rent2buyPremiumApproved, false);
  assert.deepEqual(premiumAutomationGate(normalizeBufferAutomationConfig({})), { premium: false, reason: "legacy_selected" });
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ rent2buyReelRenderer: "premium" })).reason, "activation_not_approved");
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ rent2buyReelRenderer: "premium", rent2buyPremiumApproved: "true" })).premium, false);
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ rent2buyReelRenderer: "premium", rent2buyPremiumApproved: true })).premium, true);
  assert.equal(normalizeBufferAutomationConfig({ rent2buyReelRenderer: "something" }).rent2buyReelRenderer, "legacy");
});

test("VFC premium automation has its own renderer switch and approval; legacy by default", () => {
  assert.equal(DEFAULT_BUFFER_AUTOMATION_CONFIG.vanFinanceReelRenderer, "legacy");
  assert.equal(DEFAULT_BUFFER_AUTOMATION_CONFIG.vanFinancePremiumApproved, false);
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({}), "vanfinance").reason, "legacy_selected");
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ vanFinanceReelRenderer: "premium" }), "vanfinance").reason, "activation_not_approved");
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ vanFinanceReelRenderer: "premium", vanFinancePremiumApproved: true }), "vanfinance").premium, true);
  // the brands never unlock each other
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ rent2buyReelRenderer: "premium", rent2buyPremiumApproved: true }), "vanfinance").premium, false);
  assert.equal(premiumAutomationGate(normalizeBufferAutomationConfig({ vanFinanceReelRenderer: "premium", vanFinancePremiumApproved: true })).premium, false);
});

test("ready Reels follow the worker's rotation, cooldown exclusions and age limit", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const job = (registration, hoursAgo, extra = {}) => ({ origin: "automation", status: "ready", registration, output: { blobUrl: "x" }, finishedAt: new Date(now - hoursAgo * 3600000).toISOString(), ...extra });
  const jobs = [job("AA11AAA", 1), job("BB22BBB", 2), job("CC33CCC", 1), job("DD44DDD", (READY_MAX_AGE_MS / 3600000) + 1), job("EE55EEE", 1, { origin: "manual" }), job("FF66FFF", 1, { status: "scheduled" })];
  const usable = usableReadyJobs(jobs, { candidates: ["BB22BBB", "AA11AAA", "DD44DDD", "EE55EEE", "FF66FFF"], excluded: ["AA11AAA"], now });
  assert.deepEqual(usable.map((item) => item.registration), ["BB22BBB"]);
});

test("Buffer reconciliation: sent → published, error → failed, soon → re-check, old → removed", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const sched = (id, dueOffsetMin) => ({ origin: "automation", status: "scheduled", jobId: id, registration: id, output: { blobUrl: "x" }, handoff: { bufferPostId: `p-${id}`, dueAt: new Date(now + dueOffsetMin * 60000).toISOString() } });
  const jobs = [
    sched("SENT", -30), sched("ERR", -10), sched("SOON", 60), sched("LATER", 600), sched("OLD", -(HANDOFF_LINK_GRACE_MS / 60000) - 5),
    { origin: "automation", status: "published", jobId: "PUB", output: { blobUrl: "x" }, publishedAt: new Date(now - PUBLISHED_KEEP_MS - 1).toISOString() },
    { origin: "automation", status: "published", jobId: "PUBNEW", output: { blobUrl: "x" }, publishedAt: new Date(now - 3600000).toISOString() },
    { origin: "manual", status: "ready", jobId: "MANUAL", output: { blobUrl: "x" } },
  ];
  const posts = [
    { id: "p-SENT", status: "sent" }, { id: "p-ERR", status: "error" }, { id: "p-SOON", status: "scheduled" }, { id: "p-LATER", status: "scheduled" },
  ];
  const plan = classifyScheduledJobs(jobs, posts, now);
  assert.deepEqual(plan.published.map((x) => x.job.jobId), ["SENT"]);
  assert.deepEqual(plan.failed.map((x) => x.job.jobId), ["ERR"]);
  assert.deepEqual(plan.recheck.map((x) => x.job.jobId), ["SOON"]);
  assert.deepEqual(plan.expire.map((x) => x.jobId), ["OLD"]);
  assert.deepEqual(plan.purge.map((x) => x.jobId), ["PUB"]);
});

test("health counts", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const at = new Date(now - 3600000).toISOString();
  const stats = automationStats([
    { origin: "automation", status: "ready", at, output: { blobUrl: "x", sizeBytes: 18e6 }, processingMs: 60000 },
    { origin: "automation", status: "failed", at },
    { origin: "automation", status: "needs_review", at },
    { origin: "automation", status: "scheduled", at, output: { blobUrl: "x", sizeBytes: 18e6 }, processingMs: 50000 },
    { origin: "manual", status: "ready", at, output: { blobUrl: "x", sizeBytes: 18e6 } },
  ], now);
  assert.equal(stats.ready, 1);
  assert.equal(stats.scheduled, 1);
  assert.equal(stats.failed24h, 1);
  assert.equal(stats.needsReview, 1);
  assert.equal(stats.averageRenderSeconds, 55);
  assert.equal(stats.storedMegabytes, 54);
});

test("Buffer handoff links: path-style .mp4, valid until after the slot, not forgeable from workspace links", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const dueAt = new Date(now + 2 * 3600000).toISOString();
  const path = signedHandoffPath("20261208-ab12cde-abc", dueAt, { now });
  const m = path.match(/^\/api\/premium-reels\/media\/([^/]+)\/(\d+)\/([^/]+)\/reel\.mp4$/);
  assert.ok(m, path);
  const query = { jobId: m[1], exp: m[2], sig: m[3], handoff: "1" };
  assert.deepEqual(verifyMediaLink(query, now), { jobId: m[1], download: false, handoff: true });
  assert.equal(Number(m[2]) * 1000, Date.parse(dueAt) + HANDOFF_LINK_GRACE_MS);
  assert.equal(verifyMediaLink({ ...query, sig: m[3].slice(0, -2) + "xx" }, now), null);
  assert.equal(verifyMediaLink(query, Date.parse(dueAt) + HANDOFF_LINK_GRACE_MS + 1000), null);
  // a 2-hour workspace link's signature does not work as a handoff link
  const ws = new URL(`https://x${signedMediaPath(m[1], { now })}`).searchParams;
  assert.equal(verifyMediaLink({ jobId: m[1], exp: ws.get("exp"), sig: ws.get("sig"), handoff: "1" }, now), null);
  // and a handoff signature cannot be used as a workspace link
  assert.equal(verifyMediaLink({ jobId: m[1], exp: m[2], sig: m[3] }, now), null);
});

test("VFC: every Reel slot uses the engine when approved; legacy is the emergency fallback only", () => {
  const worker = readFileSync(new URL("../api/buffer-facebook-automation-worker.js", import.meta.url), "utf8");
  const start = worker.indexOf("async function createNextReel(");
  const body = worker.slice(start, worker.indexOf("\nasync function ", start + 10));
  const gate = body.indexOf("premiumAutomationGate(automationConfig, premiumBrand).premium");
  const fallback = body.indexOf("using the legacy generator");
  assert.ok(gate > 0 && fallback > gate, "premium first, legacy after an engine failure");
  // no slot parity rule decides the renderer any more (the poor-credit check below the gate is the legacy fallback's own)
  assert.doesNotMatch(body.slice(0, gate), /isVanFinancePoorCreditReelSlot|premiumSlot/);
  assert.match(worker, /brand === "vanfinance"\s*\? buildPremiumVanFinanceReelCaption\(/);
});

test("VFC premium caption repeats the video's figures and disclosures; Buffer and Instagram still read it", () => {
  const premiumVehicle = { make: "Ford", model: "Transit Custom", derivative: "2.0 300 EcoBlue Limited Panel Van L2 H1", year: "2024/74", mileage: "45,000 miles", transmission: "Manual", fuel: "Diesel", retail: "£19,495", vat: "plus", monthly: "£410", example: { termMonths: 60, deposit: "£3,899", totalPayable: "£28,451.90" } };
  const caption = buildPremiumVanFinanceReelCaption({ premiumVehicle, registration: "CK74 XVB", title: "Ford Transit Custom" });
  assert.match(caption, /^DEPOSITS FROM £99 \| FREE UK DELIVERY\n/);
  assert.match(caption, /RETAIL PRICE: £19,495 \+ VAT\nFINANCE FROM: £410\/mo/);
  // the opening's own small print, word for word
  const t = PREMIUM_REEL_BRANDS.vanfinance.current;
  assert.equal(VFC_PREMIUM_REEL_APR, t.copy.apr);
  assert.equal(VFC_PREMIUM_REEL_SMALL_PRINT_TAIL, t.copy.smallPrintTail);
  assert.ok(caption.includes(`${t.copy.apr} Example: HP over 60 months, £3,899 deposit, total payable £28,451.90. ${t.copy.smallPrintTail}`));
  assert.match(caption, /FRN 673442/);
  assert.doesNotMatch(caption, /GOOD OR POOR CREDIT|declined elsewhere|200\+ vans|Finance the VAT/i, "no legacy hooks the video does not make");
  assert.ok(caption.endsWith("https://www.vanfinancecompany.co.uk/vans/ck74xvb"));
  assert.equal(extractBufferRegistration(caption), "CK74XVB", "rotation and mirror keys still find the van");
  const mirror = buildInstagramMirrorCaption(caption);
  assert.doesNotMatch(mirror, /https?:\/\//);
  assert.match(mirror, /VIEW THIS VAN & APPLY: VANFINANCECOMPANY\.CO\.UK$/);
  const noVat = buildPremiumVanFinanceReelCaption({ premiumVehicle: { ...premiumVehicle, retail: "£23,995", vat: "none" }, registration: "WP72PUV" });
  assert.match(noVat, /RETAIL PRICE: £23,995 \(No VAT\)/);
});

test("vercel.json routes handoff links to the engine before the API catch-all; crons unchanged", () => {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const index = config.rewrites.findIndex((rule) => rule.source === "/api/premium-reels/media/:jobId/:exp/:sig/:file");
  const catchAll = config.rewrites.findIndex((rule) => rule.source === "/api/(.*)" && rule.destination === "/api/$1");
  assert.ok(index >= 0 && index < catchAll);
  assert.match(config.rewrites[index].destination, /handoff=1/);
  assert.ok(!config.crons.some((cron) => cron.path.includes("premium")));
});
