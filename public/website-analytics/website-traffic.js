// Website traffic · Vercel Web Analytics (primary source). Renders the central contract from
// /api/ga4-pipeline-summary?traffic=1. Values, statuses and windows come from lib/websiteTraffic.js.
const status = document.getElementById('websiteTrafficStatus');
const container = document.getElementById('websiteTrafficSites');
const diagnostics = document.getElementById('websiteTrafficDiagnostics');
const nf = new Intl.NumberFormat('en-GB');
let traffic = null, generation = 0;

const PERIODS = [
  ['today', 'Today so far'],
  ['yesterday', 'Yesterday'],
  ['sevenDays', 'Last 7 completed days'],
  ['twentyEightDays', 'Last 28 completed days'],
];
const STATUS_LABEL = { available: 'Settled', provisional: 'Provisional', stale: 'Stale', unavailable: 'Unavailable', outside_coverage: 'Outside coverage' };
const REASON_TEXT = {
  INCOMPLETE_DAY: 'today is still in progress',
  PARTIAL_COVERAGE: 'only part of this period is covered',
  VALIDATION_PERIOD: 'validation period',
  BEFORE_COLLECTION_START: 'before Vercel collection began',
  SOURCE_NOT_CONFIGURED: 'Vercel reporting not configured',
  PROVIDER_UNAVAILABLE: 'Vercel unavailable',
  PROVIDER_TIMEOUT: 'Vercel timed out',
  PROVIDER_RATE_LIMITED: 'Vercel rate limit',
  PROVIDER_AUTH: 'Vercel access denied',
  PROVIDER_UNEXPECTED_RESPONSE: 'unexpected Vercel response',
  PROVIDER_API_UNSUPPORTED: 'not exposed by the Vercel API',
  SOURCE_UNAVAILABLE: 'source unavailable',
  NO_VALUE: 'no value returned',
};

const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
const time = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const shown = (metric) => metric && ['available', 'provisional', 'stale'].includes(metric.status) && Number.isFinite(metric.value);

function statusLine(metric, site) {
  if (!metric) return 'Unavailable';
  const parts = [STATUS_LABEL[metric.status] || metric.status];
  if (metric.reason === 'VALIDATION_PERIOD') parts.push(`validation period until ${time(site.validationEndsAt)}`);
  else if (metric.reason === 'BEFORE_COLLECTION_START' || metric.reason === 'PARTIAL_COVERAGE') parts.push(`${REASON_TEXT[metric.reason]} (${time(site.coverageStart)})`);
  else if (metric.reason) parts.push(REASON_TEXT[metric.reason] || metric.reason);
  if (metric.status === 'stale' && metric.observedAt) parts.push(`last updated ${time(metric.observedAt)}`);
  if (metric.londonAligned === false) parts.push('UTC days');
  return parts.join(' · ');
}

function metricCell(metric, site) {
  const cell = el('td', 'wt-metric wt-' + (metric?.status || 'unavailable'));
  const label = STATUS_LABEL[metric?.status] || 'Unavailable';
  cell.append(el('strong', 'wt-value', shown(metric) ? nf.format(metric.value) : label));
  const note = statusLine(metric, site);
  if ((shown(metric) && metric.status !== 'available') || note !== label) cell.append(el('small', 'wt-status', note));
  return cell;
}

function tableWithHeaders(labels) {
  const table = el('table');
  const head = table.createTHead().insertRow();
  for (const label of labels) {
    const cell = el('th', '', label);
    cell.scope = 'col';
    head.append(cell);
  }
  return table;
}

const utcDay = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const DAY_MS = 86400000;

function dailyTrend(daily) {
  const trend = el('section', 'wt-trend');
  trend.append(el('h4', '', 'Daily traffic trend'));
  const rows = [...(daily?.rows || [])].sort((a, b) => a.date.localeCompare(b.date));
  const start = Date.parse(rows[0]?.date);
  const end = Date.parse(rows.at(-1)?.date);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    const reason = REASON_TEXT[daily?.reason] || daily?.reason;
    const message = !daily || daily.status === 'unavailable'
      ? ['Unavailable', reason].filter(Boolean).join(' · ')
      : 'No daily data in the covered period yet.';
    trend.append(el('p', 'wt-coverage', message));
    return trend;
  }

  const chartMax = Math.max(1, ...rows.flatMap(day => [day.estimatedVisitors, day.pageViews].filter(Number.isFinite)));
  const legend = el('div', 'wt-legend');
  legend.append(el('span', 'wt-key-visitors', 'Estimated visitors'), el('span', 'wt-key-views', 'Page views'));
  const scale = el('small', 'wt-chart-scale', '0–' + nf.format(chartMax));
  scale.setAttribute('aria-hidden', 'true');
  legend.append(scale);
  const chart = el('div', 'wt-chart');
  chart.setAttribute('aria-hidden', 'true');
  chart.style.setProperty('--days', String((end - start) / DAY_MS + 1));
  const dates = el('div', 'wt-chart-dates');
  dates.setAttribute('aria-hidden', 'true');
  dates.append(el('span', '', utcDay.format(start)));
  if (start !== end) dates.append(el('span', '', utcDay.format(end)));

  const table = tableWithHeaders(['Date (UTC)', 'Estimated visitors', 'Page views', 'Status']);
  const tbody = table.createTBody();
  for (const day of rows) {
    const date = Date.parse(day.date);
    const label = STATUS_LABEL[day.status] || 'Unavailable';
    const group = el('div', 'wt-bars wt-day-' + day.status);
    group.style.gridColumn = String((date - start) / DAY_MS + 1);
    const row = tbody.insertRow();
    row.append(el('td', '', utcDay.format(date)));
    for (const [name, key, style] of [['Estimated visitors', 'estimatedVisitors', 'wt-key-visitors'], ['Page views', 'pageViews', 'wt-key-views']]) {
      const value = day[key];
      const formatted = Number.isFinite(value) ? nf.format(value) : '—';
      row.append(el('td', '', formatted));
      const bar = el('span', style);
      if (Number.isFinite(value)) bar.style.height = value === 0 ? '1px' : (value / chartMax * 100) + '%';
      bar.title = utcDay.format(date) + ' · ' + name + ' · ' + formatted + ' · ' + label;
      group.append(bar);
    }
    row.append(el('td', '', label));
    chart.append(group);
  }

  const details = el('details', 'analytics-subsection wt-daily-values');
  const wrap = el('div', 'table-wrap');
  wrap.append(table);
  details.append(el('summary', '', 'Daily figures'), wrap);
  const status = STATUS_LABEL[daily.status] || 'Unavailable';
  trend.append(legend, chart, dates, el('p', 'wt-coverage', status + ' · UTC days. Lighter bars show provisional days.'), details);
  return trend;
}

