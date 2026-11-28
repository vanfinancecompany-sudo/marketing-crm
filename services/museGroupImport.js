// Import Facebook group research exported from Meta Muse (CSV) into the
// Facebook Groups records without disturbing anything the CRM already knows.
//
// Matching: numeric Facebook group ID, then the normalised group URL / slug /
// alias URLs (the same identities the discovery dedupe uses). Archived and
// merged records count as matches, so a group is never added twice.
//
// What the import may change on a matched record:
//   - the `muse` block (Muse's membership size, area, rules, restrictions,
//     Marketplace note and verification note), replaced by the latest import;
//   - the member count, the numeric group ID and an empty area;
//   - joined, only where the CRM has no live evidence yet (joined unknown).
// It never changes which product (Rent2Buy / Van Finance) a group belongs to,
// pipeline, post status, posting history, approval records,
// posting eligibility, status (Green/Amber/Red), archive state or merges.
//
// New groups are added as untested. A group Muse says you have not joined is
// recorded as "join the group first", so it can never appear in Ready to Test.
import {
  cleanGroupName,
  facebookGroupNumericId,
  groupIdentityKeys,
  isRent2BuyLocalGroup,
  mergeFacebookGroups,
  normalizeFacebookGroupUrl,
} from "./facebookGroupsAgent.js";

const clean = (value, limit = 4000) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);

export function parseCsv(text) {
  const source = String(text || "").replace(/^﻿/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field); field = "";
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
    } else field += char;
  }
  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

const COLUMNS = Object.freeze({
  rank: ["rank"],
  groupId: ["group id", "facebook group id", "id"],
  name: ["group name", "name"],
  url: ["facebook url", "group url", "url"],
  members: ["membership size", "members", "member count"],
  area: ["geographical area", "area", "location"],
  advertisingRules: ["advertising rules", "rules"],
  postingRestrictions: ["posting frequency restrictions", "posting restrictions"],
  marketplaceListings: ["marketplace listings supported", "marketplace listings"],
  verificationNotes: ["verification notes", "notes"],
});

const NOT_MEMBER_PATTERN = /\bnot a member\b|shows\s+['"‘’]?join group/i;

// Muse's own wording decides membership unless the person importing chooses.
export function museRowMembership(row, override = "auto") {
  if (override === "member" || override === "not_member") return override;
  return NOT_MEMBER_PATTERN.test(row.verificationNotes || "") ? "not_member" : "member";
}

export function parseMuseGroupsCsv(text) {
  const [header = [], ...body] = parseCsv(text);
  const names = header.map((value) => clean(value).toLowerCase());
  const position = Object.fromEntries(Object.entries(COLUMNS)
    .map(([key, aliases]) => [key, names.findIndex((name) => aliases.includes(name))]));
  if (position.groupId < 0 && position.url < 0) {
    throw new Error("This does not look like a Meta Muse groups export: it needs a Group ID or Facebook URL column.");
  }
  const rows = [];
  const invalid = [];
  body.forEach((cells, index) => {
    const value = (key) => (position[key] >= 0 ? clean(cells[position[key]]) : "");
    const groupIdText = value("groupId").replace(/\D/g, "");
    const url = normalizeFacebookGroupUrl(value("url") || (groupIdText ? `https://www.facebook.com/groups/${groupIdText}/` : ""));
    const groupId = /^\d{5,}$/.test(groupIdText) ? groupIdText : facebookGroupNumericId(url);
    const row = {
      line: index + 2,
      rank: Number(value("rank")) || null,
      groupId,
      name: cleanGroupName(value("name")) || value("name"),
      url,
      members: Number(value("members").replace(/[^\d]/g, "")) || null,
      area: value("area"),
      advertisingRules: value("advertisingRules"),
      postingRestrictions: value("postingRestrictions"),
      marketplaceListings: value("marketplaceListings"),
      verificationNotes: value("verificationNotes"),
    };
    if (!groupId && !/\/groups\/[^/]+\/$/.test(url)) invalid.push({ line: row.line, name: row.name, reason: "No Facebook group ID or group URL" });
    else rows.push(row);
  });
  return { rows, invalid };
}

// Advertising flags read from Muse's rules and notes. These describe the group's
// stated rules only; they are separate from the live posting check.
const FLAG_PATTERNS = Object.freeze([
  ["business_ads_banned", /no\s+business(?:\s+or\s+trade)?\s+(?:adverts?|advertis\w*|ads|posts?)|business\s+(?:and|or)\s+trade\s+advertising\s+banned|business\s+advertising\s+banned|not\s+for\s+advertising\s+your\s+business/i],
  ["personal_items_only", /personal\s+(?:unwanted\s+)?items\s+only|only\s+personal\s+unwanted\s+items/i],
  ["finance_deals_banned", /finance\s+deals?\s+(?:banned|not\s+allowed)|no\s+posting:[^.]*finance\s+deals/i],
  ["cars_only", /cars\s+only,?\s+not\s+vans|just\s+cars\b/i],
  ["price_cap", /£\s?\d[\d,]*\s+or\s+less|priced\s+at\s+£/i],
  ["trade_membership_required", /must\s+be\s+members\s+of\s+the\s+cc\s+trades|paid\s+cc\s+trades/i],
  ["local_businesses_only", /local\s+(?:southampton\s+)?businesses\s+only|only\s+local\s+businesses/i],
  ["members_area_restricted", /membership\s+restricted\s+to|members\s+must\s+live\s+in/i],
  ["outside_coverage", /outside\s+the\s+100\s+driving\s+mile/i],
]);

export function museAdvertisingFlags(row) {
  const text = `${row.advertisingRules || ""} ${row.verificationNotes || ""}`;
  const flags = FLAG_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([flag]) => flag);
  if (row.postingRestrictions && !/^none stated$/i.test(row.postingRestrictions)) flags.push("frequency_limit");
  return flags;
}

