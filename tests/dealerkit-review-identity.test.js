import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { approveDealerKitReviewIdentity, loadDealerKitReviewDecision, planReviewIdentity } from "../api/_dealerkit-review-identity.js";

const OLD = { id: "r-old", supplier_stock_id: "c500e0856aa3c4c7325e7", registration: "YE74EBK", review_status: "reviewed", created_at: "2026-09-19T16:54:21Z" };
const CURRENT = { id: "r-new", supplier_stock_id: "c500e0856afc720bcdc2d", registration: "YE74EBK", review_status: "reviewed", created_at: "2026-12-03T08:51:39Z" };
const normalize = value => String(value).replace(/\s+/g, "").toUpperCase();
const snapshot = (...ids) => async () => ({ vehicles: ids.map(supplierStockId => ({ registration: "YE74 EBK", supplierStockId })) });

function fakeSupabase(reviews, audit = []) {
  const inserts = [];
  return {
    inserts,
    from(table) {
      const filters = [];
      const query = {
        select() { return query; },
        eq(column, value) { filters.push([column, value]); return query; },
        limit() {
          const rows = table === "dealerkit_review_decisions" ? reviews : audit;
          return Promise.resolve({ data: rows.filter(row => filters.every(([column, value]) => row[column] === value)), error: null });
        },
        insert(row) { inserts.push(row); audit.push(row); return Promise.resolve({ error: null }); },
      };
      return query;
    },
  };
}

test("a re-listed registration offers the current review for approval, keeping history", () => {
  const plan = planReviewIdentity("YE74EBK", [OLD, CURRENT], new Set([CURRENT.supplier_stock_id]));
  assert.equal(plan.resolvable, true);
  assert.equal(plan.decisionRow, CURRENT);
  assert.match(plan.summary.approval, /^[a-f0-9]{64}$/);
  assert.match(plan.summary.explanation, /current stock ID is c500e0856afc720bcdc2d[\s\S]+c500e0856aa3c4c7325e7 \(review saved 2026-09-19\) is no longer listed/);
  assert.match(plan.summary.retained, /kept unchanged/);
});

test("no approval is offered when DealerKit lists several or none of the reviewed stock IDs", () => {
  for (const ids of [[OLD.supplier_stock_id, CURRENT.supplier_stock_id], ["other"], []]) {
    const plan = planReviewIdentity("YE74EBK", [OLD, CURRENT], new Set(ids));
    assert.equal(plan.resolvable, false);
    assert.equal(plan.summary.approval, undefined);
    assert.match(plan.summary.recommendation, /DealerKit/);
  }
});

test("loading asks for approval first, then uses the approved current review; one review is unchanged", async () => {
  const options = { fetchSnapshot: snapshot(CURRENT.supplier_stock_id), normalize };
  const single = await loadDealerKitReviewDecision(fakeSupabase([CURRENT]), "YE74EBK", options);
  assert.equal(single.supplierStockId, CURRENT.supplier_stock_id);

  const supabase = fakeSupabase([OLD, CURRENT]);
  const error = await loadDealerKitReviewDecision(supabase, "YE74EBK", options).catch(failure => failure);
  assert.equal(error.status, 409);
  assert.equal(error.details.code, "dealerkit_review_identity_superseded");
  assert.equal(error.details.recovery.kind, "review_identity");
  assert.equal(error.details.manualAttentionRequired, false);

  const approved = await approveDealerKitReviewIdentity(supabase, "YE74EBK", "rent2buy", error.details.recovery.approval, options);
  assert.equal(approved.verified, true);
  assert.deepEqual(supabase.inserts.map(row => [row.event, row.product]), [["verified", "rent2buy"], ["approved", "rent2buy"]]);
  assert.deepEqual(supabase.inserts[0].details.historical.map(row => row.supplierStockId), [OLD.supplier_stock_id]);

  const decision = await loadDealerKitReviewDecision(supabase, "YE74EBK", options);
  assert.equal(decision.supplierStockId, CURRENT.supplier_stock_id);
});

test("an approval is refused when DealerKit no longer matches it, and writes nothing", async () => {
  const supabase = fakeSupabase([OLD, CURRENT]);
  const { summary } = planReviewIdentity("YE74EBK", [OLD, CURRENT], new Set([CURRENT.supplier_stock_id]));
  await assert.rejects(approveDealerKitReviewIdentity(supabase, "YE74EBK", "finance", summary.approval,
    { fetchSnapshot: snapshot(OLD.supplier_stock_id, CURRENT.supplier_stock_id), normalize }), /changed after approval/);
  await assert.rejects(approveDealerKitReviewIdentity(supabase, "YE74EBK", "finance", "0".repeat(64),
    { fetchSnapshot: snapshot(CURRENT.supplier_stock_id), normalize }), /changed after approval/);
  assert.equal(supabase.inserts.length, 0);
});

test("publish endpoints approve identity before rebuilding state, and the UI routes it to the approval prompt", () => {
  for (const file of ["api/dealerkit-controlled-publish.js", "api/dealerkit-car-controlled-publish.js"]) {
    const code = fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.ok(code.indexOf('request.body?.recoveryKind === "review_identity"') < code.indexOf("state = await refresh();"), file);
  }
  const ui = fs.readFileSync(new URL("../utils/dealerKitControlledPublish.js", import.meta.url), "utf8");
  assert.match(ui, /error\.details\?\.recovery\?\.kind === "review_identity"\) return \{ recovery: error\.details\.recovery \}/);
  assert.match(ui, /recoveryKind: recovery\.kind/);
  const identity = fs.readFileSync(new URL("../api/_dealerkit-review-identity.js", import.meta.url), "utf8");
  assert.doesNotMatch(identity, /\.(?:update\(\{|delete\(|upsert\()/, "reviews and media are never changed");
});

test("every Submit stage uses the approval-gated review identity, with no separate duplicate rejection", () => {
  for (const file of [
    "api/dealerkit-wix-manual-media.js", "api/dealerkit-wix-prepare-media.js",
    "api/dealerkit-wix-publish-preview.js", "api/dealerkit-wix-publish.js",
  ]) {
    const code = fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.match(code, /import \{ loadDealerKitReviewDecision as loadReviewByRegistration \} from "\.\/_dealerkit-review-identity\.js";/, file);
    assert.match(code, /return await loadReviewByRegistration\(supabase, registration, \{ fetchSnapshot: fetchDealerKitStockSnapshot, normalize: normalizeFinanceRegistration \}\);/, file);
    assert.match(code, /throw new ApiError\(error\?\.status \|\| 502, error\?\.message \|\| "DealerKit review state read failed\.", error\?\.details \|\| \{\}\);/, file);
  }
  const api = fs.readdirSync(new URL("../api/", import.meta.url)).filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(new URL("../api/" + name, import.meta.url), "utf8")).join("\n");
  assert.doesNotMatch(api, /More than one DealerKit review record exists/);
  assert.doesNotMatch(api, /DealerKit review identity for \$\{registration\} is ambiguous/);
});
