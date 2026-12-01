import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { put } from "@vercel/blob";
import ffmpegPath from "ffmpeg-static";
import { Resvg } from "@resvg/resvg-js";
import opentype from "opentype.js";
import { editorialLayout, editorialHeadline } from "../utils/editorialImpactDesign.js";

const require = createRequire(import.meta.url);
const INTER_BOLD_FONT_PATH = require.resolve("@fontsource/inter/files/inter-latin-900-normal.woff");
const interFontBytes = readFileSync(INTER_BOLD_FONT_PATH);
const INTER_BOLD_FONT = opentype.parse(interFontBytes.buffer.slice(interFontBytes.byteOffset, interFontBytes.byteOffset + interFontBytes.byteLength));

export const config = {
  maxDuration: 120,
};

const POC_PREFIX = "temp-youtube-renders";
const WIDTH = 1080;
const HEIGHT = 1920;
const IMAGE_WIDTH = 940;
const IMAGE_HEIGHT = 820;
const IMAGE_X = 70;
const IMAGE_Y = 275;
const DEFAULT_FPS = 30;
const DEFAULT_DURATION_SECONDS = 20;
const DEFAULT_FRAME_COUNT = 10;
const MAX_FRAME_COUNT = 15;
const MAX_DURATION_SECONDS = 30;
const QUALITY_PRESET = "youtubeHigh";
const PRESET = "medium";
const SCENE_CLIP_PRESET = "veryfast";
const TARGET_VIDEO_BITRATE = "12M";
const MIN_VIDEO_BITRATE = "12M";
const MAX_VIDEO_BITRATE = "12M";
const VIDEO_BUFSIZE = "24M";
const AUDIO_BITRATE = "192k";
const DEFAULT_AUDIO_PATH = path.join(process.cwd(), "assets", "default-reel-audio.mp3");
const DEFAULT_EFFECT_STYLE = "premiumMotion";
const LIGHT_FADE_START_SECONDS = 0.05;
const LIGHT_FADE_SECONDS = 0.2;

const FONT = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
  "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  "G": ["01111", "10000", "10000", "10011", "10001", "10001", "01110"],
  "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
  "J": ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  "W": ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return {};
}

function compactError(error) {
  return String(error?.message || "Real vehicle MP4 POC failed.")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-10)
    .join(" ")
    .slice(0, 1600);
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function runFfmpeg(args, signal) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      reject(new Error("FFmpeg binary is not available."));
      return;
    }

    const child = spawn(ffmpegPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      signal,
    });

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stderr });
        return;
      }
      reject(new Error(stderr || `FFmpeg exited with code ${code}`));
    });
  });
}

