import assert from "node:assert/strict";
import test from "node:test";
import { confirmShort, publishingEnabled, publishTime, READ_SCOPE, suggestedMetadata, UPLOAD_SCOPE, uploadShort, verifyYouTube } from "../lib/youtubeShorts.js";
import { mirrorCandidate, mp4Bytes, newMirrorJob, publishedCandidates, validateUploadStock } from "../lib/youtubeShortsStore.js";

const id = "UCoKzb708QIVPLO33HzUSA2A";
const auth = { id, token: "mock-access-token" };
const videoId = "aBcD4fGhI-j";
const video = { id: videoId, snippet: { channelId: id } };
const env = {
  YOUTUBE_OAUTH_CLIENT_ID: "mock-client", YOUTUBE_OAUTH_CLIENT_SECRET: "mock-secret",
  YOUTUBE_OAUTH_REFRESH_TOKEN: "mock-refresh", YOUTUBE_CHANNEL_ID: id,
};
const now = () => Date.parse("2026-12-08T10:00:00Z");
const session = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=mock";
const job = { publish_at: "2026-12-08T11:00:00Z", asset_size: 16, title: "Title", description: "Description" };
const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp"), Buffer.alloc(8)]);

test("a generated mirror job preserves the source publication timestamp", () => {
  const publishedAt = "2026-12-08T08:30:00Z";
  const record = newMirrorJob({ brand: "rent2buy", jobId: "source", publishedAt,
    output: { pathname: "renders/source.mp4", sizeBytes: 16 } }, id, false);
  assert.equal(record.source_published_at, publishedAt);
  assert.equal(record.reel_id, "source");
});

test("only explicit CRM Production activation can enable the worker", () => {
  assert.equal(publishingEnabled({ VERCEL_ENV: "production" }), false);
  assert.equal(publishingEnabled({ VERCEL_ENV: "preview", YOUTUBE_SHORTS_PUBLISH_ENABLED: "true" }), false);
  assert.equal(publishingEnabled({ VERCEL_ENV: "production", YOUTUBE_SHORTS_PUBLISH_ENABLED: "true" }), true);
});

test("offline verification checks both scopes and the pinned channel with a read-only request", async () => {
  let channel = id;
  let scope = READ_SCOPE + " " + UPLOAD_SCOPE;
  const fetcher = async (url, options) => {
    if (url.endsWith("/token")) {
      assert.equal(options.body.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "mock", scope });
    }
    assert.match(url, /channels\?part=snippet&mine=true/);
    assert.equal(options.method, undefined);
    return Response.json({ items: [{ id: channel, snippet: { title: "VAN FINANCE COMPANY" } }] });
  };
  assert.equal((await verifyYouTube(env, fetcher)).id, id);
  channel = "UC0000000000000000000000";
  await assert.rejects(verifyYouTube(env, fetcher), /does not match/);
  scope = READ_SCOPE;
  await assert.rejects(verifyYouTube(env, fetcher), /must include/);
});

test("scoped approval mirrors existing selected videos and full future output, with no two-Reel ceiling", () => {
  const schedule = { enabled: true, approved_at: "2026-12-08T09:00:00Z", initial_reel_ids: ["selected"] };
  assert.equal(mirrorCandidate({ jobId: "selected", publishedAt: "2026-12-08T08:00:00Z" }, schedule), true);
  assert.equal(mirrorCandidate({ jobId: "unselected", publishedAt: "2026-12-08T08:00:00Z" }, schedule), false);
  const offered = Array.from({ length: 16 }, (_, index) => ({ jobId: String(index), publishedAt: "2026-12-08T10:00:00Z" }));
  assert.equal(offered.filter((reel) => mirrorCandidate(reel, schedule)).length, 16);
  assert.equal(mirrorCandidate(offered[0], { ...schedule, enabled: false }), false);
});

