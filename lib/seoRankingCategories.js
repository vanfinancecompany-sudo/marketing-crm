// Commercial keyword categories and deterministic automatic classification
// for Van Finance Company and Rent2Buy Vans.

export const DEFAULT_SEO_CATEGORIES = Object.freeze({
  vanfinance: Object.freeze([
    { slug: "subprime-van-finance", label: "Subprime van finance", is_commercial: true, sort_order: 10, match_patterns: ["subprime", "sub prime", "sub-prime", "non prime", "adverse credit"] },
    { slug: "bad-credit-van-finance", label: "Bad credit van finance", is_commercial: true, sort_order: 20, match_patterns: ["bad credit", "terrible credit", "very bad credit", "guaranteed van finance", "no credit check van finance"] },
    { slug: "poor-credit-van-finance", label: "Poor credit van finance", is_commercial: true, sort_order: 30, match_patterns: ["poor credit", "low credit", "weak credit", "fair credit", "credit score"] },
    { slug: "ccj-and-iva", label: "CCJ and IVA", is_commercial: true, sort_order: 40, match_patterns: ["ccj", "iva", "default", "defaults", "bankrupt", "bankruptcy", "arrears", "debt management"] },
    { slug: "no-deposit", label: "No deposit", is_commercial: true, sort_order: 50, match_patterns: ["no deposit", "zero deposit", "0 deposit", "£0 deposit", "99 deposit", "£99 deposit", "low deposit"] },
    { slug: "self-employed", label: "Self-employed", is_commercial: true, sort_order: 60, match_patterns: ["self employed", "self-employed", "sole trader", "new business", "startup", "start up", "ltd company", "limited company", "business van finance"] },
    { slug: "vehicle-specific-finance", label: "Vehicle-specific finance", is_commercial: true, sort_order: 70, match_patterns: ["transit", "vivaro", "trafic", "sprinter", "berlingo", "partner", "caddy", "transporter", "crafter", "custom", "combo", "doblo", "ducato", "boxer", "relay", "master", "movano", "dispatch", "expert", "proace", "ranger", "hilux", "nv200", "nv300", "nv400", "maxus", "edeliver", "tipper", "luton", "dropside", "crew cab", "refrigerated", "electric van"] },
    { slug: "regional-finance-searches", label: "Regional finance searches", is_commercial: true, sort_order: 80, match_patterns: ["near me", "london", "manchester", "birmingham", "leeds", "liverpool", "sheffield", "bristol", "glasgow", "edinburgh", "cardiff", "newcastle", "nottingham", "leicester", "coventry", "bradford", "yorkshire", "essex", "kent", "surrey", "scotland", "wales", "midlands", "north west", "north east", "south west"] },
    { slug: "used-van-finance", label: "Used van finance", is_commercial: true, sort_order: 90, match_patterns: ["used van", "second hand van", "secondhand van", "pre owned van", "van finance", "commercial vehicle finance", "finance a van"] },
    { slug: "other-keywords", label: "Other keywords", is_commercial: false, sort_order: 100, match_patterns: [] },
  ]),
  rent2buy: Object.freeze([
    { slug: "rent-to-buy-vans", label: "Rent to buy vans", is_commercial: true, sort_order: 10, match_patterns: ["rent to buy", "rent2buy", "rent 2 buy", "rent-to-buy", "flexibuy", "flexi buy"] },
    { slug: "rent-to-own-vans", label: "Rent to own vans", is_commercial: true, sort_order: 20, match_patterns: ["rent to own", "rent2own", "rent 2 own", "rent-to-own", "hire to buy", "lease to own", "lease to buy"] },
    { slug: "no-credit-check-vans", label: "No credit check vans", is_commercial: true, sort_order: 30, match_patterns: ["no credit check", "without credit check", "no credit checks", "guaranteed approval", "affordability based"] },
    { slug: "bad-credit-van-rental", label: "Bad credit van rental", is_commercial: true, sort_order: 40, match_patterns: ["bad credit", "poor credit", "ccj", "iva", "adverse credit", "refused finance", "declined finance"] },
    { slug: "long-term-rental", label: "Long-term rental", is_commercial: true, sort_order: 50, match_patterns: ["long term", "long-term", "monthly van", "flexible van", "van subscription", "12 month", "24 month", "36 month", "contract hire"] },
    { slug: "self-employed", label: "Self-employed", is_commercial: true, sort_order: 60, match_patterns: ["self employed", "self-employed", "sole trader", "courier", "delivery driver", "tradesman", "business", "new business"] },
    { slug: "vehicle-specific-rental", label: "Vehicle-specific rental", is_commercial: true, sort_order: 70, match_patterns: ["transit", "vivaro", "trafic", "sprinter", "berlingo", "partner", "caddy", "transporter", "crafter", "custom", "combo", "doblo", "ducato", "boxer", "relay", "master", "movano", "dispatch", "expert", "proace", "maxus", "edeliver", "tipper", "luton", "dropside", "crew cab", "lwb", "swb", "mwb", "electric van"] },
    { slug: "regional-searches", label: "Regional searches", is_commercial: true, sort_order: 80, match_patterns: ["near me", "london", "manchester", "birmingham", "leeds", "liverpool", "sheffield", "bristol", "glasgow", "edinburgh", "cardiff", "newcastle", "nottingham", "leicester", "coventry", "bradford", "yorkshire", "essex", "kent", "surrey", "scotland", "wales", "midlands", "north west", "north east", "south west"] },
    { slug: "affordable-van-rental", label: "Affordable van rental", is_commercial: true, sort_order: 90, match_patterns: ["cheap van", "affordable van", "low cost van", "weekly van", "budget van", "van rental", "van hire"] },
    { slug: "other-keywords", label: "Other keywords", is_commercial: false, sort_order: 100, match_patterns: [] },
  ]),
});

export function slugifyCategory(label) {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "other-keywords";
}

function normalizeQueryText(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesPattern(normalizedQuery, pattern) {
  const token = normalizeQueryText(pattern);
  if (!token) return false;
  if (token.length <= 3 && /^[a-z0-9]+$/.test(token)) {
    return new RegExp(`(?:^|\\b)${escapeRegExp(token)}(?:\\b|$)`, "i").test(normalizedQuery);
  }
  return normalizedQuery.includes(token);
}

/**
 * Classifies a search query into the highest-priority matching commercial category.
 * Respects custom categories saved in Supabase ordered by `sort_order`.
 */
export function classifySeoKeyword(siteKey, query, categories = null) {
  const normalized = normalizeQueryText(query);
  if (!normalized) return "other-keywords";
  const list = Array.isArray(categories) && categories.length
    ? [...categories].sort((a, b) => Number(a.sort_order ?? 50) - Number(b.sort_order ?? 50))
    : (DEFAULT_SEO_CATEGORIES[siteKey] || DEFAULT_SEO_CATEGORIES.vanfinance);

  for (const category of list) {
    if (category.slug === "other-keywords") continue;
    const patterns = Array.isArray(category.match_patterns) ? category.match_patterns : [];
    if (patterns.some((pattern) => matchesPattern(normalized, pattern))) {
      return category.slug;
    }
  }
  return "other-keywords";
}
