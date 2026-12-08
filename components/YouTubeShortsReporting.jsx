import { useState } from "react";
import { getYouTubeShortsHistory } from "../services/marketingDailyOperations.js";

const BRANDS = { vanfinance: "Van Finance Company", rent2buy: "Rent2Buy Vans" };
const STATUS = {
  queued: "Queued", uploading: "Uploading", scheduled: "Scheduled", processing: "Processing",
  published: "Published", deferred: "Deferred", failed: "Failed",
};
const time = (value) => value ? new Date(value).toLocaleString("en-GB", { timeZone: "Europe/London" }) : "—";
const countsText = (counts) => ["scheduled", "processing", "deferred", "failed", "queued"]
  .map((status) => `${counts[status]} ${STATUS[status].toLowerCase()}`).join(" · ");

export function YouTubeShortsDailyCard({ report, brand }) {
  const counts = report?.brands?.[brand]?.counts;
  return (
    <article className="operations-activity-card">
      <div className="operations-activity-card__heading">
        <span>YouTube Shorts</span>
        <b>{counts?.overdue ? `${counts.overdue} OVERDUE` : "CONFIRMED TODAY"}</b>
      </div>
      <div className="operations-activity-card__numbers"><strong>{counts?.published ?? "—"}</strong><span>published</span></div>
      <small>{counts ? countsText(counts) : report?.unavailable || "Reporting unavailable."}</small>
      <a href={`#youtube-shorts-${brand}`}>Publishing records</a>
    </article>
  );
}

function BrandRecords({ brand, report }) {
  const block = report?.brands?.[brand];
  return <section id={`youtube-shorts-${brand}`} aria-label={`${BRANDS[brand]} YouTube Shorts`}>
    <h3>{BRANDS[brand]}</h3>
    {block && <>
      <p><strong>{block.counts.published} confirmed public</strong> · {countsText(block.counts)}
        {block.counts.overdue > 0 && <> · <strong>{block.counts.overdue} overdue</strong></>}</p>
      {block.records.length ? <div className="operations-table-wrap" style={{ overflowX: "auto" }}>
        <table className="operations-totals-table">
          <thead><tr><th scope="col">Short</th><th scope="col">Status</th><th scope="col">Scheduled</th><th scope="col">Published</th><th scope="col">Details</th></tr></thead>
          <tbody>{block.records.map((record) => <tr key={record.id}>
            <td>{record.url ? <a href={record.url} target="_blank" rel="noreferrer">{record.title}</a> : record.title}</td>
            <td>{STATUS[record.status]}{record.overdue && <strong> · Overdue</strong>}</td>
            <td>{time(record.dueAt)}</td><td>{time(record.publishedAt)}</td>
            <td>{record.reason || "—"}{record.deferredUntil && <div>Review or retry after {time(record.deferredUntil)}</div>}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p>No stored publishing records for this date.</p>}
    </>}
  </section>;
}

export default function YouTubeShortsReporting({ today, todayReport }) {
  const [date, setDate] = useState(today);
  const [history, setHistory] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const report = date === today ? todayReport : history?.date === date ? history : null;

  async function selectDate(event) {
    const value = event.target.value;
    if (!value) return;
    setDate(value);
    setError("");
    if (value === today) return;
    setBusy(true);
    try { setHistory(await getYouTubeShortsHistory(value)); }
    catch (caught) { setError(caught.message || "Could not load the selected report."); }
    finally { setBusy(false); }
  }

  return <section className="panel" aria-labelledby="youtube-shorts-reporting">
    <h2 id="youtube-shorts-reporting">YouTube Shorts publishing history</h2>
    <label>Reporting date (UK) <input type="date" value={date} max={today} onChange={selectDate} disabled={busy} /></label>
    {busy && <p role="status">Loading saved publishing records…</p>}
    {error && <p role="alert">{error}</p>}
    {report?.unavailable && <p role="status">{report.unavailable}</p>}
    {date === today && !todayReport && <p>Publishing records are unavailable until the CRM is unlocked.</p>}
    {Object.keys(BRANDS).map((brand) => <BrandRecords key={brand} brand={brand} report={report} />)}
  </section>;
}
