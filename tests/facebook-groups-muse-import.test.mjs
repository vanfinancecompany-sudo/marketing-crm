import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isReadyToTest, groupCheckQueue } from "../services/facebookGroupsAgent.js";
import {
  mergeMuseGroupImport,
  museAdvertisingFit,
  museAdvertisingFlags,
  museRowMembership,
  parseMuseGroupsCsv,
} from "../services/museGroupImport.js";

const HEADER = '"Rank","Group ID","Group name","Facebook URL","Membership size","Geographical area","Advertising rules","Posting frequency restrictions","Marketplace listings supported","Verification notes"';
const line = (cells) => cells.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",");
const csv = (...rows) => [HEADER, ...rows.map(line)].join("\r\n");
const NOW = new Date("2026-11-28T22:00:00Z");

const proven = {
  id: "g1", name: "Southampton Buy & Sell", url: "https://www.facebook.com/groups/southamptonbuysell/", groupId: "443205096907377",
  pipeline: "proven", postStatus: "accepted", postCount: 6, acceptedPostCount: 5, lastPostedAt: "2026-11-20T10:00:00Z",
  lastAcceptedAt: "2026-11-20T12:00:00Z", postingMode: "normal", postingCheckedAt: "2026-11-27T10:00:00Z", status: "Green",
  joined: true, rent2buy: true, finance: false, area: "", members: "17K members", archived: false,
};
const archived = {
  id: "g2", name: "Vans for Sale in Bristol", url: "https://www.facebook.com/groups/283077158460582/", pipeline: "new",
  postStatus: "new", archived: true, archivedAt: "2026-11-27T09:00:00Z", archiveReason: "Outside area", status: "Amber",
  joined: null, rent2buy: true, finance: false, area: "",
};
const vanityOnly = {
  id: "g3", name: "The Southampton (England) Area Local Businesses and Services",
  url: "https://www.facebook.com/groups/TheSouthamptonAreaLocalBusinessandServices/", pipeline: "proven",
  postStatus: "awaiting", postCount: 2, archived: false, joined: true, rent2buy: true,
};

describe("Meta Muse CSV parsing", () => {
  it("reads quoted fields, commas, emoji and a byte-order mark", () => {
    const { rows, invalid } = parseMuseGroupsCsv("﻿" + csv(
      ["1", "1752026414887793", "🇬🇧 Cars for sale UK 🇬🇧", "https://www.facebook.com/groups/1752026414887793/", "119078", "UK-wide", 'Rules, with "quotes"', "None stated", "Not verified", "Group page shows 'Join group' - not a member."],
    ));
    assert.equal(invalid.length, 0);
    assert.equal(rows[0].groupId, "1752026414887793");
    assert.equal(rows[0].members, 119078);
    assert.equal(rows[0].advertisingRules, 'Rules, with "quotes"');
    assert.equal(rows[0].url, "https://www.facebook.com/groups/1752026414887793/");
    assert.equal(museRowMembership(rows[0]), "not_member");
  });

  it("refuses a file without group IDs or URLs and skips rows that have neither", () => {
    assert.throws(() => parseMuseGroupsCsv('"Name","Members"\r\n"x","1"'), /Group ID or Facebook URL/);
    const { rows, invalid } = parseMuseGroupsCsv(csv(["1", "", "No link", "", "10", "", "", "", "", ""]));
    assert.equal(rows.length, 0);
    assert.equal(invalid.length, 1);
  });
});

describe("Meta Muse advertising flags", () => {
  it("separates groups that ban business adverts from ones with posting limits", () => {
    const banned = { advertisingRules: "NO business or trade adverts for selling your products. Personal items only." };
    const limited = { advertisingRules: "Share one post a week.", postingRestrictions: "One post per week" };
    assert.equal(museAdvertisingFit(museAdvertisingFlags(banned)), "unsuitable");
    assert.deepEqual(museAdvertisingFlags(limited), ["frequency_limit"]);
    assert.equal(museAdvertisingFit(museAdvertisingFlags({ advertisingRules: "No relevant rules returned.", postingRestrictions: "None stated" })), "ok");
    assert.ok(museAdvertisingFlags({ advertisingRules: "No posting: Services / Finance deals / Insurance links - finance deals banned." }).includes("finance_deals_banned"));
  });
});

