import { createClient } from "@supabase/supabase-js";
import {
  bufferDormantPayload,
  isBufferScheduledRunDue,
  londonMinutesOfDay,
} from "../lib/bufferActiveWindow.js";
import { loadBufferAutomationConfig } from "../lib/bufferAutomationConfig.js";
import {
  bufferAutomationSlots,
  bufferPostDateKey,
  bufferPostMediaKind,
  chooseOldestFacebookCandidate,
  extractBufferRegistration,
  isBufferPostReserved,
  londonDateKeyForValue,
  londonLocalMinutesToUtcIso,
} from "../lib/bufferAutomation.js";
import {
  BUFFER_API_URL,
  BUFFER_AUTOMATION_POSTS_QUERY,
  BUFFER_CHANNELS_QUERY,
  BUFFER_CREATE_POST_MUTATION,
  BUFFER_FACEBOOK_CHANNELS,
  BUFFER_ORGANIZATION_ID,
  bufferDestinationForProduct,
  buildBufferCreatePostInput,
  parseBufferAutomationPostsPayload,
  parseBufferChannelsPayload,
  parseBufferCreatePostPayload,
  readableBufferError,
  selectVanFinanceGoogleBusinessChannel,
} from "../lib/bufferPublishing.js";
import {
  bufferDeferredPayload,
  guardedBufferGraphql,
  isBufferRateLimitCooldownError,
  loadBufferStatusSnapshot,
} from "../lib/bufferRuntimeGuard.js";
import {
  automatedReelFrameSpecs,
  isVanFinancePoorCreditReelSlot,
  automatedVehicleUrl,
  buildAutomatedFacebookCaption,
  buildAutomatedReelCaption,
  buildGoogleBusinessCaption,
  buildPremiumVanFinanceReelCaption,
} from "../lib/facebookAutomationContent.js";
import {
  mapFinanceVehicleRow,
  mapRentVehicleRow,
} from "../services/marketingVehicleContract.js";
import {
  DAILY_YOUTUBE_TEMPLATE_KEY,
  normalizeDailyYouTubeImageUrl,
} from "../lib/youtubeDailyBatch.js";
import { loadRent2BuyPhotoProvenanceMap } from "../lib/rent2BuyPhotoProvenance.js";
import { loadReviewedFacebookSecondaryImages } from "../lib/facebookApprovedImageFallback.js";
import { premiumAutomationGate } from "../lib/premiumReels/automation.js";

export const config = { maxDuration: 300 };

const ACCESS_HEADER = "x-marketing-customer-database-key";
const PRODUCTS = ["vanFinance", "rent2buy"];
const MIN_SCHEDULE_LEAD_MS = 10 * 60 * 1000;
const SAME_DAY_CATCHUP_STEP_MINUTES = 10;
const SAME_DAY_CATCHUP_LATEST_LOCAL_MINUTES = 23 * 60 + 40;
const REEL_COOLDOWN_MS = 48 * 60 * 60 * 1000;
const CHANNEL_QUEUE_LIMIT = 35;
const PUBLIC_PRODUCTION_ORIGIN = "https://marketing-crm-six.vercel.app";
const GOOGLE_BUSINESS_DAILY_TARGET = 10;
const GOOGLE_BUSINESS_FIRST_LOCAL_MINUTES = 8 * 60 + 30;
const GOOGLE_BUSINESS_SLOT_GAP_MINUTES = 75;
const GOOGLE_BUSINESS_PLAN = Object.freeze([
  "vanFinance",
  "rent2buy",
  "vanFinance",
  "rent2buy",
  "vanFinance",
  "rent2buy",
  "vanFinance",
  "rent2buy",
  "vanFinance",
  "rent2buy",
]);

const GOOGLE_BUSINESS_POSTS_QUERY = `
  query GetGoogleBusinessAutomationPosts($channelIds: [ChannelId!]!) {
    posts(
      first: 100
      input: {
        organizationId: "6a8720b714b19791c7f51e13"
        sort: [{ field: createdAt, direction: desc }]
        filter: {
          status: [draft, scheduled, sending, sent, error]
          channelIds: $channelIds
        }
      }
    ) {
      edges {
        node {
          id
          text
          status
          schedulingType
          createdAt
          dueAt
          sentAt
          channelId
          assets {
            id
            mimeType
            source
          }
        }
      }
    }
  }
`;

const FACEBOOK_IMAGE_FEEDS = Object.freeze({
  vanFinance: "https://www.vanfinancecompany.co.uk/_functions/marketingVanFinanceImages",
  rent2buy: "https://www.vanfinancecompany.co.uk/_functions/marketingRent2BuyImages",
});

function errorText(value, fallback = "Automation request failed.") {
  if (value instanceof Error) {
    if (typeof value.message === "string" && value.message.trim()) {
      return value.message.trim();
    }
    if (value.message && typeof value.message === "object") {
      return readableBufferError(value.message, fallback);
    }
  }
  return readableBufferError(value, fallback);
}

function authorize(request) {
  const cronSecret = String(process.env.CRON_SECRET || "");
  const marketingKey = String(process.env.MARKETING_CUSTOMER_DATABASE_API_KEY || "");
  const authorization = String(request.headers.authorization || "");
  const supplied = String(request.headers[ACCESS_HEADER] || "");
  return Boolean(
    (cronSecret && authorization === `Bearer ${cronSecret}`) ||
    (marketingKey && (supplied === marketingKey || authorization === `Bearer ${marketingKey}`)),
  );
}

function getSupabase() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Missing server Supabase environment variables.");
  }
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
}

function bufferToken() {
  const token = String(process.env.BUFFER_API_KEY || "").trim();
  if (!token) throw new Error("BUFFER_API_KEY is not configured on the server.");
  return token;
}

