// Marketplace "List in more places" group plan.
//
// When a vehicle is handed to the Marketplace helper, the CRM ranks the groups it
// knows for that product. On Facebook's Step 2 the helper ticks, from the groups
// Facebook actually offers, the best-ranked ones it can match unambiguously (up
// to Facebook's limit). The user reviews and clicks Publish.
//
// This is Marketplace distribution only. It never changes group posting
// eligibility, the group pipeline or group posting history; it reads them.
import {
  cleanGroupName,
  facebookGroupNumericId,
  groupPipeline,
  isRelevantAdvertisingGroup,
  isRent2BuyLocalGroup,
  normalizeFacebookGroupUrl,
} from "./facebookGroupsAgent.js";
import { looksNational, mentionsOutsidePlace } from "../lib/rent2buyCoverage.js";
import { marketplaceHistory } from "../lib/marketplaceGroupHistory.js";

// Facebook's own Step 2 text (verified 28 Nov 2026): "You can list in up to 20 groups."
// The helper also reads the limit from the page and uses the lower of the two.
export const MARKETPLACE_GROUP_LIMIT = 20;
// Every eligible group is sent: the helper can only tick groups Facebook offers,
// and those are not always the CRM's highest-ranked ones.
export const MARKETPLACE_PLAN_CANDIDATES = 500;
const NON_UK_PATTERN = /\b(?:fraser valley|british columbia|langley bc|canada|usa|united states|australia|new zealand|ireland only)\b/i;
const DAY = 86400000;
const SAME_VEHICLE_GAP_DAYS = 14;
const FREQUENCY_LIMIT_GAP_DAYS = 7;

const timeOf = (value) => Date.parse(value || "") || 0;
const clean = (value) => String(value ?? "").trim();
const registrationKey = (value) => clean(value).toUpperCase().replace(/[^A-Z0-9]/g, "");

