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
//   POST automation-config    switch Rent2Buy between the legacy and premium renderers
import { loadBufferAutomationConfig, saveBufferAutomationConfig } from "../bufferAutomationConfig.js";
import { normalizeBufferAutomationConfig } from "../bufferAutomation.js";
import { BUFFER_API_URL, BUFFER_CHANNELS_QUERY, BUFFER_ORGANIZATION_ID, parseBufferChannelsPayload } from "../bufferPublishing.js";
import { guardedBufferGraphql } from "../bufferRuntimeGuard.js";
import {
  APPROVAL_PHRASE,
  PREPARE_TARGET,
  automationStats,
  classifyScheduledJobs,
  isAutomationJob,
  premiumAutomationGate,
  usableReadyJobs,
} from "./automation.js";
import { normaliseRegistration } from "./stock.js";

const BRAND = "rent2buy";
const REVIEW_SKIP_MS = 24 * 60 * 60 * 1000;
const RETRYABLE = new Set(["not_renderable", "price_changed", "stock_changed_during_render", "primary_needs_review", "not_advertised", "duplicate_in_progress"]);

const regs = (values) => [...new Set((Array.isArray(values) ? values : []).map(normaliseRegistration).filter(Boolean))].slice(0, 200);

export function automationHandlers({ render, liveVehicleCheck, ApiError, getSupabase, signedHandoffPath, ledger }) {
  const jobsNow = () => ledger.listJobs({ brand: BRAND, limit: 150 });
  const next = (job, status, extra = {}) => ledger.writeEvent(job.jobId, (job.seq || 0) + 1, status, { ...job, ...extra });

  async function claim(job) {
    const lock = await ledger.acquireLock(`claim-${job.jobId}`, job.jobId);
    return lock.acquired;
  }

  async function stillValid(job, supabase) {
    const check = await liveVehicleCheck(supabase, BRAND, job.registration).catch(() => null);
    return Boolean(check?.renderable && check.fingerprint === job.priceFingerprint);
  }

  function reviewedRecently(jobs, now = Date.now()) {
    return new Set(jobs
      .filter((job) => isAutomationJob(job) && job.status === "needs_review" && now - new Date(job.at || 0).getTime() < REVIEW_SKIP_MS)
      .map((job) => job.registration));
  }

  async function recordNeedsReview(registration, error) {
    const jobId = `${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${registration.toLowerCase()}-review`;
    await ledger.writeEvent(jobId, 1, "needs_review", {
      source: "premium_reel_engine", origin: "automation", brand: BRAND, registration,
      primary: error?.primary || null, error: { code: error?.code, message: error?.message },
    }).catch(() => {});
  }

  /** Renders the first viable candidate. Vans whose primary photograph needs review are skipped. */
  async function renderNext({ candidates, excluded, jobs, dueAt, maxAttempts, supabase }) {
    const skip = new Set([...excluded, ...reviewedRecently(jobs)]);
    const pending = new Set(jobs.filter((job) => isAutomationJob(job) && ["ready", "rendering"].includes(job.status)).map((job) => job.registration));
    const attempts = [];
    for (const registration of candidates) {
      if (attempts.length >= maxAttempts) break;
      if (skip.has(registration) || pending.has(registration)) continue;
      try {
        const result = await render({ brand: BRAND, registration }, ledger, supabase, { origin: "automation", handoffDueAt: dueAt || null });
        return { job: result.job, attempts };
      } catch (error) {
        attempts.push({ registration, code: error?.code || "render_failed" });
        if (error?.code === "primary_needs_review") await recordNeedsReview(registration, error);
        if (!RETRYABLE.has(error?.code)) throw error;
      }
    }
    return { job: null, attempts };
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

  return {
    async "POST automation-reel"(body) {
      const supabase = getSupabase();
      const candidates = regs(body.candidates);
      const excluded = regs(body.excluded);
      const dueAt = String(body.dueAt || "");
      const jobs = await jobsNow();
      // 1. a Reel rendered ahead of time, if its price and availability still match the website
      for (const job of usableReadyJobs(jobs, { candidates, excluded })) {
        if (!(await stillValid(job, supabase))) {
          await ledger.deleteRender(job, "stale_price_or_stock").catch(() => {});
          continue;
        }
        if (await claim(job)) return { source: "ready", reel: handoffPayload(job, dueAt) };
      }
      // 2. otherwise one fresh render, if the worker's budget allows it
      if (body.allowRender === false) return { skipped: "no_ready_reel" };
      const { job, attempts } = await renderNext({ candidates, excluded, jobs, dueAt, maxAttempts: Math.min(Number(body.maxAttempts) || 3, 4), supabase });
      if (!job) return { skipped: "no_candidate", attempts };
      if (!(await claim(job))) return { skipped: "claimed_elsewhere", attempts };
      return { source: "fresh", reel: handoffPayload(job, dueAt), attempts };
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
      const jobs = await jobsNow();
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
      const lock = await ledger.acquireLock("automation-prepare", "prepare");
      if (!lock.acquired) return { skipped: "prepare_running" };
      const started = Date.now();
      const rendered = [];
      try {
        const supabase = getSupabase();
        const candidates = regs(body.candidates);
        const excluded = regs(body.excluded);
        const target = Math.min(Math.max(Number(body.target) || PREPARE_TARGET, 0), 6);
        while (Date.now() - started < 170000) {
          const jobs = await jobsNow();
          const ready = usableReadyJobs(jobs, { candidates, excluded }).length;
          if (ready >= target) break;
          const { job, attempts } = await renderNext({ candidates, excluded, jobs, dueAt: null, maxAttempts: 3, supabase });
          if (!job) { rendered.push({ skipped: "no_candidate", attempts }); break; }
          rendered.push({ jobId: job.jobId, registration: job.registration, processingMs: job.processingMs });
        }
      } finally {
        await ledger.releaseLock("automation-prepare").catch(() => {});
      }
      return { rendered, elapsedMs: Date.now() - started };
    },

    async "GET automation-status"(body, query) {
      const [jobs, config] = await Promise.all([jobsNow(), loadBufferAutomationConfig({ useDailyTargets: false })]);
      const gate = premiumAutomationGate(config);
      const out = {
        environment: ledger.environment,
        renderer: config.rent2buyReelRenderer || "legacy",
        approved: config.rent2buyPremiumApproved === true,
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
      const current = await loadBufferAutomationConfig({ useDailyTargets: false });
      const renderer = body.renderer === "premium" ? "premium" : "legacy";
      let approved = current.rent2buyPremiumApproved === true;
      if (body.approve === true && !approved) {
        if (body.confirm !== APPROVAL_PHRASE) throw new ApiError(400, "Approving Premium Reel publishing requires the confirmation phrase.", "approval_confirmation");
        approved = true;
      }
      if (body.approve === false) approved = false;
      const saved = await saveBufferAutomationConfig(normalizeBufferAutomationConfig({ ...current, rent2buyReelRenderer: renderer, rent2buyPremiumApproved: approved }));
      return { renderer: saved.rent2buyReelRenderer, approved: saved.rent2buyPremiumApproved, gate: premiumAutomationGate(saved) };
    },
  };
}
