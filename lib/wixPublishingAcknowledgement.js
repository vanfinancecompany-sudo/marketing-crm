import { createHash } from "node:crypto";

export function wixPublishingRevision(article, acceptedLinks) {
  const contentFields = [
    "title", "slug", "category", "article_type", "seo_title", "meta_description",
    "excerpt", "featured_image", "content_markdown", "faq_json", "cta",
  ];
  const content = contentFields.map((field) => article[field] ?? null);
  const links = acceptedLinks.map((link) =>
    JSON.stringify([link.anchor_text, link.destination_url])).sort();
  return createHash("sha256").update(JSON.stringify([content, links])).digest("hex");
}

export function hasWixWarningAcknowledgement(article, acceptedLinks, warnings) {
  if (warnings.length === 0) return true;
  const metadata = article.generation_metadata || {};
  return Boolean(metadata.publishing_warnings_acknowledged_at &&
    metadata.publishing_warnings_acknowledged_revision === wixPublishingRevision(article, acceptedLinks) &&
    Array.isArray(metadata.publishing_warnings_acknowledged) &&
    JSON.stringify([...metadata.publishing_warnings_acknowledged].sort()) ===
      JSON.stringify([...warnings].sort()));
}