async function bufferGraphql(query, variables = undefined) {
  return guardedBufferGraphql({
    url: BUFFER_API_URL,
    token: bufferToken(),
    query,
    variables,
  });
}

const BUFFER_DELETE_POST_MUTATION = `
  mutation PremiumReelWithdrawPost($input: DeletePostInput!) {
    deletePost(input: $input) {
      ... on DeletePostSuccess { id }
      ... on MutationError { message }
    }
  }
`;

async function loadBufferPosts() {
  return parseBufferAutomationPostsPayload(await bufferGraphql(BUFFER_AUTOMATION_POSTS_QUERY));
}

async function loadBufferChannels() {
  return parseBufferChannelsPayload(
    await bufferGraphql(BUFFER_CHANNELS_QUERY, { organizationId: BUFFER_ORGANIZATION_ID }),
  );
}

async function resolveGoogleBusinessChannelForAutomation() {
  const snapshot = await loadBufferStatusSnapshot();
  const cached = snapshot?.google_business_channel;
  if (cached?.connected && cached?.id) {
    return {
      id: String(cached.id),
      name: String(cached.name || "Van Finance Company"),
      displayName: String(cached.name || "Van Finance Company"),
      service: "googlebusiness",
      isDisconnected: false,
      isLocked: false,
    };
  }

  const channels = await loadBufferChannels();
  return selectVanFinanceGoogleBusinessChannel(channels);
}

async function loadGoogleBusinessPosts(channelId) {
  return parseBufferAutomationPostsPayload(
    await bufferGraphql(GOOGLE_BUSINESS_POSTS_QUERY, { channelIds: [channelId] }),
  );
}

async function createBufferScheduledPost({
  destination,
  channelId,
  platform = "facebook",
  text,
  mediaUrl,
  mediaUrls = [],
  mediaKind,
  dueAt,
  linkUrl = "",
}) {
  const input = buildBufferCreatePostInput({
    destination,
    channelId,
    platform,
    text,
    mediaUrl,
    mediaUrls,
    mediaKind,
    draft: false,
    dueAt,
    linkUrl,
  });
  return parseBufferCreatePostPayload(
    await bufferGraphql(BUFFER_CREATE_POST_MUTATION, { input }),
  );
}

function channelForProduct(productKey) {
  return BUFFER_FACEBOOK_CHANNELS[bufferDestinationForProduct(productKey)];
}

function postsForProduct(posts, productKey) {
  const channelId = channelForProduct(productKey);
  return (posts || []).filter((post) => post?.channelId === channelId);
}

function liveOrReserved(post) {
  return String(post?.status || "").toLowerCase() !== "error";
}

function queuedCount(posts, productKey) {
  return postsForProduct(posts, productKey).filter(isBufferPostReserved).length;
}

function postDueIso(post) {
  const value = post?.dueAt || post?.sentAt || post?.createdAt;
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function nextFutureSlot({ posts, automationConfig, productKey, dateKey, mediaKind, now }) {
  const slots = bufferAutomationSlots(automationConfig, productKey, dateKey).filter(
    (slot) => slot.mediaKind === mediaKind,
  );
  const productPosts = postsForProduct(posts, productKey).filter(
    (post) => liveOrReserved(post) && bufferPostDateKey(post) === dateKey,
  );
  const existingPosts = productPosts.filter(
    (post) => bufferPostMediaKind(post) === mediaKind,
  );
  const existing = existingPosts.length;
  const missed = slots.filter((slot) => new Date(slot.dueAt).getTime() <= now + MIN_SCHEDULE_LEAD_MS).length;
  if (existing >= slots.length) return { slot: null, existing, missed, target: slots.length };

  const occupiedDueAt = new Set(productPosts.map(postDueIso).filter(Boolean));
  const regularSlot = slots.find(
    (candidate) =>
      new Date(candidate.dueAt).getTime() > now + MIN_SCHEDULE_LEAD_MS &&
      !occupiedDueAt.has(candidate.dueAt),
  ) || null;
  if (regularSlot) return { slot: regularSlot, existing, missed, target: slots.length };

  // A failed earlier render/API call should not force today's missing placement
  // into tomorrow. If Buffer still has queue room, create a short catch-up slot
  // later the same UK day, capped at 23:40 so Instagram's 10-minute mirror also
  // remains before midnight.
  if (missed > 0) {
    const leadMinutes = Math.ceil(MIN_SCHEDULE_LEAD_MS / 60000);
    let localMinutes = londonMinutesOfDay(new Date(now)) + leadMinutes;
    localMinutes = Math.ceil(localMinutes / SAME_DAY_CATCHUP_STEP_MINUTES) * SAME_DAY_CATCHUP_STEP_MINUTES;
    while (localMinutes <= SAME_DAY_CATCHUP_LATEST_LOCAL_MINUTES) {
      const dueAt = londonLocalMinutesToUtcIso(dateKey, localMinutes);
      if (!occupiedDueAt.has(dueAt)) {
        return {
          slot: {
            index: slots.length,
            productKey,
            mediaKind,
            localMinutes,
            localTime: `${String(Math.floor(localMinutes / 60)).padStart(2, "0")}:${String(localMinutes % 60).padStart(2, "0")}`,
            dueAt,
            key: `${productKey}:${dateKey}:catchup:${mediaKind}:${localMinutes}`,
            catchUp: true,
          },
          existing,
          missed,
          target: slots.length,
          catchUp: true,
        };
      }
      localMinutes += SAME_DAY_CATCHUP_STEP_MINUTES;
    }
  }

  return { slot: null, existing, missed, target: slots.length };
}

function normalizeReg(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function loadFacebookVehicleImages(productKey) {
  const url = FACEBOOK_IMAGE_FEEDS[productKey];
  if (!url) return new Map();

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`Image feed returned HTTP ${response.status}.`);
    }

    const payload = await response.json();
    const byRegistration = new Map();
    for (const item of Array.isArray(payload?.items) ? payload.items : []) {
      const registration = normalizeReg(item?.registration);
      if (!registration || byRegistration.has(registration)) continue;

      const seen = new Set();
      const images = (Array.isArray(item?.images) ? item.images : [])
        .map(normalizeDailyYouTubeImageUrl)
        .map((value) => String(value || "").trim())
        .filter((value) => /^https:\/\//i.test(value))
        .filter((value) => {
          if (seen.has(value)) return false;
          seen.add(value);
          return true;
        });

      if (images.length) byRegistration.set(registration, images);
    }
    return byRegistration;
  } catch (error) {
    console.warn(`[buffer-facebook-automation] ${productKey} Wix multi-image feed unavailable; checking reviewed image fallback`, {
      message: errorText(error, "Image feed failed."),
    });
    return new Map();
  }
}

