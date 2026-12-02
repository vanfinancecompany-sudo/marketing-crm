import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import trackFinanceFunnel, { onceEventId, sanitize } from '../api/track-finance-funnel.js';
import { applicationSessionCounts, loadLiveApplicationCompletions } from '../api/_live-application-completions.js';
import { buildFinanceApplicationFunnel } from '../api/finance-application-funnel.js';
import { withLiveApplicationCompletions } from '../api/ga4-pipeline-summary.js';

function useSyntheticSupabase(t) {
  const settings = { SUPABASE_URL: 'https://analytics.example.test', SUPABASE_SECRET_KEY: 'synthetic-key' };
  for (const [name, value] of Object.entries(settings)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    writes.push(JSON.parse(options.body));
    return Response.json(null);
  });
  return writes;
}

async function post(body, origin = 'https://www.vanfinancecompany.co.uk') {
  let result;
  const response = { setHeader() {}, end(text) { result = JSON.parse(text); } };
  await trackFinanceFunnel({ method: 'POST', headers: { origin }, body }, response);
  return { status: response.statusCode, result };
}

test('once-per-session milestones get a stable server event ID so repeats are ignored', () => {
  const sessionId = randomUUID();
  const first = sanitize({ eventName: 'finance_application_reached', sessionId, visitorId: randomUUID(), eventId: randomUUID() });
  const repeat = sanitize({ eventName: 'finance_application_reached', sessionId, visitorId: randomUUID(), eventId: randomUUID() });
  assert.equal(first.eventId, repeat.eventId);
  assert.equal(first.eventId, onceEventId(sessionId, 'finance_application_reached'));
  assert.match(first.eventId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(onceEventId(sessionId, 'finance_application_started'), first.eventId);
  assert.notEqual(onceEventId(randomUUID(), 'finance_application_reached'), first.eventId);
  // Completions and steps keep the client ID: two genuine applications stay two events.
  const clientId = randomUUID();
  assert.equal(sanitize({ eventName: 'finance_application_completed', sessionId, visitorId: randomUUID(), eventId: clientId }).eventId, clientId);
});

test('VFC-hosted Rent2Buy milestones are accepted with no step, attribution-free without consent', async (t) => {
  const writes = useSyntheticSupabase(t);
  const sessionId = randomUUID();
  const visitorId = randomUUID();
  for (const eventName of ['rent2buy_full_application_opened', 'rent2buy_postcode_pass', 'rent2buy_postcode_fail', 'rent2buy_application_completed']) {
    const { status, result } = await post({ eventName, sessionId, visitorId, eventId: randomUUID(), step: 3, totalSteps: 7, stepName: 'Company', deviceCategory: 'mobile' });
    assert.equal(status, 200);
    assert.deepEqual(result, { ok: true, accepted: true });
  }
  assert.deepEqual(writes.map((row) => row.p_metadata), Array(4).fill({ product: 'rent2buy', interaction: 'form' }));
  assert.ok(writes.every((row) => row.p_site_origin === 'https://www.vanfinancecompany.co.uk'));
  assert.ok(writes.every((row) => row.p_path === '/rent2buy-concept/apply'));
  assert.ok(writes.every((row) => row.p_source === null && row.p_referrer === null && row.p_browser_category === null));
  assert.equal(writes[0].p_event_id, onceEventId(sessionId, 'rent2buy_full_application_opened'));
});

test('unknown events and other origins are still rejected', async (t) => {
  useSyntheticSupabase(t);
  const base = { sessionId: randomUUID(), visitorId: randomUUID(), eventId: randomUUID() };
  assert.equal((await post({ ...base, eventName: 'rent2buy_postcode_gate_reached' })).status, 400);
  assert.equal((await post({ ...base, eventName: 'rent2buy_application_completed' }, 'https://evil.example.test')).status, 403);
});

test('Rent2Buy eligible starts and ineligible checks partition the postcode checks', () => {
  const counts = applicationSessionCounts([
    { session_id: 'a', event_name: 'rent2buy_full_application_opened' },
    { session_id: 'b', event_name: 'rent2buy_postcode_fail' },
    { session_id: 'c', event_name: 'rent2buy_postcode_fail' },
    { session_id: 'c', event_name: 'rent2buy_postcode_pass' },
    { session_id: 'd', event_name: 'rent2buy_postcode_pass' },
    { session_id: 'd', event_name: 'rent2buy_application_completed' },
    { session_id: 'e', event_name: 'rent2buy_postcode_gate_reached' },
  ], {
    reachedEventName: 'rent2buy_full_application_opened',
    startEventName: 'rent2buy_postcode_pass',
    startEventNames: ['rent2buy_postcode_pass', 'rent2buy_postcode_fail'],
    eligibleStartEventName: 'rent2buy_postcode_pass',
    completionEventName: 'rent2buy_application_completed',
  });
  assert.equal(counts.starts, 3);
  assert.equal(counts.eligibleStarts, 2);
  assert.equal(counts.ineligibleChecks, 1);
  assert.equal(counts.eligibleStarts + counts.ineligibleChecks, counts.starts);
  assert.equal(counts.completions, 1);
});

test('live counts include VFC-hosted Rent2Buy separately and keep a genuine zero as first-party', async () => {
  const queries = [];
  const supabase = {
    from() {
      const filters = {};
      const chain = {
        select() { return chain; },
        eq(field, value) { filters[field] = value; return chain; },
        in(field, value) { filters[field] = value; return chain; },
        gte() { return chain; }, lt() { return chain; },
        limit() {
          queries.push({ ...filters });
          const vfc = filters.site_origin === 'https://www.vanfinancecompany.co.uk';
          const rent2buyEvents = filters.event_name.includes('rent2buy_application_completed');
          const data = vfc && rent2buyEvents ? [
            { session_id: 'x', event_name: 'rent2buy_full_application_opened' },
            { session_id: 'x', event_name: 'rent2buy_postcode_pass' },
            { session_id: 'x', event_name: 'rent2buy_application_completed' },
          ] : [];
          return Promise.resolve({ data, error: null });
        },
      };
      return chain;
    },
  };
  const live = await loadLiveApplicationCompletions({ now: new Date('2026-12-02T12:00:00Z'), supabase });
  assert.deepEqual(Object.keys(live.sites).sort(), ['rent2buy', 'vanFinance', 'vfcRent2Buy']);
  assert.equal(live.sites.vfcRent2Buy.completions, 1);
  assert.equal(live.sites.vanFinance.completions, 0);
  assert.ok(queries.every((q) => !q.event_name.includes('rent2buy_postcode_gate_reached')));

  const merged = withLiveApplicationCompletions({ sites: [
    { key: 'vanFinance', applicationStartsToday: 9, applicationCompletionsToday: 4 },
    { key: 'rent2buy', applicationStartsToday: 5, applicationCompletionsToday: 2 },
  ] }, live);
  const [vfc, r2b] = merged.sites;
  assert.equal(vfc.applicationCompletionsToday, 0, 'a loaded first-party zero is not replaced by GA4');
  assert.equal(vfc.applicationCompletionSource, 'first_party_live');
  assert.equal(vfc.ga4ApplicationCompletionsToday, 4);
  assert.deepEqual(vfc.liveIntegratedRent2BuyToday, { reaches: 1, starts: 1, eligibleStarts: 1, ineligibleChecks: 0, completions: 1 });
  assert.equal(r2b.liveEligibleApplicationStartsToday, 0);
  assert.equal(r2b.liveIntegratedRent2BuyToday, undefined);

  const unavailable = withLiveApplicationCompletions({ sites: [{ key: 'vanFinance', applicationStartsToday: 9, applicationCompletionsToday: 4 }] }, { sites: {} });
  assert.equal(unavailable.sites[0].applicationCompletionSource, 'ga4');
});

test('finance start outcomes always add up to starts', () => {
  const rows = [
    // completed after an attempt
    { session_id: 'a', event_name: 'finance_application_started' },
    { session_id: 'a', event_name: 'finance_application_submit_attempted' },
    { session_id: 'a', event_name: 'finance_application_completed' },
    // submitted, never confirmed
    { session_id: 'b', event_name: 'finance_application_started' },
    { session_id: 'b', event_name: 'finance_application_submit_attempted' },
    // left before submitting (derived start from a later step)
    { session_id: 'c', event_name: 'finance_application_step_viewed', metadata: { step_name: 'About you' } },
    // reach only: not a start
    { session_id: 'd', event_name: 'finance_application_reached' },
  ];
  const funnel = buildFinanceApplicationFunnel(rows);
  assert.equal(funnel.starts, 3);
  assert.deepEqual(funnel.outcomes, { completed: 1, submittedNotConfirmed: 1, leftBeforeSubmitting: 1 });
  const { completed, submittedNotConfirmed, leftBeforeSubmitting } = funnel.outcomes;
  assert.equal(completed + submittedNotConfirmed + leftBeforeSubmitting, funnel.starts);
});