export function museAdvertisingFit(flags) {
  if (flags.includes("business_ads_banned") || flags.includes("personal_items_only")) return "unsuitable";
  return flags.length ? "caution" : "ok";
}

const FLAG_LABELS = Object.freeze({
  business_ads_banned: "business adverts banned",
  personal_items_only: "personal items only",
  finance_deals_banned: "finance deals banned",
  cars_only: "cars only",
  price_cap: "price limit",
  trade_membership_required: "paid trade membership needed",
  local_businesses_only: "local businesses only",
  members_area_restricted: "members must live locally",
  outside_coverage: "outside Rent2Buy area",
  frequency_limit: "posting frequency limit",
});
export function museFlagLabel(flag) {
  return FLAG_LABELS[flag] || flag.replace(/_/g, " ");
}

function museBlock(row, membership, context) {
  const flags = museAdvertisingFlags(row);
  return {
    source: "meta-muse",
    sourceFile: context.sourceFile || "",
    importedAt: context.importedAt,
    rank: row.rank,
    groupId: row.groupId || "",
    name: row.name,
    members: row.members,
    area: row.area,
    advertisingRules: row.advertisingRules,
    postingRestrictions: row.postingRestrictions,
    marketplaceListings: row.marketplaceListings,
    verificationNotes: row.verificationNotes,
    membership,
    flags,
    fit: museAdvertisingFit(flags),
  };
}

const membersText = (count) => (count ? `${count.toLocaleString("en-GB")} members` : "");
const normalName = (value) => cleanGroupName(value).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();

function newGroupRecord(row, muse, importedAt) {
  const notMember = muse.membership === "not_member";
  const unsuitable = muse.fit === "unsuitable";
  return {
    id: `muse-${row.groupId || row.url.replace(/[^a-z0-9]+/gi, "-").slice(-40)}`,
    name: row.name || "Facebook group",
    url: row.url,
    ...(row.groupId ? { groupId: row.groupId } : {}),
    area: row.area,
    segment: "Meta Muse",
    finance: false,
    rent2buy: true,
    members: membersText(row.members),
    privacy: "",
    status: unsuitable ? "Red" : "Amber",
    seedScore: 50,
    score: 50,
    source: "meta-muse",
    context: clean(row.advertisingRules, 1200),
    discoveredAt: importedAt,
    canPost: null,
    joined: !notMember,
    membershipPending: false,
    approvalRequired: null,
    linksAllowed: null,
    ruleEvidence: "",
    lastCheckedAt: "",
    lastPostedAt: "",
    lastAcceptedAt: "",
    lastPostCheckAt: "",
    postStatus: "new",
    pipeline: "new",
    repeatDays: 7,
    pendingRegistration: "",
    postCount: 0,
    acceptedPostCount: 0,
    rejectedPostCount: 0,
    archived: false,
    archiveReason: "",
    leads: 0,
    // Not joined: the live check has not run, but Muse saw the Join button.
    // postingCheckedAt stays empty so Check All Groups still checks the group.
    ...(notMember ? { postingMode: "join_required", postingEvidence: "Meta Muse: the group page showed Join group" } : {}),
    muse,
  };
}

