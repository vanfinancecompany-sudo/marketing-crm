// Profiles the per-frame raster cost of the Rent2Buy opening through the production path.
//   node scripts/premium-reels/profile-frames.mjs <vehicle.json> <photo>
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpegPath from "ffmpeg-static";
import { prepareIntro } from "../../lib/premiumReels/pipeline.js";
import { grainTilesOnce, rasterise, applyGrain } from "../../lib/premiumReels/frames.js";
import { PREMIUM_REEL_BRANDS } from "../../lib/premiumReels/templates.js";

const [vehicleFile, photoFile] = process.argv.slice(2);
const template = PREMIUM_REEL_BRANDS.rent2buy.current;
const vehicle = JSON.parse(await fs.readFile(vehicleFile, "utf8"));
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "premium-profile-"));
try {
  const { intro } = await prepareIntro({ template, vehicle, photoBuffer: await fs.readFile(photoFile), ffmpegPath, workDir });
  let t = Date.now();
  grainTilesOnce();
  console.log("grain tiles", Date.now() - t, "ms");
  let svgMs = 0, rasterMs = 0, grainMs = 0;
  t = Date.now();
  for (let f = 0; f < intro.frames; f += 1) {
    const a = Date.now();
    const svg = intro.svgAt(f);
    const b = Date.now();
    const pixels = rasterise(svg).pixels;
    const c = Date.now();
    applyGrain(pixels, f, intro.grainOpacityAt(f));
    grainMs += Date.now() - c;
    rasterMs += c - b;
    svgMs += b - a;
  }
  const total = Date.now() - t;
  console.log(`total ${total} ms (${(total / intro.frames).toFixed(0)} ms/frame): svg ${svgMs}, raster ${rasterMs}, grain ${grainMs}`);
} finally {
  await fs.rm(workDir, { recursive: true, force: true });
}
