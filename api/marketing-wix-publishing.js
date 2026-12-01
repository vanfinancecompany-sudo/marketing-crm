import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { WixPublishingError, wixPublishingConfiguration } from "../lib/wixPublishing.js";
import { createOrUpdateKnowledgeRichContentDraft } from "../lib/wixKnowledgeRichContentPublishing.js";
import { evaluatePublishingSafety } from "../lib/publishingSafety.js";
import { londonDateKey } from "../lib/marketingDailyOperations.js";
import { articleContentHash } from "../lib/editorialIntelligence.js";
import { hasWixWarningAcknowledgement, wixPublishingRevision } from "../lib/wixPublishingAcknowledgement.js";

const API_KEY_HEADER = "x-marketing-customer-database-key";
const clean = (value, limit = 5000) => String(value || "").trim().slice(0, limit);
class ApiError extends Error { constructor(status, message, type = "api") { super(message); this.status = status; this.type = type; } }
function authorize(request) { const expected = clean(process.env.MARKETING_CUSTOMER_DATABASE_API_KEY, 10000); const header = clean(request.headers?.[API_KEY_HEADER], 10000); const authorization = clean(request.headers?.authorization, 10000); const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : ""; return Boolean(expected && (header === expected || bearer === expected)); }
function getSupabase() { const url = clean(process.env.SUPABASE_URL, 2000); const key = clean(process.env.SUPABASE_SERVICE_ROLE_KEY, 10000); if (!url || !key) throw new ApiError(500, "Supabase is not configured.", "configuration"); return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }); }
function parseBody(request) { if (!request.body) return {}; if (typeof request.body === "string") { try { return JSON.parse(request.body); } catch { throw new ApiError(400, "The request body is not valid JSON.", "validation"); } } return request.body; }
function data(result, fallback) { if (result.error) throw new ApiError(500, result.error.message || fallback); return result.data; }

function linkDiagnosticMessage(error, article = {}) {
  const skipped = Array.isArray(error?.details?.suggestions_skipped) ? error.details.suggestions_skipped : [];
  if (!skipped.length) return clean(error?.message, 1000) || "Wix draft creation failed.";
  const reasonLabels = {
    anchor_text_not_found: "anchor text is not present in the current saved article",
    anchor_already_linked: "anchor text is already linked to a different URL",
    unsafe_or_malformed_url: "destination URL is unsafe or malformed",
    empty_anchor_text: "anchor text is empty",
  };
  const summary = skipped.slice(0, 5).map((item) => `“${clean(item.anchor_text, 160) || "(empty anchor)"}” — ${reasonLabels[item.reason] || clean(item.reason, 120) || "not inserted"}`).join("; ");
  const articleLabel = clean(article.title, 180) ? ` for “${clean(article.title, 180)}”` : "";
  return `Accepted link suggestions produced zero Wix LINK decorations${articleLabel}. Skipped: ${summary}. Reanalyse the current saved article, review the new suggestions, then retry the Wix draft.`;
}

function draftSyncEvent(articleId, result, eventKey) {
  return {
    event_type: "system",
    article_id: articleId,
    summary: result.operation === "created" ? "Wix CMS draft created for editorial review." : "Existing Wix CMS item staged as a pending draft for editorial review.",
    details: {
      event_key: eventKey,
      action: result.operation === "created" ? "wix_draft_created" : "wix_draft_updated",
      wix_item_id: result.itemId,
      wix_collection_id: result.collectionId,
      wix_draft_collection_id: result.draftCollectionId,
      wix_server_state: result.serverState,
      wix_sync_status: result.syncStatus,
      payload_version: result.payloadVersion,
      content_field_type: result.contentFieldType,
      content_field_id: result.contentFieldId,
      accepted_suggestions_loaded: result.diagnostics?.accepted_suggestions_loaded || [],
      suggestions_successfully_inserted: result.diagnostics?.suggestions_successfully_inserted || [],
      suggestions_skipped: result.diagnostics?.suggestions_skipped || [],
      final_link_decoration_count: result.diagnostics?.final_link_decoration_count || 0,
      duplicate_next_step_prevented: result.diagnostics?.duplicate_next_step_prevented === true,
      preserved_manual_featured_image: result.diagnostics?.preserved_manual_featured_image === true,
      table_conversion_warnings: result.tableConversionWarnings || [],
      automatic_publication: false,
      pending_draft: true,
    },
  };
}

