import { BlobPreconditionFailedError } from "@vercel/blob";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { layoutLine, pathData } from "../lib/premiumReels/text.js";
import { createRent2BuyIntro, fitPhoto, INTRO_FRAMES } from "../lib/premiumReels/rent2buyIntro.js";
import { financeExampleFromVanPage, galleryFromVanPage, isAllowedPhotoUrl, parseVehicleTitle, priceFingerprint, sizeLabelFor, vanFinanceFingerprint, vatTreatment } from "../lib/premiumReels/stock.js";
import { createVanFinanceIntro, fitVfcPhoto, VFC_INTRO_FRAMES } from "../lib/premiumReels/vanfinanceIntro.js";
import { normaliseVanFinanceVehicle } from "../lib/premiumReels/layouts.js";
import { createLedger, dedupeKey, KEEP_RENDERS_PER_BRAND, namespaceFor, premiumReelsEnvironment } from "../lib/premiumReels/ledger.js";
import { PREMIUM_REEL_BRANDS, PREMIUM_REEL_SOURCE, renderableTemplate, templateSummaries } from "../lib/premiumReels/templates.js";
import { imageSize } from "../lib/premiumReels/media.js";
import { MATCHED_X264_ARGS, vehicleForTemplate } from "../lib/premiumReels/pipeline.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("glyph paths never contain NaN (opentype exponent rounding bug)", () => {
  for (const weight of [400, 600, 700, 800]) {
    const line = layoutLine("Monthly rental from £1,530 + VAT · 0123456789", { weight, size: 37, tabular: true, letterSpacingEm: 0.2, uppercase: true });
    assert.doesNotMatch(line.d, /NaN|Infinity|e-/);
    assert.ok(line.width > 100);
  }
  assert.equal(pathData([{ type: "M", x: 1e-7, y: -0 }, { type: "Z" }]), "M0 0Z");
});

test("photo is always contain-fitted: whole image, never larger than the slot", () => {
  for (const aspect of [4 / 3, 1448 / 1086, 16 / 9, 1, 3 / 4, 2.4]) {
    const box = fitPhoto(aspect);
    assert.ok(Math.abs(box.width / box.height - aspect) < 1e-9, "aspect preserved");
    assert.ok(box.width <= 1040 + 1e-9 && box.height <= 664 + 1e-9, "fits the slot");
    assert.ok(box.width * 1.025 <= 1080 && box.height * 1.025 <= 684, "push never crops");
  }
});

test("opening frames render the vehicle's prices with VAT and end on the master's first frame", () => {
  const vehicle = { make: "Mercedes-Benz", sizeLabel: "Small van", model: "Citan", derivative: "1.5 110 CDI Progressive Panel Van L1", year: "2023/23", mileage: "60,000 miles", transmission: "Manual", fuel: "Diesel", monthlyExVat: 415, initialExVat: 1530, termMonths: 36 };
  const images = { photo: { href: "data:photo", aspect: 4 / 3 }, logo: "data:logo", hook: "data:hook", photoShadow: { href: "data:ps", pad: 140 }, slabShadow: { href: "data:ss", pad: 100 } };
  const intro = createRent2BuyIntro({ vehicle, copy: PREMIUM_REEL_BRANDS.rent2buy.current.copy, images });
  assert.equal(intro.frames, INTRO_FRAMES);
  const first = intro.svgAt(0);
  assert.match(first, /data:photo/);
  assert.match(first, /preserveAspectRatio="xMidYMid meet"/);
  const last = intro.svgAt(INTRO_FRAMES - 1);
  assert.match(last, /data:hook/);
  assert.doesNotMatch(last, /data:photo/);
  assert.equal(intro.grainOpacityAt(INTRO_FRAMES - 1), 0);
  assert.ok(intro.grainOpacityAt(0) > 0.05);
});

test("vehicle input rejects missing or non-positive prices", () => {
  assert.throws(() => vehicleForTemplate({ make: "Ford", model: "Transit", monthlyExVat: 0, initialExVat: 1000, termMonths: 36 }), /positive/);
  assert.throws(() => vehicleForTemplate({ make: "Ford", model: "Transit", initialExVat: 1000, termMonths: 36 }), /monthlyExVat/);
});

