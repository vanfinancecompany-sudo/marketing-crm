import {
  buildMarketingAccessHeaders,
  parseMarketingJsonResponse,
} from "./marketingAccess.js";

export async function createOrUpdateWixDraft(articleId) {
  const response = await fetch("/api/marketing-wix-publishing", {
    method: "POST",
    headers: buildMarketingAccessHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      action: "createOrUpdateDraft",
      article_id: articleId,
    }),
  });
  return parseMarketingJsonResponse(response, "Wix draft creation failed.");
}

export async function retryWixDraftAudit(articleId) {
  const response = await fetch("/api/marketing-wix-publishing", {
    method: "POST",
    headers: buildMarketingAccessHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ action: "retryDraftAudit", article_id: articleId }),
  });
  return parseMarketingJsonResponse(response, "Wix draft audit is still pending.");
}

export async function resetAcceptedInternalLinks(articleId) {
  const response = await fetch("/api/marketing-internal-link-reset", {
    method: "POST",
    headers: buildMarketingAccessHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ article_id: articleId }),
  });
  return parseMarketingJsonResponse(response, "Accepted internal links could not be reset.");
}
