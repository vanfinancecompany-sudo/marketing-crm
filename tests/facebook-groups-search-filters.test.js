// Awaiting-post verification: Facebook group search filters (verified 29 Nov 2026).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../browser-extension/marketplace-helper/facebook-groups.js", import.meta.url), "utf8");

function makeSwitch(label, { stuck = false } = {}) {
  const node = {
    checked: false, clicks: 0,
    getAttribute: (name) => (name === "aria-label" ? label : name === "aria-checked" ? String(node.checked) : null),
    getBoundingClientRect: () => ({ width: 40, height: 20 }),
    click() { node.clicks += 1; if (!stuck) node.checked = true; },
  };
  return node;
}

function load({ href, switches = [], bodyText = "", onSwitchesOn, storage }) {
  const hooks = {};
  const messages = [];
  let clock = 0;
  class FastDate extends Date { static now() { clock += 500; return clock; } }
  const document = {
    body: { innerText: bodyText },
    querySelectorAll(selector) {
      if (selector === '[role="switch"]') return switches;
      return [];
    },
    getElementById: () => null,
  };
  const sandbox = {
    __VFC_FACEBOOK_GROUPS_TEST_HOOKS__: hooks,
    __VFC_FACEBOOK_GROUPS_TEST_MODE__: true,
    chrome: { runtime: { async sendMessage(message) { messages.push(message); return { ok: true }; } } },
    console, document, URL, Date: FastDate,
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    location: { href, origin: "https://www.facebook.com", pathname: new URL(href).pathname },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout(callback) { if (switches.length && switches.every((s) => s.checked) && onSwitchesOn) onSwitchesOn(document); callback(); return 1; },
    clearTimeout() {},
    ...(storage ? { sessionStorage: storage } : {}),
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox, { filename: "facebook-groups.js" });
  return { hooks, messages, document };
}

const SEARCH = "https://www.facebook.com/groups/873622722728985/search/?q=BG22XXZ";
const job = (url) => ({ groupIndex: 0, job: { id: "check-1", groups: [{ name: "Test group", url, registration: "BG22XXZ" }] } });

test("single 'View posts' layout: the switch is turned on", async () => {
  const viewPosts = makeSwitch("View posts");
  const { hooks } = load({ href: SEARCH, switches: [viewPosts] });
  const result = await hooks.applyPostSearchFilters();
  assert.equal(viewPosts.checked, true);
  assert.equal(result.layout, "view-posts");
  assert.deepEqual([...result.applied], ["View posts"]);
});

test("two-switch layout: both 'Posts You've Seen' and 'Most recent' are turned on, once each", async () => {
  const seen = makeSwitch("Posts You've Seen");
  const recent = makeSwitch("Most recent");
  recent.checked = true; // already on: must not be clicked off again
  const { hooks } = load({ href: SEARCH, switches: [seen, recent] });
  const result = await hooks.applyPostSearchFilters();
  assert.equal(result.layout, "seen-and-recent");
  assert.deepEqual([...result.applied], ["Posts You've Seen", "Most recent"]);
  assert.equal(seen.clicks, 1);
  assert.equal(recent.clicks, 0);
  assert.equal(recent.checked, true);
});

test("unrelated switches are never touched, and a switch that will not turn on is reported", async () => {
  const other = makeSwitch("Turn on notifications");
  const stuck = makeSwitch("View posts", { stuck: true });
  const { hooks } = load({ href: SEARCH, switches: [other, stuck] });
  const result = await hooks.applyPostSearchFilters();
  assert.equal(other.clicks, 0);
  assert.deepEqual([...result.failed], ["View posts"]);
});

test("filters are only used on a group search page", async () => {
  const viewPosts = makeSwitch("View posts");
  const { hooks } = load({ href: "https://www.facebook.com/groups/873622722728985/", switches: [viewPosts] });
  const result = await hooks.applyPostSearchFilters();
  assert.equal(result.layout, "not-search");
  assert.equal(viewPosts.clicks, 0);
});

test("an advert that appears only after 'View posts' is switched on is found", async () => {
  const viewPosts = makeSwitch("View posts");
  const { hooks, messages } = load({
    href: SEARCH, switches: [viewPosts], bodyText: "We didn't find anything in this group",
    onSwitchesOn(document) { document.body.innerText = "Rent2Buy advert\nREGISTRATION: BG22 XXZ\nNO CREDIT CHECK"; },
  });
  await hooks.checkPostedStatus(job("https://www.facebook.com/groups/873622722728985/"));
  const result = messages.find((m) => m.type === "GROUP_POST_STATUS_PAGE_RESULT").result;
  assert.equal(result.accepted, true);
  assert.equal(result.declined, false);
  assert.deepEqual([...result.searchFilters.applied], ["View posts"]);
});

test("no search result after the filters is 'not found yet', never declined", async () => {
  const seen = makeSwitch("Posts You've Seen");
  const recent = makeSwitch("Most recent");
  const { hooks, messages } = load({
    href: SEARCH, switches: [seen, recent],
    bodyText: "We didn't find anything in this group\nTry different keywords or remove any filters.",
  });
  await hooks.checkPostedStatus(job("https://www.facebook.com/groups/873622722728985/"));
  const result = messages.find((m) => m.type === "GROUP_POST_STATUS_PAGE_RESULT").result;
  assert.equal(result.accepted, false);
  assert.equal(result.declined, false);
  assert.equal(result.pending, false);
  assert.equal(result.unavailable, false);
  assert.equal(result.searchFilters.layout, "seen-and-recent");
});

test("a page with no filter switches still reports 'not found yet', not declined", async () => {
  const { hooks, messages } = load({ href: SEARCH, switches: [], bodyText: "" });
  await hooks.checkPostedStatus(job("https://www.facebook.com/groups/873622722728985/"));
  const result = messages.find((m) => m.type === "GROUP_POST_STATUS_PAGE_RESULT").result;
  assert.equal(result.declined, false);
  assert.equal(result.accepted, false);
  assert.equal(result.searchFilters.layout, "none");
});

function memoryStorage() {
  const data = new Map();
  return { data, getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
}

test("a page that keeps reloading on each switch click cannot loop: clicking stops after 4 runs", async () => {
  const storage = memoryStorage();
  let clicks = 0;
  for (let run = 1; run <= 6; run += 1) {
    const reloading = makeSwitch("View posts", { stuck: true });
    const { hooks } = load({ href: SEARCH, switches: [reloading], storage });
    const result = await hooks.applyPostSearchFilters();
    clicks += reloading.clicks;
    if (run > 4) assert.equal(result.stoppedAfterReloads, true);
  }
  assert.equal(clicks, 4);
});

test("the run count is cleared once a check finishes, so the next check starts fresh", async () => {
  const storage = memoryStorage();
  const { hooks } = load({ href: SEARCH, switches: [makeSwitch("View posts")], storage });
  await hooks.checkPostedStatus(job("https://www.facebook.com/groups/873622722728985/"));
  assert.equal(storage.data.size, 0);
});
