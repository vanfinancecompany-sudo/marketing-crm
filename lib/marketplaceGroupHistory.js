// Marketplace distribution history on Facebook group records (shared by the API
// and the CRM pages). A record keeps its most recent listings, newest first.
const HISTORY_LIMIT = 25;
const timeOf = (value) => Date.parse(value || "") || 0;
const clean = (value) => String(value ?? "").trim();
const registrationKey = (value) => clean(value).toUpperCase().replace(/[^A-Z0-9]/g, "");

export function marketplaceHistory(group) {
  return Array.isArray(group?.marketplaceHistory) ? group.marketplaceHistory : [];
}

// Applies a published listing's groups to the stored records (server side).
export function applyMarketplaceDistribution(state, distribution) {
  const entry = {
    at: distribution.publishedAt || new Date().toISOString(),
    registration: registrationKey(distribution.registration),
    pipeline: distribution.pipeline || "",
    jobId: clean(distribution.jobId),
    listingUrl: clean(distribution.listingUrl),
  };
  const history = marketplaceHistory(state).filter((item) => !entry.jobId || item.jobId !== entry.jobId);
  const nextHistory = [entry, ...history].sort((a, b) => timeOf(b.at) - timeOf(a.at)).slice(0, HISTORY_LIMIT);
  return {
    ...state,
    marketplaceHistory: nextHistory,
    marketplaceListCount: nextHistory.length,
    lastMarketplaceListedAt: nextHistory[0].at,
    lastMarketplaceRegistration: nextHistory[0].registration,
  };
}

// Keeps Marketplace distribution history when a full save arrives from a page that
// loaded before the latest listing: entries are combined by job ID.
export function mergeMarketplaceHistory(incomingState = {}, existingState = {}) {
  const combined = [...marketplaceHistory(existingState), ...marketplaceHistory(incomingState)];
  if (!combined.length) return incomingState;
  const byJob = new Map();
  for (const entry of combined) byJob.set(entry.jobId || `${entry.at}|${entry.registration}`, entry);
  const history = [...byJob.values()].sort((a, b) => timeOf(b.at) - timeOf(a.at)).slice(0, HISTORY_LIMIT);
  return {
    ...incomingState,
    marketplaceHistory: history,
    marketplaceListCount: history.length,
    lastMarketplaceListedAt: history[0].at,
    lastMarketplaceRegistration: history[0].registration,
  };
}
