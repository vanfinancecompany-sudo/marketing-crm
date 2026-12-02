// Website traffic · Vercel Web Analytics (primary source). Renders the central contract from
// /api/ga4-pipeline-summary?traffic=1. No calculations here: values, statuses and windows come
// from lib/websiteTraffic.js. Unavailable or out-of-coverage figures are never shown as zero.
const status = document.getElementById('websiteTrafficStatus');
const container = document.getElementById('websiteTrafficSites');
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

function metricBlock(label, metric, site) {
  const box = el('div', `wt-metric wt-${metric?.status || 'unavailable'}`);
  box.append(el('span', 'wt-label', label));
  box.append(el('strong', 'wt-value', shown(metric) ? nf.format(metric.value) : (metric?.status === 'outside_coverage' ? 'Outside coverage' : 'Unavailable')));
  box.append(el('small', 'wt-status', statusLine(metric, site)));
  return box;
}

function siteCard(site) {
  const card = el('article', 'wt-site');
  const head = el('div', 'wt-head');
  head.append(el('h3', '', site.label));
  head.append(el('span', 'wt-source', site.primarySource === 'vercel' ? 'Primary · Vercel Web Analytics' : 'Primary · GA4 (Vercel shown for comparison)'));
  card.append(head);
  card.append(el('p', 'wt-coverage', `Vercel collection from ${time(site.coverageStart)} · covered public pages on ${site.host}`));

  const table = el('div', 'wt-grid');
  for (const [key, title] of PERIODS) {
    const period = site.periods?.[key];
    const row = el('div', 'wt-row');
    row.append(el('div', 'wt-period', title));
    row.append(metricBlock('Estimated visitors', period?.estimatedVisitors, site));
    row.append(metricBlock('Page views', period?.pageViews, site));
    table.append(row);
  }
  card.append(table);

  const lists = el('div', 'wt-lists');
  const ref = el('div', 'wt-list');
  ref.append(el('h4', '', 'Referral hosts · page views'));
  const referrals = site.referrals || {};
  if (referrals.rows?.length) {
    for (const row of referrals.rows) {
      const line = el('p');
      line.append(el('span', '', row.referrerHost || 'No referrer (direct, app or privacy)'), el('b', '', nf.format(row.pageViews)));
      ref.append(line);
    }
    ref.append(el('small', '', `${STATUS_LABEL[referrals.status] || referrals.status} · since ${time(referrals.windowStart)} · a hostname alone does not establish paid or organic traffic`));
  } else {
    ref.append(el('small', '', referrals.status === 'unavailable' ? `Unavailable · ${REASON_TEXT[referrals.reason] || referrals.reason}` : 'No referral rows in the covered period yet'));
  }
  lists.append(ref);

  const bots = el('div', 'wt-list');
  bots.append(el('h4', '', 'Automated traffic · separate measures'));
  const botRequests = site.bot?.botRequests;
  const b1 = el('p'); b1.append(el('span', '', 'Bot requests · Vercel'), el('b', '', shown(botRequests) ? nf.format(botRequests.value) : 'Unavailable'));
  bots.append(b1, el('small', '', statusLine(botRequests, site)));
  for (const [key, title] of [['today', 'today'], ['yesterday', 'yesterday'], ['sevenDays', 'last 7 days']]) {
    const metric = site.bot?.zeroSignalSessions?.[key];
    const line = el('p'); line.append(el('span', '', `Zero-signal sessions ${title}`), el('b', '', shown(metric) ? nf.format(metric.value) : 'Unavailable'));
    bots.append(line);
  }
  bots.append(el('small', '', 'First-party sessions with no page view or meaningful event: unverified, possibly automated. Not subtracted from visitors.'));
  lists.append(bots);
  card.append(lists);
  return card;
}

function installStyles() {
  if (document.getElementById('websiteTrafficStyles')) return;
  const style = document.createElement('style');
  style.id = 'websiteTrafficStyles';
  style.textContent = `.website-traffic-sites{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px;margin:12px 0}.wt-site{border:1px solid #e4e7ec;border-radius:16px;padding:16px;background:#fff}.wt-head{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}.wt-head h3{margin:0;font-size:18px}.wt-source{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;background:#101828;color:#fff;border-radius:999px;padding:5px 9px;white-space:nowrap}.wt-coverage{margin:6px 0 12px;color:#667085;font-size:12px}.wt-grid{display:grid;gap:8px}.wt-row{display:grid;grid-template-columns:120px 1fr 1fr;gap:8px;align-items:stretch}.wt-period{font-size:12px;font-weight:800;color:#344054;align-self:center}.wt-metric{border:1px solid #eef0f4;border-radius:12px;padding:9px 10px;background:#f9fafb}.wt-label{display:block;font-size:11px;color:#667085;font-weight:700}.wt-value{display:block;font-size:20px;color:#101828}.wt-status{display:block;font-size:11px;color:#667085;margin-top:2px}.wt-provisional{border-left:3px solid #f79009}.wt-stale{border-left:3px solid #d92d20}.wt-unavailable .wt-value,.wt-outside_coverage .wt-value{font-size:14px;color:#98a2b3}.wt-lists{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}.wt-list h4{margin:0 0 6px;font-size:13px}.wt-list p{display:flex;justify-content:space-between;gap:10px;margin:0 0 4px;font-size:13px}.wt-list span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wt-list small{display:block;color:#667085;font-size:11px;line-height:1.4;margin-top:4px}@media(max-width:720px){.wt-row{grid-template-columns:1fr 1fr}.wt-period{grid-column:1/-1}.wt-lists{grid-template-columns:1fr}}`;
  document.head.appendChild(style);
}

function render() {
  if (!traffic || !container) return;
  container.replaceChildren();
  const selected = document.querySelector('.site-tab.is-active')?.dataset?.site || 'all';
  for (const site of Object.values(traffic.sites || {})) {
    if (selected !== 'all' && selected !== site.key) continue;
    container.append(siteCard(site));
  }
  status.textContent = traffic.configured
    ? `Vercel Web Analytics · fetched ${time(traffic.generatedAt)} UK time · each website shown separately (visitor estimates are not added together).`
    : (traffic.message || 'Vercel Web Analytics reporting is not configured. Figures are unavailable, not zero.');
}

async function load() {
  if (!status || !container) return;
  const token = ++generation;
  status.textContent = 'Loading website traffic…';
  try {
    const response = await fetch('/api/ga4-pipeline-summary?traffic=1', { cache: 'no-store', headers: { Accept: 'application/json' } });
    const payload = await response.json();
    if (!response.ok || payload.ok !== true || !payload.websiteTraffic) throw new Error('unavailable');
    if (token !== generation) return;
    traffic = payload.websiteTraffic;
    render();
  } catch {
    if (token === generation) { container.replaceChildren(); status.textContent = 'Website traffic is temporarily unavailable. No zero totals have been substituted. Refresh to retry.'; }
  }
}

installStyles();
document.getElementById('refreshButton')?.addEventListener('click', load);
document.getElementById('siteTabs')?.addEventListener('click', () => window.setTimeout(render, 0));
load();
