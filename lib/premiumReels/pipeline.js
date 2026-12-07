// Premium Reels: the render pipeline. Renders only the 5 s vehicle opening, then joins it to the
// template's pre-rendered master commercial without re-encoding the master:
//
//   1. photo  → scaled once with Lanczos to its display size (aspect kept exactly; never cropped),
//      stored as a maximum-quality 4:4:4 JPEG for fast per-frame decoding
//   2. frames → SVG per frame, rasterised by resvg, piped as raw RGBA into ffmpeg (x264, CRF 18)
//      with encoder settings matched to the master, so both have byte-identical SPS/PPS
//   3. checks → SPS/PPS identical to the master's; the opening's last frame matches the master's
//      first frame (PSNR) so the cut is invisible
//   4. join   → video by stream copy (concat demuxer); audio as lossless PCM (FLAC) joined then
//      encoded once to AAC 192k; +faststart
//   5. verify → 1080×1920, frame count, duration, and a decode across the join
//   6. clean  → the working folder is always deleted, success or failure
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { introLayoutFor, normaliseRent2BuyVehicle } from "./layouts.js";
import { grainTilesOnce, rasterise, renderFrame } from "./frames.js";
import { imageSize, parseDurationSeconds, parsePsnr, readAvcC, runFfmpeg, writeChunk } from "./media.js";
import { templateAssetPath } from "./templates.js";

// Encoder settings matched to the master commercial (x264 core 164, preset medium, CRF 18,
// yuv420p, BT.709 matrix tag, primaries/transfer unspecified, SAR 1:1, chroma location 1, 90 kHz
// track timescale). Changing any of these breaks the stream-copy join.
export const MATCHED_X264_ARGS = Object.freeze([
  "-c:v", "libx264",
  "-preset", "medium",
  "-crf", "18",
  "-x264-params", "colorprim=undef:transfer=undef:colormatrix=bt709:chromaloc=1:sar=1/1",
  "-video_track_timescale", "90000",
]);
// The approved master (Remotion 4.0.400) converts RGB to YUV with the BT.601 matrix while tagging
// the stream BT.709. Convert the opening the same way so both halves have identical colour; a
// BT.709 conversion here makes the cut visible (seam PSNR 36.8 dB instead of 43 dB).
const TO_YUV = "scale=out_color_matrix=bt601:out_range=tv,format=yuv420p,setsar=1";
const SEAM_MIN_PSNR = 38;

function dataUri(buffer, mime = "image/png") {
  return `data:${mime};base64,${buffer.toString("base64")}`;
}

// Kept for the QA scripts and tests: the Rent2Buy V1 vehicle fields.
export const vehicleForTemplate = normaliseRent2BuyVehicle;

/**
 * Prepares the opening for one vehicle: checks the photograph, scales it once (whole, never
 * cropped) and builds the shared images. Used by the pipeline and the template QA scripts.
 */
