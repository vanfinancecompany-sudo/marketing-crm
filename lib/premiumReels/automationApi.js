// Automation actions of the Premium Reel Engine API, called only by the Buffer automation worker
// (with the CRM access key) and by the workspace's automation panel. The worker keeps vehicle
// rotation, slots, cooldowns, captions and the Buffer post itself; these actions supply the video:
//
//   POST automation-reel      a Reel for the next slot: a ready one if still valid, else a fresh render
//   POST automation-handoff   records the Buffer post a Reel was handed to (status → scheduled)
//   POST automation-release   Buffer refused the post: the Reel stays ready for the next run
//   POST automation-sync      reconciles with Buffer: published / failed / re-check / expire / purge
//   POST automation-withdrawn records a post the worker withdrew after a failed live re-check
//   POST automation-prepare   renders Reels ahead of the schedule (up to PREPARE_TARGET ready)
//   GET  automation-status    counts for the workspace and the Agent Health Centre
//   POST automation-config    switch a brand between the legacy and premium renderers
//
// Every action takes `brand` ("rent2buy" by default, or "vanfinance"); jobs, locks and the switch are per brand.
import { loadBufferAutomationConfig, saveBufferAutomationConfig } from "../bufferAutomationConfig.js";
import { normalizeBufferAutomationConfig } from "../bufferAutomation.js";
import { BUFFER_API_URL, BUFFER_CHANNELS_QUERY, BUFFER_ORGANIZATION_ID, parseBufferChannelsPayload } from "../bufferPublishing.js";
import { guardedBufferGraphql } from "../bufferRuntimeGuard.js";
import {
  AUTOMATION_BRANDS,
  PREPARE_TARGET,
  automationBrand,
  automationStats,
  classifyScheduledJobs,
  isAutomationJob,
  premiumAutomationGate,
  usableReadyJobs,
} from "./automation.js";
import { listBrandStock } from "./stock.js";
import { loadRecentGeneration } from "../reelCandidateHistory.js";
import { rankPremiumCandidates, reelRegistrations } from "./candidates.js";
import { reserveAutomationVehicle, selectionOffset } from "./automationSelection.js";

const INELIGIBLE = new Set(["not_renderable", "price_changed", "photo_missing", "not_advertised", "duplicate_in_progress"]);
const FEED_ERRORS = new Set(["site_unavailable", "gallery_unavailable", "crm_stock_unavailable"]);
const SELECTION_WINDOW_MS = 18_000;

