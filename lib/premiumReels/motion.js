// Premium Reels: the easing family of the approved Remotion template (explainer/kit.ts), so the
// server-rendered opening moves exactly like the approved design.

function cubicBezier(x1, y1, x2, y2) {
  const ax = 3 * x1 - 3 * x2 + 1;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;
  const ay = 3 * y1 - 3 * y2 + 1;
  const by = 3 * y2 - 6 * y1;
  const cy = 3 * y1;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const slopeX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  const solve = (x) => {
    let t = x;
    for (let i = 0; i < 8; i += 1) {
      const error = sampleX(t) - x;
      if (Math.abs(error) < 1e-7) return t;
      const slope = slopeX(t);
      if (Math.abs(slope) < 1e-6) break;
      t -= error / slope;
    }
    let lo = 0;
    let hi = 1;
    t = x;
    while (lo < hi) {
      const value = sampleX(t);
      if (Math.abs(value - x) < 1e-7) return t;
      if (x > value) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
      if (hi - lo < 1e-9) break;
    }
    return t;
  };
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    return sampleY(solve(x));
  };
}

export const easeOut = cubicBezier(0.16, 1, 0.3, 1);
export const easeInOut = cubicBezier(0.65, 0, 0.35, 1);
export const easeIn = cubicBezier(0.7, 0, 0.84, 0);

/** 0 → 1 between two frames, clamped (Remotion's interpolate with clamp on both sides). */
export function ramp(frame, from, to, easing = easeInOut) {
  if (frame <= from) return 0;
  if (frame >= to) return 1;
  return easing((frame - from) / (to - from));
}

/** Linear interpolation clamped on the right only (as the template's camera push). */
export function lerpClampRight(frame, from, to, a, b) {
  const t = Math.min(1, (frame - from) / (to - from));
  return a + (b - a) * t;
}