test("publishing slots stagger the shared channel and follow London daylight saving", () => {
  const schedule = { start_hour: 8, end_hour: 22 };
  const winter = Date.parse("2026-12-08T07:44Z");
  const summer = Date.parse("2027-06-08T06:44Z");
  assert.equal(publishTime(schedule, [], winter), "2026-12-08T08:00:00.000Z");
  assert.equal(publishTime(schedule, ["2026-12-08T08:00:00Z"], winter), null);
  assert.equal(publishTime(schedule, ["2026-12-08T08:00:00Z"], Date.parse("2026-12-08T07:55Z")), "2026-12-08T08:15:00.000Z");
  assert.equal(publishTime(schedule, [], summer), "2027-06-08T07:00:00.000Z");
  assert.equal(publishTime(schedule, [], Date.parse("2026-12-08T22:00Z")), null);
});

test("new upload persists its private scheduled session before sending source bytes", async () => {
  let durableSession = null;
  let validated = false;
  const result = await uploadShort(job, auth, {
    now, readAsset: async () => bytes, persist: async (fields) => { durableSession = fields.session_url; },
    validateAsset: async () => { validated = true; },
    fetcher: async (url, options) => {
      assert.equal(validated, true);
      if (options.method === "POST") {
        assert.match(url, /uploadType=resumable/);
        assert.deepEqual(JSON.parse(options.body).status.privacyStatus, "private");
        assert.equal(JSON.parse(options.body).status.publishAt, job.publish_at);
        return new Response(null, { status: 200, headers: { Location: session } });
      }
      assert.equal(url, durableSession);
      assert.equal(options.headers["Content-Range"], "bytes 0-15/16");
      assert.deepEqual(options.body, bytes);
      return Response.json(video);
    },
  });
  assert.equal(result.video_id, videoId);
  assert.equal(result.status, "processing");
});

test("retries probe the saved session and send only missing bytes or recover the receipt", async () => {
  let transfer = 0;
  const options = {
    now, readAsset: async () => bytes, persist: async () => assert.fail("Do not create a replacement session"),
    validateAsset: async () => {},
    fetcher: async (_, init) => {
      assert.equal(init.method, "PUT");
      if (init.headers["Content-Range"] === "bytes */16") {
        return new Response(null, { status: 308, headers: { Range: "bytes=0-7" } });
      }
      assert.equal(init.headers["Content-Range"], "bytes 8-15/16");
      transfer += init.body.length;
      return Response.json(video);
    },
  };
  await uploadShort({ ...job, session_url: session }, auth, options);
  assert.equal(transfer, 8);
  const recovered = await uploadShort({ ...job, session_url: session }, auth, {
    ...options, fetcher: async () => Response.json(video),
    validateAsset: async () => assert.fail("Receipt reconciliation must not upload again"),
  });
  assert.equal(recovered.video_id, videoId);
  await assert.rejects(uploadShort({ ...job, session_url: session }, auth, {
    ...options, fetcher: async () => new Response(null, { status: 404 }),
  }), { disposition: "attention" });
});

test("provider channel limits defer the queue and expired uncompleted uploads can safely be rescheduled", async () => {
  await assert.rejects(uploadShort(job, auth, {
    now, readAsset: async () => bytes,
    validateAsset: async () => {},
    fetcher: async () => Response.json({ error: { errors: [{ reason: "uploadLimitExceeded" }] } }, { status: 403 }),
  }), { dailyLimit: true, disposition: "retry" });
  await assert.rejects(uploadShort({ ...job, session_url: session }, auth, {
    now: () => Date.parse(job.publish_at),
    readAsset: async () => assert.fail("Never send bytes after the scheduled time"),
    fetcher: async () => new Response(null, { status: 308 }),
  }), { disposition: "reschedule" });
});