function initialDraftActivity(article, result, syncedAt) {
  if (article.wix_item_id ||
      (result.operation !== "created" && (result.serverState !== "DRAFT" || result.itemId !== article.id))) return null;
  return {
    activity_date: londonDateKey(new Date(syncedAt)), activity_type: "knowledge_hub_article", quantity: 1,
    source: "knowledge_hub_wix_draft", source_id: article.id,
    metadata: { article_id: article.id, article_title: article.title, wix_item_id: result.itemId,
      wix_sync_status: result.syncStatus, created_or_updated: "created", wix_server_state: result.serverState },
  };
}

export async function recoverPendingDraftAudit(supabase, article) {
  const receipt = article.wix_audit_pending;
  if (!receipt) return "";
  try {
    const event = await supabase.from("knowledge_editorial_events").insert(receipt.event);
    if (event.error && event.error.code !== "23505") throw event.error;
    if (receipt.activity) {
      const activity = await supabase.from("marketing_daily_activity_events").insert(receipt.activity);
      if (activity.error && activity.error.code !== "23505") throw activity.error;
    }
    data(await supabase.from("knowledge_articles").update({ wix_audit_pending: null })
      .eq("id", article.id).contains("wix_audit_pending", { event: { details: { event_key: receipt.event.details.event_key } } }),
    "Could not clear the Wix draft audit receipt.");
    return "";
  } catch (error) {
    console.error("WIX DRAFT AUDIT PENDING", { article_id: article.id, code: error.code });
    return "Wix draft saved. Its CRM audit is pending and can be retried without writing to Wix.";
  }
}

export async function loadAcceptedWixLinks(supabase, articleId) {
  return data(await supabase.from("knowledge_internal_link_suggestions")
    .select("id,status,anchor_text,destination_url").eq("article_id", articleId).eq("status", "accepted"),
  "Accepted internal links could not be loaded.") || [];
}

