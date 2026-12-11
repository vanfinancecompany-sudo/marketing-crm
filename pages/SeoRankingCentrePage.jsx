import React, { useCallback, useEffect, useMemo, useState } from "react";
import "../styles/seo-ranking-centre.css";
import {
  downloadSeoKeywordsCsv,
  fetchSeoKeywordDetail,
  fetchSeoKeywords,
  fetchSeoOpportunities,
  fetchSeoOverview,
  postSeoAction,
  verifyGscAndMeasureSample,
} from "../services/seoRankingCentre.js";
import {
  getStoredMarketingAccessKey,
  saveMarketingAccessKey,
  validateMarketingAccessKey,
} from "../services/marketingAccess.js";

const SITES = [
  { key: "vanfinance", label: "Van Finance Company", property: "https://www.vanfinancecompany.co.uk/" },
  { key: "rent2buy", label: "Rent2Buy Vans", property: "sc-domain:rent2buyvans.co.uk" },
];

const DEVICES = [
  { key: "all", label: "All devices" },
  { key: "desktop", label: "Desktop" },
  { key: "mobile", label: "Mobile" },
  { key: "tablet", label: "Tablet" },
];

const RANGES = [
  { days: 28, label: "28 days" },
  { days: 90, label: "90 days" },
  { days: 180, label: "6 months" },
  { days: 365, label: "12 months" },
  { days: 485, label: "16 months" },
];

const OPPORTUNITY_TABS = [
  { key: "biggest_improvements", label: "Biggest improvements" },
  { key: "biggest_declines", label: "Biggest declines" },
  { key: "newly_discovered", label: "Newly discovered" },
  { key: "disappeared_keywords", label: "Disappeared" },
  { key: "page_one_opportunities", label: "Page-one (11–20)" },
  { key: "low_ctr_opportunities", label: "High impr / Low CTR" },
  { key: "pages_losing_traffic", label: "Pages losing traffic" },
  { key: "keyword_cannibalisation", label: "Cannibalisation" },
  { key: "sustained_declines", label: "Sustained declines" },
];

function fmtPos(pos) {
  if (pos === null || pos === undefined) return "—";
  return Number(pos).toFixed(1);
}

function fmtCtr(ctr) {
  if (ctr === null || ctr === undefined) return "—";
  return `${(Number(ctr) * 100).toFixed(2)}%`;
}

function fmtInt(value) {
  return Number(value || 0).toLocaleString("en-GB");
}

function fmtLondon(iso) {
  if (!iso) return "Never";
  return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London" });
}

function fmtCoverageSpan(coverage) {
  if (!coverage || !coverage.imported_finalized_days) return "No finalised dates imported yet";
  if (coverage.earliest_finalized_date && coverage.latest_finalized_date) {
    if (coverage.earliest_finalized_date === coverage.latest_finalized_date) {
      return `${coverage.latest_finalized_date} (1 finalised day)`;
    }
    return `${coverage.earliest_finalized_date} – ${coverage.latest_finalized_date} (${coverage.imported_finalized_days}d)`;
  }
  return `${coverage.imported_finalized_days} finalised day(s)`;
}

function window28ShortLabel(coverage) {
  const d = Number(coverage?.days_in_28d_window || 0);
  if (d <= 0) return "28d";
  return d >= 28 ? "28d" : `${d}/28d`;
}

function MovementCell({ delta, status, isDaily = false, lastObservedDelta = null, lastObservedGapDays = null, isStale = false, daysSinceObserved = null }) {
  if (isDaily && status === "new") {
    return <span className="seo-move seo-move--new">NEW</span>;
  }
  if (isDaily && isStale) {
    const gapText = lastObservedDelta !== null && lastObservedGapDays
      ? ` (${lastObservedDelta >= 0 ? `+${Number(lastObservedDelta).toFixed(1)}` : Number(lastObservedDelta).toFixed(1)} over ${lastObservedGapDays}d)`
      : "";
    return (
      <span
        className="seo-pill seo-pill--warn"
        title={`Not observed on latest finalised day (${daysSinceObserved ?? "?"}d stale). Not a consecutive daily change.${gapText}`}
      >
        Stale ({daysSinceObserved ?? "?"}d)
      </span>
    );
  }
  if (delta === null || delta === undefined) {
    if (isDaily && lastObservedDelta !== null && lastObservedGapDays) {
      return (
        <span
          className="seo-move seo-move--flat"
          title={`Last-observed movement across a ${lastObservedGapDays}-day gap (non-consecutive)`}
        >
          {Number(lastObservedDelta) >= 0 ? `+${Number(lastObservedDelta).toFixed(1)}` : Number(lastObservedDelta).toFixed(1)} ({lastObservedGapDays}d gap)
        </span>
      );
    }
    return <span className="seo-move seo-move--flat">—</span>;
  }
  const num = Number(delta);
  if (num >= 0.3) {
    return <span className="seo-move seo-move--up" title="Improved ranking">▲ +{num.toFixed(1)}</span>;
  }
  if (num <= -0.3) {
    return <span className="seo-move seo-move--down" title="Declined ranking">▼ {num.toFixed(1)}</span>;
  }
  return <span className="seo-move seo-move--flat">• {num >= 0 ? `+${num.toFixed(1)}` : num.toFixed(1)}</span>;
}

function DualLineChart({ data = [], title, seriesA, seriesB, invertY = false }) {
  if (!data.length) {
    return (
      <div className="seo-chart-box">
        <h3 style={{ margin: "0 0 8px" }}>{title}</h3>
        <p style={{ color: "#64748b", fontSize: 13 }}>No historical daily data imported yet.</p>
      </div>
    );
  }
  const width = 620;
  const height = 200;
  const pad = { top: 14, right: 16, bottom: 26, left: 42 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const valsA = data.map((d) => d[seriesA.key]).filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
  const valsB = seriesB ? data.map((d) => d[seriesB.key]).filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number) : [];

  const minA = valsA.length ? Math.min(...valsA) : 0;
  const maxA = valsA.length ? Math.max(...valsA) : 1;
  const spanA = Math.max(maxA - minA, 1);

  const minB = valsB.length ? Math.min(...valsB) : 0;
  const maxB = valsB.length ? Math.max(...valsB) : 1;
  const spanB = Math.max(maxB - minB, 1);

  const xAt = (idx) => pad.left + (data.length === 1 ? plotW / 2 : (idx / (data.length - 1)) * plotW);
  const yAt = (val, min, span) => {
    const ratio = (val - min) / span;
    return invertY ? pad.top + ratio * plotH : pad.top + (1 - ratio) * plotH;
  };

  const buildPath = (key, min, span) => data
    .map((d, idx) => {
      const raw = d[key];
      if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) return null;
      return `${xAt(idx).toFixed(1)},${yAt(Number(raw), min, span).toFixed(1)}`;
    })
    .filter(Boolean)
    .join(" ");

  const pointsA = buildPath(seriesA.key, minA, spanA);
  const pointsB = seriesB ? buildPath(seriesB.key, minB, spanB) : "";
  const firstDate = data[0]?.date || "";
  const midDate = data[Math.floor(data.length / 2)]?.date || "";
  const lastDate = data[data.length - 1]?.date || "";

  return (
    <div className="seo-chart-box">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>{title}</h3>
        <div style={{ display: "flex", gap: 12, fontSize: 12, fontWeight: 700 }}>
          <span style={{ color: seriesA.color }}>● {seriesA.label}</span>
          {seriesB && <span style={{ color: seriesB.color }}>● {seriesB.label}</span>}
        </div>
      </div>
      <svg className="seo-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
        <line x1={pad.left} y1={pad.top} x2={pad.left} y2={height - pad.bottom} stroke="#cbd5e1" />
        <line x1={pad.left} y1={height - pad.bottom} x2={width - pad.right} y2={height - pad.bottom} stroke="#cbd5e1" />
        <text x={pad.left - 6} y={pad.top + 8} textAnchor="end" fontSize="10" fill="#64748b">
          {invertY ? minA.toFixed(1) : fmtInt(Math.round(maxA))}
        </text>
        <text x={pad.left - 6} y={height - pad.bottom} textAnchor="end" fontSize="10" fill="#64748b">
          {invertY ? maxA.toFixed(1) : fmtInt(Math.round(minA))}
        </text>
        {pointsA && <polyline fill="none" stroke={seriesA.color} strokeWidth="2.4" points={pointsA} />}
        {pointsB && <polyline fill="none" stroke={seriesB.color} strokeWidth="2.2" strokeDasharray="5 3" points={pointsB} />}
        <text x={pad.left} y={height - 6} fontSize="10" fill="#64748b">{firstDate}</text>
        <text x={pad.left + plotW / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="#64748b">{midDate}</text>
        <text x={width - pad.right} y={height - 6} textAnchor="end" fontSize="10" fill="#64748b">{lastDate}</text>
      </svg>
    </div>
  );
}

