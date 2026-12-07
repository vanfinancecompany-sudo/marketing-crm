// ════════════════════════════════════════════════════════════════════════════════════════
//  Premium Reels — Rent2Buy Vans opening, template rent2buy-v1 (1080×1920, 25 fps, 125 frames)
// ════════════════════════════════════════════════════════════════════════════════════════
//  A server-side port of the approved Remotion opening (rent2buy-video-studio,
//  src/reels/VehicleIntro.tsx, signed off 7 Dec 2026). Every frame is drawn as SVG and rasterised
//  with resvg, so it runs inside a Vercel function with no browser.
//
//  The geometry, copy, timeline and easing are the approved template's. Only the vehicle's
//  photograph, model, details and prices change per Reel. The last frames show the master's first
//  frame (assets/premium-reels/rent2buy-v1/master-frame0.png, rendered by the same Remotion
//  project) so the joined Reel plays as one take.
//
//  PERMANENT RULE (owner, 7 Dec 2026): the photograph is always shown whole. Contain fit only:
//  no crop, stretch, mask or artificial extension, and the slow push never scales it past the
//  slot or the frame edge, so wheels, bumpers, roof and plate are never cut.
// ════════════════════════════════════════════════════════════════════════════════════════
import { easeIn, easeInOut, easeOut, lerpClampRight, ramp } from "./motion.js";
import { baselineOffset, layoutLine, layoutLineFitted, NORMAL_LINE_HEIGHT, pathElement, round } from "./text.js";

export const INTRO_WIDTH = 1080;
export const INTRO_HEIGHT = 1920;
export const INTRO_FPS = 25;
export const INTRO_FRAMES = 125;

const RED = "#e3242b";
const WHITE = "#f5f5f3";
const INK = "#050506";

// ── geometry (identical to the approved template) ──
const SLAB_INTRO = { top: 226, scale: 0.84 };
const HOOK_HEADLINE_TOP = 222;
const HOOK_SLAB_TOP = HOOK_HEADLINE_TOP + 148 * 0.9 + 22;
const SLOT = { top: 592, height: 684 };
const FIT = { width: 1040, height: 664 };
export const MAX_PUSH = 1.025;
const PRICE_TOP = 1290;
const LOGO_W = 250;
const LOGO_H = (LOGO_W * 114) / 500;

const T = {
  exit: 94,
  slabMove: [96, 116],
  headline: 102,
  hookFade: [101, 119],
  pure: 121,
};

/** Largest box of the photo's own aspect ratio inside FIT. Never crops. */
export function fitPhoto(aspect) {
  const safe = Number.isFinite(aspect) && aspect > 0 ? aspect : 4 / 3;
  const width = Math.min(FIT.width, FIT.height * safe);
  return { width, height: width / safe };
}

const gbp = (n) => `£${Math.round(n).toLocaleString("en-GB")}`;
const incVat = (n) => Math.round(n * 1.2 * 100) / 100;
const gbpInc = (n) => {
  const v = incVat(n);
  return `£${v.toLocaleString("en-GB", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}`;
};

const display = (size, extra = {}) => ({ weight: 800, size, uppercase: true, letterSpacingEm: -0.02, ...extra });
const kicker = (size) => ({ weight: 700, size, uppercase: true, letterSpacingEm: 0.2 });
const KICKER_FILL = "rgba(245,245,243,0.78)";

function rgba(fill) {
  // resvg reads rgba() in fill; keep one helper so colours stay identical to the template.
  return fill;
}

/**
 * Builds the opening for one vehicle. Returns { frames, fps, svgAt(frame) }. All layout and
 * text shaping is done once here; svgAt only composes transforms and opacities per frame.
 *
 * vehicle: { make, sizeLabel, model, derivative, year, mileage, transmission, fuel,
 *            monthlyExVat, initialExVat, termMonths }
 * copy:    { mileageBasis, smallPrint } (from the brand template, never free text)
 * images:  { photo: {href, aspect}, logo, hook, photoShadow, slabShadow }
 * Film grain is blended onto the raster afterwards (frames.js), using grainOpacityAt(frame).
 */
