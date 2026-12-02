import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { MAX_VERIFICATION_ROWS, downloadAllOutstanding, parseRecoveryOutcomes, recoveryCsv } from "../lib/rent2buyContactRecovery.js";

const emails = count => Array.from({ length: count }, (_, i) => ({ email: `c${String(i).padStart(5, "0")}@example.com` }));

function database(outstanding) {
  const calls = [];
  return { calls, async rpc(name, args) {
    calls.push(name);
    if (name === "queue_rent2buy_outstanding_for_verification") return { data: 3 };
    assert.equal(name, "rent2buy_outstanding_verification_page");
    assert.ok(args.p_limit >= 1 && args.p_limit <= 1000);
    return { data: outstanding.filter(row => row.email > args.p_after).slice(0, args.p_limit) };
  } };
}

test("queues unexported contacts first, then reads every outstanding contact across pages without gaps or repeats", async () => {
  const all = emails(2500);
  const db = database(all);
  const { rows, limited } = await downloadAllOutstanding(db);
  assert.equal(limited, false);
  assert.equal(db.calls[0], "queue_rent2buy_outstanding_for_verification");
  assert.equal(db.calls.filter(name => name === "rent2buy_outstanding_verification_page").length, 3);
  assert.deepEqual(rows, all);
  assert.equal(new Set(rows.map(row => row.email)).size, 2500);
  assert.equal(recoveryCsv(rows).split("\r\n")[0], "Email");
});

test("an exact page boundary finishes with an empty page", async () => {
  const db = database(emails(1000));
  assert.equal((await downloadAllOutstanding(db)).rows.length, 1000);
  assert.equal(db.calls.length, 3);
});

test("nothing outstanding returns no rows", async () => {
  assert.deepEqual(await downloadAllOutstanding(database([])), { rows: [], limited: false });
});

test("refuses pages that go backwards, so a contact is never repeated", async () => {
  const db = { async rpc(name) { return { data: name.startsWith("queue") ? 0 : emails(1000) }; } };
  await assert.rejects(downloadAllOutstanding(db), /out of order/);
});

test("above the upload limit, returns the first 5,000 and flags the limit; the rest stay outstanding", async () => {
  const all = emails(MAX_VERIFICATION_ROWS + 7);
  const result = await downloadAllOutstanding(database(all));
  assert.equal(result.limited, true);
  assert.deepEqual(result.rows, all.slice(0, MAX_VERIFICATION_ROWS));
  const exact = await downloadAllOutstanding(database(emails(MAX_VERIFICATION_ROWS)));
  assert.deepEqual([exact.rows.length, exact.limited], [MAX_VERIFICATION_ROWS, false]);
});

test("a full weekly results file can be uploaded in one go", () => {
  const rows = emails(MAX_VERIFICATION_ROWS).map(row => ({ Email: row.email, Classification: "Deliverable", Status: "Success" }));
  assert.equal(parseRecoveryOutcomes(rows).length, MAX_VERIFICATION_ROWS);
  assert.equal(parseRecoveryOutcomes([...rows, { Email: "x@example.com", Classification: "Deliverable" }]), null);
});

test("panel offers one weekly download, shows the outstanding total and limit notice, and keeps explicit import approval", () => {
  const panel = fs.readFileSync(new URL("../components/Rent2BuyContactRecovery.jsx", import.meta.url), "utf8");
  assert.match(panel, />Rent2Buy Contact Verification</);
  assert.match(panel, /run\("download_all"\)\}>Download all outstanding contacts</);
  assert.doesNotMatch(panel, /run\("(download|redownload)"\)/);
  assert.match(panel, /result\.limited \? "Limit reached: downloaded the first "/);
  assert.match(panel, /<dt>Awaiting verification<\/dt><dd>\{counts\.pending\}/);
  assert.match(panel, /setCounts\(result\.counts \|\| \(await request\("status"\)\)\.counts\)/);
  assert.match(panel, /confirmEligibility, expectedReady: counts\.ready/);
});

test("migration queues every unexported eligible contact, so the daily claim cannot export it again, and stays service-role only", () => {
  const sql = fs.readFileSync(new URL("../supabase/migrations/20261203090000_rent2buy_weekly_verification.sql", import.meta.url), "utf8");
  assert.match(sql, /pg_advisory_xact_lock\(612012031\)/);
  assert.match(sql, /set export_id = batch\s+where r\.export_id is null and r\.verified_at is null\s+and public\.rent2buy_recovery_exclusion\(r\) is null/);
  assert.doesNotMatch(sql, /source_kind =/);
  const daily = fs.readFileSync(new URL("../supabase/migrations/20261202140000_rent2buy_verifalia_csv.sql", import.meta.url), "utf8");
  assert.match(daily, /r\.source_kind = 'daily_discovery' and r\.export_id is null/, "daily claim only takes unqueued contacts");
  assert.match(sql, /order by r\.email\s+limit least/);
  assert.doesNotMatch(sql, /\bdelete\b|drop /i);
  assert.match(sql, /from public, anon, authenticated;\s+grant execute[\s\S]+to service_role;/);
});
