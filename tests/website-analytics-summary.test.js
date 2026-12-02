import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addDays, londonMidnightUtcIso, summaryFrom } from '../api/website-analytics-summary.js';
import { mapExitPages } from '../api/website-analytics-details.js';
import { addDays as addGa4Days, summaryFrom as ga4SummaryFrom } from '../api/ga4-website-analytics.js';
import { applicationSessionCounts, uniqueSessionCount } from '../api/_live-application-completions.js';
import { withLiveApplicationCompletions, withCrmApplicationOpportunities } from '../api/ga4-pipeline-summary.js';
import { groupApplicationOpportunities, buildApplicationOpportunitySummary } from '../api/_crm-application-opportunities.js';

describe('Website Analytics fresh data', () => {
  it('builds rolling date keys safely', () => {
    assert.equal(addDays('2026-08-20', -6), '2026-08-14');
    assert.equal(addDays('2026-08-14', -7), '2026-08-07');
    assert.equal(addGa4Days('2026-09-09', -6), '2026-09-03');
  });

  it('converts London midnight to UTC across BST and winter', () => {
    assert.equal(londonMidnightUtcIso('2026-08-20'), '2026-08-19T23:00:00.000Z');
    assert.equal(londonMidnightUtcIso('2026-01-20'), '2026-01-20T00:00:00.000Z');
  });

  it('reads numeric totals from Wix semantic-model results', () => {
    const result = summaryFrom({ totals: { fields: {
      'traffic.sessions_count': { numericValue: 232 },
      'traffic.visitors_count': { numericValue: 213 },
      'traffic.views_count': { numericValue: 615 },
      'traffic.site_bounce_ratio': { numericValue: 0.5 },
      'traffic.site_time_seconds_avg': { numericValue: 363 },
      'traffic.pages_per_session_avg': { numericValue: 2.0 },
    } } });
    assert.equal(result['traffic.sessions_count'], 232);
    assert.equal(result['traffic.views_count'], 615);
  });

  it('maps GA4 headline metrics and derives pages per session', () => {
    const result = ga4SummaryFrom({
      metricHeaders: [
        { name: 'sessions' },
        { name: 'activeUsers' },
        { name: 'screenPageViews' },
        { name: 'bounceRate' },
        { name: 'averageSessionDuration' },
      ],
      rows: [{ metricValues: [
        { value: '20' },
        { value: '17' },
        { value: '55' },
        { value: '0.4' },
        { value: '92.5' },
      ] }],
    });
    assert.equal(result.sessions, 20);
    assert.equal(result.activeUsers, 17);
    assert.equal(result.pageViews, 55);
    assert.equal(result.pagesPerSession, 2.75);
    assert.equal(result.bounceRate, 0.4);
  });

  it('keeps exit-session ranking but restores the true page exit rate for the legacy supplemental feed', () => {
    const exitPayload = { results: [{ fields: {
      'traffic.page_url_from': { stringValue: '/' },
      'traffic.sessions_count': { numericValue: 468 },
    } }] };
    const pageRatePayload = { results: [{ fields: {
      'traffic.page_url_from': { stringValue: '/' },
      'traffic.exit_ratio': { numericValue: 0.54 },
    } }] };
    assert.deepEqual(mapExitPages(exitPayload, pageRatePayload), [{ url: '/', sessions: 468, exitRate: 0.54 }]);
  });

  it('deduplicates duplicate completion events from the same application session', () => {
    assert.equal(uniqueSessionCount([
      { session_id: 'session-a' },
      { session_id: 'session-a' },
      { session_id: 'session-b' },
      { session_id: '' },
    ]), 2);
  });

  it('counts each application session once across starts and completions', () => {
    assert.deepEqual(applicationSessionCounts([
      { session_id: 'session-a', event_name: 'finance_application_reached' },
      { session_id: 'session-a', event_name: 'finance_application_reached' },
      { session_id: 'session-b', event_name: 'finance_application_reached' },
      { session_id: 'session-a', event_name: 'finance_application_completed' },
      { session_id: 'session-c', event_name: 'finance_application_completed' },
    ], {
      startEventName: 'finance_application_reached',
      completionEventName: 'finance_application_completed',
    }), {
      starts: 3,
      explicitStarts: 2,
      completions: 2,
    });
  });

  it('uses live unique application sessions while retaining raw GA4 event counts', () => {
    const result = withLiveApplicationCompletions({
      ok: true,
      sites: [{
        key: 'vanFinance',
        applicationStartsToday: 10,
        applicationCompletionsToday: 2,
        conversionRate: 0.2,
      }],
    }, {
      date: '2026-09-10',
      sites: { vanFinance: { starts: 5, explicitStarts: 5, completions: 3 } },
    });
    assert.equal(result.sites[0].ga4ApplicationStartsToday, 10);
    assert.equal(result.sites[0].ga4ApplicationCompletionsToday, 2);
    assert.equal(result.sites[0].liveApplicationStartsToday, 5);
    assert.equal(result.sites[0].liveExplicitApplicationStartsToday, 5);
    assert.equal(result.sites[0].liveApplicationCompletionsToday, 3);
    assert.equal(result.sites[0].applicationStartsToday, 5);
    assert.equal(result.sites[0].applicationCompletionsToday, 3);
    assert.equal(result.sites[0].applicationStartSource, 'first_party_live');
    assert.equal(result.sites[0].applicationCompletionSource, 'first_party_live');
    assert.equal(result.sites[0].effectiveConversionRate, 0.6);
  });

  it('keeps a loaded first-party zero and falls back to GA4 only when first-party data is unavailable', () => {
    const summary = {
      ok: true,
      sites: [{
        key: 'vanFinance',
        applicationStartsToday: 4,
        applicationCompletionsToday: 1,
        conversionRate: 0.25,
      }],
    };
    const quiet = withLiveApplicationCompletions(summary, {
      date: '2026-09-10',
      sites: { vanFinance: { starts: 0, explicitStarts: 0, completions: 0 } },
    });
    assert.equal(quiet.sites[0].applicationStartsToday, 0);
    assert.equal(quiet.sites[0].applicationCompletionsToday, 0);
    assert.equal(quiet.sites[0].applicationStartSource, 'first_party_live');
    assert.equal(quiet.sites[0].applicationCompletionSource, 'first_party_live');
    assert.equal(quiet.sites[0].ga4ApplicationStartsToday, 4, 'GA4 stays available as a labelled comparison');
    assert.equal(quiet.sites[0].ga4ApplicationCompletionsToday, 1);

    const unavailable = withLiveApplicationCompletions(summary, { date: '2026-09-10', sites: {} });
    assert.equal(unavailable.sites[0].applicationStartsToday, 4);
    assert.equal(unavailable.sites[0].applicationCompletionsToday, 1);
    assert.equal(unavailable.sites[0].applicationStartSource, 'ga4');
    assert.equal(unavailable.sites[0].applicationCompletionSource, 'ga4');
    assert.equal(unavailable.sites[0].effectiveConversionRate, 0.25);
  });

  it('uses Vercel as the primary traffic source, keeps GA4 as a labelled comparison and only supplemental journey details', () => {
    const source = fs.readFileSync(new URL('../public/website-analytics/app.js', import.meta.url), 'utf8');
    const html = fs.readFileSync(new URL('../public/website-analytics/index.html', import.meta.url), 'utf8');
    assert.match(source, /GA4_ENDPOINT = '\/api\/ga4-website-analytics'/);
    assert.match(source, /SUPPLEMENTAL_DETAILS_ENDPOINT = '\/api\/website-analytics-details'/);
    assert.doesNotMatch(source, /SUMMARY_ENDPOINT = '\/api\/website-analytics-summary'/);
    assert.match(source, /GA4 comparison connected · Van Finance \+ Rent2Buy/);
    assert.match(html, /Vercel Web Analytics is the primary source for aggregate website traffic/);
    assert.match(html, /GA4 is kept as a labelled comparison/);
    assert.match(html, /\/website-analytics\/website-traffic\.js/);
    assert.match(html, /Highest bounce landing pages/);
    assert.match(html, /GA4 application activity/);
  });

  it('restores the shared sidebar renderer and separates today live completions from settled GA4', () => {
    const html = fs.readFileSync(new URL('../public/website-analytics/index.html', import.meta.url), 'utf8');
    const liveStatus = fs.readFileSync(new URL('../public/website-analytics/live-status.js', import.meta.url), 'utf8');
    assert.match(html, /\/shared\/sidebar-renderer\.js/);
    assert.match(html, /\/website-analytics\/live-status\.js/);
    assert.match(liveStatus, /MarketingCrmSidebarRenderer\.render/);
    assert.match(liveStatus, /Today · CRM applications received/);
    assert.match(liveStatus, /settled seven-day GA4 comparison ends yesterday/);
    assert.match(html, /Technical diagnostics[\s\S]*id="liveCompletionStatus"/);
  });

  it('keeps the concise GA4 panel in Content Operations with unique-session application metrics', () => {
    const source = fs.readFileSync(new URL('../pages/DashboardPage.jsx', import.meta.url), 'utf8');
    const panel = fs.readFileSync(new URL('../components/Ga4PipelinePanel.jsx', import.meta.url), 'utf8');
    assert.match(source, /import Ga4PipelinePanel from "\.\.\/components\/Ga4PipelinePanel\.jsx"/);
    assert.match(source, /<Ga4PipelinePanel \/>/);
    assert.match(panel, /applicationStartSource==='first_party_live'/);
    assert.match(panel, /Applications received/);
    assert.match(panel, /CRM-verified/);
  });
});