function safeText(value, fallback = "") {
  return String(value || fallback)
    .replace(/[^\w\s./&+£,\-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeVideoText(value, fallback = "") {
  return String(value || fallback)
    .replace(/\u00c2\u00a3/g, "\u00a3")
    .replace(/(?:🚚|🚛)/gu, " DELIVERY ")
    .replace(/(?:✅|✔|☑|✓)/gu, " YES ")
    .replace(/🔥/gu, " HOT ")
    .replace(/(?:💷|💰)/gu, " FINANCE ")
    .replace(/(?:⏱️|⏱|⏰|⚡)/gu, " FAST ")
    .replace(/(?:⭐|★)/gu, " ")
    .replace(/(?:📸|📍|👉|🚀)/gu, " ")
    .replace(/[\p{Extended_Pictographic}\u2600-\u27BF]/gu, " ");
}

function safeDisplayText(value, fallback = "") {
  return normalizeVideoText(value, fallback)
    .replace(/\u00c2\u00a3/g, "\u00a3")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wrapText(text, maxChars, maxLines = 2) {
  const words = safeText(text).split(" ").filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    current = word;
    if (lines.length >= maxLines - 1) break;
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines.length ? lines : [""];
}

function setPixel(buffer, x, y, color) {
  if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return;
  const offset = (y * WIDTH + x) * 3;
  buffer[offset] = color[0];
  buffer[offset + 1] = color[1];
  buffer[offset + 2] = color[2];
}

function fillRect(buffer, x, y, width, height, color) {
  for (let row = Math.max(0, y); row < Math.min(HEIGHT, y + height); row += 1) {
    for (let col = Math.max(0, x); col < Math.min(WIDTH, x + width); col += 1) {
      setPixel(buffer, col, row, color);
    }
  }
}

function drawText(buffer, text, x, y, scale, color) {
  const normalized = safeText(text).toUpperCase();
  let cursorX = x;
  for (const char of normalized) {
    const glyph = FONT[char] || FONT[" "];
    glyph.forEach((rowPattern, row) => {
      [...rowPattern].forEach((cell, col) => {
        if (cell !== "1") return;
        fillRect(buffer, cursorX + col * scale, y + row * scale, scale, scale, color);
      });
    });
    cursorX += 6 * scale;
  }
}

function textWidth(text, scale) {
  return safeText(text).length * 6 * scale;
}

function centeredTextX(text, scale) {
  return Math.round((WIDTH - textWidth(text, scale)) / 2);
}

function drawCenteredText(buffer, text, y, scale, color) {
  drawText(buffer, text, centeredTextX(text, scale), y, scale, color);
}

function drawWrappedLeft(buffer, text, x, y, scale, color, maxChars, maxLines = 2, lineGap = 18) {
  const lines = wrapText(text, maxChars, maxLines);
  lines.forEach((line, index) => {
    drawText(buffer, line, x, y + index * (7 * scale + lineGap), scale, color);
  });
}

function writePpm(filePath, buffer, width = WIDTH, height = HEIGHT) {
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, "ascii");
  return fs.writeFile(filePath, Buffer.concat([header, buffer]));
}

function readToken(file, state) {
  while (state.offset < file.length && file[state.offset] <= 32) state.offset += 1;
  if (file[state.offset] === 35) {
    while (state.offset < file.length && file[state.offset] !== 10) state.offset += 1;
    return readToken(file, state);
  }
  const start = state.offset;
  while (state.offset < file.length && file[state.offset] > 32) state.offset += 1;
  return file.toString("ascii", start, state.offset);
}

async function readPpm(filePath) {
  const file = await fs.readFile(filePath);
  const state = { offset: 0 };
  const magic = readToken(file, state);
  const width = Number(readToken(file, state));
  const height = Number(readToken(file, state));
  const max = Number(readToken(file, state));
  if (magic !== "P6" || !width || !height || max !== 255) {
    throw new Error(`Unsupported PPM output for ${path.basename(filePath)}.`);
  }
  if (state.offset < file.length && file[state.offset] <= 32) state.offset += 1;
  const pixels = file.subarray(state.offset);
  const expectedBytes = width * height * 3;
  if (pixels.length < expectedBytes) {
    throw new Error(`PPM output was shorter than expected for ${path.basename(filePath)}.`);
  }
  return { width, height, pixels: pixels.subarray(0, expectedBytes) };
}

function blitImage(target, image, x, y) {
  for (let row = 0; row < image.height; row += 1) {
    const targetY = y + row;
    if (targetY < 0 || targetY >= HEIGHT) continue;
    const sourceStart = row * image.width * 3;
    const sourceEnd = sourceStart + image.width * 3;
    const targetStart = (targetY * WIDTH + x) * 3;
    image.pixels.copy(target, targetStart, sourceStart, sourceEnd);
  }
}

async function downloadImage(url, filePath, deadlineSignal) {
  const signal = AbortSignal.any([deadlineSignal, AbortSignal.timeout(20000)]);
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Image download failed ${response.status} for ${url}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  await fs.writeFile(filePath, bytes);
  return {
    filePath,
    bytes,
    size: bytes.length,
    contentType: response.headers.get("content-type") || "image/jpeg",
  };
}

async function prepareImagePpm(imagePath, ppmPath) {
  await runFfmpeg([
    "-y",
    "-i",
    imagePath,
    "-vf",
    `scale=${IMAGE_WIDTH}:${IMAGE_HEIGHT}:force_original_aspect_ratio=decrease,pad=${IMAGE_WIDTH}:${IMAGE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0x101014,format=rgb24`,
    "-frames:v",
    "1",
    ppmPath,
  ]);
  return readPpm(ppmPath);
}

async function writeMotionImage(image, outputPath, templateKey, signal) {
  signal.throwIfAborted();
  const editorial = templateKey === "editorialImpact";
  if (editorial) {
    await writeSvgFrame(outputPath, renderEditorialImpactPhotoSvg(image));
    return { filePath: outputPath };
  }
  await runFfmpeg([
    "-y",
    "-i",
    image.filePath,
    "-vf",
    `scale=${IMAGE_WIDTH}:${IMAGE_HEIGHT}:force_original_aspect_ratio=decrease,pad=${IMAGE_WIDTH}:${IMAGE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0x101014,setsar=1,format=rgba`,
    "-frames:v",
    "1",
    outputPath,
  ], signal);
  return { filePath: outputPath };
}

function productDefaults(productKey) {
  if (productKey === "rent2buy") {
    return {
      productName: "RENT2BUY VANS",
      hook: "NO CREDIT CHECK",
      website: "www.rent2buyvans.co.uk",
      finalHeadline: "CHECK IF YOU QUALIFY",
      finalButton: "APPLY ONLINE",
      paymentFallback: "RENT IT DRIVE IT OWN IT",
      featureLines: [
        "NOT YOUR CREDIT SCORE",
        "AFFORDABILITY BASED",
        "DRIVE AWAY SOON",
        "HUGE STOCK CHOICE",
        "FINAL PAYMENT ITS YOURS",
        "APPLY ONLINE TODAY",
      ],
    };
  }

  if (productKey === "cars") {
    return {
      productName: "CAR FINANCE COMPANY",
      hook: "FINANCE YOUR NEXT CAR",
      website: "https://www.vanfinancecompany.co.uk/car-finance",
      finalHeadline: "APPLY ONLINE TODAY",
      finalButton: "APPLY NOW",
      paymentFallback: "BUY THIS CAR FROM £99 DEPOSIT",
      featureLines: [
        "GOOD OR POOR CREDIT",
        "CARS FROM £99 DEPOSIT",
        "FAST ONLINE APPLICATION",
        "LOW DEPOSIT OPTIONS",
        "CAR FINANCE AVAILABLE",
        "APPLY ONLINE TODAY",
      ],
    };
  }

  return {
    productName: "VAN FINANCE COMPANY",
    hook: "FROM 99 DEPOSIT",
    website: "www.vanfinancecompany.co.uk",
    finalHeadline: "APPLY ONLINE TODAY",
    finalButton: "START APPLICATION",
    paymentFallback: "FLEXIBLE VAN FINANCE",
    featureLines: [
      "GOOD OR POOR CREDIT",
      "ALL CREDIT PROFILES",
      "LOW DEPOSIT OPTIONS",
      "SELF EMPLOYED WELCOME",
      "FAST ONLINE APPLICATION",
      "NO.1 VAN FINANCE",
    ],
  };
}

function safeFrameCount(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_FRAME_COUNT;
  return Math.max(1, Math.min(MAX_FRAME_COUNT, Math.round(parsed)));
}

function safeDurationSeconds(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_DURATION_SECONDS;
  return Math.max(5, Math.min(MAX_DURATION_SECONDS, Math.round(parsed)));
}

function safeFps(value) {
  return Number(value) === 30 ? 30 : 24;
}

function buildFrameSpecs(body, frameCount) {
  const productKey = body.productKey === "rent2buy" ? "rent2buy" : body.productKey === "cars" ? "cars" : "vanFinance";
  const defaults = productDefaults(productKey);
  const title = safeDisplayText(body.title || body.vehicleTitle, "Selected Vehicle");
  const registration = safeDisplayText(body.registration || body.reg, "");
  const priceText = safeDisplayText(body.priceText || body.price || body.vehiclePrice, "");
  const monthlyText = safeDisplayText(body.monthlyText || body.monthly || body.financeMonthly || body.weeklyText, "");
  const paymentText = monthlyText
    ? productKey === "rent2buy"
      ? monthlyText
      : productKey === "cars"
        ? `BUY THIS CAR FROM ONLY ${monthlyText}`
      : `BUY THIS VAN FROM ONLY ${monthlyText}`
    : defaults.paymentFallback;

  const suppliedFrames = Array.isArray(body.frameSpecs) ? body.frameSpecs : [];
  const baseFrames = [
    { headline: safeDisplayText(body.hook || defaults.hook), support: registration || defaults.productName },
    { headline: title, support: priceText || registration || defaults.productName },
    { headline: paymentText, support: registration },
    ...defaults.featureLines.map((line) => ({ headline: line, support: defaults.website })),
    { headline: defaults.finalHeadline, support: defaults.website, button: defaults.finalButton, finalCta: true },
  ].slice(0, frameCount);

  while (baseFrames.length < frameCount) {
    baseFrames.splice(baseFrames.length - 1, 0, { headline: defaults.featureLines[0], support: defaults.website });
  }

  return baseFrames.map((frame, index) => {
    const supplied = suppliedFrames[index] && typeof suppliedFrames[index] === "object" ? suppliedFrames[index] : {};
    const finalCta = index === frameCount - 1;
    return {
      ...frame,
      ...supplied,
      headline: safeDisplayText(supplied.headline || supplied.title || frame.headline),
      support: safeDisplayText(supplied.support || supplied.subheading || frame.support),
      button: finalCta ? safeDisplayText(supplied.button || supplied.cta || frame.button || defaults.finalButton) : "",
      finalCta,
    };
  });
}

function escapeXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function splitSvgLines(text, maxChars, maxLines = 2) {
  return wrapText(text, maxChars, maxLines).map((line) => line.toUpperCase());
}

function splitVectorLines(text, maxWidth, size, maxLines = 2) {
  const words = safeDisplayText(text).toUpperCase().split(" ").filter(Boolean);
  const lines = [];
  let current = "";

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (measureVectorText(next, size) <= maxWidth) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    current = word;
    if (lines.length >= maxLines - 1) break;
  }

  if (current && lines.length < maxLines) lines.push(current);
  return lines.length ? lines : [""];
}

function measureVectorText(text, size, letterSpacing = 0) {
  const normalized = safeDisplayText(text).toUpperCase();
  let width = 0;
  for (const char of normalized) {
    const glyph = INTER_BOLD_FONT.charToGlyph(char);
    width += (glyph.advanceWidth || INTER_BOLD_FONT.unitsPerEm * 0.5) * (size / INTER_BOLD_FONT.unitsPerEm) + letterSpacing;
  }
  return Math.max(0, width - letterSpacing);
}

function vectorTextPath(text, x, y, size, { anchor = "start", letterSpacing = 0 } = {}) {
  const normalized = safeDisplayText(text).toUpperCase();
  let cursor = anchor === "middle" ? x - measureVectorText(normalized, size, letterSpacing) / 2 : x;
  const parts = [];
  for (const char of normalized) {
    const glyph = INTER_BOLD_FONT.charToGlyph(char);
    parts.push(glyph.getPath(cursor, y, size).toPathData(2));
    cursor += (glyph.advanceWidth || INTER_BOLD_FONT.unitsPerEm * 0.5) * (size / INTER_BOLD_FONT.unitsPerEm) + letterSpacing;
  }
  return parts.join(" ");
}

function containsEmoji(text) {
  return /[\p{Extended_Pictographic}\u2600-\u27BF]/u.test(String(text || ""));
}

function isEmojiChar(char) {
  return /[\p{Extended_Pictographic}\u2600-\u27BF]/u.test(char);
}

function emojiIcon(char, x, y, size) {
  const box = size * 0.72;
  const top = y - size * 0.76;
  const centerY = top + box / 2;
  if (["✅", "✔", "☑", "✓"].includes(char)) {
    return `<rect x="${x}" y="${top}" width="${box}" height="${box}" rx="${box * 0.2}" fill="#10b95c"/>
      <path d="M ${x + box * 0.22} ${top + box * 0.53} L ${x + box * 0.42} ${top + box * 0.72} L ${x + box * 0.8} ${top + box * 0.28}" fill="none" stroke="#ffffff" stroke-width="${box * 0.12}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  if (char === "🔥") {
    return `<path d="M ${x + box * 0.5} ${top} C ${x + box * 0.82} ${top + box * 0.28}, ${x + box * 0.86} ${top + box * 0.64}, ${x + box * 0.55} ${top + box} C ${x + box * 0.2} ${top + box * 0.78}, ${x + box * 0.1} ${top + box * 0.45}, ${x + box * 0.36} ${top + box * 0.18} C ${x + box * 0.34} ${top + box * 0.42}, ${x + box * 0.48} ${top + box * 0.46}, ${x + box * 0.5} ${top} Z" fill="#ff7a18"/>
      <path d="M ${x + box * 0.48} ${top + box * 0.34} C ${x + box * 0.66} ${top + box * 0.55}, ${x + box * 0.62} ${top + box * 0.78}, ${x + box * 0.45} ${top + box * 0.92} C ${x + box * 0.28} ${top + box * 0.72}, ${x + box * 0.34} ${top + box * 0.54}, ${x + box * 0.48} ${top + box * 0.34} Z" fill="#ffe45c"/>`;
  }
  if (["⭐", "★"].includes(char)) {
    const cx = x + box / 2;
    const cy = centerY;
    const r1 = box * 0.44;
    const r2 = box * 0.2;
    const points = Array.from({ length: 10 }, (_, index) => {
      const angle = -Math.PI / 2 + (index * Math.PI) / 5;
      const r = index % 2 === 0 ? r1 : r2;
      return `${cx + Math.cos(angle) * r},${cy + Math.sin(angle) * r}`;
    }).join(" ");
    return `<polygon points="${points}" fill="#ffd166"/>`;
  }
  if (["⚡", "🚀"].includes(char)) {
    return `<path d="M ${x + box * 0.56} ${top} L ${x + box * 0.18} ${top + box * 0.55} H ${x + box * 0.48} L ${x + box * 0.36} ${top + box} L ${x + box * 0.82} ${top + box * 0.36} H ${x + box * 0.52} Z" fill="#ffd166"/>`;
  }
  if (["🚚", "🚛"].includes(char)) {
    return `<rect x="${x + box * 0.08}" y="${top + box * 0.28}" width="${box * 0.52}" height="${box * 0.38}" rx="${box * 0.06}" fill="#ffffff"/>
      <path d="M ${x + box * 0.6} ${top + box * 0.4} H ${x + box * 0.8} L ${x + box * 0.9} ${top + box * 0.56} V ${top + box * 0.66} H ${x + box * 0.6} Z" fill="#ffffff"/>
      <circle cx="${x + box * 0.28}" cy="${top + box * 0.72}" r="${box * 0.09}" fill="#ef233c"/>
      <circle cx="${x + box * 0.76}" cy="${top + box * 0.72}" r="${box * 0.09}" fill="#ef233c"/>`;
  }
  if (char === "✅" || char === "✔" || char === "☑") {
    return `<rect x="${x}" y="${top}" width="${box}" height="${box}" rx="${box * 0.2}" fill="#10b95c"/>
      <path d="M ${x + box * 0.22} ${top + box * 0.53} L ${x + box * 0.42} ${top + box * 0.72} L ${x + box * 0.8} ${top + box * 0.28}" fill="none" stroke="#ffffff" stroke-width="${box * 0.12}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  if (char === "🔥") {
    return `<path d="M ${x + box * 0.5} ${top} C ${x + box * 0.82} ${top + box * 0.28}, ${x + box * 0.86} ${top + box * 0.64}, ${x + box * 0.55} ${top + box} C ${x + box * 0.2} ${top + box * 0.78}, ${x + box * 0.1} ${top + box * 0.45}, ${x + box * 0.36} ${top + box * 0.18} C ${x + box * 0.34} ${top + box * 0.42}, ${x + box * 0.48} ${top + box * 0.46}, ${x + box * 0.5} ${top} Z" fill="#ff7a18"/>
      <path d="M ${x + box * 0.48} ${top + box * 0.34} C ${x + box * 0.66} ${top + box * 0.55}, ${x + box * 0.62} ${top + box * 0.78}, ${x + box * 0.45} ${top + box * 0.92} C ${x + box * 0.28} ${top + box * 0.72}, ${x + box * 0.34} ${top + box * 0.54}, ${x + box * 0.48} ${top + box * 0.34} Z" fill="#ffe45c"/>`;
  }
  return "";
}

function svgMixedText(text, { x, y, size, fill = "#ffffff", anchor = "start", letterSpacing = 0 }) {
  const normalized = safeDisplayText(text).toUpperCase();
  const widths = [...normalized].map((char) => {
    if (char === " ") return size * 0.34;
    return isEmojiChar(char) ? size * 0.82 : measureVectorText(char, size, 0);
  });
  const totalWidth = widths.reduce((sum, width) => sum + width + letterSpacing, 0) - letterSpacing;
  let cursor = anchor === "middle" ? x - totalWidth / 2 : anchor === "end" ? x - totalWidth : x;
  const parts = [];
  [...normalized].forEach((char, index) => {
    if (isEmojiChar(char)) {
      parts.push(emojiIcon(char, cursor, y, size));
    } else {
      const glyph = INTER_BOLD_FONT.charToGlyph(char);
      parts.push(`<path d="${glyph.getPath(cursor, y, size).toPathData(2)}" fill="${fill}"/>`);
    }
    cursor += widths[index] + letterSpacing;
  });
  return parts.join("");
}

function svgPathText(text, { x, y, size, fill = "#ffffff", anchor = "start", letterSpacing = 0 }) {
  if (containsEmoji(text)) return svgMixedText(text, { x, y, size, fill, anchor, letterSpacing });
  const d = vectorTextPath(text, x, y, size, { anchor, letterSpacing });
  return d ? `<path d="${d}" fill="${fill}"/>` : "";
}

function svgTextBlock(lines, { x, y, size, weight = 900, fill = "#ffffff", lineGap = 1.08, anchor = "start", letterSpacing = 0 }) {
  return lines
    .filter(Boolean)
    .map((line, index) => {
      const dy = index === 0 ? 0 : size * lineGap;
      return svgPathText(line, { x, y: y + dy, size, fill, anchor, letterSpacing });
    })
    .join("");
}

function imageDataUri(image) {
  const type = /^image\//i.test(image.contentType || "") ? image.contentType : "image/jpeg";
  return `data:${type};base64,${image.bytes.toString("base64")}`;
}

function renderTemplateEffects(templateKey) {
  const normalized = String(templateKey || "blackPremium");
  const isTikTok = normalized === "tiktokPunch";
  const isLuxury = normalized === "luxuryDealer";
  return {
    isTikTok,
    isLuxury,
    bgOpacity: isLuxury ? 0.12 : 0.16,
    overlayOpacity: isLuxury ? 0.76 : 0.7,
    imageGlowBlur: isTikTok ? 36 : isLuxury ? 18 : 28,
    imageGlowColor: isLuxury ? "#ffffff" : "#ef233c",
    imageGlowOpacity: isTikTok ? 0.34 : isLuxury ? 0.12 : 0.24,
    lowerGlowOpacity: isTikTok ? 0.3 : isLuxury ? 0.12 : 0.2,
    sweepOpacity: isTikTok ? 0.12 : isLuxury ? 0.06 : 0.09,
    flashOpacity: isTikTok ? 0.04 : isLuxury ? 0.015 : 0.025,
    imagePunch: isTikTok ? 1.012 : isLuxury ? 1.003 : 1.006,
  };
}

async function writeSvgFrame(filePath, svg) {
  const rendered = new Resvg(svg, {
    fitTo: { mode: "original" },
    font: {
      fontFiles: [INTER_BOLD_FONT_PATH],
      defaultFontFamily: "Inter",
      loadSystemFonts: true,
    },
  }).render();
  await fs.writeFile(filePath, rendered.asPng());
}

export function renderEditorialImpactPhotoSvg(image) {
  const href = imageDataUri(image);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="800" viewBox="0 0 1080 800">
    <defs>
      <filter id="defocus" x="-20%" y="-30%" width="140%" height="160%"><feGaussianBlur stdDeviation="26"/></filter>
      <linearGradient id="falloff" x2="0" y2="1"><stop stop-color="#0b1015" stop-opacity=".12"/><stop offset=".35" stop-color="#0b1015" stop-opacity="0"/><stop offset="1" stop-color="#0b1015" stop-opacity=".18"/></linearGradient>
    </defs>
    <rect width="1080" height="800" fill="#111b23"/>
    <image href="${href}" x="-60" y="-60" width="1200" height="920" preserveAspectRatio="xMidYMid slice" opacity=".42" filter="url(#defocus)"/>
    <image href="${href}" x="36" y="22" width="1008" height="756" preserveAspectRatio="xMidYMid meet"/>
    <rect width="1080" height="800" fill="url(#falloff)"/>
  </svg>`;
}

export function renderEditorialImpactSweepSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="800" viewBox="0 0 360 800">
    <defs><linearGradient id="light"><stop stop-color="#e8f5ff" stop-opacity="0"/><stop offset=".5" stop-color="#e8f5ff" stop-opacity=".075"/><stop offset="1" stop-color="#e8f5ff" stop-opacity="0"/></linearGradient></defs>
    <path d="M0 0 H180 L360 800 H180 Z" fill="url(#light)"/>
  </svg>`;
}

export function renderEditorialImpactCtaSheenSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="153" viewBox="0 0 120 153">
    <defs><linearGradient id="sheen"><stop stop-color="#ef233c" stop-opacity="0"/><stop offset=".5" stop-color="#ef233c" stop-opacity=".13"/><stop offset="1" stop-color="#ef233c" stop-opacity="0"/></linearGradient></defs>
    <path d="M0 0 H45 L120 153 H75 Z" fill="url(#sheen)"/>
  </svg>`;
}

export function renderEditorialImpactSvg({ frameNumber, frameCount = 10, frame, image, defaults, headerText, layer = "composite" }) {
  const finalCta = frame.finalCta;
  const layout = editorialLayout(frameNumber - 1, finalCta);
  const { ink, muted, accent, background, textY, photoY } = layout;
  const eyebrow = safeDisplayText(frame.eyebrow || defaults.productName).toUpperCase();
  const headline = editorialHeadline(frame.headline || defaults.hook, measureVectorText, finalCta);
  const headlineBlock = headline.map(row => svgPathText(row.text, {
    x: 72, y: textY + 44 + row.y, size: row.size, fill: layout[row.tone], letterSpacing: -row.size * .025,
  })).join("");
  const support = safeDisplayText(frame.support || defaults.website).toUpperCase();
  const button = safeDisplayText(frame.button || defaults.finalButton).toUpperCase();
  const header = safeDisplayText(headerText || defaults.productName).toUpperCase();
  const website = safeDisplayText(defaults.website).toUpperCase().replace(/^HTTPS?:\/\//, "");
  const label = `${String(frameNumber).padStart(2, "0")} / ${String(frameCount).padStart(2, "0")}`;
  const fit = (value, x, y, size, width, fill) => svgPathText(value, { x, y,
    size: Math.min(size, width / Math.max(measureVectorText(value, 1), 1)), fill });
  const ctaText = finalCta ? fit(button, 110, 1648, 58, 720, '#10171b') : '';
  if (layer === 'hero' || layer === 'ctaText') {
    return `<svg xmlns="http://www.w3.org/2000/svg" ${layer === 'hero'
      ? `width="1080" height="640" viewBox="0 ${textY} 1080 640"`
      : 'width="936" height="153" viewBox="72 1552 936 153"'}>${layer === 'hero' ? headlineBlock : ctaText}</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920" viewBox="0 0 1080 1920">
    <defs>
      <filter id="backdrop"><feGaussianBlur stdDeviation="36"/></filter>
      <radialGradient id="atmosphere" cx="90%" cy="40%" r="80%"><stop stop-color="${finalCta ? '#8e0823' : '#244454'}" stop-opacity="${layout.light ? '.08' : '.38'}"/><stop offset="1" stop-color="${background}" stop-opacity="0"/></radialGradient>
      <linearGradient id="edge"><stop stop-color="${accent}"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></linearGradient>
    </defs>
    <rect width="1080" height="1920" fill="${background}"/>
    ${!layout.light && !finalCta ? `<image href="${imageDataUri(image)}" x="-80" y="-80" width="1240" height="2080" preserveAspectRatio="xMidYMid slice" opacity=".10" filter="url(#backdrop)"/>` : ""}
    <rect width="1080" height="1920" fill="url(#atmosphere)"/>
    <path d="M72 76 L94 76 L75 126 L53 126 Z M102 76 L116 76 L97 126 L83 126 Z" fill="${accent}"/>
    ${fit(header, 138, 111, 28, 690, ink)}
    ${fit(label, 885, 110, 24, 140, muted)}
    <path d="M72 164 H1008" stroke="${ink}" stroke-opacity=".18"/>
    ${Array.from({ length: Math.max(1, frameCount) }, (_, i) => `<rect x="${72 + i * 936 / frameCount}" y="163" width="${936 / frameCount - 8}" height="3" fill="${i < frameNumber ? accent : ink}" opacity="${i < frameNumber ? 1 : .12}"/>`).join('')}
    ${layer === 'base' ? '' : `<svg x="0" y="${photoY}" width="1080" height="800">${renderEditorialImpactPhotoSvg(image).replace(/^<svg[^>]*>|<\/svg>$/g, '')}</svg>`}
    <rect x="72" y="${photoY + 814}" width="120" height="4" fill="url(#edge)"/>
    <path d="M990 ${photoY + 807} H1008 V${photoY + 789}" fill="none" stroke="${accent}" stroke-width="2"/>
    ${fit(eyebrow, 72, textY + 24, 25, 890, muted)}
    ${layer === 'base' ? '' : headlineBlock}
    ${finalCta ? `
      ${headline.every(row => measureVectorText(row.text, row.size) < 740) ? `<circle cx="910" cy="1350" r="77" fill="none" stroke="#ffe4e6" stroke-opacity=".28" stroke-width="2"/>
      <path d="M880 1380 L940 1320 M880 1320 H940 V1380" fill="none" stroke="#fff" stroke-width="8"/>` : ""}
      <rect x="72" y="1552" width="936" height="153" rx="12" fill="#f7f4ec"/>
      <path d="M84 1553 H996" stroke="#fff" stroke-opacity=".75"/>
      <circle cx="930" cy="1628" r="47" fill="#e92642"/>
      <path d="M910 1645 L948 1607 M910 1607 H948 V1645" fill="none" stroke="#fff" stroke-width="6"/>
      ${layer === 'base' ? '' : ctaText}
      ${fit(support, 72, 1748, 27, 936, ink)}
    ` : `
      <path d="M72 1620 H1008" stroke="${ink}" stroke-opacity=".2"/>
      <circle cx="82" cy="1660" r="5" fill="${accent}"/>
      ${fit(support, 108, 1672, 32, 880, ink)}
    `}
    ${fit(website, 72, 1810, 28, 900, muted)}
    <path d="M72 1854 H1008" stroke="${ink}" stroke-opacity=".15"/>
  </svg>`;
}


async function writeVehicleFrame(filePath, { frameNumber, frameCount, frame, image, defaults, templateKey, headerText, includePhoto = true, includeSweep = true, includeCtaButton = true }) {
  if (templateKey === "editorialImpact") {
    await writeSvgFrame(filePath, renderEditorialImpactSvg({ frameNumber, frameCount,
      frame, image, defaults, headerText }));
    return;
  }
  const finalCta = frame.finalCta;
  const accent = "#ef233c";
  const imageHref = imageDataUri(image);
  const effects = renderTemplateEffects(templateKey);
  const header = safeDisplayText(headerText || defaults.productName).toUpperCase();
  const eyebrow = safeDisplayText(frame.eyebrow || defaults.productName).toUpperCase();
  const headlineSize = 64;
  const headlineLines = splitVectorLines(frame.headline || defaults.hook || "", 900, headlineSize, finalCta ? 2 : 3);
  const supportLines = splitVectorLines(frame.support || defaults.website, 900, 32, finalCta ? 1 : 2);
  const buttonText = safeDisplayText(frame.button || defaults.finalButton).toUpperCase();
  const website = safeDisplayText(frame.support || defaults.website).toUpperCase();
  const panelY = finalCta ? 1178 : 1198;
  const panelHeight = finalCta ? 560 : 560;
  const eyebrowY = finalCta ? 1250 : 1290;
  const headlineY = finalCta ? 1378 : 1402;
  const headlineLineHeight = headlineSize * 1.08;
  const supportY = finalCta ? 1588 : headlineY + headlineLines.length * headlineLineHeight + 72;
  const websiteY = finalCta ? 1740 : 1744;
  const imageScale = effects.imagePunch;
  const imagePanX = frameNumber > 1 ? (frameNumber % 2 === 0 ? 4 : -4) : 0;
  const imagePanY = frameNumber % 3 === 0 ? 3 : 0;
  const imageDrawX = IMAGE_X + imagePanX - (IMAGE_WIDTH * imageScale - IMAGE_WIDTH) / 2;
  const imageDrawY = IMAGE_Y + imagePanY - (IMAGE_HEIGHT * imageScale - IMAGE_HEIGHT) / 2;

  const headlineBlock = finalCta
    ? svgTextBlock(headlineLines, { x: 96, y: headlineY, size: headlineSize, weight: 950, fill: "#ffffff", lineGap: 1.08 })
    : svgTextBlock(headlineLines, { x: 86, y: headlineY, size: headlineSize, weight: 950, fill: "#ffffff", lineGap: 1.08 });

  const supportBlock = finalCta
    ? ""
    : svgTextBlock(supportLines, { x: 86, y: supportY, size: 32, weight: 850, fill: "rgba(255,255,255,0.86)", lineGap: 1.16 });

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#050608"/>
      <stop offset="0.54" stop-color="#000000"/>
      <stop offset="1" stop-color="${finalCta ? "#24070d" : "#100406"}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="72%" r="45%">
      <stop offset="0" stop-color="${accent}" stop-opacity="${finalCta ? "0.28" : "0.18"}"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="lowerGlow" cx="50%" cy="71%" r="48%">
      <stop offset="0" stop-color="${accent}" stop-opacity="${effects.lowerGlowOpacity}"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="sweep" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0"/>
      <stop offset="0.48" stop-color="#ffffff" stop-opacity="${effects.sweepOpacity}"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="redStreak" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="${accent}" stop-opacity="0"/>
      <stop offset="0.48" stop-color="${accent}" stop-opacity="0.48"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="header" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${accent}" stop-opacity="0.24"/>
      <stop offset="0.46" stop-color="#08080a" stop-opacity="0.98"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0.98"/>
    </linearGradient>
    <linearGradient id="panel" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${accent}" stop-opacity="0.16"/>
      <stop offset="0.34" stop-color="#1c080b" stop-opacity="0.88"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0.76"/>
    </linearGradient>
    <clipPath id="imageClip">
      <rect x="${IMAGE_X}" y="${IMAGE_Y}" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" rx="30" ry="30"/>
    </clipPath>
    <clipPath id="panelClip">
      <rect x="52" y="${panelY}" width="976" height="${panelHeight}" rx="28" ry="28"/>
    </clipPath>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="18" stdDeviation="${effects.imageGlowBlur}" flood-color="${effects.imageGlowColor}" flood-opacity="${effects.imageGlowOpacity}"/>
    </filter>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
  <image href="${imageHref}" x="0" y="0" width="${WIDTH}" height="${HEIGHT}" preserveAspectRatio="xMidYMid slice" opacity="${effects.bgOpacity}"/>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#000000" opacity="${effects.overlayOpacity}"/>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#glow)"/>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#lowerGlow)"/>

  <rect x="58" y="74" width="964" height="154" rx="26" fill="url(#header)"/>
  <rect x="58" y="220" width="964" height="8" fill="${accent}"/>
  ${svgPathText(header, { x: 540, y: 168, size: 58, fill: "#ffffff", anchor: "middle" })}

  <rect x="${IMAGE_X - 8}" y="${IMAGE_Y - 8}" width="${IMAGE_WIDTH + 16}" height="${IMAGE_HEIGHT + 16}" rx="34" fill="#000000" filter="url(#shadow)"/>
  <rect x="${IMAGE_X}" y="${IMAGE_Y}" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" rx="30" fill="#101014"/>
  ${includePhoto ? `<image href="${imageHref}" x="${imageDrawX}" y="${imageDrawY}" width="${IMAGE_WIDTH * imageScale}" height="${IMAGE_HEIGHT * imageScale}" preserveAspectRatio="xMidYMid meet" clip-path="url(#imageClip)"/>` : ""}
  <rect x="${IMAGE_X}" y="${IMAGE_Y}" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" rx="30" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="2"/>

  <rect x="52" y="${panelY}" width="976" height="${panelHeight}" rx="28" fill="url(#panel)"/>
  <rect x="52" y="${panelY}" width="976" height="7" fill="${accent}" opacity="0.9"/>
  ${effects.isTikTok && frameNumber > 1 ? `<rect x="-120" y="${panelY + 26}" width="470" height="82" fill="url(#redStreak)" opacity="0.9" transform="rotate(-10 115 ${panelY + 67})"/>` : ""}
  ${svgPathText(eyebrow, { x: 86, y: eyebrowY, size: 24, fill: accent })}
  ${headlineBlock}
  ${supportBlock}
  ${
    finalCta && includeCtaButton
      ? `<rect x="130" y="1540" width="820" height="112" rx="32" fill="${accent}"/>
         ${svgPathText(buttonText, { x: 540, y: 1612, size: 44, fill: "#ffffff", anchor: "middle" })}
         ${svgPathText(website, { x: 540, y: websiteY, size: 32, fill: "rgba(255,255,255,0.9)", anchor: "middle" })}`
      : finalCta
        ? `${svgPathText(website, { x: 540, y: websiteY, size: 32, fill: "rgba(255,255,255,0.9)", anchor: "middle" })}`
      : `${svgPathText(defaults.website, { x: 540, y: websiteY, size: 30, fill: "rgba(255,255,255,0.9)", anchor: "middle" })}`
  }
  ${includeSweep && (finalCta || frameNumber === 1 || frameNumber >= 3) ? `<g clip-path="url(#panelClip)"><rect x="-20" y="${panelY + 20}" width="220" height="${panelHeight + 110}" fill="url(#sweep)" transform="rotate(-18 90 ${panelY + 120})"/></g>` : ""}
  ${frameNumber > 1 ? `<rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff" opacity="${effects.flashOpacity}"/>` : ""}
</svg>`;

  await writeSvgFrame(filePath, svg);
}

function premiumMotionPattern(index) {
  return [
    { zoom: "in", pan: "left" },
    { zoom: "in", pan: "right" },
    { zoom: "in", pan: "up" },
    { zoom: "in", pan: "down" },
  ][index % 4];
}

function zoompanExpressions(index, frameTotal) {
  const pattern = premiumMotionPattern(index);
  const progressDenominator = Math.max(frameTotal - 1, 1);
  const progress = `on/${progressDenominator}`;
  const zoom = `1+0.03*${progress}`;

  let x = `(iw-iw/zoom)*0.5`;
  let y = `(ih-ih/zoom)*0.5`;

  if (pattern.pan === "left") x = `(iw-iw/zoom)*(0.58-0.16*${progress})`;
  if (pattern.pan === "right") x = `(iw-iw/zoom)*(0.42+0.16*${progress})`;
  if (pattern.pan === "up") y = `(ih-ih/zoom)*(0.58-0.14*${progress})`;
  if (pattern.pan === "down") y = `(ih-ih/zoom)*(0.42+0.14*${progress})`;

  return { zoom, x, y };
}

function buildSceneClipArgs({ framePath, image, clipPath, sceneDuration, sceneIndex, fps, templateKey,
  editorialHeroPath, editorialCtaPath, editorialSweepPath, editorialSheenPath,
  editorialCtaEnabled = false, lightFade = true }) {
  const frameTotal = Math.max(1, Math.round(sceneDuration * fps));
  const { zoom, x, y } = zoompanExpressions(sceneIndex, frameTotal);
  const editorialLayoutSpec = editorialLayout(sceneIndex, editorialCtaEnabled);
  const editorialProgress = `on/${Math.max(1, frameTotal - 1)}`;
  const editorialZoom = sceneIndex % 2 === 0
    ? `1.016+0.03*(1-exp(-7*${editorialProgress}))+0.009*${editorialProgress}`
    : `1.055-0.031*(1-exp(-6*${editorialProgress}))-0.008*${editorialProgress}`;
  const editorialPanX = "(iw-iw/zoom)/2";
  const editorialPanY = "(ih-ih/zoom)/2";
  const lightFadeEndSeconds = LIGHT_FADE_START_SECONDS + LIGHT_FADE_SECONDS;
  const washAmount = `between(t\\,${LIGHT_FADE_START_SECONDS}\\,${lightFadeEndSeconds})*(${lightFadeEndSeconds}-t)/${LIGHT_FADE_SECONDS}`;
  const lightFadeFilter = lightFade && sceneIndex > 0
    ? `,eq=brightness='0.28*${washAmount}':contrast='1+0.035*${washAmount}':saturation='1-0.08*${washAmount}':eval=frame`
    : "";
  const filter = templateKey === "editorialImpact" ? [
    `[0:v]fps=${fps},format=rgba,trim=duration=${sceneDuration},setpts=PTS-STARTPTS[base]`,
    `[1:v]format=rgba,setsar=1,zoompan=z='${editorialZoom}':x='${editorialPanX}':y='${editorialPanY}':d=${frameTotal}:s=1080x800:fps=${fps},trim=duration=${sceneDuration},setpts=PTS-STARTPTS,format=rgba[photo]`,
    `[base][photo]overlay=0:${editorialLayoutSpec.photoY}[scene]`,
    `[2:v]format=rgba,setsar=1,zoompan=z='1+0.025*exp(-14*${editorialProgress})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frameTotal}:s=1080x640:fps=${fps},trim=duration=${sceneDuration},setpts=PTS-STARTPTS,format=rgba[hero]`,
    `[scene][hero]overlay=x=0:y='${editorialLayoutSpec.textY}+18*exp(-14*t/${sceneDuration})'[withHero]`,
    `[5:v]format=rgba,trim=duration=${sceneDuration},setpts=PTS-STARTPTS[sheen]`,
    `[withHero][sheen]overlay=x='150+650*min(t/0.75,1)':y=1552:enable='${editorialCtaEnabled ? "between(t,0,0.75)" : "0"}'[withSheen]`,
    `[3:v]format=rgba,setsar=1,zoompan=z='1+0.018*exp(-on/5)':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frameTotal}:s=936x153:fps=${fps},trim=duration=${sceneDuration},setpts=PTS-STARTPTS,format=rgba[cta]`,
    `[withSheen][cta]overlay=72:1552[withCta]`,
    `[4:v]format=rgba,trim=duration=${sceneDuration},setpts=PTS-STARTPTS[sweep]`,
    `[withCta][sweep]overlay=x='-360+1800*min(t/0.9,1)':y=${editorialLayoutSpec.photoY}:enable='between(t,0,0.9)',format=yuv420p[vout]`,
  ].join(";") : [
    `[0:v]fps=${fps},format=rgba,trim=duration=${sceneDuration},setpts=PTS-STARTPTS[base]`,
    `[1:v]format=rgba,setsar=1,zoompan=z='${zoom}':x='${x}':y='${y}':d=${frameTotal}:s=${IMAGE_WIDTH}x${IMAGE_HEIGHT}:fps=${fps},trim=duration=${sceneDuration},setpts=PTS-STARTPTS,format=rgba[photo]`,
    `[base][photo]overlay=${IMAGE_X}:${IMAGE_Y}:shortest=1,format=yuv420p${lightFadeFilter}[vout]`,
  ].join(";");

  return [
    "-y",
    "-loop",
    "1",
    "-t",
    String(sceneDuration),
    "-i",
    framePath,
    "-loop",
    "1",
    "-t",
    String(sceneDuration),
    "-i",
    image.filePath,
    ...(templateKey === "editorialImpact" ? [
      "-loop", "1", "-t", String(sceneDuration), "-i", editorialHeroPath,
      "-loop", "1", "-t", String(sceneDuration), "-i", editorialCtaPath,
      "-loop", "1", "-t", String(sceneDuration), "-i", editorialSweepPath,
      "-loop", "1", "-t", String(sceneDuration), "-i", editorialSheenPath,
    ] : []),
    "-filter_complex",
    filter,
    "-map",
    "[vout]",
    "-t",
    String(sceneDuration),
    "-r",
    String(fps),
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    SCENE_CLIP_PRESET,
    "-profile:v",
    "high",
    "-level",
    "4.2",
    "-b:v",
    TARGET_VIDEO_BITRATE,
    "-minrate",
    MIN_VIDEO_BITRATE,
    "-maxrate",
    MAX_VIDEO_BITRATE,
    "-bufsize",
    VIDEO_BUFSIZE,
    "-x264-params",
    "nal-hrd=cbr:force-cfr=1",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    clipPath,
  ];
}