test("Rent2Buy titles split into make, model and a short derivative", () => {
  assert.deepEqual(parseVehicleTitle("Mercedes-Benz Citan 1.5 110 CDI Progressive Panel Van 5dr Diesel Manual L1 Euro 6 (s/s) (95 ps)"), { make: "Mercedes-Benz", model: "Citan", derivative: "1.5 110 CDI Progressive Panel Van L1" });
  assert.deepEqual(parseVehicleTitle("MAXUS Deliver 9 2.0 D20 Panel Van 5dr Diesel Manual FWD L3 H2 Euro 6 (s/s) (163 ps)"), { make: "Maxus", model: "Deliver 9", derivative: "2.0 D20 Panel Van FWD L3 H2" });
  assert.equal(parseVehicleTitle("Ford Transit Custom 2.0 EcoBlue 130ps Limited Van").model, "Transit Custom");
  assert.equal(sizeLabelFor("Small"), "Small van");
});

test("gallery comes from JSON-LD in order and marks PNG listing heroes", () => {
  const html = `<script type="application/ld+json">${JSON.stringify({ image: [
    "https://static.wixstatic.com/media/5ef4b7_aaaaaaaa~mv2.png/v1/fit/w_1066/x.png",
    "https://static.wixstatic.com/media/5ef4b7_bbbbbbbb~mv2.jpeg/v1/fit/w_1066/x.jpeg",
    "https://static.wixstatic.com/media/5ef4b7_bbbbbbbb~mv2.jpeg/v1/fit/w_320/x.jpeg",
  ] })}</script>`;
  const photos = galleryFromVanPage(html);
  assert.equal(photos.length, 2);
  assert.equal(photos[0].kind, "listing_hero");
  assert.equal(photos[1].kind, "gallery");
  assert.equal(photos[1].url, "https://static.wixstatic.com/media/5ef4b7_bbbbbbbb~mv2.jpeg");
});

test("only original gallery photographs on the Wix media host may be downloaded", () => {
  assert.ok(isAllowedPhotoUrl("https://static.wixstatic.com/media/5ef4b7_bbbbbbbb~mv2.jpeg"));
  assert.ok(!isAllowedPhotoUrl("https://evil.example/media/5ef4b7_bbbbbbbb~mv2.jpeg"));
  assert.ok(!isAllowedPhotoUrl("http://static.wixstatic.com/media/5ef4b7_bbbbbbbb~mv2.jpeg"));
  assert.ok(!isAllowedPhotoUrl("https://static.wixstatic.com/media/../../etc"));
});

test("image sizes are read from JPEG and PNG headers", () => {
  const png = readFileSync(path.join(ROOT, "assets/premium-reels/rent2buy-v1/logo.png"));
  assert.deepEqual(imageSize(png), { width: 500, height: 114, type: "png" });
  const jpeg = Buffer.from("ffd8ffe000104a46494600010100000100010000ffc0001108059805a003012200021101031101", "hex");
  assert.deepEqual(imageSize(Buffer.concat([jpeg, Buffer.alloc(32)])), { width: 1440, height: 1432, type: "jpeg" });
});

test("price fingerprint changes when price, term or availability changes", () => {
  const base = { registration: "KS23WGY", monthlyExVat: 415, initialExVat: 1530, termMonths: 36, available: true };
  const fp = priceFingerprint(base);
  assert.notEqual(fp, priceFingerprint({ ...base, monthlyExVat: 425 }));
  assert.notEqual(fp, priceFingerprint({ ...base, termMonths: 48 }));
  assert.notEqual(fp, priceFingerprint({ ...base, available: false, stockStatus: "reserved" }));
});

