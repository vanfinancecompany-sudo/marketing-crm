// Primary photograph for a Rent2Buy Premium Reel.
//
// The first photograph on every Rent2Buy listing is the main advertising image: a professionally
// framed shot of the van with the "Rent2Buy | NO CREDIT CHECK" strip laid over its lower edge (a
// PNG "listing hero"). That strip covers part of the photograph (the logo's "2" rises into it), so
// trimming it off cannot be proven safe for every van. Instead the engine finds the clean original
// the hero was made from: the hero is a crop of one of the van's own gallery JPEGs, so its unbranded
// upper part is matched against the gallery (normalised cross-correlation over position and scale,
// on small greyscale copies). The matched original is then shown whole (contain fit, original
// aspect ratio), so nothing of the vehicle is cropped or stretched.
//
// If no gallery photograph matches with confidence, the primary is flagged for review. The engine
// never quietly falls back to the second gallery photograph.
import { spawn } from "node:child_process";

export const MATCH_MIN_SCORE = 0.8;
export const MATCH_MIN_MARGIN = 0.06;
const HERO_UNBRANDED_FRACTION = 0.8; // the strip and logo sit in the bottom ~16% of the hero
const GALLERY_WIDTH = 64;
const MAX_GALLERY_CANDIDATES = 48;
const SCALES = Array.from({ length: 21 }, (_, i) => 0.5 + i * 0.025);

/** Greyscale pixels of an image buffer at a given width (height keeps the aspect ratio). */
export function decodeGray(ffmpegPath, buffer, { width, cropTopFraction = 1 }) {
  return new Promise((resolve, reject) => {
    const filters = [];
    if (cropTopFraction < 1) filters.push(`crop=iw:trunc(ih*${cropTopFraction}/2)*2:0:0`);
    filters.push(`scale=${width}:-2:flags=area`, "format=gray");
    const child = spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vf", filters.join(","), "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
    const out = [];
    let err = "";
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      const pixels = Buffer.concat(out);
      if (code !== 0 || !pixels.length || pixels.length % width) return reject(new Error(`Image decode failed: ${err.trim().slice(0, 200)}`));
      resolve({ width, height: pixels.length / width, pixels });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(buffer);
  });
}

