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

const VANFINANCE_PENDING = Object.freeze({
  id: null,
  brand: "vanfinance",
  version: null,
  layout: null, // added to layouts.js once the opening design is approved
  liveSource: null, // decided with the approved finance wording (which price fields, VAT treatment)
  status: "awaiting_creative",
  publishable: false,
  publishBlockers: Object.freeze([
    "The Van Finance Company creative template has not been designed or approved yet.",
    "Finance wording and the representative example must be supplied and approved before this template can be built.",
  ]),
  description: "Interface prepared. The Van Finance Company opening, master commercial and finance wording are still to be supplied and approved.",
  // What the template needs before it can be built (no creative or finance wording is invented here).
  requiredInputs: Object.freeze([
    "Approved Van Finance Company master commercial (pre-rendered, 1080×1920, 25 fps)",
    "Approved opening design (layout, typography and motion)",
    "Approved finance wording, including the representative example and any APR disclosure",
    "Approved price fields to show (for example cash price, deposit, monthly payment, term) and their VAT treatment",
    "Logo and brand colours for the opening",
  ]),
  // Fields the stock record already provides (facebook_adverts), for the future template.
  stockFields: Object.freeze(["registration", "title", "picture", "price", "vat", "salePrice", "vanDescription", "vanSpec", "weblink"]),
});

export const PREMIUM_REEL_BRANDS = Object.freeze({
  rent2buy: Object.freeze({ key: "rent2buy", label: "Rent2Buy Vans", current: RENT2BUY_V1, versions: Object.freeze({ "rent2buy-v1": RENT2BUY_V1 }) }),
  vanfinance: Object.freeze({ key: "vanfinance", label: "Van Finance Company", current: VANFINANCE_PENDING, versions: Object.freeze({}) }),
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