function UnlockPanel({ onUnlocked }) {
  const [keyInput, setKeyInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function handleUnlock(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await validateMarketingAccessKey(keyInput);
      saveMarketingAccessKey(keyInput);
      onUnlocked();
    } catch (err) {
      setError(err.message || "Access key not recognised.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" style={{ padding: 24, maxWidth: 520 }}>
      <h2>Unlock SEO Ranking Centre</h2>
      <p style={{ color: "#475569", fontSize: 14 }}>
        Enter your Marketing CRM access key to view Google Search Console keyword rankings, watchlists, and sync controls.
      </p>
      <form onSubmit={handleUnlock} style={{ display: "grid", gap: 10 }}>
        <input
          type="password"
          className="seo-input"
          placeholder="Marketing CRM access key"
          value={keyInput}
          onChange={(e) => setKeyInput(e.target.value)}
          required
        />
        {error && <div style={{ color: "#b91c1c", fontSize: 13 }}>{error}</div>}
        <button type="submit" className="seo-btn seo-btn--primary" disabled={busy}>
          {busy ? "Verifying…" : "Unlock"}
        </button>
      </form>
    </section>
  );
}

export default function SeoRankingCentrePage() {
  const [unlocked, setUnlocked] = useState(() => Boolean(getStoredMarketingAccessKey()));
  const [siteKey, setSiteKey] = useState("vanfinance");
  const [device, setDevice] = useState("all");
  const [days, setDays] = useState(90);
  const [activeTab, setActiveTab] = useState("overview"); // overview | keywords | opportunities | categories

  const [overview, setOverview] = useState(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [busyAction, setBusyAction] = useState("");

  // Keywords table state
  const [kwData, setKwData] = useState({ total: 0, page: 1, page_size: 50, total_pages: 1, rows: [] });
  const [kwLoading, setKwLoading] = useState(false);
  const [kwFilters, setKwFilters] = useState({
    search: "",
    category: "all",
    movement: "all",
    band: "all",
    favourites: false,
    minImpressions: 0,
    sortBy: "impressions_28d",
    sortDir: "desc",
    page: 1,
  });

  // Opportunities state
  const [oppData, setOppData] = useState(null);
  const [oppTab, setOppTab] = useState("page_one_opportunities");
  const [minOppImpressions, setMinOppImpressions] = useState(20);
  const [oppLoading, setOppLoading] = useState(false);

  // Keyword detail drawer
  const [selectedKeywordId, setSelectedKeywordId] = useState(null);
  const [keywordDetail, setKeywordDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Verify / sample storage report
  const [verifyReport, setVerifyReport] = useState(null);

  // Forms: Add target keyword & add/edit category
  const [newTargetQuery, setNewTargetQuery] = useState("");
  const [newTargetCategory, setNewTargetCategory] = useState("");
  const [newCatLabel, setNewCatLabel] = useState("");
  const [newCatPatterns, setNewCatPatterns] = useState("");
  const [confirmSampleReviewed, setConfirmSampleReviewed] = useState(false);

  const loadOverview = useCallback(async () => {
    if (!unlocked) return;
    setOverviewLoading(true);
    setError("");
    try {
      const res = await fetchSeoOverview({ site: siteKey, device, days });
      setOverview(res);
    } catch (err) {
      if (err?.status === 401) setUnlocked(false);
      setError(err.message || "Could not load SEO overview.");
    } finally {
      setOverviewLoading(false);
    }
  }, [unlocked, siteKey, device, days]);

  const loadKeywords = useCallback(async () => {
    if (!unlocked) return;
    setKwLoading(true);
    try {
      const res = await fetchSeoKeywords({
        site: siteKey,
        device,
        ...kwFilters,
        favourites: kwFilters.favourites ? "1" : "",
      });
      setKwData(res);
    } catch (err) {
      if (err?.status === 401) setUnlocked(false);
      setError(err.message || "Could not load keywords.");
    } finally {
      setKwLoading(false);
    }
  }, [unlocked, siteKey, device, kwFilters]);

  const loadOpportunities = useCallback(async () => {
    if (!unlocked) return;
    setOppLoading(true);
    try {
      const res = await fetchSeoOpportunities({ site: siteKey, device, minImpressions: minOppImpressions });
      setOppData(res);
    } catch (err) {
      if (err?.status === 401) setUnlocked(false);
      setError(err.message || "Could not load SEO opportunities.");
    } finally {
      setOppLoading(false);
    }
  }, [unlocked, siteKey, device, minOppImpressions]);

  useEffect(() => { loadOverview(); }, [loadOverview]);
  useEffect(() => {
    if (activeTab === "keywords" || activeTab === "overview") loadKeywords();
  }, [activeTab, loadKeywords]);
  useEffect(() => {
    if (activeTab === "opportunities") loadOpportunities();
  }, [activeTab, loadOpportunities]);

  useEffect(() => {
    if (!selectedKeywordId || !unlocked) return;
    setDetailLoading(true);
    fetchSeoKeywordDetail({ site: siteKey, queryId: selectedKeywordId, days: 180 })
      .then((res) => setKeywordDetail(res))
      .catch((err) => setError(err.message))
      .finally(() => setDetailLoading(false));
  }, [selectedKeywordId, siteKey, unlocked]);

  async function handleManualRefresh() {
    setBusyAction("refresh");
    setError("");
    setStatusMessage("");
    try {
      const res = await postSeoAction({ action: "manualRefresh", site: siteKey });
      const info = res.sites?.[0];
      if (info?.status === "success" || info?.status === "warning") {
        setStatusMessage(
          `Refreshed ${info.dates_processed} day(s) (${fmtInt(info.rows_written)} records). Latest finalised Google date: ${info.latest_finalized_date}.${info.storage_warning ? ` ${info.storage_warning}` : ""}`,
        );
      } else {
        setError(
          res.error || info?.error || `Refresh finished with status: ${info?.status || "unknown"}`,
        );
      }
      await Promise.all([loadOverview(), loadKeywords()]);
    } catch (err) {
      setError(err.message || "Could not refresh Google Search Console rankings.");
      await Promise.all([loadOverview(), loadKeywords()]).catch(() => {});
    } finally {
      setBusyAction("");
    }
  }

  async function handleVerifyAndMeasure() {
    setBusyAction("verify");
    setError("");
    setStatusMessage("");
    try {
      const res = await verifyGscAndMeasureSample();
      setVerifyReport(res);
      const persistedCount = Array.isArray(res.persisted_sites) ? res.persisted_sites.length : 0;
      const persistErrs = Array.isArray(res.persistence_errors) ? res.persistence_errors : [];
      if (res.preview_read_only) {
        setStatusMessage("Verified live Google Search Console access in Preview Read-Only Mode (database persistence blocked to protect production).");
      } else if (persistErrs.length) {
        setError(`Sample verification completed with issues: ${persistErrs.map((e) => `${e.site_key}: ${e.error}`).join(" · ")}`);
      } else if (res.verification?.all_properties_verified) {
        setStatusMessage(
          `Verified direct Google Search Console access and persisted 7-day sample projections for ${persistedCount || 2} website(s). Historical backfill remains disabled.`,
        );
      } else {
        setStatusMessage("Verification completed with warnings — review property access details below.");
      }
      setActiveTab("categories");
      await loadOverview();
    } catch (err) {
      setError(err.message || "Could not verify Google Search Console access.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleToggleFavourite(row) {
    try {
      await postSeoAction({ action: "toggleFavourite", site: siteKey, queryId: row.query_id, isFavourite: !row.is_favourite });
      await Promise.all([loadKeywords(), loadOverview()]);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleCategoryChange(queryId, categorySlug) {
    try {
      await postSeoAction({ action: "setCategory", site: siteKey, queryId, categorySlug });
      await Promise.all([loadKeywords(), loadOverview()]);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleAddTargetKeyword(e) {
    e.preventDefault();
    if (!newTargetQuery.trim()) return;
    setBusyAction("addTarget");
    setError("");
    try {
      await postSeoAction({
        action: "addTargetKeyword",
        site: siteKey,
        query: newTargetQuery,
        categorySlug: newTargetCategory || undefined,
        isFavourite: true,
      });
      setNewTargetQuery("");
      setStatusMessage("Added target keyword to watchlist.");
      await Promise.all([loadOverview(), loadKeywords()]);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyAction("");
    }
  }

  async function handleSaveCategory(e) {
    e.preventDefault();
    if (!newCatLabel.trim()) return;
    setBusyAction("saveCategory");
    setError("");
    try {
      await postSeoAction({
        action: "saveCategory",
        site: siteKey,
        label: newCatLabel,
        matchPatterns: newCatPatterns,
      });
      setNewCatLabel("");
      setNewCatPatterns("");
      setStatusMessage("Saved keyword category.");
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyAction("");
    }
  }

  async function handleBackfillToggle(enabled) {
    setBusyAction("backfill");
    setError("");
    try {
      await postSeoAction({
        action: "setBackfillMode",
        site: siteKey,
        enabled,
        confirmSampleReviewed,
      });
      setStatusMessage(enabled ? "Resumable historical backfill enabled (runs in storage-capped chunks)." : "Historical backfill paused.");
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyAction("");
    }
  }

  function handleSort(column) {
    setKwFilters((prev) => ({
      ...prev,
      sortBy: column,
      sortDir: prev.sortBy === column && prev.sortDir === "desc" ? "asc" : "desc",
      page: 1,
    }));
  }

  const activeSiteMeta = useMemo(() => SITES.find((s) => s.key === siteKey) || SITES[0], [siteKey]);

  if (!unlocked) {
    return (
      <div className="seo-page">
        <UnlockPanel onUnlocked={() => setUnlocked(true)} />
      </div>
    );
  }

  const headline = overview?.headline || {};
  const coverage = overview?.coverage || {};
  const sync = overview?.sync || {};
  const storage = overview?.storage || null;
  const categories = overview?.categories || [];
  const totalDist = (headline.pos_1_3 || 0) + (headline.pos_4_10 || 0) + (headline.pos_11_20 || 0) + (headline.pos_21_50 || 0) + (headline.pos_51_100 || 0);
  const window28Label = window28ShortLabel(coverage);
  const is28dPartial = Number(coverage.imported_finalized_days || 0) > 0 && !coverage.is_28d_complete;
  const isRangePartial = Number(coverage.imported_finalized_days || 0) > 0 && !coverage.is_selected_range_complete;
  const freshObserved = headline.fresh_observed_keywords !== undefined
    ? Number(headline.fresh_observed_keywords || 0)
    : Math.max(0, Number(headline.total_observed_keywords || 0) - Number(headline.stale_keywords || 0));
  const staleObserved = Number(headline.stale_keywords || 0);
  const displayedSampleProperties = verifyReport?.verification?.properties?.length
    ? verifyReport.verification.properties
    : (overview?.persisted_samples || []);
  const oppCoverage = oppData?.coverage || coverage;
  const oppWindow28Label = window28ShortLabel(oppCoverage);
  const needsPrev28BaselineTab = ["disappeared_keywords", "pages_losing_traffic", "sustained_declines"].includes(oppTab);
  const syncStatusClass = sync.last_status === "success"
    ? "seo-pill--good"
    : ["failed", "auth_failed"].includes(sync.last_status)
      ? "seo-pill--bad"
      : "seo-pill--warn";

  return (
    <div className="seo-page">
      {/* Unified compact command bar: website selector, filters, actions, sync & coverage status */}
      <section className="seo-command-bar" aria-label="Website selector and synchronisation status">
        <div className="seo-command-bar__top">
          <div className="seo-site-tabs" role="tablist" aria-label="Select website">
            {SITES.map((s) => (
              <button
                key={s.key}
                type="button"
                role="tab"
                aria-selected={siteKey === s.key}
                className={`seo-site-tab${siteKey === s.key ? " is-active" : ""}`}
                onClick={() => {
                  setSiteKey(s.key);
                  setError("");
                  setStatusMessage("");
                  setKwFilters((p) => ({ ...p, category: "all", page: 1 }));
                  setSelectedKeywordId(null);
                }}
              >
                {s.label}
              </button>
            ))}
          </div>

          <div className="seo-controls-row">
            <select
              className="seo-select"
              aria-label="Device breakdown"
              value={device}
              onChange={(e) => { setDevice(e.target.value); setKwFilters((p) => ({ ...p, page: 1 })); }}
            >
              {DEVICES.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </select>
            <select
              className="seo-select"
              aria-label="Historical date range"
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {RANGES.map((r) => <option key={r.days} value={r.days}>{r.label}</option>)}
            </select>
            <button type="button" className="seo-btn" disabled={Boolean(busyAction)} onClick={handleVerifyAndMeasure}>
              {busyAction === "verify" ? "Verifying…" : "Verify Sample"}
            </button>
            <button type="button" className="seo-btn seo-btn--primary" disabled={Boolean(busyAction)} onClick={handleManualRefresh}>
              {busyAction === "refresh" ? "Refreshing…" : "Refresh now"}
            </button>
          </div>
        </div>

        <div className="seo-command-bar__meta">
          <span className={`seo-pill ${syncStatusClass}`} title={sync.last_error || ""}>
            Sync: {sync.last_status || "not run"}
          </span>
          <span className="seo-pill seo-pill--good">
            Latest Google date: {coverage.latest_finalized_date || sync.latest_finalized_date || "Awaiting import"}
          </span>
          <span
            className={`seo-pill ${is28dPartial ? "seo-pill--warn" : Number(coverage.imported_finalized_days || 0) > 0 ? "seo-pill--new" : ""}`}
            title="Actual finalised Google Search Console dates stored in Supabase (historical backfill disabled)"
          >
            Imported: {fmtCoverageSpan(coverage)}{is28dPartial ? " · 28d partial" : ""}
          </span>
          {staleObserved > 0 && (
            <button
              type="button"
              className="seo-pill seo-pill--warn seo-pill--btn"
              title="Keywords observed in the last 14 finalised days, but not on the latest finalised date. Click to inspect."
              onClick={() => {
                setKwFilters((p) => ({ ...p, movement: "stale", page: 1 }));
                setActiveTab("keywords");
              }}
            >
              {fmtInt(staleObserved)} stale obs.
            </button>
          )}
          <span className="seo-pill">Last sync: {fmtLondon(sync.last_success_at)}</span>
          <span className="seo-pill">Daily: 06:00 UTC</span>
          {storage && storage.ok !== false && (
            <span className={`seo-pill ${Number(storage.database_total_gib) > 7.9 ? "seo-pill--bad" : "seo-pill--new"}`}>
              SEO: {storage.seo_total_mb} / {overview?.site?.storage_budget_mb || 150} MiB · DB: {storage.database_total_gib} GiB
            </span>
          )}
        </div>

        <div className="seo-command-bar__note">
          <span>
            <strong>Property:</strong> <code>{activeSiteMeta.property}</code> · UK (GBR) · Impression-weighted GSC averages (not exact live SERP ranks); finalised totals exclude provisional days.
          </span>
          <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 6 }}>
            {overview?.preview_read_only && (
              <span className="seo-pill seo-pill--warn">Preview Read-Only: DB writes blocked</span>
            )}
            {overview?.provisional_latest && (
              <span className="seo-pill seo-pill--warn">
                Provisional (excluded): {overview.provisional_latest.date} · {fmtInt(overview.provisional_latest.clicks)} clicks / {fmtInt(overview.provisional_latest.impressions)} impr
              </span>
            )}
          </span>
        </div>
      </section>

      {error && <div className="seo-banner seo-banner--error" role="alert">{error}</div>}
      {!error && sync.last_error && ["failed", "auth_failed", "incomplete", "paused_budget", "rate_limited"].includes(sync.last_status) && (
        <div className="seo-banner seo-banner--error" role="alert">
          Last {activeSiteMeta.label} sync issue ({sync.last_error_kind || sync.last_status}): {sync.last_error}
        </div>
      )}
      {statusMessage && <div className="seo-banner seo-banner--good" role="status">{statusMessage}</div>}

      {/* Section navigation */}
      <div className="seo-subtabs" role="tablist">
        {[
          { id: "overview", label: "Overview & Watchlists" },
          { id: "keywords", label: `All Keywords (${fmtInt(kwData.total)})` },
          { id: "opportunities", label: "Opportunities & Warnings (9)" },
          { id: "categories", label: "Categories, Sample & Backfill" },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`seo-subtab${activeTab === tab.id ? " is-active" : ""}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* OVERVIEW + COMMERCIAL WATCHLISTS */}
      {activeTab === "overview" && (
        <>
          {/* Headline KPI Cards placed FIRST so useful keyword statistics appear immediately above the fold */}
          <section className="seo-kpi-grid" aria-label="Headline SEO metrics">
            <div className="seo-kpi-card">
              <div className="seo-kpi-card__head">
                <span className="seo-kpi-card__label">Observed Keywords</span>
                {staleObserved > 0 && <span className="seo-kpi-card__badge">{fmtInt(staleObserved)} stale</span>}
              </div>
              <span className="seo-kpi-card__value">{overviewLoading ? "…" : fmtInt(headline.total_observed_keywords)}</span>
              <span className="seo-kpi-card__sub">
                {fmtInt(freshObserved)} on latest day · {fmtInt(staleObserved)} stale (1–14d)
              </span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Positions 1–3</span>
              <span className="seo-kpi-card__value" style={{ color: "#15803d" }}>{fmtInt(headline.pos_1_3)}</span>
              <span className="seo-kpi-card__sub">Top podium (incl. stale)</span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Positions 4–10</span>
              <span className="seo-kpi-card__value" style={{ color: "#1d4ed8" }}>{fmtInt(headline.pos_4_10)}</span>
              <span className="seo-kpi-card__sub">Page one (incl. stale)</span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Positions 11–20</span>
              <span className="seo-kpi-card__value" style={{ color: "#b45309" }}>{fmtInt(headline.pos_11_20)}</span>
              <span className="seo-kpi-card__sub">Striking distance</span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Positions 21–50</span>
              <span className="seo-kpi-card__value">{fmtInt(headline.pos_21_50)}</span>
              <span className="seo-kpi-card__sub">Pages 3–5</span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Positions 51–100</span>
              <span className="seo-kpi-card__value">{fmtInt(headline.pos_51_100)}</span>
              <span className="seo-kpi-card__sub">Deep tail</span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Improved</span>
              <span className="seo-kpi-card__value" style={{ color: "#15803d" }}>▲ {fmtInt(headline.improved_keywords)}</span>
              <span className="seo-kpi-card__sub">
                {coverage.has_consecutive_prior_day === false ? "Needs consecutive prior day" : "Consecutive day ≥ 0.3 pos"}
              </span>
            </div>
            <div className="seo-kpi-card">
              <span className="seo-kpi-card__label">Declining</span>
              <span className="seo-kpi-card__value" style={{ color: "#b91c1c" }}>▼ {fmtInt(headline.declining_keywords)}</span>
              <span className="seo-kpi-card__sub">
                {coverage.has_consecutive_prior_day === false ? "Needs consecutive prior day" : "Consecutive day ≤ -0.3 pos"}
              </span>
            </div>
            <div className="seo-kpi-card">
              <div className="seo-kpi-card__head">
                <span className="seo-kpi-card__label">Newly Discovered</span>
                {Number(coverage.imported_finalized_days || 0) > 0 && Number(coverage.imported_finalized_days || 0) < 14 && (
                  <span className="seo-kpi-card__badge">Short history</span>
                )}
              </div>
              <span className="seo-kpi-card__value" style={{ color: "#1d4ed8" }}>{fmtInt(headline.newly_discovered_keywords)}</span>
              <span className="seo-kpi-card__sub">
                {Number(coverage.imported_finalized_days || 0) > 0 && Number(coverage.imported_finalized_days || 0) < 14
                  ? `New within ${coverage.imported_finalized_days}d imported`
                  : "First seen last 7d"}
              </span>
            </div>
            <div className="seo-kpi-card">
              <div className="seo-kpi-card__head">
                <span className="seo-kpi-card__label">No Longer Observed</span>
                {Number(coverage.imported_finalized_days || 0) > 0 && !coverage.has_prev_28d_baseline && (
                  <span className="seo-kpi-card__badge">No baseline</span>
                )}
              </div>
              <span className="seo-kpi-card__value" style={{ color: "#64748b" }}>
                {Number(coverage.imported_finalized_days || 0) > 0 && !coverage.has_prev_28d_baseline
                  ? "—"
                  : fmtInt(headline.disappeared_keywords)}
              </span>
              <span className="seo-kpi-card__sub">
                {Number(coverage.imported_finalized_days || 0) > 0 && !coverage.has_prev_28d_baseline
                  ? "Needs >28d imported history"
                  : "Seen prior 28d only"}
              </span>
            </div>
            <div className="seo-kpi-card">
              <div className="seo-kpi-card__head">
                <span className="seo-kpi-card__label">Clicks &amp; Impr ({window28Label})</span>
                {is28dPartial && <span className="seo-kpi-card__badge">Partial</span>}
              </div>
              <span className="seo-kpi-card__value">{fmtInt(headline.total_clicks_28d)}</span>
              <span className="seo-kpi-card__sub">
                {fmtInt(headline.total_impressions_28d)} impr{is28dPartial ? ` · ${coverage.days_in_28d_window} of 28d imported` : ""}
              </span>
            </div>
            <div className="seo-kpi-card">
              <div className="seo-kpi-card__head">
                <span className="seo-kpi-card__label">Avg Pos &amp; CTR ({window28Label})</span>
                {is28dPartial && <span className="seo-kpi-card__badge">Partial</span>}
              </div>
              <span className="seo-kpi-card__value">{fmtPos(headline.overall_avg_position)}</span>
              <span className="seo-kpi-card__sub">CTR {fmtCtr(headline.overall_ctr)} · weighted</span>
            </div>
          </section>

          {/* Commercial Keyword Watchlists */}
          <section className="panel">
            <div className="seo-section-head">
              <div>
                <h3>Commercial Keyword Watchlists — {activeSiteMeta.label}</h3>
                {is28dPartial && (
                  <div style={{ fontSize: 11.5, color: "#92400e", marginTop: 2 }}>
                    Incomplete 28-day period: category clicks &amp; impressions reflect {coverage.days_in_28d_window} imported finalised days ({coverage.earliest_finalized_date} – {coverage.latest_finalized_date}).
                  </div>
                )}
              </div>
              <form onSubmit={handleAddTargetKeyword} style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                <input
                  className="seo-input"
                  placeholder="Add target keyword…"
                  value={newTargetQuery}
                  onChange={(e) => setNewTargetQuery(e.target.value)}
                />
                <select
                  className="seo-select"
                  value={newTargetCategory}
                  onChange={(e) => setNewTargetCategory(e.target.value)}
                >
                  <option value="">Auto-classify</option>
                  {categories.map((c) => <option key={c.slug} value={c.slug}>{c.label}</option>)}
                </select>
                <button type="submit" className="seo-btn seo-btn--primary" disabled={busyAction === "addTarget"}>
                  + Add Target
                </button>
              </form>
            </div>

            <div className="seo-watchlist-grid">
              {(overview?.category_summary || []).filter((c) => c.is_commercial).map((cat) => (
                <button
                  key={cat.slug}
                  type="button"
                  className={`seo-cat-card${kwFilters.category === cat.slug ? " is-selected" : ""}`}
                  onClick={() => {
                    setKwFilters((p) => ({ ...p, category: cat.slug, page: 1 }));
                    setActiveTab("keywords");
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "center" }}>
                    <strong style={{ fontSize: 13, color: "#0f172a" }}>{cat.label}</strong>
                    <span className="seo-pill">{fmtInt(cat.keyword_count)} kw</span>
                  </div>
                  <div style={{ display: "flex", gap: 10, fontSize: 11.5, color: "#475569", flexWrap: "wrap" }}>
                    <span>Avg pos: <strong>{fmtPos(cat.avg_position)}</strong></span>
                    <span>Top 10: <strong>{fmtInt(cat.top_10_count)}</strong></span>
                    {Number(cat.stale_count || 0) > 0 && (
                      <span style={{ color: "#92400e" }}>Stale: <strong>{fmtInt(cat.stale_count)}</strong></span>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 8, fontSize: 11.5 }}>
                    <span className="seo-move seo-move--up">▲ {cat.improved}</span>
                    <span className="seo-move seo-move--down">▼ {cat.declining}</span>
                    <span style={{ color: "#64748b", marginLeft: "auto" }}>
                      {fmtInt(cat.clicks_28d)} clicks / {fmtInt(cat.impressions_28d)} impr ({window28Label})
                    </span>
                  </div>
                </button>
              ))}
            </div>

            {(overview?.favourites || []).length > 0 && (
              <div style={{ marginTop: 12 }}>
                <h4 style={{ margin: "0 0 6px", fontSize: 13.5 }}>Starred Watchlist Keywords ({overview.favourites.length})</h4>
                <div className="seo-table-wrap">
                  <table className="seo-table">
                    <thead>
                      <tr>
                        <th>Keyword</th>
                        <th>Latest Pos</th>
                        <th>Daily</th>
                        <th>7d</th>
                        <th>28d</th>
                        <th>Impr ({window28Label})</th>
                        <th>Clicks ({window28Label})</th>
                        <th>Category</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.favourites.slice(0, 15).map((row) => (
                        <tr key={row.query_id}>
                          <td>
                            <button type="button" className="seo-kw-btn" onClick={() => setSelectedKeywordId(row.query_id)}>
                              ★ {row.query}
                            </button>
                            {row.latest_position === null && <span className="seo-pill" style={{ marginLeft: 6 }}>Awaiting Google data</span>}
                          </td>
                          <td>
                            <strong>{fmtPos(row.latest_position)}</strong>
                            {row.is_stale && (
                              <span className="seo-pill seo-pill--warn" style={{ marginLeft: 6 }} title={`Last observed on ${row.latest_date || "earlier day"}`}>
                                {row.days_since_observed}d stale
                              </span>
                            )}
                          </td>
                          <td>
                            <MovementCell
                              delta={row.delta_1d}
                              status={row.movement_status}
                              isDaily
                              lastObservedDelta={row.last_observed_delta}
                              lastObservedGapDays={row.last_observed_gap_days}
                              isStale={row.is_stale}
                              daysSinceObserved={row.days_since_observed}
                            />
                          </td>
                          <td><MovementCell delta={row.delta_7d} /></td>
                          <td><MovementCell delta={row.delta_28d} /></td>
                          <td>{fmtInt(row.impressions_28d)}</td>
                          <td>{fmtInt(row.clicks_28d)}</td>
                          <td>{row.category_label}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* Ranking Distribution Bar */}
          <section className="panel">
            <div className="seo-section-head" style={{ marginBottom: 4 }}>
              <h3>Ranking Distribution ({activeSiteMeta.label})</h3>
              <span style={{ fontSize: 11.5, color: "#64748b" }}>
                {fmtInt(freshObserved)} observed on {coverage.latest_finalized_date || "latest day"} · {fmtInt(staleObserved)} stale (last seen 1–14d prior)
              </span>
            </div>
            <div className="seo-dist-bar" role="img" aria-label="Keyword ranking distribution">
              {[
                { key: "pos_1_3", color: "#16a34a", label: "1–3" },
                { key: "pos_4_10", color: "#2563eb", label: "4–10" },
                { key: "pos_11_20", color: "#f59e0b", label: "11–20" },
                { key: "pos_21_50", color: "#94a3b8", label: "21–50" },
                { key: "pos_51_100", color: "#cbd5e1", label: "51–100" },
              ].map((band) => {
                const count = headline[band.key] || 0;
                const pct = totalDist > 0 ? (count / totalDist) * 100 : 0;
                return pct > 0 ? (
                  <div
                    key={band.key}
                    title={`Positions ${band.label}: ${fmtInt(count)} (${pct.toFixed(1)}%)`}
                    style={{ width: `${pct}%`, background: band.color }}
                  />
                ) : null;
              })}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: 12, color: "#475569" }}>
              <span><strong style={{ color: "#16a34a" }}>■ 1–3:</strong> {fmtInt(headline.pos_1_3)}</span>
              <span><strong style={{ color: "#2563eb" }}>■ 4–10:</strong> {fmtInt(headline.pos_4_10)}</span>
              <span><strong style={{ color: "#f59e0b" }}>■ 11–20:</strong> {fmtInt(headline.pos_11_20)}</span>
              <span><strong style={{ color: "#64748b" }}>■ 21–50:</strong> {fmtInt(headline.pos_21_50)}</span>
              <span><strong style={{ color: "#94a3b8" }}>■ 51–100:</strong> {fmtInt(headline.pos_51_100)}</span>
            </div>
          </section>

          {/* Historical Performance Charts */}
          <section className="seo-charts-grid">
            <DualLineChart
              data={overview?.daily_series || []}
              title={`Daily Clicks & Impressions (${isRangePartial ? `${coverage.days_in_selected_range} of ${days}d imported` : `${days}d`})`}
              seriesA={{ key: "clicks", label: "Clicks", color: "#1d4ed8" }}
              seriesB={{ key: "impressions", label: "Impressions (scaled)", color: "#16a34a" }}
            />
            <DualLineChart
              data={overview?.daily_series || []}
              title={`Impression-Weighted Avg Position (${isRangePartial ? `${coverage.days_in_selected_range} of ${days}d imported` : `${days}d`} · higher is better)`}
              seriesA={{ key: "position", label: "Avg Position", color: "#7c3aed" }}
              invertY
            />
          </section>
        </>
      )}

      {/* COMPREHENSIVE KEYWORD TABLE */}
      {activeTab === "keywords" && (
        <section className="panel">
          {(is28dPartial || staleObserved > 0) && (
            <div className="seo-banner seo-banner--warn" style={{ marginBottom: 10 }}>
              <strong>Reporting coverage:</strong> {fmtCoverageSpan(coverage)}.{" "}
              {is28dPartial && (
                <span>
                  Impressions &amp; clicks sum the <strong>{coverage.days_in_28d_window}</strong> imported finalised days (28d/90d comparison deltas remain <code>—</code> until those historical dates exist).{" "}
                </span>
              )}
              {staleObserved > 0 && (
                <span>
                  <strong>{fmtInt(staleObserved)}</strong> keywords are marked <strong>Stale</strong> (observed within the last 14 finalised days, but absent on {coverage.latest_finalized_date || "the latest finalised day"}).
                </span>
              )}
            </div>
          )}
          <div className="seo-filter-bar">
            <input
              className="seo-input"
              style={{ minWidth: 220 }}
              placeholder="Search keyword or ranking page…"
              value={kwFilters.search}
              onChange={(e) => setKwFilters((p) => ({ ...p, search: e.target.value, page: 1 }))}
            />
            <select
              className="seo-select"
              value={kwFilters.category}
              onChange={(e) => setKwFilters((p) => ({ ...p, category: e.target.value, page: 1 }))}
            >
              <option value="all">All categories</option>
              {categories.map((c) => <option key={c.slug} value={c.slug}>{c.label}</option>)}
            </select>
            <select
              className="seo-select"
              value={kwFilters.band}
              onChange={(e) => setKwFilters((p) => ({ ...p, band: e.target.value, page: 1 }))}
            >
              <option value="all">All positions</option>
              <option value="1-3">Pos 1–3</option>
              <option value="4-10">Pos 4–10</option>
              <option value="11-20">Pos 11–20</option>
              <option value="21-50">Pos 21–50</option>
              <option value="51-100">Pos 51–100</option>
              <option value="unobserved">Awaiting Google data</option>
            </select>
            <select
              className="seo-select"
              value={kwFilters.movement}
              onChange={(e) => setKwFilters((p) => ({ ...p, movement: e.target.value, page: 1 }))}
            >
              <option value="all">All movement</option>
              <option value="improved">Improved (Green)</option>
              <option value="declining">Declining (Red)</option>
              <option value="new">Newly discovered (Blue)</option>
              <option value="unchanged">Unchanged (Grey)</option>
              <option value="stale">Stale (last observed &gt; 1d ago)</option>
              <option value="disappeared">No longer observed</option>
            </select>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={kwFilters.favourites}
                onChange={(e) => setKwFilters((p) => ({ ...p, favourites: e.target.checked, page: 1 }))}
              />
              Favourites only
            </label>
            <input
              type="number"
              className="seo-input"
              style={{ width: 110 }}
              min="0"
              placeholder="Min impr"
              title="Minimum 28-day impressions"
              value={kwFilters.minImpressions || ""}
              onChange={(e) => setKwFilters((p) => ({ ...p, minImpressions: Number(e.target.value || 0), page: 1 }))}
            />
            <button
              type="button"
              className="seo-btn"
              style={{ marginLeft: "auto" }}
              onClick={() => downloadSeoKeywordsCsv({
                site: siteKey,
                device,
                ...kwFilters,
                favourites: kwFilters.favourites ? "1" : "",
              }).catch((err) => setError(err.message))}
            >
              Export CSV
            </button>
          </div>

          <div className="seo-table-wrap">
            <table className="seo-table">
              <thead>
                <tr>
                  <th>★</th>
                  <th><button type="button" onClick={() => handleSort("query")}>Keyword</button></th>
                  <th><button type="button" onClick={() => handleSort("latest_position")}>Latest Pos</button></th>
                  <th><button type="button" onClick={() => handleSort("previous_position")}>Prev Pos</button></th>
                  <th><button type="button" onClick={() => handleSort("delta_1d")}>Daily</button></th>
                  <th><button type="button" onClick={() => handleSort("delta_7d")}>7d</button></th>
                  <th><button type="button" onClick={() => handleSort("delta_28d")}>28d</button></th>
                  <th><button type="button" onClick={() => handleSort("delta_90d")}>90d</button></th>
                  <th><button type="button" onClick={() => handleSort("impressions_28d")}>Impr ({window28Label})</button></th>
                  <th><button type="button" onClick={() => handleSort("clicks_28d")}>Clicks ({window28Label})</button></th>
                  <th><button type="button" onClick={() => handleSort("ctr_28d")}>CTR</button></th>
                  <th>Ranking Page</th>
                  <th>Category</th>
                </tr>
              </thead>
              <tbody>
                {kwLoading ? (
                  <tr><td colSpan={13} style={{ textAlign: "center", padding: 24 }}>Loading keywords…</td></tr>
                ) : kwData.rows.length === 0 ? (
                  <tr><td colSpan={13} style={{ textAlign: "center", padding: 24, color: "#64748b" }}>No keywords match these filters.</td></tr>
                ) : kwData.rows.map((row) => (
                  <tr key={row.query_id}>
                    <td>
                      <button
                        type="button"
                        className={`seo-star-btn${row.is_favourite ? " is-fav" : ""}`}
                        aria-label={row.is_favourite ? "Remove from watchlist" : "Add to watchlist"}
                        onClick={() => handleToggleFavourite(row)}
                      >
                        ★
                      </button>
                    </td>
                    <td>
                      <button type="button" className="seo-kw-btn" onClick={() => setSelectedKeywordId(row.query_id)}>
                        {row.query}
                      </button>
                    </td>
                    <td>
                      <strong>{fmtPos(row.latest_position)}</strong>
                      {row.latest_date && row.is_stale && (
                        <div style={{ fontSize: 11, color: "#92400e" }}>Last seen {row.latest_date}</div>
                      )}
                    </td>
                    <td>{fmtPos(row.previous_position)}</td>
                    <td>
                      <MovementCell
                        delta={row.delta_1d}
                        status={row.movement_status}
                        isDaily
                        lastObservedDelta={row.last_observed_delta}
                        lastObservedGapDays={row.last_observed_gap_days}
                        isStale={row.is_stale}
                        daysSinceObserved={row.days_since_observed}
                      />
                    </td>
                    <td><MovementCell delta={row.delta_7d} /></td>
                    <td><MovementCell delta={row.delta_28d} /></td>
                    <td><MovementCell delta={row.delta_90d} /></td>
                    <td>{fmtInt(row.impressions_28d)}</td>
                    <td>{fmtInt(row.clicks_28d)}</td>
                    <td>{fmtCtr(row.ctr_28d)}</td>
                    <td title={row.ranking_page} style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {row.ranking_path || "—"}
                    </td>
                    <td>
                      <select
                        className="seo-select"
                        style={{ padding: "4px 8px", fontSize: 12 }}
                        value={row.category_slug}
                        onChange={(e) => handleCategoryChange(row.query_id, e.target.value)}
                      >
                        {categories.map((c) => <option key={c.slug} value={c.slug}>{c.label}</option>)}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="seo-pagination">
            <span>
              Showing page <strong>{kwData.page}</strong> of <strong>{kwData.total_pages}</strong> ({fmtInt(kwData.total)} keywords)
            </span>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="seo-btn"
                disabled={kwData.page <= 1}
                onClick={() => setKwFilters((p) => ({ ...p, page: Math.max(1, p.page - 1) }))}
              >
                Previous
              </button>
              <button
                type="button"
                className="seo-btn"
                disabled={kwData.page >= kwData.total_pages}
                onClick={() => setKwFilters((p) => ({ ...p, page: p.page + 1 }))}
              >
                Next
              </button>
            </div>
          </div>
        </section>
      )}

      {/* OPPORTUNITIES & WARNINGS (ALL 9 VIEWS) */}
      {activeTab === "opportunities" && (
        <section className="panel">
          <div className="seo-section-head">
            <div>
              <h3>SEO Opportunities &amp; Warnings</h3>
              <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 2 }}>
                Coverage: {fmtCoverageSpan(oppCoverage)}
                {!oppCoverage.is_28d_complete && Number(oppCoverage.imported_finalized_days || 0) > 0
                  ? ` · Partial 28d period (${oppCoverage.days_in_28d_window}/28d)`
                  : ""}
              </div>
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
              Min impressions ({oppWindow28Label}):
              <input
                type="number"
                className="seo-input"
                style={{ width: 84 }}
                min="1"
                value={minOppImpressions}
                onChange={(e) => setMinOppImpressions(Math.max(1, Number(e.target.value || 20)))}
              />
            </label>
          </div>

          <div className="seo-subtabs" style={{ marginBottom: 10 }}>
            {OPPORTUNITY_TABS.map((t) => {
              const count = Array.isArray(oppData?.[t.key]) ? oppData[t.key].length : 0;
              return (
                <button
                  key={t.key}
                  type="button"
                  className={`seo-subtab${oppTab === t.key ? " is-active" : ""}`}
                  onClick={() => setOppTab(t.key)}
                >
                  {t.label} ({count})
                </button>
              );
            })}
          </div>

          {needsPrev28BaselineTab && !oppCoverage.has_prev_28d_baseline && (
            <div className="seo-banner seo-banner--warn" style={{ marginBottom: 10 }}>
              <strong>Prior 28-day baseline not yet imported:</strong> this view compares the recent 28-day window against the previous 28 days (days 29–56). Currently only {fmtInt(oppCoverage.imported_finalized_days)} finalised day(s) are stored.
            </div>
          )}

          {oppLoading ? (
            <p>Calculating opportunities and warnings…</p>
          ) : oppTab === "pages_losing_traffic" ? (
            <div className="seo-table-wrap">
              <table className="seo-table">
                <thead>
                  <tr>
                    <th>Page Path</th>
                    <th>Clicks ({oppWindow28Label})</th>
                    <th>Prev 28d</th>
                    <th>Click Change</th>
                    <th>Impr ({oppWindow28Label})</th>
                    <th>Prev 28d</th>
                    <th>Impr Drop</th>
                    <th>Avg Pos ({oppWindow28Label})</th>
                  </tr>
                </thead>
                <tbody>
                  {(oppData?.pages_losing_traffic || []).map((p) => (
                    <tr key={p.page_id}>
                      <td title={p.url}>{p.path}</td>
                      <td>{fmtInt(p.clicks_28d)}</td>
                      <td>{fmtInt(p.clicks_prev_28d)}</td>
                      <td><span className="seo-move seo-move--down">{p.click_delta}</span></td>
                      <td>{fmtInt(p.impressions_28d)}</td>
                      <td>{fmtInt(p.impressions_prev_28d)}</td>
                      <td><span className="seo-move seo-move--down">-{p.impression_drop_pct}%</span></td>
                      <td>{fmtPos(p.pos_28d)}</td>
                    </tr>
                  ))}
                  {!(oppData?.pages_losing_traffic || []).length && (
                    <tr><td colSpan={8} style={{ textAlign: "center", padding: 18, color: "#64748b" }}>
                      {oppCoverage.has_prev_28d_baseline ? "No pages flagged above threshold." : "Awaiting >28 days of finalised history for prior-period comparison."}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>
          ) : oppTab === "keyword_cannibalisation" ? (
            <div className="seo-table-wrap">
              <table className="seo-table">
                <thead>
                  <tr>
                    <th>Keyword</th>
                    <th>Competing URLs</th>
                    <th>Total Impr ({oppWindow28Label})</th>
                    <th>Primary Page</th>
                    <th>Primary Share</th>
                    <th>Secondary Share</th>
                  </tr>
                </thead>
                <tbody>
                  {(oppData?.keyword_cannibalisation || []).map((item) => (
                    <tr key={item.query_id}>
                      <td>
                        <button type="button" className="seo-kw-btn" onClick={() => setSelectedKeywordId(item.query_id)}>
                          {item.query}
                        </button>
                      </td>
                      <td>{item.page_count}</td>
                      <td>{fmtInt(item.total_impressions)}</td>
                      <td title={item.primary_url}>{item.primary_path}</td>
                      <td>{(item.primary_share * 100).toFixed(1)}%</td>
                      <td><span className="seo-move seo-move--down">{(item.secondary_share * 100).toFixed(1)}%</span></td>
                    </tr>
                  ))}
                  {!(oppData?.keyword_cannibalisation || []).length && (
                    <tr><td colSpan={6} style={{ textAlign: "center", padding: 18, color: "#64748b" }}>No cannibalisation clusters detected above threshold.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="seo-table-wrap">
              <table className="seo-table">
                <thead>
                  <tr>
                    <th>Keyword</th>
                    <th>Latest Pos</th>
                    <th>Rolling Pos ({oppWindow28Label})</th>
                    <th>Move</th>
                    <th>Impr ({oppWindow28Label})</th>
                    <th>Clicks ({oppWindow28Label})</th>
                    <th>CTR</th>
                    <th>Category</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {(oppData?.[oppTab] || []).map((row) => (
                    <tr key={row.query_id}>
                      <td>
                        <button type="button" className="seo-kw-btn" onClick={() => setSelectedKeywordId(row.query_id)}>
                          {row.query}
                        </button>
                      </td>
                      <td>
                        <strong>{fmtPos(row.latest_position)}</strong>
                        {row.is_stale && (
                          <span className="seo-pill seo-pill--warn" style={{ marginLeft: 5 }} title={`Last observed ${row.latest_date || ""}`}>
                            {row.days_since_observed}d stale
                          </span>
                        )}
                      </td>
                      <td>{fmtPos(row.rolling_28d_position)}</td>
                      <td><MovementCell delta={row.delta_28d ?? row.delta_7d} status={row.movement_status} /></td>
                      <td>{fmtInt(row.impressions_28d)}</td>
                      <td>{fmtInt(row.clicks_28d)}</td>
                      <td>{fmtCtr(row.ctr_28d)}</td>
                      <td>{row.category_label}</td>
                      <td>
                        {oppTab === "low_ctr_opportunities"
                          ? `Expected ${fmtCtr(row.expected_ctr)} (+${fmtInt(row.estimated_missed_clicks_28d)} clicks est.)`
                          : oppTab === "sustained_declines"
                            ? `7d avg dropped ${row.sustained_drop} pos vs prior 28d`
                            : oppTab === "disappeared_keywords"
                              ? `Had ${fmtInt(row.impressions_prev_28d)} impr in prior 28d`
                              : row.ranking_path || "—"}
                      </td>
                    </tr>
                  ))}
                  {!(oppData?.[oppTab] || []).length && (
                    <tr><td colSpan={9} style={{ textAlign: "center", padding: 18, color: "#64748b" }}>
                      {needsPrev28BaselineTab && !oppCoverage.has_prev_28d_baseline
                        ? "Awaiting >28 days of finalised history for prior-period comparison."
                        : `No keywords flagged for this view above ${minOppImpressions} impressions.`}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* CATEGORIES, BACKFILL & COST CONTROL */}
      {activeTab === "categories" && (
        <div className="seo-opp-grid">
          <section className="panel">
            <div className="seo-section-head">
              <div>
                <h3>Sample Storage Measurement &amp; Controlled Historical Backfill</h3>
                <p style={{ fontSize: 12.5, color: "#475569", margin: "4px 0 0" }}>
                  Historical backfill remains disabled until you run <strong>Verify Sample</strong> in production and confirm the 12-month and 24-month projections fit inside the {overview?.site?.storage_budget_mb || 150} MiB SEO storage ceiling.
                </p>
              </div>
              <button type="button" className="seo-btn" disabled={Boolean(busyAction)} onClick={handleVerifyAndMeasure}>
                {busyAction === "verify" ? "Verifying…" : "Run Production Sample Verification"}
              </button>
            </div>

            <div className="seo-sync-pills" style={{ marginBottom: 10 }}>
              <span className="seo-pill">Backfill status: <strong>{sync.backfill_status || "sample_pending"}</strong></span>
              <span className={`seo-pill ${sync.property_verified_at ? "seo-pill--good" : "seo-pill--warn"}`}>
                Property verified: {sync.property_verified_at ? fmtLondon(sync.property_verified_at) : "Pending"}
              </span>
              <span className={`seo-pill ${sync.sample_verified_ok ? "seo-pill--good" : "seo-pill--warn"}`}>
                Sample measured: {sync.sample_measured_at ? fmtLondon(sync.sample_measured_at) : "Pending"}
              </span>
              <span className={`seo-pill ${sync.backfill_approved_at ? "seo-pill--good" : "seo-pill--warn"}`}>
                Server approval: {sync.backfill_approved_at ? `${fmtLondon(sync.backfill_approved_at)} (${sync.backfill_approved_by || "CRM"})` : "Not approved (disabled)"}
              </span>
              <span className="seo-pill">
                Progress: {fmtInt(sync.backfill_days_completed)} / {fmtInt(sync.backfill_days_total || 485)} days
              </span>
              <span className="seo-pill">Ceilings: {overview?.site?.storage_budget_mb || 150} MiB SEO · {overview?.site?.max_db_gib || 7.90} GiB DB</span>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 12 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={confirmSampleReviewed}
                  onChange={(e) => setConfirmSampleReviewed(e.target.checked)}
                />
                I have reviewed the server-verified sample storage projection and approve chunked backfill within the safety ceilings.
              </label>
              <button
                type="button"
                className="seo-btn seo-btn--primary"
                disabled={busyAction === "backfill" || !confirmSampleReviewed || !sync.sample_verified_ok || !sync.property_verified_at || overview?.preview_read_only}
                onClick={() => handleBackfillToggle(true)}
              >
                Enable Resumable Backfill
              </button>
              <button
                type="button"
                className="seo-btn"
                disabled={busyAction === "backfill"}
                onClick={() => handleBackfillToggle(false)}
              >
                Pause Backfill
              </button>
            </div>

            {displayedSampleProperties.length > 0 && (
              <div className="seo-table-wrap">
                <table className="seo-table">
                  <thead>
                    <tr>
                      <th>Website / Property</th>
                      <th>Access</th>
                      <th>Latest Finalised</th>
                      <th>Avg Daily Queries</th>
                      <th>12m Est. (Tiered)</th>
                      <th>16m Backfill Est.</th>
                      <th>24m Est. (Tiered)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedSampleProperties.map((p) => (
                      <tr key={p.site_key}>
                        <td><strong>{p.label}</strong><br /><code style={{ fontSize: 11 }}>{p.gsc_property}</code></td>
                        <td>{p.accessible ? <span className="seo-pill seo-pill--good">{p.permission_level}</span> : <span className="seo-pill seo-pill--bad">{p.error}</span>}</td>
                        <td>{p.latest_finalized_date || "—"}</td>
                        <td>{p.sample_metrics ? fmtInt(p.sample_metrics.avg_daily_all_queries) : "—"}</td>
                        <td>{p.storage_projection ? `${p.storage_projection.tiered_default.months_12.total_mb} MiB` : "—"}</td>
                        <td>{p.storage_projection ? `${p.storage_projection.tiered_default.backfill_16m.total_mb} MiB` : "—"}</td>
                        <td>{p.storage_projection ? `${p.storage_projection.tiered_default.months_24.total_mb} MiB` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>Editable Commercial Categories — {activeSiteMeta.label}</h3>
              <button
                type="button"
                className="seo-btn"
                disabled={Boolean(busyAction)}
                onClick={async () => {
                  setBusyAction("reclassify");
                  try {
                    const r = await postSeoAction({ action: "reclassifySite", site: siteKey });
                    setStatusMessage(`Reclassified ${r.reclassified} unlocked keywords.`);
                    await loadOverview();
                  } catch (err) {
                    setError(err.message);
                  } finally {
                    setBusyAction("");
                  }
                }}
              >
                Re-run auto-classification
              </button>
            </div>

            <form onSubmit={handleSaveCategory} style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
              <input
                className="seo-input"
                placeholder="Category name"
                value={newCatLabel}
                onChange={(e) => setNewCatLabel(e.target.value)}
                required
              />
              <input
                className="seo-input"
                style={{ minWidth: 280 }}
                placeholder="Comma-separated match phrases (e.g. bad credit, poor credit)"
                value={newCatPatterns}
                onChange={(e) => setNewCatPatterns(e.target.value)}
              />
              <button type="submit" className="seo-btn seo-btn--primary" disabled={busyAction === "saveCategory"}>
                Add / Update Category
              </button>
            </form>

            <div className="seo-table-wrap">
              <table className="seo-table">
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>Slug</th>
                    <th>Auto-Match Phrases</th>
                  </tr>
                </thead>
                <tbody>
                  {categories.map((c) => (
                    <tr key={c.slug}>
                      <td><strong>{c.label}</strong></td>
                      <td><code>{c.slug}</code></td>
                      <td style={{ whiteSpace: "normal" }}>{(c.match_patterns || []).join(", ") || "Fallback catch-all"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* KEYWORD DETAIL DRAWER */}
      {selectedKeywordId && (
        <div className="seo-drawer-backdrop" onClick={() => setSelectedKeywordId(null)}>
          <aside className="seo-drawer" onClick={(e) => e.stopPropagation()} aria-label="Keyword ranking history">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
              <div>
                <div className="eyebrow">{activeSiteMeta.label} · Keyword History</div>
                <h2 style={{ margin: "4px 0 0" }}>{keywordDetail?.keyword?.query || "Loading…"}</h2>
              </div>
              <button type="button" className="seo-btn" onClick={() => setSelectedKeywordId(null)}>Close</button>
            </div>

            {detailLoading ? (
              <p>Loading historical ranking trend…</p>
            ) : keywordDetail && (
              <>
                <DualLineChart
                  data={keywordDetail.history || []}
                  title="Daily Average Position History (higher is better)"
                  seriesA={{ key: "position", label: "Average Position", color: "#1d4ed8" }}
                  invertY
                />
                <DualLineChart
                  data={keywordDetail.history || []}
                  title="Daily Clicks & Impressions"
                  seriesA={{ key: "clicks", label: "Clicks", color: "#16a34a" }}
                  seriesB={{ key: "impressions", label: "Impressions (scaled)", color: "#64748b" }}
                />

                <div>
                  <h3 style={{ margin: "0 0 8px", fontSize: 15 }}>Device Breakdown ({window28Label})</h3>
                  {Array.isArray(keywordDetail.provisional_observations) && keywordDetail.provisional_observations.length > 0 && (
                    <div className="seo-banner seo-banner--warn" style={{ marginBottom: 8 }}>
                      Provisional observation excluded from finalised chart:{" "}
                      {keywordDetail.provisional_observations.map((p) => `${p.date} (pos ${fmtPos(p.position)}, ${fmtInt(p.clicks)} clicks / ${fmtInt(p.impressions)} impr)`).join(" · ")}
                    </div>
                  )}
                  <div className="seo-table-wrap">
                    <table className="seo-table">
                      <thead>
                        <tr>
                          <th>Device</th>
                          <th>Latest Pos</th>
                          <th>Avg Pos ({window28Label})</th>
                          <th>7d Move</th>
                          <th>Impressions</th>
                          <th>Clicks</th>
                          <th>CTR</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(keywordDetail.device_breakdown || []).map((d) => (
                          <tr key={d.device}>
                            <td><strong>{d.label}</strong></td>
                            <td>
                              {fmtPos(d.latest_position)}
                              {d.is_stale && (
                                <span className="seo-pill seo-pill--warn" style={{ marginLeft: 5 }}>
                                  Stale{d.latest_date ? ` (${d.latest_date})` : ""}
                                </span>
                              )}
                            </td>
                            <td>{fmtPos(d.rolling_28d_position)}</td>
                            <td><MovementCell delta={d.delta_7d} /></td>
                            <td>{fmtInt(d.impressions_28d)}</td>
                            <td>{fmtInt(d.clicks_28d)}</td>
                            <td>{fmtCtr(d.ctr_28d)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div>
                  <h3 style={{ margin: "0 0 8px", fontSize: 15 }}>Associated Ranking Pages (Last 28d)</h3>
                  <div className="seo-table-wrap">
                    <table className="seo-table">
                      <thead>
                        <tr>
                          <th>Page</th>
                          <th>Impr Share</th>
                          <th>Impressions</th>
                          <th>Clicks</th>
                          <th>Avg Pos</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(keywordDetail.ranking_pages || []).map((p) => (
                          <tr key={p.page_id}>
                            <td title={p.url}>{p.path}</td>
                            <td>{(p.impression_share * 100).toFixed(1)}%</td>
                            <td>{fmtInt(p.impressions_28d)}</td>
                            <td>{fmtInt(p.clicks_28d)}</td>
                            <td>{fmtPos(p.avg_position_28d)}</td>
                          </tr>
                        ))}
                        {!(keywordDetail.ranking_pages || []).length && (
                          <tr><td colSpan={5} style={{ textAlign: "center", color: "#64748b" }}>No page-level observations in the last 28 days.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
