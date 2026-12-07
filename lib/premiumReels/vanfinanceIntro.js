// ════════════════════════════════════════════════════════════════════════════════════════
//  Premium Reels — Van Finance Company opening, template vanfinance-v1 (1080×1920, 25 fps, 150 frames)
// ════════════════════════════════════════════════════════════════════════════════════════
//  A server-side port of the approved Remotion opening (rent2buy-video-studio, src/reels/vfc/VfcReel.tsx,
//  sample 2, approved by the owner 7 Dec 2026). Every frame is drawn as SVG and rasterised with resvg.
//
//  The card: DEPOSITS FROM £99 over a tilted red FREE UK DELIVERY slab, the FIRST listing photograph exactly
//  as the website shows it (banner included), the vehicle, the retail price with its VAT treatment and the
//  site's monthly finance figure, with the representative APR and the van page's own example in the small
//  print. The last frames show the master's first frame (assets/premium-reels/vanfinance-v1/master-frame0.png)
//  so the joined Reel plays as one take.
//
//  PERMANENT RULE (owner, 7 Dec 2026): the photograph is always shown whole. Contain fit only: no crop,
//  stretch, mask or artificial extension; the slow push never reaches the frame edge.
// ════════════════════════════════════════════════════════════════════════════════════════
import { easeIn, easeInOut, easeOut, lerpClampRight, ramp } from "./motion.js";
import { baselineOffset, layoutLine, layoutLineFitted, NORMAL_LINE_HEIGHT, pathElement, round } from "./text.js";

export const VFC_INTRO_WIDTH = 1080;
export const VFC_INTRO_HEIGHT = 1920;
export const VFC_INTRO_FPS = 25;
export const VFC_INTRO_FRAMES = 150;

const RED = "#d81e36";
const WHITE = "#f5f5f3";
const INK = "#050506";

// ── geometry (identical to the approved template) ──
const PHOTO = { top: 524, width: 940, height: 705 };
export const VFC_MAX_PUSH = 1.03;
const LEFT = 64;
const WIDTH = 952;
const USP = { top: 288, size: 94 };
const T = { pop: 15, priceAt: 64, exit: 118, wipe: [122, 144], pure: 144 };

/** Largest box of the photo's own aspect ratio inside the photo slot. Never crops. */
export function fitVfcPhoto(aspect) {
  const safe = Number.isFinite(aspect) && aspect > 0 ? aspect : 4 / 3;
  const width = Math.min(PHOTO.width, PHOTO.height * safe);
  return { width, height: width / safe };
}

const caps = (size, weight = 800) => ({ weight, size, uppercase: true, letterSpacingEm: -0.02 });
const display = (size) => ({ weight: 800, size, letterSpacingEm: -0.025 });
const kicker = { weight: 600, size: 24, uppercase: true, letterSpacingEm: 0.28 };
const KICKER_FILL = "rgba(245,245,243,0.72)";

/**
 * vehicle: { make, model, derivative, year, mileage, transmission, fuel, retail, vat ("plus"|"none"),
 *            monthly, example: { termMonths, deposit, totalPayable } }
 * copy:    { apr, smallPrintTail } (template copy, never free text)
 * images:  { photo: {href, aspect}, hook, photoShadow, slabShadow }
 */
