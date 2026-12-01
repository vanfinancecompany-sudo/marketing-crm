import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyAcceptedCorrection } from "../lib/knowledgeCorrectionState.js";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const reviewedArticle = {
  id: "article-1",
  title: "Reviewed title",
  seo_title: "Reviewed SEO title",
  meta_description: "Reviewed description",
  excerpt: "Reviewed excerpt",
  content_markdown: "## Introduction\n\nReviewed body.",
  faq_json: [{ question: "Question?", answer: "Answer." }],
  cta: "Apply now",
  internal_link_suggestions: [
    { status: "accepted", anchor_text: "View vans", destination_url: "/vans" },
  ],
};

test("Approval Queue uses Ready for approval wording", async () => {
  const source = await read("../components/KnowledgeHubApprovalDomFixes.js");
  assert.match(source, /★★★★★ Ready for approval/);
  assert.match(source, /★★★★★ Ready/);
});

test("combined approve and create or update Wix draft flow is available", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const api = await read("../api/marketing-knowledge-safety-approval.js");
  assert.match(ui, /Approve & Create Wix Draft/);
  assert.match(ui, /Approve & Update Wix Draft/);
  assert.match(api, /approveAndCreateWixDraft/);
  assert.match(api, /publishKnowledgeArticleToWix/);
});

test("technical safety, current warnings and unsaved changes control combined export", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const api = await read("../api/marketing-knowledge-safety-approval.js");
  assert.match(ui, /Unsaved editor changes must be saved before continuing/);
  assert.match(ui, /if \(technicalBlocked\)/);
  assert.match(api, /requireTechnicalSafety\(safety\)/);
  assert.match(api, /Saved content differs from the reviewed article/);
  assert.match(api, /requireWarningAcknowledgement\(safety,reviewedHash===savedHash/);
});

test("approval refresh returns saved article and Wix state", async () => {
  const api = await read("../api/marketing-knowledge-safety-approval.js");
  assert.match(api, /const refreshed\s*=\s*await loadLatestArticle/);
  assert.match(api, /article:\s*refreshed/);
  assert.match(api, /wix:\s*wixResult\.wix/);
});

test("already approved articles use Wix-only labels without forced reapproval", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const api = await read("../api/marketing-knowledge-safety-approval.js");
  assert.match(ui, /isApproved[\s\S]*Update Wix Draft[\s\S]*Create Wix Draft/);
  assert.match(api, /approvalPerformed = latest\.status !== "approved"/);
});

test("partial Wix failure provides Retry Wix Draft", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const api = await read("../api/marketing-knowledge-safety-approval.js");
  assert.match(api, /Article approved, but Wix draft creation failed\./);
  assert.match(api, /retry_wix:\s*true/);
  assert.match(ui, /Retry Wix Draft/);
});

test("duplicate clicks are prevented and Wix remains draft-only", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const api = await read("../api/marketing-knowledge-safety-approval.js");
  assert.match(ui, /running\.current \|\| busy/);
  assert.match(api, /live_published:\s*false/);
  assert.doesNotMatch(api, /publishLive|livePublish|status:\s*"published"/);
});

test("main editor locks and publishes saving state before sending the proposal", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const save = ui.slice(ui.indexOf("async function saveCorrectedDraft"), ui.indexOf("async function runCombined"));
  const lock = save.indexOf("running.current = true");
  const progress = save.indexOf('status: "saving_corrected_draft"');
  const revision = save.indexOf("await recordArticleRevision(");
  const write = save.indexOf("await acceptPublishingCorrection(");
  assert.ok(lock >= 0 && progress > lock && revision > progress && write > revision);
});

test("a save in progress prevents another save or combined export", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  assert.match(ui, /if \(running\.current \|\| savingCorrection\) return/);
  assert.match(ui, /disabled=\{savingCorrection\|\|!saveEligibility\.eligible\}/);
  assert.match(ui, /actionDisabled = busy \|\| savingCorrection/);
});

