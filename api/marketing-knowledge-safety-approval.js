import { createClient } from "@supabase/supabase-js";
import { calculateKnowledgeQualityChecks, validateKnowledgeArticle } from "../lib/knowledgeHub.js";
import { renderKnowledgePreviewHtml } from "../lib/markdownTables.js";
import { articleContentHash } from "../lib/editorialIntelligence.js";
import { evaluatePublishingSafety } from "../lib/publishingSafety.js";
import { loadAcceptedWixLinks, publishKnowledgeArticleToWix } from "./marketing-wix-publishing.js";
import { wixPublishingRevision } from "../lib/wixPublishingAcknowledgement.js";

const API_KEY_HEADER = "x-marketing-customer-database-key";
const clean = (value, limit = 150000) => String(value || "").trim().slice(0, limit);
class ApiError extends Error { constructor(status, message, details = {}) { super(message); this.status = status; this.details = details; } }
function authorize(request) { const expected=clean(process.env.MARKETING_CUSTOMER_DATABASE_API_KEY,10000); const header=clean(request.headers?.[API_KEY_HEADER],10000); const authorization=clean(request.headers?.authorization,10000); const bearer=authorization.startsWith("Bearer ")?authorization.slice(7):""; return Boolean(expected&&(header===expected||bearer===expected)); }
function getSupabase(){if(!process.env.SUPABASE_URL||!process.env.SUPABASE_SERVICE_ROLE_KEY)throw new ApiError(500,"Supabase is not configured.");return createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});}
function parseBody(request){if(!request.body)return{};if(typeof request.body==="string"){try{return JSON.parse(request.body);}catch{throw new ApiError(400,"The request body is not valid JSON.");}}return request.body;}
function resultData(result,fallback){if(result.error)throw new ApiError(500,result.error.message||fallback);return result.data;}

function cleanArticlePayload(article={}, acknowledgement=null){
  const metadata=article.generation_metadata&&typeof article.generation_metadata==="object"?article.generation_metadata:{};
  const preview=renderKnowledgePreviewHtml(article.content_markdown);
  const payload={topic_id:article.topic_id||null,template_id:article.template_id||null,title:clean(article.title,240),slug:clean(article.slug,260),category:clean(article.category,80)||null,article_type:clean(article.article_type,80)||null,seo_title:clean(article.seo_title,240)||null,meta_description:clean(article.meta_description,500)||null,excerpt:clean(article.excerpt,2000)||null,featured_image:clean(article.featured_image,3000)||null,content_markdown:clean(article.content_markdown,150000)||null,content_html:preview.html,faq_json:Array.isArray(article.faq_json)?article.faq_json.slice(0,100):[],cta:clean(article.cta,2000)||null,internal_link_suggestions:Array.isArray(article.internal_link_suggestions)?article.internal_link_suggestions.slice(0,100):[],quality_checks:calculateKnowledgeQualityChecks(article,metadata.approximate_length),generation_metadata:{...metadata,...(preview.warnings.length?{table_conversion_warnings:preview.warnings}:{}),...(acknowledgement?{publishing_warnings_acknowledged_at:acknowledgement.acknowledged_at,publishing_warnings_acknowledged:acknowledgement.warnings}:{})},status:"approved",approved_at:new Date().toISOString(),updated_at:new Date().toISOString()};
  if (acknowledgement) {
    payload.generation_metadata.publishing_warnings_acknowledged_revision = wixPublishingRevision(payload, acknowledgement.links);
  }
  const validation=validateKnowledgeArticle(payload);if(Object.keys(validation).length)throw new ApiError(400,Object.values(validation).join(" "));return payload;
}
async function loadSafetyContext(supabase,articleIds){const [a,b]=await Promise.all([supabase.from("knowledge_article_editorial_assessments").select("*").in("article_id",articleIds).order("created_at",{ascending:false}),supabase.from("knowledge_business_sections").select("section_key,content,entries,active").eq("active",true).order("sort_order",{ascending:true})]);const assessments=resultData(a,"Editorial assessments could not be loaded.")||[];const latest=new Map();assessments.forEach((item)=>{if(!latest.has(item.article_id))latest.set(item.article_id,item);});return{latest,businessKnowledge:resultData(b,"Business Knowledge could not be loaded.")||[]};}
function evaluateCurrent(article,context){const contentHash=articleContentHash(article);return evaluatePublishingSafety({...article,content_hash:contentHash},{assessment:context.latest.get(article.id),businessKnowledge:context.businessKnowledge,currentContentHash:contentHash});}
function requireTechnicalSafety(safety){if(safety.hard_blocked)throw new ApiError(409,safety.hard_block_reasons.join(" "),safety);}
function requireWarningAcknowledgement(safety,confirmed){if(safety.review_warnings?.length&&!confirmed)throw new ApiError(409,"Review the publishing warnings and confirm that you want to continue.",safety);}
async function loadLatestArticle(supabase,articleId){return resultData(await supabase.from("knowledge_articles").select("*").eq("id",articleId).single(),"Article could not be found.");}

async function saveApprovedArticle(supabase, article, acknowledgement) {
  const saved = resultData(await supabase.from("knowledge_articles")
    .update(cleanArticlePayload(article, acknowledgement))
    .eq("id", article.id).eq("updated_at", article.updated_at).select().maybeSingle(),
  "Article could not be approved.");
  if (!saved) throw new ApiError(409, "The article changed. Reload it before approving.");
  return saved;
}

