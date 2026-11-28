import { useEffect, useMemo, useRef, useState } from "react";
import {
  CHECK_BATCH_SIZE,
  GROUP_AGENT_DISCOVERY_COMPLETE,
  GROUP_AGENT_INSPECTION_COMPLETE,
  GROUP_AGENT_INSPECTION_PROGRESS,
  GROUP_POST_EVENT_ACK,
  GROUP_POST_STATUS_COMPLETE,
  GROUP_POST_STATUS_PROGRESS,
  GROUP_POST_STATUS_EVENT,
  GROUP_POST_STATUS_EVENT_ACK,
  GROUP_POST_SUBMITTED,
  applyGroupInspection,
  archiveFacebookGroup,
  awaitingPostQueue,
  cancelFacebookGroupAgentJob,
  checkQueueKey,
  getFacebookHelperStatus,
  groupCheckQueue,
  groupDueState,
  groupPostingLabel,
  isReadyToTest,
  isUnsuitableForTesting,
  groupPipeline,
  hydrateFacebookGroups,
  loadFacebookGroups,
  markGroupAccepted,
  markGroupPostStatus,
  markGroupPosted,
  mergeFacebookGroupsByRecentPostState,
  normalizeFacebookGroupUrl,
  mergeDiscoveredGroupsWithReport,
  prepareFacebookGroupPost,
  recoverFacebookGroupsFromSnapshot,
  requestFacebookGroupRecoverySnapshot,
  restoreFacebookGroup,
  saveFacebookGroups,
  scoreFacebookGroups,
  setGroupRepeatDays,
  startFacebookGroupDiscovery,
  startFacebookGroupInspection,
  startFacebookPostStatusCheck,
} from "../services/facebookGroupsAgent.js";
import { mergeMuseGroupImport, museFlagLabel, parseMuseGroupsCsv } from "../services/museGroupImport.js";
import { londonDateKey } from "../lib/marketingDailyOperations.js";
import { groupActivitySourceId } from "../lib/rent2buyGroupRenewals.js";
import { recordDailyMarketingActivity } from "../services/marketingDailyOperations.js";
import { getStoredMarketingAccessKey, MARKETING_ACCESS_HEADER } from "../services/marketingAccess.js";

