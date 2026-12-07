// Template QA: renders stills of the server-side Rent2Buy opening through the production path
// (prepareIntro + renderFrame) and scores them against reference stills rendered from the
// approved Remotion template (PSNR, via ffmpeg).
//
//   node scripts/premium-reels/compare-template.mjs <vehicle.json> <photo> <refDir> <outDir> [frames]
//
// vehicle.json uses the studio's vehicle format (src/reels/vehicles/<REG>.json); reference stills
// are <REG>-f<NNN>.png from the studio's scripts/reels/ref-stills.mjs.
import { promises as fs } from "node:fs";
import path from "node:path";
import ffmpegPath from "ffmpeg-static";
import { prepareIntro } from "../../lib/premiumReels/pipeline.js";
import { renderFrame } from "../../lib/premiumReels/frames.js";
import { parsePsnr, runFfmpeg } from "../../lib/premiumReels/media.js";
import { PREMIUM_REEL_BRANDS } from "../../lib/premiumReels/templates.js";

const [vehicleFile, photoFile, refDir, outDir, frameList = "0,20,40,58,95,100,106,110,116,120,124"] = process.argv.slice(2);
const template = PREMIUM_REEL_BRANDS.rent2buy.current;
const vehicle = JSON.parse(await fs.readFile(vehicleFile, "utf8"));
await fs.mkdir(outDir, { recursive: true });
const { intro } = await prepareIntro({ template, vehicle, photoBuffer: await fs.readFile(photoFile), ffmpegPath, workDir: outDir });
const reg = vehicle.registration;
const scores = [];
for (const frame of frameList.split(",").map(Number)) {
  const t0 = Date.now();
  const pixels = renderFrame(intro, frame);
  const ms = Date.now() - t0;
  const raw = path.join(outDir, `${reg}-f${frame}.rgba`);
  const file = path.join(outDir, `${reg}-f${String(frame).padStart(3, "0")}.png`);
  await fs.writeFile(raw, pixels);
  await runFfmpeg(ffmpegPath, ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${intro.width}x${intro.height}`, "-i", raw, file]);
  await fs.rm(raw, { force: true });
  const ref = path.join(refDir, path.basename(file));
  let psnr = null;
  try {
    await fs.access(ref);
    const { stderr } = await runFfmpeg(ffmpegPath, ["-hide_banner", "-i", file, "-i", ref, "-filter_complex", "[0:v]format=rgb24[a];[1:v]format=rgb24[b];[a][b]psnr", "-f", "null", "-"]);
    psnr = parsePsnr(stderr);
  } catch {}
  scores.push(psnr);
  console.log(`frame ${frame}: ${ms} ms, PSNR vs Remotion ${psnr === null ? "n/a" : psnr.toFixed(2)} dB`);
}
const finite = scores.filter((s) => Number.isFinite(s));
if (finite.length) console.log(`lowest PSNR ${Math.min(...finite).toFixed(2)} dB`);
