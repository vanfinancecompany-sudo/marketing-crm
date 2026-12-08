import { timingSafeEqual } from "node:crypto";

export const BRANDS = {
  vanfinance: { name: "Van Finance Company", cta: "Explore van finance with Van Finance Company. Find us via the channel profile." },
  rent2buy: { name: "Rent2Buy Vans", cta: "Explore Rent2Buy Vans. Find us via the channel profile." },
};
export const READ_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
export const UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
export const MAX_MEDIA_BYTES = 96 * 1024 * 1024;
export const MIN_LEAD_MS = 5 * 60_000;
const HOUR = 60 * 60_000;
const API = "https://www.googleapis.com/youtube/v3";
const ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL = /^UC[A-Za-z0-9_-]{22}$/;
const REQUEST_TIMEOUT = 50_000;

export class ShortsError extends Error {
  constructor(message, disposition = "failed", dailyLimit = false) {
    super(message);
    this.disposition = disposition;
    this.dailyLimit = dailyLimit;
  }
}

export function secureMatch(actual, expected) {
  const left = Buffer.from(String(actual ?? ""));
  const right = Buffer.from(String(expected ?? ""));
  return right.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function publishingEnabled(env) {
  return env.VERCEL_ENV === "production" && env.YOUTUBE_SHORTS_PUBLISH_ENABLED === "true";
}

export function publishTime(schedule, occupied, now = Date.now()) {
  const interval = 15 * 60_000;
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" });
  const used = new Set(occupied.map((value) => Date.parse(value)));
  const start = Math.ceil((now + 45 * 60_000) / interval) * interval;
  for (let candidate = start; candidate <= now + 7 * 24 * HOUR; candidate += interval) {
    const hour = Number(clock.format(candidate));
    if (hour >= schedule.start_hour && hour < schedule.end_hour && !used.has(candidate)) {
      return new Date(candidate).toISOString();
    }
  }
  throw new ShortsError("The shared channel has no open publishing slot in the next seven days.", "retry");
}

export function usableAsset(job) {
  const output = job?.output;
  return ["ready", "scheduled", "published"].includes(job?.status) &&
    Boolean(output?.blobUrl && output?.pathname) &&
    Number.isInteger(output.sizeBytes) && output.sizeBytes > 0 && output.sizeBytes <= MAX_MEDIA_BYTES &&
    output.height >= output.width && output.width > 0 && output.durationSeconds > 0 && output.durationSeconds <= 180;
}

export function suggestedMetadata(job) {
  const brand = BRANDS[job.brand];
  const suffix = ` | ${brand.name}`;
  const vehicle = String(job.title || "Vehicle spotlight").replace(/[<>]/g, "").trim() || "Vehicle spotlight";
  return {
    title: [...vehicle].slice(0, 100 - suffix.length).join("") + suffix,
    description: `${[...vehicle].slice(0, 250).join("")}. ${brand.cta}`,
  };
}

async function provider(fetcher, url, options = {}) {
  try {
    return await fetcher(url, { ...options, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
  } catch {
    throw new ShortsError("YouTube request interrupted. The worker will reconcile before retrying.", "retry");
  }
}

async function requireOk(response, label) {
  if (response.ok) return;
  const json = await response.json().catch(() => null);
  const reason = json?.error?.errors?.[0]?.reason;
  const throttle = response.status === 429 || response.status >= 500 ||
    ["quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded", "uploadLimitExceeded"].includes(reason);
  const code = typeof reason === "string" && /^[A-Za-z]{1,40}$/.test(reason) ? ` ${reason}` : "";
  throw new ShortsError(`${label} failed (HTTP ${response.status}${code}).`, throttle ? "retry" : "failed",
    ["quotaExceeded", "dailyLimitExceeded", "uploadLimitExceeded"].includes(reason));
}

export async function verifyYouTube(env, fetcher = fetch) {
  const { YOUTUBE_OAUTH_CLIENT_ID, YOUTUBE_OAUTH_CLIENT_SECRET, YOUTUBE_OAUTH_REFRESH_TOKEN, YOUTUBE_CHANNEL_ID } = env;
  if (!YOUTUBE_OAUTH_CLIENT_ID || !YOUTUBE_OAUTH_CLIENT_SECRET || !YOUTUBE_OAUTH_REFRESH_TOKEN || !CHANNEL.test(YOUTUBE_CHANNEL_ID || "")) {
    throw new ShortsError("YouTube OAuth credentials or configured channel ID are missing.");
  }
  const grant = await provider(fetcher, "https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: YOUTUBE_OAUTH_CLIENT_ID,
      client_secret: YOUTUBE_OAUTH_CLIENT_SECRET,
      refresh_token: YOUTUBE_OAUTH_REFRESH_TOKEN,
    }),
  });
  await requireOk(grant, "Google OAuth refresh");
  const { access_token: token, scope } = await grant.json();
  const scopes = new Set(String(scope || "").split(/\s+/));
  if (!token || !scopes.has(READ_SCOPE) || !scopes.has(UPLOAD_SCOPE)) {
    throw new ShortsError("The refreshed Google grant must include YouTube read-only and upload scopes.");
  }
  const response = await provider(fetcher, `${API}/channels?part=snippet&mine=true&fields=items(id,snippet(title))`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await requireOk(response, "YouTube channel lookup");
  const { items } = await response.json();
  if (items?.length !== 1 || items[0].id !== YOUTUBE_CHANNEL_ID) {
    throw new ShortsError("The authenticated YouTube channel does not match the configured channel.");
  }
  return { token, id: YOUTUBE_CHANNEL_ID, name: items[0].snippet.title };
}

function uploadSession(value) {
  const url = URL.parse(value || "");
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port ||
      !["www.googleapis.com", "youtube.googleapis.com"].includes(url.hostname) ||
      url.pathname !== "/upload/youtube/v3/videos" || !url.searchParams.get("upload_id")) {
    throw new ShortsError("YouTube returned an unrecognised upload session.", "attention");
  }
  return url.href;
}

