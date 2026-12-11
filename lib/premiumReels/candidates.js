import {
  buildDailyYouTubeHistory,
  DAILY_YOUTUBE_COOLDOWN_HOURS,
} from "../youtubeDailyBatch.js";
import { normaliseRegistration } from "./stock.js";

const COOLDOWN_MS = DAILY_YOUTUBE_COOLDOWN_HOURS * 60 * 60 * 1000;

export function reelRegistrations(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(normaliseRegistration).filter(Boolean))];
}

// Stock contains active advertised vehicles. The engine validates the approved first
// listing photo, live availability and prices when it renders or claims a ready job.
export function rankPremiumCandidates(stock, history, excluded, now = Date.now()) {
  const registrations = reelRegistrations(stock.map((vehicle) => vehicle.registration));
  const recent = buildDailyYouTubeHistory(history);
  const reserved = new Set(reelRegistrations(excluded));
  const unreserved = registrations.filter((registration) => !reserved.has(registration));
  const eligible = unreserved.filter((registration) => {
    const lastUsed = recent.get(registration);
    return !lastUsed || now - lastUsed >= COOLDOWN_MS;
  });
  eligible.sort((a, b) => (recent.get(a) || 0) - (recent.get(b) || 0) || a.localeCompare(b));
  return {
    candidates: eligible,
    diagnostics: {
      stock: registrations.length,
      bufferExcluded: registrations.length - unreserved.length,
      historyExcluded: unreserved.length - eligible.length,
      eligible: eligible.length,
    },
  };
}