export function createRent2BuyIntro({ vehicle, copy, images }) {
  const v = vehicle;
  const box = fitPhoto(images.photo.aspect);
  const boxLeft = INTRO_WIDTH / 2 - box.width / 2;
  const boxTop = SLOT.top + SLOT.height / 2 - box.height / 2;
  const boxCx = INTRO_WIDTH / 2;
  const boxCy = SLOT.top + SLOT.height / 2;

  // ── model block (left 64, top 352, width 880) ──
  const modelSize = Math.min(112, Math.round((112 * 9) / Math.max(9, String(v.model).length)));
  const kickerLine = layoutLine(`${v.make} · ${v.sizeLabel}`, kicker(28));
  const kickerRowH = 28 * NORMAL_LINE_HEIGHT;
  const modelTop = 352 + kickerRowH + 6;
  const derivTop = modelTop + modelSize * 0.9 + 6;
  const derivLine = layoutLineFitted(v.derivative, { weight: 600, size: 34 }, 880);
  const specTop = derivTop + 34 * NORMAL_LINE_HEIGHT + 8;
  const specItems = [v.year, v.mileage, v.transmission, v.fuel].filter(Boolean).map((item) => layoutLine(item, { weight: 600, size: 28 }));
  const modelLineAt = (frame) => layoutLine(v.model, display(modelSize, { letterSpacingEm: -0.01 - 0.012 * ramp(frame, 0, 40, easeOut) }));
  const modelLines = new Map();

  // ── prices (left 64, top 1290, width 880) ──
  const priceRowTop = PRICE_TOP + 24 * NORMAL_LINE_HEIGHT + 8;
  const monthlyLine = layoutLine(gbp(v.monthlyExVat), display(150, { tabular: true }));
  const monthlyBottom = priceRowTop + 126;
  const vatSideTop = monthlyBottom - (45 + 6 + 28 * NORMAL_LINE_HEIGHT + 6);
  const vatSideX = 64 + monthlyLine.width + 16;
  const monthlyKicker = layoutLine("Monthly rental from", kicker(24));
  const plusVat50 = layoutLine("+ VAT", display(50));
  const perMonth = layoutLine("per month", { weight: 600, size: 28 });
  const initialKicker = layoutLine("Initial rental", kicker(24));
  const initialLine = layoutLine(gbp(v.initialExVat), display(84, { tabular: true }));
  const plusVat40 = layoutLine("+ VAT", display(40));
  const initialContentW = Math.max(initialKicker.width, initialLine.width, plusVat40.width);
  const initialColLeft = 64 + 880 - (2 + 28 + initialContentW);
  const initialX = initialColLeft + 30;
  const initialTop = PRICE_TOP + 4;
  const initialNumberTop = initialTop + 24 * NORMAL_LINE_HEIGHT + 12;
  const initialNumberBottom = initialNumberTop + 84 * 0.9;
  const initialVatTop = initialNumberBottom + 6;
  const initialColH = 24 * NORMAL_LINE_HEIGHT + 12 + 84 * 0.9 + 6 + 40 * 0.9;
  const priceRowH = Math.max(24 * NORMAL_LINE_HEIGHT + 8 + 126 + 10 + 5, 4 + initialColH);
  const disclaimerTop = PRICE_TOP + priceRowH + 14;
  const disclaimer1 = layoutLineFitted(`${gbpInc(v.monthlyExVat)} inc VAT per month · ${gbpInc(v.initialExVat)} inc VAT initial rental`, { weight: 600, size: 24 }, 880);
  const disclaimer2 = layoutLineFitted(`${v.termMonths}-month payment term · Price based on ${copy.mileageBasis}`, { weight: 600, size: 24 }, 880);
  const smallPrintTop = disclaimerTop + 24 * 1.33 * 2 + 6;
  const smallPrint = layoutLineFitted(copy.smallPrint, { weight: 400, size: 20 }, 880);

  // ── match-cut layers ──
  const headline = layoutLine("Need a van?", display(148));
  const slabText = layoutLine("No credit check", display(104));
  const slabPadTop = 104 * 0.1;
  const slabPadX = 104 * 0.22;
  const slabW = slabText.width + slabPadX * 2;
  const slabH = slabPadTop + 104 + 104 * 0.06;
  const slabLeft = 64;
  const slabTop = HOOK_SLAB_TOP;
  const tickLeft = 64 + 862 * SLAB_INTRO.scale + 22;
  const tickTop = SLAB_INTRO.top + 18;

  const defs = `
<linearGradient id="rule" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${RED}"/><stop offset="1" stop-color="${RED}" stop-opacity="0"/></linearGradient>
<linearGradient id="liv22" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${RED}" stop-opacity="0"/><stop offset="0.3" stop-color="${RED}" stop-opacity="0.22"/><stop offset="0.7" stop-color="${RED}" stop-opacity="0.22"/><stop offset="1" stop-color="${RED}" stop-opacity="0"/></linearGradient>
<linearGradient id="liv34" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${RED}" stop-opacity="0"/><stop offset="0.3" stop-color="${RED}" stop-opacity="0.34"/><stop offset="0.7" stop-color="${RED}" stop-opacity="0.34"/><stop offset="1" stop-color="${RED}" stop-opacity="0"/></linearGradient>
<linearGradient id="sw20" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.2"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="sw45" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.45"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="540" cy="1843.2" r="648" gradientTransform="translate(540 1843.2) scale(1 ${round(192 / 648, 6)}) translate(-540 -1843.2)"><stop offset="0" stop-color="${RED}" stop-opacity="0.16"/><stop offset="0.5" stop-color="${RED}" stop-opacity="0.04"/><stop offset="0.8" stop-color="${RED}" stop-opacity="0"/></radialGradient>
<clipPath id="photoClip"><rect x="${round(boxLeft)}" y="${round(boxTop)}" width="${round(box.width)}" height="${round(box.height)}"/></clipPath>
<clipPath id="slabClip"><rect x="${round(slabLeft)}" y="${round(slabTop)}" width="${round(slabW)}" height="${round(slabH)}"/></clipPath>`;

  // Blur only ever covers its own layer: a full-frame filter region is many times slower.
  const BLUR_REGIONS = {
    logo: [670, 380, 300, 120],
    model: [24, 320, 980, Math.ceil(specTop + 34 - 320 + 40)],
    price: [24, 1250, 980, Math.ceil(smallPrintTop + 30 - 1250 + 40)],
    headline: [24, 180, 1056, 230],
  };
  function blurFilter(amount, region, used) {
    if (!(amount > 0.005)) return "";
    const a = Math.round(amount * 100) / 100;
    const id = `b${region}${Math.round(a * 100)}`;
    if (!used.has(id)) {
      const [x, y, w, h] = BLUR_REGIONS[region];
      used.set(id, `<filter id="${id}" filterUnits="userSpaceOnUse" x="${x}" y="${y}" width="${w}" height="${h}" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="${a}"/></filter>`);
    }
    return ` filter="url(#${id})"`;
  }

  function sweep({ frame, at, dur, gradient, width, left, top, w, h, clip }) {
    const p = ramp(frame, at, at + dur, easeInOut);
    if (p <= 0 || p >= 1) return "";
    const x = left + w * (-0.3 + 1.6 * p);
    const y = top - 0.3 * h;
    const hh = 1.6 * h;
    const cx = x + width / 2;
    const cy = y + hh / 2;
    return `<g clip-path="url(#${clip})"><rect x="${round(x)}" y="${round(y)}" width="${width}" height="${round(hh)}" fill="url(#${gradient})" transform="rotate(18 ${round(cx)} ${round(cy)})"/></g>`;
  }

  function svgAt(frame) {
    const out = ramp(frame, T.exit, T.exit + 14, easeIn);
    const photoOut = ramp(frame, T.exit - 2, T.exit + 12, easeIn);
    const push = lerpClampRight(frame, 0, T.exit, 1.0, MAX_PUSH);
    const m = ramp(frame, T.slabMove[0], T.slabMove[1], easeInOut);
    const slabScale = SLAB_INTRO.scale + (1 - SLAB_INTRO.scale) * m;
    const rule = ramp(frame, 6, 30, easeOut);
    const punch = 1 + 0.045 * Math.max(0, 1 - Math.abs(frame - 40) / 6);
    const initialPunch = 1 + 0.05 * Math.max(0, 1 - Math.abs(frame - 58) / 6);
    const headIn = ramp(frame, T.headline, T.headline + 12, easeOut);
    const hook = ramp(frame, T.hookFade[0], T.hookFade[1], easeInOut);
    const textBlur = 8 * out;
    const headBlur = (1 - headIn) * 8;
    const parts = [];
    const filters = new Map();
    const blurAttr = (amount, region) => blurFilter(amount, region, filters);

    parts.push(`<rect width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}" fill="${INK}"/>`);
    // the glow is transparent beyond 80 % of its ellipse, so only that area is filled
    parts.push(`<rect x="21" y="1689" width="1038" height="231" fill="url(#glow)"/>`);

    // the slim brand diagonals
    if (out < 1) {
      const x = -200 + ((frame * 2.2) % 400);
      parts.push(`<g opacity="${round(1 - out)}">
<rect x="${round(x - 600)}" y="1745" width="2600" height="34" fill="url(#liv22)" transform="rotate(-6 ${round(x - 600 + 1300)} 1762)"/>
<rect x="${round(x - 500)}" y="1800" width="2600" height="8" fill="url(#liv34)" transform="rotate(-6 ${round(x - 500 + 1300)} 1804)"/></g>`);
    }

    // the photograph: whole, contain-fitted, centred in its slot, slow push on the whole box
    if (photoOut < 1) {
      const ruleW = box.width * ramp(frame, 0, 22, easeOut);
      parts.push(`<g opacity="${round(1 - photoOut)}" transform="translate(0 ${round(140 * photoOut)})"><g transform="translate(${boxCx} ${boxCy}) scale(${round(push, 5)}) translate(${-boxCx} ${-boxCy})">
<image href="${images.photoShadow.href}" x="${round(boxLeft - images.photoShadow.pad)}" y="${round(boxTop + 40 - images.photoShadow.pad)}" width="${round(box.width + images.photoShadow.pad * 2)}" height="${round(box.height + images.photoShadow.pad * 2)}" preserveAspectRatio="none"/>
<rect x="${round(boxLeft - 0.5)}" y="${round(boxTop - 0.5)}" width="${round(box.width + 1)}" height="${round(box.height + 1)}" fill="none" stroke="#fff" stroke-opacity="0.14" stroke-width="1"/>
<rect x="${round(boxLeft)}" y="${round(boxTop)}" width="${round(box.width)}" height="${round(box.height)}" fill="#0a0a0b"/>
<image href="${images.photo.href}" x="${round(boxLeft)}" y="${round(boxTop)}" width="${round(box.width)}" height="${round(box.height)}" preserveAspectRatio="xMidYMid meet" image-rendering="optimizeQuality"/>
${sweep({ frame, at: 10, dur: 30, gradient: "sw20", width: 260, left: boxLeft, top: boxTop, w: box.width, h: box.height, clip: "photoClip" })}
${ruleW > 0.01 && out < 1 ? `<rect x="${round(boxLeft)}" y="${round(boxTop + box.height + 6)}" width="${round(ruleW)}" height="4" fill="url(#rule)" opacity="${round(1 - out)}"/>` : ""}
</g></g>`);
    }

    // logo, model block and prices leave together
    if (out < 1) {
      const textOpacity = round(1 - out);
      parts.push(`<g opacity="${textOpacity}" transform="translate(0 ${round(-70 * out)})"${blurAttr(textBlur, "logo")}>
<image href="${images.logo}" x="${944 - LOGO_W}" y="412" width="${LOGO_W}" height="${round(LOGO_H)}" preserveAspectRatio="none"/>
</g>`);

      if (!modelLines.has(frame)) modelLines.set(frame, modelLineAt(frame));
      const modelLine = modelLines.get(frame);
      let specX = 64;
      const specBaseline = specTop + baselineOffset(28);
      const specParts = specItems.map((item, index) => {
        let piece = "";
        if (index > 0) {
          specX += 14;
          piece += `<circle cx="${round(specX + 3)}" cy="${round(specTop + (28 * NORMAL_LINE_HEIGHT) / 2)}" r="3" fill="${RED}"/>`;
          specX += 6 + 14;
        }
        piece += pathElement(item, { x: specX, baseline: specBaseline, fill: "rgba(245,245,243,0.66)" });
        specX += item.width;
        return piece;
      });
      parts.push(`<g opacity="${textOpacity}" transform="translate(0 ${round(-70 * out)})"${blurAttr(textBlur, "model")}>
<rect x="64" y="${round(352 + (kickerRowH - 5) / 2)}" width="40" height="5" fill="${RED}"/>
${pathElement(kickerLine, { x: 120, baseline: 352 + baselineOffset(28), fill: KICKER_FILL })}
${pathElement(modelLine, { x: 64, baseline: modelTop + baselineOffset(modelSize, 0.9), fill: WHITE })}
${pathElement(derivLine, { x: 64, baseline: derivTop + baselineOffset(34), fill: "rgba(245,245,243,0.86)" })}
${specParts.join("")}
</g>`);

      const monthlyBaseline = priceRowTop + baselineOffset(150, 0.84);
      const initialBaseline = initialNumberTop + baselineOffset(84, 0.9);
      parts.push(`<g opacity="${textOpacity}" transform="translate(0 ${round(90 * out)})"${blurAttr(textBlur, "price")}>
${pathElement(monthlyKicker, { x: 64, baseline: PRICE_TOP + baselineOffset(24), fill: KICKER_FILL })}
<g transform="translate(64 ${round(monthlyBottom)}) scale(${round(punch, 5)}) translate(-64 ${round(-monthlyBottom)})">${pathElement(monthlyLine, { x: 64, baseline: monthlyBaseline, fill: WHITE })}</g>
${pathElement(plusVat50, { x: vatSideX, baseline: vatSideTop + baselineOffset(50, 0.9), fill: RED })}
${pathElement(perMonth, { x: vatSideX, baseline: vatSideTop + 45 + 6 + baselineOffset(28), fill: "rgba(245,245,243,0.82)" })}
${rule > 0.001 ? `<rect x="64" y="${round(monthlyBottom + 10)}" width="${round(470 * rule)}" height="5" fill="url(#rule)"/>` : ""}
<rect x="${round(initialColLeft)}" y="${round(initialTop)}" width="2" height="${round(initialColH)}" fill="#fff" fill-opacity="0.14"/>
${pathElement(initialKicker, { x: initialX, baseline: initialTop + baselineOffset(24), fill: KICKER_FILL })}
<g transform="translate(${round(initialX)} ${round(initialNumberBottom)}) scale(${round(initialPunch, 5)}) translate(${round(-initialX)} ${round(-initialNumberBottom)})">${pathElement(initialLine, { x: initialX, baseline: initialBaseline, fill: WHITE })}</g>
${pathElement(plusVat40, { x: initialX, baseline: initialVatTop + baselineOffset(40, 0.9), fill: RED })}
${pathElement(disclaimer1, { x: 64, baseline: disclaimerTop + baselineOffset(24, 1.33), fill: "rgba(245,245,243,0.72)" })}
${pathElement(disclaimer2, { x: 64, baseline: disclaimerTop + 24 * 1.33 + baselineOffset(24, 1.33), fill: "rgba(245,245,243,0.72)" })}
${pathElement(smallPrint, { x: 64, baseline: smallPrintTop + baselineOffset(20, 1.3), fill: "rgba(245,245,243,0.5)" })}
</g>`);
    }

    // the master's first frame, revealed top-down underneath the match-cut
    if (frame >= T.hookFade[0]) {
      if (frame >= T.pure || hook >= 1) {
        parts.push(`<image href="${images.hook}" x="0" y="0" width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}" preserveAspectRatio="none"/>`);
      } else {
        const y1 = (hook * 1.3 - 0.3) * INTRO_HEIGHT;
        const y2 = hook * 1.3 * INTRO_HEIGHT;
        parts.push(`<defs><linearGradient id="wipe" gradientUnits="userSpaceOnUse" x1="0" y1="${round(y1)}" x2="0" y2="${round(y2)}"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient><mask id="hookMask" maskUnits="userSpaceOnUse" x="0" y="0" width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}"><rect width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}" fill="url(#wipe)"/></mask></defs>
<image href="${images.hook}" x="0" y="0" width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}" preserveAspectRatio="none" mask="url(#hookMask)"/>`);
      }
    }

    // match-cut layers: identical to the master's headline and slab once they land
    if (frame < T.pure) {
      if (headIn > 0) {
        parts.push(`<g opacity="${round(headIn)}" transform="translate(0 ${round((1 - headIn) * 46)})"${blurAttr(headBlur, "headline")}>${pathElement(headline, { x: 64, baseline: HOOK_HEADLINE_TOP + baselineOffset(148, 0.9), fill: WHITE })}</g>`);
      }
      const ox = slabLeft;
      const oy = slabTop + slabH / 2;
      const dy = (SLAB_INTRO.top - HOOK_SLAB_TOP) * (1 - m);
      parts.push(`<g transform="translate(${round(ox)} ${round(oy)}) translate(0 ${round(dy)}) scale(${round(slabScale, 5)}) rotate(-2) translate(${round(-ox)} ${round(-oy)})">
<image href="${images.slabShadow.href}" x="${round(slabLeft - images.slabShadow.pad)}" y="${round(slabTop + 24 - images.slabShadow.pad)}" width="${round(slabW + images.slabShadow.pad * 2)}" height="${round(slabH + images.slabShadow.pad * 2)}" preserveAspectRatio="none"/>
<rect x="${round(slabLeft)}" y="${round(slabTop)}" width="${round(slabW)}" height="${round(slabH)}" fill="${RED}"/>
${pathElement(slabText, { x: slabLeft + slabPadX, baseline: slabTop + slabPadTop + baselineOffset(104, 1), fill: WHITE })}
${sweep({ frame, at: 4, dur: 22, gradient: "sw45", width: 160, left: slabLeft, top: slabTop, w: slabW, h: slabH, clip: "slabClip" })}
</g>`);
      const tickOpacity = 1 - ramp(frame, T.exit, T.exit + 8);
      if (tickOpacity > 0) {
        parts.push(`<g opacity="${round(tickOpacity)}" transform="translate(${round(tickLeft)} ${tickTop}) scale(3.5)"><circle cx="12" cy="12" r="11" fill="${WHITE}"/><path d="M6.5 12.5l3.6 3.6 7.4-8" fill="none" stroke="${RED}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></g>`);
      }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}" viewBox="0 0 ${INTRO_WIDTH} ${INTRO_HEIGHT}"><defs>${defs}${[...filters.values()].join("")}</defs>${parts.join("\n")}</svg>`;
  }

  /** Opacity of the template's film grain on this frame (0.06, fading out with the hook). */
  function grainOpacityAt(frame) {
    if (frame >= T.pure) return 0;
    return 0.06 * (1 - ramp(frame, T.hookFade[0], T.hookFade[1], easeInOut));
  }

  return {
    frames: INTRO_FRAMES,
    fps: INTRO_FPS,
    width: INTRO_WIDTH,
    height: INTRO_HEIGHT,
    photoBox: { ...box, left: boxLeft, top: boxTop },
    slab: { width: slabW, height: slabH },
    svgAt,
    grainOpacityAt,
  };
}

