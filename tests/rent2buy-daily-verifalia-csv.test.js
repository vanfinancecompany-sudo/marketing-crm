import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { recoveryCsv, syncRecoveryContacts } from '../lib/rent2buyContactRecovery.js';

// Synthetic data only: no database, feed or email provider is contacted.
function fakeSupabase(lastSequence = 0) {
  const state = { lastSequence, upserts: [], cursorUpdates: [] };
  const supabase = {
    from(table) {
      const q = { table, filters: [] };
      const chain = {
        select() { return chain; },
        eq() { return chain; },
        lt(field, value) { q.filters.push([field, value]); return chain; },
        single() { return Promise.resolve({ data: { last_sequence: state.lastSequence }, error: null }); },
        update(values) { state.cursorUpdates.push(values.last_sequence); state.lastSequence = values.last_sequence; return chain; },
        upsert(rows) { state.upserts.push(...rows); return { select: () => Promise.resolve({ data: rows.map(r => ({ email: r.email })), error: null }) }; },
        then(resolve) { return resolve({ data: null, error: null }); },
      };
      return chain;
    },
  };
  return { supabase, state };
}

const env = { RENT2BUY_RECOVERY_FEED_URL: 'https://finder.example.test/api/feed', RENT2BUY_RECOVERY_FEED_KEY: 'synthetic' };
const row = (n, extra = {}) => ({ feed_sequence: n, source_kind: 'daily_discovery', result_id: 'r' + n,
  normalized_email: `owner${n}@trader${n}.co.uk`, company: 'Trader ' + n, postcode: 'SO15 1AA', trade_slug: 'builders',
  contact_generator_results: { contact_name: 'Sam Example' }, ...extra });

test('fresh-only sync reads after the saved cursor, stores daily discoveries and advances the cursor', async () => {
  const { supabase, state } = fakeSupabase(10);
  const urls = [];
  const fetchImpl = async (url) => { urls.push(new URL(url)); return Response.json({ contacts: [row(11), row(12)] }); };
  const inserted = await syncRecoveryContacts(supabase, { env, fetchImpl, freshOnly: true });
  assert.equal(inserted, 2);
  assert.equal(urls[0].searchParams.get('fresh'), '1');
  assert.equal(urls[0].searchParams.get('afterSequence'), '10');
  assert.ok(state.upserts.every(r => r.source_kind === 'daily_discovery'));
  assert.deepEqual(state.cursorUpdates, [12]);
});

test('fresh-only sync refuses historical rows or a feed without sequence numbers before writing anything', async () => {
  for (const contacts of [[row(11, { source_kind: 'historical' })], [row(11, { feed_sequence: undefined })], [row(9)]]) {
    const { supabase, state } = fakeSupabase(10);
    await assert.rejects(syncRecoveryContacts(supabase, { env, fetchImpl: async () => Response.json({ contacts }), freshOnly: true }));
    assert.equal(state.upserts.length, 0);
    assert.deepEqual(state.cursorUpdates, []);
  }
});

test('the CSV holds only a header and safe email addresses', () => {
  assert.equal(recoveryCsv([{ email: 'a@b.co.uk' }, { email: 'c.d@e.com' }]), 'Email\r\na@b.co.uk\r\nc.d@e.com\r\n');
  assert.throws(() => recoveryCsv([{ email: '=cmd@evil.com' }]));
});

test('the scheduled CSV run is cron-secret protected, time-gated and keeps the cron schedule in step', () => {
  const api = fs.readFileSync(new URL('../api/rent2buy-contact-recovery.js', import.meta.url), 'utf8');
  assert.match(api, /scheduled \? process\.env\.CRON_SECRET/);
  assert.match(api, /RENT2BUY_RECOVERY_ENABLED !== "true"/);
  assert.match(api, /< 8 \* 60 \+ 21/);
  assert.match(api, /type: "text\/csv", disposition: "attachment"/);
  const vercel = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const registry = fs.readFileSync(new URL('../lib/crmHealthRegistry.js', import.meta.url), 'utf8');
  const schedule = vercel.crons.find(c => c.path === '/api/rent2buy-contact-recovery').schedule;
  assert.equal(schedule, '6,21,36,51 8-23 * * *');
  assert.ok(registry.includes(`"schedule": "${schedule}"`));
});