export function facebookVehicleImageUrls(vehicle, imagesByRegistration, provenSecondaryUrls = null) {
  const registration = normalizeReg(
    vehicle?.registration || vehicle?.reg || vehicle?.title || vehicle?.name,
  );
  const primary = normalizeDailyYouTubeImageUrl(vehicle?.image || vehicle?.picture || "");
  const feedImages = registration ? imagesByRegistration?.get(registration) || [] : [];
  const proven = provenSecondaryUrls === null
    ? null
    : new Set((Array.isArray(provenSecondaryUrls) ? provenSecondaryUrls : []).map(normalizeDailyYouTubeImageUrl).filter(Boolean));
  const seen = new Set();

  return [primary, ...feedImages]
    .map(normalizeDailyYouTubeImageUrl)
    .map((value) => String(value || "").trim())
    .filter((value, index) => /^https:\/\//i.test(value) && (index === 0 || proven === null || proven.has(value)))
    .filter((value) => {
      if (seen.has(value)) return false;
      seen.add(value);
      return true;
    })
    .slice(0, 3);
}

function postTime(post) {
  const value = post?.sentAt || post?.dueAt || post?.createdAt;
  const timestamp = new Date(value || 0).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function googleBusinessProductKey(post) {
  const text = String(post?.text || "").toUpperCase();
  if (text.includes("RENT2BUY VAN AVAILABLE")) return "rent2buy";
  if (text.includes("VAN FINANCE COMPANY STOCK")) return "vanFinance";
  return "";
}

function googleBusinessSlots(dateKey) {
  return Array.from({ length: GOOGLE_BUSINESS_DAILY_TARGET }, (_, index) => {
    const localMinutes = GOOGLE_BUSINESS_FIRST_LOCAL_MINUTES + (index * GOOGLE_BUSINESS_SLOT_GAP_MINUTES);
    return {
      index,
      productKey: GOOGLE_BUSINESS_PLAN[index] || "vanFinance",
      localMinutes,
      localTime: `${String(Math.floor(localMinutes / 60)).padStart(2, "0")}:${String(localMinutes % 60).padStart(2, "0")}`,
      dueAt: londonLocalMinutesToUtcIso(dateKey, localMinutes),
    };
  });
}

function nextGoogleBusinessSlot(posts, dateKey, now) {
  const slots = googleBusinessSlots(dateKey);
  const existingPosts = (posts || []).filter(
    (post) => liveOrReserved(post) && bufferPostDateKey(post) === dateKey,
  );
  if (existingPosts.length >= slots.length) {
    return { slot: null, existing: existingPosts.length, target: slots.length };
  }

  const occupiedDueAt = new Set(existingPosts.map(postDueIso).filter(Boolean));
  const slot = slots.find((candidate) =>
    new Date(candidate.dueAt).getTime() > now + MIN_SCHEDULE_LEAD_MS
      && !occupiedDueAt.has(candidate.dueAt)
  ) || null;
  return { slot, existing: existingPosts.length, target: slots.length };
}

function googleBusinessReservedRegistrations(posts, dateKey) {
  return (posts || [])
    .filter((post) => liveOrReserved(post) && (isBufferPostReserved(post) || bufferPostDateKey(post) === dateKey))
    .map((post) => extractBufferRegistration(post?.text))
    .filter(Boolean);
}

function googleBusinessBufferHistoryRows(posts, productKey) {
  return (posts || [])
    .filter((post) => String(post?.status || "").toLowerCase() === "sent")
    .filter((post) => googleBusinessProductKey(post) === productKey)
    .map((post) => ({
      registration: extractBufferRegistration(post?.text),
      occurred_at: post?.sentAt || post?.dueAt || post?.createdAt,
      metadata: { registration: extractBufferRegistration(post?.text) },
    }))
    .filter((row) => row.registration && row.occurred_at);
}

function reservedRegistrations(posts, productKey, dateKey) {
  return postsForProduct(posts, productKey)
    .filter((post) => liveOrReserved(post) && (isBufferPostReserved(post) || bufferPostDateKey(post) === dateKey))
    .map((post) => extractBufferRegistration(post?.text))
    .filter(Boolean);
}

function recentBufferReelRegistrations(posts, productKey, now = Date.now()) {
  return postsForProduct(posts, productKey)
    .filter((post) => liveOrReserved(post) && bufferPostMediaKind(post) === "video")
    .filter((post) => {
      const timestamp = postTime(post);
      return timestamp && now - timestamp < REEL_COOLDOWN_MS;
    })
    .map((post) => extractBufferRegistration(post?.text))
    .filter(Boolean);
}

function bufferHistoryRows(posts, productKey) {
  return postsForProduct(posts, productKey)
    .filter((post) => String(post?.status || "").toLowerCase() === "sent")
    .filter((post) => bufferPostMediaKind(post) === "image")
    .map((post) => ({
      registration: extractBufferRegistration(post?.text),
      occurred_at: post?.sentAt || post?.dueAt || post?.createdAt,
      metadata: { registration: extractBufferRegistration(post?.text) },
    }))
    .filter((row) => row.registration && row.occurred_at);
}

async function loadFacebookHistory(supabase, productKey) {
  const activityType = productKey === "rent2buy"
    ? "rent2buy_facebook_post"
    : "van_finance_facebook_post";
  const since = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  const result = await supabase
    .from("marketing_daily_activity_events")
    .select("id,activity_date,activity_type,source,source_id,metadata,occurred_at")
    .eq("activity_type", activityType)
    .in("source", ["posting_desk", "buffer_publish", "buffer_automation"])
    .gte("occurred_at", since)
    .order("occurred_at", { ascending: false })
    .limit(2500);
  if (result.error) throw result.error;
  return result.data || [];
}

async function loadGoogleBusinessHistory(supabase, productKey) {
  const activityType = productKey === "rent2buy"
    ? "rent2buy_google_business_post"
    : "van_finance_google_business_post";
  const since = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  const result = await supabase
    .from("marketing_daily_activity_events")
    .select("id,activity_date,activity_type,source,source_id,metadata,occurred_at")
    .eq("activity_type", activityType)
    .in("source", ["buffer_publish", "buffer_automation"])
    .gte("occurred_at", since)
    .order("occurred_at", { ascending: false })
    .limit(2500);
  if (result.error) throw result.error;
  return result.data || [];
}

async function loadVehicles(supabase, productKey) {
  if (productKey === "rent2buy") {
    const result = await supabase
      .from("rent_vehicles")
      .select("id,created_at,registration,picture,monthly,week,initialRental,vanDescription,vanSpec,webLink,is_active")
      .eq("is_active", true)
      .limit(500);
    if (result.error) throw result.error;
    return (result.data || []).map(mapRentVehicleRow);
  }
  const result = await supabase
    .from("facebook_adverts")
    .select("id,title,picture,price,vat,salePrice,vanDescription,vanSpec,weblink,is_active")
    .eq("is_active", true)
    .limit(500);
  if (result.error) throw result.error;
  return (result.data || []).map(mapFinanceVehicleRow);
}

function findVehicleByRegistration(vehicles, registration) {
  const wanted = normalizeReg(registration);
  if (!wanted) return null;
  return (vehicles || []).find((vehicle) => normalizeReg(
    vehicle?.registration || vehicle?.reg || vehicle?.title || vehicle?.name,
  ) === wanted) || null;
}

async function createNextImagePost({ supabase, posts, automationConfig, productKey, dateKey, now }) {
  if (queuedCount(posts, productKey) >= CHANNEL_QUEUE_LIMIT) {
    return { skipped: "buffer_queue_full" };
  }
  const slotInfo = nextFutureSlot({ posts, automationConfig, productKey, dateKey, mediaKind: "image", now });
  if (!slotInfo.slot) {
    return { skipped: slotInfo.existing >= slotInfo.target ? "target_met" : "no_future_slot", ...slotInfo };
  }

  const [vehicles, historyRows, imagesByRegistration] = await Promise.all([
    loadVehicles(supabase, productKey),
    loadFacebookHistory(supabase, productKey),
    loadFacebookVehicleImages(productKey),
  ]);
  const vehicle = chooseOldestFacebookCandidate({
    vehicles,
    historyRows: [...historyRows, ...bufferHistoryRows(posts, productKey)],
    reservedRegistrations: reservedRegistrations(posts, productKey, dateKey),
  });
  if (!vehicle) return { skipped: "no_candidate", ...slotInfo };

  const destination = bufferDestinationForProduct(productKey);
  const text = buildAutomatedFacebookCaption(vehicle, productKey, { imageSlotIndex: slotInfo.existing });
  let provenSecondaryUrls = null;
  if (productKey === "rent2buy") {
    const registration = normalizeReg(vehicle.registration || vehicle.reg || vehicle.title || vehicle.name);
    try {
      const provenance = await loadRent2BuyPhotoProvenanceMap(supabase, [registration]);
      provenSecondaryUrls = provenance.get(registration) || [];
    } catch (error) {
      console.warn("[buffer-facebook-automation] Rent2Buy photo provenance unavailable; using branded primary only", {
        message: errorText(error, "Rent2Buy photo provenance failed."),
      });
      provenSecondaryUrls = [];
    }
  }
  let mediaUrls = facebookVehicleImageUrls(vehicle, imagesByRegistration, provenSecondaryUrls);
  let approvedImageFallback = false;
  if (mediaUrls.length < 3) {
    // Standard image posts only. Never change the Reel generator or post flow.
    const registration = normalizeReg(vehicle.registration || vehicle.reg || "");
    try {
      const approved = await loadReviewedFacebookSecondaryImages(supabase, productKey, registration);
      if (approved.length) {
        const extended = new Map(imagesByRegistration);
        extended.set(registration, [...(imagesByRegistration.get(registration) || []), ...approved]);
        const recovered = facebookVehicleImageUrls(vehicle, extended, provenSecondaryUrls);
        if (recovered.length > mediaUrls.length) {
          mediaUrls = recovered;
          approvedImageFallback = true;
        }
      }
    } catch (error) {
      console.warn("[buffer-facebook-automation] Reviewed Facebook image fallback unavailable; retaining original image", {
        productKey,
        message: errorText(error, "Reviewed images unavailable."),
      });
    }
  }
  const post = await createBufferScheduledPost({
    destination,
    text,
    mediaUrl: vehicle.image || vehicle.picture,
    mediaUrls,
    mediaKind: "image",
    dueAt: slotInfo.slot.dueAt,
  });
  posts.unshift(post);
  return {
    created: true,
    mediaKind: "image",
    registration: normalizeReg(vehicle.registration || vehicle.reg),
    bufferPostId: post.id,
    imageCount: mediaUrls.length,
    approvedImageFallback,
    dueAt: post.dueAt || slotInfo.slot.dueAt,
    localTime: slotInfo.slot.localTime,
  };
}

async function createNextGoogleBusinessPost({
  supabase,
  googlePosts,
  googleChannel,
  dateKey,
  now,
}) {
  const slotInfo = nextGoogleBusinessSlot(googlePosts, dateKey, now);
  if (!slotInfo.slot) {
    return { skipped: slotInfo.existing >= slotInfo.target ? "target_met" : "no_future_slot", ...slotInfo };
  }

  const productKey = slotInfo.slot.productKey;
  const [vehicles, historyRows] = await Promise.all([
    loadVehicles(supabase, productKey),
    loadGoogleBusinessHistory(supabase, productKey),
  ]);
  const vehicle = chooseOldestFacebookCandidate({
    vehicles,
    historyRows: [
      ...historyRows,
      ...googleBusinessBufferHistoryRows(googlePosts, productKey),
    ],
    reservedRegistrations: googleBusinessReservedRegistrations(googlePosts, dateKey),
  });
  if (!vehicle) return { skipped: "no_candidate", productKey, ...slotInfo };

  const registration = normalizeReg(vehicle.registration || vehicle.reg || vehicle.title);
  const linkUrl = automatedVehicleUrl(vehicle, productKey);
  const post = await createBufferScheduledPost({
    channelId: googleChannel.id,
    platform: "googlebusiness",
    text: buildGoogleBusinessCaption(vehicle, productKey),
    mediaUrl: vehicle.image || vehicle.picture,
    mediaKind: "image",
    dueAt: slotInfo.slot.dueAt,
    linkUrl,
  });
  googlePosts.unshift(post);
  return {
    created: true,
    productKey,
    registration,
    bufferPostId: post.id,
    dueAt: post.dueAt || slotInfo.slot.dueAt,
    localTime: slotInfo.slot.localTime,
    channelId: googleChannel.id,
    channelName: googleChannel.displayName || googleChannel.name || "Van Finance Company",
  };
}

async function loadReadyReels(supabase, productKey, dateKey) {
  const activityType = productKey === "rent2buy" ? "rent2buy_reel" : "van_finance_reel";
  const result = await supabase
    .from("marketing_daily_activity_events")
    .select("id,activity_date,activity_type,source,source_id,metadata,occurred_at")
    .eq("activity_date", dateKey)
    .eq("activity_type", activityType)
    .eq("source", "youtube_daily_batch")
    .order("occurred_at", { ascending: true })
    .limit(100);
  if (result.error) {
    console.error(`[buffer-facebook-automation] ${productKey} ready Reel lookup failed; falling back to fresh render`, {
      message: errorText(result.error, "Ready Reel lookup failed."),
    });
    return [];
  }
  return (result.data || [])
    .filter((row) => row?.metadata?.download_url && !row?.metadata?.deleted_at)
    .map((row) => ({
      registration: normalizeReg(row?.metadata?.registration),
      title: String(row?.metadata?.title || "Vehicle reel").trim(),
      downloadUrl: String(row?.metadata?.download_url || "").trim(),
      row,
    }));
}

function internalBaseUrl(request) {
  const configured = String(process.env.MARKETING_CRM_PUBLIC_ORIGIN || "").trim();
  if (configured) return configured.replace(/\/$/, "");
  if (process.env.VERCEL_ENV === "production") return PUBLIC_PRODUCTION_ORIGIN;

  const host = String(request.headers["x-forwarded-host"] || request.headers.host || process.env.VERCEL_URL || "").trim();
  if (!host) throw new Error("Could not resolve the Marketing CRM host for Reel automation.");
  return `${host.includes("localhost") ? "http" : "https"}://${host}`;
}

async function internalJson(request, path, body, authenticated = true, timeoutMs = 0) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (authenticated) {
    const key = String(process.env.MARKETING_CUSTOMER_DATABASE_API_KEY || "").trim();
    if (!key) throw new Error("MARKETING_CUSTOMER_DATABASE_API_KEY is required for automated Reel generation.");
    headers[ACCESS_HEADER] = key;
  }
  const response = await fetch(`${internalBaseUrl(request)}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.ok === false) {
    throw new Error(
      errorText(
        payload?.error || payload?.message || payload,
        `${path} returned HTTP ${response.status}.`,
      ),
    );
  }
  return payload;
}

async function generateOneReel(request, productKey, dateKey, packIndex, excludedRegistrations) {
  const candidates = await internalJson(request, "/api/youtube-daily-batch", {
    action: "candidates",
  });
  const health = candidates?.feedDiagnostics?.[productKey];
  if (health?.source === "unavailable") {
    throw new Error(productKey + " reel images unavailable: " + (health.error || "No verified gallery source."));
  }
  const list = productKey === "rent2buy" ? candidates.rent2buy : candidates.finance;
  const excluded = new Set((excludedRegistrations || []).map(normalizeReg).filter(Boolean));
  const candidate = Array.isArray(list)
    ? list.find((item) => {
        const registration = normalizeReg(item?.registration);
        return registration && !excluded.has(registration);
      })
    : null;
  if (!candidate) return null;

  const vehicle = candidate.vehicle || {};
  const rendered = await internalJson(
    request,
    "/api/youtube-mp4-render",
    {
      productKey,
      registration: candidate.registration,
      title: candidate.title,
      priceText: vehicle.price || vehicle.initialRental || "",
      monthlyText: vehicle.monthly || vehicle.salePrice || vehicle.week || "",
      imageUrls: (candidate.images || []).slice(0, 10),
      frameSpecs: automatedReelFrameSpecs(productKey, packIndex),
      frameCount: 10,
      durationSeconds: 20,
      fps: 30,
      templateKey: DAILY_YOUTUBE_TEMPLATE_KEY,
      premiumMotion: true,
    },
    false,
  );

  const operationId = `buffer-auto:${dateKey}:${productKey}:${candidate.registration}`;
  await internalJson(request, "/api/youtube-daily-batch", {
    action: "record",
    productKey,
    registration: candidate.registration,
    title: candidate.title,
    filename: `${candidate.registration.toLowerCase()}-${productKey}-buffer.mp4`,
    downloadUrl: rendered.downloadUrl,
    blobPathname: rendered.blobPathname,
    sizeBytes: rendered.sizeBytes,
    operationId,
  });
  return {
    registration: normalizeReg(candidate.registration),
    title: candidate.title,
    downloadUrl: rendered.downloadUrl,
    vehicle,
  };
}

// The worker's product keys and the Premium Reel Engine's brand names.
const PREMIUM_BRANDS = Object.freeze({ rent2buy: "rent2buy", vanFinance: "vanfinance" });

async function premiumCandidates(request, advertised, brand = "rent2buy") {
  const feed = await internalJson(request, "/api/youtube-daily-batch", { action: "candidates" });
  const list = brand === "vanfinance" ? feed?.finance : feed?.rent2buy;
  return (Array.isArray(list) ? list : [])
    .map((item) => normalizeReg(item?.registration))
    .filter((registration) => registration && advertised(registration));
}

async function createPremiumReel({ request, posts, productKey, slotInfo, excluded, stillAdvertised, supabase, premiumBudget }) {
  const brand = PREMIUM_BRANDS[productKey];
  const candidates = await premiumCandidates(request, stillAdvertised, brand);
  const allowRender = Boolean(premiumBudget && premiumBudget.remaining > 0);
  if (allowRender) premiumBudget.remaining -= 1;
  const result = await internalJson(request, "/api/premium-reels", {
    action: "automation-reel",
    brand,
    candidates,
    excluded,
    dueAt: slotInfo.slot.dueAt,
    allowRender,
  });
  if (!result?.reel) return { skipped: result?.skipped || "no_candidate", attempts: result?.attempts || [], renderer: "premium", ...slotInfo };
  const reel = result.reel;
  let captionVehicle = null;
  try {
    captionVehicle = findVehicleByRegistration(await loadVehicles(supabase, productKey), reel.registration);
  } catch {
    captionVehicle = null;
  }
  // VFC premium Reels: the caption repeats the video's own figures and disclosures (no legacy hooks).
  const text = brand === "vanfinance"
    ? buildPremiumVanFinanceReelCaption({ premiumVehicle: reel.vehicle, registration: reel.registration, title: reel.title })
    : buildAutomatedReelCaption({
      productKey,
      vehicle: captionVehicle,
      registration: reel.registration,
      title: reel.title,
      slotIndex: slotInfo.existing,
    });
  let post;
  try {
    post = await createBufferScheduledPost({
      destination: bufferDestinationForProduct(productKey),
      text,
      mediaUrl: `${internalBaseUrl(request)}${reel.mediaPath}`,
      mediaKind: "video",
      dueAt: slotInfo.slot.dueAt,
    });
  } catch (error) {
    await internalJson(request, "/api/premium-reels", { action: "automation-release", brand, jobId: reel.jobId, error: errorText(error) }).catch(() => {});
    throw error;
  }
  posts.unshift(post);
  await internalJson(request, "/api/premium-reels", {
    action: "automation-handoff",
    brand,
    jobId: reel.jobId,
    bufferPostId: post.id,
    dueAt: post.dueAt || slotInfo.slot.dueAt,
    channelId: channelForProduct(productKey),
  }).catch((error) => console.error("[buffer-facebook-automation] premium handoff record failed", { message: errorText(error) }));
  return {
    created: true,
    mediaKind: "video",
    renderer: "premium",
    premiumSource: result.source,
    registration: reel.registration,
    jobId: reel.jobId,
    bufferPostId: post.id,
    dueAt: post.dueAt || slotInfo.slot.dueAt,
    localTime: slotInfo.slot.localTime,
  };
}

/**
 * Premium Reel upkeep each run: reconcile handed-off Reels with Buffer, withdraw any due soon whose
 * van has sold or been repriced, and ask the engine to render the next Reels ahead of the schedule.
 */
async function maintainPremiumReels({ request, supabase, posts, dateKey, now, productKey = "rent2buy" }) {
  const brand = PREMIUM_BRANDS[productKey];
  const channelId = channelForProduct(productKey);
  const brandPosts = posts
    .filter((post) => post?.channelId === channelId && bufferPostMediaKind(post) === "video")
    .map((post) => ({ id: post.id, status: post.status, dueAt: post.dueAt, sentAt: post.sentAt || null, error: errorText(post.error, "") }));
  const sync = await internalJson(request, "/api/premium-reels", { action: "automation-sync", brand, posts: brandPosts });
  const withdrawn = [];
  for (const item of sync?.withdraw || []) {
    try {
      await bufferGraphql(BUFFER_DELETE_POST_MUTATION, { input: { id: item.bufferPostId } });
      await internalJson(request, "/api/premium-reels", { action: "automation-withdrawn", brand, jobId: item.jobId });
      withdrawn.push(item.registration);
    } catch (error) {
      console.error("[buffer-facebook-automation] premium withdrawal failed", { jobId: item.jobId, message: errorText(error) });
    }
  }
  // Render ahead in the engine's own invocation; this run does not wait for it to finish.
  const activeStock = await loadVehicles(supabase, productKey).catch(() => null);
  const advertised = (registration) => !activeStock || Boolean(findVehicleByRegistration(activeStock, registration));
  const candidates = await premiumCandidates(request, advertised, brand).catch(() => []);
  const excluded = [...new Set([
    ...reservedRegistrations(posts, productKey, dateKey),
    ...recentBufferReelRegistrations(posts, productKey, now),
  ])];
  let prepare = "no_candidates";
  if (candidates.length) {
    prepare = await internalJson(request, "/api/premium-reels", { action: "automation-prepare", brand, candidates, excluded }, true, 2500)
      .then(() => "completed")
      .catch((error) => (["TimeoutError", "AbortError"].includes(error?.name) ? "started" : `failed: ${errorText(error)}`));
  }
  return { ...sync, withdrawn, prepare };
}

async function createNextReel({ request, supabase, posts, automationConfig, productKey, dateKey, now, freshRenderBudget, premiumBudget }) {
  if (queuedCount(posts, productKey) >= CHANNEL_QUEUE_LIMIT) {
    return { skipped: "buffer_queue_full" };
  }
  const slotInfo = nextFutureSlot({ posts, automationConfig, productKey, dateKey, mediaKind: "video", now });
  if (!slotInfo.slot) {
    return { skipped: slotInfo.existing >= slotInfo.target ? "target_met" : "no_future_slot", ...slotInfo };
  }

  const currentDayReserved = reservedRegistrations(posts, productKey, dateKey);
  const recentReelReserved = recentBufferReelRegistrations(posts, productKey, now);
  const excluded = [...new Set([...currentDayReserved, ...recentReelReserved])];
  const excludedSet = new Set(excluded);
  // A reel rendered while a van was active may be queued after that van
  // becomes inactive. Verify ready reels against the current active stock
  // before sending them to Buffer, not only when they were first rendered.
  const activeRent2BuyStock = productKey === "rent2buy"
    ? await loadVehicles(supabase, "rent2buy")
    : null;
  const stillAdvertised = (registration) => !activeRent2BuyStock
    || Boolean(findVehicleByRegistration(activeRent2BuyStock, registration));
  // An already-rendered Reel may have a legacy opener. Render the designated
  // poor-credit slots fresh so the visible first frame always matches its caption.
  // Rent2Buy and Van Finance Company with the Premium Reel Engine selected and approved: the engine
  // supplies the video for every Reel slot, with the same schedule and vehicle rotation. The legacy
  // generator below is the emergency fallback only (engine failure), so the schedule is never left short.
  const premiumBrand = PREMIUM_BRANDS[productKey];
  if (premiumBrand && premiumAutomationGate(automationConfig, premiumBrand).premium) {
    const premium = await safeStep(`${productKey} premium Reel`, () => createPremiumReel({
      request, posts, productKey, slotInfo, excluded, stillAdvertised, supabase, premiumBudget,
    }));
    if (premium?.created || premium?.skipped === "no_ready_reel") return premium;
    console.warn("[buffer-facebook-automation] premium Reel unavailable; using the legacy generator", { result: premium });
  }
  const poorCreditSlot = isVanFinancePoorCreditReelSlot(productKey, slotInfo.existing);
  const ready = poorCreditSlot ? null : (await loadReadyReels(supabase, productKey, dateKey)).find(
    (reel) => reel.registration && !excludedSet.has(reel.registration) && stillAdvertised(reel.registration),
  );
  // Never render multiple fresh 20-second videos serially in one 300-second
  // cron invocation. Ready daily-batch reels remain unlimited, but one fresh
  // render per request gives both Facebook channels a reliable chance to refill.
  if (!ready && (!freshRenderBudget || freshRenderBudget.remaining <= 0)) {
    return { skipped: "fresh_render_deferred", ...slotInfo };
  }
  if (!ready) freshRenderBudget.remaining -= 1;
  const reel = ready || (await generateOneReel(request, productKey, dateKey, slotInfo.existing, excluded));
  if (!reel) return { skipped: "no_candidate", ...slotInfo };
  if (!stillAdvertised(reel.registration)) {
    return { skipped: "inactive_rent2buy_stock", registration: reel.registration, ...slotInfo };
  }

  let captionVehicle = reel.vehicle || null;
  if (!captionVehicle) {
    const vehicles = await loadVehicles(supabase, productKey);
    captionVehicle = findVehicleByRegistration(vehicles, reel.registration);
  }

  const destination = bufferDestinationForProduct(productKey);
  const text = buildAutomatedReelCaption({
    productKey,
    vehicle: captionVehicle,
    registration: reel.registration,
    title: reel.title,
    slotIndex: slotInfo.existing,
  });
  const post = await createBufferScheduledPost({
    destination,
    text,
    mediaUrl: reel.downloadUrl,
    mediaKind: "video",
    dueAt: slotInfo.slot.dueAt,
  });
  posts.unshift(post);
  return {
    created: true,
    mediaKind: "video",
    registration: reel.registration,
    bufferPostId: post.id,
    dueAt: post.dueAt || slotInfo.slot.dueAt,
    localTime: slotInfo.slot.localTime,
    reusedReadyReel: Boolean(ready),
  };
}

async function safeStep(label, action) {
  try {
    return await action();
  } catch (error) {
    const message = errorText(error, `${label} failed.`);
    console.error(`[buffer-facebook-automation] ${label} failed`, { message });
    return { error: message };
  }
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (!["GET", "POST"].includes(request.method)) {
    response.status(405).json({ ok: false, error: "Method not allowed." });
    return;
  }
  if (!authorize(request)) {
    response.status(401).json({ ok: false, error: "Automation access not recognised." });
    return;
  }

  if (!isBufferScheduledRunDue("vfc-facebook")) {
    response.status(200).json(bufferDormantPayload({
      job: "vfc-facebook",
      message: "Buffer publishing refill is dormant outside its daytime schedule.",
    }));
    return;
  }

  const startedAt = Date.now();
  try {
    const supabase = getSupabase();
    const automationConfig = await loadBufferAutomationConfig();
    const dateKey = londonDateKeyForValue();

    if (!automationConfig.enabled) {
      response.status(200).json({
        ok: true,
        enabled: false,
        date: dateKey,
        message: "Buffer automation is paused. No content was created.",
      });
      return;
    }
    if (dateKey < automationConfig.startDate) {
      response.status(200).json({
        ok: true,
        enabled: true,
        date: dateKey,
        startDate: automationConfig.startDate,
        message: "Buffer automation is armed and waiting for its start date.",
      });
      return;
    }

    const posts = await loadBufferPosts();
    const now = Date.now();
    // Limit expensive fallback rendering to one per cron run; daily-batch
    // videos can still fill all the other Reel slots.
    const freshRenderBudget = { remaining: 1 };
    // The Premium Reel Engine renders in its own function: one fresh premium render per run, the
    // rest come from Reels it rendered ahead of the schedule.
    const premiumBudget = { remaining: 1 };
    const results = { vanFinance: {}, rent2buy: {}, googleBusiness: {} };

    // Alternate the first channel hourly so a shared one-render budget cannot
    // consistently favour Van Finance over Rent2Buy when fresh videos are needed.
    const productOrder = new Date(now).getUTCHours() % 2 === 0
      ? PRODUCTS : [...PRODUCTS].reverse();
    for (const productKey of productOrder) {
      results[productKey].image = await safeStep(`${productKey} image`, () =>
        createNextImagePost({
          supabase,
          posts,
          automationConfig,
          productKey,
          dateKey,
          now,
        }),
      );
      if (results[productKey].image?.created) {
        results[productKey].imageExtra = await safeStep(`${productKey} second image`, () =>
          createNextImagePost({
            supabase,
            posts,
            automationConfig,
            productKey,
            dateKey,
            now,
          }),
        );
      }
      results[productKey].video = await safeStep(`${productKey} Reel`, () =>
        createNextReel({
          request,
          supabase,
          posts,
          automationConfig,
          productKey,
          dateKey,
          now,
          premiumBudget,
          freshRenderBudget,
        }),
      );
      if (results[productKey].video?.created) {
        results[productKey].videoExtra = await safeStep(`${productKey} catch-up Reel`, () =>
          createNextReel({
            request,
            supabase,
            posts,
            automationConfig,
            productKey,
            dateKey,
            now,
            premiumBudget,
            freshRenderBudget,
          }),
        );
      }
    }

    for (const productKey of PRODUCTS) {
      if (!premiumAutomationGate(automationConfig, PREMIUM_BRANDS[productKey]).premium) continue;
      results[productKey].premiumUpkeep = await safeStep(`${productKey} premium upkeep`, () =>
        maintainPremiumReels({ request, supabase, posts, dateKey, now, productKey }));
    }

    results.googleBusiness = await safeStep("Google Business vehicle posts", async () => {
      const googleChannel = await resolveGoogleBusinessChannelForAutomation();
      const googlePosts = await loadGoogleBusinessPosts(googleChannel.id);
      const created = [];

      for (let index = 0; index < 2; index += 1) {
        const item = await createNextGoogleBusinessPost({
          supabase,
          googlePosts,
          googleChannel,
          dateKey,
          now,
        });
        created.push(item);
        if (!item?.created) break;
      }

      return {
        channelId: googleChannel.id,
        channelName: googleChannel.displayName || googleChannel.name || "Van Finance Company",
        created,
      };
    });

    response.status(200).json({
      ok: true,
      enabled: true,
      date: dateKey,
      schedule: {
        vanFinance: bufferAutomationSlots(automationConfig, "vanFinance", dateKey).map(({ localTime, mediaKind }) => ({ localTime, mediaKind })),
        rent2buy: bufferAutomationSlots(automationConfig, "rent2buy", dateKey).map(({ localTime, mediaKind }) => ({ localTime, mediaKind })),
        googleBusiness: googleBusinessSlots(dateKey).map(({ localTime, productKey }) => ({ localTime, productKey })),
      },
      results,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (error) {
    if (isBufferRateLimitCooldownError(error)) {
      console.warn("[buffer-facebook-automation] worker deferred during Buffer cooldown", {
        retryAfterMs: error.retryAfterMs,
      });
      response.status(202).json(bufferDeferredPayload(error, {
        enabled: true,
        elapsedMs: Date.now() - startedAt,
      }));
      return;
    }
    const message = errorText(error, "Buffer Facebook automation worker failed.");
    console.error("[buffer-facebook-automation] worker failed", { message });
    response.status(500).json({
      ok: false,
      error: message,
      elapsedMs: Date.now() - startedAt,
    });
  }
}