function fakeStore() {
  const blobs = new Map();
  const clock = Date.now();
  let sequence = 0;
  return {
    blobs,
    // ages every stored blob, as if `ms` had passed since it was written
    advance(ms) { for (const blob of blobs.values()) blob.uploadedAt = new Date(Date.parse(blob.uploadedAt) - ms).toISOString(); },
    accessUsed: new Set(),
    async put(pathname, body, options) {
      this.accessUsed.add(options.access);
      if (options.ifMatch && blobs.get(pathname)?.etag !== options.ifMatch) throw new BlobPreconditionFailedError();
      if (blobs.has(pathname) && !options.allowOverwrite) throw new Error("This blob already exists");
      const url = `https://blob.test/${pathname}`;
      blobs.set(pathname, { pathname, url, body: String(body), etag: String(++sequence), uploadedAt: new Date(clock).toISOString() });
      return { url, downloadUrl: `${url}?download=1`, pathname };
    },
    async list({ prefix }) {
      return { blobs: [...blobs.values()].filter((b) => b.pathname.startsWith(prefix)).map(({ body, ...meta }) => meta), hasMore: false };
    },
    async del(url) {
      for (const [key, value] of blobs) if (value.url === url) blobs.delete(key);
    },
    async get(url) {
      const blob = blobs.get(url) || [...blobs.values()].find((b) => b.url === url);
      return blob ? { statusCode: 200, stream: new Response(blob.body).body, blob: { size: blob.body.length, uploadedAt: blob.uploadedAt, etag: blob.etag } } : null;
    },
  };
}

test("ledger: immutable events, latest state wins, lock blocks duplicates and expires", async () => {
  const store = fakeStore();
  const ledger = createLedger(store, { environment: "preview" });
  const key = dedupeKey({ brand: "rent2buy", templateId: "rent2buy-v1", registration: "KS23WGY", photoId: "p1", fingerprint: "f" });
  assert.equal(key, dedupeKey({ brand: "rent2buy", templateId: "rent2buy-v1", registration: "KS23WGY", photoId: "p1", fingerprint: "f" }));
  assert.notEqual(key, dedupeKey({ brand: "rent2buy", templateId: "rent2buy-v1", registration: "KS23WGY", photoId: "p2", fingerprint: "f" }));

  assert.equal((await ledger.acquireLock(key, "job-a")).acquired, true);
  const second = await ledger.acquireLock(key, "job-b");
  assert.equal(second.acquired, false);
  assert.equal(second.heldBy, "job-a");
  store.advance(9 * 60 * 1000);
  const contenders = await Promise.all([ledger.acquireLock(key, "job-c"), ledger.acquireLock(key, "job-e")]);
  assert.equal(contenders.filter(({ acquired }) => acquired).length, 1, "only one contender replaces an abandoned lock");
  await ledger.releaseLock(key);
  assert.equal((await ledger.acquireLock(key, "job-d")).acquired, true);

  await ledger.writeEvent("20261207120000-ks23wgy-aaaa", 1, "rendering", { brand: "rent2buy", source: PREMIUM_REEL_SOURCE });
  await ledger.writeEvent("20261207120000-ks23wgy-aaaa", 2, "ready", { brand: "rent2buy", source: PREMIUM_REEL_SOURCE, output: { blobUrl: "https://blob.test/v.mp4" } });
  await assert.rejects(ledger.writeEvent("20261207120000-ks23wgy-aaaa", 2, "ready", {}), /exists/, "events are never overwritten");
  const jobs = await ledger.listJobs({ brand: "rent2buy" });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "ready");
  assert.deepEqual([...store.accessUsed], ["private"], "every file is written to the private store");
  assert.ok([...store.blobs.keys()].every((k) => k.startsWith("premium-reels/preview/")), "preview namespace only");
});

test("ledger: retention keeps the newest videos per brand", async () => {
  const store = fakeStore();
  const ledger = createLedger(store, { environment: "production" });
  for (let i = 0; i < KEEP_RENDERS_PER_BRAND + 3; i += 1) {
    const id = `202612071200${String(i).padStart(2, "0")}-reg-${i}`;
    await store.put(`${ledger.rendersPrefix}rent2buy/v/${id}.mp4`, "x", {});
    await ledger.writeEvent(id, 1, "ready", { brand: "rent2buy", output: { blobUrl: `https://blob.test/${ledger.rendersPrefix}rent2buy/v/${id}.mp4` } });
  }
  assert.equal(await ledger.enforceRetention("rent2buy"), 3);
  const videos = [...store.blobs.keys()].filter((k) => k.endsWith(".mp4"));
  assert.equal(videos.length, KEEP_RENDERS_PER_BRAND);
  assert.ok(!videos.some((k) => k.includes("20261207120000-reg-0")), "oldest removed");
});