test("success banner is prominent, persistent, focusable and scrolled into view", async () => {
  const source = await read("../components/KnowledgeHubApprovalDomFixes.js");
  assert.match(source, /Corrections accepted and saved successfully\./);
  assert.match(source, /Article status/);
  assert.match(source, /Saved content verified/);
  assert.match(source, /aria-live/);
  assert.match(source, /scrollIntoView/);
  assert.match(source, /banner\.focus/);
  assert.match(source, /style\.position = "sticky"/);
  assert.match(source, /insertAdjacentElement\("afterend"/);
});

test("verified save clears the proposal after persistence and shows a status banner", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  assert.match(ui, /verifyAcceptedCorrection\([\s\S]*?status: "main_editor_saved"[\s\S]*?proposal: null[\s\S]*?correction_save_verified: true/);
  assert.match(ui, /publishKnowledgeCorrectionState\(successState\)/);
  assert.match(ui, /role="status" aria-live="polite"><strong>Corrected article saved successfully/);
});

test("saved fields and accepted internal-link anchors are verified against proposal", () => {
  const saved = structuredClone(reviewedArticle);
  const result = verifyAcceptedCorrection(saved, reviewedArticle, saved.internal_link_suggestions);
  assert.equal(result.correction_save_verified, true);
  assert.deepEqual(result.correction_save_verification_errors, []);

  saved.content_markdown = "Different body";
  const mismatch = verifyAcceptedCorrection(saved, reviewedArticle, saved.internal_link_suggestions);
  assert.equal(mismatch.correction_save_verified, false);
  assert.equal(mismatch.correction_save_verification_errors[0].field, "content_markdown");

  const linkMismatch = verifyAcceptedCorrection(reviewedArticle, reviewedArticle, [
    { status: "accepted", anchor_text: "Different anchor", destination_url: "/vans" },
  ]);
  assert.equal(linkMismatch.correction_save_verified, false);
  assert.equal(linkMismatch.correction_save_verification_errors[0].field, "accepted_internal_link_anchors");
});

test("corrected draft preserves the original revision and verifies refreshed article and accepted links", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  assert.match(ui, /await recordArticleRevision\([\s\S]*?await acceptPublishingCorrection\(/);
  assert.match(ui, /Promise\.all\(\[loadKnowledgeHub\(\), loadEditorialEngine\(\)\]\)/);
  assert.match(ui, /editorial\.link_suggestions/);
  assert.match(ui, /verifyAcceptedCorrection\(saved, activeProposal\.after, acceptedLinks\)/);
  assert.match(ui, /article: \{ \.\.\.saved, internal_link_suggestions: acceptedLinks \}/);
});

test("failed saved-field verification prevents sending a correction to Wix", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  assert.match(ui, /correctionVerificationFailed[\s\S]*?technicalBlocked = .*correctionVerificationFailed/);
  assert.match(ui, /technicalBlocked[\s\S]*?actionDisabled = .*technicalBlocked/);
  assert.match(ui, /Corrected draft could not be verified\. Mismatched fields/);
});

test("failed optional save keeps the proposal and releases the main editor lock", async () => {
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  const failure = ui.slice(ui.indexOf('status:"save_failed"'), ui.indexOf("async function runCombined"));
  assert.match(failure, /correction_save_verified:false/);
  assert.match(failure, /publishKnowledgeCorrectionState\(failedState\)/);
  assert.doesNotMatch(failure, /proposal:\s*null/);
  assert.match(failure, /finally \{ setSavingCorrection\(false\); running\.current=false/);
});

test("legacy top-level Approve is hidden while advanced Approve only remains", async () => {
  const fixes = await read("../components/KnowledgeHubApprovalDomFixes.js");
  const ui = await read("../components/KnowledgeHubWixPublishing.jsx");
  assert.match(fixes, /textContent\?\.trim\(\) === "Approve"/);
  assert.match(fixes, /style\.display = "none"/);
  assert.match(ui, /Approve only/);
});