export function createVanFinanceIntro({ vehicle, copy, images }) {
  const v = vehicle;
  const box = fitVfcPhoto(images.photo.aspect);
  const boxLeft = VFC_INTRO_WIDTH / 2 - box.width / 2;
  const boxTop = PHOTO.top + PHOTO.height / 2 - box.height / 2;
  const boxCx = VFC_INTRO_WIDTH / 2;
  const boxCy = PHOTO.top + PHOTO.height / 2;

  // ── wordmark (left 64, top 200, width 330) ──
  const wmSize = 330 / 9.35;
  const wmVan = layoutLine("VAN FINANCE ", { weight: 800, size: wmSize, letterSpacingEm: -0.035 });
  const wmCo = layoutLine("COMPANY", { weight: 800, size: wmSize, letterSpacingEm: -0.035 });
  const wmTag = layoutLine("ESTABLISHED SINCE 2001", { weight: 600, size: wmSize * 0.3, letterSpacingEm: 0.34 });
  const wmTop = 200;
  const tagTop = wmTop + wmSize + wmSize * 0.28;

  // ── USPs: DEPOSITS FROM £99 over the FREE UK DELIVERY slab ──
  const headA = layoutLine("Deposits from ", caps(USP.size));
  const head99 = layoutLine("£99", caps(USP.size));
  const headBase = USP.top + baselineOffset(USP.size, 0.92);
  const slabSize = USP.size * 0.78;
  const slabText = layoutLine("Free UK delivery", caps(slabSize));
  const slabPad = { top: USP.size * 0.1, x: USP.size * 0.24, bottom: USP.size * 0.05 };
  const slabLeft = LEFT;
  const slabTop = USP.top + USP.size * 0.92 + USP.size * 0.26;
  const slabW = slabText.width + slabPad.x * 2;
  const slabH = slabPad.top + slabSize + slabPad.bottom;

  // ── vehicle and prices, under the photograph ──
  const blockTop = PHOTO.top + PHOTO.height + 24;
  const modelSize = Math.min(64, Math.round((64 * 20) / Math.max(20, `${v.make}${v.model}`.length)));
  const modelLine = layoutLineFitted(`${v.make} ${v.model}`, display(modelSize), WIDTH - 54);
  const modelBase = blockTop + baselineOffset(modelSize, 0.9);
  const derivTop = blockTop + modelSize * 0.9 + 6;
  const derivLine = layoutLineFitted(v.derivative, { weight: 600, size: 28 }, WIDTH);
  const specTop = derivTop + 28 * NORMAL_LINE_HEIGHT + 6;
  const specItems = [v.year, v.mileage, v.transmission, v.fuel].filter(Boolean).map((item) => layoutLine(item, { weight: 600, size: 27 }));
  const barTop = specTop + 27 * NORMAL_LINE_HEIGHT + 18;
  const rowTop = barTop + 1 + 16;
  const retailKicker = layoutLine("Retail price", kicker);
  const financeKicker = layoutLine("Finance from", kicker);
  const retailLine = layoutLine(v.retail, { ...display(70), tabular: true });
  const vatLine = layoutLine(v.vat === "plus" ? "+ VAT" : "No VAT", display(34));
  const monthlyLine = layoutLine(v.monthly, { ...display(96), tabular: true });
  const perMonth = layoutLine("/mo", display(38));
  const kickerH = 24 * NORMAL_LINE_HEIGHT;
  const leftH = kickerH + 10 + 70 * 0.9;
  const rightH = kickerH + 10 + 96 * 0.9;
  const rowH = Math.max(leftH, rightH);
  const rowBottom = rowTop + rowH; // both columns align to the bottom (flex-end)
  const retailBase = rowBottom - 70 * 0.9 + baselineOffset(70, 0.9);
  const retailKickerTop = rowBottom - leftH;
  const monthlyBase = rowBottom - 96 * 0.9 + baselineOffset(96, 0.9);
  const financeKickerTop = rowBottom - rightH;
  const rightEdge = LEFT + WIDTH;
  const monthlyX = rightEdge - perMonth.width - 8 - monthlyLine.width;
  // the divider sits midway in the space between the two columns (flex space-between)
  const leftW = Math.max(retailKicker.width, retailLine.width + 12 + vatLine.width);
  const rightW = Math.max(financeKicker.width, monthlyLine.width + 8 + perMonth.width);
  const dividerX = LEFT + leftW + (WIDTH - leftW - rightW) / 2;
  const smallTop = rowBottom + 14;
  const small1 = layoutLineFitted(`${copy.apr} Example: HP over ${v.example.termMonths} months, ${v.example.deposit} deposit, total payable ${v.example.totalPayable}.`, { weight: 600, size: 20 }, WIDTH);
  const small2 = layoutLineFitted(copy.smallPrintTail, { weight: 600, size: 20 }, WIDTH);

  const defs = `
<radialGradient id="stageRed" gradientUnits="userSpaceOnUse" cx="540" cy="1344" r="756" gradientTransform="translate(540 1344) scale(1 ${round(268.8 / 756, 6)}) translate(-540 -1344)"><stop offset="0" stop-color="${RED}" stop-opacity="0.2"/><stop offset="0.5" stop-color="${RED}" stop-opacity="0.05"/><stop offset="0.8" stop-color="${RED}" stop-opacity="0"/></radialGradient>
<radialGradient id="vignette" gradientUnits="userSpaceOnUse" cx="540" cy="960" r="1080" gradientTransform="translate(540 960) scale(1 ${round(1536 / 1080, 6)}) translate(-540 -960)"><stop offset="0.55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.65"/></radialGradient>
<linearGradient id="liv22" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${RED}" stop-opacity="0"/><stop offset="0.3" stop-color="${RED}" stop-opacity="0.22"/><stop offset="0.7" stop-color="${RED}" stop-opacity="0.22"/><stop offset="1" stop-color="${RED}" stop-opacity="0"/></linearGradient>
<linearGradient id="liv34" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${RED}" stop-opacity="0"/><stop offset="0.3" stop-color="${RED}" stop-opacity="0.34"/><stop offset="0.7" stop-color="${RED}" stop-opacity="0.34"/><stop offset="1" stop-color="${RED}" stop-opacity="0"/></linearGradient>
<linearGradient id="sw40" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.4"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="edgeGlow" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${RED}" stop-opacity="0"/><stop offset="0.5" stop-color="${RED}" stop-opacity="0.55"/><stop offset="1" stop-color="${RED}" stop-opacity="0"/></linearGradient>
<clipPath id="slabClip"><rect x="${round(slabLeft)}" y="${round(slabTop)}" width="${round(slabW)}" height="${round(slabH)}"/></clipPath>`;

  function stage(frame) {
    // the slow light: an ellipse 75 % × 40 % of the frame drifting ±6 % around the centre at y 44 %
    const cx = round(1080 * (0.5 + Math.sin(frame / 40) * 0.06), 2);
    return `<rect width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" fill="${INK}"/>
<defs><radialGradient id="stageLight" gradientUnits="userSpaceOnUse" cx="${cx}" cy="844.8" r="810" gradientTransform="translate(${cx} 844.8) scale(1 ${round(768 / 810, 6)}) translate(${-cx} -844.8)"><stop offset="0" stop-color="#1d1f23"/><stop offset="0.5" stop-color="#0e0f12"/><stop offset="1" stop-color="${INK}"/></radialGradient></defs>
<rect width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" fill="url(#stageLight)"/>
<rect width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" fill="url(#stageRed)"/>
<rect width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" fill="url(#vignette)"/>`;
  }

  function svgAt(frame) {
    const out = ramp(frame, T.exit, T.exit + 14, easeIn);
    const push = lerpClampRight(frame, 0, T.exit, 1, VFC_MAX_PUSH);
    const pop = Math.max(0, 1 - Math.abs(frame - T.pop) / 6);
    const pricePunch = 1 + 0.06 * Math.max(0, 1 - Math.abs(frame - T.priceAt) / 6);
    const wipe = ramp(frame, T.wipe[0], T.wipe[1], easeInOut);
    const parts = [stage(frame)];
    const op = round(1 - out);

    if (frame < T.pure && out < 1) {
      // ── upper group: wordmark and USPs ──
      const s99 = 1 + 0.07 * pop;
      const x99 = LEFT + headA.width;
      const oy99 = USP.top + USP.size * 0.92 * 0.8;
      const sweep = ramp(frame, 6, 26, easeInOut);
      let shine = "";
      if (sweep > 0 && sweep < 1) {
        const w = USP.size * 1.6;
        const x = slabLeft + slabW * (-0.3 + 1.6 * sweep);
        const y = slabTop - 0.6 * slabH;
        const h = slabH * 2.2;
        shine = `<g clip-path="url(#slabClip)"><rect x="${round(x)}" y="${round(y)}" width="${round(w)}" height="${round(h)}" fill="url(#sw40)" transform="rotate(18 ${round(x + w / 2)} ${round(y + h / 2)})"/></g>`;
      }
      const ox = slabLeft;
      const oyS = slabTop + slabH / 2;
      parts.push(`<g opacity="${op}" transform="translate(0 ${round(-90 * out)})">
${pathElement(wmVan, { x: LEFT, baseline: wmTop + baselineOffset(wmSize, 1), fill: WHITE })}
${pathElement(wmCo, { x: LEFT + wmVan.width, baseline: wmTop + baselineOffset(wmSize, 1), fill: RED })}
${pathElement(wmTag, { x: LEFT, baseline: tagTop + baselineOffset(wmSize * 0.3, 1), fill: "rgba(245,245,243,0.62)" })}
${pathElement(headA, { x: LEFT, baseline: headBase, fill: WHITE })}
<g transform="translate(${round(x99)} ${round(oy99)}) scale(${round(s99, 5)}) translate(${round(-x99)} ${round(-oy99)})">${pathElement(head99, { x: x99, baseline: headBase, fill: RED })}</g>
<g transform="translate(${round(ox)} ${round(oyS)}) rotate(-2) translate(${round(-ox)} ${round(-oyS)})">
<image href="${images.slabShadow.href}" x="${round(slabLeft - images.slabShadow.pad)}" y="${round(slabTop + 24 - images.slabShadow.pad)}" width="${round(slabW + images.slabShadow.pad * 2)}" height="${round(slabH + images.slabShadow.pad * 2)}" preserveAspectRatio="none"/>
<rect x="${round(slabLeft)}" y="${round(slabTop)}" width="${round(slabW)}" height="${round(slabH)}" fill="${RED}"/>
${pathElement(slabText, { x: slabLeft + slabPad.x, baseline: slabTop + slabPad.top + baselineOffset(slabSize, 1), fill: WHITE })}
${shine}
</g></g>`);

      // ── the photograph: whole, contain-fitted, slow push on the whole box ──
      parts.push(`<g opacity="${op}" transform="translate(0 ${round(110 * out)})"><g transform="translate(${boxCx} ${boxCy}) scale(${round(push, 5)}) translate(${-boxCx} ${-boxCy})">
<image href="${images.photoShadow.href}" x="${round(boxLeft - images.photoShadow.pad)}" y="${round(boxTop + 44 - images.photoShadow.pad)}" width="${round(box.width + images.photoShadow.pad * 2)}" height="${round(box.height + images.photoShadow.pad * 2)}" preserveAspectRatio="none"/>
<rect x="${round(boxLeft - 0.5)}" y="${round(boxTop - 0.5)}" width="${round(box.width + 1)}" height="${round(box.height + 1)}" fill="none" stroke="#fff" stroke-opacity="0.1" stroke-width="1"/>
<rect x="${round(boxLeft)}" y="${round(boxTop)}" width="${round(box.width)}" height="${round(box.height)}" fill="#0a0a0b"/>
<image href="${images.photo.href}" x="${round(boxLeft)}" y="${round(boxTop)}" width="${round(box.width)}" height="${round(box.height)}" preserveAspectRatio="xMidYMid meet" image-rendering="optimizeQuality"/>
</g></g>`);

      // ── vehicle, prices and small print ──
      let specX = LEFT;
      const specBase = specTop + baselineOffset(27);
      const specParts = specItems.map((item, index) => {
        let piece = "";
        if (index > 0) {
          specX += 14;
          piece += `<circle cx="${round(specX + 3.5)}" cy="${round(specTop + (27 * NORMAL_LINE_HEIGHT) / 2)}" r="3.5" fill="${RED}"/>`;
          specX += 7 + 14;
        }
        piece += pathElement(item, { x: specX, baseline: specBase, fill: "rgba(245,245,243,0.68)" });
        specX += item.width;
        return piece;
      });
      const punchX = rightEdge;
      parts.push(`<g opacity="${op}" transform="translate(0 ${round(110 * out)})">
<rect x="${LEFT}" y="${round(blockTop + (modelSize * 0.9) / 2 - 2.5)}" width="40" height="5" fill="${RED}"/>
${pathElement(modelLine, { x: LEFT + 54, baseline: modelBase, fill: WHITE })}
${pathElement(derivLine, { x: LEFT, baseline: derivTop + baselineOffset(28), fill: "rgba(245,245,243,0.82)" })}
${specParts.join("")}
<rect x="${LEFT}" y="${round(barTop)}" width="${WIDTH}" height="1" fill="#fff" fill-opacity="0.14"/>
${pathElement(retailKicker, { x: LEFT, baseline: retailKickerTop + baselineOffset(24), fill: KICKER_FILL })}
${pathElement(retailLine, { x: LEFT, baseline: retailBase, fill: WHITE })}
${pathElement(vatLine, { x: LEFT + retailLine.width + 12, baseline: retailBase, fill: "rgba(245,245,243,0.78)" })}
<rect x="${round(dividerX)}" y="${round(rowTop)}" width="1" height="${round(rowH)}" fill="#fff" fill-opacity="0.14"/>
${pathElement(financeKicker, { x: rightEdge - financeKicker.width, baseline: financeKickerTop + baselineOffset(24), fill: KICKER_FILL })}
<g transform="translate(${round(punchX)} ${round(rowBottom)}) scale(${round(pricePunch, 5)}) translate(${round(-punchX)} ${round(-rowBottom)})">
${pathElement(monthlyLine, { x: monthlyX, baseline: monthlyBase, fill: RED })}
${pathElement(perMonth, { x: rightEdge - perMonth.width, baseline: monthlyBase, fill: WHITE })}
</g>
${pathElement(small1, { x: LEFT, baseline: smallTop + baselineOffset(20, 1.32), fill: "rgba(245,245,243,0.62)" })}
${pathElement(small2, { x: LEFT, baseline: smallTop + 20 * 1.32 + baselineOffset(20, 1.32), fill: "rgba(245,245,243,0.62)" })}
</g>`);

      // ── the slim brand band ──
      const lx = -200 + ((frame * 2.2) % 400);
      parts.push(`<g opacity="${op}">
<rect x="${round(lx - 600)}" y="1752" width="2600" height="30" fill="url(#liv22)" transform="rotate(-4 ${round(lx - 600 + 1300)} 1767)"/>
<rect x="${round(lx - 500)}" y="1802" width="2600" height="7" fill="url(#liv34)" transform="rotate(-4 ${round(lx - 500 + 1300)} 1805.5)"/></g>`);
    }

    // ── the commercial's first frame, wiped up from the bottom behind a red edge ──
    if (frame >= T.wipe[0]) {
      if (frame >= T.pure || wipe >= 1) {
        parts.push(`<image href="${images.hook}" x="0" y="0" width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" preserveAspectRatio="none"/>`);
      } else {
        const edge = (1 - wipe) * VFC_INTRO_HEIGHT;
        parts.push(`<defs><clipPath id="wipeClip"><rect x="0" y="${round(edge)}" width="${VFC_INTRO_WIDTH}" height="${round(VFC_INTRO_HEIGHT - edge)}"/></clipPath></defs>
<image href="${images.hook}" x="0" y="0" width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" preserveAspectRatio="none" clip-path="url(#wipeClip)"/>`);
        if (wipe > 0) {
          parts.push(`<rect x="0" y="${round(edge - 45)}" width="${VFC_INTRO_WIDTH}" height="90" fill="url(#edgeGlow)"/>
<rect x="0" y="${round(edge - 5)}" width="${VFC_INTRO_WIDTH}" height="10" fill="${RED}"/>`);
        }
      }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${VFC_INTRO_WIDTH}" height="${VFC_INTRO_HEIGHT}" viewBox="0 0 ${VFC_INTRO_WIDTH} ${VFC_INTRO_HEIGHT}"><defs>${defs}</defs>${parts.join("\n")}</svg>`;
  }

  return {
    frames: VFC_INTRO_FRAMES,
    fps: VFC_INTRO_FPS,
    width: VFC_INTRO_WIDTH,
    height: VFC_INTRO_HEIGHT,
    photoBox: { ...box, left: boxLeft, top: boxTop },
    slab: { width: slabW, height: slabH },
    svgAt,
    grainOpacityAt: () => 0, // the VFC opening has no film grain
  };
}

/** Soft shadow images, made once per Reel. */
export function vfcShadowSvgs({ photoBox, slab }) {
  const photoPad = 150;
  const slabPad = 100;
  const pw = Math.ceil(photoBox.width + photoPad * 2);
  const ph = Math.ceil(photoBox.height + photoPad * 2);
  const sw = Math.ceil(slab.width + slabPad * 2);
  const sh = Math.ceil(slab.height + slabPad * 2);
  return {
    photo: {
      pad: photoPad,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${pw}" height="${ph}"><defs><filter id="s" filterUnits="userSpaceOnUse" x="0" y="0" width="${pw}" height="${ph}"><feGaussianBlur stdDeviation="50"/></filter></defs><rect x="${photoPad}" y="${photoPad}" width="${round(photoBox.width)}" height="${round(photoBox.height)}" fill="#000" fill-opacity="0.75" filter="url(#s)"/></svg>`,
    },
    slab: {
      pad: slabPad,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}"><defs><filter id="s" filterUnits="userSpaceOnUse" x="0" y="0" width="${sw}" height="${sh}"><feGaussianBlur stdDeviation="30"/></filter></defs><rect x="${slabPad}" y="${slabPad}" width="${round(slab.width)}" height="${round(slab.height)}" fill="${RED}" fill-opacity="0.32" filter="url(#s)"/></svg>`,
    },
  };
}

export const _internal = { T, PHOTO };