test("ledger: preview and production jobs are fully separate (history, locks, retention)", async () => {
  assert.equal(premiumReelsEnvironment("production"), "production");
  assert.equal(premiumReelsEnvironment("preview"), "preview");
  assert.equal(premiumReelsEnvironment(""), "development");
  assert.equal(premiumReelsEnvironment("staging"), "development");
  assert.equal(namespaceFor("production"), "premium-reels/production/");
  assert.throws(() => namespaceFor("staging"));
  const store = fakeStore();
  const preview = createLedger(store, { environment: "preview" });
  const production = createLedger(store, { environment: "production" });
  const key = dedupeKey({ brand: "rent2buy", templateId: "rent2buy-v1", registration: "WR20NWF", photoId: "p3", fingerprint: "f" });
  assert.equal((await preview.acquireLock(key, "preview-job")).acquired, true);
  assert.equal((await production.acquireLock(key, "production-job")).acquired, true, "a preview lock never blocks production");
  for (let i = 0; i < KEEP_RENDERS_PER_BRAND + 2; i += 1) {
    const id = `2026120713${String(i).padStart(4, "0")}-wr20nwf-${i}`;
    await store.put(`${preview.rendersPrefix}rent2buy/v/${id}.mp4`, "x", {});
    await preview.writeEvent(id, 1, "ready", { brand: "rent2buy", output: { blobUrl: `https://blob.test/${preview.rendersPrefix}rent2buy/v/${id}.mp4` } });
  }
  await store.put(`${production.rendersPrefix}rent2buy/v/prod.mp4`, "x", {});
  await production.writeEvent("20261207150000-wr20nwf-prod", 1, "ready", { brand: "rent2buy", output: { blobUrl: `https://blob.test/${production.rendersPrefix}rent2buy/v/prod.mp4` } });
  assert.equal((await production.listJobs({ brand: "rent2buy" })).length, 1, "production history excludes preview jobs");
  assert.equal(await production.enforceRetention("rent2buy"), 0, "production retention never counts preview videos");
  assert.equal(await preview.enforceRetention("rent2buy"), 2);
  assert.ok(store.blobs.has(`${production.rendersPrefix}rent2buy/v/prod.mp4`), "preview retention never removes production videos");
});

test("media: videos are reachable only through signed, expiring, job-specific links", async () => {
  const previous = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = "test-key";
  try {
    const { signedMediaPath, verifyMediaLink, publicJob } = await import("../api/premium-reels.js");
    const now = Date.parse("2026-12-07T15:00:00Z");
    const query = (link) => Object.fromEntries(new URL(link, "https://crm.test").searchParams);
    const inline = query(signedMediaPath("job-1", { now }));
    assert.deepEqual(verifyMediaLink(inline, now), { jobId: "job-1", download: false });
    assert.equal(verifyMediaLink({ ...inline, jobId: "job-2" }, now), null, "bound to one job");
    assert.equal(verifyMediaLink({ ...inline, download: "1" }, now), null, "inline link cannot be reused as a download");
    assert.equal(verifyMediaLink({ ...inline, sig: inline.sig.replace(/.$/, inline.sig.endsWith("A") ? "B" : "A") }, now), null, "tampered");
    assert.equal(verifyMediaLink(inline, now + 3 * 60 * 60 * 1000), null, "expired after 2 hours");
    assert.equal(verifyMediaLink({ ...inline, exp: String(Math.floor(now / 1000) + 10 * 24 * 3600) }, now), null, "far-future expiry refused");
    const download = query(signedMediaPath("job-1", { download: true, now }));
    assert.deepEqual(verifyMediaLink(download, now), { jobId: "job-1", download: true });
    const shown = publicJob({ jobId: "job-1", status: "ready", output: { blobUrl: "https://store.private.blob.vercel-storage.com/x.mp4", sizeBytes: 1 } });
    assert.equal(shown.output.blobUrl, undefined, "Blob URL never sent to the browser");
    assert.match(shown.output.url, /^\/api\/premium-reels\?action=media&/);
    assert.equal(publicJob({ jobId: "j", status: "deleted", output: { blobUrl: null } }).output.url, null);
  } finally {
    if (previous === undefined) delete process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
    else process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = previous;
  }
});