export async function publishKnowledgeArticleToWix({ supabase, articleId, approvedRevision, environment = process.env, fetchImpl = fetch }) {
  if (!clean(articleId, 100)) throw new ApiError(400, "Article id is required.", "validation");
  const article = data(await supabase.from("knowledge_articles").select("*").eq("id", articleId).single(), "Article could not be found.");
  if (article.status !== "approved") throw new ApiError(400, "Only approved Knowledge Hub articles can be sent to Wix.", "validation");
  if (article.wix_sync_status === "pending" && Date.now() - Date.parse(article.updated_at) < 5 * 60000) {
    throw new ApiError(409, "A Wix draft export is already running.", "validation");
  }

  const [suggestions, assessmentResult, businessKnowledgeResult] = await Promise.all([
    loadAcceptedWixLinks(supabase, article.id),
    supabase.from("knowledge_article_editorial_assessments").select("*").eq("article_id", article.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("knowledge_business_sections").select("section_key,content,entries,active").eq("active", true).order("sort_order", { ascending: true }),
  ]);
  const assessment = data(assessmentResult, "Editorial assessment could not be loaded.");
  const businessKnowledge = data(businessKnowledgeResult, "Business Knowledge could not be loaded.") || [];
  const safety = evaluatePublishingSafety(article, { assessment, businessKnowledge, currentContentHash: articleContentHash(article) });
  if (safety.hard_blocked) throw new ApiError(409, `Wix export is blocked. ${safety.hard_block_reasons.join(" ")}`, "validation");
  if (approvedRevision && approvedRevision !== wixPublishingRevision(article, suggestions)) {
    throw new ApiError(409, "Saved article or accepted links changed. Review the current draft before sending it to Wix.", "validation");
  }
  if (!hasWixWarningAcknowledgement(article, suggestions, safety.review_warnings)) {
    throw new ApiError(409, "Review and acknowledge the current article warnings before sending this draft to Wix.", "validation");
  }

  const receiptWarning = await recoverPendingDraftAudit(supabase, article);
  if (receiptWarning) throw new ApiError(503, receiptWarning, "audit_pending");
  const configuration = wixPublishingConfiguration(environment);
  const claimTime = new Date().toISOString();
  const prepared = data(await supabase.from("knowledge_articles")
    .update({ wix_sync_status: "pending", wix_last_error: "", updated_at: claimTime })
    .eq("id", article.id).eq("updated_at", article.updated_at).select("id").maybeSingle(),
  "Wix sync status could not be prepared.");
  if (!prepared) throw new ApiError(409, "The article changed before export. Reload and review it before retrying.", "validation");

  try {
    const result = await createOrUpdateKnowledgeRichContentDraft({ article, suggestions, configuration, environment, fetchImpl });
    const syncedAt = new Date().toISOString();
    const receipt = {
      event: draftSyncEvent(article.id, result, randomUUID()),
      activity: initialDraftActivity(article, result, syncedAt),
    };
    const savedArticle = data(await supabase.from("knowledge_articles").update({
      wix_item_id: result.itemId, wix_collection_id: result.collectionId, wix_draft_url: result.dashboardUrl,
      wix_sync_status: result.syncStatus, last_wix_sync_at: syncedAt, wix_payload_version: result.payloadVersion,
      wix_last_error: "", updated_at: syncedAt, wix_audit_pending: receipt,
    }).eq("id", article.id).eq("updated_at", claimTime).select().maybeSingle(),
    "The Wix draft was created, but its CRM sync result could not be saved.");
    if (!savedArticle) throw new ApiError(409, "Article changed during Wix export. Review the current draft and retry.", "validation");
    const contentOperationsWarning = await recoverPendingDraftAudit(supabase, savedArticle);
    return {
      article: contentOperationsWarning ? savedArticle : { ...savedArticle, wix_audit_pending: null },
      content_operations_warning: contentOperationsWarning,
      diagnostics: result.diagnostics,
      wix: {
        operation: result.operation,
        item_id: result.itemId,
        collection_id: result.collectionId,
        draft_collection_id: result.draftCollectionId,
        server_state: result.serverState,
        sync_status: result.syncStatus,
        synced_at: syncedAt,
        dashboard_url: result.dashboardUrl,
        content_status: result.serverState,
        content_field_type: result.contentFieldType,
        content_field_id: result.contentFieldId,
        final_link_decoration_count: result.diagnostics?.final_link_decoration_count || 0,
        duplicate_next_step_prevented: result.diagnostics?.duplicate_next_step_prevented === true,
        preserved_manual_featured_image: result.diagnostics?.preserved_manual_featured_image === true,
        table_conversion_warnings: result.tableConversionWarnings || [],
        pending_draft: true,
        published_by_this_action: false,
        live_copy_exists: result.serverState === "CHANGED",
        published: false,
      },
    };
  } catch (error) {
    const type = error.type || "api";
    const message = linkDiagnosticMessage(error, article);
    const failedAt = new Date().toISOString();
    const diagnostics = { ...(error.details || {}), article_id: clean(article.id, 200), article_title: clean(article.title, 500) };
    const cleared = error.details?.missing_stored_item && error.details.missing_stored_item === article.wix_item_id ? { wix_item_id: null, wix_draft_url: null } : {};
    const failed = await supabase.from("knowledge_articles").update({ ...cleared, wix_sync_status: "error", wix_last_error: message, last_wix_sync_at: failedAt, updated_at: failedAt }).eq("id", article.id).eq("updated_at", claimTime);
    if (failed.error) console.error("WIX FAILURE STATUS ERROR", { article_id: article.id, message: failed.error.message });
    throw new WixPublishingError(type, message, error.status || 500, diagnostics);
  }
}

export default async function handler(request, response) {
  if (request.method !== "POST") return response.status(405).json({ ok: false, message: "Method not allowed." });
  if (!authorize(request)) return response.status(401).json({ ok: false, message: "Access key not recognised." });
  let body = {};
  try {
    body = parseBody(request);
    if (body.action === "retryDraftAudit") {
      const supabase = getSupabase();
      const article = data(await supabase.from("knowledge_articles").select("*")
        .eq("id", clean(body.article_id, 100)).single(), "Article could not be found.");
      const warning = await recoverPendingDraftAudit(supabase, article);
      return response.status(warning ? 503 : 200).json({ ok: !warning, content_operations_warning: warning });
    }
    if (body.action !== "createOrUpdateDraft") throw new ApiError(400, "Unsupported Wix publishing action.", "validation");
    const result = await publishKnowledgeArticleToWix({ supabase: getSupabase(), articleId: body.article_id });
    return response.status(200).json({ ok: true, ...result });
  } catch (error) {
    const type = error.type || (error instanceof WixPublishingError ? error.type : "api");
    console.error("KNOWLEDGE WIX PUBLISHING ERROR", { action: clean(body.action, 100), article_id: clean(body.article_id, 100), type, status: error.details?.wix_status || error.status || 500, message: clean(error.message, 500), diagnostics: error.details || null });
    return response.status(error.status || 500).json({ ok: false, error_type: type, message: error.status || error instanceof WixPublishingError ? error.message : "Wix draft creation failed.", diagnostics: error.details || null });
  }
}
