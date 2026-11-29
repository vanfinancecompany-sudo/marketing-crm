import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../browser-extension/marketplace-helper/marketplace-groups.js", import.meta.url), "utf8");
const context = {};
vm.runInNewContext(source, { globalThis: context });
const G = context.VFCMarketplaceGroups;

const candidate = (name, members, extra = {}) => ({ name, matchName: G.normaliseGroupName(name), members, key: `https://www.facebook.com/groups/${name.length}${members}/`, ...extra });
const row = (name, members, checked = false) => ({ name, members, checked });

describe("Facebook Step 2 text", () => {
  it("reads Facebook's member counts and its stated group limit", () => {
    assert.equal(G.parseMemberCount("17.2K members"), 17200);
    assert.equal(G.parseMemberCount("955 members"), 955);
    assert.equal(G.parseMemberCount("1.1M members"), 1100000);
    assert.equal(G.limitFromText("List in your groups\nYou can list in up to 20 groups."), 20);
    assert.equal(G.limitFromText("You can list in up to 15 groups.", 20), 15);
    assert.equal(G.limitFromText("no limit text", 20), 20);
  });
});

describe("Step 2 group choice", () => {
  const plan = {
    limit: 20,
    candidates: [
      candidate("SOUTHAMPTON BUYING AND SELLING", 17000),
      candidate("Poole & Bournemouth Marketplace", 9000),
      candidate("Dorset Buy and Sell", 13000),
      candidate("Bournemouth Buy & Sell", 15000),
    ],
  };

  it("ticks only CRM-approved groups, in the CRM's order, and never unrelated groups", () => {
    const offered = [
      row("Marine Fish and Reef UK", 20400),
      row("Dorset Buy and Sell", 13600),
      row("Poole & Bournemouth Marketplace 🇬🇧", 9200),
      row("SOUTHAMPTON BUYING AND SELLING", 17200),
      row("Cosplay UK", 50500),
    ];
    const choice = G.chooseGroups(offered, plan, 20);
    assert.deepEqual([...choice.toTick.map((item) => offered[item.index].name)], ["SOUTHAMPTON BUYING AND SELLING", "Poole & Bournemouth Marketplace 🇬🇧", "Dorset Buy and Sell"]);
    assert.equal(choice.skipped["not a suitable CRM group"], 2);
  });

  it("skips a name that appears twice on Facebook's list", () => {
    const offered = [row("Dorset Buy and Sell", 13600), row("Dorset Buy & Sell", 900)];
    const choice = G.chooseGroups(offered, plan, 20);
    assert.equal(choice.toTick.length, 0);
    assert.equal(choice.skipped["ambiguous group name"], 2);
  });

  it("skips a name the CRM plan holds twice", () => {
    const doubled = { limit: 20, candidates: [candidate("Vans For Sale UK", 130000), candidate("Vans For Sale UK", 4000)] };
    const choice = G.chooseGroups([row("Vans For Sale UK", 130400)], doubled, 20);
    assert.equal(choice.toTick.length, 0);
    assert.equal(choice.skipped["ambiguous group name"], 1);
  });

  it("uses member counts to confirm a name match, not to make one", () => {
    const choice = G.chooseGroups([row("Bournemouth Buy & Sell", 900)], plan, 20);
    assert.equal(choice.toTick.length, 0);
    assert.equal(choice.skipped["member count does not match"], 1);
    const unknownCount = G.chooseGroups([row("Bournemouth Buy & Sell", 0)], plan, 20);
    assert.equal(unknownCount.toTick.length, 1);
    const sameCountOtherName = G.chooseGroups([row("Bournemouth Car Boot", 15000)], plan, 20);
    assert.equal(sameCountOtherName.toTick.length, 0);
  });

  it("stays within Facebook's limit, counting groups already ticked", () => {
    const many = { limit: 20, candidates: Array.from({ length: 30 }, (_, i) => candidate(`Hampshire Buy and Sell ${i}`, 5000)) };
    const offered = many.candidates.map((item) => row(item.name, 5000));
    offered[29].checked = true;
    const choice = G.chooseGroups(offered, many, 20);
    assert.equal(choice.toTick.length, 19);
    assert.equal(choice.alreadyTicked, 1);
    assert.equal(choice.skipped["over Facebook's limit"], 10);
    assert.equal(G.chooseGroups(offered, many, 5).toTick.length, 4);
  });

  it("does nothing without a CRM plan", () => {
    const choice = G.chooseGroups([row("Dorset Buy and Sell", 13600)], null, 20);
    assert.equal(choice.toTick.length, 0);
  });
});