test("templates: both brands renderable, neither publishable", () => {
  assert.equal(renderableTemplate("rent2buy").id, "rent2buy-v1");
  assert.equal(renderableTemplate("vanfinance").id, "vanfinance-v1");
  for (const summary of templateSummaries()) {
    assert.equal(summary.publishable, false);
    assert.ok(summary.publishBlockers.length > 0);
  }
  const vfc = templateSummaries().find((t) => t.brand === "vanfinance");
  assert.equal(vfc.ready, true);
  assert.equal(vfc.copy.apr, "9.9% Representative APR.", "approved commercial wording only");
  assert.ok(!vfc.publishBlockers.some((item) => /representative APR/i.test(item)), "9.9% APR confirmed by the owner");
  const t = PREMIUM_REEL_BRANDS.vanfinance.current;
  assert.equal(t.introFrames + t.masterFrames, t.totalFrames);
  assert.equal(t.totalFrames / t.fps, t.durationSeconds);
});

test("VFC opening: whole first photograph, contain fit, ends on the master's first frame", () => {
  for (const aspect of [4 / 3, 16 / 9, 1]) {
    const box = fitVfcPhoto(aspect);
    assert.ok(Math.abs(box.width / box.height - aspect) < 0.01, "aspect kept");
    assert.ok(box.width * 1.03 <= 1080, "pushed photo stays on screen");
  }
  const vehicle = normaliseVanFinanceVehicle({ make: "Ford", model: "Transit Custom", derivative: "2.0 EcoBlue 136 Trend", year: "2024", mileage: "18,000 miles", transmission: "Manual", fuel: "Diesel", retail: "£19,495", vat: "plus", monthly: "£410", example: { termMonths: 60, deposit: "£3,899", totalPayable: "£28,451.90" } });
  const images = { photo: { href: "data:photo", aspect: 4 / 3 }, hook: "data:hook", photoShadow: { href: "data:ps", pad: 140 }, slabShadow: { href: "data:ss", pad: 100 } };
  const intro = createVanFinanceIntro({ vehicle, copy: PREMIUM_REEL_BRANDS.vanfinance.current.copy, images });
  assert.equal(intro.frames, VFC_INTRO_FRAMES);
  const first = intro.svgAt(0);
  assert.match(first, /data:photo/);
  assert.match(first, /preserveAspectRatio="xMidYMid meet"/);
  assert.doesNotMatch(first, /NaN/);
  const last = intro.svgAt(VFC_INTRO_FRAMES - 1);
  assert.match(last, /data:hook/);
  assert.doesNotMatch(last, /data:photo/);
});

test("VFC vehicle input: website prices, VAT treatment and the page's finance example are all required", () => {
  const good = { make: "Ford", model: "Transit", retail: "£23,995", vat: "none", monthly: "£504", example: { termMonths: 60, deposit: "£0", totalPayable: "£30,220.41" } };
  assert.equal(normaliseVanFinanceVehicle(good).vat, "none");
  assert.throws(() => normaliseVanFinanceVehicle({ ...good, monthly: "" }), (e) => e.code === "vehicle_incomplete");
  assert.throws(() => normaliseVanFinanceVehicle({ ...good, retail: "23995" }), (e) => e.code === "vehicle_prices_invalid");
  assert.throws(() => normaliseVanFinanceVehicle({ ...good, example: null }), (e) => e.code === "finance_example_missing");
  assert.throws(() => normaliseVanFinanceVehicle({ ...good, vat: null }), (e) => e.code === "vat_unknown");
});