describe('CRM-confirmed applications, 60-minute reporting rule', () => {
  const lead = (id, created_at, options = {}) => ({
    id, created_at, pipeline: 'vanFinance', source: 'Wix Finance Application',
    email: 'buyer@example.com', name: 'Alex Buyer', phone: '07700 900123', ...options,
  });
  it('uses the first submission as the anchor rather than extending the duplicate window forever', () => {
    const records = [
      lead(1, '2026-10-16T10:00:00Z'),
      lead(2, '2026-10-16T10:59:00Z'),
      lead(3, '2026-10-16T11:01:00Z'),
    ];
    const opportunities = groupApplicationOpportunities(records);
    assert.equal(opportunities.length, 2);
    assert.equal(opportunities[0].rawSubmissions, 2);
    assert.equal(opportunities[1].rawSubmissions, 1);
  });
  it('matches applicant names with shared emails and can fall back to phone and name', () => {
    const opportunities = groupApplicationOpportunities([
      lead(1, '2026-10-16T10:00:00Z'),
      lead(2, '2026-10-16T10:02:00Z', { email: 'different@example.com' }),
      lead(3, '2026-10-16T10:03:00Z', { name: 'Different Buyer', phone: '07700 900555' }),
    ]);
    assert.equal(opportunities.length, 2);
    assert.equal(opportunities[0].rawSubmissions, 2);
  });
  it('does not conflate finance with Rent2Buy or silently count manually created leads', () => {
    const opportunities = groupApplicationOpportunities([
      lead(1, '2026-10-16T10:00:00Z'),
      lead(2, '2026-10-16T10:02:00Z', { source: 'Rent2BuyVans.co.uk', pipeline: 'rent2buy' }),
      lead(3, '2026-10-16T10:05:00Z', { source: 'Manual' }),
      lead(4, '2026-10-16T10:06:00Z', { source: 'VFC Website Reservation' }),
    ]);
    assert.equal(opportunities.length, 2);
  });
  it('retains a reapplication months later as a new opportunity', () => {
    const opportunities = groupApplicationOpportunities([
      lead(1, '2026-08-16T10:00:00Z'),
      lead(2, '2026-10-16T10:00:00Z'),
    ]);
    assert.equal(opportunities.length, 2);
  });
  it('does not double count a submission after midnight when the first was before midnight', () => {
    const rows = [
      lead(1, '2026-10-16T22:55:00Z'),
      lead(2, '2026-10-16T23:03:00Z'),
    ];
    const stats = buildApplicationOpportunitySummary(rows, { now: new Date('2026-10-16T23:09:00Z') });
    assert.equal(stats.date, '2026-10-17');
    assert.equal(stats.periods.today.total, 0);
    assert.equal(stats.periods.sevenDays.total, 1);
    assert.equal(stats.periods.sevenDays.duplicates, 1);
  });
  it('counts actual CRM source records and repeats without exposing applicant data', () => {
    const rows = [
      lead(1, '2026-10-16T12:00:00Z'),
      lead(2, '2026-10-16T12:10:00Z'),
      lead(3, '2026-10-16T14:00:00Z', { source: 'VanFinance.co', email: 'another@example.com' }),
      lead(4, '2026-10-16T14:05:00Z', { source: 'Rent2BuyVans.co.uk', pipeline: 'rent2buy' }),
    ];
    const stats = buildApplicationOpportunitySummary(rows, { now: new Date('2026-10-16T22:00:00Z') });
    assert.equal(stats.periods.today.total, 3);
    assert.equal(stats.periods.today.finance, 2);
    assert.equal(stats.periods.today.rent2buy, 1);
    assert.equal(stats.periods.today.sites.vanFinance, 1);
    assert.equal(stats.periods.today.sites.vanfinanceCo, 1);
    assert.equal(stats.periods.today.duplicates, 1);
    assert.doesNotMatch(JSON.stringify(stats), /buyer@example.com/);
  });
  it('returns unknown, not a fabricated zero, if CRM counts are unavailable', () => {
    const summary = {sites:[{key:'vanFinance',configured:true}]};
    const unavailable = withCrmApplicationOpportunities(summary, null);
    assert.equal(unavailable.sites[0].crmConfirmedApplicationsToday, null);
    assert.equal(unavailable.applicationStatsStatus,'unavailable');
    const verified = withCrmApplicationOpportunities(summary, {
      periods: {today: {sites:{vanFinance:7}},sevenDays:{sites:{vanFinance:45}},twentyEightDays:{sites:{vanFinance:160}}},
    });
    assert.equal(verified.sites[0].crmConfirmedApplicationsToday, 7);
    assert.equal(verified.sites[0].crmConfirmedApplications7Days, 45);
  });
});

