import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ffmpegPath from "ffmpeg-static";
import { matchScore, resolvePrimaryPhoto, MATCH_MIN_SCORE } from "../lib/premiumReels/primaryPhoto.js";
import {
  automationStats,
  classifyScheduledJobs,
  HANDOFF_LINK_GRACE_MS,
  PUBLISHED_KEEP_MS,
  premiumAutomationGate,
  READY_MAX_AGE_MS,
  usableReadyJobs,
} from "../lib/premiumReels/automation.js";
import { DEFAULT_BUFFER_AUTOMATION_CONFIG, normalizeBufferAutomationConfig } from "../lib/bufferAutomation.js";

process.env.MARKETING_CUSTOMER_DATABASE_API_KEY ||= "test-access-key";
const { signedHandoffPath, signedMediaPath, verifyMediaLink } = await import("../api/premium-reels.js");

// A textured synthetic "photograph" and crops of it, to test the clean-original matcher.
function scene(width, height, seed) {
  // smoothed seeded noise: structured like a photograph, unrelated between seeds
  let state = (seed * 2654435761) >>> 0;
  const rand = () => (state = (state * 1664525 + 1013904223) >>> 0) / 4294967296;
  const raw = Array.from({ length: width * height }, () => rand() * 255);
  const pixels = Buffer.alloc(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let n = 0;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < height && xx >= 0 && xx < width) { sum += raw[yy * width + xx]; n += 1; }
        }
      }
      pixels[y * width + x] = Math.round(sum / n);
    }
  }
  return { width, height, pixels };
}
function crop(image, x0, y0, w, h) {
  const pixels = Buffer.alloc(w * h);
  for (let y = 0; y < h; y += 1) image.pixels.copy(pixels, y * w, (y0 + y) * image.width + x0, (y0 + y) * image.width + x0 + w);
  return { width: w, height: h, pixels };
}

test("the matcher finds the gallery photograph a listing hero was cropped from", () => {
  const original = scene(64, 48, 3);
  const other = scene(64, 48, 5);
  const hero = crop(original, 4, 2, 52, 36);
  const own = matchScore(hero, original);
  const wrong = matchScore(hero, other);
  assert.ok(own.score > 0.95, `own score ${own.score}`);
  assert.ok(wrong.score < MATCH_MIN_SCORE, `other score ${wrong.score}`);
});

test("a clean first photograph is used as is; no photographs means review, never a substitute", async () => {
  const first = { id: "a~mv2.jpeg", kind: "gallery", url: "https://static.wixstatic.com/media/a~mv2.jpeg" };
  const second = { id: "b~mv2.jpeg", kind: "gallery", url: "https://static.wixstatic.com/media/b~mv2.jpeg" };
  const fetchBuffer = () => { throw new Error("should not download"); };
  assert.equal((await resolvePrimaryPhoto([first, second], { fetchBuffer, ffmpegPath })).photo.id, first.id);
  assert.equal((await resolvePrimaryPhoto([], { fetchBuffer, ffmpegPath })).status, "needs_review");
  const hero = { id: "h~mv2.png", kind: "listing_hero", url: "https://static.wixstatic.com/media/h~mv2.png" };
  const onlyHero = await resolvePrimaryPhoto([hero], { fetchBuffer, ffmpegPath });
  assert.equal(onlyHero.status, "needs_review");
  assert.equal(onlyHero.photo, undefined);
});

test("an unmatched listing hero is flagged for review instead of using the second photograph", async () => {
  // Distinct synthetic images, decoded through the real ffmpeg as PGM.
  const images = new Map([["h", scene(160, 120, 2)], ["x", scene(160, 120, 7)], ["y", scene(160, 120, 11)]]);
  const toPgm = (img) => Buffer.concat([Buffer.from(`P5\n${img.width} ${img.height}\n255\n`), img.pixels]);
  const fetchBuffer = async (url) => toPgm(images.get(url.match(/media\/(\w)/)[1]));
  const photos = [
    { id: "h~mv2.png", kind: "listing_hero", url: "https://static.wixstatic.com/media/h~mv2.png" },
    { id: "x~mv2.jpeg", kind: "gallery", url: "https://static.wixstatic.com/media/x~mv2.jpeg" },
    { id: "y~mv2.jpeg", kind: "gallery", url: "https://static.wixstatic.com/media/y~mv2.jpeg" },
  ];
  const result = await resolvePrimaryPhoto(photos, { fetchBuffer, ffmpegPath });
  assert.equal(result.status, "needs_review");
  assert.equal(result.photo, undefined);

  images.set("y", scene(160, 120, 2)); // now the third photograph is the hero's original
  const matched = await resolvePrimaryPhoto(photos, { fetchBuffer, ffmpegPath });
  assert.equal(matched.status, "resolved");
  assert.equal(matched.photo.id, "y~mv2.jpeg");
  assert.equal(matched.method, "clean_original_of_listing_hero");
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

test("vercel.json routes handoff links to the engine before the API catch-all; crons unchanged", () => {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const index = config.rewrites.findIndex((rule) => rule.source === "/api/premium-reels/media/:jobId/:exp/:sig/:file");
  const catchAll = config.rewrites.findIndex((rule) => rule.source === "/api/(.*)" && rule.destination === "/api/$1");
  assert.ok(index >= 0 && index < catchAll);
  assert.match(config.rewrites[index].destination, /handoff=1/);
  assert.ok(!config.crons.some((cron) => cron.path.includes("premium")));
});