test("VFC website parsing: VAT labels and the calculator example", () => {
  assert.equal(vatTreatment("£19,495 +VAT", ""), "plus");
  assert.equal(vatTreatment("£23,995", "No VAT applicable"), "none");
  assert.equal(vatTreatment("£23,995", ""), null);
  const html = '<input type="radio" name="_R_abc_-term" value="48"><input type="radio" name="_R_abc_-term" checked="" value="60"><p>Your deposit</p><p>£3,899</p><p>Total amount payable incl. deposit</p><p>£28,451.90</p>';
  assert.deepEqual(financeExampleFromVanPage(html), { termMonths: 60, deposit: "£3,899", totalPayable: "£28,451.90" });
  assert.equal(financeExampleFromVanPage("<p>No calculator</p>"), null);
  const v = { registration: "CK74XVB", retail: "£19,495", vat: "plus", monthly: "£410", example: { termMonths: 60, deposit: "£3,899", totalPayable: "£28,451.90" }, available: true };
  assert.notEqual(vanFinanceFingerprint(v), vanFinanceFingerprint({ ...v, monthly: "£399" }));
  assert.notEqual(vanFinanceFingerprint(v), vanFinanceFingerprint({ ...v, available: false, stockStatus: "reserved" }));
});

test("encoder settings stay matched to the master for the stream-copy join", () => {
  assert.deepEqual([...MATCHED_X264_ARGS], ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-x264-params", "colorprim=undef:transfer=undef:colormatrix=bt709:chromaloc=1:sar=1/1", "-video_track_timescale", "90000"]);
  const pipeline = readFileSync(path.join(ROOT, "lib/premiumReels/pipeline.js"), "utf8");
  assert.match(pipeline, /out_color_matrix=bt601/);
  for (const name of ["master-video.mp4", "master-audio.flac", "intro-audio.flac", "master-frame0.png", "logo.png"]) {
    assert.ok(readdirSync(path.join(ROOT, "assets/premium-reels/rent2buy-v1")).includes(name), name);
  }
});

test("isolation: only the automation bridge reads Buffer settings; the engine never posts or writes batch/activity records", () => {
  // automationApi.js (renderer switch, channel check) and health.js (renderer state) read the Buffer
  // automation settings; Buffer posts are created and withdrawn only by the existing worker.
  const BRIDGE = new Set(["lib/premiumReels/automationApi.js", "lib/premiumReels/health.js"]);
  const files = [...readdirSync(path.join(ROOT, "lib/premiumReels")).map((f) => `lib/premiumReels/${f}`), "api/premium-reels.js", "pages/PremiumVehicleReelsPage.jsx"];
  for (const file of files) {
    const source = readFileSync(path.join(ROOT, file), "utf8");
    assert.doesNotMatch(source, /graph\.facebook|youtube_daily_batch|marketing_daily_activity_events|BUFFER_CREATE_POST|createPost\(|deletePost\(/i, file);
    if (!BRIDGE.has(file)) assert.doesNotMatch(source, /buffer(Publishing|Automation|OAuth)|BUFFER_API|api\.buffer\.com/i, file);
  }
  const vercel = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  assert.ok(!vercel.crons.some((cron) => /premium/i.test(cron.path)), "no premium cron");
  assert.equal(vercel.functions["api/premium-reels.js"].includeFiles, "assets/premium-reels/**");
  const ledgerSource = readFileSync(path.join(ROOT, "lib/premiumReels/ledger.js"), "utf8");
  assert.match(ledgerSource, /PREMIUM_REELS_BLOB_READ_WRITE_TOKEN/);
  assert.doesNotMatch(ledgerSource, /process\.env\.BLOB_(READ_WRITE_TOKEN|STORE_ID)/, "never uses the CRM's shared Blob store");
  assert.doesNotMatch(ledgerSource, /access: "public"/);
});

test("API refuses without the access key and has publishing switched off", async () => {
  const { default: handler } = await import("../api/premium-reels.js");
  const previous = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = "test-key";
  const call = async (request) => {
    const res = { statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ headers: {}, query: {}, method: "GET", ...request }, res);
    return res;
  };
  try {
    assert.equal((await call({ query: { action: "templates" } })).statusCode, 401);
    const publish = await call({ method: "POST", headers: { "x-marketing-customer-database-key": "test-key" }, body: { action: "publish" } });
    assert.equal(publish.statusCode, 403);
    assert.equal(publish.body.code, "publishing_disabled");
    const templates = await call({ headers: { "x-marketing-customer-database-key": "test-key" }, query: { action: "templates" } });
    assert.equal(templates.statusCode, 200);
    assert.equal(templates.body.templates.length, 2);
    const forged = await call({ query: { action: "media", jobId: "job-1", exp: String(Math.floor(Date.now() / 1000) + 60), sig: "forged" } });
    assert.equal(forged.statusCode, 403, "media needs a valid signed link");
  } finally {
    if (previous === undefined) delete process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
    else process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = previous;
  }
});

test("resource probe parses /proc values and confirms temp cleanup", async () => {
  const { parseChildCpuMs, parseUsedMemoryMb, checkTempCleanup, startResourceProbe } = await import("../lib/premiumReels/resources.js");
  const stat = "123 (node (worker)) S 1 2 3 4 5 6 7 8 9 10 500 60 250 30 20 0 1";
  assert.equal(parseChildCpuMs(stat), 2800);
  assert.equal(parseUsedMemoryMb("MemTotal:       3081216 kB\nMemFree: 1 kB\nMemAvailable:   2056192 kB\n"), 1001);
  assert.equal(parseChildCpuMs(null), null);
  const probe = await startResourceProbe();
  const usage = await probe.finish();
  assert.ok(usage.wallMs >= 0 && usage.processCpuMs >= 0 && usage.vcpus >= 1);
  const os = await import("node:os");
  const path = await import("node:path");
  const fs = await import("node:fs/promises");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "probe-test-"));
  const work = path.join(root, "premium-reel-x");
  await fs.mkdir(work);
  assert.deepEqual((await checkTempCleanup(work, root)).workDirRemoved, false);
  await fs.rm(work, { recursive: true });
  const after = await checkTempCleanup(work, root);
  assert.equal(after.workDirRemoved, true);
  assert.equal(after.leftoverWorkDirs, 0);
  await fs.rm(root, { recursive: true });
});

