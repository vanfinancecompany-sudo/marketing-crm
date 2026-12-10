// Canonical SEO Ranking Centre property, device, and cost-control configuration.
// Never combine overlapping URL-prefix and domain properties.

export const SEO_SITES = Object.freeze({
  vanfinance: Object.freeze({
    siteId: 1,
    key: "vanfinance",
    label: "Van Finance Company",
    shortLabel: "Van Finance",
    gscProperty: "https://www.vanfinancecompany.co.uk/",
    propertyType: "url_prefix",
    canonicalOrigin: "https://www.vanfinancecompany.co.uk",
    hostname: "vanfinancecompany.co.uk",
    countryCode: "gbr",
  }),
  rent2buy: Object.freeze({
    siteId: 2,
    key: "rent2buy",
    label: "Rent2Buy Vans",
    shortLabel: "Rent2Buy",
    gscProperty: "sc-domain:rent2buyvans.co.uk",
    propertyType: "domain",
    canonicalOrigin: "https://www.rent2buyvans.co.uk",
    hostname: "rent2buyvans.co.uk",
    countryCode: "gbr",
  }),
});

export const SEO_SITE_LIST = Object.freeze([SEO_SITES.vanfinance, SEO_SITES.rent2buy]);

export const DEVICE_CODES = Object.freeze({
  all: 0,
  desktop: 1,
  mobile: 2,
  tablet: 3,
});

export const DEVICE_LABELS = Object.freeze({
  0: "All devices",
  1: "Desktop",
  2: "Mobile",
  3: "Tablet",
  all: "All devices",
  desktop: "Desktop",
  mobile: "Mobile",
  tablet: "Tablet",
});

export const GSC_DEVICE_TO_CODE = Object.freeze({
  DESKTOP: 1,
  MOBILE: 2,
  TABLET: 3,
});

export const DEFAULT_COUNTRY_CODE = "gbr";
export const RECHECK_DAYS = 7;
export const MAX_BACKFILL_DAYS = 485; // ~16 months (GSC API maximum window)
export const DEFAULT_DEVICE_QUERY_RETENTION_DAYS = 90;
export const DEFAULT_QUERY_PAGE_RETENTION_DAYS = 90;
export const DEFAULT_STORAGE_BUDGET_MB = 150;
export const MANUAL_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
export const SYNC_LEASE_MS = 6 * 60 * 1000;
export const SEO_SYNC_CRON_SCHEDULE = "0 6 * * *"; // Daily at 06:00 UTC (06:00 GMT / 07:00 BST)

export const MOVEMENT_SIGNIFICANCE_POS = 0.3; // >= 0.30 position shift for daily colour badge
export const DEFAULT_MIN_IMPRESSIONS_OPPORTUNITY = 20;

export function resolveSeoSite(input) {
  const key = String(input || "vanfinance").trim().toLowerCase();
  if (key === "1" || key === "vanfinance" || key === "van_finance" || key === "vfc") {
    return SEO_SITES.vanfinance;
  }
  if (key === "2" || key === "rent2buy" || key === "rent_to_buy" || key === "r2b") {
    return SEO_SITES.rent2buy;
  }
  return null;
}

export function resolveDeviceCode(input) {
  if (input === 0 || input === 1 || input === 2 || input === 3) return input;
  const key = String(input ?? "all").trim().toLowerCase();
  if (Object.hasOwn(DEVICE_CODES, key)) return DEVICE_CODES[key];
  return 0;
}

export function deviceKeyFromCode(code) {
  if (code === 1) return "desktop";
  if (code === 2) return "mobile";
  if (code === 3) return "tablet";
  return "all";
}

function normalizedPropertyHost(property) {
  const raw = String(property || "").trim().toLowerCase();
  if (raw.startsWith("sc-domain:")) {
    return raw.slice("sc-domain:".length).replace(/^www\./, "").replace(/\/+$/, "");
  }
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Ensures configured properties never combine overlapping domain and URL-prefix
 * properties for the same root hostname (which would double-count Search Console data).
 */
export function assertNoOverlappingProperties(properties = []) {
  const seenHosts = new Map();
  for (const prop of properties) {
    const host = normalizedPropertyHost(prop);
    if (!host) throw new Error(`Invalid Google Search Console property: ${prop}`);
    const existing = seenHosts.get(host);
    if (existing && existing !== prop) {
      throw new Error(
        `Overlapping Search Console properties are prohibited for ${host}: "${existing}" and "${prop}".`,
      );
    }
    seenHosts.set(host, prop);
  }
  return true;
}

assertNoOverlappingProperties(SEO_SITE_LIST.map((site) => site.gscProperty));
