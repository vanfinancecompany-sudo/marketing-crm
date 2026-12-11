// Authenticated client service for the SEO Ranking Centre API.
import {
  MARKETING_ACCESS_HEADER,
  getStoredMarketingAccessKey,
  parseMarketingJsonResponse,
} from "./marketingAccess.js";

function authHeaders(extra = {}) {
  const key = getStoredMarketingAccessKey();
  return {
    ...(key ? { [MARKETING_ACCESS_HEADER]: key } : {}),
    ...extra,
  };
}

function buildQuery(params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  return sp.toString();
}

export async function fetchSeoOverview({ site = "vanfinance", device = "all", days = 90 } = {}) {
  const qs = buildQuery({ action: "overview", site, device, days });
  const response = await fetch(`/api/seo-ranking-centre?${qs}`, {
    cache: "no-store",
    headers: authHeaders(),
  });
  return parseMarketingJsonResponse(response, "Could not load SEO Ranking Centre overview.");
}

export async function fetchSeoKeywords(params = {}) {
  const qs = buildQuery({ action: "keywords", ...params });
  const response = await fetch(`/api/seo-ranking-centre?${qs}`, {
    cache: "no-store",
    headers: authHeaders(),
  });
  return parseMarketingJsonResponse(response, "Could not load SEO keywords.");
}

export async function downloadSeoKeywordsCsv(params = {}) {
  const qs = buildQuery({ action: "keywords", format: "csv", ...params });
  const response = await fetch(`/api/seo-ranking-centre?${qs}`, {
    cache: "no-store",
    headers: authHeaders(),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || err.message || "Could not export SEO keywords CSV.");
  }
  const csvText = await response.text();
  const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `seo-keywords-${params.site || "site"}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function fetchSeoKeywordDetail({ site = "vanfinance", queryId, days = 180 } = {}) {
  const qs = buildQuery({ action: "keywordDetail", site, queryId, days });
  const response = await fetch(`/api/seo-ranking-centre?${qs}`, {
    cache: "no-store",
    headers: authHeaders(),
  });
  return parseMarketingJsonResponse(response, "Could not load keyword history.");
}

export async function fetchSeoOpportunities({ site = "vanfinance", device = "all", minImpressions = 20 } = {}) {
  const qs = buildQuery({ action: "opportunities", site, device, minImpressions });
  const response = await fetch(`/api/seo-ranking-centre?${qs}`, {
    cache: "no-store",
    headers: authHeaders(),
  });
  return parseMarketingJsonResponse(response, "Could not load SEO opportunities and warnings.");
}

export async function verifyGscAndMeasureSample() {
  const response = await fetch("/api/seo-ranking-centre", {
    method: "POST",
    cache: "no-store",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ action: "verifySample" }),
  });
  return parseMarketingJsonResponse(response, "Could not verify Google Search Console access and save sample measurement.");
}

const ACTION_FALLBACK_ERRORS = Object.freeze({
  manualRefresh: "Could not refresh Google Search Console rankings.",
  verifySample: "Could not verify Google Search Console access and save sample measurement.",
  toggleFavourite: "Could not update keyword watchlist star.",
  setCategory: "Could not update keyword category.",
  addTargetKeyword: "Could not add target keyword.",
  saveCategory: "Could not save keyword category.",
  reclassifySite: "Could not reclassify site keywords.",
  setBackfillMode: "Could not update historical backfill status.",
});

export async function postSeoAction(body = {}, { fallbackMessage } = {}) {
  const response = await fetch("/api/seo-ranking-centre", {
    method: "POST",
    cache: "no-store",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  const fallback = fallbackMessage || ACTION_FALLBACK_ERRORS[body?.action] || "Could not complete SEO Ranking Centre request.";
  const cloned = response.clone();
  try {
    return await parseMarketingJsonResponse(response, fallback);
  } catch (err) {
    const payload = await cloned.json().catch(() => null);
    if (payload && typeof payload === "object") {
      err.payload = payload;
      const siteErr = Array.isArray(payload.sites)
        ? payload.sites.map((s) => s?.error || s?.incomplete_reason || (s?.reason === "already_running" ? "A sync is already running for this website." : "")).filter(Boolean).join(" · ")
        : "";
      if (siteErr && (!payload.error && !payload.message)) {
        err.message = siteErr;
      }
    }
    throw err;
  }
}
