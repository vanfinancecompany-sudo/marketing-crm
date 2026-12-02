import { useEffect, useState } from "react";
import { buildMarketingAccessHeaders, parseMarketingJsonResponse } from "../services/marketingAccess.js";

const STATE_LABELS = { awaiting: "Awaiting discovery", in_progress: "In progress", exhausted: "Exhausted", paused: "Paused" };
const BLOCKER_LABELS = { budget_limit: "Search budget limit", temporary_failure: "Temporary failure, will retry" };

function when(value) {
  return value ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "None yet";
}

function notificationText(item) {
  return item.kind === "programme_exhausted"
    ? "All enabled industries have exhausted their searches within 100 miles of Southampton. National expansion is your decision; nothing has been expanded."
    : item.industry + " has exhausted its configured searches within 100 miles of Southampton.";
}

export default function BusinessFinderDiscoveryProgress() {
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    fetch("/api/rent2buy-contact-recovery", {
      method: "POST",
      headers: buildMarketingAccessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ action: "discovery_progress" }),
    }).then(response => parseMarketingJsonResponse(response, "Business Finder discovery progress is unavailable."))
      .then(result => { if (mounted) setProgress(result.progress); })
      .catch(failure => { if (mounted) setError(failure.message); });
    return () => { mounted = false; };
  }, []);

  const notifications = progress?.notifications || [];
  return <details className="panel" style={{ padding: 16 }} aria-label="Business Finder Discovery Progress">
    <summary style={{ cursor: "pointer", fontWeight: 800 }}>
      Business Finder Discovery Progress
      {progress && <span style={{ fontWeight: 600, color: "#475569" }}>
        {" "}· {progress.enabled} industries · {progress.inProgress} in progress · {progress.awaiting} awaiting · {progress.exhausted} exhausted
      </span>}
      {notifications.length > 0 && <span className="notice notice--error" style={{ display: "inline", marginLeft: 8, padding: "2px 8px" }}>
        {progress.programmeExhaustedAt ? "Programme exhausted" : notifications.length + " exhausted"}
      </span>}
    </summary>
    {error && <p className="notice notice--error" role="alert">{error}</p>}
    {progress && <div style={{ marginTop: 12 }}>
      {notifications.map(item => <p key={item.kind + item.at + (item.industry || "")} className="notice notice--error" role="status">
        {notificationText(item)} Detected {when(item.at)}.
      </p>)}
      <p style={{ color: "#64748b" }}>Rent2Buy discovery within {progress.area}. Exhausted means every configured search has run; budget limits, temporary failures, paused schedules and low yield are shown separately.</p>
      <dl className="field-grid">
        <div><dt>Enabled industries</dt><dd>{progress.enabled}</dd></div>
        <div><dt>Awaiting discovery</dt><dd>{progress.awaiting}</dd></div>
        <div><dt>In progress</dt><dd>{progress.inProgress}</dd></div>
        <div><dt>Exhausted</dt><dd>{progress.exhausted}</dd></div>
        <div><dt>Remaining searches</dt><dd>{progress.remainingSearches}{progress.remainingMeasuredIndustries < progress.enabled ? " (" + progress.remainingMeasuredIndustries + " of " + progress.enabled + " industries measured)" : ""}</dd></div>
        <div><dt>Last successful activity</dt><dd>{when(progress.lastSuccessfulAt)}</dd></div>
        <div><dt>Searches completed</dt><dd>{progress.searchesCompleted ?? 0}</dd></div>
        <div><dt>Searches failed permanently</dt><dd>{progress.searchesFailed ?? 0}</dd></div>
        <div><dt>Failed runs (7 days)</dt><dd>{progress.failedRuns7d}</dd></div>
        {progress.paused > 0 && <div><dt>Paused</dt><dd>{progress.paused}</dd></div>}
        {progress.budgetLimited > 0 && <div><dt>Budget limited</dt><dd>{progress.budgetLimited}</dd></div>}
      </dl>
      {progress.lastFailure && <p className="notice notice--error">Last automation failure: {progress.lastFailure.industry}, {when(progress.lastFailure.at)}{progress.lastFailure.message ? " — " + progress.lastFailure.message : ""}</p>}
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginTop: 8 }}>
        <thead><tr>{["Industry", "Status", "Remaining searches", "Completed / failed searches", "Websites", "Contacts", "Last success"].map(heading =>
          <th key={heading} style={{ textAlign: "left", padding: "6px", borderBottom: "1px solid #dbe2ea", color: "#475569" }}>{heading}</th>)}</tr></thead>
        <tbody>{progress.industries.map(item => <tr key={item.slug}>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{item.industry}</td>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{STATE_LABELS[item.state] || item.state}{item.blocker ? " — " + BLOCKER_LABELS[item.blocker] : ""}{item.state === "exhausted" && item.searchesFailed ? " (" + item.searchesFailed + " searches failed permanently)" : ""}</td>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{item.remainingSearches === null ? "Not yet measured" : item.remainingSearches + (item.totalSearches ? " of " + item.totalSearches : "")}</td>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{(item.searchesCompleted ?? 0) + " / " + (item.searchesFailed ?? 0)}</td>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{item.websitesProcessed}</td>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{item.contactsFound}</td>
          <td style={{ padding: "6px", borderBottom: "1px solid #eef2f7" }}>{when(item.lastSuccessfulAt)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </details>;
}
