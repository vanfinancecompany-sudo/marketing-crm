// Renders a complete premium Reel locally through the production pipeline (no upload, no records).
//   node scripts/premium-reels/render-local.mjs <vehicle.json> <photo> <output.mp4> [rent2buy|vanfinance]
import { promises as fs } from "node:fs";
import ffmpegPath from "ffmpeg-static";
import { renderPremiumReel } from "../../lib/premiumReels/pipeline.js";
import { PREMIUM_REEL_BRANDS } from "../../lib/premiumReels/templates.js";

const [vehicleFile, photoFile, output, brand = "rent2buy"] = process.argv.slice(2);
const template = PREMIUM_REEL_BRANDS[brand].current;
const vehicle = JSON.parse(await fs.readFile(vehicleFile, "utf8"));
const result = await renderPremiumReel({
  template,
  vehicle,
  photoBuffer: await fs.readFile(photoFile),
  ffmpegPath,
  onStage: (stage, ms) => console.log(`${stage.padEnd(8)} ${String(ms).padStart(6)} ms`),
});
try {
  await fs.copyFile(result.outputPath, output);
  console.log(JSON.stringify({ sizeBytes: result.sizeBytes, timings: result.timings, checks: result.checks }, null, 1));
} finally {
  await result.cleanup();
}