import { buildRanges, boundary, measurementWarning, opportunityCount, relativeChange, countSessions, summarizeSite } from '../api/_website-business-report.js';

describe('Stable CRM business reporting', () => {
 const ranges = buildRanges(new Date('2026-11-27T13:37:00Z'));
 it('compares complete UK calendar days and preserves a partial today', () => {
  assert.equal(ranges.sevenDays.startDate,'2026-11-20'); assert.equal(ranges.previousSevenDays.startDate,'2026-11-13'); assert.equal(ranges.twentyEightDays.startDate,'2026-10-30'); assert.equal(ranges.previousTwentyEightDays.startDate,'2026-10-02'); assert.equal(ranges.today.to,'2026-11-27T13:37:00.000Z');
  assert.equal(boundary('2026-10-25'),'2026-10-24T23:00:00.000Z'); assert.equal(boundary('2026-03-29'),'2026-03-29T00:00:00.000Z');
 });
 it('does not compare across known measurement breaks',()=>{
  assert.ok(measurementWarning('vanFinance',ranges.sevenDays,ranges.previousSevenDays)); assert.ok(measurementWarning('rent2buy',ranges.sevenDays,ranges.previousSevenDays));
  const later=buildRanges(new Date('2027-02-01T12:00:00Z')); assert.equal(measurementWarning('vanFinance',later.twentyEightDays,later.previousTwentyEightDays),null);
  const traffic=Object.fromEntries(Object.keys(ranges).map(k=>[k,{sessions:100,sourceLabelledSessions:20}])); assert.equal(summarizeSite('vanFinance',ranges,traffic,[]).comparisons.sevenDays.sessionChange,null);
 });
 it('uses the existing CRM deduplication and excludes unrelated sites',()=>{
  const rows=[{id:1,created_at:'2026-11-25T12:00:00Z',source:'Wix Finance Application',name:'Test Applicant',email:'fixture@example.invalid'},{id:2,created_at:'2026-11-25T12:05:00Z',source:'Wix Finance Application',name:'Test Applicant',email:'fixture@example.invalid'},{id:3,created_at:'2026-11-26T12:00:00Z',source:'Van Finance Company Rent2Buy',name:'Test Applicant',email:'fixture@example.invalid'},{id:4,created_at:'2026-11-27T00:00:00Z',source:'Rent2BuyVans.co.uk',name:'Test Applicant',email:'fixture@example.invalid'},{id:5,created_at:'2026-11-25T12:00:00Z',source:'VanFinance.co',name:'Other Applicant',email:'other@example.invalid'}];
  const groups=groupApplicationOpportunities(rows);assert.equal(opportunityCount(groups,'vanFinance',ranges.sevenDays),2);assert.equal(opportunityCount(groups,'rent2buy',ranges.sevenDays),0);assert.equal(opportunityCount(groups,'rent2buy',ranges.today),1);
 });
 it('never substitutes zero for unavailable data',async()=>{
  assert.equal(opportunityCount(null,'vanFinance',ranges.today),null);assert.equal(opportunityCount([],'vanFinance',ranges.today),0);assert.equal(relativeChange(0,5),-1);assert.equal(relativeChange(5,0),null);assert.equal(relativeChange(null,5),null);assert.equal(await countSessions({from(){throw Error('offline')}},'test',ranges.today),null);
 });
});
