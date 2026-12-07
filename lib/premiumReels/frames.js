// Premium Reels: frame rasterising shared by the pipeline and the template QA scripts.
//
// Film grain is applied to the raster in JS rather than drawn by resvg: it is the template's own
// grain (fractal noise, seeds 0–5, desaturated, 6 % overlay blend, fading out with the hook) but
// blending it here is several times faster than compositing a full-frame noise image per frame.
// The blend is the W3C "overlay" mode over the opaque frame, followed by source-over with the
// noise's own alpha times the layer opacity, exactly as Chromium composites it.
import { Resvg } from "@resvg/resvg-js";
import { grainSvg, INTRO_HEIGHT, INTRO_WIDTH } from "./rent2buyIntro.js";

export const RESVG_OPTIONS = Object.freeze({ font: { loadSystemFonts: false }, shapeRendering: 2, imageRendering: 0 });

export function rasterise(svg) {
  return new Resvg(svg, RESVG_OPTIONS).render();
}

// overlay(backdrop b, source s) for 8-bit values, as a 64 K lookup table indexed [b << 8 | s].
const OVERLAY = (() => {
  const table = new Uint8Array(65536);
  for (let b = 0; b < 256; b += 1) {
    const bn = b / 255;
    for (let s = 0; s < 256; s += 1) {
      const sn = s / 255;
      const v = bn <= 0.5 ? 2 * bn * sn : 1 - 2 * (1 - bn) * (1 - sn);
      table[(b << 8) | s] = Math.round(v * 255);
    }
  }
  return table;
})();

let grainTiles = null;

/** The six grain tiles (straight grey value + alpha per pixel), made once per process. */
export function grainTilesOnce() {
  if (grainTiles) return grainTiles;
  grainTiles = [];
  for (let seed = 0; seed < 6; seed += 1) {
    const premultiplied = rasterise(grainSvg(seed)).pixels;
    const count = INTRO_WIDTH * INTRO_HEIGHT;
    const grey = new Uint8Array(count);
    const alpha = new Uint8Array(count);
    for (let i = 0, p = 0; i < count; i += 1, p += 4) {
      const a = premultiplied[p + 3];
      alpha[i] = a;
      grey[i] = a ? Math.min(255, Math.round((premultiplied[p] * 255) / a)) : 0;
    }
    grainTiles.push({ grey, alpha });
  }
  return grainTiles;
}

/** Blends grain tile `frame % 6` into an opaque RGBA frame in place. */
export function applyGrain(pixels, frame, opacity) {
  if (!(opacity > 0.0005)) return pixels;
  const { grey, alpha } = grainTilesOnce()[frame % 6];
  const k = opacity / 255;
  for (let i = 0, p = 0; i < grey.length; i += 1, p += 4) {
    const a = alpha[i] * k;
    if (a <= 0) continue;
    const s = grey[i];
    const r = pixels[p];
    const g = pixels[p + 1];
    const b = pixels[p + 2];
    pixels[p] = r + a * (OVERLAY[(r << 8) | s] - r) + 0.5;
    pixels[p + 1] = g + a * (OVERLAY[(g << 8) | s] - g) + 0.5;
    pixels[p + 2] = b + a * (OVERLAY[(b << 8) | s] - b) + 0.5;
  }
  return pixels;
}

/** RGBA pixels for one frame of an opening made by createRent2BuyIntro. */
export function renderFrame(intro, frame) {
  const pixels = rasterise(intro.svgAt(frame)).pixels;
  return applyGrain(pixels, frame, intro.grainOpacityAt(frame));
}
