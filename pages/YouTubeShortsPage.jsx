import React, { useEffect, useState } from "react";
import { getStoredMarketingAccessKey, MARKETING_ACCESS_HEADER } from "../services/marketingAccess.js";

const names = { vanfinance: "Van Finance Company", rent2buy: "Rent2Buy Vans" };
const londonTime = (value) => value ? new Date(value).toLocaleString("en-GB", { timeZone: "Europe/London" }) : "Awaiting a slot";

async function shortsRequest({ query = "", body, binary = false } = {}) {
  const key = getStoredMarketingAccessKey();
  if (!key) throw new Error("Unlock the Marketing CRM to manage YouTube Shorts.");
  const response = await fetch("/api/youtube-shorts" + query, {
    cache: "no-store",
    method: body ? "POST" : "GET",
    headers: { [MARKETING_ACCESS_HEADER]: key, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.ok && binary) return response.blob();
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "YouTube Shorts is unavailable.");
  return result;
}

function OutputPreview({ reel }) {
  const [url, setUrl] = useState("");
  const [state, setState] = useState("");
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  async function preview() {
    setState("Loading preview…");
    try {
      const video = await shortsRequest({ query: `?preview=${encodeURIComponent(reel.id)}`, binary: true });
      setUrl(URL.createObjectURL(video));
      setState("");
    } catch (error) { setState(error.message); }
  }
  if (url) return <video controls preload="metadata" src={url} style={{ maxHeight: 280, maxWidth: "100%" }} />;
  return <><button type="button" className="btn btn--secondary" onClick={preview} disabled={state === "Loading preview…"}>Preview existing MP4</button> <span role="status">{state}</span></>;
}

function BrandControls({ schedule, reels, busy, onSave }) {
  const [selected, setSelected] = useState([]);
  const brandName = names[schedule.brand];
  function approve(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    onSave({
      action: "schedule", brand: schedule.brand, enabled: true, initialReelIds: selected,
      startHour: Number(fields.get("start")), endHour: Number(fields.get("end")),
      syntheticMedia: fields.get("synthetic") === "yes",
      jasmineReviewed: fields.has("jasmine"), stuartApproved: fields.has("stuart"),
      communityGuidelinesAccepted: fields.has("community"), automaticPublicUploadsApproved: fields.has("public"),
    });
  }
  return (
    <section className="card" style={{ padding: 20 }}>
      <h2>{brandName}</h2>
      <p>{schedule.enabled ? "Brand mirror approved" : "Brand mirror paused"}</p>
      <form onSubmit={approve}>
        <label>Start hour (London) <input className="field__input" name="start" type="number" min="6" max="21" required defaultValue={schedule.start_hour} /></label>
        <label> End hour (London) <input className="field__input" name="end" type="number" min="7" max="23" required defaultValue={schedule.end_hour} /></label>
        <p>Initial videos</p>
        {reels.length === 0 && <p>No confirmed Premium Reel renders are available for review.</p>}
        {reels.map((reel) => <div key={reel.id} style={{ marginBottom: 12 }}>
          <label><input type="checkbox" checked={selected.includes(reel.id)} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((ids) => checked ? [...ids, reel.id] : ids.filter((id) => id !== reel.id));
          }} /> {reel.title}</label>
          <p>{reel.description}</p>
          <OutputPreview reel={reel} />
        </div>)}
        <label>Contains realistic altered or synthetic media <select name="synthetic" defaultValue={schedule.synthetic_media ? "yes" : "no"}><option value="yes">Yes</option><option value="no">No</option></select></label>
        <div><label><input required type="checkbox" name="jasmine" /> Jasmine reviewed the implementation.</label></div>
        <div><label><input required type="checkbox" name="stuart" /> Stuart approved the selected initial videos and this recurring publishing window.</label></div>
        <div><label><input required type="checkbox" name="public" /> Authorise automatic public YouTube uploads of this brand’s confirmed Premium Reels using the shown title and description format. These videos are not made for kids.</label></div>
        <div><label><input required type="checkbox" name="community" /> I confirm these uploads comply with YouTube’s Terms of Service and Community Guidelines.</label></div>
        <p>Please be sure not to violate others' copyright or privacy rights.</p>
        <button className="btn btn--primary" disabled={busy || !selected.length}>Save publishing approval</button>{" "}
        {schedule.enabled && <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => onSave({ action: "schedule", brand: schedule.brand, enabled: false })}>Pause new uploads</button>}
      </form>
    </section>
  );
}

export default function YouTubeShortsPage() {
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function refresh() {
    setReport(await shortsRequest({ query: "?candidates=true" }));
  }
  useEffect(() => { refresh().catch((caught) => setError(caught.message)); }, []);
  async function update(body) {
    setBusy(true);
    setError("");
    try {
      await shortsRequest({ body });
      await refresh();
    } catch (caught) { setError(caught.message); }
    finally { setBusy(false); }
  }
  return <main style={{ padding: 20 }}>
    <h1>YouTube Shorts</h1>
    <p>{report?.publicationEnabled ? "Production publishing switch is on." : "Automatic publishing is disabled."}</p>
    <p>Confirmed Premium Reels share one channel and publish in staggered London-time slots. Pausing a brand stops new uploads. Videos already scheduled in YouTube keep their scheduled time.</p>
    {error && <p role="alert">{error}</p>}
    <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => update({ action: "verify" })}>Verify channel and stored MP4s</button>
    {busy && <p role="status">Checking YouTube Shorts…</p>}
    {report?.connection?.checked_at && <section aria-label="Read-only verification">
      <p>{report.connection.ready ? report.connection.channel_name : report.connection.last_error}</p>
      {Object.entries(report.connection.asset_evidence || {}).map(([brand, evidence]) =>
        <p key={brand}>{names[brand]} · {evidence.accessible ? `${evidence.width} × ${evidence.height}, ${evidence.seconds}s MP4 verified` : evidence.reason}</p>)}
    </section>}
    <div style={{ display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 350px), 1fr))" }}>
      {report?.schedules.map((schedule) => <BrandControls key={schedule.brand} schedule={schedule} busy={busy}
        reels={report.previews.filter((reel) => reel.brand === schedule.brand)} onSave={update} />)}
    </div>
    {report?.jobs.length > 0 && <section>
      <h2>Recent YouTube deliveries</h2>
      <ul>{report.jobs.map((job) => <li key={job.reel_id}>
        {job.title} · {job.status} · {londonTime(job.publish_at)}
        {job.last_error && ` · ${job.last_error}`}
        {job.status === "published" && /^[A-Za-z0-9_-]{11}$/.test(job.video_id || "") &&
          <> · <a href={`https://www.youtube.com/shorts/${job.video_id}`}>Open Short</a></>}
      </li>)}</ul>
    </section>}
  </main>;
}