function resample(image, width, height) {
  const out = new Float64Array(width * height);
  const sx = image.width / width;
  const sy = image.height / height;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let sum = 0;
      for (let yy = y0; yy < y1; yy += 1) for (let xx = x0; xx < x1; xx += 1) sum += image.pixels[yy * image.width + xx];
      out[y * width + x] = sum / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

/** Best normalised cross-correlation of the hero's unbranded area anywhere in a gallery photograph. */
export function matchScore(hero, gallery) {
  const g = gallery.pixels;
  const gw = gallery.width;
  const gh = gallery.height;
  let best = { score: -1, scale: 0, x: 0, y: 0 };
  for (const scale of SCALES) {
    const tw = Math.round(gw * scale);
    const th = Math.round((tw * hero.height) / hero.width);
    if (tw < 8 || th < 8 || tw > gw || th > gh) continue;
    const t = resample(hero, tw, th);
    const n = tw * th;
    let tMean = 0;
    for (let i = 0; i < n; i += 1) tMean += t[i];
    tMean /= n;
    let tVar = 0;
    for (let i = 0; i < n; i += 1) { t[i] -= tMean; tVar += t[i] * t[i]; }
    if (tVar === 0) continue;
    for (let oy = 0; oy + th <= gh; oy += 1) {
      for (let ox = 0; ox + tw <= gw; ox += 1) {
        let sum = 0;
        let sumSq = 0;
        let cross = 0;
        for (let y = 0; y < th; y += 1) {
          const row = (oy + y) * gw + ox;
          const trow = y * tw;
          for (let x = 0; x < tw; x += 1) {
            const v = g[row + x];
            sum += v;
            sumSq += v * v;
            cross += v * t[trow + x];
          }
        }
        const gVar = sumSq - (sum * sum) / n;
        if (gVar <= 0) continue;
        const score = cross / Math.sqrt(gVar * tVar);
        if (score > best.score) best = { score, scale, x: ox, y: oy };
      }
    }
  }
  return best;
}

/**
 * Chooses the Reel's photograph: the first listing photograph itself when it is clean, otherwise
 * the clean original of the branded listing hero. Returns { status: "resolved", photo, method, … }
 * or { status: "needs_review", reason }.
 */
export async function resolvePrimaryPhoto(photos, { fetchBuffer, ffmpegPath, originals = [] }) {
  const list = Array.isArray(photos) ? photos : [];
  const first = list[0];
  if (!first) return { status: "needs_review", reason: "The listing has no photographs." };
  if (first.kind === "gallery") return { status: "resolved", method: "first_photo_clean", photo: first, heroId: null };

  // The van's website gallery first, then DealerKit originals that never reached the gallery
  // (for example the photograph the banner was made from, excluded from the gallery itself).
  const seen = new Set();
  const gallery = [...list.filter((photo) => photo.kind === "gallery"), ...(Array.isArray(originals) ? originals : [])]
    .filter((photo) => photo?.id && !seen.has(photo.id) && seen.add(photo.id))
    .slice(0, MAX_GALLERY_CANDIDATES);
  if (!gallery.length) return { status: "needs_review", reason: "The main listing photograph carries the Rent2Buy banner and the gallery has no clean photographs to recover it from.", heroId: first.id };

  const hero = await decodeGray(ffmpegPath, await fetchBuffer(first.url), { width: 128, cropTopFraction: HERO_UNBRANDED_FRACTION });
  const scored = [];
  for (let i = 0; i < gallery.length; i += 6) {
    scored.push(...await Promise.all(gallery.slice(i, i + 6).map(async (photo) => {
      try {
        const image = await decodeGray(ffmpegPath, await fetchBuffer(photo.url), { width: GALLERY_WIDTH });
        return { photo, ...matchScore(hero, image) };
      } catch (error) {
        return { photo, score: -1, error: error?.message || "decode failed" };
      }
    })));
  }
  scored.sort((a, b) => b.score - a.score);
  const [top, second] = scored;
  const margin = top.score - (second?.score ?? -1);
  const evidence = { heroId: first.id, score: Number(top.score.toFixed(3)), margin: Number(margin.toFixed(3)), candidates: scored.length };
  if (top.score >= MATCH_MIN_SCORE && margin >= MATCH_MIN_MARGIN) {
    return { status: "resolved", method: "clean_original_of_listing_hero", photo: top.photo, ...evidence };
  }
  return {
    status: "needs_review",
    reason: "The clean original of the main listing photograph could not be identified with confidence. Choose the photograph manually or supply the clean original.",
    ...evidence,
  };
}

/**
 * Every DealerKit photograph imported to Wix for this van, including ones excluded from the
 * website gallery, the reviewed primary first. Read-only; used only as match candidates.
 */
export async function loadDealerKitOriginals(supabase, registration) {
  const reviews = await supabase.from("dealerkit_review_decisions").select("registration,supplier_stock_id,primary_image_id").eq("registration", registration).limit(5);
  if (reviews.error) throw new Error(`DealerKit review read failed: ${reviews.error.message || reviews.error}`);
  const stockIds = [...new Set((reviews.data || []).map((row) => String(row?.supplier_stock_id || "").trim()).filter(Boolean))];
  if (stockIds.length !== 1) return [];
  const primaryId = String(reviews.data.find((row) => String(row.supplier_stock_id).trim() === stockIds[0])?.primary_image_id || "");
  const media = await supabase.from("dealerkit_wix_imported_media").select("dealerkit_image_id,wix_url,operation_status").eq("supplier_stock_id", stockIds[0]).limit(500);
  if (media.error) throw new Error(`DealerKit media read failed: ${media.error.message || media.error}`);
  const out = [];
  const seen = new Set();
  for (const row of media.data || []) {
    if (["FAILED", "ERROR", "UNVERIFIED"].includes(String(row?.operation_status || "").toUpperCase())) continue;
    const match = String(row?.wix_url || "").match(/static\.wixstatic\.com\/media\/([A-Za-z0-9_]+~mv2\.(jpe?g|webp))/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    out.push({
      id: match[1],
      url: `https://static.wixstatic.com/media/${match[1]}`,
      thumb: `https://static.wixstatic.com/media/${match[1]}/v1/fit/w_320,h_240,q_80/${match[1]}`,
      kind: "gallery",
      source: "dealerkit_original",
      primary: String(row.dealerkit_image_id) === primaryId,
    });
  }
  return out.sort((a, b) => Number(b.primary) - Number(a.primary));
}
