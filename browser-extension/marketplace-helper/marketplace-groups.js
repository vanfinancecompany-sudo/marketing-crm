// Step 2 ("List in more places") group selection for new Marketplace vehicle
// listings. Loaded before facebook.js. It only ticks group checkboxes Facebook
// offers; it never clicks Publish, Next or Previous.
//
// Matching: a Facebook row is matched to a CRM candidate only when the
// normalised group name is identical, unique on the page and unique in the CRM
// plan, and the member count (when both sides have one) is consistent. Rows
// that are not in the plan (hobby groups, other regions) are never ticked.
(function (root) {
  const DEFAULT_LIMIT = 20;
  const MEMBER_RATIO = 1.6; // Facebook rounds ("17.2K"); research counts drift

  function normaliseGroupName(value) {
    return String(value || "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function parseMemberCount(text) {
    const match = String(text || "").replace(/,/g, "").match(/([0-9]+(?:\.[0-9]+)?)\s*([km])?\s*members?/i);
    if (!match) return 0;
    const scale = /m/i.test(match[2] || "") ? 1e6 : /k/i.test(match[2] || "") ? 1e3 : 1;
    return Math.round(Number(match[1]) * scale);
  }

  function membersConsistent(offered, planned) {
    if (!offered || !planned) return true;
    const ratio = Math.max(offered, planned) / Math.min(offered, planned);
    return ratio <= MEMBER_RATIO;
  }

  // Facebook states its own limit on the page ("You can list in up to 20 groups.").
  function limitFromText(text, fallback = DEFAULT_LIMIT) {
    const match = String(text || "").match(/up to\s+(\d{1,3})\s+groups/i);
    const pageLimit = match ? Number(match[1]) : 0;
    return Math.max(0, Math.min(fallback || DEFAULT_LIMIT, pageLimit || fallback || DEFAULT_LIMIT));
  }

  // offered: [{ name, members, checked }]; plan: { limit, candidates: [...] } from the CRM.
  // Returns { toTick: [{ index, candidate }], skipped: { reason: count }, limit }.
  function chooseGroups(offered, plan, pageLimit) {
    const candidates = Array.isArray(plan?.candidates) ? plan.candidates : [];
    const limit = Math.min(Number(plan?.limit) || DEFAULT_LIMIT, pageLimit || DEFAULT_LIMIT);
    const skipped = {};
    const skip = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };

    const planByName = new Map();
    for (const candidate of candidates) {
      const key = normaliseGroupName(candidate.matchName || candidate.name);
      if (!key) continue;
      planByName.set(key, planByName.has(key) ? null : candidate); // null marks a duplicate name
    }
    const pageCounts = new Map();
    offered.forEach((row) => {
      const key = normaliseGroupName(row.name);
      pageCounts.set(key, (pageCounts.get(key) || 0) + 1);
    });

    const alreadyTicked = offered.filter((row) => row.checked).length;
    const matches = [];
    offered.forEach((row, index) => {
      if (row.checked) return;
      const key = normaliseGroupName(row.name);
      if (!key || !planByName.has(key)) { skip("not a suitable CRM group"); return; }
      const candidate = planByName.get(key);
      if (!candidate || pageCounts.get(key) > 1) { skip("ambiguous group name"); return; }
      if (!membersConsistent(row.members, Number(candidate.members) || 0)) { skip("member count does not match"); return; }
      matches.push({ index, candidate, rank: candidates.indexOf(candidate) });
    });
    matches.sort((a, b) => a.rank - b.rank);
    const room = Math.max(0, limit - alreadyTicked);
    if (matches.length > room) skipped["over Facebook's limit"] = matches.length - room;
    return { toTick: matches.slice(0, room), skipped, limit, alreadyTicked };
  }

  // ---- Facebook DOM (verified 28 Nov 2026: div[role=checkbox] rows under "List in your groups") ----

  function isListInMorePlaces(doc) {
    const text = doc.body?.innerText || "";
    return /list in more places/i.test(text) && /list in your groups/i.test(text);
  }

  function groupRowFor(checkbox) {
    let node = checkbox;
    for (let depth = 0; depth < 8 && node; depth += 1) {
      node = node.parentElement;
      if (node && /members/i.test(node.innerText || "")) return node;
    }
    return null;
  }

  function readOfferedGroups(doc) {
    const rows = [];
    for (const checkbox of doc.querySelectorAll('[role="checkbox"]')) {
      const row = groupRowFor(checkbox);
      if (!row) continue; // the locked "Marketplace" option has no member count
      const lines = String(row.innerText || "").split("\n").map((line) => line.trim()).filter(Boolean);
      const name = lines.find((line) => !/members/i.test(line) && !/^[·•]?\s*(public|private)$/i.test(line)) || "";
      rows.push({
        name,
        members: parseMemberCount(lines.find((line) => /members/i.test(line)) || ""),
        checked: checkbox.getAttribute("aria-checked") === "true",
        disabled: checkbox.getAttribute("aria-disabled") === "true",
        checkbox,
      });
    }
    return rows;
  }

  root.VFCMarketplaceGroups = {
    DEFAULT_LIMIT,
    normaliseGroupName,
    parseMemberCount,
    membersConsistent,
    limitFromText,
    chooseGroups,
    isListInMorePlaces,
    readOfferedGroups,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