async function renderSceneClip(options) {
  if (options.templateKey === "editorialImpact") {
    await runFfmpeg(buildSceneClipArgs({ ...options, lightFade: false }), options.signal);
    return { lightFadeApplied: false };
  }
  try {
    await runFfmpeg(buildSceneClipArgs({ ...options, lightFade: true }), options.signal);
    return { lightFadeApplied: true };
  } catch (error) {
    options.signal.throwIfAborted();
    await runFfmpeg(buildSceneClipArgs({ ...options, lightFade: false }), options.signal);
    return {
      lightFadeApplied: false,
      lightFadeWarning: `Light fade disabled for scene ${options.sceneIndex + 1}: ${compactError(error)}`,
    };
  }
}

function buildStaticFfmpegArgs({ concatPath, audioInputArgs, audioFilterArgs, durationSeconds, fps, outputPath }) {
  return [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatPath,
    ...audioInputArgs,
    "-t",
    String(durationSeconds),
    "-r",
    String(fps),
    "-c:v",
    "libx264",
    "-preset",
    PRESET,
    "-profile:v",
    "high",
    "-level",
    "4.2",
    "-b:v",
    TARGET_VIDEO_BITRATE,
    "-minrate",
    MIN_VIDEO_BITRATE,
    "-maxrate",
    MAX_VIDEO_BITRATE,
    "-bufsize",
    VIDEO_BUFSIZE,
    "-x264-params",
    "nal-hrd=cbr:force-cfr=1",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    AUDIO_BITRATE,
    ...audioFilterArgs,
    "-shortest",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

function buildClipConcatFfmpegArgs({ clipConcatPath, audioInputArgs, audioFilterArgs, durationSeconds, outputPath }) {
  return [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    clipConcatPath,
    ...audioInputArgs,
    "-t",
    String(durationSeconds),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    AUDIO_BITRATE,
    ...audioFilterArgs,
    "-shortest",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { ok: false, error: "Method not allowed." });
    return;
  }

  const body = parseBody(req);

  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) {
    sendJson(res, 500, {
      ok: false,
      error: "Vercel Blob is not configured. Missing Blob credentials.",
    });
    return;
  }

  const productKey = body.productKey === "rent2buy" ? "rent2buy" : body.productKey === "cars" ? "cars" : body.productKey === "vanFinance" ? "vanFinance" : "";
  if (!productKey) {
    sendJson(res, 400, {
      ok: false,
      error: "Missing or invalid productKey. Expected vanFinance, rent2buy or cars.",
    });
    return;
  }

  if (!Array.isArray(body.frameSpecs) || !body.frameSpecs.length) {
    sendJson(res, 400, {
      ok: false,
      error: "Missing frameSpecs for YouTube MP4 render.",
    });
    return;
  }

  const frameCount = safeFrameCount(body.frameCount || body.frameSpecs.length);
  const imageUrls = [...new Set((Array.isArray(body.imageUrls) ? body.imageUrls : []).filter(Boolean).map(String))].slice(0, frameCount);
  if (!imageUrls.length) {
    sendJson(res, 400, {
      ok: false,
      error: "At least one image URL is required for YouTube MP4 render.",
    });
    return;
  }

  const defaults = productDefaults(productKey);
  const frameSpecs = buildFrameSpecs(body, frameCount);
  const fps = safeFps(body.fps || DEFAULT_FPS);
  const durationSeconds = safeDurationSeconds(body.durationSeconds || DEFAULT_DURATION_SECONDS);
  const frameSeconds = durationSeconds / frameCount;
  const templateKey = safeText(body.templateKey, "blackPremium") || "blackPremium";
  const headerText = safeDisplayText(body.headerText || body.header || defaults.productName);
  const startedAt = Date.now();
  const stamp = new Date(startedAt).toISOString().replace(/[^0-9]/g, "");
  const registration = safeText(body.registration || body.reg || "vehicle").replace(/\s+/g, "").toLowerCase();
  const blobPath = `${POC_PREFIX}/youtube-render-${productKey}-${registration}-${stamp}.mp4`;
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-mp4-render-"));
  const outputPath = path.join(workDir, "youtube-mp4-render.mp4");
  const concatPath = path.join(workDir, "frames.txt");
  const clipConcatPath = path.join(workDir, "scene-clips.txt");

  const signal = AbortSignal.timeout(Math.max(1, 110000 - (Date.now() - startedAt)));
  const stageTimes = {};
  let stage = "download";
  console.log("[youtube-mp4-render] render start", {
    startedAt: new Date(startedAt).toISOString(),
    blobPath,
    imageCount: imageUrls.length,
    productKey,
  });

  try {
    const preparedImages = [];
    const imageDownloadFailures = [];
    for (let offset = 0; offset < imageUrls.length; offset += 3) {
      signal.throwIfAborted();
      const group = imageUrls.slice(offset, offset + 3);
      const results = await Promise.allSettled(group.map((url, index) =>
        downloadImage(url, path.join(workDir, `source-${offset + index + 1}`), signal)));
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") preparedImages.push(result.value);
        else imageDownloadFailures.push({
          index: offset + index + 1, url: group[index], error: compactError(result.reason),
        });
      }
    }
    signal.throwIfAborted();
    stageTimes.download = Date.now() - startedAt;

    if (!preparedImages.length) {
      throw new Error("No supplied image URLs could be downloaded for the real vehicle POC.");
    }

    stage = "frames";
    const framesStarted = Date.now();
    const framePaths = [];
    for (let index = 0; index < frameCount; index += 1) {
      signal.throwIfAborted();
      const framePath = path.join(workDir, `frame-${index + 1}.png`);
      const image = preparedImages[Math.min(index, preparedImages.length - 1)];
      await writeVehicleFrame(framePath, {
        frameNumber: index + 1,
        frameCount,
        frame: frameSpecs[index],
        image,
        defaults,
        templateKey,
        headerText,
      });
      framePaths.push(framePath);
    }

    stageTimes.frames = Date.now() - framesStarted;
    stage = "encode";
    const encodeStarted = Date.now();
    const concatLines = [];
    for (const framePath of framePaths) {
      concatLines.push(`file '${framePath.replace(/\\/g, "/")}'`);
      concatLines.push(`duration ${frameSeconds}`);
    }
    concatLines.push(`file '${framePaths[framePaths.length - 1].replace(/\\/g, "/")}'`);
    await fs.writeFile(concatPath, concatLines.join("\n"), "utf8");

    const audioEmbedded = await fileExists(DEFAULT_AUDIO_PATH);
    const audioWarning = audioEmbedded ? "" : "Default reel audio was not found. Render used silent fallback audio.";
    const audioInputArgs = audioEmbedded
      ? ["-stream_loop", "-1", "-i", DEFAULT_AUDIO_PATH]
      : ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"];
    const audioFilterArgs = audioEmbedded ? ["-af", "volume=0.72"] : [];

    const ffmpegSettings = {
      qualityPreset: QUALITY_PRESET,
      codec: "libx264",
      preset: PRESET,
      sceneClipPreset: SCENE_CLIP_PRESET,
      profile: "high",
      level: "4.2",
      targetVideoBitrate: TARGET_VIDEO_BITRATE,
      minrate: MIN_VIDEO_BITRATE,
      maxrate: MAX_VIDEO_BITRATE,
      bufsize: VIDEO_BUFSIZE,
      x264Params: "nal-hrd=cbr:force-cfr=1",
      fps,
      pixelFormat: "yuv420p",
      audioCodec: "aac",
      audioBitrate: AUDIO_BITRATE,
      movflags: "+faststart",
      frameCount,
      frameSeconds,
      templateKey,
      effectStyle: DEFAULT_EFFECT_STYLE,
      transitionSeconds: 0,
      lightFadeStartSeconds: LIGHT_FADE_START_SECONDS,
      lightFadeSeconds: LIGHT_FADE_SECONDS,
      audioSource: audioEmbedded ? "assets/default-reel-audio.mp3" : "silent fallback",
    };

    const motionEnabled =
      body.premiumMotion !== false &&
      body.disablePremiumMotion !== true &&
      process.env.YOUTUBE_PREMIUM_MOTION !== "false";
    let motionApplied = false;
    let lightFadeApplied = false;
    let motionWarning = "";

    if (motionEnabled) {
      const clipPaths = [];
      const motionImagePaths = [];
      const editorialLayerPaths = [];
      try {
        const lightFadeWarnings = [];
        const motionImages = [];
        const motionImageCount = templateKey === "editorialImpact" ? frameCount : preparedImages.length;
        for (let index = 0; index < motionImageCount; index += 1) {
          const motionImagePath = path.join(workDir, `motion-source-${index + 1}.png`);
          const sourceImage = preparedImages[Math.min(index, preparedImages.length - 1)];
          const motionImage = await writeMotionImage(sourceImage, motionImagePath, templateKey, signal);
          motionImagePaths.push(motionImagePath);
          motionImages.push(motionImage);
        }

        const editorialLayers = [];
        let editorialSweepPath;
        let editorialSheenPath;
        if (templateKey === "editorialImpact") {
          editorialSweepPath = path.join(workDir, "editorial-sweep.png");
          await writeSvgFrame(editorialSweepPath, renderEditorialImpactSweepSvg());
          editorialLayerPaths.push(editorialSweepPath);
          editorialSheenPath = path.join(workDir, "editorial-cta-sheen.png");
          await writeSvgFrame(editorialSheenPath, renderEditorialImpactCtaSheenSvg());
          editorialLayerPaths.push(editorialSheenPath);
          for (let index = 0; index < framePaths.length; index += 1) {
            const image = preparedImages[Math.min(index, preparedImages.length - 1)];
            const paths = Object.fromEntries(["base", "hero", "ctaText"].map((layer) => [
              layer, path.join(workDir, `editorial-${layer}-${index + 1}.png`),
            ]));
            for (const [layer, layerPath] of Object.entries(paths)) {
              signal.throwIfAborted();
              await writeSvgFrame(layerPath, renderEditorialImpactSvg({
                frameNumber: index + 1, frameCount, frame: frameSpecs[index], image,
                defaults, headerText, layer,
              }));
              editorialLayerPaths.push(layerPath);
            }
            editorialLayers.push(paths);
          }
        }

        for (let index = 0; index < framePaths.length; index += 1) {
          const clipPath = path.join(workDir, `scene-${index + 1}.mp4`);
          const result = await renderSceneClip({
            framePath: editorialLayers[index]?.base || framePaths[index],
            image: motionImages[Math.min(index, motionImages.length - 1)],
            editorialHeroPath: editorialLayers[index]?.hero,
            editorialCtaPath: editorialLayers[index]?.ctaText,
            editorialSweepPath,
            editorialSheenPath,
            editorialCtaEnabled: Boolean(frameSpecs[index]?.finalCta),
            clipPath,
            sceneDuration: frameSeconds,
            sceneIndex: index,
            fps,
            templateKey,
            signal,
          });
          clipPaths.push(clipPath);
          if (result.lightFadeApplied) lightFadeApplied = true;
          if (result.lightFadeWarning) lightFadeWarnings.push(result.lightFadeWarning);
        }

        const clipConcatLines = clipPaths.map((clipPath) => `file '${clipPath.replace(/\\/g, "/")}'`);
        await fs.writeFile(clipConcatPath, clipConcatLines.join("\n"), "utf8");
        await runFfmpeg(buildClipConcatFfmpegArgs({
          clipConcatPath,
          audioInputArgs,
          audioFilterArgs,
          durationSeconds,
          outputPath,
        }), signal);
        motionApplied = true;
        motionWarning = lightFadeWarnings.join(" ");
      } catch (motionError) {
        signal.throwIfAborted();
        motionWarning = `Premium motion render fell back to static video: ${compactError(motionError)}`;
        console.warn("[youtube-mp4-render] premiumMotion fallback", { error: motionWarning });
      } finally {
        await Promise.all(clipPaths.map((clipPath) => fs.rm(clipPath, { force: true }).catch(() => {})));
        await Promise.all(motionImagePaths.map((imagePath) => fs.rm(imagePath, { force: true }).catch(() => {})));
        await Promise.all(editorialLayerPaths.map((layerPath) => fs.rm(layerPath, { force: true }).catch(() => {})));
      }
    } else {
      motionWarning = "Premium motion disabled for this render.";
    }

    if (!motionApplied) {
      await runFfmpeg(buildStaticFfmpegArgs({
        concatPath,
        audioInputArgs,
        audioFilterArgs,
        durationSeconds,
        fps,
        outputPath,
      }), signal);
    }

    const renderedAt = Date.now();
    stageTimes.encode = renderedAt - encodeStarted;
    stage = "upload";
    signal.throwIfAborted();
    const output = await fs.readFile(outputPath);
    const estimatedMbps = durationSeconds > 0 ? Number(((output.length * 8) / durationSeconds / 1000000).toFixed(2)) : null;
    const qualityWarning = estimatedMbps !== null && estimatedMbps < 6
      ? `Estimated bitrate is ${estimatedMbps} Mbps, below the 6 Mbps upload-master target.`
      : "";
    const uploaded = await put(blobPath, output, {
      access: "public",
      contentType: "video/mp4",
      addRandomSuffix: false,
      abortSignal: signal,
    });
    const finishedAt = Date.now();
    stageTimes.upload = finishedAt - renderedAt;

    console.log("[youtube-mp4-render] upload success", {
      blobPath,
      sizeBytes: output.length,
      renderTimeMs: renderedAt - startedAt,
      totalTimeMs: finishedAt - startedAt,
      stageTimes,
      url: uploaded.url,
      audioEmbedded,
      motionApplied,
      lightFadeApplied,
    });

    sendJson(res, 200, {
      ok: true,
      downloadUrl: uploaded.url,
      url: uploaded.url,
      blobPathname: uploaded.pathname || blobPath,
      sizeBytes: output.length,
      actualSizeBytes: output.length,
      estimatedMbps,
      durationSeconds,
      renderTimeMs: renderedAt - startedAt,
      totalTimeMs: finishedAt - startedAt,
      frameCount,
      finalFrameConfirmed: true,
      sourceImageCount: imageUrls.length,
      usableImageCount: preparedImages.length,
      imageDownloadFailures,
      audioEmbedded,
      audioWarning,
      motionApplied,
      lightFadeApplied,
      motionWarning,
      effectStyle: motionApplied ? DEFAULT_EFFECT_STYLE : "staticFallback",
      qualityPreset: QUALITY_PRESET,
      targetVideoBitrate: TARGET_VIDEO_BITRATE,
      qualityWarning,
      ffmpegSettings,
      message: "YouTube MP4 generated and uploaded to temporary Blob storage.",
    });
  } catch (error) {
    const timedOut = signal.aborted;
    const message = timedOut ? "Reel render exceeded its safe time budget and can be retried." : compactError(error);
    console.error("[youtube-mp4-render] failed", { error: message, stage, stageTimes, productKey, elapsedMs: Date.now() - startedAt });
    sendJson(res, timedOut ? 503 : 500, {
      ok: false,
      retryable: timedOut,
      error: message,
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
