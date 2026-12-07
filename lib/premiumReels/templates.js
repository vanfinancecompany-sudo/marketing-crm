// Premium Reels: brand templates. Each brand has its own versioned template: the opening design,
// the pre-rendered master commercial it joins, the brand's fixed wording and disclosures, and
// whether it may be published. Wording here is approved brand copy only; it is never free text.
//
// A template version is immutable once Reels have been made with it. To change the creative,
// add a new version (assets/premium-reels/<brand>-v<N>/) and point `current` at it; history rows
// keep the version they were made with.
import path from "node:path";
import { PREMIUM_REEL_ASSET_DIR } from "./text.js";

export const PREMIUM_REEL_SOURCE = "premium_reel_engine";
export const PREMIUM_REEL_ACTIVITY_TYPES = Object.freeze({
  rent2buy: "rent2buy_premium_reel",
  vanfinance: "van_finance_premium_reel",
});

const RENT2BUY_V1 = Object.freeze({
  id: "rent2buy-v1",
  brand: "rent2buy",
  version: "1.0.0",
  layout: "rent2buy-v1", // opening design in layouts.js
  liveSource: "rent2buy-website", // authoritative stock and prices, checked before and after rendering
  approvedOn: "2026-12-07",
  status: "internal_review",
  // Publishing stays off for every template during development and internal testing.
  publishable: false,
  publishBlockers: Object.freeze([
    "The master commercial's purchase-option wording (\"£99 + VAT purchase option\" and \"Final payment just £99 + VAT\") must be confirmed against the Rent2Buy contract before any public use.",
    "Premium Reel publishing is disabled during development and internal testing.",
  ]),
  description: "5 s vehicle opening (NO CREDIT CHECK, the van, model, monthly and initial rental + VAT) joined to the approved 36 s Jasmine commercial.",
  fps: 25,
  width: 1080,
  height: 1920,
  introFrames: 125,
  masterFrames: 900,
  totalFrames: 1025,
  durationSeconds: 41,
  copy: Object.freeze({
    mileageBasis: "1,000 miles/month",
    smallPrint: "Subject to affordability and eligibility.",
    vatRate: 0.2,
    pricesAre: "ex_vat",
  }),
  photoRule: "Contain fit only: the whole photograph is always shown. No crop, stretch, mask or artificial extension.",
  assets: Object.freeze({
    dir: path.join(PREMIUM_REEL_ASSET_DIR, "rent2buy-v1"),
    hook: "master-frame0.png",
    logo: "logo.png",
    masterVideo: "master-video.mp4",
    masterAudio: "master-audio.flac",
    introAudio: "intro-audio.flac",
  }),
  minimumPhotoWidth: 1000,
});

const VANFINANCE_V1 = Object.freeze({
  id: "vanfinance-v1",
  brand: "vanfinance",
  version: "1.0.0",
  layout: "vanfinance-v1", // opening design in layouts.js (vanfinanceIntro.js)
  liveSource: "vanfinance-website", // www.vanfinancecompany.co.uk, checked before and after rendering
  approvedOn: "2026-12-07",
  status: "internal_review",
  publishable: false,
  publishBlockers: Object.freeze([
    "The representative APR (9.9%) and whether a full representative example must accompany the monthly figure must be confirmed before any public use.",
    "Premium Reel publishing is disabled until the owner records the Van Finance Company activation approval.",
  ]),
  description: "6 s vehicle opening (DEPOSITS FROM £99, FREE UK DELIVERY, the van's first listing photograph, retail price with VAT treatment and Finance from) joined to the approved 43 s Jasmine commercial.",
  fps: 25,
  width: 1080,
  height: 1920,
  introFrames: 150,
  masterFrames: 1075,
  totalFrames: 1225,
  durationSeconds: 49,
  // Owner-approved wording (VFC commercial, 6 Dec 2026). The example figures come from each van page.
  copy: Object.freeze({
    apr: "9.9% Representative APR.",
    smallPrintTail: "Deposits from £99 and finance subject to status and lender criteria. Credit broker, not a lender.",
  }),
  photoRule: "Contain fit only: the whole photograph is always shown. No crop, stretch, mask or artificial extension.",
  assets: Object.freeze({
    dir: path.join(PREMIUM_REEL_ASSET_DIR, "vanfinance-v1"),
    hook: "master-frame0.png",
    logo: null, // the wordmark is set in type
    masterVideo: "master-video.mp4",
    masterAudio: "master-audio.flac",
    introAudio: "intro-audio.flac",
  }),
  minimumPhotoWidth: 1000,
});

export const PREMIUM_REEL_BRANDS = Object.freeze({
  rent2buy: Object.freeze({ key: "rent2buy", label: "Rent2Buy Vans", current: RENT2BUY_V1, versions: Object.freeze({ "rent2buy-v1": RENT2BUY_V1 }) }),
  vanfinance: Object.freeze({ key: "vanfinance", label: "Van Finance Company", current: VANFINANCE_V1, versions: Object.freeze({ "vanfinance-v1": VANFINANCE_V1 }) }),
});

export function brandTemplate(brand) {
  const entry = PREMIUM_REEL_BRANDS[brand];
  if (!entry) throw Object.assign(new Error(`Unknown brand "${brand}".`), { status: 400 });
  return entry;
}

export function renderableTemplate(brand) {
  const entry = brandTemplate(brand);
  if (!entry.current?.id) {
    throw Object.assign(new Error(`${entry.label} premium template is not available yet: ${entry.current.publishBlockers[0]}`), { status: 409, code: "template_not_ready" });
  }
  return entry.current;
}

export function templateAssetPath(template, key) {
  return path.join(template.assets.dir, template.assets[key]);
}

/** Public summary of the brand templates for the workspace (no file paths). */
export function templateSummaries() {
  return Object.values(PREMIUM_REEL_BRANDS).map((entry) => {
    const t = entry.current;
    return {
      brand: entry.key,
      label: entry.label,
      templateId: t.id,
      version: t.version,
      status: t.status,
      ready: Boolean(t.id),
      publishable: Boolean(t.publishable),
      publishBlockers: t.publishBlockers,
      description: t.description,
      durationSeconds: t.durationSeconds || null,
      copy: t.copy || null,
      photoRule: t.photoRule || null,
      requiredInputs: t.requiredInputs || [],
      versions: Object.keys(entry.versions),
    };
  });
}