export async function prepareIntro({ template, vehicle, photoBuffer, ffmpegPath, workDir, signal }) {
  const layout = introLayoutFor(template);
  const v = layout.normaliseVehicle(vehicle);
  // 1. photo: whole, aspect kept exactly, scaled once to its largest display size
  const size = imageSize(photoBuffer);
  if (!size) throw Object.assign(new Error("The photograph is not a readable JPEG, PNG or WebP image."), { status: 422, code: "photo_unreadable" });
  if (size.width < template.minimumPhotoWidth) {
    throw Object.assign(new Error(`The photograph is ${size.width}×${size.height}; at least ${template.minimumPhotoWidth} px wide is needed for a sharp Reel.`), { status: 422, code: "photo_too_small" });
  }
  const aspect = size.width / size.height;
  const box = layout.fitPhoto(aspect);
  const targetW = Math.min(size.width, Math.round(box.width * layout.maxPush));
  const targetH = Math.max(2, Math.round(targetW / aspect));
  const photoIn = path.join(workDir, `photo-source.${size.type === "jpeg" ? "jpg" : size.type}`);
  const photoOut = path.join(workDir, "photo.jpg");
  await fs.writeFile(photoIn, photoBuffer);
  await runFfmpeg(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-i", photoIn, "-vf", `scale=${targetW}:${targetH}:flags=lanczos+accurate_rnd+full_chroma_int,format=yuvj444p`, "-frames:v", "1", "-q:v", "1", photoOut], { signal });
  const photoHref = dataUri(await fs.readFile(photoOut), "image/jpeg");

  // 2. shared images: shadows (blurred once), logo, the master's first frame
  const probe = layout.create({
    vehicle: v,
    copy: template.copy,
    images: { photo: { href: "", aspect }, logo: "", hook: "", photoShadow: { href: "", pad: 0 }, slabShadow: { href: "", pad: 0 } },
  });
  const shadows = layout.shadowSvgs({ photoBox: probe.photoBox, slab: probe.slab });
  const images = {
    photo: { href: photoHref, aspect },
    logo: template.assets.logo ? dataUri(await fs.readFile(templateAssetPath(template, "logo"))) : "",
    hook: dataUri(await fs.readFile(templateAssetPath(template, "hook"))),
    photoShadow: { href: dataUri(rasterise(shadows.photo.svg).asPng()), pad: shadows.photo.pad },
    slabShadow: { href: dataUri(rasterise(shadows.slab.svg).asPng()), pad: shadows.slab.pad },
  };
  const intro = layout.create({ vehicle: v, copy: template.copy, images });
  return { intro, photo: { width: size.width, height: size.height, aspect } };
}

/**
 * Renders a premium Reel for one vehicle. Returns the path of the finished MP4 inside a working
 * folder, plus timings and checks. Call cleanup() when the file has been stored; the working
 * folder is also removed on any failure.
 */
export async function renderPremiumReel({ template, vehicle, photoBuffer, ffmpegPath, onStage = () => {}, signal, tmpRoot = os.tmpdir() }) {
  const started = Date.now();
  const timings = {};
  const mark = (stage) => {
    timings[stage] = Date.now() - started;
    onStage(stage, timings[stage]);
  };
  const workDir = path.join(tmpRoot, `premium-reel-${randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const cleanup = () => fs.rm(workDir, { recursive: true, force: true });

  try {
    const { intro, photo } = await prepareIntro({ template, vehicle, photoBuffer, ffmpegPath, workDir, signal });
    grainTilesOnce();
    mark("prepare");

    // 3. the opening: raster frames straight into the encoder
    const introPath = path.join(workDir, "intro.mp4");
    let rasterMs = 0;
    await runFfmpeg(
      ffmpegPath,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${intro.width}x${intro.height}`, "-r", String(intro.fps), "-i", "pipe:0",
        "-vf", TO_YUV,
        ...MATCHED_X264_ARGS,
        "-an", "-movflags", "+faststart", introPath,
      ],
      {
        signal,
        feed: async (stdin) => {
          for (let frame = 0; frame < intro.frames; frame += 1) {
            if (signal?.aborted) throw new Error("Render cancelled.");
            const t0 = Date.now();
            const pixels = renderFrame(intro, frame);
            rasterMs += Date.now() - t0;
            await writeChunk(stdin, pixels);
          }
        },
      },
    );
    timings.rasterMs = rasterMs;
    mark("intro");

    // 4. checks before joining
    const masterVideo = templateAssetPath(template, "masterVideo");
    const [introAvcC, masterAvcC] = await Promise.all([readAvcC(introPath), readAvcC(masterVideo)]);
    if (!introAvcC || introAvcC !== masterAvcC) {
      throw Object.assign(new Error("The opening's H.264 headers do not match the master commercial, so it cannot be joined without re-encoding."), { status: 500, code: "encoder_mismatch" });
    }
    const seam = await runFfmpeg(ffmpegPath, [
      "-hide_banner", "-i", introPath, "-i", masterVideo,
      "-filter_complex", `[0:v]trim=start_frame=${intro.frames - 1}:end_frame=${intro.frames},setpts=PTS-STARTPTS[a];[1:v]trim=end_frame=1,setpts=PTS-STARTPTS[b];[a][b]psnr`,
      "-f", "null", "-",
    ], { signal });
    const seamPsnr = parsePsnr(seam.stderr);
    if (seamPsnr === null || seamPsnr < SEAM_MIN_PSNR) {
      throw Object.assign(new Error(`The opening's last frame does not match the master's first frame (PSNR ${seamPsnr}).`), { status: 500, code: "seam_mismatch" });
    }
    mark("checks");

    // 5. join: video by stream copy, audio as lossless PCM then one AAC encode
    const videoList = path.join(workDir, "video.txt");
    const audioList = path.join(workDir, "audio.txt");
    const quote = (p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
    await fs.writeFile(videoList, `${quote(introPath)}\n${quote(masterVideo)}\n`);
    await fs.writeFile(audioList, `${quote(templateAssetPath(template, "introAudio"))}\n${quote(templateAssetPath(template, "masterAudio"))}\n`);
    const outputPath = path.join(workDir, "premium-reel.mp4");
    await runFfmpeg(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "concat", "-safe", "0", "-i", videoList,
      "-f", "concat", "-safe", "0", "-i", audioList,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
      "-movflags", "+faststart", outputPath,
    ], { signal });
    mark("join");

    // 6. verify: packets, duration, size, and a decode across the join
    // stream copy prints no frame count, so list the video packets (one line each) and count them
    const packetList = path.join(workDir, "packets.txt");
    const count = await runFfmpeg(ffmpegPath, ["-hide_banner", "-y", "-i", outputPath, "-map", "0:v:0", "-c", "copy", "-f", "framecrc", packetList], { signal });
    const frames = (await fs.readFile(packetList, "utf8")).split(/\r?\n/).filter((line) => line && !line.startsWith("#")).length;
    const duration = parseDurationSeconds(count.stderr);
    const dims = /Video: h264[^\n]*?(\d{3,4})x(\d{3,4})/.exec(count.stderr);
    const hasAudio = /Audio: aac/.test(count.stderr);
    if (frames !== template.totalFrames) throw Object.assign(new Error(`Joined Reel has ${frames} frames; expected ${template.totalFrames}.`), { status: 500, code: "verify_frames" });
    if (!dims || Number(dims[1]) !== template.width || Number(dims[2]) !== template.height) throw Object.assign(new Error("Joined Reel has the wrong dimensions."), { status: 500, code: "verify_size" });
    if (!hasAudio || duration === null || Math.abs(duration - template.durationSeconds) > 0.08) throw Object.assign(new Error(`Joined Reel duration ${duration}s or audio is wrong.`), { status: 500, code: "verify_duration" });
    const joinAt = intro.frames / template.fps;
    await runFfmpeg(ffmpegPath, [
      "-hide_banner", "-v", "error", "-xerror", "-ss", String(Math.max(0, joinAt - 2)), "-i", outputPath, "-t", "4",
      "-map", "0:v:0", "-map", "0:a:0", "-c:v", "rawvideo", "-c:a", "pcm_s16le", "-f", "null", "-",
    ], { signal });
    const { size: sizeBytes } = await fs.stat(outputPath);
    mark("verify");

    return {
      outputPath,
      sizeBytes,
      cleanup,
      workDir,
      timings: { ...timings, totalMs: Date.now() - started },
      checks: { seamPsnr: Number.isFinite(seamPsnr) ? Math.round(seamPsnr * 10) / 10 : seamPsnr, frames, durationSeconds: duration, encoderHeadersMatch: true, photo: { width: photo.width, height: photo.height, aspect: Math.round(photo.aspect * 10000) / 10000, fit: "contain" } },
    };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}
