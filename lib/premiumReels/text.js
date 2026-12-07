// Premium Reels: text as SVG paths, laid out the way Chromium lays out the approved Remotion
// template, so the server-rendered opening matches the design pixel for pixel in shape and
// position. Barlow (SIL OFL, assets/premium-reels/fonts/OFL-Barlow.txt) sets USE_TYPO_METRICS,
// so a line's content box is ascender 1.0 em + descender 0.2 em, and CSS centres that box inside
// the line-height. Kerning (GPOS) is applied, letter-spacing follows every glyph (as in Chromium)
// and tabular figures can be switched on for prices.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import opentype from "opentype.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PREMIUM_REEL_ASSET_DIR = path.resolve(HERE, "../../assets/premium-reels");

const WEIGHT_FILES = {
  400: "barlow-regular.ttf",
  600: "barlow-semibold.ttf",
  700: "barlow-bold.ttf",
  800: "barlow-extrabold.ttf",
};

const fontCache = new Map();

export function loadBarlow(weight) {
  const file = WEIGHT_FILES[weight];
  if (!file) throw new Error(`Barlow weight ${weight} is not bundled.`);
  if (!fontCache.has(weight)) {
    const bytes = readFileSync(path.join(PREMIUM_REEL_ASSET_DIR, "fonts", file));
    const font = opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    fontCache.set(weight, { font, tnum: tabularMap(font) });
  }
  return fontCache.get(weight);
}

function tabularMap(font) {
  const map = new Map();
  try {
    const lookups = font.substitution.getSingle("tnum", "latn", "dflt") || font.substitution.getSingle("tnum", "DFLT", "dflt") || [];
    for (const entry of lookups) {
      if (typeof entry?.sub === "number" && typeof entry?.by === "number") map.set(entry.sub, entry.by);
    }
  } catch {
    // Fonts without a tnum feature keep their default figures.
  }
  return map;
}

// Chromium places the baseline (lineHeight - (ascent + descent)) / 2 + ascent below the line top.
const ASCENT = 1.0;
const DESCENT = 0.2;
export const NORMAL_LINE_HEIGHT = ASCENT + DESCENT;

export function baselineOffset(fontSize, lineHeight = NORMAL_LINE_HEIGHT) {
  return ((lineHeight - NORMAL_LINE_HEIGHT) / 2 + ASCENT) * fontSize;
}

function glyphsFor(entry, text, { tabular = false } = {}) {
  const glyphs = entry.font.stringToGlyphs(text, { features: { liga: false, rlig: false } });
  if (!tabular || !entry.tnum.size) return glyphs;
  return glyphs.map((glyph) => {
    const replacement = entry.tnum.get(glyph.index);
    return replacement === undefined ? glyph : entry.font.glyphs.get(replacement);
  });
}

/**
 * Lays out one line of text. Returns its advance width (including the trailing letter-spacing,
 * as Chromium does) and an SVG path for it with the baseline at y = 0 and the start at x = 0.
 */
export function layoutLine(text, { weight = 400, size, letterSpacingEm = 0, uppercase = false, tabular = false } = {}) {
  const entry = loadBarlow(weight);
  const content = uppercase ? String(text).toUpperCase() : String(text);
  const glyphs = glyphsFor(entry, content, { tabular });
  const scale = size / entry.font.unitsPerEm;
  const spacing = letterSpacingEm * size;
  let x = 0;
  const parts = [];
  glyphs.forEach((glyph, index) => {
    const glyphPath = glyph.getPath(x, 0, size);
    const d = pathData(glyphPath.commands);
    if (d) parts.push(d);
    x += glyph.advanceWidth * scale;
    const next = glyphs[index + 1];
    if (next) x += entry.font.getKerningValue(glyph, next) * scale;
    x += spacing;
  });
  return { width: x, d: parts.join(""), text: content };
}

// opentype.js's own toPathData rounds via exponent strings and returns NaN for tiny values such
// as 1e-7, which stops resvg drawing the rest of the line. Serialise the commands here instead.
function num(value) {
  const n = Math.round(Number(value) * 100) / 100;
  return Object.is(n, -0) || !Number.isFinite(n) ? "0" : String(n);
}

export function pathData(commands) {
  let d = "";
  for (const c of commands) {
    if (c.type === "M" || c.type === "L") d += `${c.type}${num(c.x)} ${num(c.y)}`;
    else if (c.type === "Q") d += `Q${num(c.x1)} ${num(c.y1)} ${num(c.x)} ${num(c.y)}`;
    else if (c.type === "C") d += `C${num(c.x1)} ${num(c.y1)} ${num(c.x2)} ${num(c.y2)} ${num(c.x)} ${num(c.y)}`;
    else if (c.type === "Z") d += "Z";
  }
  return d;
}

/** Shortens a line with an ellipsis so it fits maxWidth (CSS text-overflow: ellipsis). */
export function layoutLineFitted(text, options, maxWidth) {
  const full = layoutLine(text, options);
  if (full.width <= maxWidth) return full;
  const words = String(text);
  for (let length = words.length - 1; length > 0; length -= 1) {
    const candidate = layoutLine(`${words.slice(0, length).trimEnd()}…`, options);
    if (candidate.width <= maxWidth) return candidate;
  }
  return layoutLine("…", options);
}

export const TEXT_EMBOLDEN = Number(process.env.PREMIUM_REEL_TEXT_EMBOLDEN ?? 0.45);

export function pathElement(line, { x, baseline, fill, opacity = 1 }) {
  if (!line.d) return "";
  const fillOpacity = opacity === 1 ? "" : ` fill-opacity="${round(opacity)}"`;
  // Chromium snaps a text run's baseline to a whole pixel; do the same so lines sit where the template has them.
  // Skia draws light-on-dark text slightly heavier than a plain anti-aliased fill (its text
  // contrast boost); a hairline stroke in the same colour reproduces that weight.
  const embolden = TEXT_EMBOLDEN > 0 ? ` stroke="${fill}" stroke-width="${TEXT_EMBOLDEN}" stroke-linejoin="round"${opacity === 1 ? "" : ` stroke-opacity="${round(opacity)}"`}` : "";
  return `<path transform="translate(${round(x)} ${Math.round(baseline)})" d="${line.d}" fill="${fill}"${fillOpacity}${embolden}/>`;
}

export function round(value, places = 3) {
  const factor = 10 ** places;
  return Math.round(Number(value) * factor) / factor;
}