function rememberVideo(payload, expectedChannel) {
  if (!ID.test(payload?.id || "") || payload?.snippet?.channelId !== expectedChannel) {
    throw new ShortsError("Upload receipt did not identify a video on the expected channel.", "attention");
  }
  return { video_id: payload.id, status: "processing", session_url: null, last_error: null };
}

export async function uploadShort(job, auth, { persist, readAsset, fetcher = fetch, now = Date.now }) {
  const headers = { Authorization: `Bearer ${auth.token}` };
  const inTime = () => Date.parse(job.publish_at) - now() >= MIN_LEAD_MS;
  let session = job.session_url ? uploadSession(job.session_url) : null;
  let offset = 0;
  if (session) {
    const status = await provider(fetcher, session, {
      method: "PUT", headers: { ...headers, "Content-Length": "0", "Content-Range": `bytes */${job.asset_size}` },
    });
    if (status.ok) return rememberVideo(await status.json(), auth.id);
    if (status.status === 404 || status.status === 410) {
      throw new ShortsError("Upload session expired. Reconcile it in YouTube Studio before any replacement upload.", "attention");
    }
    if (status.status !== 308) await requireOk(status, "Upload status lookup");
    const range = status.headers.get("range");
    const uploaded = range?.match(/^bytes=0-(\d+)$/);
    if (range && !uploaded) throw new ShortsError("YouTube returned an invalid upload offset.", "attention");
    offset = uploaded ? Number(uploaded[1]) + 1 : 0;
    if (offset >= job.asset_size) throw new ShortsError("YouTube has all bytes but has not returned a video ID.", "retry");
  }
  // A 308 proves the prior session is incomplete. Leaving it idle cannot publish a second video.
  if (!inTime()) throw new ShortsError("The uncompleted upload was deferred to a fresh publishing slot.", "reschedule");
  const video = await readAsset(job);
  if (!inTime()) throw new ShortsError("The uncompleted upload was deferred to a fresh publishing slot.", "reschedule");
  if (!session) {
    const start = await provider(fetcher, `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "X-Upload-Content-Type": "video/mp4", "X-Upload-Content-Length": String(video.length) },
      body: JSON.stringify({
        snippet: { title: job.title, description: job.description },
        status: { privacyStatus: "private", publishAt: job.publish_at, selfDeclaredMadeForKids: job.made_for_kids, containsSyntheticMedia: job.contains_synthetic_media },
      }),
    });
    await requireOk(start, "Upload session creation");
    session = uploadSession(start.headers.get("location"));
    await persist({ session_url: session, status: "uploading" });
  }
  if (!inTime()) throw new ShortsError("The uncompleted upload was deferred to a fresh publishing slot.", "reschedule");
  const part = video.subarray(offset);
  const response = await provider(fetcher, session, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "video/mp4", "Content-Length": String(part.length), "Content-Range": `bytes ${offset}-${video.length - 1}/${video.length}` },
    body: part,
  });
  if (response.status === 308) throw new ShortsError("YouTube is still receiving the upload.", "retry");
  await requireOk(response, "Video upload");
  return rememberVideo(await response.json(), auth.id);
}

export async function confirmShort(job, auth, fetcher = fetch) {
  const response = await provider(fetcher, `${API}/videos?part=snippet,status,processingDetails&id=${encodeURIComponent(job.video_id)}`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  await requireOk(response, "YouTube delivery lookup");
  const { items } = await response.json();
  const video = items?.[0];
  if (video?.id !== job.video_id || video?.snippet?.channelId !== auth.id) {
    throw new ShortsError("The uploaded video is missing or belongs to another channel.", "attention");
  }
  const status = video.status;
  const processing = video.processingDetails?.processingStatus;
  if (["failed", "rejected", "deleted"].includes(status?.uploadStatus) || ["failed", "terminated"].includes(processing)) {
    throw new ShortsError("YouTube rejected the video or failed to process it.");
  }
  if (processing === "succeeded" || status?.uploadStatus === "processed") {
    if (status.privacyStatus === "public") {
      const publishedAt = Date.parse(video.snippet.publishedAt);
      if (!Number.isFinite(publishedAt) || publishedAt > Date.now()) {
        throw new ShortsError("YouTube has not returned a valid public publication time.", "retry");
      }
      return { status: "published", published_at: new Date(publishedAt).toISOString() };
    }
    if (status.privacyStatus === "private" && Date.parse(status.publishAt) === Date.parse(job.publish_at)) return { status: "scheduled" };
    throw new ShortsError("YouTube visibility or publish time differs from the approved schedule.", "attention");
  }
  return { status: "processing" };
}
