function clean(value, limit = 2000) {
  return String(value ?? "").trim().slice(0, limit);
}

function millis(value) {
  const parsed = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

const PRICE_VAT_ACTIONS = new Set([
  "vat_update",
  "finance_price_update",
  "finance_price_vat_update",
  "rent2buy_price_update",
]);

function isPriceVatAction(entry = {}) {
  return PRICE_VAT_ACTIONS.has(clean(entry.action, 80).toLowerCase());
}

function isIntentionalSafetyStop(entry = {}) {
  const status = clean(entry.status).toLowerCase();
  if (["blocked", "safety_blocked"].includes(status)) return true;
  if (entry?.result?.safetyBlocked === true) return true;

  const message = [entry?.error, entry?.result?.message].map((value) => clean(value, 4000).toLowerCase()).filter(Boolean).join(" ");
  const reservedGuard = message.includes("reserved") && message.includes("sold") && message.includes("deposit taken");
  const noMutation = message.includes("nothing was changed") || message.includes("safety stop") || message.includes("safety-stopped") || message.includes("did not") || message.includes("no longer shows");
  return reservedGuard && noMutation;
}

function issue({ severity, code, pipeline = "system", title, evidence = {}, likelyCause, lookHere, directions = [], registration = "" }) {
  const reg = clean(registration, 20).toUpperCase();
  return {
    fingerprint: [code, pipeline, reg || "all"].join(":"),
    severity,
    code,
    pipeline,
    registration: reg || null,
    title,
    evidence,
    likelyCause,
    lookHere,
    directions,
  };
}

function countDeltaIssue({ key, label, current, previous, pipeline, lookHere, directions }) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  const delta = current - previous;
  const absolute = Math.abs(delta);
  const ratio = absolute / previous;
  if (absolute < 10 || ratio < 0.25) return null;
  const severity = absolute >= 25 || ratio >= 0.5 ? "critical" : "warning";
  return issue({
    severity,
    code: `COUNT_JUMP_${key.toUpperCase()}`,
    pipeline,
    title: `${label} changed sharply (${previous} → ${current})`,
    evidence: { previous, current, delta, ratio: Number(ratio.toFixed(3)) },
    likelyCause: "A feed, CMS authority, import, or publication-state change altered a large block of registrations at once.",
    lookHere,
    directions,
  });
}

