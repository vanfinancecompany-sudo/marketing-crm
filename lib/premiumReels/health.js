// Premium Reels rows for the Agent Health Centre: read-only, from the engine's private job ledger.
import { loadBufferAutomationConfig } from "../bufferAutomationConfig.js";
import { automationStats, premiumAutomationGate } from "./automation.js";
import { createLedger } from "./ledger.js";

export async function premiumReelHealthRows(item, { now = new Date() } = {}) {
  const [jobs, config] = await Promise.all([
    createLedger().listJobs({ brand: "rent2buy", limit: 150 }),
    loadBufferAutomationConfig({ useDailyTargets: false }),
  ]);
  const gate = premiumAutomationGate(config);
  const s = automationStats(jobs, now.getTime());
  const href = "/premium-vehicle-reels";
  const source = "Premium Reel Engine job ledger";
  const live = gate.premium;
  const rows = [
    item("premium-reels:renderer", "Rent2Buy Reel renderer", "Premium Reels", live ? "healthy" : "idle",
      live ? "Premium Reel Engine supplies Rent2Buy Reels." : `Legacy generator in use (${gate.reason.replace(/_/g, " ")}).`, { href, source }),
    item("premium-reels:renders", "Premium Reel renders", "Premium Reels",
      s.failed24h > 0 ? (s.failed24h > s.rendered24h ? "critical" : "warning") : s.rendered24h ? "healthy" : "idle",
      `${s.rendered24h} rendered and ${s.failed24h} failed in 24 hours. Average ${s.averageRenderSeconds ?? "–"} s per Reel. ${s.storedMegabytes} MB stored.`, { href, source }),
    item("premium-reels:handoff", "Premium Reel Buffer handoff", "Premium Reels",
      s.handoffFailures24h ? "warning" : live && !s.scheduled && !s.published24h && !s.ready ? "warning" : s.scheduled || s.published24h ? "healthy" : "idle",
      `${s.ready} ready, ${s.scheduled} scheduled in Buffer, ${s.published24h} published in 24 hours, ${s.handoffFailures24h} failed or delayed handoffs.`, { href, source }),
    item("premium-reels:validation", "Premium Reel stock, price and photo checks", "Premium Reels",
      s.needsReview ? "warning" : "healthy",
      `${s.validationFailures24h} stock, price or photo validation failures in 24 hours; ${s.needsReview} van${s.needsReview === 1 ? "" : "s"} with a primary photograph flagged for review.`, { href, source }),
  ];
  return rows;
}