/** Soft shadow images, made once per Reel (blur is the costly part, so it is not redone per frame). */
export function shadowSvgs({ photoBox, slab }) {
  const photoPad = 140;
  const slabPad = 100;
  return {
    photo: {
      pad: photoPad,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(photoBox.width + photoPad * 2)}" height="${Math.ceil(photoBox.height + photoPad * 2)}"><defs><filter id="s" filterUnits="userSpaceOnUse" x="0" y="0" width="${Math.ceil(photoBox.width + photoPad * 2)}" height="${Math.ceil(photoBox.height + photoPad * 2)}"><feGaussianBlur stdDeviation="45"/></filter></defs><rect x="${photoPad}" y="${photoPad}" width="${round(photoBox.width)}" height="${round(photoBox.height)}" fill="#000" fill-opacity="0.65" filter="url(#s)"/></svg>`,
    },
    slab: {
      pad: slabPad,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(slab.width + slabPad * 2)}" height="${Math.ceil(slab.height + slabPad * 2)}"><defs><filter id="s" filterUnits="userSpaceOnUse" x="0" y="0" width="${Math.ceil(slab.width + slabPad * 2)}" height="${Math.ceil(slab.height + slabPad * 2)}"><feGaussianBlur stdDeviation="30"/></filter></defs><rect x="${slabPad}" y="${slabPad}" width="${round(slab.width)}" height="${round(slab.height)}" fill="${RED}" fill-opacity="0.35" filter="url(#s)"/></svg>`,
    },
  };
}

/** Film grain tile for frame seed 0–5 (fractal noise, desaturated), as in the template. */
export function grainSvg(seed) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}"><filter id="g" x="0" y="0" width="1" height="1"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="${seed}" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="${INTRO_WIDTH}" height="${INTRO_HEIGHT}" filter="url(#g)"/></svg>`;
}

export const _internal = { rgba, T };