export function buildStockWatchMonitorIssues({ snapshot, previousSnapshot = null, actionLogs = [], now = new Date() }) {
  const issues = [];
  const nowMs = now.getTime();
  const provider = snapshot?.provider || {};
  const refresh = provider.refresh || {};
  const counts = snapshot?.counts || {};
  const previousCounts = previousSnapshot?.counts || {};
  const queries = snapshot?.queries || {};
  const providerHealthy = !snapshot?.providerError;
  const rent2buyAuthorityHealthy = queries.rent2buy?.ok !== false;
  const financeAuthorityHealthy = queries.finance?.ok !== false;

  if (snapshot?.providerError) {
    issues.push(issue({
      severity: "critical",
      code: "STOCK_SOURCE_UNAVAILABLE",
      title: "Stock source could not be read",
      evidence: { providerId: snapshot.providerId, error: snapshot.providerError, diagnostics: snapshot.providerDiagnostics || null },
      likelyCause: "The supplier adapter, credentials, source endpoint, or normalized source mapping is unavailable.",
      lookHere: "api/_stock-source-provider.js and the configured STOCK_SOURCE_PROVIDER_* environment variables",
      directions: [
        "Check the active provider ID and provider URL/credentials.",
        "Confirm the adapter returns normalized registration, status, source URL, image count and checked time.",
        "Do not change CMS stock until the provider snapshot is healthy again.",
      ],
    }));
  } else {
    const updatedMs = millis(refresh.updatedAt || provider.checkedAt);
    const ageHours = updatedMs ? (nowMs - updatedMs) / 3_600_000 : Infinity;
    const runAgeHours = refresh.startedAt ? (nowMs - millis(refresh.startedAt)) / 3_600_000 : 0;
    const progressAgeMinutes = millis(refresh.updatedAt) ? (nowMs - millis(refresh.updatedAt)) / 60_000 : Infinity;
    const runningAndProgressing = refresh.status === "running" && progressAgeMinutes <= 20;

    if (refresh.status === "running" && refresh.startedAt && runAgeHours > 2 && progressAgeMinutes > 20) {
      issues.push(issue({
        severity: "critical",
        code: "STOCK_SOURCE_REFRESH_STALLED",
        title: "Stock-source refresh has stopped progressing for more than 20 minutes",
        evidence: { refresh, runAgeHours: Number(runAgeHours.toFixed(2)), progressAgeMinutes: Number(progressAgeMinutes.toFixed(1)) },
        likelyCause: "The source scan stopped progressing, a provider request is hanging, or continuation scheduling is not advancing the run.",
        lookHere: "api/vansco-cache-live-refresh.js (current provider) or the active provider adapter refresh path",
        directions: [
          "Check the latest refresh run stage, remaining count and last error.",
          "Check Vercel runtime errors for the refresh route.",
          "Confirm the five-minute continuation cron is still firing while the current adapter is Vansco/Dragon.",
        ],
      }));
    } else if (ageHours > 14) {
      issues.push(issue({
        severity: "critical",
        code: "STOCK_SOURCE_REFRESH_STALE",
        title: "Stock-source data is more than 14 hours old",
        evidence: { checkedAt: provider.checkedAt, refreshUpdatedAt: refresh.updatedAt, ageHours: Number(ageHours.toFixed(2)) },
        likelyCause: "The source refresh has stopped, provider access changed, or the source adapter is not updating its normalized snapshot.",
        lookHere: "Stock-source adapter and scheduled refresh route",
        directions: ["Check the provider refresh status and Vercel cron executions.", "Check provider credentials/availability.", "Run a manual source refresh only after confirming no active run is already in progress."],
      }));
    } else if (ageHours > 8) {
      issues.push(issue({
        severity: "warning",
        code: "STOCK_SOURCE_REFRESH_OLD",
        title: "Stock-source data is getting old",
        evidence: { checkedAt: provider.checkedAt, ageHours: Number(ageHours.toFixed(2)) },
        likelyCause: "A scheduled refresh may have been missed or delayed.",
        lookHere: "Provider refresh schedule and latest monitor/source run",
        directions: ["Confirm the next scheduled source refresh is due.", "Check the last provider refresh result before manually restarting anything."],
      }));
    }
    const knownSourceFaults = provider?.diagnostics?.knownSourceFaults || snapshot.providerDiagnostics?.knownSourceFaults || {};
    const knownBaselineOnly = knownSourceFaults?.baselineOnly === true;
    if ((Number(refresh.failed || 0) > 0 || refresh.error) && !knownBaselineOnly) {
      const failed = Number(refresh.failed || 0);
      const succeeded = Number(refresh.succeeded || 0);
      const severity = failed >= 5 && (!runningAndProgressing || succeeded === 0) ? "critical" : "warning";
      issues.push(issue({
        severity,
        code: "STOCK_SOURCE_REFRESH_FAILURES",
        title: knownSourceFaults?.exceeded
          ? `DealerKit unreadable rows exceeded the known baseline of ${knownSourceFaults.budget || 2}`
          : "Stock-source refresh contains failed records",
        evidence: {
          failed,
          succeeded,
          remaining: refresh.remaining,
          error: refresh.error,
          progressAgeMinutes: Number(progressAgeMinutes.toFixed(1)),
          knownSourceFaults,
          diagnostics: provider.diagnostics || snapshot.providerDiagnostics || null,
        },
        likelyCause: knownSourceFaults?.exceeded
          ? "DealerKit now has more unreadable source rows than the established two-row baseline."
          : "One or more source detail requests failed or returned an unexpected payload.",
        lookHere: "Latest provider refresh run and failing source records",
        directions: knownSourceFaults?.exceeded
          ? ["Compare the failed-position count with the known baseline of two.", "Inspect DealerKit source diagnostics before changing CRM/Wix stock.", "Treat three or more unreadable rows as a new source-health issue."]
          : ["Inspect the latest refresh last_error and failed source URLs.", "Check whether the provider changed HTML/API fields.", "Avoid broad CMS changes until failed registrations are understood."],
      }));
    }
    if (Number(provider.vehicleCount || 0) === 0) {
      issues.push(issue({
        severity: "critical",
        code: "STOCK_SOURCE_ZERO_VEHICLES",
        title: "Stock source returned zero usable vehicles",
        evidence: { providerId: provider.providerId, refresh },
        likelyCause: "The source adapter is broken, provider access changed, or registration mapping failed.",
        lookHere: "api/_stock-source-provider.js",
        directions: ["Check raw provider response count.", "Check registration normalization/mapping.", "Do not trust Missing/Reserved comparisons while the source count is zero."],
      }));
    }
  }

  for (const [name, query] of Object.entries(queries)) {
    if (query?.ok !== false) continue;
    issues.push(issue({
      severity: "critical",
      code: "AUTHORITY_QUERY_FAILED",
      pipeline: query.pipeline || "system",
      title: `${name} authority check failed`,
      evidence: { name, error: query.error, collectionId: query.collectionId, siteId: query.siteId },
      likelyCause: "Wix credentials, collection access, collection ID, or the live authority endpoint failed.",
      lookHere: query.collectionId ? `Wix ${query.siteId || "site"} / ${query.collectionId}` : "Wix authority query",
      directions: ["Check the Wix API response/status first.", "Confirm the expected site ID and collection ID have not changed.", "Confirm the API key has CMS read access."],
    }));
  }

  if (Number(counts.rent2buyLive || 0) === 0 && rent2buyAuthorityHealthy) {
    issues.push(issue({
      severity: "critical",
      code: "RENT2BUY_LIVE_ZERO",
      pipeline: "rent2buy",
      title: "Authoritative Rent2Buy live collection has zero published registrations",
      evidence: { count: counts.rent2buyLive, authority: snapshot.authorities?.rent2buy },
      likelyCause: "ALLRENT2BUYVANS was emptied/drafted unexpectedly or the authority mapping is wrong.",
      lookHere: "VAN FINANCE Wix / ALLRENT2BUYVANS",
      directions: ["Open ALLRENT2BUYVANS in the Van Finance Wix CMS.", "Confirm live items are PUBLISHED, not Draft.", "Do not inspect the retired standalone Rent2Buy CMS as an authority."],
    }));
  }

  const deltaSpecs = [
    ["rent2buy_live", "Rent2Buy live stock", counts.rent2buyLive, previousCounts.rent2buyLive, "rent2buy", "VAN FINANCE Wix / ALLRENT2BUYVANS", rent2buyAuthorityHealthy],
    ["finance_live", "Van Finance live stock", counts.financeLive, previousCounts.financeLive, "finance", "VAN FINANCE Wix / VANFINANCE-ALLVANS", financeAuthorityHealthy],
    ["provider", "Stock-source vehicle count", counts.providerVehicles, previousCounts.providerVehicles, "system", "Active stock-source adapter", providerHealthy],
  ];
  for (const [key, label, current, previous, pipeline, lookHere, authorityHealthy] of deltaSpecs) {
    if (!authorityHealthy) continue;
    const found = countDeltaIssue({ key, label, current, previous, pipeline, lookHere, directions: ["Compare this monitor run with the previous run.", "Check whether a bulk publish/draft/import happened.", "Check the relevant source/collection before changing records manually."] });
    if (found) issues.push(found);
  }

  const previousRent2buyAuthorityHealthy = previousSnapshot?.queries?.rent2buy?.ok !== false;
  const reservedDelta = Number(counts.rent2buyReserved || 0) - Number(previousCounts.rent2buyReserved || 0);
  if (previousSnapshot && rent2buyAuthorityHealthy && previousRent2buyAuthorityHealthy && reservedDelta >= 3) {
    issues.push(issue({
      severity: reservedDelta >= 6 ? "critical" : "warning",
      code: "RENT2BUY_RESERVED_JUMP",
      pipeline: "rent2buy",
      title: `Rent2Buy Reserved count jumped by ${reservedDelta}`,
      evidence: { previous: previousCounts.rent2buyReserved || 0, current: counts.rent2buyReserved || 0, delta: reservedDelta },
      likelyCause: "Either several vehicles genuinely changed source status together, or stale/non-authoritative live registrations have entered the comparison.",
      lookHere: "VAN FINANCE Wix / ALLRENT2BUYVANS, then active stock-source status for the matching registrations",
      directions: ["List the registrations behind the Reserved count.", "Confirm each is PUBLISHED in ALLRENT2BUYVANS.", "Confirm each is actually Reserved/Sold/Deposit Taken at the active stock provider.", "If old draft registrations appear, check authority code before touching CMS data."],
    }));
  }

  const recentFailures = actionLogs.filter((entry) => !isIntentionalSafetyStop(entry) && (["failed", "partial_failure"].includes(clean(entry.status).toLowerCase()) || Number(entry.failure_count || 0) > 0));
  const recentDraftFailures = recentFailures.filter((entry) => !isPriceVatAction(entry));
  const recentPriceVatFailures = recentFailures.filter((entry) => isPriceVatAction(entry));

  if (recentDraftFailures.length) {
    const byPipeline = new Map();
    for (const entry of recentDraftFailures) {
      const pipeline = clean(entry.pipeline) || "system";
      const items = byPipeline.get(pipeline) || [];
      items.push(entry);
      byPipeline.set(pipeline, items);
    }
    for (const [pipeline, entries] of byPipeline) {
      issues.push(issue({
        severity: entries.length >= 2 ? "critical" : "warning",
        code: "DRAFT_ACTION_FAILURE",
        pipeline,
        title: `${entries.length} recent Stock Watch action failure${entries.length === 1 ? "" : "s"} in ${pipeline}`,
        evidence: { failures: entries.slice(0, 10).map((entry) => ({ traceId: entry.trace_id, registration: entry.registration, action: entry.action, error: entry.error, createdAt: entry.created_at })) },
        likelyCause: "The CMS action endpoint, Wix task, permissions, or publication state did not complete as expected.",
        lookHere: `stock_watch_action_logs for pipeline=${pipeline}, then the matching trace_id in Vercel runtime logs`,
        directions: ["Start with the newest failed trace ID.", "Check the exact collection/item result in the action log.", "Compare against the working Van Finance action path if Rent2Buy is the failing pipeline."],
      }));
    }
  }

  if (recentPriceVatFailures.length) {
    const byPipeline = new Map();
    for (const entry of recentPriceVatFailures) {
      const pipeline = clean(entry.pipeline) || "finance";
      const items = byPipeline.get(pipeline) || [];
      items.push(entry);
      byPipeline.set(pipeline, items);
    }
    for (const [pipeline, entries] of byPipeline) {
      const hasUnverifiedRollback = entries.some((entry) => entry?.result?.rollbackFullyVerified === false);
      issues.push(issue({
        severity: hasUnverifiedRollback || entries.length >= 2 ? "critical" : "warning",
        code: "PRICE_VAT_ACTION_FAILURE",
        pipeline,
        title: hasUnverifiedRollback
          ? `${entries.length} failed/partial price or VAT correction${entries.length === 1 ? "" : "s"} in ${pipeline} (manual Wix verification required)`
          : `${entries.length} failed price or VAT correction${entries.length === 1 ? "" : "s"} in ${pipeline}`,
        evidence: {
          hasUnverifiedRollback,
          failures: entries.slice(0, 10).map((entry) => ({
            traceId: entry.trace_id,
            registration: entry.registration,
            action: entry.action,
            error: entry.error,
            rollbackFullyVerified: entry?.result?.rollbackFullyVerified ?? null,
            createdAt: entry.created_at,
          })),
        },
        likelyCause: hasUnverifiedRollback
          ? "A price/VAT update failed mid-write and one or more Wix records could not be verified as restored or had concurrent edits."
          : "A controlled Finance or Rent2Buy price/VAT update failed before completing across all Wix collections.",
        lookHere: `stock_watch_action_logs for pipeline=${pipeline}, then Wix CMS and Vercel logs for the trace_id`,
        directions: [
          "Inspect the failed trace ID in stock_watch_action_logs.",
          "Check each listed Wix collection before retrying so concurrent edits are never overwritten.",
          "Re-preview in DealerKit Stock Watch before attempting another approval.",
        ],
      }));
    }
  }

  const staleStarted = actionLogs.filter((entry) => clean(entry.status).toLowerCase() === "started" && nowMs - millis(entry.created_at) > 10 * 60_000);
  if (staleStarted.length) {
    issues.push(issue({
      severity: "warning",
      code: "ACTION_TRACE_INCOMPLETE",
      title: "A Stock Watch action trace never recorded completion",
      evidence: { traces: staleStarted.slice(0, 10).map((entry) => ({ traceId: entry.trace_id, pipeline: entry.pipeline, registration: entry.registration, createdAt: entry.created_at })) },
      likelyCause: "A serverless invocation stopped before completion logging, or the function timed out/crashed.",
      lookHere: "Vercel runtime logs using the trace_id from stock_watch_action_logs",
      directions: ["Search Vercel logs for the trace ID.", "Check function duration/timeout and last emitted stage.", "Recheck CMS state before retrying the action."],
    }));
  }

  const successfulDrafts = actionLogs.filter((entry) => clean(entry.action).toLowerCase().includes("unpublish") && clean(entry.status).toLowerCase() === "completed" && Number(entry.changed_records || 0) > 0);
  const liveRent = new Set(snapshot?.registrations?.rent2buyLive || []);
  const liveFinance = new Set(snapshot?.registrations?.financeLive || []);
  for (const entry of successfulDrafts) {
    const reg = clean(entry.registration, 20).toUpperCase();
    if (!reg) continue;
    const liveSet = entry.pipeline === "rent2buy" ? liveRent : entry.pipeline === "finance" ? liveFinance : null;
    if (!liveSet?.has(reg)) continue;
    issues.push(issue({
      severity: "critical",
      code: "DRAFTED_VEHICLE_REAPPEARED",
      pipeline: entry.pipeline,
      registration: reg,
      title: `${reg} reappeared live after a successful Draft action`,
      evidence: { traceId: entry.trace_id, completedAt: entry.completed_at, authority: entry.authority, currentLive: true },
      likelyCause: "A stale mirror/category source republished the registration, the wrong live authority is being read, or an external sync republished it after the Draft action.",
      lookHere: entry.pipeline === "rent2buy" ? "VAN FINANCE Wix / ALLRENT2BUYVANS and the draft-action trace" : "VAN FINANCE Wix / VANFINANCE-ALLVANS and the draft-action trace",
      directions: ["Verify the registration's current publish status in the canonical collection.", "Inspect the action trace and the timestamp of any later stock sync.", "Check for a republish/import job after the successful Draft action."],
    }));
  }

  const vatDiscrepancies = Array.isArray(snapshot?.vatDiscrepancies) ? snapshot.vatDiscrepancies : [];
  if (providerHealthy && financeAuthorityHealthy && vatDiscrepancies.length > 0) {
    const highRisk = vatDiscrepancies.filter((item) => item.priority === "high" || item.highRiskUnderstatedVat === true);
    const severity = highRisk.length > 0 ? "critical" : "warning";
    const plural = vatDiscrepancies.length === 1 ? "y" : "ies";
    issues.push(issue({
      severity,
      code: "FINANCE_VAT_DISCREPANCY",
      pipeline: "finance",
      title: highRisk.length > 0
        ? `${vatDiscrepancies.length} Finance Van VAT discrepanc${plural} detected (${highRisk.length} advertised without + VAT)`
        : `${vatDiscrepancies.length} Finance Van VAT discrepanc${plural} detected`,
      evidence: {
        count: vatDiscrepancies.length,
        highRiskCount: highRisk.length,
        registrations: vatDiscrepancies.slice(0, 20).map((item) => item.registration),
        vehicles: vatDiscrepancies.slice(0, 15).map((item) => ({
          registration: item.registration,
          retailPrice: item.retailPrice ?? null,
          dealerVatStatus: item.dealerVatStatus,
          wixVatStatus: item.wixVatStatus,
          wixVatRaw: item.wixVatRaw || "",
          priority: item.priority || "standard",
        })),
      },
      likelyCause: "Published Van Finance Wix listings disagree with live DealerKit VAT treatment, risking incorrect displayed prices and finance calculator VAT deposits.",
      lookHere: "DealerKit Stock Watch -> Finance Vans -> VAT Discrepancies (VANFINANCE-ALLVANS & VANFINANCEPAGES)",
      directions: [
        "Open DealerKit Stock Watch in the Finance Vans view and select VAT Discrepancies.",
        "Compare live DealerKit VAT status against Van Finance Company's published VAT status for each flagged registration.",
        "Use Update VAT to preview, manually approve, and verify the live Wix correction.",
      ],
    }));
  }

  const financePriceDiscrepancies = Array.isArray(snapshot?.financePriceDiscrepancies) ? snapshot.financePriceDiscrepancies : [];
  if (providerHealthy && financeAuthorityHealthy && financePriceDiscrepancies.length > 0) {
    const plural = financePriceDiscrepancies.length === 1 ? "y" : "ies";
    issues.push(issue({
      severity: "warning",
      code: "FINANCE_PRICE_DISCREPANCY",
      pipeline: "finance",
      title: `${financePriceDiscrepancies.length} Finance Van retail price discrepanc${plural} detected`,
      evidence: {
        count: financePriceDiscrepancies.length,
        registrations: financePriceDiscrepancies.slice(0, 20).map((item) => item.registration),
        vehicles: financePriceDiscrepancies.slice(0, 15),
      },
      likelyCause: "DealerKit retail price changed since Van Finance Wix was last updated.",
      lookHere: "DealerKit Stock Watch -> Finance Vans -> Price differences",
      directions: [
        "Open DealerKit Stock Watch in Finance Vans and select Price differences.",
        "Review each retail price change with Update Price and confirm after checking Wix listing/detail alignment.",
      ],
    }));
  }

  const financeCombinedDiscrepancies = Array.isArray(snapshot?.financeCombinedDiscrepancies) ? snapshot.financeCombinedDiscrepancies : [];
  if (providerHealthy && financeAuthorityHealthy && financeCombinedDiscrepancies.length > 0) {
    const highRisk = financeCombinedDiscrepancies.filter((item) => item.priority === "high" || item.highRiskUnderstatedVat === true);
    const plural = financeCombinedDiscrepancies.length === 1 ? "y" : "ies";
    issues.push(issue({
      severity: highRisk.length > 0 ? "critical" : "warning",
      code: "FINANCE_PRICE_VAT_DISCREPANCY",
      pipeline: "finance",
      title: highRisk.length > 0
        ? `${financeCombinedDiscrepancies.length} combined Finance Price & VAT discrepanc${plural} detected (${highRisk.length} advertised without + VAT)`
        : `${financeCombinedDiscrepancies.length} combined Finance Price & VAT discrepanc${plural} detected`,
      evidence: {
        count: financeCombinedDiscrepancies.length,
        highRiskCount: highRisk.length,
        registrations: financeCombinedDiscrepancies.slice(0, 20).map((item) => item.registration),
        vehicles: financeCombinedDiscrepancies.slice(0, 15),
      },
      likelyCause: "Both the retail price and VAT classification on Van Finance Wix disagree with live DealerKit stock.",
      lookHere: "DealerKit Stock Watch -> Finance Vans -> Price differences / VAT Discrepancies",
      directions: [
        "Open DealerKit Stock Watch in Finance Vans and review each combined discrepancy.",
        "Use Update Price & VAT to verify the penny-level net/gross basis and reconcile retail price and VAT together.",
      ],
    }));
  }

  const rent2buyPriceDiscrepancies = Array.isArray(snapshot?.rent2buyPriceDiscrepancies) ? snapshot.rent2buyPriceDiscrepancies : [];
  if (providerHealthy && rent2buyAuthorityHealthy && rent2buyPriceDiscrepancies.length > 0) {
    const plural = rent2buyPriceDiscrepancies.length === 1 ? "y" : "ies";
    issues.push(issue({
      severity: "warning",
      code: "RENT2BUY_PRICE_DISCREPANCY",
      pipeline: "rent2buy",
      title: `${rent2buyPriceDiscrepancies.length} Rent2Buy retail/matrix price discrepanc${plural} detected`,
      evidence: {
        count: rent2buyPriceDiscrepancies.length,
        registrations: rent2buyPriceDiscrepancies.slice(0, 20).map((item) => item.registration),
        vehicles: rent2buyPriceDiscrepancies.slice(0, 15),
      },
      likelyCause: "Published Rent2Buy rental pricing in ALLRENT2BUYVANS no longer matches the authoritative Felix matrix calculated from current DealerKit retail price, year, and mileage.",
      lookHere: "DealerKit Stock Watch -> Rent2Buy Vans -> Price differences (ALLRENT2BUYVANS & VANPAGES)",
      directions: [
        "Open DealerKit Stock Watch in Rent2Buy Vans and select Price differences.",
        "Verify protected specials remain excluded and use Update Price to preview and confirm matrix recalculation.",
      ],
    }));
  }

  const pendingPublicVerifications = Array.isArray(snapshot?.pendingPublicVerifications) ? snapshot.pendingPublicVerifications : [];
  if (pendingPublicVerifications.length > 0) {
    const plural = pendingPublicVerifications.length === 1 ? "" : "s";
    issues.push(issue({
      severity: "warning",
      code: "PENDING_PUBLIC_VERIFICATION",
      pipeline: "system",
      title: `${pendingPublicVerifications.length} price/VAT correction${plural} awaiting public website verification`,
      evidence: {
        count: pendingPublicVerifications.length,
        records: pendingPublicVerifications.slice(0, 20),
      },
      likelyCause: "A Wix CMS correction was started or committed, and the live public website(s) and calculator have not yet confirmed the updated figures.",
      lookHere: "DealerKit Stock Watch (Finance Vans / Rent2Buy Vans) and vansco_stock_watch pending verification records",
      directions: [
        "Open each flagged registration in Stock Watch and run Re-check live website.",
        "If Wix failed or rolled back, verify live Wix collections manually before retrying.",
      ],
    }));
  }

  const verification = snapshot?.reconciliationVerification || null;
  if (verification && typeof verification === "object") {
    for (const [pipeline, state] of Object.entries(verification)) {
      if (!state || state.verified !== false) continue;
      issues.push(issue({
        severity: "warning",
        code: "RECONCILIATION_SOURCE_UNVERIFIED",
        pipeline,
        title: `${pipeline === "rent2buy" ? "Rent2Buy" : "Finance"} price/VAT reconciliation is unverified (incomplete or unavailable source data)`,
        evidence: {
          pipeline,
          verified: false,
          reason: clean(state.reason, 400) || "Incomplete or unavailable source data.",
        },
        likelyCause: "Required DealerKit, Wix CMS, or protected-specials source data was incomplete or unavailable; discrepancy counts are reported as unverified rather than zero.",
        lookHere: `Stock Watch Monitor snapshot.reconciliationVerification.${pipeline}`,
        directions: [
          "Check DealerKit snapshot completeness, Wix authority query status, and Supabase availability.",
          "Do not treat an unverified check as zero discrepancies.",
        ],
      }));
    }
  }

  return issues;
}

export function summariseMonitorHealth(issues = []) {
  const critical = issues.filter((item) => item.severity === "critical").length;
  const warning = issues.filter((item) => item.severity === "warning").length;
  return {
    health: critical ? "critical" : warning ? "warning" : "healthy",
    issueCount: critical + warning,
    criticalCount: critical,
    warningCount: warning,
  };
}