function breakdownList(title, breakdown, label) {
  const section = el('section', 'wt-list');
  section.append(el('h4', '', title));
  if (breakdown?.rows?.length) {
    for (const row of breakdown.rows) {
      const line = el('p');
      line.append(el('span', '', label(row)), el('b', '', nf.format(row.pageViews)));
      section.append(line);
    }
    section.append(el('small', '', `${STATUS_LABEL[breakdown.status]} · since ${time(breakdown.windowStart)}`));
  } else {
    const reason = breakdown?.reason;
    const message = breakdown?.status === 'unavailable'
      ? `Unavailable · ${REASON_TEXT[reason] || reason}`
      : 'No rows in the covered period yet';
    section.append(el('small', '', message));
  }
  return section;
}

function siteCard(site) {
  const card = el('article', 'wt-site');
  card.append(el('h3', '', site.label));
  card.append(el('p', 'wt-coverage', 'Vercel collection from ' + time(site.coverageStart) + ' · ' + site.host));
  if (site.primarySource !== 'vercel') card.append(el('p', 'wt-coverage', 'GA4 is configured as this website’s primary source.'));

  const table = tableWithHeaders(['Period', 'Estimated visitors', 'Page views']);
  const tbody = table.createTBody();
  for (const [key, title] of PERIODS) {
    const period = site.periods?.[key];
    const heading = el('th', 'wt-period', title);
    heading.scope = 'row';
    tbody.insertRow().append(heading, metricCell(period?.estimatedVisitors, site), metricCell(period?.pageViews, site));
  }
  card.append(table, dailyTrend(site.daily));

  const ref = breakdownList('Referrers by UK page views', site.referrals, (row) => row.referrerHost || 'No referrer (direct, app or privacy)');
  if (site.referrals?.rows?.length) ref.append(el('small', '', 'A hostname alone does not establish paid or organic traffic.'));
  card.append(
    ref,
    breakdownList('Devices by UK page views', site.devices, (row) => row.deviceType || 'Unknown device'),
    breakdownList('Popular pages by UK page views', site.popularPages, (row) => row.path || 'Unknown page'),
  );
  return card;
}

function automationCard(site) {
  const bots = el('article', 'wt-site wt-list');
  bots.append(el('h4', '', site.label));
  const botRequests = site.bot?.botRequests;
  const b1 = el('p'); b1.append(el('span', '', 'Bot requests · Vercel'), el('b', '', shown(botRequests) ? nf.format(botRequests.value) : 'Unavailable'));
  bots.append(b1, el('small', '', statusLine(botRequests, site)));
  for (const [key, title] of [['today', 'today'], ['yesterday', 'yesterday'], ['sevenDays', 'last 7 days']]) {
    const metric = site.bot?.zeroSignalSessions?.[key];
    const line = el('p'); line.append(el('span', '', `Zero-signal sessions ${title}`), el('b', '', shown(metric) ? nf.format(metric.value) : 'Unavailable'));
    bots.append(line);
  }
  bots.append(el('small', '', 'First-party sessions with no page view or meaningful event: unverified, possibly automated. Not subtracted from visitors.'));
  return bots;
}

function render() {
  if (!traffic || !container) return;
  container.replaceChildren();
  diagnostics.replaceChildren();
  const selected = document.querySelector('.site-tab.is-active')?.dataset?.site || 'all';
  for (const site of Object.values(traffic.sites || {})) {
    if (selected !== 'all' && selected !== site.key) continue;
    container.append(siteCard(site));
    diagnostics.append(automationCard(site));
  }
  status.textContent = traffic.configured
    ? 'Updated ' + time(traffic.generatedAt) + ' UK time.'
    : 'Vercel Web Analytics is unavailable.';
}

async function load() {
  if (!status || !container || !diagnostics) return;
  const token = ++generation;
  status.textContent = 'Loading website traffic…';
  try {
    const response = await fetch('/api/ga4-pipeline-summary?traffic=1', { cache: 'no-store', headers: { Accept: 'application/json' } });
    const payload = await response.json();
    if (!response.ok || payload.ok !== true || payload.websiteTraffic?.countryCode !== 'GB') throw new Error('unavailable');
    if (token !== generation) return;
    traffic = payload.websiteTraffic;
    render();
  } catch {
    if (token === generation) {
      container.replaceChildren();
      diagnostics.replaceChildren();
      status.textContent = 'Website traffic is temporarily unavailable. Refresh to retry.';
    }
  }
}

document.getElementById('refreshButton')?.addEventListener('click', load);
document.getElementById('siteTabs')?.addEventListener('click', () => window.setTimeout(render, 0));
load();