async function approveArticle(supabase, article, confirmWarnings = false) {
  if (!article?.id) throw new ApiError(400, "Article id is required.");
  const latest = await loadLatestArticle(supabase, article.id);
  const context = await loadSafetyContext(supabase, [latest.id]);
  const safety = evaluateCurrent(latest, context);
  requireTechnicalSafety(safety);
  requireWarningAcknowledgement(safety, confirmWarnings && articleContentHash(article) === articleContentHash(latest));
  const acknowledgedAt = safety.review_warnings.length ? new Date().toISOString() : null;
  const acknowledgement = acknowledgedAt ? {
    acknowledged_at: acknowledgedAt, warnings: safety.review_warnings,
    links: await loadAcceptedWixLinks(supabase, latest.id),
  } : null;
  const saved = await saveApprovedArticle(supabase, latest, acknowledgement);
  return { article: saved, safety, warnings_acknowledged_at: acknowledgedAt };
}

async function approveAndCreateWixDraft(supabase,body){
  const articleId=clean(body.article_id,100);if(!articleId)throw new ApiError(400,"Article id is required.");
  const latest=await loadLatestArticle(supabase,articleId);
  const reviewedHash=clean(body.reviewed_content_hash,200);const savedHash=articleContentHash(latest);
  if(reviewedHash&&reviewedHash!==savedHash)throw new ApiError(409,"Saved content differs from the reviewed article. Reload the current saved article before Wix export.",{reviewed_content_hash:reviewedHash,saved_content_hash:savedHash});
  const context=await loadSafetyContext(supabase,[articleId]);const safety=evaluateCurrent(latest,context);requireTechnicalSafety(safety);requireWarningAcknowledgement(safety,reviewedHash===savedHash&&(body.confirm_warnings===true||body.confirm_manual_claims===true));
  const acknowledgedAt=safety.review_warnings.length?new Date().toISOString():null;
  const links = await loadAcceptedWixLinks(supabase, articleId);
  const approvalPerformed = latest.status !== "approved";
  const saved = approvalPerformed || acknowledgedAt ? await saveApprovedArticle(supabase, latest,
    acknowledgedAt ? { acknowledged_at: acknowledgedAt, warnings: safety.review_warnings, links } : null) : latest;
  try{const wixResult=await publishKnowledgeArticleToWix({supabase,articleId,approvedRevision:wixPublishingRevision(saved,links)});const refreshed=await loadLatestArticle(supabase,articleId);return{article:refreshed,safety,wix:wixResult.wix,content_operations_warning:wixResult.content_operations_warning,approval_performed:approvalPerformed,warnings_acknowledged:Boolean(acknowledgedAt),warnings_acknowledged_at:acknowledgedAt,content_source:"current_saved_article",partial:false,live_published:false};}
  catch(error){const refreshed=await loadLatestArticle(supabase,articleId);return{article:refreshed,safety,wix:null,approval_performed:approvalPerformed,warnings_acknowledged:Boolean(acknowledgedAt),warnings_acknowledged_at:acknowledgedAt,content_source:"current_saved_article",partial:true,retry_wix:true,live_published:false,error_type:error.type||"api",message:"Article approved, but Wix draft creation failed.",wix_error:clean(error.message,1000)};}
}

async function approveArticles(supabase,articleIds){const ids=Array.isArray(articleIds)?[...new Set(articleIds.map((id)=>clean(id,100)).filter(Boolean))].slice(0,500):[];if(!ids.length)throw new ApiError(400,"Select at least one article.");const articles=resultData(await supabase.from("knowledge_articles").select("*").in("id",ids),"Articles could not be loaded.")||[];if(articles.length!==ids.length)throw new ApiError(404,"One or more articles could not be found.");const context=await loadSafetyContext(supabase,ids);const technical=[];articles.forEach((article)=>{const safety=evaluateCurrent(article,context);if(safety.hard_blocked)technical.push({article_id:article.id,title:article.title,reasons:safety.hard_block_reasons});});if(technical.length)throw new ApiError(409,`${technical.length} selected article(s) have technical errors.`,{technical});const now=new Date().toISOString();resultData(await supabase.from("knowledge_articles").update({status:"approved",approved_at:now,updated_at:now}).in("id",ids),"Articles could not be approved.");return{update:{ids,status:"approved",approved_at:now,updated_at:now}};}

export default async function handler(request,response){if(request.method!=="POST")return response.status(405).json({ok:false,message:"Method not allowed."});if(!authorize(request))return response.status(401).json({ok:false,message:"Access key not recognised."});let body={};try{body=parseBody(request);const supabase=getSupabase();let output;if(body.action==="approveArticle")output=await approveArticle(supabase,body.article,body.confirm_warnings===true||body.confirm_manual_claims===true);else if(body.action==="approveAndCreateWixDraft")output=await approveAndCreateWixDraft(supabase,body);else if(body.action==="approveArticles")output=await approveArticles(supabase,body.article_ids);else throw new ApiError(400,"Unsupported safety approval action.");return response.status(200).json({ok:true,...output});}catch(error){console.error("KNOWLEDGE SAFETY APPROVAL ERROR",{action:clean(body.action,100),status:error.status||500,message:clean(error.message,1000)});return response.status(error.status||500).json({ok:false,message:error.message||"Article approval failed.",safety:error.details||null});}}
