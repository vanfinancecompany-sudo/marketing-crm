import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildMarketplaceGroupPlan,
  marketplaceExclusion,
  MARKETPLACE_GROUP_LIMIT,
} from "../services/marketplaceGroupSelection.js";
import { applyMarketplaceDistribution, mergeMarketplaceHistory } from "../lib/marketplaceGroupHistory.js";
import { preserveNewerPostState } from "../api/facebook-groups-state.js";

const NOW = new Date("2026-11-29T12:00:00Z");
const daysAgo = (days) => new Date(NOW.getTime() - days * 86400000).toISOString();
let counter = 0;
const group = (overrides = {}) => {
  counter += 1;
  return {
    name: `Southampton Buy and Sell ${counter}`,
    url: `https://www.facebook.com/groups/${100000000 + counter}/`,
    rent2buy: true, finance: false, joined: true, status: "Amber", archived: false,
    pipeline: "new", postStatus: "new", members: "10,000 members", area: "Southampton",
    ...overrides,
  };
};
const opts = { pipeline: "rent2buy", registration: "AB12CDE", now: NOW };

describe("Marketplace group eligibility", () => {
  it("offers a joined local selling group", () => {
    assert.equal(marketplaceExclusion(group(), opts), null);
  });

  it("leaves out archived, Red, not-joined, unavailable and rejected groups", () => {
    assert.equal(marketplaceExclusion(group({ archived: true }), opts), "archived");
    assert.equal(marketplaceExclusion(group({ status: "Red" }), opts), "marked Red");
    assert.equal(marketplaceExclusion(group({ joined: false }), opts), "not joined");
    assert.equal(marketplaceExclusion(group({ postingMode: "join_required" }), opts), "not joined");
    assert.equal(marketplaceExclusion(group({ postingMode: "posting_off" }), opts), "unavailable or posting off");
    assert.equal(marketplaceExclusion(group({ rejectedPostCount: 2 }), opts), "posts rejected before");
    assert.equal(marketplaceExclusion(group({ rent2buy: false, finance: true }), opts), "other product");
  });

  it("respects the advertising restrictions Muse recorded", () => {
    for (const [flag, reason] of [["business_ads_banned", "rules ban business adverts"], ["personal_items_only", "personal items only"], ["cars_only", "cars only (no vans)"], ["trade_membership_required", "needs paid trade membership"], ["finance_deals_banned", "finance deals banned"], ["price_cap", "price limit in the rules"]]) {
      assert.equal(marketplaceExclusion(group({ muse: { flags: [flag], fit: "caution" } }), opts), reason, flag);
    }
    assert.equal(marketplaceExclusion(group({ muse: { flags: ["local_businesses_only"], fit: "caution" } }), opts), null);
  });

  it("keeps to the Rent2Buy area and the UK", () => {
    assert.equal(marketplaceExclusion(group({ name: "vans for sale kent", area: "Kent", muse: { flags: ["outside_coverage"], fit: "caution" } }), opts), "outside the Rent2Buy area");
    assert.equal(marketplaceExclusion(group({ name: "Langley & Surrey and Fraser Valley Community Buy & Sell", area: "" }), opts), "outside the UK");
    assert.equal(marketplaceExclusion(group({ name: "Vans For Sale UK", area: "UK-wide", muse: { flags: [], fit: "ok" } }), opts), null);
  });

  it("does not list the same van in a group twice within 14 days, and honours posting-frequency rules", () => {
    const listed = group({ marketplaceHistory: [{ at: daysAgo(3), registration: "AB12 CDE", jobId: "j1" }] });
    assert.equal(marketplaceExclusion(listed, opts), "this van was listed there recently");
    assert.equal(marketplaceExclusion(listed, { ...opts, registration: "ZZ99ZZZ" }), null);
    const weekly = group({ muse: { flags: ["frequency_limit"], fit: "caution" }, lastPostedAt: daysAgo(2) });
    assert.equal(marketplaceExclusion(weekly, opts), "posting frequency limit");
    assert.equal(marketplaceExclusion({ ...weekly, lastPostedAt: daysAgo(9) }, opts), null);
  });
});

describe("Marketplace group plan", () => {
  it("drops groups whose names are shared by another eligible group", () => {
    const plan = buildMarketplaceGroupPlan([
      group({ name: "Vans For Sale UK", members: "130K members" }),
      group({ name: "Vans for sale UK!", members: "4K members" }),
      group({ name: "Totton Buy and Sell" }),
    ], { pipeline: "rent2buy", registration: "AB12CDE" }, NOW);
    assert.deepEqual(plan.candidates.map((item) => item.name), ["Totton Buy and Sell"]);
    assert.equal(plan.excluded["same name as another group"], 2);
    assert.equal(plan.limit, MARKETPLACE_GROUP_LIMIT);
  });

  it("ranks proven local groups first and rotates recently used groups down", () => {
    const proven = group({ name: "Southampton Vans Buy and Sell", pipeline: "proven", acceptedPostCount: 3 });
    const fresh = group({ name: "Totton Buy and Sell" });
    const usedYesterday = group({ name: "Eastleigh Buy and Sell", lastMarketplaceListedAt: daysAgo(0.5), marketplaceHistory: [{ at: daysAgo(0.5), registration: "XX11XXX", jobId: "j0" }] });
    const plan = buildMarketplaceGroupPlan([usedYesterday, fresh, proven], { pipeline: "rent2buy", registration: "AB12CDE" }, NOW);
    assert.deepEqual(plan.candidates.map((item) => item.name), ["Southampton Vans Buy and Sell", "Totton Buy and Sell", "Eastleigh Buy and Sell"]);
    assert.ok(plan.candidates[0].key.startsWith("https://www.facebook.com/groups/"));
  });
});

describe("Marketplace distribution history", () => {
  it("records a listing once per job and keeps the newest first", () => {
    const once = applyMarketplaceDistribution({ name: "G" }, { jobId: "j1", registration: "ab12 cde", publishedAt: daysAgo(1) });
    const twice = applyMarketplaceDistribution(once, { jobId: "j1", registration: "ab12 cde", publishedAt: daysAgo(1) });
    const next = applyMarketplaceDistribution(twice, { jobId: "j2", registration: "zz99zzz", publishedAt: daysAgo(0) });
    assert.equal(twice.marketplaceHistory.length, 1);
    assert.equal(next.marketplaceHistory.length, 2);
    assert.equal(next.lastMarketplaceRegistration, "ZZ99ZZZ");
  });

  it("is not lost when an older copy of the group is saved from another page", () => {
    const stored = applyMarketplaceDistribution({ name: "G", pipeline: "proven" }, { jobId: "j9", registration: "AB12CDE", publishedAt: daysAgo(0) });
    const staleIncoming = { name: "G", pipeline: "proven", note: "edited" };
    const merged = mergeMarketplaceHistory(staleIncoming, stored);
    assert.equal(merged.marketplaceHistory.length, 1);
    const row = preserveNewerPostState({ group_key: "k", state: staleIncoming }, { group_key: "k", state: stored });
    assert.equal(row.state.marketplaceHistory[0].jobId, "j9");
    assert.equal(row.state.note, "edited");
  });
});