export function automationHandlers({
  render, liveVehicleCheck, ApiError, getSupabase, signedHandoffPath, ledger,
  listStock = listBrandStock, loadHistory = loadRecentGeneration, clock = Date.now,
}) {
  async function candidatePool(supabase, brand, excluded) {
    const now = clock();
    const [stock, history] = await Promise.allSettled([listStock(supabase, brand), loadHistory(supabase, now)]);
    if (stock.status === "rejected") return { skipped: "stock_unavailable" };
    if (history.status === "rejected") return { skipped: "history_unavailable" };
    return rankPremiumCandidates(stock.value, history.value, excluded, now);
  }

  function exclusionsFrom(body) {
    if (body.excluded !== undefined && !Array.isArray(body.excluded)) {
      throw new ApiError(400, "Reel exclusions must be an array.", "invalid_exclusions");
    }
    return reelRegistrations(body.excluded);
  }

  const jobsNow = (brand) => ledger.listJobs({ brand, limit: 150 });
  const next = (job, status, extra = {}) => ledger.writeEvent(job.jobId, (job.seq || 0) + 1, status, { ...job, ...extra });

  async function claim(job) {
    const lock = await ledger.acquireLock(`claim-${job.jobId}`, job.jobId);
    return lock.acquired;
  }

  async function stillValid(job, supabase) {
    const check = await liveVehicleCheck(supabase, automationBrand(job.brand), job.registration)
      .catch((error) => error?.code === "not_advertised" ? { renderable: false } : null);
    // A definite validation mismatch can invalidate a previously ready render.
    // Unknown source state must not be reported as a stock change.
    return check ? Boolean(check.renderable && check.fingerprint === job.priceFingerprint) : null;
  }

  async function renderNext({ brand, candidates, excluded, jobs, dueAt, maxAttempts, supabase, handoff = false }) {
    const ready = usableReadyJobs(jobs, { candidates, excluded, now: clock() });
    const rendering = jobs.filter((job) => isAutomationJob(job) && job.status === "rendering");
    const pending = new Set([...ready, ...rendering].map((job) => job.registration));
    const key = "scan-" + brand + (handoff ? "-immediate" : "-prepare");
    const offset = await selectionOffset(ledger, key, candidates);
    const attempts = [];
    let scanned = 0;
    let renderAttempts = 0;
    let feedUnavailable = 0;
    let reservedElsewhere = false;
    const deadline = clock() + SELECTION_WINDOW_MS;
    try {
      while (scanned < candidates.length && renderAttempts < maxAttempts && clock() < deadline) {
        const registration = candidates[(offset + scanned) % candidates.length];
        scanned += 1;
        if (pending.has(registration)) continue;
        const reservation = await reserveAutomationVehicle(ledger, brand, registration, clock());
        if (!reservation) {
          reservedElsewhere = true;
          continue;
        }
        let keepLease = false;
        try {
          const result = await render({ brand, registration }, ledger, supabase, { origin: "automation", handoffDueAt: dueAt || null });
          if (!result.duplicate) renderAttempts += 1;
          await reservation.record(result.job);
          if (handoff && !(await claim(result.job))) {
            reservedElsewhere = true;
            continue;
          }
          // Keep the registration lease through Buffer handoff. It expires on its
          // own if the calling worker loses the response or is interrupted.
          keepLease = handoff;
          return { job: result.job, attempts, renderAttempts, feedUnavailable };
        } catch (error) {
          const code = error?.code || error?.name || "render_failed";
          attempts.push({ registration, code });
          if (INELIGIBLE.has(code)) continue;
          if (code === "stock_changed_during_render") {
            renderAttempts += 1;
            continue;
          }
          if (FEED_ERRORS.has(code) || ["TimeoutError", "AbortError"].includes(code)) {
            feedUnavailable += 1;
            if (!error.preflight) renderAttempts += 1;
            continue;
          }
          throw error;
        } finally {
          if (!keepLease) await reservation.release();
        }
      }
      const skipped = reservedElsewhere ? "registration_reserved" : feedUnavailable ? "feed_unavailable"
        : scanned < candidates.length ? "eligibility_deferred" : "no_candidate";
      return { job: null, attempts, renderAttempts, feedUnavailable, skipped };
    } finally {
      if (scanned) {
        const index = scanned < candidates.length ? (offset + scanned) % candidates.length : 0;
        await ledger.writeAutomationState(key, { index, registration: candidates[index] })
          .catch(() => console.warn("[premium-reels] candidate scan checkpoint could not be saved", { brand, handoff }));
      }
    }
  }

  function handoffPayload(job, dueAt) {
    return {
      jobId: job.jobId,
      registration: job.registration,
      title: job.title,
      vehicle: job.vehicle,
      photo: job.photo,
      priceFingerprint: job.priceFingerprint,
      mediaPath: signedHandoffPath(job.jobId, dueAt),
      sizeBytes: job.output?.sizeBytes || null,
    };
  }

  async function supplyReel(body, brand) {
    const supabase = getSupabase();
    const excluded = exclusionsFrom(body);
    const pool = await candidatePool(supabase, brand, excluded);
    if (pool.skipped) return pool;
    const { candidates, diagnostics } = pool;
    if (!candidates.length) return { skipped: "no_candidate", attempts: [], diagnostics };
    const dueAt = String(body.dueAt || "");
    const jobs = await jobsNow(brand);
    // 1. a Reel rendered ahead of time, if its price and availability still match the website
    const rejected = new Set();
    let unavailableReady = false;
    let reservedReady = false;
    for (const job of usableReadyJobs(jobs, { candidates, excluded })) {
      const valid = await stillValid(job, supabase);
      if (valid === null) {
        unavailableReady = true;
        continue;
      }
      if (!valid) {
        await ledger.deleteRender(job, "stale_price_or_stock").catch(() => {});
        rejected.add(job.jobId);
        continue;
      }
      const reservation = await reserveAutomationVehicle(ledger, brand, job.registration, clock());
      if (!reservation) {
        reservedReady = true;
        continue;
      }
      let claimed = false;
      try {
        await reservation.record(job);
        claimed = await claim(job);
        if (claimed) return { source: "ready", reel: handoffPayload(job, dueAt), diagnostics };
        reservedReady = true;
      } finally {
        if (!claimed) await reservation.release();
      }
    }
    // 2. otherwise one fresh render, if the worker's budget allows it
    if (body.allowRender === false) return { skipped: reservedReady ? "registration_reserved" : unavailableReady ? "feed_unavailable" : "no_ready_reel", diagnostics };
    const { job, attempts, renderAttempts, feedUnavailable, skipped } = await renderNext({
      brand, candidates, excluded, jobs: jobs.filter(({ jobId }) => !rejected.has(jobId)), dueAt,
      maxAttempts: Math.min(Math.max(1, Number(body.maxAttempts) || 3), 4), supabase, handoff: true,
    });
    Object.assign(diagnostics, { renderAttempts, feedUnavailable, liveRejected: attempts.filter(({ code }) => INELIGIBLE.has(code)).length });
    if (!job) {
      const outcome = reservedReady ? "registration_reserved" : unavailableReady && skipped === "no_candidate" ? "feed_unavailable" : skipped;
      return { skipped: outcome, attempts, diagnostics };
    }
    return { source: "fresh", reel: handoffPayload(job, dueAt), attempts, diagnostics };
  }

  return {
    async "POST automation-reel"(body) {
      const brand = automationBrand(body.brand);
      const key = "automation-immediate-" + brand;
      if (!(await ledger.acquireLock(key, brand)).acquired) return { skipped: "registration_reserved" };
      try {
        return await supplyReel(body, brand);
      } finally {
        await ledger.releaseLock(key).catch(() => {});
      }
    },

    async "POST automation-handoff"(body) {
      const job = await ledger.getJob(String(body.jobId || ""));
      if (!job || !isAutomationJob(job)) throw new ApiError(404, "Job not found.");
      if (job.status !== "ready") throw new ApiError(409, `Job is ${job.status}, not ready.`, "not_ready");
      await next(job, "scheduled", {
        handoff: { bufferPostId: String(body.bufferPostId || ""), dueAt: String(body.dueAt || ""), channelId: String(body.channelId || ""), at: new Date().toISOString() },
        lastHandoffError: null,
      });
      await ledger.releaseLock(`claim-${job.jobId}`).catch(() => {});
      return { jobId: job.jobId, status: "scheduled" };
    },

    async "POST automation-release"(body) {
      const job = await ledger.getJob(String(body.jobId || ""));
      if (!job || !isAutomationJob(job)) throw new ApiError(404, "Job not found.");
      if (job.status === "ready") await next(job, "ready", { lastHandoffError: { message: String(body.error || "Buffer handoff failed.").slice(0, 300), at: new Date().toISOString() } });
      await ledger.releaseLock(`claim-${job.jobId}`).catch(() => {});
      return { jobId: job.jobId, status: job.status };
    },

    async "POST automation-sync"(body) {
      const supabase = getSupabase();
      const jobs = await jobsNow(automationBrand(body.brand));
      const plan = classifyScheduledJobs(jobs, Array.isArray(body.posts) ? body.posts : []);
      for (const { job, post } of plan.published) await next(job, "published", { publishedAt: post.sentAt || post.dueAt || new Date().toISOString() });
      for (const { job, post } of plan.failed) await next(job, "handoff_failed", { bufferError: String(post.error || post.errorMessage || "Buffer reported an error.").slice(0, 300) });
      for (const job of [...plan.expire, ...plan.purge]) await ledger.deleteRender(job, job.status === "published" ? "published_retention" : "handoff_expired");
      // Revalidate posts due soon: a van sold or repriced since scheduling must not go out.
      const withdraw = [];
      for (const { job, post } of plan.recheck.slice(0, 6)) {
        if (!(await stillValid(job, supabase))) withdraw.push({ jobId: job.jobId, bufferPostId: post.id, registration: job.registration });
      }
      return { published: plan.published.length, failed: plan.failed.length, expired: plan.expire.length, purged: plan.purge.length, rechecked: Math.min(plan.recheck.length, 6), withdraw };
    },

    async "POST automation-withdrawn"(body) {
      const job = await ledger.getJob(String(body.jobId || ""));
      if (!job || !isAutomationJob(job)) throw new ApiError(404, "Job not found.");
      await ledger.deleteRender(job, "withdrawn_price_or_stock");
      return { jobId: job.jobId, status: "deleted" };
    },

    async "POST automation-prepare"(body) {
      const brand = automationBrand(body.brand);
      const excluded = exclusionsFrom(body);
      const lockName = AUTOMATION_BRANDS[brand].prepareLock;
      const lock = await ledger.acquireLock(lockName, "prepare");
      if (!lock.acquired) return { skipped: "prepare_running" };
      const started = Date.now();
      const rendered = [];
      let diagnostics;
      try {
        const supabase = getSupabase();
        const pool = await candidatePool(supabase, brand, excluded);
        if (pool.skipped) return pool;
        const { candidates } = pool;
        diagnostics = pool.diagnostics;
        if (!candidates.length) return { skipped: "no_candidate", rendered, diagnostics };
        // Log counts only. The caller deliberately does not wait for advance renders.
        console.info("[premium-reels] preparation candidate pool", { brand, ...diagnostics });
        const target = Math.min(Math.max(Number(body.target) || PREPARE_TARGET, 0), 6);
        while (Date.now() - started < 170000) {
          const jobs = await jobsNow(brand);
          const ready = usableReadyJobs(jobs, { candidates, excluded }).length;
          if (ready >= target) break;
          const { job, attempts, skipped } = await renderNext({ brand, candidates, excluded, jobs, dueAt: null, maxAttempts: 3, supabase });
          if (!job) {
            console.info("[premium-reels] preparation stopped", { brand, skipped, checked: attempts.length });
            return { skipped, rendered, diagnostics };
          }
          rendered.push({ jobId: job.jobId, registration: job.registration, processingMs: job.processingMs });
        }
      } finally {
        await ledger.releaseLock(lockName).catch(() => {});
      }
      return { rendered, diagnostics, elapsedMs: Date.now() - started };
    },

    async "GET automation-status"(body, query) {
      const brand = automationBrand(query?.brand || body?.brand);
      const keys = AUTOMATION_BRANDS[brand];
      const [jobs, config] = await Promise.all([jobsNow(brand), loadBufferAutomationConfig({ useDailyTargets: false })]);
      const gate = premiumAutomationGate(config, brand);
      const out = {
        environment: ledger.environment,
        brand,
        renderer: config[keys.rendererKey] || "legacy",
        approved: config[keys.approvedKey] === true,
        gate,
        stats: automationStats(jobs),
        recent: jobs.filter(isAutomationJob).slice(0, 25).map((job) => ({
          jobId: job.jobId, registration: job.registration, status: job.status, at: job.at, processingMs: job.processingMs || null,
          dueAt: job.handoff?.dueAt || null, bufferPostId: job.handoff?.bufferPostId || null, photoMethod: job.photo?.method || null,
          reason: job.deletedReason || job.error?.code || job.lastHandoffError?.message || null,
        })),
      };
      if (query?.channels === "1") {
        const token = String(process.env.BUFFER_API_KEY || "").trim();
        const channels = token
          ? parseBufferChannelsPayload(await guardedBufferGraphql({ url: BUFFER_API_URL, token, query: BUFFER_CHANNELS_QUERY, variables: { organizationId: BUFFER_ORGANIZATION_ID } }))
          : [];
        out.channels = channels.map((channel) => ({ id: channel.id, service: channel.service, name: channel.displayName || channel.name, disconnected: channel.isDisconnected === true, locked: channel.isLocked === true }));
      }
      return out;
    },

    async "POST automation-config"(body) {
      // Buffer automation settings are one record shared by every environment, so the switch is
      // saved only from production: a preview can never change the live renderer.
      if (ledger.environment !== "production") throw new ApiError(409, "The renderer switch can only be changed from the production CRM.", "production_only");
      const brand = automationBrand(body.brand);
      const keys = AUTOMATION_BRANDS[brand];
      const current = await loadBufferAutomationConfig({ useDailyTargets: false });
      const renderer = body.renderer === "premium" ? "premium" : "legacy";
      let approved = current[keys.approvedKey] === true;
      if (body.approve === true && !approved) {
        if (body.confirm !== keys.phrase) throw new ApiError(400, "Approving Premium Reel publishing requires the confirmation phrase.", "approval_confirmation");
        approved = true;
      }
      if (body.approve === false) approved = false;
      const saved = await saveBufferAutomationConfig(normalizeBufferAutomationConfig({ ...current, [keys.rendererKey]: renderer, [keys.approvedKey]: approved }));
      return { brand, renderer: saved[keys.rendererKey], approved: saved[keys.approvedKey], gate: premiumAutomationGate(saved, brand) };
    },
  };
}
