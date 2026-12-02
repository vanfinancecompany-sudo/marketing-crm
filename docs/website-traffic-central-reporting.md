# Central website traffic reporting

Implements ANALYTICS_RECOVERY_HANDOVER.md section 9. Vercel Web Analytics is the primary source for aggregate website traffic (page views and estimated visitors on covered public pages) for Van Finance Company and Rent2Buy Vans. GA4, historic Wix, first-party sessions and journeys, live visitor profiles and application tracking are unchanged and remain available.

## One contract, one module

`lib/websiteTraffic.js` owns the site map, collection coverage, window arithmetic, the Vercel Visits adapter, bot measures and the metric contract. Consumers only render it:

| Consumer | How it reads the contract |
|---|---|
| Website Analytics page, primary section | `public/website-analytics/website-traffic.js` → `GET /api/ga4-pipeline-summary?traffic=1` |
| Business report | `/api/ga4-pipeline-summary?businessReport=1` adds `vercelEstimatedVisitors` / `vercelPageViews` to each period |
| Dashboard panel | `components/Ga4PipelinePanel.jsx` reads `websiteTraffic` from `/api/ga4-pipeline-summary` |
| Muse connector | `/api/muse/website-analytics` adds `vercel_traffic` (numbers and status codes only) |
| Main CRM Live Pulse headline | Main CRM `api/website-ga4-headlines.js` proxies `/api/ga4-pipeline-summary` and normalises `websiteTraffic`; no formulas or Vercel credential in the Main CRM |

GA4 stays visible everywhere as a labelled comparison.

## Metric contract

Every metric carries `metricId`, `siteKey`, `provider`, `unit`, `definitionVersion` (`website-traffic-v1`), nullable `value`, `status`, `reason`, `windowStart`, `windowEndExclusive`, `windowTimeZone`, `londonAligned`, `observedAt`, `fetchedAt`, `asOf`, `settledThrough`, `coverageStart` and `coverageStatus`.

| Status | Meaning | Shown as |
|---|---|---|
| `available` | Covered, settled, measured (a zero here is a true zero) | the number |
| `provisional` | Today in progress (`INCOMPLETE_DAY`), collection started inside the window (`PARTIAL_COVERAGE`), or within 14 days of collection start (`VALIDATION_PERIOD`) | the number + "Provisional" |
| `stale` | Provider failed after an earlier success; the last good value keeps its original `observedAt` | the number + "Stale · last updated …" |
| `unavailable` | Not configured, provider error, unsupported | "Unavailable" + reason, never 0 |
| `outside_coverage` | Window ends before collection started (`BEFORE_COLLECTION_START`) | "Outside coverage", never 0 |

## Verified Vercel API behaviour (2 December 2026)

- `visits/count` honours **whole UTC days only**. A sub-day window silently returns 0, so every window is a whole number of UTC days (`since` = start midnight UTC, `until` = exclusive end midnight UTC).
- Date-only `until` values are treated as inclusive days; the module always sends exact midnight timestamps.
- Days before collection return 0 visitors/page views. Coverage starts are the first verified Production page views: VFC `2026-12-02T08:35:09Z`, Rent2Buy `2026-12-02T08:35:18Z` (overridable with `WEBSITE_TRAFFIC_COVERAGE_START_VANFINANCE` / `_RENT2BUY`).
- London days equal UTC days in GMT. In British Summer Time `windowTimeZone` is `UTC` and `londonAligned` is false.
- Rate limit header showed 400 requests per window. Results are cached for five minutes per serverless instance, with last-good fallback.
- The public REST API exposes no bot request totals. `bot_requests` is therefore `unavailable` (`PROVIDER_API_UNSUPPORTED`). Zero-signal first-party sessions (no page view or meaningful event) are shown separately as an unverified heuristic. Neither is subtracted from or added to visitors.

## Configuration

| Variable (Marketing CRM, Production) | Purpose |
|---|---|
| `VERCEL_WEB_ANALYTICS_VFC_TOKEN` | Project-scoped token for van-finance-company-vfc (read Web Analytics). Used only for Van Finance Company requests. |
| `VERCEL_WEB_ANALYTICS_R2B_TOKEN` | Project-scoped token for rent2buy-vans (read Web Analytics). Used only for Rent2Buy Vans requests. |
| `VERCEL_WEB_ANALYTICS_TOKEN` | Optional shared fallback, used only for a website whose own token is absent. A website with no token shows "Unavailable · Vercel reporting not configured", never zero. Token values are never returned; the payload reports only the variable name in use. |
| `VERCEL_WEB_ANALYTICS_TEAM_ID` | Optional; defaults to the team `team_ksTUIV4nIPrPWebC9HWE2vND`. |
| `WEBSITE_TRAFFIC_PRIMARY_SOURCE` | Optional; `vercel` (default), `ga4`, or per site `vanFinance=vercel,rent2buy=ga4`. |

## Rollback

1. **Per-site source switch (no code change):** set `WEBSITE_TRAFFIC_PRIMARY_SOURCE=ga4` (or per site) in the Marketing CRM Production environment and redeploy. Both CRMs then show the previous GA4 headline under its GA4 label; Vercel stays visible as comparison on the Website Analytics page.
2. **Full revert:** Vercel Instant Rollback (or Promote) of each CRM to the deployment that was serving its production domain before this release:
   - Marketing CRM (`marketing-crm-six.vercel.app`): `dpl_3ZtbKQT19FPcruCrbm7eXiYhVSxU` (commit 3590c12, built from `codex/rent2buy-contact-recovery-release`). Released 2 Dec 2026 as `dpl_AF7wF37ZMmm2Ri6Y48cThpXGfGC6` (`main` 0f32c13c).
   - Main CRM (`crm-roan-rho.vercel.app`): `dpl_8HzbhEg4XXRCJQcUU1jpmk7ctjTf` (`main` 0498ee0). Released 2 Dec 2026 as `dpl_8pUUj877YBxG7Bt7nb6g6GHHkg6M` (`main` e11f663).
   - Both production domains were pinned by manual promotion, so a merge to `main` alone does not move them. Check the domain's alias before and after any release.
3. Nothing in this change writes data, changes collection, consent, intake, profiles, alerts, journeys or schedules, so rollback needs no data repair.

## Outstanding

- **Vercel privacy clarification (open).** The support enquiry in ANALYTICS_RECOVERY_HANDOVER.md section 6 remains unsent. Written confirmation is outstanding on: whether Vercel processes the analytics inputs solely for the customer's website improvement; the contractual role of Service-Generated Data; IP and visitor-hash processing; retention and deletion; UK transfers and subprocessors; and supported treatment of the SDK's separate referrer field. The owner approved collection with this open. This reporting change does not resolve it.
- **Validation period.** All Vercel figures are provisional until 14 days after collection start (16 December 2026), per handover section 10.
- **Wix-served routes** remain outside the Next.js collector's coverage.
