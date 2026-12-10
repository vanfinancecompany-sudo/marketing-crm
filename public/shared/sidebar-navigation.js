(() => {
  const items = Object.freeze([
    { id: "control-centre", label: "Control Centre", href: "https://control-centre-navy.vercel.app", external: true, variant: "primary" },
    { id: "content-operations", label: "Content Operations", path: "/", paths: ["/", "/marketing-totals"], navigation: "react", view: "Content Operations" },
    { id: "marketing-dashboard", label: "Marketing Dashboard", path: "/marketing-dashboard/", paths: ["/marketing-dashboard/"], navigation: "document" },
    { id: "website-analytics", label: "Website Analytics", path: "/website-analytics/", paths: ["/website-analytics/", "/website-analytics"], navigation: "document" },
    { id: "seo-ranking-centre", label: "SEO Ranking Centre", path: "/seo-ranking-centre", paths: ["/seo-ranking-centre"], navigation: "react", view: "SEO Ranking Centre" },
    { id: "stock", label: "Stock", path: "/stock", paths: ["/stock"], navigation: "react", view: "Stock" },
    { id: "customer-database", label: "Customer Database", path: "/customer-database", paths: ["/customer-database"], navigation: "react", view: "Customer Database" },
    { id: "marketing-centre", label: "Marketing Centre", path: "/marketing-centre", paths: ["/marketing-centre"], navigation: "react", view: "Marketing Centre" },
    { id: "knowledge-hub", label: "Knowledge Hub", path: "/knowledge-hub", paths: ["/knowledge-hub"], navigation: "react", view: "Knowledge Hub" },
    { id: "content-factory", label: "Content Factory", path: "/content-factory", paths: ["/content-factory"], navigation: "react", view: "Content Factory" },
    { id: "conversations-ai", label: "Conversations & AI", path: "/conversations-ai", paths: ["/conversations-ai"], navigation: "react", view: "Conversations & AI" },
    { id: "ai-control-centre", label: "AI Control Centre", path: "/ai-control-centre/", paths: ["/ai-control-centre/"], navigation: "document" },
    { id: "ai-knowledge-opportunities", label: "Knowledge Opportunities", path: "/ai-knowledge-opportunities", paths: ["/ai-knowledge-opportunities"], navigation: "react", view: "AI Knowledge Opportunities" },
    { id: "suppression-centre", label: "Suppression Centre", path: "/suppression-centre/", paths: ["/suppression-centre/"], navigation: "document" },
    { id: "email-templates", label: "Email Templates", path: "/email-templates/", paths: ["/email-templates/"], navigation: "document" },
    { id: "campaigns", label: "Campaigns", path: "/campaigns/", paths: ["/campaigns/"], navigation: "document" },
    { id: "vansco-email-studio", label: "Vansco Email Studio", path: "/vansco-email-studio/", paths: ["/vansco-email-studio/"], navigation: "document" },
    { id: "vansco-stock-watch", label: "DealerKit Stock Watch", path: "/vansco-stock-watch", paths: ["/vansco-stock-watch"], navigation: "react", view: "Vansco Stock Watch" },
    { id: "vansco-google-vehicle-ads", label: "Vansco Google Vehicle Ads", path: "/vansco-google-vehicle-ads", paths: ["/vansco-google-vehicle-ads"], navigation: "react", view: "Vansco Google Vehicle Ads" },
    { id: "youtube-generator", label: "YouTube Generator", path: "/youtube-generator", paths: ["/youtube-generator", "/youtube-shorts-beta"], navigation: "react", view: "YouTube Generator" },
    { id: "daily-reels", label: "Daily Reels", path: "/daily-reels/", paths: ["/daily-reels/", "/daily-reels"], navigation: "document" },
    { id: "premium-vehicle-reels", label: "Premium Reels", path: "/premium-vehicle-reels", paths: ["/premium-vehicle-reels"], navigation: "react", view: "Premium Vehicle Reels" },
    { id: "creative-library", label: "Creative Library", path: "/creative-library", paths: ["/creative-library"], navigation: "react", view: "Creative Library" },
    { id: "image-suite", label: "Image Suite", href: "https://vehicle-image-suite.vercel.app", external: true },
    { id: "documents-hub", label: "Documents Hub", href: "https://work-documents-hub.vercel.app", external: true },
    { id: "van-finance-facebook", label: "Van Finance Facebook", path: "/van-finance-facebook", paths: ["/van-finance-facebook"], navigation: "react", view: "Van Finance Facebook" },
    { id: "rent2buy-facebook", label: "Rent2Buy Facebook", path: "/rent2buy-facebook", paths: ["/rent2buy-facebook"], navigation: "react", view: "Rent2Buy Facebook" },
    { id: "van-finance-marketplace", label: "Van Finance Marketplace", path: "/van-finance-marketplace", paths: ["/van-finance-marketplace"], navigation: "react", view: "Van Finance Marketplace" },
    { id: "rent2buy-marketplace", label: "Rent2Buy Marketplace", path: "/rent2buy-marketplace", paths: ["/rent2buy-marketplace", "/facebook-marketplace"], navigation: "react", view: "Rent2Buy Marketplace" },
    { id: "van-finance-groups", label: "Van Finance Groups & Classifieds", path: "/van-finance-groups", paths: ["/van-finance-groups"], navigation: "react", view: "Van Finance Groups & Classifieds" },
    { id: "rent2buy-groups", label: "Rent2Buy Facebook Groups", path: "/rent2buy-groups", paths: ["/rent2buy-groups"], navigation: "react", view: "Rent2Buy Facebook Groups" },
  ]);

  const advancedRoutes = Object.freeze([
    { id: "ai-visibility", label: "AI Visibility", path: "/ai-visibility", view: "AI Visibility" },
    { id: "ai-assistant-competence", label: "AI Assistant Test", path: "/ai-assistant-competence", view: "AI Assistant Competence Test" },
    { id: "ai-customer-simulation", label: "Real Customer Simulation", path: "/ai-customer-simulation", view: "Real Customer Simulation" },
    { id: "ai-assistant-health", label: "AI Assistant Health", path: "/ai-assistant-health", view: "AI Assistant Health" },
  ]);

  function normalizePathname(value) {
    const raw = String(value || "/").split(/[?#]/, 1)[0] || "/";
    const withLeadingSlash = raw.startsWith("/") ? raw : `/${raw}`;
    const collapsed = withLeadingSlash.replace(/\/{2,}/g, "/");
    return collapsed === "/" ? "/" : collapsed.replace(/\/+$/, "");
  }

  function isItemActive(pathname, item) {
    if (!item || item.external) return false;
    const current = normalizePathname(pathname);
    const paths = Array.isArray(item.paths) && item.paths.length ? item.paths : [item.path];
    return paths.filter(Boolean).some((path) => normalizePathname(path) === current);
  }

  window.MarketingCrmNavigation = Object.freeze({
    items,
    advancedRoutes,
    normalizePathname,
    isItemActive,
  });
})();