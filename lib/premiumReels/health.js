// Premium Reels rows for the Agent Health Centre: read-only, from the engine's private job ledger.
import { loadBufferAutomationConfig } from "../bufferAutomationConfig.js";
import { automationStats, premiumAutomationGate } from "./automation.js";
import { createLedger } from "./ledger.js";

const HEALTH_BRANDS = [
  { brand: "rent2buy", label: "Rent2Buy", prefix: "premium-reels", title: "" },
  { brand: "vanfinance", label: "Van Finance Company", prefix: "premium-reels:vanfinance", title: "VFC " },
];

export async function premiumReelHealthRows(item, { now = new Date() } = {}) {
  const ledger = createLedger();
  const [config, ...jobLists] = await Promise.all([
    loadBufferAutomationConfig({ useDailyTargets: false }),
    ...HEALTH_BRANDS.map(({ brand }) => ledger.listJobs({ brand, limit: 150 })),
  ]);
  return HEALTH_BRANDS.flatMap((entry, index) => brandRows(item, entry, jobLists[index], premiumAutomationGate(config, entry.brand), now));
}

function brandRows(item, { label, prefix, title }, jobs, gate, now) {
  const s = automationStats(jobs, now.getTime());
  const href = "/premium-vehicle-reels";
  const source = "Premium Reel Engine job ledger";
  const live = gate.premium;
  const rows = [
    item(`${prefix}:renderer`, `${label} Reel renderer`, "Premium Reels", live ? "healthy" : "idle",
      live ? `Premium Reel Engine supplies ${label} Reels.` : `Legacy generator in use (${gate.reason.replace(/_/g, " ")}).`, { href, source }),
    item(`${prefix}:renders`, `${title}Premium Reel renders`, "Premium Reels",
      s.failed24h > 0 ? (s.failed24h > s.rendered24h ? "critical" : "warning") : s.rendered24h ? "healthy" : "idle",
      `${s.rendered24h} rendered and ${s.failed24h} failed in 24 hours. Average ${s.averageRenderSeconds ?? "–"} s per Reel. ${s.storedMegabytes} MB stored.`, { href, source }),
    item(`${prefix}:handoff`, `${title}Premium Reel Buffer handoff`, "Premium Reels",
      s.handoffFailures24h ? "warning" : live && !s.scheduled && !s.published24h && !s.ready ? "warning" : s.scheduled || s.published24h ? "healthy" : "idle",
      `${s.ready} ready, ${s.scheduled} scheduled in Buffer, ${s.published24h} published in 24 hours, ${s.handoffFailures24h} failed or delayed handoffs.`, { href, source }),
    item(`${prefix}:validation`, `${title}Premium Reel stock and price checks`, "Premium Reels",
      s.validationFailures24h ? "warning" : "healthy",
      `${s.validationFailures24h} stock or price validation failures in 24 hours.`, { href, source }),
  ];
  return rows;
}
