import { getSupabaseServiceAdmin } from './_vansco-cache-utils.js';
import { londonBoundaryIso } from './_first-party-analytics.js';
import { ANALYTICS_SITE_ORIGINS } from '../lib/analyticsSiteOrigins.js';

const TIME_ZONE = 'Europe/London';
// Opening the form is a reach. A start is the customer running the postcode
// eligibility check, the form's first action. A passed check is an eligible start;
// a failed check (with no pass) is an ineligible applicant, not an abandoned one.
function RENT2BUY_EVENTS(siteOrigin) {
  return {
    siteOrigin,
    reachedEventName: 'rent2buy_full_application_opened',
    startEventName: 'rent2buy_postcode_pass',
    startEventNames: ['rent2buy_postcode_pass', 'rent2buy_postcode_fail'],
    eligibleStartEventName: 'rent2buy_postcode_pass',
    completionEventName: 'rent2buy_application_completed',
  };
}

const SITE_EVENTS = Object.freeze({
  vanFinance: {
    siteOrigin: ANALYTICS_SITE_ORIGINS.vfc,
    reachedEventName: 'finance_application_reached',
    startEventName: 'finance_application_started',
    completionEventName: 'finance_application_completed',
  },
  rent2buy: RENT2BUY_EVENTS(ANALYTICS_SITE_ORIGINS.rent2buy),
  // Rent2Buy applications made on the VFC website (CRM source "Van Finance Company
  // Rent2Buy"). Same milestones, VFC origin. Reported separately, never added to VFC finance.
  vfcRent2Buy: RENT2BUY_EVENTS(ANALYTICS_SITE_ORIGINS.vfc),
});

function londonDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDays(dateKey, days) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days, 12)).toISOString().slice(0, 10);
}

export function uniqueSessionCount(rows = []) {
  return new Set(rows.map((row) => String(row?.session_id || '').trim()).filter(Boolean)).size;
}

function sessionSet(rows = []) {
  return new Set(rows.map((row) => String(row?.session_id || '').trim()).filter(Boolean));
}

export function applicationSessionCounts(rows = [], { reachedEventName, startEventName, startEventNames, eligibleStartEventName, completionEventName } = {}) {
  const starters = new Set(startEventNames?.length ? startEventNames : [startEventName]);
  const reachedRows = reachedEventName ? rows.filter((row) => row?.event_name === reachedEventName) : [];
  const startRows = rows.filter((row) => starters.has(row?.event_name));
  const completionRows = rows.filter((row) => row?.event_name === completionEventName);
  const applicationRows = rows.filter((row) => (
    starters.has(row?.event_name) || row?.event_name === completionEventName
  ));

  const eligibility = eligibleStartEventName ? (() => {
    const completed = sessionSet(completionRows);
    const passed = sessionSet(rows.filter((row) => row?.event_name === eligibleStartEventName));
    const checked = sessionSet(startRows);
    const eligible = new Set([...passed, ...completed]);
    return {
      eligibleStarts: eligible.size,
      ineligibleChecks: [...checked].filter((id) => !eligible.has(id)).length,
    };
  })() : {};
  return {
    ...eligibility,
    ...(reachedEventName ? { reaches: uniqueSessionCount(reachedRows) } : {}),
    // A completed session necessarily started the application. Including it here
    // prevents a delayed/missed explicit start event from producing completions > starts.
    starts: uniqueSessionCount(applicationRows),
    explicitStarts: uniqueSessionCount(startRows),
    completions: uniqueSessionCount(completionRows),
  };
}

async function loadSiteCounts({ supabase, siteOrigin, reachedEventName, startEventName, startEventNames, eligibleStartEventName, completionEventName, startIso, endIso }) {
  const eventNames = [...new Set([reachedEventName, startEventName, ...(startEventNames || []), completionEventName].filter(Boolean))];
  const { data, error } = await supabase
    .from('site_analytics_events')
    .select('session_id,event_name')
    .eq('site_origin', siteOrigin)
    .in('event_name', eventNames)
    .gte('occurred_at', startIso)
    .lt('occurred_at', endIso)
    .limit(10000);
  if (error) throw error;
  if ((data || []).length >= 10000) throw new Error('Too many application events to count safely.');
  return applicationSessionCounts(data || [], { reachedEventName, startEventName, startEventNames, eligibleStartEventName, completionEventName });
}

export async function loadLiveApplicationCompletions({ now = new Date(), supabase } = {}) {
  const client = supabase || getSupabaseServiceAdmin();
  const date = londonDateKey(now);
  const nextDate = addDays(date, 1);
  const startIso = londonBoundaryIso(date);
  const endIso = londonBoundaryIso(nextDate);
  const entries = await Promise.all(Object.entries(SITE_EVENTS).map(async ([key, config]) => {
    const counts = await loadSiteCounts({ supabase: client, ...config, startIso, endIso });
    return [key, {
      ...counts,
      reachedEventName: config.reachedEventName || null,
      startEventName: config.startEventName,
      eventName: config.completionEventName,
    }];
  }));
  return {
    source: 'first_party_live',
    date,
    sites: Object.fromEntries(entries),
  };
}