export function normaliseMarketplaceGroupName(value) {
  return String(cleanGroupName(value) || value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function groupMemberCount(group) {
  if (Number(group?.muse?.members) > 0) return Number(group.muse.members);
  const text = clean(group?.members).toLowerCase().replace(/,/g, "");
  const match = text.match(/([0-9]+(?:\.[0-9]+)?)\s*(k|m)?/);
  if (!match) return 0;
  const scale = match[2] === "m" ? 1e6 : match[2] === "k" ? 1e3 : 1;
  return Math.round(Number(match[1]) * scale);
}

const EXCLUDING_FLAGS = Object.freeze({
  business_ads_banned: "rules ban business adverts",
  personal_items_only: "personal items only",
  cars_only: "cars only (no vans)",
  price_cap: "price limit in the rules",
  trade_membership_required: "needs paid trade membership",
  finance_deals_banned: "finance deals banned",
});

function lastActivityAt(group) {
  return Math.max(
    timeOf(group?.lastMarketplaceListedAt),
    ...marketplaceHistory(group).map((entry) => timeOf(entry.at)),
  );
}

function lastAnyPostAt(group) {
  return Math.max(lastActivityAt(group), timeOf(group?.lastPostedAt));
}

// Returns null when the group can be offered, otherwise the reason it is left out.
export function marketplaceExclusion(group, { pipeline = "rent2buy", registration = "", now = new Date() } = {}) {
  if (!group || group.archived || group.mergedInto) return "archived";
  if (pipeline === "finance" ? group.finance === false : !group.rent2buy) return "other product";
  if (group.status === "Red") return "marked Red";
  if (group.joined === false || group.membershipPending || ["join_required", "membership_pending"].includes(group.postingMode)) return "not joined";
  if (["unavailable", "posting_off"].includes(group.postingMode) || group.unavailable === true) return "unavailable or posting off";
  if (group.postStatus === "declined" || (Number(group.rejectedPostCount || 0) > 0 && !Number(group.acceptedPostCount || 0))) return "posts rejected before";
  for (const flag of group.muse?.flags || []) {
    if (EXCLUDING_FLAGS[flag]) return EXCLUDING_FLAGS[flag];
  }
  if (group.muse?.fit === "unsuitable") return "rules unsuitable";

  const proven = groupPipeline(group) === "proven" || Number(group.acceptedPostCount || 0) > 0;
  if (!proven && !group.muse && !isRelevantAdvertisingGroup(group)) return "not a selling or vehicle group";

  if (NON_UK_PATTERN.test([group.name, group.area, group.muse?.area].filter(Boolean).join(" "))) return "outside the UK";
  if (pipeline === "rent2buy") {
    const local = isRent2BuyLocalGroup(group);
    const described = [group.name, group.area, group.muse?.area];
    if (!local && (group.muse?.flags || []).includes("outside_coverage")) return "outside the Rent2Buy area";
    if (!local && mentionsOutsidePlace(...described) && !looksNational(...described)) return "outside the Rent2Buy area";
  }

  const nowMs = now.getTime();
  const reg = registrationKey(registration);
  if (reg && marketplaceHistory(group).some((entry) => registrationKey(entry.registration) === reg && nowMs - timeOf(entry.at) < SAME_VEHICLE_GAP_DAYS * DAY)) {
    return "this van was listed there recently";
  }
  if ((group.muse?.flags || []).includes("frequency_limit") && nowMs - lastAnyPostAt(group) < FREQUENCY_LIMIT_GAP_DAYS * DAY) {
    return "posting frequency limit";
  }
  return null;
}

export function marketplaceGroupScore(group, { pipeline = "rent2buy", now = new Date() } = {}) {
  let score = 50;
  const reasons = [];
  const local = pipeline === "rent2buy" ? isRent2BuyLocalGroup(group) : false;
  if (local) { score += 20; reasons.push("local"); }
  else if (pipeline === "rent2buy") { score -= 5; reasons.push("UK-wide"); }
  if (/\bvans?\b|commercial|vehicles?|\bcars?\b/i.test(`${group.name} ${group.segment || ""}`)) { score += 10; reasons.push("vehicle group"); }
  if (groupPipeline(group) === "proven" || Number(group.acceptedPostCount || 0) > 0) { score += 15; reasons.push("proven"); }
  if (group.postingMode === "listing_only") { score += 8; reasons.push("Marketplace listings"); }
  if (group.muse?.fit === "caution") { score -= 5; reasons.push("rules: check"); }
  const members = groupMemberCount(group);
  if (members >= 50000) score += 10;
  else if (members >= 20000) score += 7;
  else if (members >= 5000) score += 4;
  else if (members > 0 && members < 500) score -= 10;

  // Rotation between vehicles: groups used most recently drop down the list.
  const since = now.getTime() - lastActivityAt(group);
  if (lastActivityAt(group)) {
    if (since < DAY) { score -= 25; reasons.push("used in the last day"); }
    else if (since < 3 * DAY) { score -= 12; reasons.push("used in the last 3 days"); }
    else if (since < 7 * DAY) { score -= 5; }
  }
  return { score: Math.max(0, Math.min(100, Math.round(score))), reasons };
}

// The ordered plan the helper uses on Step 2. Candidates whose name is shared by
// another candidate are dropped as ambiguous: Facebook shows names, not IDs.
export function buildMarketplaceGroupPlan(groups, job = {}, now = new Date()) {
  const pipeline = job.pipeline === "finance" ? "finance" : "rent2buy";
  const options = { pipeline, registration: job.registration, now };
  const excluded = {};
  const eligible = [];
  for (const group of groups || []) {
    const reason = marketplaceExclusion(group, options);
    if (reason) { excluded[reason] = (excluded[reason] || 0) + 1; continue; }
    const name = normaliseMarketplaceGroupName(group.name);
    if (!name) continue;
    const { score, reasons } = marketplaceGroupScore(group, options);
    eligible.push({
      key: normalizeFacebookGroupUrl(group.url).toLowerCase(),
      groupId: facebookGroupNumericId(group) || "",
      name: cleanGroupName(group.name) || group.name,
      matchName: name,
      members: groupMemberCount(group),
      score,
      reasons,
      lastUsedAt: lastActivityAt(group) ? new Date(lastActivityAt(group)).toISOString() : "",
    });
  }
  const nameCounts = eligible.reduce((counts, item) => counts.set(item.matchName, (counts.get(item.matchName) || 0) + 1), new Map());
  const unique = eligible.filter((item) => nameCounts.get(item.matchName) === 1);
  const ambiguous = eligible.length - unique.length;
  if (ambiguous) excluded["same name as another group"] = ambiguous;
  unique.sort((a, b) => b.score - a.score || timeOf(a.lastUsedAt) - timeOf(b.lastUsedAt) || b.members - a.members);
  return {
    version: 1,
    generatedAt: now.toISOString(),
    pipeline,
    registration: job.registration || "",
    limit: MARKETPLACE_GROUP_LIMIT,
    candidates: unique.slice(0, MARKETPLACE_PLAN_CANDIDATES),
    eligibleCount: unique.length,
    excluded,
  };
}

// Adds the group plan to a Marketplace job. If the groups cannot be loaded the job
// goes ahead without one and the helper simply skips Step 2 selection.
export async function attachMarketplaceGroupPlan(job, { fetchGroups, now = new Date() } = {}) {
  try {
    const load = fetchGroups || (await import("./facebookGroupsAgent.js")).fetchFacebookGroupsState;
    const groups = await load();
    const plan = buildMarketplaceGroupPlan(groups, job, now);
    return plan.candidates.length ? { ...job, groupPlan: plan } : job;
  } catch (error) {
    console.warn("Marketplace group plan unavailable; continuing without group selection.", error);
    return job;
  }
}

// After Facebook confirms the listing, records which groups it was listed in.
export async function recordMarketplaceGroupDistribution(receipt) {
  const groups = (Array.isArray(receipt?.groups) ? receipt.groups : []).filter((group) => group?.key);
  if (!groups.length || !receipt?.jobId || typeof fetch !== "function") return { ok: true, skipped: true };
  const response = await fetch("/api/facebook-groups-state", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      marketplaceDistribution: {
        jobId: receipt.jobId,
        registration: receipt.registration,
        pipeline: receipt.pipeline,
        listingUrl: receipt.listingUrl,
        publishedAt: receipt.publishedAt,
        groups: groups.map((group) => ({ key: group.key, name: group.name })),
      },
    }),
  });
  if (!response.ok) throw new Error(`Marketplace group history returned HTTP ${response.status}`);
  return response.json();
}
