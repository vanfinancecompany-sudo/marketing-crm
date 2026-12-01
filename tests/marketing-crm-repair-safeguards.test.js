import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyImportRecovery } from "../api/marketing-contact-import.js";
import { processOpportunityScan } from "../api/marketing-editorial-automation-worker.js";
import { hasWixWarningAcknowledgement, wixPublishingRevision } from "../lib/wixPublishingAcknowledgement.js";
import { publishKnowledgeArticleToWix } from "../api/marketing-wix-publishing.js";

test("legacy imports need review and v2 imports distinguish active and resumable batches", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const legacy = { status: "processing", started_at: "2026-11-29T12:00:00Z", metadata: {} };
  assert.equal(classifyImportRecovery(legacy, now), "staff_review");
  const modern = { ...legacy, metadata: { workflow_version: 2, import_fingerprint: "source" } };
  assert.equal(classifyImportRecovery(modern, now), "resume_from_matching_file");
  assert.equal(classifyImportRecovery({ ...modern, processing_until: "2026-12-01T12:01:00Z" }, now), "active");
  assert.equal(classifyImportRecovery({ ...modern, rows_imported: 2,
    metadata: { ...modern.metadata, total_rows: 2, total_batches: 1, completed_batches: ["source:batch:0"] },
  }, now), "ready_to_finalize");
  assert.equal(classifyImportRecovery({ ...modern, status: "completed" }, now), "complete");
});

test("scanner persists only declared columns and repeated scans preserve staff decisions", async () => {
  const schema = new Set("opportunity_type title reason evidence source_article_id source_concept_id primary_product customer_journey business_value conversion_potential editorial_effort priority_score fingerprint status".split(" "));
  const stored = new Map();
  const fixture = {
    knowledge_articles: [{ id: "fixture", title: "Rent2Buy mileage", status: "approved",
      updated_at: "2020-01-01T00:00:00Z", faq_json: [] }],
    knowledge_settings: { freshness_days: 90 },
  };
  const supabase = {
    from(table) {
      const read = {
        select() { return this; }, eq() { return this; }, neq() { return this; },
        order() { return this; }, limit() { return this; }, maybeSingle() { return this; },
        then(resolve) { resolve({ data: fixture[table] ?? [] }); },
      };
      return table !== "knowledge_automation_opportunities" ? read : {
        upsert(rows, options) {
          assert.deepEqual(options, { onConflict: "fingerprint", ignoreDuplicates: true });
          const inserted = [];
          for (const row of rows) {
            assert.deepEqual(new Set(Object.keys(row)), schema);
            assert.ok(row.priority_score > 0);
            if (!stored.has(row.fingerprint)) {
              stored.set(row.fingerprint, row);
              inserted.push({ id: row.fingerprint });
            }
          }
          return { async select() { return { data: inserted }; } };
        },
      };
    },
  };
  const first = await processOpportunityScan(supabase);
  assert.ok(first.opportunities_created >= 3);
  const existing = stored.values().next().value;
  existing.status = "dismissed";
  const second = await processOpportunityScan(supabase);
  assert.equal(second.opportunities_created, 0);
  assert.equal(stored.get(existing.fingerprint).status, "dismissed");
  assert.equal(second.opportunities_identified, first.opportunities_identified);
});

test("Wix acknowledgement binds article fields, accepted links and the current warning set", () => {
  const article = { title: "Fixture", content_markdown: "A draft", slug: "fixture" };
  const links = [{ anchor_text: "Vans", destination_url: "/vans" }];
  const warnings = ["Unverified claims", "Editorial review"];
  const approved = { ...article, generation_metadata: {
    publishing_warnings_acknowledged_at: "2026-12-01T10:00:00Z",
    publishing_warnings_acknowledged: warnings,
    publishing_warnings_acknowledged_revision: wixPublishingRevision(article, links),
  } };
  assert.equal(hasWixWarningAcknowledgement(article, links, warnings), false);
  assert.equal(hasWixWarningAcknowledgement(approved, links, warnings.toReversed()), true);
  assert.equal(hasWixWarningAcknowledgement({ ...approved, slug: "changed" }, links, warnings), false);
  assert.equal(hasWixWarningAcknowledgement(approved, [], warnings), false);
  assert.equal(hasWixWarningAcknowledgement(approved, links, ["New warning"]), false);
  assert.equal(hasWixWarningAcknowledgement(article, links, []), true);
});

test("Wix-only export blocks unacknowledged warnings before a Wix call", async () => {
  const article = {
    id: "fixture", status: "approved", title: "Van finance figures", slug: "finance-figures",
    content_markdown: "## Introduction\n\nA larger deposit automatically lowers APR.",
    updated_at: "2026-12-01T10:00:00Z",
  };
  const fixture = { knowledge_articles: article };
  const supabase = {
    from(table) {
      return {
        select() { return this; }, eq() { return this; }, order() { return this; },
        single() { return this; }, maybeSingle() { return this; }, limit() { return this; },
        update() { assert.fail("A blocked draft cannot update Wix state"); },
        then(resolve) { resolve({ data: fixture[table] ?? (table.includes("assessment") ? null : []) }); },
      };
    },
  };
  await assert.rejects(publishKnowledgeArticleToWix({
    articleId: article.id, supabase, fetchImpl: () => assert.fail("A blocked draft cannot call Wix"),
  }), (error) => error.status === 409 && /acknowledge/.test(error.message));
});

