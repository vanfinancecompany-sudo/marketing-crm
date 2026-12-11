// Canonical SEO Ranking Centre property, device, cost-control, and Preview-isolation configuration.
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
export const DEFAULT_MAX_DB_GIB = 7.90; // Fail-closed backfill ceiling inside 8.0 GiB Supabase tier
export const DB_WARNING_GIB = 7.85;
export const DB_CRITICAL_GIB = 7.95;
export const MANUAL_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
export const SYNC_LEASE_MS = 6 * 60 * 1000;
export const SHARED_SYNC_TIME_BUDGET_MS = 230_000; // Single shared budget inside Vercel 300s maxDuration
export const SEO_SYNC_CRON_SCHEDULE = "0 6 * * *"; // Daily at 06:00 UTC (06:00 GMT / 07:00 BST)

export const MOVEMENT_SIGNIFICANCE_POS = 0.3; // >= 0.30 position shift for daily colour badge
export const DEFAULT_MIN_IMPRESSIONS_OPPORTUNITY = 20;

export class SeoWriteBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "SeoWriteBlockedError";
    this.status = 403;
    this.code = "preview_write_blocked";
  }
}

function hasIsolatedPreviewDatabase(environment = process.env) {
  const previewUrl = String(environment?.SEO_PREVIEW_SUPABASE_URL || "").trim();
  const previewKey = String(environment?.SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const prodUrl = String(environment?.SUPABASE_URL || "").trim();
  const prodKey = String(environment?.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  return Boolean(
    previewUrl &&
    previewKey &&
    previewUrl !== prodUrl &&
    previewKey !== prodKey,
  );
}

/**
 * Prevents Vercel Preview deployments from inadvertently mutating the live production Supabase DB.
 * Preview writes require ALL of:
 *   1. SEO_ALLOW_PREVIEW_DB_WRITES === "true"
 *   2. Distinct SEO_PREVIEW_SUPABASE_URL (!== SUPABASE_URL)
 *   3. Distinct matching SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY (!== SUPABASE_SERVICE_ROLE_KEY)
 */
export function isPreviewWriteBlocked(environment = process.env) {
  if (String(environment?.VERCEL_ENV || "").toLowerCase() !== "preview") return false;
  if (environment.SEO_ALLOW_PREVIEW_DB_WRITES !== "true") return true;
  return !hasIsolatedPreviewDatabase(environment);
}

export function assertDatabaseWriteAllowed(environment = process.env) {
  if (isPreviewWriteBlocked(environment)) {
    throw new SeoWriteBlockedError(
      "Database writes are blocked in Vercel Preview to protect the live production Supabase database. Configure SEO_ALLOW_PREVIEW_DB_WRITES=true with both a distinct SEO_PREVIEW_SUPABASE_URL and distinct SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY.",
    );
  }
  return true;
}

/**
 * Resolves Supabase credentials safely.
 * In Vercel Preview, NEVER falls back to production credentials when writes are requested,
 * when SEO_ALLOW_PREVIEW_DB_WRITES=true, or when partial SEO_PREVIEW_* credentials are configured.
 */
export function resolveSupabaseCredentials(environment = process.env, { forWrite = false } = {}) {
  const isPreview = String(environment?.VERCEL_ENV || "").toLowerCase() === "preview";
  const previewWritesRequested = environment?.SEO_ALLOW_PREVIEW_DB_WRITES === "true";
  const previewUrl = String(environment?.SEO_PREVIEW_SUPABASE_URL || "").trim();
  const previewKey = String(environment?.SEO_PREVIEW_SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const hasAnyPreviewConfig = Boolean(previewUrl || previewKey);

  if (isPreview) {
    if (forWrite || previewWritesRequested || hasAnyPreviewConfig) {
      if (!hasIsolatedPreviewDatabase(environment)) {
        throw new SeoWriteBlockedError(
          "Preview database configuration is incomplete or matches production credentials. Refusing to fall back to production Supabase credentials.",
        );
      }
      return { url: previewUrl, serviceRoleKey: previewKey, isolatedPreview: true };
    }
  }

  return {
    url: String(environment?.SUPABASE_URL || "").trim(),
    serviceRoleKey: String(environment?.SUPABASE_SERVICE_ROLE_KEY || "").trim(),
    isolatedPreview: false,
  };
}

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