async function renewalRequest(body) {
  const response = await fetch(body ? "/api/rent2buy-group-renewals" : "/api/rent2buy-group-renewals?view=queue", {
    headers: { [MARKETING_ACCESS_HEADER]: getStoredMarketingAccessKey(), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The renewal queue is unavailable.");
  return data;
}

// One "Check All" run at a time per product, kept in this browser so an interrupted
// run resumes without repeating finished groups.
function checkRunStorageKey(productKey) {
  return `vfcFacebookGroupsCheckRun:${productKey}`;
}

function loadCheckRun(productKey) {
  try {
    const run = JSON.parse(window.localStorage.getItem(checkRunStorageKey(productKey)) || "null");
    if (!run || !Array.isArray(run.keys) || Date.now() - Date.parse(run.startedAt || 0) > 3 * 86400000) return null;
    // A page reload interrupts a run; it waits for Resume (a late batch result still counts).
    return ["running", "stopping"].includes(run.status) ? { ...run, status: "stopped" } : run;
  } catch {
    return null;
  }
}

function emptyCheckCounts(kind) {
  return kind === "posts"
    ? { approved: 0, declined: 0, awaiting: 0, unverified: 0, unavailable: 0 }
    : { checked: 0, canPost: 0, membershipPending: 0, removed: 0 };
}

function addCheckOutcome(counts, kind, outcome) {
  const next = { ...counts };
  if (kind === "posts") {
    const key = outcome?.accepted ? "approved" : outcome?.declined ? "declined" : outcome?.unavailable ? "unavailable"
      : outcome?.pending ? "awaiting" : "unverified";
    next[key] = Number(next[key] || 0) + 1;
    return next;
  }
  next.checked = Number(next.checked || 0) + 1;
  if (outcome?.unavailable || outcome?.explicitStatus === "Red") next.removed = Number(next.removed || 0) + 1;
  else if (outcome?.membershipPending) next.membershipPending = Number(next.membershipPending || 0) + 1;
  else if (outcome?.canPost) next.canPost = Number(next.canPost || 0) + 1;
  return next;
}

function outcomeKey(kind, outcome) {
  const url = normalizeFacebookGroupUrl(outcome?.requestedUrl || outcome?.url || outcome?.groupUrl || "").toLowerCase();
  return kind === "posts" ? `${url}|${String(outcome?.registration || "").toUpperCase()}` : url;
}

function checkCountsLabel(kind, counts = {}) {
  return kind === "posts"
    ? `${counts.approved || 0} approved · ${counts.declined || 0} declined · ${counts.awaiting || 0} still awaiting · ${counts.unverified || 0} unable to verify${counts.unavailable ? ` · ${counts.unavailable} group${counts.unavailable === 1 ? "" : "s"} unavailable` : ""}`
    : `${counts.checked || 0} checked · ${counts.canPost || 0} can post · ${counts.membershipPending || 0} membership pending · ${counts.removed || 0} unavailable or rules forbid adverts`;
}

function clean(value) {
  return String(value ?? "").trim();
}

function vehicleKey(vehicle) {
  return String(vehicle?.id || vehicle?.registration || vehicle?.reg || vehicle?.title || "");
}

function vehicleLabel(vehicle) {
  const reg = clean(vehicle?.registration || vehicle?.reg || vehicle?.title).toUpperCase();
  const name = clean(vehicle?.name || vehicle?.vanDescription || vehicle?.description);
  return [reg, name].filter(Boolean).join(" - ") || "Van";
}

function registrationKey(value) {
  return clean(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function usedVansStorageKey(productKey) {
  return `vfcFacebookGroupsUsedVans:${productKey}`;
}

function groupActivityType(productKey) {
  return productKey === "rent2buy" ? "rent2buy_groups_post" : "van_finance_groups_post";
}

function groupActivityDestination(productKey) {
  return productKey === "rent2buy" ? "Rent2Buy Facebook Groups" : "Van Finance Groups & Classifieds";
}

function loadUsedVanKeys(productKey) {
  if (typeof window === "undefined") return [];
  try {
    const saved = JSON.parse(window.localStorage.getItem(usedVansStorageKey(productKey)) || "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveUsedVanKeys(productKey, keys) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(usedVansStorageKey(productKey), JSON.stringify(keys || []));
}

function statusClass(status) {
  if (status === "Green") return "success";
  if (status === "Red") return "danger";
  return "warning";
}

function checkedLabel(value) {
  if (!value) return "Not live-checked yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Checked";
  return `Checked ${date.toLocaleDateString("en-GB")}`;
}

function dateLabel(value, fallback = "Never") {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toLocaleDateString("en-GB");
}

function yesNoUnknown(value, yes = "Yes", no = "No") {
  if (value === true) return yes;
  if (value === false) return no;
  return "Unknown";
}

function postStatusLabel(group) {
  if (group.postStatus === "accepted") return "Accepted";
  if (group.postStatus === "pending") return "Pending admin approval";
  if (group.postStatus === "awaiting") return "Awaiting acceptance check";
  if (group.postStatus === "not_found") return "Not found yet";
  if (group.postStatus === "declined") return "Declined";
  if (group.postStatus === "unavailable") return "Unavailable";
  return group.postCount ? "Posted before" : "Not posted yet";
}

function pipelineLabel(group) {
  const pipeline = groupPipeline(group);
  if (pipeline === "proven") return "PROVEN";
  if (pipeline === "testing") return "AWAITING";
  if (pipeline === "membership_pending") return "PENDING MEMBERSHIP";
  if (pipeline === "archived") return "ARCHIVED";
  return "NEW";
}

export default function FacebookGroupsAgentPage({
  productKey,
  vehicles,
  vehiclesLoading,
  vehiclesError,
}) {
  const isRent2Buy = productKey === "rent2buy";
  const title = isRent2Buy ? "Rent2Buy Facebook Groups" : "Van Finance Groups & Classifieds";
  const [groups, setGroups] = useState(() => loadFacebookGroups());
  const [selectedVehicleId, setSelectedVehicleId] = useState("");
  const [usedVehicleKeys, setUsedVehicleKeys] = useState(() => loadUsedVanKeys(productKey));
  const [statusFilter, setStatusFilter] = useState("All");
  const [segmentFilter, setSegmentFilter] = useState("All");
  const [pipelineView, setPipelineView] = useState("ready");
  const suitableSeen = useRef(new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState("");
  const [checkRun, setCheckRunState] = useState(() => loadCheckRun(productKey));
  const checkRunRef = useRef(checkRun);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  function recordGroupPostActivity({ groupUrl, groupName, registration, postedAt, renewalDate, jobId, automatic, approvalState, permalink }) {
    const activityDate = londonDateKey(postedAt ? new Date(postedAt) : new Date());
    const canonicalUrl = normalizeFacebookGroupUrl(groupUrl || "");
    const sourceId = groupActivitySourceId(productKey, canonicalUrl, registration, activityDate);

    return recordDailyMarketingActivity(groupActivityType(productKey), {
      activityDate,
      source: "facebook_groups",
      sourceId,
      metadata: {
        destination: groupActivityDestination(productKey),
        group_url: canonicalUrl,
        group_name: clean(groupName),
        registration: clean(registration).toUpperCase(),
        ...(isRent2Buy ? { submitted_at: postedAt || new Date().toISOString(), posting_mode: automatic ? "automatic" : "manual" } : {}),
        ...(renewalDate ? { renewal_run_date: renewalDate, renewal_job_id: jobId, approval_outcome: approvalState || "submitted" } : {}),
        ...(permalink ? { post_permalink: permalink } : {}),
      },
    });
  }
  function recordGroupApproval(event) {
    if (event?.reviewIdentity) {
      return renewalRequest({ action: "review", groupUrl: event.groupUrl, target: event.reviewIdentity,
        result: event.accepted ? "accepted" : event.declined ? "declined" : event.pending ? "pending" : "unknown",
        observedAt: event.observedAt, permalink: event.matchedUrl });
    }
    if (!isRent2Buy || !event?.postedAt) return Promise.resolve();
    const approval = event.accepted ? "accepted" : event.declined ? "declined" : event.pending ? "pending" : "";
    return approval ? renewalRequest({ action: "approval", groupUrl: event.groupUrl || event.url, registration: event.registration,
      postedAt: event.postedAt, checkedAt: event.checkedAt || new Date().toISOString(), approval, reason: event.reason }) : Promise.resolve();
  }
  const [message, setMessage] = useState("");
  const [lastRun, setLastRun] = useState(null);
  const [museImport, setMuseImport] = useState(null);
  const [helperStatus, setHelperStatus] = useState({
    checking: true,
    connected: false,
    version: "",
    capabilities: [],
    hostname: "",
  });

  const scoredGroups = useMemo(
    () => scoreFacebookGroups(groups, productKey),
    [groups, productKey],
  );

  const activeGroups = useMemo(
    () => scoredGroups.filter((group) => !group.archived),
    [scoredGroups],
  );

  const archivedGroups = useMemo(
    () => scoredGroups.filter((group) => group.archived),
    [scoredGroups],
  );

  const newGroups = useMemo(
    () => activeGroups.filter((group) => groupPipeline(group) === "new" && !isUnsuitableForTesting(group)),
    [activeGroups],
  );

  const readyGroups = useMemo(
    () => activeGroups.filter((group) => isReadyToTest(group)),
    [activeGroups],
  );

  const unsuitableGroups = useMemo(
    () => activeGroups.filter((group) => isUnsuitableForTesting(group)),
    [activeGroups],
  );

  const membershipPendingGroups = useMemo(
    () => activeGroups.filter((group) => groupPipeline(group) === "membership_pending"),
    [activeGroups],
  );

  const provenGroups = useMemo(
    () => activeGroups.filter((group) => groupPipeline(group) === "proven"),
    [activeGroups],
  );

  const dueGroups = useMemo(
    () => provenGroups.filter((group) => groupDueState(group).due),
    [provenGroups],
  );
  const awaitingGroups = useMemo(
    () => activeGroups.filter((group) =>
      ["awaiting", "pending", "not_found"].includes(group.postStatus)
    ),
    [activeGroups],
  );

  const segments = useMemo(
    () => ["All", ...new Set(activeGroups.map((group) => group.segment).filter(Boolean))],
    [activeGroups],
  );

  const pipelineGroups = showArchived
    ? archivedGroups
    : pipelineView === "proven"
      ? provenGroups
      : pipelineView === "awaiting"
        ? awaitingGroups
        : pipelineView === "membership_pending"
          ? membershipPendingGroups
          : pipelineView === "ready"
            ? readyGroups
            : pipelineView === "unsuitable"
              ? unsuitableGroups
              : newGroups;

  const visibleGroups = useMemo(
    () => pipelineGroups
      .filter((group) => statusFilter === "All" || group.status === statusFilter)
      .filter((group) => segmentFilter === "All" || group.segment === segmentFilter)
      .slice(0, 100),
    [pipelineGroups, statusFilter, segmentFilter],
  );

  const selectedVehicle = useMemo(
    () => (vehicles || []).find((vehicle) => vehicleKey(vehicle) === selectedVehicleId) || null,
    [vehicles, selectedVehicleId],
  );

  const rotationVehicles = useMemo(
    () => (vehicles || []).filter((vehicle) => {
      const key = vehicleKey(vehicle);
      return key === selectedVehicleId || !usedVehicleKeys.includes(key);
    }),
    [vehicles, selectedVehicleId, usedVehicleKeys],
  );
  const groupQueue = useMemo(() => groupCheckQueue(groups, productKey), [groups, productKey]);
  const postQueue = useMemo(() => awaitingPostQueue(groups, productKey), [groups, productKey]);
  const supportsCancel = helperStatus.capabilities.includes("groups-agent-cancel");

  function setCheckRun(next) {
    checkRunRef.current = next;
    setCheckRunState(next);
    try {
      if (next && next.status !== "complete") window.localStorage.setItem(checkRunStorageKey(productKey), JSON.stringify(next));
      else window.localStorage.removeItem(checkRunStorageKey(productKey));
    } catch {}
  }

  // Remaining items of a run that are still eligible (archived or decided items drop out).
  function checkRunTargets(run) {
    if (!run) return [];
    const done = new Set(run.done || []);
    const live = run.kind === "posts"
      ? awaitingPostQueue(groupsRef.current, productKey)
      : scoreFacebookGroups(groupsRef.current, productKey).filter((group) => !group.archived && group.status !== "Red");
    const liveByKey = new Map(live.map((group) => [checkQueueKey(group), group]));
    return run.keys.filter((key) => !done.has(key)).map((key) => liveByKey.get(key)).filter(Boolean);
  }

  function finishCheckRun(run, status, note = "") {
    setBusy("");
    if (!run) return;
    const next = { ...run, status, current: null, inBatch: 0, finishedAt: new Date().toISOString(), note };
    setCheckRun(next);
    const what = run.kind === "posts" ? "Awaiting post check" : "Group check";
    const remaining = checkRunTargets(next).length;
    setMessage(`${what} ${status === "complete" ? "finished" : `stopped with ${remaining} left`}: ${checkCountsLabel(run.kind, run.counts)}.${note ? ` ${note}` : ""}`);
  }

  async function runNextCheckBatch() {
    const run = checkRunRef.current;
    if (!run) return;
    if (run.status !== "running") {
      finishCheckRun(run, "stopped");
      return;
    }
    const targets = checkRunTargets(run);
    if (!targets.length) {
      finishCheckRun(run, "complete");
      return;
    }
    const batch = targets.slice(0, CHECK_BATCH_SIZE);
    try {
      const ack = run.kind === "posts"
        ? await startFacebookPostStatusCheck(batch, productKey, batch.length)
        : await startFacebookGroupInspection(batch, productKey, batch.length);
      setCheckRun({ ...checkRunRef.current, current: { jobId: ack.jobId, keys: batch.map(checkQueueKey) }, inBatch: 0 });
    } catch (error) {
      finishCheckRun(checkRunRef.current, "stopped", error.message || "The helper could not start the next batch.");
    }
  }

  // Starts (or resumes) a run over the whole queue; the helper works in batches
  // and the next batch starts automatically until the queue is finished or stopped.
  async function startCheckRun(kind, explicitKeys = null) {
    if (!explicitKeys) {
      if (busy) return;
      if (!(await requireGroupsHelper())) return;
    }
    const existing = checkRunRef.current;
    let run;
    if (!explicitKeys && existing && existing.kind === kind && existing.status !== "complete" && checkRunTargets(existing).length) {
      run = { ...existing, status: "running", current: null, inBatch: 0, note: "" };
    } else {
      const keys = explicitKeys || (kind === "posts" ? postQueue : groupQueue).map(checkQueueKey);
      if (!keys.length) {
        setMessage(kind === "posts" ? "No adverts are awaiting an approval check." : "Every active group has been checked in the last week.");
        return;
      }
      run = { kind, startedAt: new Date().toISOString(), keys, done: [], counted: [], current: null, inBatch: 0,
        status: "running", counts: emptyCheckCounts(kind) };
    }
    setCheckRun(run);
    setBusy(kind === "posts" ? "post-status" : "inspection");
    setMessage("");
    await runNextCheckBatch();
  }

  async function stopCheckRun() {
    const run = checkRunRef.current;
    if (!run || !["running", "stopping"].includes(run.status)) return;
    if (!run.current) {
      finishCheckRun(run, "stopped");
      return;
    }
    setCheckRun({ ...run, status: "stopping" });
    if (supportsCancel) {
      try {
        await cancelFacebookGroupAgentJob(run.current.jobId);
        return;
      } catch {}
    }
    setMessage("Stopping after the item in progress finishes its batch.");
  }

  // Live progress for one item; returns false when it does not belong to the run.
  function countCheckOutcome(jobId, kind, outcome) {
    const run = checkRunRef.current;
    if (!run || run.kind !== kind || run.current?.jobId !== jobId) return false;
    const key = outcomeKey(kind, outcome);
    if ((run.counted || []).includes(key)) return true;
    setCheckRun({ ...run, counted: [...(run.counted || []), key], inBatch: Number(run.inBatch || 0) + 1,
      counts: addCheckOutcome(run.counts, kind, outcome) });
    return true;
  }

  // A finished helper batch; returns false when it was not started by the run.
  function completeCheckBatch(jobId, kind, outcomes) {
    const run = checkRunRef.current;
    if (!run || run.kind !== kind || !run.current || run.current.jobId !== jobId) return false;
    let counts = run.counts;
    const counted = new Set(run.counted || []);
    for (const outcome of outcomes) {
      const key = outcomeKey(kind, outcome);
      if (counted.has(key)) continue;
      counted.add(key);
      counts = addCheckOutcome(counts, kind, outcome);
    }
    // A full batch is finished as a whole. A batch stopped part-way only finishes the
    // items Facebook actually reported, so Resume still checks the rest.
    const reported = new Set(outcomes.map((outcome) =>
      normalizeFacebookGroupUrl(outcome?.requestedUrl || outcome?.url || outcome?.groupUrl || "").toLowerCase()));
    const finishedKeys = run.status === "stopping" ? run.current.keys.filter((key) => reported.has(key)) : run.current.keys;
    const next = { ...run, counts, counted: [...counted], done: [...new Set([...(run.done || []), ...finishedKeys])],
      current: null, inBatch: 0 };
    if (kind === "posts" && outcomes.some((outcome) => outcome?.restricted)) {
      finishCheckRun(next, "stopped", "Facebook asked for a security check, so checking stopped. Complete it in Facebook, then resume.");
      return true;
    }
    if (next.status === "running") {
      setCheckRun(next);
      window.setTimeout(() => void runNextCheckBatch(), 1500);
    } else {
      finishCheckRun(next, "stopped");
    }
    return true;
  }

  const counts = useMemo(() => {
    const result = {
      total: activeGroups.length,
      new: newGroups.length,
      ready: readyGroups.length,
      unsuitable: unsuitableGroups.length,
      membershipPending: membershipPendingGroups.length,
      awaiting: awaitingGroups.length,
      proven: provenGroups.length,
      due: dueGroups.length,
      archived: archivedGroups.length,
      green: 0,
      amber: 0,
    };
    for (const group of activeGroups) {
      if (group.status === "Green") result.green += 1;
      else if (group.status !== "Red") result.amber += 1;
    }
    return result;
  }, [activeGroups, newGroups, readyGroups, unsuitableGroups, membershipPendingGroups, awaitingGroups, provenGroups, dueGroups, archivedGroups]);

  const musePreview = useMemo(
    () => (museImport?.files?.length ? mergeMuseGroupImport(groups, museImport.files).report : null),
    [groups, museImport],
  );

  useEffect(() => {
    setUsedVehicleKeys(loadUsedVanKeys(productKey));
    setSelectedVehicleId("");
  }, [productKey]);

  useEffect(() => {
    let cancelled = false;

    hydrateFacebookGroups(loadFacebookGroups())
      .then((restored) => {
        if (!cancelled) setGroups((current) => {
          const merged = mergeFacebookGroupsByRecentPostState(current, restored);
          saveFacebookGroups(merged);
          return merged;
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function checkHelper() {
      const status = await getFacebookHelperStatus();
      if (cancelled) return;
      setHelperStatus({ checking: false, ...status });

      if (status.connected && status.capabilities.includes("groups-state-recovery")) {
        try {
          const response = await requestFacebookGroupRecoverySnapshot();
          if (cancelled) return;
          const approvalItems = Array.isArray(response?.snapshot?.approvalItems)
            ? response.snapshot.approvalItems
            : [];
          setGroups((current) => {
            const recovered = recoverFacebookGroupsFromSnapshot(current, response?.snapshot || {});
            saveFacebookGroups(recovered);
            return recovered;
          });
          if (approvalItems.length) {
            setMessage(`Recovered ${approvalItems.length} Facebook group post${approvalItems.length === 1 ? "" : "s"} still waiting for approval from the browser helper.`);
          }
        } catch {
          // Recovery is best-effort. Persistent server state remains the source of truth.
        }
      }
    }

    checkHelper();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    function persist(update) {
      setGroups((current) => {
        const next = typeof update === "function" ? update(current) : update;
        saveFacebookGroups(next);
        return next;
      });
    }

    function handleMessage(event) {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const payload = event.data || {};
      if (payload.source !== "vfc-facebook-helper") return;

      if (payload.type === GROUP_AGENT_DISCOVERY_COMPLETE) {
        if (payload.productKey && payload.productKey !== productKey) return;
        const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
        const { groups: merged, report } = mergeDiscoveredGroupsWithReport(groupsRef.current, candidates, productKey);
        groupsRef.current = merged;
        setGroups(merged);
        saveFacebookGroups(merged);
        setBusy("");
        setLastRun({
          type: "discovery",
          found: report.added,
          known: report.known,
          queries: Number(payload.queryCount || 0),
          at: new Date().toISOString(),
        });
        setMessage(
          `Discovery searched ${Number(payload.queryCount || 0)} places/group types: ${report.added} new group${report.added === 1 ? "" : "s"} added`
          + `, ${report.known} already on record${report.knownArchived ? ` (${report.knownArchived} archived, left archived)` : ""}`
          + `${report.outOfScope ? `, ${report.outOfScope} outside the ${isRent2Buy ? "Rent2Buy area or " : ""}relevant group types` : ""}.`
          + `${report.added ? " Checking the new groups now." : ""}`,
        );
        if (report.added) void startCheckRun("groups", report.addedUrls.map((url) => url.toLowerCase()));
        return;
      }

      if (payload.type === GROUP_AGENT_INSPECTION_COMPLETE) {
        if (payload.productKey && payload.productKey !== productKey) return;
        const inspections = Array.isArray(payload.inspections) ? payload.inspections : [];
        let archivedCount = 0;
        persist((current) => {
          const updated = applyGroupInspection(current, inspections, productKey);
          archivedCount = updated.filter((group) =>
            group.archived && !current.find((old) => old.id === group.id)?.archived
          ).length;
          return updated;
        });
        if (completeCheckBatch(payload.jobId, "groups", inspections)) return;
        setBusy("");
        setLastRun({ type: "inspection", checked: inspections.length, at: new Date().toISOString() });
        setMessage(
          `Live check completed for ${inspections.length} group${inspections.length === 1 ? "" : "s"}.${archivedCount ? ` ${archivedCount} dead/unavailable group${archivedCount === 1 ? "" : "s"} removed from the active pipelines.` : ""}`,
        );
        return;
      }

      if (payload.type === GROUP_POST_SUBMITTED && payload.event) {
        const postEvent = payload.event;
        if (postEvent.productKey && postEvent.productKey !== productKey) return;
        persist((current) => markGroupPosted(current, postEvent.groupUrl, {
          postedAt: postEvent.postedAt,
          registration: postEvent.registration,
          approvalState: postEvent.approvalState === "accepted" ? "accepted" : "awaiting",
        }));
        markVehicleUsed(postEvent.registration, selectedVehicleId);
        recordGroupPostActivity({
          groupUrl: postEvent.groupUrl,
          groupName: postEvent.groupName,
          registration: postEvent.registration,
          postedAt: postEvent.postedAt,
        }).catch((error) => {
          setMessage(`${postEvent.groupName || "Facebook group"} was recorded as posted, but Content Operations could not be updated: ${error.message || "unknown error"}`);
        });
        window.postMessage({
          source: "vfc-marketing-crm",
          type: GROUP_POST_EVENT_ACK,
          eventId: postEvent.id || "",
        }, window.location.origin);
        setMessage(
          `${postEvent.groupName || "Facebook group"} recorded as posted. It now sits in Awaiting until Facebook visibility/approval is confirmed.`,
        );
        return;
      }

      if (payload.type === GROUP_AGENT_INSPECTION_PROGRESS) {
        if (payload.productKey && payload.productKey !== productKey) return;
        countCheckOutcome(payload.jobId, "groups", payload.inspection || {});
        return;
      }

      if (payload.type === GROUP_POST_STATUS_PROGRESS) {
        if (payload.productKey && payload.productKey !== productKey) return;
        persist((current) => markGroupPostStatus(current, payload.result));
        void recordGroupApproval(payload.result).catch(() => {});
        countCheckOutcome(payload.jobId, "posts", payload.result || {});
        return;
      }

      if (payload.type === GROUP_POST_STATUS_COMPLETE) {
        if (payload.productKey && payload.productKey !== productKey) return;
        const results = Array.isArray(payload.results) ? payload.results : [];
        persist((current) => results.reduce(
          (next, result) => markGroupPostStatus(next, result),
          current,
        ));
        if (completeCheckBatch(payload.jobId, "posts", results)) return;
        const accepted = results.filter((item) => item.accepted).length;
        const pending = results.filter((item) => item.pending).length;
        const declined = results.filter((item) => item.declined).length;
        const unavailable = results.filter((item) => item.unavailable).length;
        setBusy("");
        setMessage(
          `Acceptance check finished: ${accepted} accepted, ${pending} still pending, ${Math.max(0, results.length - accepted - pending - declined - unavailable)} not visible yet${declined ? `, ${declined} declined and archived` : ""}${unavailable ? `, ${unavailable} unavailable group${unavailable === 1 ? "" : "s"} archived` : ""}.`,
        );
      }

      if (payload.type === GROUP_POST_STATUS_EVENT && payload.event) {
        const statusEvent = payload.event;
        if (statusEvent.crmOrigin && statusEvent.crmOrigin !== window.location.origin) return;
        if (statusEvent.productKey && statusEvent.productKey !== productKey) return;
        persist((current) => markGroupPostStatus(current, statusEvent));
        if (!statusEvent.automatic) void recordGroupApproval(statusEvent).catch(() => {});
        window.postMessage({
          source: "vfc-marketing-crm",
          type: GROUP_POST_STATUS_EVENT_ACK,
          eventId: statusEvent.id || "",
        }, window.location.origin);

        if (statusEvent.accepted) {
          setMessage(
            `${statusEvent.groupName || "Facebook group"} has accepted/visible ${statusEvent.registration || "the advert"}. It has moved into Proven / Hot automatically.`,
          );
        } else if (statusEvent.declined) {
          setMessage(
            `${statusEvent.groupName || "Facebook group"} declined ${statusEvent.registration || "the advert"} and has been archived automatically.`,
          );
        } else if (statusEvent.unavailable) {
          setMessage(
            `${statusEvent.groupName || "Facebook group"} is no longer available and has been archived automatically.`,
          );
        }
      }
    }

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [groups, productKey, selectedVehicleId, vehicles]);

  async function requireGroupsHelper() {
    const status = await getFacebookHelperStatus();
    setHelperStatus({ checking: false, ...status });
    const ready = status.connected && status.capabilities.includes("groups-discovery");
    if (!ready) {
      setMessage(
        status.connected
          ? `Facebook Helper v${status.version || "unknown"} is connected, but it does not include Groups support. Update the extension and refresh this CRM tab.`
          : "Facebook Helper is not connected to this CRM tab. Update/reload the extension, then refresh this page before trying again.",
      );
    }
    return ready;
  }

  async function discoverGroups() {
    if (busy) return;
    if (!(await requireGroupsHelper())) return;
    setBusy("discovery");
    setMessage("Starting Facebook discovery. The helper will work through a controlled batch of live group searches.");
    try {
      await startFacebookGroupDiscovery(productKey, {
        queryCount: isRent2Buy ? 16 : 12,
        maxGroups: isRent2Buy ? 480 : 70,
      });
      setMessage("Facebook discovery is running in a helper tab. Keep Facebook logged in; results will return here automatically.");
    } catch (error) {
      setBusy("");
      setMessage(error.message || "Could not start Facebook group discovery.");
    }
  }

  async function checkPendingMembership() {
    if (busy || !membershipPendingGroups.length) return;
    if (!(await requireGroupsHelper())) return;
    setBusy("membership-inspection");
    setMessage(`Checking ${membershipPendingGroups.length} pending membership request${membershipPendingGroups.length === 1 ? "" : "s"} against Facebook.`);
    try {
      await startFacebookGroupInspection(
        membershipPendingGroups,
        productKey,
        Math.min(25, membershipPendingGroups.length),
      );
      setMessage("Membership checks are running. Approved groups will return to New & Testing automatically.");
    } catch (error) {
      setBusy("");
      setMessage(error.message || "Could not check pending memberships.");
    }
  }

  async function copyGroupCaptionForFallback(caption) {
    const text = String(caption || "");
    if (!text || !navigator.clipboard?.writeText) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function readMuseFiles(event) {
    const chosen = [...(event.target.files || [])];
    event.target.value = "";
    if (!chosen.length) return;
    const files = [];
    const errors = [];
    for (const file of chosen) {
      try {
        files.push({ name: file.name, membership: "auto", ...parseMuseGroupsCsv(await file.text()) });
      } catch (error) {
        errors.push(`${file.name}: ${error.message || "could not be read"}`);
      }
    }
    setMuseImport((current) => ({
      open: true,
      files: [...(current?.files || []).filter((existing) => !files.some((file) => file.name === existing.name)), ...files],
      errors,
      saved: null,
    }));
  }

  function setMuseFileMembership(name, membership) {
    setMuseImport((current) => current && ({
      ...current,
      saved: null,
      files: current.files.map((file) => (file.name === name ? { ...file, membership } : file)),
    }));
  }

  async function applyMuseImport() {
    if (!museImport?.files?.length || busy) return;
    setBusy("muse-import");
    try {
      const { groups: next, report } = mergeMuseGroupImport(groupsRef.current, museImport.files);
      groupsRef.current = next;
      setGroups(next);
      const remote = saveFacebookGroups(next);
      let savedTo = "this browser only (the CRM database was not reachable; reload the page to sync)";
      if (remote) {
        await remote;
        savedTo = "the CRM database";
      }
      setMuseImport((current) => ({ ...current, saved: { report, savedTo } }));
      setMessage(`Meta Muse import saved to ${savedTo}: ${report.matched.length} existing groups updated, ${report.added.length} new groups added, ${report.held.length} held for review, ${report.conflicts.length} membership differences noted.`);
    } catch (error) {
      setMessage(`Meta Muse import could not be saved to the CRM database: ${error.message || error}. Nothing in Facebook was changed.`);
    } finally {
      setBusy("");
    }
  }

  async function openNextSuitableGroup() {
    if (busy) return;
    if (!selectedVehicle) {
      setMessage("Choose a van in Post setup first, then use Next Suitable Group.");
      return;
    }
    let next = readyGroups.find((group) => !suitableSeen.current.has(checkQueueKey(group)));
    if (!next && readyGroups.length) {
      suitableSeen.current.clear();
      next = readyGroups[0];
    }
    if (!next) {
      setMessage("No groups are ready to test yet. Run Check All Groups to find groups with normal posting.");
      return;
    }
    suitableSeen.current.add(checkQueueKey(next));
    setShowArchived(false);
    setPipelineView("ready");
    await preparePost(next);
  }

  async function preparePost(group) {
    if (!selectedVehicle) {
      setMessage("Choose a van at the top of the page first.");
      return;
    }

    const caption = selectedVehicle.caption || "";
    const captionCopyPromise = copyGroupCaptionForFallback(caption);

    if (!(await requireGroupsHelper())) return;

    const captionCopied = await captionCopyPromise;
    setBusy(`post:${group.id}`);
    setMessage(`Preparing ${selectedVehicle.registration || selectedVehicle.reg || "the selected van"} for ${group.name}.`);
    try {
      await prepareFacebookGroupPost({
        group,
        vehicle: selectedVehicle,
        caption,
        productKey,
        captionCopied,
      });
      setMessage(
        captionCopied
          ? `${group.name} is opening in Facebook. The helper will prepare the advert, with the formatted caption also held on your clipboard as a safe fallback.`
          : `${group.name} is opening in Facebook. The helper will prepare the advert. When you click Facebook's Post button, the CRM will record that automatically and start tracking acceptance.`,
      );
    } catch (error) {
      setMessage(error.message || "Could not hand this group post to the browser helper.");
    } finally {
      setBusy("");
    }
  }

  function markVehicleUsed(registration, fallbackId = "") {
    const wanted = registrationKey(registration);
    const matched = (vehicles || []).find((vehicle) =>
      registrationKey(vehicle?.registration || vehicle?.reg || vehicle?.title) === wanted
    );
    const key = vehicleKey(matched) || fallbackId;
    if (!key) return;

    setUsedVehicleKeys((current) => {
      if (current.includes(key)) return current;
      const next = [...current, key];
      saveUsedVanKeys(productKey, next);
      return next;
    });
  }

  function resetVanRotation() {
    saveUsedVanKeys(productKey, []);
    setUsedVehicleKeys([]);
    setMessage("Van rotation reset. Full stock is available again.");
  }

  function persistGroups(updated) {
    setGroups(updated);
    saveFacebookGroups(updated);
  }

  function confirmPosted(group) {
    const registration = clean(selectedVehicle?.registration || selectedVehicle?.reg || selectedVehicle?.title);
    const updated = markGroupPosted(groups, group.url, { registration });
    persistGroups(updated);
    markVehicleUsed(registration, selectedVehicleId);
    recordGroupPostActivity({
      groupUrl: group.url,
      groupName: group.name,
      registration,
      postedAt: new Date().toISOString(),
    }).catch((error) => {
      setMessage(`${group.name} was marked posted, but Content Operations could not be updated: ${error.message || "unknown error"}`);
    });
    setMessage(`${group.name} marked posted manually. It is now awaiting an acceptance check.`);
  }

  function confirmAccepted(group) {
    const updated = markGroupAccepted(groups, group.url, {
      registration: group.pendingRegistration,
    });
    persistGroups(updated);
    void recordGroupApproval({ url: group.url, registration: group.pendingRegistration, postedAt: group.lastPostedAt, accepted: true }).catch(() => {});
    setMessage(`${group.name} is now Proven/Hot. It will come back to the top when its repeat interval is due.`);
  }

  function confirmDeclined(group) {
    const updated = markGroupPostStatus(groups, {
      url: group.url,
      registration: group.pendingRegistration,
      declined: true,
      checkedAt: new Date().toISOString(),
    });
    persistGroups(updated);
    void recordGroupApproval({ url: group.url, registration: group.pendingRegistration, postedAt: group.lastPostedAt, declined: true }).catch(() => {});
    setMessage(`${group.name} marked declined and moved straight to Archived.`);
  }

  function removeGroup(group) {
    if (!window.confirm(`Remove ${group.name} from the active group pipelines?`)) return;
    const updated = archiveFacebookGroup(groups, group.url, "Removed as not worth posting");
    persistGroups(updated);
    setMessage(`${group.name} removed from the active pipelines.`);
  }

  function restoreGroup(group) {
    const updated = restoreFacebookGroup(groups, group.url);
    persistGroups(updated);
    setMessage(`${group.name} restored to the active group list.`);
  }

  function updateRepeatDays(group, value) {
    const updated = setGroupRepeatDays(groups, group.url, value);
    persistGroups(updated);
  }

  function renderGroupCard(group) {
    const pipeline = groupPipeline(group);
    const due = groupDueState(group);
    const isAwaiting = ["awaiting", "pending", "not_found"].includes(group.postStatus);
    return (
      <article className={`posting-card${due.due ? " posting-card--due" : ""}`} key={group.id || group.url}>
        <div className="posting-card__body">
          <div className="creative-card__tags">
            <span className="tag">{pipelineLabel(group)}</span>
            <span className={`tag tag--${group.postingMode === "normal" ? "success" : ["listing_only", "posting_off", "unavailable"].includes(group.postingMode) ? "danger" : "warning"}`}
              title={group.postingEvidence ? `Facebook showed: ${group.postingEvidence}` : undefined}>
              {groupPostingLabel(group)}
            </span>
            {due.due ? <span className="tag tag--success">DUE AGAIN</span> : null}
            <span className="tag">{group.segment || "Group"}</span>
            <span className="tag">{group.area || "Audience unknown"}</span>
            <span className={`tag tag--${statusClass(group.status)}`}>{group.status || "Amber"}</span>
          </div>

          <h3>{group.name}</h3>
          <p>
            Score <strong>{group.score || 0}/100</strong> � {group.members || "Size unknown"} � {checkedLabel(group.lastCheckedAt)}
          </p>

          <div className="posting-card__meta">
            <span>Joined: {group.membershipPending ? "Pending approval" : yesNoUnknown(group.joined)}</span>
            <span>Can post: {yesNoUnknown(group.canPost)}</span>
            <span>Post approval: {yesNoUnknown(group.approvalRequired, "Required", "Not seen")}</span>
            <span>Links: {yesNoUnknown(group.linksAllowed, "Allowed", "Restricted")}</span>
          </div>

          <div className="notice">
            <strong>Post status:</strong> {postStatusLabel(group)}
            {group.pendingRegistration ? ` � ${group.pendingRegistration}` : ""}
            <br />
            Last post: <strong>{dateLabel(group.lastPostedAt)}</strong>
            {" � "}Accepted posts: <strong>{Number(group.acceptedPostCount || 0)}</strong>
            {group.lastPostDetectedState ? (
              <>
                <br />
                Last Facebook check: <strong>{group.lastPostDetectedState}</strong>
                {group.lastPostMatchMethod ? ` � ${group.lastPostMatchMethod}` : ""}
                {` � CRM: ${pipeline === "proven" ? "Proven / Hot" : pipeline === "archived" ? "Archived" : "Awaiting"}`}
              </>
            ) : null}
            {pipeline === "proven" ? (
              <>
                {" � "}Repeat every{" "}
                <select
                  value={Number(group.repeatDays || 7)}
                  onChange={(event) => updateRepeatDays(group, event.target.value)}
                >
                  {[7, 10, 14, 21, 30].map((days) => (
                    <option key={days} value={days}>{days} days</option>
                  ))}
                </select>
              </>
            ) : null}
          </div>

          {pipeline === "proven" ? (
            <div className="creative-card__meta">
              {due.due
                ? `Due now � last posted ${due.daysSincePost} day${due.daysSincePost === 1 ? "" : "s"} ago`
                : `Next reminder in ${due.daysUntilDue} day${due.daysUntilDue === 1 ? "" : "s"}`}
            </div>
          ) : null}

          {group.muse ? (
            <div className="notice" title={group.muse.verificationNotes || undefined}>
              <strong>Meta Muse:</strong>{" "}
              {group.muse.fit === "unsuitable" ? "rules look unsuitable for business adverts" : group.muse.fit === "caution" ? "check rules before posting" : "no advertising restrictions stated"}
              {group.muse.flags?.length ? ` (${group.muse.flags.map(museFlagLabel).join(", ")})` : ""}
              {" · "}{group.muse.membership === "not_member" ? "not joined" : "joined"} when researched
              {group.muse.area ? ` · ${group.muse.area}` : ""}
              {group.muse.postingRestrictions && !/^none stated$/i.test(group.muse.postingRestrictions) ? (
                <><br /><strong>Posting limits:</strong> {group.muse.postingRestrictions}</>
              ) : null}
              {group.muse.advertisingRules ? (
                <><br /><strong>Rules:</strong> {group.muse.advertisingRules.slice(0, 320)}</>
              ) : null}
            </div>
          ) : null}

          {group.ruleEvidence ? (
            <div className="notice">
              <strong>Rule evidence:</strong> {group.ruleEvidence.slice(0, 420)}
            </div>
          ) : (
            <div className="notice">No fresh rule evidence yet. Live-check this group before relying on it.</div>
          )}

          <div className="card-actions">
            {!group.archived ? (
              <>
                <button className="button button--primary" type="button" onClick={() => preparePost(group)} disabled={Boolean(busy)}>
                  {busy === `post:${group.id}` ? "Preparing." : pipeline === "proven" ? "Prepare Next Post" : "Prepare Test Post"}
                </button>
                <button className="button button--ghost" type="button" onClick={() => window.open(group.url, "_blank", "noopener,noreferrer")}>
                  Open Group
                </button>
                {isAwaiting ? (
                  <>
                    <button className="button button--ghost" type="button" onClick={() => confirmAccepted(group)}>
                      Mark Accepted
                    </button>
                    <button className="button button--ghost" type="button" onClick={() => confirmDeclined(group)}>
                      Mark Declined
                    </button>
                  </>
                ) : null}
                <button className="button button--ghost" type="button" onClick={() => confirmPosted(group)}>
                  I Posted It
                </button>
                <button className="button button--ghost" type="button" onClick={() => removeGroup(group)}>
                  Remove
                </button>
              </>
            ) : (
              <button className="button button--ghost" type="button" onClick={() => restoreGroup(group)}>
                Restore Group
              </button>
            )}
          </div>
        </div>
      </article>
    );
  }

  if (vehiclesLoading) {
    return <div className="empty-state">Loading live stock.</div>;
  }

  return (
    <div className="page-stack">
      <section className="panel">
        <div className="panel__header">
          <div>
            <h2>{title}</h2>
            <p>
              {isRent2Buy
                ? "Find, test and retain local van sales, car-and-van classifieds and marketplace groups that actually accept Rent2Buy adverts."
                : "Find, test and retain UK van sales, car-and-van classifieds and vehicle marketplace groups that actually accept Van Finance adverts."}
            </p>
          </div>
          <div className="card-actions">
            <button className="button button--primary" type="button" onClick={() => void openNextSuitableGroup()} disabled={Boolean(busy) || !readyGroups.length}>
              {`Next Suitable Group (${readyGroups.length} ready)`}
            </button>
            <button className="button button--ghost" type="button" onClick={discoverGroups} disabled={Boolean(busy)}>
              {busy === "discovery" ? "Discovering." : "Discover New Groups"}
            </button>
            <button className="button button--ghost" type="button" onClick={() => setMuseImport((current) => (current?.open ? null : { open: true, files: [], errors: [], saved: null }))} disabled={Boolean(busy)}>
              Import Muse Data
            </button>
            <button className="button button--ghost" type="button" onClick={() => void startCheckRun("groups")} disabled={Boolean(busy) || !groupQueue.length}>
              {busy === "inspection" ? "Checking Groups." : `Check All Groups (${groupQueue.length})`}
            </button>
            <button className="button button--ghost" type="button" onClick={() => void startCheckRun("posts")} disabled={Boolean(busy) || !postQueue.length}>
              {busy === "post-status" ? "Checking Posts." : `Check All Awaiting Posts (${postQueue.length})`}
            </button>
          </div>
        </div>

        <div className="posting-summary-strip">
          {[
            ["Active", counts.total],
            ["Ready to Test", counts.ready],
            ["New / Testing", counts.new],
            ["Pending Membership", counts.membershipPending],
            ["Awaiting", counts.awaiting],
            ["Proven / Hot", counts.proven],
            ["Due again", counts.due],
            ["Archived", counts.archived],
          ].map(([label, value]) => (
            <div className="posting-summary-card" key={label}>
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </div>

        <div className="notice">
          <strong>Facebook Helper:</strong>{" "}
          {helperStatus.checking
            ? "checking connection."
            : helperStatus.connected
              ? `v${helperStatus.version || "unknown"} connected${helperStatus.capabilities.includes("groups-discovery") ? " � Groups ready" : " � Groups support missing"}${helperStatus.capabilities.includes("groups-auto-approval-monitor") ? " � approval monitor on" : ""}`
              : "not connected to this CRM tab"}
          {helperStatus.hostname ? ` � ${helperStatus.hostname}` : ""}
        </div>

        {message ? <div className="notice">{message}</div> : null}
        {museImport?.open ? (
          <div className="panel panel--nested" style={{ boxShadow: "none", marginBottom: 12 }}>
            <h3 style={{ marginTop: 0 }}>Import Meta Muse group data</h3>
            <p>
              Choose one or more Muse CSV exports. Groups are matched on their Facebook group ID and URL, including archived groups.
              Existing statuses, posting history, approval records and archive decisions are never changed; Muse's membership size,
              area, rules and restrictions are added to each group. Groups you have not joined are never marked ready to post.
            </p>
            <label className="field" style={{ maxWidth: 420 }}>
              <span className="field__label">Muse CSV files</span>
              <input className="field__input" type="file" multiple accept=".csv,text/csv" onChange={(event) => void readMuseFiles(event)} />
            </label>
            {(museImport.errors || []).map((error) => <div className="notice notice--error" key={error}>{error}</div>)}
            {(museImport.files || []).map((file) => (
              <div className="posting-card__meta" key={file.name} style={{ alignItems: "center" }}>
                <span><strong>{file.name}</strong> · {file.rows.length} groups{file.invalid.length ? ` · ${file.invalid.length} rows skipped (no group ID or URL)` : ""}</span>
                <span>
                  Membership{" "}
                  <select value={file.membership} onChange={(event) => setMuseFileMembership(file.name, event.target.value)}>
                    <option value="auto">From Muse's notes</option>
                    <option value="member">Groups I have joined</option>
                    <option value="not_member">Groups I have not joined</option>
                  </select>
                </span>
              </div>
            ))}
            {musePreview && !museImport.saved ? (
              <div className="notice">
                <strong>Preview:</strong> {musePreview.rows} rows · {musePreview.matched.length} match existing groups
                ({musePreview.archivedKept.length} archived, kept archived) · {musePreview.added.length} new
                ({musePreview.added.filter((item) => item.membership === "not_member").length} not joined) · {musePreview.held.length} held for review
                · {musePreview.conflicts.length} membership differences
                {musePreview.otherProduct.length ? ` · ${musePreview.otherProduct.length} are Van Finance groups (kept as Van Finance, not shown on this page)` : ""}
                {musePreview.held.length ? (
                  <>
                    <br /><strong>Held (same name as a stored group whose Facebook ID is not known yet; not imported):</strong>{" "}
                    {musePreview.held.map((item) => `${item.name} → ${item.possibleMatches.map((match) => match.url).join(", ")}`).join("; ")}
                  </>
                ) : null}
                {musePreview.conflicts.length ? (
                  <>
                    <br /><strong>Membership differences (recorded, nothing changed):</strong>{" "}
                    {musePreview.conflicts.map((item) => `${item.name} (Muse: ${item.membership === "member" ? "joined" : "not joined"}; CRM: ${item.crm})`).join("; ")}
                  </>
                ) : null}
              </div>
            ) : null}
            {museImport.saved ? (
              <div className="notice">
                Saved to {museImport.saved.savedTo}: {museImport.saved.report.matched.length} updated, {museImport.saved.report.added.length} added,
                {" "}{museImport.saved.report.held.length} held. Run Check All Groups to live-check the new groups.
              </div>
            ) : null}
            <div className="card-actions">
              <button className="button button--primary" type="button" onClick={() => void applyMuseImport()}
                disabled={Boolean(busy) || !museImport.files?.length || Boolean(museImport.saved)}>
                {busy === "muse-import" ? "Importing." : "Apply import"}
              </button>
              <button className="button button--ghost" type="button" onClick={() => setMuseImport(null)}>Close</button>
            </div>
          </div>
        ) : null}
        {checkRun ? (() => {
          const total = checkRun.keys.length;
          const finished = (checkRun.done || []).length;
          const active = ["running", "stopping"].includes(checkRun.status);
          const position = Math.min(total, finished + Number(checkRun.inBatch || 0) + (active && checkRun.current ? 1 : 0));
          const noun = checkRun.kind === "posts" ? "awaiting post" : "group";
          const remaining = active ? 0 : checkRunTargets(checkRun).length;
          return (
            <div className="notice" role="status">
              <strong>{checkRun.kind === "posts" ? "Checking awaiting posts" : "Checking groups"}</strong>{" "}
              {active
                ? `${checkRun.status === "stopping" ? "Stopping" : "Checking"} ${noun} ${Math.max(1, position)} of ${total}.`
                : checkRun.status === "complete"
                  ? `Finished all ${total}.`
                  : `Stopped after ${finished} of ${total}.`}
              <br />
              {checkCountsLabel(checkRun.kind, checkRun.counts)}
              {checkRun.note ? <><br />{checkRun.note}</> : null}
              <div className="card-actions">
                {active ? (
                  <button className="button button--small button--ghost" type="button" onClick={() => void stopCheckRun()} disabled={checkRun.status === "stopping"}>
                    {checkRun.status === "stopping" ? "Stopping." : "Stop"}
                  </button>
                ) : null}
                {!active && remaining ? (
                  <button className="button button--small" type="button" onClick={() => void startCheckRun(checkRun.kind)} disabled={Boolean(busy)}>
                    Resume ({remaining} left)
                  </button>
                ) : null}
                {!active ? (
                  <button className="button button--small button--ghost" type="button" onClick={() => setCheckRun(null)}>Dismiss</button>
                ) : null}
              </div>
            </div>
          );
        })() : null}
        {lastRun ? (
          <div className="creative-card__meta">
            Last agent run: {lastRun.type === "discovery"
              ? `${lastRun.found || 0} new groups discovered (${lastRun.known || 0} already on record)`
              : `${lastRun.checked || 0} groups checked`}
          </div>
        ) : null}
      </section>

      {dueGroups.length ? (
        <section className="panel">
          <div className="panel__header">
            <div>
              <h3>?? Proven groups due another advert</h3>
              <p>These groups have accepted a previous advert and have reached their posting interval.</p>
            </div>
          </div>
          <div className="posting-card-grid posting-card-grid--dense">
            {dueGroups.slice(0, isRent2Buy ? 30 : 8).map(renderGroupCard)}
          </div>
        </section>
      ) : null}

      <section className="panel">
        <div className="panel__header">
          <div>
            <h3>Post setup</h3>
            <p>Select the van once, then use it across the groups you want to test or revisit. Posted vans drop out of the rotation once you move on.</p>
          </div>
          <div className="card-actions">
            <button className="button button--ghost" type="button" onClick={resetVanRotation} disabled={!usedVehicleKeys.length}>
              Reset Vans
            </button>
          </div>
        </div>
        {vehiclesError ? <div className="notice notice--error">{vehiclesError}</div> : null}
        <label className="field">
          <span>Van</span>
          <select value={selectedVehicleId} onChange={(event) => setSelectedVehicleId(event.target.value)}>
            <option value="">Choose a van.</option>
            {rotationVehicles.map((vehicle) => (
              <option key={vehicleKey(vehicle)} value={vehicleKey(vehicle)}>
                {vehicleLabel(vehicle)}
              </option>
            ))}
          </select>
        </label>
        {selectedVehicle ? (
          <div className="notice">
            Ready: <strong>{vehicleLabel(selectedVehicle)}</strong>. The helper uses the existing {isRent2Buy ? "Rent2Buy" : "Van Finance"} Facebook copy and stock image.
            {" "}Rotation remaining: <strong>{Math.max(0, (vehicles || []).length - usedVehicleKeys.length)}</strong>.
          </div>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel__header">
          <div>
            <h3>{showArchived ? "Archived / dead groups" : pipelineView === "proven" ? "Proven / Hot groups" : pipelineView === "awaiting" ? "Awaiting approval / visibility" : pipelineView === "membership_pending" ? "Pending membership" : pipelineView === "ready" ? "Ready to test" : pipelineView === "unsuitable" ? "Listing only / posting off" : "New & testing groups"}</h3>
            <p>
              {showArchived
                ? "Unavailable, declined or unwanted groups stay out of the working pipelines but can be restored."
                : pipelineView === "proven"
                  ? "Only groups where an advert has been confirmed visible/accepted."
                  : pipelineView === "awaiting"
                    ? "Posts already sent to Facebook and waiting for approval or visibility checks."
                    : pipelineView === "membership_pending"
                      ? "Groups where your join request is still waiting for admin approval. Once Facebook shows you as joined, they return to New & Testing."
                      : pipelineView === "ready"
                        ? "Untested groups where Facebook showed a normal post box (Write something / Create post). Use Next Suitable Group to work through them."
                        : pipelineView === "unsuitable"
                          ? "Facebook showed only Marketplace selling / listing controls, or posting is turned off. Kept out of testing, not archived; a later check can move them back."
                          : "Untested local groups, including ones not checked yet, needing you to join first, or where Facebook did not show a clear posting option."}
            </p>
          </div>
          <div className="card-actions">
            <button className={`button ${!showArchived && pipelineView === "ready" ? "button--primary" : "button--ghost"}`} type="button" onClick={() => { setShowArchived(false); setPipelineView("ready"); }}>
              Ready to Test ({counts.ready})
            </button>
            <button className={`button ${!showArchived && pipelineView === "new" ? "button--primary" : "button--ghost"}`} type="button" onClick={() => { setShowArchived(false); setPipelineView("new"); }}>
              New & Testing ({counts.new})
            </button>
            <button className={`button ${!showArchived && pipelineView === "unsuitable" ? "button--primary" : "button--ghost"}`} type="button" onClick={() => { setShowArchived(false); setPipelineView("unsuitable"); }}>
              Listing only / posting off ({counts.unsuitable})
            </button>
            <button className={`button ${!showArchived && pipelineView === "membership_pending" ? "button--primary" : "button--ghost"}`} type="button" onClick={() => { setShowArchived(false); setPipelineView("membership_pending"); }}>
              Pending Membership ({counts.membershipPending})
            </button>
            <button className={`button ${!showArchived && pipelineView === "awaiting" ? "button--primary" : "button--ghost"}`} type="button" onClick={() => { setShowArchived(false); setPipelineView("awaiting"); }}>
              Awaiting ({counts.awaiting})
            </button>
            <button className={`button ${!showArchived && pipelineView === "proven" ? "button--primary" : "button--ghost"}`} type="button" onClick={() => { setShowArchived(false); setPipelineView("proven"); }}>
              Proven / Hot ({counts.proven})
            </button>
            <button className={`button ${showArchived ? "button--primary" : "button--ghost"}`} type="button" onClick={() => setShowArchived(true)}>
              Archived ({counts.archived})
            </button>
          </div>
        </div>

        <div className="card-actions">
          {!showArchived && pipelineView === "membership_pending" ? (
            <button
              className="button button--primary"
              type="button"
              onClick={checkPendingMembership}
              disabled={Boolean(busy) || !counts.membershipPending}
            >
              {busy === "membership-inspection"
                ? "Checking Membership."
                : `Check Pending Membership (${counts.membershipPending})`}
            </button>
          ) : null}
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            {["All", "Green", "Amber", "Red"].map((value) => <option key={value}>{value}</option>)}
          </select>
          <select value={segmentFilter} onChange={(event) => setSegmentFilter(event.target.value)}>
            {segments.map((value) => <option key={value}>{value}</option>)}
          </select>
        </div>

        {visibleGroups.length === 0 ? (
          <div className="empty-state">
            {showArchived
              ? "No archived groups."
              : pipelineView === "proven"
                ? "No proven groups yet. Once Facebook accepts a test advert, it will move here."
                : pipelineView === "awaiting"
                  ? "No posts are waiting for approval or visibility checks."
                  : pipelineView === "membership_pending"
                    ? "No group membership requests are currently pending."
                    : pipelineView === "ready"
                      ? "No groups are confirmed ready yet. Run Check All Groups: it now reads each group's posting options."
                      : pipelineView === "unsuitable"
                        ? "No listing-only or posting-off groups."
                        : "No new groups match this view yet. Run discovery to build the pipeline."}
          </div>
        ) : (
          <div className="posting-card-grid posting-card-grid--dense">
            {visibleGroups.map(renderGroupCard)}
          </div>
        )}
      </section>
    </div>
  );
}
