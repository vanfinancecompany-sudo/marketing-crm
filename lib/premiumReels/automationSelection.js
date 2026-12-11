import { DAILY_YOUTUBE_COOLDOWN_HOURS } from "../youtubeDailyBatch.js";
import { isAutomationJob, READY_MAX_AGE_MS, usableReadyJobs } from "./automation.js";

const COOLDOWN_MS = DAILY_YOUTUBE_COOLDOWN_HOURS * 60 * 60 * 1000;

export async function selectionOffset(ledger, key, candidates) {
  const saved = await ledger.readAutomationState(key);
  const position = candidates.indexOf(saved?.registration);
  if (position >= 0) return position;
  // If that registration left the pool, continue near the checkpoint.
  return Math.min(Number(saved?.index) || 0, candidates.length - 1);
}

export async function reserveAutomationVehicle(ledger, brand, registration, now) {
  const key = "vehicle-" + registration;
  if (!(await ledger.acquireLock(key, brand)).acquired) return null;
  const release = () => ledger.releaseLock(key).catch(() => {});
  try {
    const owner = await ledger.readAutomationState(key);
    if (owner?.brand && owner.brand !== brand) {
      const job = await ledger.getJob(owner.jobId);
      const withinCooldown = (time) => time && now - Date.parse(time) < COOLDOWN_MS;
      const protectedJob = job && isAutomationJob(job) && (
        withinCooldown(job.publishedAt) ||
        job.status === "scheduled" && withinCooldown(job.handoff?.dueAt) ||
        usableReadyJobs([job], { now }).length > 0
      );
      // A marker can become visible just before the event listing is refreshed.
      if (protectedJob || !job && now - owner.at < READY_MAX_AGE_MS) {
        await release();
        return null;
      }
    }
    return {
      release,
      record: (job) => ledger.writeAutomationState(key, { brand, jobId: job.jobId, at: now }),
    };
  } catch (error) {
    await release();
    throw error;
  }
}