test("both upload paths halt on stale stock or changed pricing before sending media bytes", async () => {
  for (const brand of ["vanfinance", "rent2buy"]) {
    const source = {
      brand, status: "published", registration: "AB23CDE", priceFingerprint: "original",
      output: { pathname: "private/path.mp4" },
    };
    const ledger = { getJob: async () => source };
    const row = { ...job, brand, asset_key: source.output.pathname, reel_id: "source" };
    const check = (liveResult) => (queued) => validateUploadStock(null, ledger, queued, async (_, actualBrand, registration) => {
      assert.equal(actualBrand, brand);
      assert.equal(registration, source.registration);
      return liveResult;
    });
    await check({ renderable: true, fingerprint: "original" })(row);
    await assert.rejects(uploadShort(row, auth, {
      now, readAsset: async () => bytes, validateAsset: check({ renderable: true, fingerprint: "revised" }),
      fetcher: async () => assert.fail("A repriced Reel must not start a YouTube upload"),
    }), { disposition: "attention" });
    await assert.rejects(uploadShort({ ...row, session_url: session }, auth, {
      now, readAsset: async () => bytes, validateAsset: check({ renderable: false, fingerprint: "original" }),
      fetcher: async (_, options) => {
        assert.equal(options.headers["Content-Range"], "bytes */16");
        return new Response(null, { status: 308 });
      },
    }), { disposition: "attention" });
    await assert.rejects(validateUploadStock(null, ledger, row, async () => { throw Error("timeout"); }), { disposition: "retry" });
  }
});

test("discovery recovers unseen approvals beyond 72 hours, including expired media", async () => {
  const ids = ["20261201080000-ab23cde-", "20261202080000-ab23cde-"].map((id) => id + "a".repeat(32));
  const blobs = ids.map((id) => ({ pathname: `live/jobs/${id}/04-published.json`, uploadedAt: "2026-12-02T09:00Z" }));
  const ledger = {
    namespace: "live/",
    getJob: async (id) => {
      assert.equal(id, ids[1]);
      return { jobId: id, origin: "automation", brand: "rent2buy", status: "deleted",
        deletedReason: "published_retention", publishedAt: "2026-12-02T08:00Z" };
    },
  };
  const result = await publishedCandidates(ledger, Date.parse("2026-12-01T00:00Z"), {
    includeUnavailable: true, knownReelIds: async () => new Set([ids[0]]), listPage: async () => ({ blobs }),
  });
  assert.deepEqual(result.map((reel) => reel.deletedReason), ["published_retention"]);
});

test("delivery confirmation distinguishes private scheduling from public processing success", async () => {
  const item = { ...video, snippet: { ...video.snippet, publishedAt: "2026-11-01T09:00:00Z" }, status: { uploadStatus: "processed", privacyStatus: "private", publishAt: job.publish_at } };
  const fetcher = async () => Response.json({ items: [item] });
  assert.deepEqual(await confirmShort({ ...job, video_id: videoId }, auth, fetcher), { status: "scheduled" });
  item.status.privacyStatus = "public";
  assert.deepEqual(await confirmShort({ ...job, video_id: videoId }, auth, fetcher), {
    status: "published", published_at: "2026-11-01T09:00:00.000Z",
  });
  item.snippet.publishedAt = null;
  await assert.rejects(confirmShort({ ...job, video_id: videoId }, auth, fetcher), /valid public publication time/);
});

test("asset verification rejects missing bytes and metadata retains brand-specific CTAs", async () => {
  assert.deepEqual(await mp4Bytes([bytes.subarray(0, 7), bytes.subarray(7)], 16), bytes);
  await assert.rejects(mp4Bytes([bytes.subarray(0, 15)], 16), /truncated/);
  const long = suggestedMetadata({ brand: "vanfinance", title: "Vehicle ".repeat(30) });
  assert.ok(long.title.endsWith(" | Van Finance Company"));
  assert.match(suggestedMetadata({ brand: "rent2buy" }).description, /Explore Rent2Buy Vans/);
});