test("brand templates resolve their opening layout; VFC is renderable but not publishable", async () => {
  const { introLayoutFor, INTRO_LAYOUTS } = await import("../lib/premiumReels/layouts.js");
  const r2b = PREMIUM_REEL_BRANDS.rent2buy.current;
  const layout = introLayoutFor(r2b);
  assert.equal(layout.id, "rent2buy-v1");
  assert.equal(layout.frames, r2b.introFrames);
  assert.equal(r2b.liveSource, "rent2buy-website");
  for (const entry of Object.values(PREMIUM_REEL_BRANDS)) {
    for (const template of Object.values(entry.versions)) assert.ok(INTRO_LAYOUTS[template.layout], `${template.id} names a layout that exists`);
  }
  const vfc = PREMIUM_REEL_BRANDS.vanfinance.current;
  assert.equal(introLayoutFor(vfc).id, "vanfinance-v1");
  assert.equal(introLayoutFor(vfc).frames, vfc.introFrames);
  assert.equal(vfc.liveSource, "vanfinance-website");
  assert.equal(vfc.publishable, false);
  assert.throws(() => introLayoutFor({ ...r2b, introFrames: 100 }), (error) => error.code === "template_mismatch");
});

test("Buffer handoff media: HEAD probe and Range reads are answered, not refused", async () => {
  const { default: handler, parseByteRange, sendMedia } = await import("../api/premium-reels.js");
  const { Readable } = await import("node:stream");
  const video = Buffer.from("0123456789abcdefghij"); // 20 bytes
  const opened = [];
  // Fake private-Blob reader: honours one Range like the store does (206 + content-range).
  const open = async (range) => {
    opened.push(range);
    let body = video;
    const headers = new Headers();
    if (range) {
      const [, a, b] = /bytes=(\d*)-(\d*)/.exec(range);
      const start = a === "" ? video.length - Number(b) : Number(a);
      const end = a === "" || b === "" ? video.length - 1 : Math.min(Number(b), video.length - 1);
      if (start >= video.length) throw new Error("Failed to fetch blob: 416 Range Not Satisfiable");
      body = video.subarray(start, end + 1);
      headers.set("content-range", `bytes ${start}-${end}/${video.length}`);
    }
    let cancelled = false;
    const stream = Readable.toWeb(Readable.from([body]));
    const originalCancel = stream.cancel.bind(stream);
    stream.cancel = async () => { cancelled = true; return originalCancel(); };
    return { statusCode: 200, stream, headers, blob: { size: body.length }, wasCancelled: () => cancelled };
  };
  const { Writable } = await import("node:stream");
  const makeRes = () => {
    const chunks = [];
    const res = new Writable({ write(chunk, _enc, done) { chunks.push(chunk); done(); } });
    Object.assign(res, { statusCode: 0, headers: {}, body: null,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; this.end(); return this; }, text: () => Buffer.concat(chunks).toString() });
    return res;
  };

  // HEAD: headers only, full size, the store stream is cancelled rather than downloaded.
  const head = makeRes();
  await sendMedia({ method: "HEAD", headers: {} }, head, { open, filename: "AB12CDE.mp4" });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers["content-type"], "video/mp4");
  assert.equal(head.headers["content-length"], "20");
  assert.equal(head.headers["accept-ranges"], "bytes");
  assert.equal(head.text(), "");
  assert.equal(opened.at(-1), "bytes=0-0");

  // Plain GET: whole file.
  const full = makeRes();
  await sendMedia({ method: "GET", headers: {} }, full, { open, filename: "AB12CDE.mp4" });
  assert.equal(full.statusCode, 200);
  assert.equal(full.text(), video.toString());
  assert.equal(full.headers["content-length"], "20");

  // Range GET: 206 with Content-Range, as video fetchers use to find the moov atom.
  const part = makeRes();
  await sendMedia({ method: "GET", headers: { range: "bytes=5-9" } }, part, { open, filename: "AB12CDE.mp4" });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers["content-range"], "bytes 5-9/20");
  assert.equal(part.headers["content-length"], "5");
  assert.equal(part.text(), "56789");

  const tail = makeRes();
  await sendMedia({ method: "GET", headers: { range: "bytes=-4" } }, tail, { open, filename: "AB12CDE.mp4" });
  assert.equal(tail.statusCode, 206);
  assert.equal(tail.text(), "ghij");

  const beyond = makeRes();
  await sendMedia({ method: "GET", headers: { range: "bytes=50-" } }, beyond, { open, filename: "AB12CDE.mp4" });
  assert.equal(beyond.statusCode, 416);

  // Malformed or multi-part ranges fall back to the whole file.
  assert.equal(parseByteRange("bytes=0-1,5-6"), null);
  assert.equal(parseByteRange("bytes=9-3"), null);
  assert.equal(parseByteRange("items=0-1"), null);
  assert.equal(parseByteRange(" bytes=0- "), "bytes=0-");

  // HEAD on the signed handoff route reaches the media check (403 for a forged link), not the access-key wall (401).
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  const previousKey = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
  process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = "test-key";
  try {
    await handler({ method: "HEAD", headers: {}, query: { action: "media", handoff: "1", jobId: "job-1", exp: String(Math.floor(Date.now() / 1000) + 60), sig: "forged" } }, res);
  } finally {
    if (previousKey === undefined) delete process.env.MARKETING_CUSTOMER_DATABASE_API_KEY;
    else process.env.MARKETING_CUSTOMER_DATABASE_API_KEY = previousKey;
  }
  assert.equal(res.statusCode, 403);
});

test("photographs from 960 px wide are accepted for both brands", async () => {
  const { brandTemplate } = await import("../lib/premiumReels/templates.js");
  for (const brand of ["rent2buy", "vanfinance"]) assert.equal(brandTemplate(brand).current.minimumPhotoWidth, 960, brand);
});