function hasLivePostingEvidence(group) {
  return Number(group.postCount || 0) > 0 || Number(group.acceptedPostCount || 0) > 0
    || ["normal", "listing_only"].includes(group.postingMode) || group.pipeline === "proven";
}

// Returns { groups, report }. `files` is [{ name, rows, membership }] where
// membership is "auto", "member" or "not_member".
export function mergeMuseGroupImport(groups, files, now = new Date()) {
  const importedAt = now.toISOString();
  const result = (groups || []).map((group) => ({ ...group }));
  const index = new Map();
  const indexRecord = (group, position) => {
    for (const key of groupIdentityKeys(group)) {
      const current = index.get(key);
      // Prefer the surviving record over one merged into another.
      if (current === undefined || (result[current]?.mergedInto && !group.mergedInto)) index.set(key, position);
    }
  };
  result.forEach(indexRecord);
  const unidentifiedByName = new Map();
  result.forEach((group, position) => {
    if (facebookGroupNumericId(group)) return;
    const name = normalName(group.name);
    if (name) unidentifiedByName.set(name, [...(unidentifiedByName.get(name) || []), position]);
  });

  const report = { rows: 0, matched: [], added: [], held: [], conflicts: [], archivedKept: [], otherProduct: [], invalid: [], duplicatesInFile: 0 };
  const seen = new Set();
  for (const file of files || []) {
    for (const item of file.invalid || []) report.invalid.push({ file: file.name, ...item });
    for (const row of file.rows || []) {
      report.rows += 1;
      const keys = groupIdentityKeys({ groupId: row.groupId, url: row.url });
      if (keys.some((key) => seen.has(key))) { report.duplicatesInFile += 1; continue; }
      keys.forEach((key) => seen.add(key));
      const membership = museRowMembership(row, file.membership);
      const muse = museBlock(row, membership, { importedAt, sourceFile: file.name });
      const summary = { file: file.name, groupId: row.groupId, name: row.name, url: row.url, membership, fit: muse.fit };

      const position = keys.map((key) => index.get(key)).find((value) => value !== undefined);
      if (position === undefined) {
        // Same name as a stored group whose numeric ID is unknown (vanity URL only):
        // it may be the same group, so hold it rather than risk a duplicate.
        const sameName = unidentifiedByName.get(normalName(row.name)) || [];
        if (sameName.length) {
          report.held.push({ ...summary, possibleMatches: sameName.map((p) => ({ name: result[p].name, url: result[p].url, archived: Boolean(result[p].archived), pipeline: result[p].pipeline })) });
          continue;
        }
        const record = newGroupRecord(row, muse, importedAt);
        result.push(record);
        indexRecord(record, result.length - 1);
        report.added.push({ ...summary, rent2buyLocal: isRent2BuyLocalGroup(record) });
        continue;
      }

      const existing = result[position];
      const next = { ...existing, muse };
      const changes = [];
      if (row.groupId && !facebookGroupNumericId(existing)) { next.groupId = row.groupId; changes.push("group ID"); }
      if (row.members) { next.members = membersText(row.members); changes.push("members"); }
      if (!clean(existing.area) && row.area) { next.area = row.area; changes.push("area"); }
      if (membership === "member" && existing.joined == null) { next.joined = true; changes.push("joined"); }

      // Muse and the CRM's own live evidence disagree on membership: record both, change neither.
      if (membership === "not_member" && (existing.joined === true || hasLivePostingEvidence(existing))) {
        report.conflicts.push({ ...summary, crm: `${existing.pipeline || "new"} / ${existing.postStatus || "new"}, joined ${existing.joined}, posting ${existing.postingMode || "not checked"}`, url: existing.url, issue: "Muse saw Join group; the CRM has membership or posting history" });
      } else if (membership === "member" && existing.joined === false) {
        report.conflicts.push({ ...summary, crm: `joined false from the live check`, url: existing.url, issue: "Muse lists a membership; the CRM's live check said not joined" });
      }
      // Product assignment is left alone: a Van Finance group stays a Van Finance group.
      if (existing.rent2buy === false) report.otherProduct.push({ ...summary, url: existing.url, pipeline: existing.pipeline || "new" });
      if (existing.archived) report.archivedKept.push({ ...summary, url: existing.url, archiveReason: existing.archiveReason || "" });

      result[position] = next;
      indexRecord(next, position);
      report.matched.push({ ...summary, url: existing.url, pipeline: existing.pipeline || "new", archived: Boolean(existing.archived), changes });
    }
  }
  return { groups: mergeFacebookGroups([], result), report };
}