describe("Meta Muse import merge", () => {
  const joinedFile = (rows) => ({ name: "memberships.csv", membership: "auto", ...parseMuseGroupsCsv(csv(...rows)) });

  it("matches by numeric ID and preserves status, posting history, approvals and eligibility", () => {
    const file = joinedFile([["1", "443205096907377", "SOUTHAMPTON BUYING AND SELLING", "https://facebook.com/groups/443205096907377/", "17000", "Southampton", "No relevant rules returned.", "None stated", "Not verified", "Confirmed from your account"]]);
    const { groups, report } = mergeMuseGroupImport([proven], [file], NOW);
    assert.equal(groups.length, 1);
    assert.equal(report.matched.length, 1);
    const group = groups[0];
    for (const field of ["pipeline", "postStatus", "postCount", "acceptedPostCount", "lastPostedAt", "lastAcceptedAt", "postingMode", "postingCheckedAt", "status", "url", "archived"]) {
      assert.deepEqual(group[field], proven[field], field);
    }
    assert.equal(group.members, "17,000 members");
    assert.equal(group.area, "Southampton");
    assert.equal(group.muse.membership, "member");
    assert.equal(group.muse.importedAt, NOW.toISOString());
  });

  it("keeps archived groups archived and never adds a second copy", () => {
    const file = joinedFile([["7", "283077158460582", "Vans for Sale in Bristol", "https://facebook.com/groups/283077158460582/", "15000", "Bristol", "Not for advertising your businesses.", "None stated", "Not verified", "Confirmed"]]);
    const { groups, report } = mergeMuseGroupImport([archived], [file], NOW);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].archived, true);
    assert.equal(groups[0].archiveReason, "Outside area");
    assert.equal(report.archivedKept.length, 1);
    assert.equal(groups[0].rent2buy, true);
  });

  it("adds new groups as untested, and a not-joined group can never be Ready to Test", () => {
    const joined = joinedFile([["15", "1291175074282930", "FaceBay Hampshire.. Sell Anything", "https://facebook.com/groups/1291175074282930/", "28000", "Hampshire", "No relevant rules returned.", "None stated", "Not verified", "Confirmed from your account"]]);
    const notJoined = { name: "additional.csv", membership: "auto", ...parseMuseGroupsCsv(csv(["8", "1752026414887793", "Cars for sale UK", "https://www.facebook.com/groups/1752026414887793/", "119078", "UK-wide", "No rules section was shown.", "None stated", "Not verified", "Group page shows 'Join group' - not a member."])) };
    const { groups, report } = mergeMuseGroupImport([], [joined, notJoined], NOW);
    assert.equal(report.added.length, 2);
    const joinedGroup = groups.find((group) => group.groupId === "1291175074282930");
    const notJoinedGroup = groups.find((group) => group.groupId === "1752026414887793");
    assert.equal(joinedGroup.pipeline, "new");
    assert.equal(joinedGroup.joined, true);
    assert.equal(joinedGroup.postingMode, undefined);
    assert.equal(notJoinedGroup.joined, false);
    assert.equal(notJoinedGroup.postingMode, "join_required");
    assert.equal(groups.filter(isReadyToTest).length, 0);
    // Both still go to Check All Groups for a live check.
    assert.equal(groupCheckQueue(groups, "rent2buy", NOW).length, 2);
  });

  it("marks groups whose rules ban business adverts Red when adding them", () => {
    const file = joinedFile([["60", "1382996748628022", "FOR SALE IN DORSET. WITH RULES!", "https://facebook.com/groups/1382996748628022/", "23000", "Dorset", "NO business or trade adverts. Personal items only.", "Max 2 posts per day", "Not verified", "Confirmed"]]);
    const { groups } = mergeMuseGroupImport([], [file], NOW);
    assert.equal(groups[0].status, "Red");
    assert.equal(groups[0].muse.fit, "unsuitable");
  });

  it("holds a same-name group when the stored copy's Facebook ID is unknown", () => {
    const file = joinedFile([["20", "957295227644424", "The Southampton (England) Area Local Businesses and Services", "https://facebook.com/groups/957295227644424/", "10000", "Southampton", "Local businesses only.", "None stated", "Not verified", "Confirmed"]]);
    const { groups, report } = mergeMuseGroupImport([vanityOnly], [file], NOW);
    assert.equal(groups.length, 1);
    assert.equal(report.held.length, 1);
    assert.equal(report.held[0].possibleMatches[0].url, vanityOnly.url);
  });

  it("records a membership disagreement without changing the CRM's evidence", () => {
    const notJoined = { name: "additional.csv", membership: "auto", ...parseMuseGroupsCsv(csv(["1", "443205096907377", "Southampton", "https://www.facebook.com/groups/443205096907377/", "17000", "Southampton", "", "None stated", "", "Group page shows 'Join group' - not a member."])) };
    const { groups, report } = mergeMuseGroupImport([proven], [notJoined], NOW);
    assert.equal(report.conflicts.length, 1);
    assert.equal(groups[0].joined, true);
    assert.equal(groups[0].postingMode, "normal");
    assert.equal(groups[0].muse.membership, "not_member");
  });

  it("is safe to run again: a repeat import updates the same records", () => {
    const file = joinedFile([["15", "1291175074282930", "FaceBay Hampshire", "https://facebook.com/groups/1291175074282930/", "28000", "Hampshire", "", "None stated", "", "Confirmed"]]);
    const first = mergeMuseGroupImport([proven], [file], NOW);
    const second = mergeMuseGroupImport(first.groups, [file], new Date("2026-11-29T09:00:00Z"));
    assert.equal(second.groups.length, 2);
    assert.equal(second.report.added.length, 0);
    assert.equal(second.report.matched.length, 1);
  });
});
