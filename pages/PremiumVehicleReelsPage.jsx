import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildMarketingAccessHeaders,
  clearMarketingAccessKey,
  getStoredMarketingAccessKey,
  isMarketingAccessDenied,
  parseMarketingJsonResponse,
  saveMarketingAccessKey,
  validateMarketingAccessKey,
} from "../services/marketingAccess.js";
import "./premiumVehicleReels.css";

// Premium Reels workspace: manual generation of premium vehicle Reels (a per-vehicle opening joined
// to the brand's pre-rendered master commercial). Isolated from the Reel Factory, Daily Reels and
// all Buffer automation. Publishing is disabled; Reels can be previewed and downloaded only.

const API = "/api/premium-reels";
const BRANDS = [
  { key: "rent2buy", label: "Rent2Buy Vans" },
  { key: "vanfinance", label: "Van Finance Company" },
];

async function apiGet(params) {
  const response = await fetch(`${API}?${new URLSearchParams(params)}`, { headers: buildMarketingAccessHeaders({ Accept: "application/json" }) });
  return parseMarketingJsonResponse(response, "Premium Reels request failed.");
}

async function apiPost(body) {
  const response = await fetch(API, {
    method: "POST",
    headers: buildMarketingAccessHeaders({ "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify(body),
  });
  return parseMarketingJsonResponse(response, "Premium Reels request failed.");
}

const gbp = (n) => (Number.isFinite(n) ? `£${n.toLocaleString("en-GB", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}` : "—");
const incVat = (n) => Math.round(n * 1.2 * 100) / 100;
const seconds = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "—");
const megabytes = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1048576).toFixed(1)} MB` : "—");
const when = (iso) => {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
};

const STATUS_LABELS = { rendering: "Rendering", ready: "Ready", failed: "Failed", deleted: "Deleted", scheduled: "Scheduled in Buffer", published: "Published", handoff_failed: "Buffer handoff failed", needs_review: "Photo needs review" };
const AUTOMATION_COPY = {
  rent2buy: {
    title: "Rent2Buy automation",
    phrase: "APPROVE_RENT2BUY_PREMIUM_REELS",
    condition: "only after the £99 + VAT purchase-option wording has been confirmed against the contract",
  },
  vanfinance: {
    title: "Van Finance Company automation",
    phrase: "APPROVE_VFC_PREMIUM_REELS",
    condition: "only after the 9.9% representative APR and the representative-example requirement have been confirmed",
  },
};

/** A brand's automation: which renderer the Buffer worker uses, and what the automation has done. */
function AutomationPanel({ brand }) {
  const copy = AUTOMATION_COPY[brand];
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const load = useCallback(() => {
    apiGet({ action: "automation-status", brand }).then(setStatus).catch((err) => setMessage(err.message));
  }, [brand]);
  useEffect(load, [load]);
  async function save(body) {
    setBusy(true);
    setMessage("");
    try {
      await apiPost({ action: "automation-config", brand, ...body });
      load();
    } catch (err) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  }
  function approve() {
    const typed = window.prompt(`Approve ${copy.title.replace(" automation", "")} Premium Reel publishing ${copy.condition}. Type ${copy.phrase} to approve.`);
    if (typed === copy.phrase) save({ renderer: status?.renderer, approve: true, confirm: typed });
  }
  if (!status) return message ? <p className="premium-reels__small">{message}</p> : null;
  const s = status.stats || {};
  const premium = status.renderer === "premium";
  return (
    <div className="premium-reels__automation">
      <h3>{copy.title}</h3>
      <p>
        Renderer: <strong>{premium ? "Premium Reel Engine" : "Legacy generator"}</strong>
        {" · "}Publishing approval: <strong>{status.approved ? "approved" : "not approved"}</strong>
        {" · "}{status.gate?.premium ? "Buffer receives premium Reels." : "Buffer receives legacy Reels."}
      </p>
      <p className="premium-reels__small">
        {s.ready ?? 0} ready · {s.scheduled ?? 0} scheduled · {s.published24h ?? 0} published (24 h) · {s.rendered24h ?? 0} rendered, {s.failed24h ?? 0} failed (24 h) · {s.handoffFailures24h ?? 0} handoff problems · {s.validationFailures24h ?? 0} validation failures · {s.needsReview ?? 0} photos to review · average {s.averageRenderSeconds ?? "–"} s · {s.storedMegabytes ?? 0} MB stored
      </p>
      <div className="premium-reels__actions">
        <button type="button" className="button button--ghost" disabled={busy || !premium} onClick={() => save({ renderer: "legacy" })}>Use legacy renderer</button>
        <button type="button" className="button button--ghost" disabled={busy || premium} onClick={() => save({ renderer: "premium" })}>Use Premium Reel Engine</button>
        {!status.approved && <button type="button" className="button button--ghost" disabled={busy} onClick={approve}>Record publishing approval…</button>}
        {status.approved && <button type="button" className="button button--ghost" disabled={busy} onClick={() => save({ renderer: status.renderer, approve: false })}>Withdraw approval</button>}
      </div>
      {message && <p className="premium-reels__small" role="alert">{message}</p>}
    </div>
  );
}

function PremiumReelsWorkspace() {
  const [brand, setBrand] = useState("rent2buy");
  const [templates, setTemplates] = useState([]);
  const [stock, setStock] = useState([]);
  const [stockLoading, setStockLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedReg, setSelectedReg] = useState("");
  const [vehicleCheck, setVehicleCheck] = useState(null);
  const [vehicleLoading, setVehicleLoading] = useState(false);
  const [photoId, setPhotoId] = useState("");
  const [display, setDisplay] = useState({ make: "", model: "", derivative: "", sizeLabel: "" });
  const [rendering, setRendering] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const timer = useRef(null);

  const template = useMemo(() => templates.find((item) => item.brand === brand) || null, [templates, brand]);

  const loadJobs = useCallback(async () => {
    setJobsLoading(true);
    try {
      const data = await apiGet({ action: "jobs", brand });
      setJobs(data.jobs || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setJobsLoading(false);
    }
  }, [brand]);

  useEffect(() => {
    apiGet({ action: "templates" }).then((data) => setTemplates(data.templates || [])).catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    setSelectedReg("");
    setVehicleCheck(null);
    setResult(null);
    setStock([]);
    setStockLoading(true);
    apiGet({ action: "stock", brand })
      .then((data) => setStock(data.vehicles || []))
      .catch((err) => setError(err.message))
      .finally(() => setStockLoading(false));
    loadJobs();
  }, [brand, loadJobs]);

  useEffect(() => () => clearInterval(timer.current), []);

  const filteredStock = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return stock;
    return stock.filter((vehicle) => `${vehicle.registration} ${vehicle.title}`.toLowerCase().includes(term));
  }, [stock, search]);

  async function selectVehicle(registration) {
    setSelectedReg(registration);
    setVehicleCheck(null);
    setResult(null);
    setError("");
    setNotice("");
    if (!template?.ready) return;
    setVehicleLoading(true);
    try {
      const data = await apiGet({ action: "vehicle", brand, registration });
      setVehicleCheck(data);
      // The first listing photograph (banner included), as the website and legacy Reels use it.
      setPhotoId(data.primary?.id || "");
      setDisplay({ make: data.vehicle.make, model: data.vehicle.model, derivative: data.vehicle.derivative || "", sizeLabel: data.vehicle.sizeLabel || "" });
    } catch (err) {
      setError(err.message);
    } finally {
      setVehicleLoading(false);
    }
  }

  async function generate(force = false) {
    if (!vehicleCheck?.renderable || rendering) return;
    setRendering(true);
    setError("");
    setNotice("");
    setResult(null);
    setElapsed(0);
    const started = Date.now();
    timer.current = setInterval(() => setElapsed(Date.now() - started), 500);
    try {
      const data = await apiPost({
        action: "render",
        brand,
        registration: vehicleCheck.vehicle.registration,
        photoId,
        expectedFingerprint: vehicleCheck.fingerprint,
        display,
        force,
      });
      setResult(data.job);
      if (data.duplicate) setNotice("This exact Reel (same vehicle, photograph, prices and template) already exists, so it was not rendered again. Use “Render again” to make a fresh copy.");
    } catch (err) {
      setError(err.message);
    } finally {
      clearInterval(timer.current);
      setRendering(false);
      loadJobs();
    }
  }

  async function deleteJob(jobId) {
    if (!window.confirm("Delete this Reel's video file? Its history entry is kept and marked deleted.")) return;
    try {
      await apiPost({ action: "delete", jobId });
      if (result?.jobId === jobId) setResult(null);
      loadJobs();
    } catch (err) {
      setError(err.message);
    }
  }

  const live = vehicleCheck?.vehicle;
  const brandReady = Boolean(template?.ready);

  return (
    <div className="page-stack premium-reels">
      <section className="panel">
        <div className="panel__header">
          <div>
            <p className="eyebrow">Premium Reel Engine</p>
            <h2>Premium Reels</h2>
            <p className="premium-reels__lede">
              A dynamic opening for one vehicle (its own photograph, details and authoritative prices) joined to the brand’s pre-rendered master commercial. Only the opening is rendered; the master is reused.
            </p>
          </div>
        </div>
        <div className="notice-banner premium-reels__off">
          <strong>Publishing is off.</strong> Reels made here are for internal review and download only. Each brand's automation sends premium Reels to Buffer only when its Premium Reel Engine is selected and its publishing has been approved below; otherwise the legacy generator continues unchanged.
        </div>
        {AUTOMATION_COPY[brand] && <AutomationPanel key={brand} brand={brand} />}
        <div className="premium-reels__brands" role="tablist" aria-label="Brand">
          {BRANDS.map((item) => (
            <button key={item.key} type="button" role="tab" aria-selected={brand === item.key} className={`button ${brand === item.key ? "button--primary" : "button--ghost"}`} onClick={() => setBrand(item.key)}>
              {item.label}
            </button>
          ))}
        </div>
        {template && (
          <div className="premium-reels__template">
            <div>
              <span className={`status-pill premium-reels__pill premium-reels__pill--${template.ready ? "ready" : "pending"}`}>{template.ready ? `Template ${template.templateId} · v${template.version}` : "Template awaiting creative"}</span>
              <span className="premium-reels__pill premium-reels__pill--off status-pill">{template.status === "internal_review" ? "Internal review" : template.status.replace(/_/g, " ")}</span>
            </div>
            <p>{template.description}</p>
            {template.photoRule && <p className="premium-reels__small">Photograph rule: {template.photoRule}</p>}
            {template.publishBlockers?.length > 0 && (
              <ul className="premium-reels__blockers">
                {template.publishBlockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            )}
            {!template.ready && template.requiredInputs?.length > 0 && (
              <div className="premium-reels__required">
                <strong>Needed before this template can be built:</strong>
                <ul>
                  {template.requiredInputs.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {error && <div className="notice-banner notice-banner--error" role="alert">{error}</div>}
      {notice && <div className="notice-banner notice-banner--success">{notice}</div>}

      <div className="premium-reels__workspace">
        <section className="panel premium-reels__stock">
          <div className="panel__header">
            <h3>Vehicles</h3>
            <span className="premium-reels__small">{stockLoading ? "Loading…" : `${stock.length} active`}</span>
          </div>
          <input className="field__input" type="search" placeholder="Search registration or model" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search vehicles" />
          <ul className="premium-reels__list">
            {filteredStock.map((vehicle) => (
              <li key={vehicle.registration}>
                <button type="button" className={`premium-reels__vehicle ${selectedReg === vehicle.registration ? "is-selected" : ""}`} onClick={() => selectVehicle(vehicle.registration)}>
                  <span className="premium-reels__plate">{vehicle.plate}</span>
                  <span className="premium-reels__vtitle">{vehicle.title}</span>
                  <span className="premium-reels__small">{brand === "rent2buy" ? [vehicle.monthly, vehicle.initialRental && (/initial/i.test(vehicle.initialRental) ? vehicle.initialRental : `initial ${vehicle.initialRental}`)].filter(Boolean).join(" · ") : [vehicle.price, vehicle.vat].filter(Boolean).join(" · ")}</span>
                </button>
              </li>
            ))}
            {!stockLoading && filteredStock.length === 0 && <li className="empty-state">No vehicles match.</li>}
          </ul>
        </section>

        <section className="panel premium-reels__detail">
          {!selectedReg && <div className="empty-state">Choose a vehicle to check its live details and generate a premium Reel.</div>}
          {selectedReg && !brandReady && (
            <div className="empty-state">
              {BRANDS.find((item) => item.key === brand)?.label} Reels can be generated once its template has been designed and its finance wording approved. The vehicle list above is ready for it.
            </div>
          )}
          {selectedReg && brandReady && vehicleLoading && <div className="empty-state">Checking {selectedReg} on the live website…</div>}
          {live && (
            <>
              <div className="panel__header">
                <div>
                  <p className="eyebrow">{live.plate} · checked {when(live.checkedAt)}</p>
                  <h3>{live.title}</h3>
                </div>
                <a className="button button--ghost" href={live.sourceUrl} target="_blank" rel="noreferrer">Open van page</a>
              </div>
              {brand === "vanfinance" ? (
                <div className="premium-reels__facts">
                  <div><span>Retail price</span><strong>{live.retail || "—"}{live.vat === "plus" ? " + VAT" : live.vat === "none" ? " (no VAT)" : ""}</strong><em>As advertised on the website</em></div>
                  <div><span>Finance from</span><strong>{live.monthly ? `${live.monthly}/mo` : "—"}</strong><em>{live.example ? `HP over ${live.example.termMonths} months, ${live.example.deposit} deposit` : "Example not found"}</em></div>
                  <div><span>Total payable</span><strong>{live.example?.totalPayable || "—"}</strong><em>{template?.copy?.apr || ""}</em></div>
                  <div><span>Availability</span><strong className={live.available && vehicleCheck.activeInCrm ? "is-ok" : "is-bad"}>{live.available ? "Available on website" : live.stockStatus || "Unknown"}</strong><em>{vehicleCheck.activeInCrm ? "Active in CRM stock" : "Not active in CRM stock"}</em></div>
                </div>
              ) : (
              <div className="premium-reels__facts">
                <div><span>Monthly rental</span><strong>{gbp(live.monthlyExVat)} + VAT</strong><em>{gbp(incVat(live.monthlyExVat))} inc VAT</em></div>
                <div><span>Initial rental</span><strong>{gbp(live.initialExVat)} + VAT</strong><em>{gbp(incVat(live.initialExVat))} inc VAT</em></div>
                <div><span>Term</span><strong>{live.termMonths ? `${live.termMonths} months` : "—"}</strong><em>{template?.copy?.mileageBasis ? `Price based on ${template.copy.mileageBasis}` : ""}</em></div>
                <div><span>Availability</span><strong className={live.available && vehicleCheck.activeInCrm ? "is-ok" : "is-bad"}>{live.available ? "Available on website" : live.stockStatus || "Unknown"}</strong><em>{vehicleCheck.activeInCrm ? "Active in CRM stock" : "Not active in CRM stock"}</em></div>
              </div>
              )}
              <p className="premium-reels__small">Prices and availability are read live from the {brand === "vanfinance" ? "Van Finance Company" : "Rent2Buy"} website and checked again before and after rendering. They cannot be edited here.</p>
              {vehicleCheck.problems?.length > 0 && (
                <ul className="notice notice--error premium-reels__problems">
                  {vehicleCheck.problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              )}

              <h4>Photograph</h4>
              <p className="premium-reels__small">Shown whole in the Reel (contain fit): never cropped, stretched or extended. The first listing photograph, banner included, is always used, as on the website and in legacy Reels.</p>
              <div className="premium-reels__photos">
                {live.photos.slice(0, 1).map((photo) => (
                  <div key={photo.id} className="premium-reels__photo is-selected" title="First listing photograph (used for every Reel)">
                    <img src={photo.thumb} alt="First listing photograph" loading="lazy" />
                  </div>
                ))}
              </div>

              <h4>Display text</h4>
              <p className="premium-reels__small">Read from the website title. Shorten wording here if needed; prices are not editable.</p>
              <div className="field-grid premium-reels__fields">
                {[
                  ["make", "Make", 30],
                  ["model", "Model", 24],
                  ["derivative", "Derivative", 60],
                  ...(brand === "rent2buy" ? [["sizeLabel", "Size label", 24]] : []),
                ].map(([field, label, max]) => (
                  <label key={field} className="field">
                    <span className="field__label">{label}</span>
                    <input className="field__input" value={display[field] || ""} maxLength={max} disabled={rendering} onChange={(event) => setDisplay((prev) => ({ ...prev, [field]: event.target.value }))} />
                  </label>
                ))}
              </div>

              <div className="card-actions premium-reels__actions">
                <button type="button" className="button button--primary" disabled={!vehicleCheck.renderable || !photoId || rendering} onClick={() => generate(false)}>
                  {rendering ? `Rendering… ${seconds(elapsed)}` : "Generate premium Reel"}
                </button>
                {result && !rendering && (
                  <button type="button" className="button button--ghost" onClick={() => generate(true)}>Render again</button>
                )}
                <span className="premium-reels__small">{rendering ? "Rendering the vehicle opening and joining it to the master. This usually takes one to two minutes; keep this page open." : "Typical time: 1–2 minutes."}</span>
              </div>
            </>
          )}

          {result?.output?.url && (
            <div className="premium-reels__result">
              <video src={result.output.url} controls playsInline preload="metadata" />
              <div>
                <h4>{result.plate} · {result.vehicle?.model}</h4>
                <dl>
                  <dt>Length</dt><dd>{result.output.durationSeconds} s · {result.output.width}×{result.output.height}</dd>
                  <dt>File</dt><dd>{megabytes(result.output.sizeBytes)}</dd>
                  <dt>Processing</dt><dd>{seconds(result.processingMs)}</dd>
                  {result.resources ? (<><dt>Compute</dt><dd>{seconds(result.resources.totalCpuMs)} CPU on {result.resources.vcpus} vCPU · peak memory {result.resources.instanceMemoryPeakMb ?? result.resources.nodePeakRssMb} MB{result.resources.memoryLimitMb ? ` of ${result.resources.memoryLimitMb} MB` : ""}</dd></>) : null}
                  {result.tempCleanup ? (<><dt>Temporary files</dt><dd>{result.tempCleanup.workDirRemoved ? "Removed" : "Not removed"}{Number.isFinite(result.tempCleanup.leftoverWorkDirs) ? ` · ${result.tempCleanup.leftoverWorkDirs} left in tmp` : ""}</dd></>) : null}
                  <dt>Seamless join</dt><dd>{result.checks?.seamPsnr ? `${result.checks.seamPsnr} dB match at the cut` : "—"}</dd>
                  <dt>Template</dt><dd>{result.templateId} v{result.templateVersion}</dd>
                  <dt>Publishing</dt><dd>Disabled (internal review)</dd>
                </dl>
                <a className="button button--primary" href={result.output.downloadUrl || result.output.url} download>Download MP4</a>
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="panel">
        <div className="panel__header">
          <h3>History</h3>
          <button type="button" className="button button--ghost" onClick={loadJobs} disabled={jobsLoading}>{jobsLoading ? "Refreshing…" : "Refresh"}</button>
        </div>
        <div className="premium-reels__table-wrap">
          <table className="premium-reels__table">
            <thead>
              <tr>
                <th>Started</th>
                <th>Vehicle</th>
                <th>Prices</th>
                <th>Template</th>
                <th>Status</th>
                <th>Processing</th>
                <th>Details</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.jobId}>
                  <td>{when(job.startedAt)}</td>
                  <td><strong>{job.plate}</strong><br /><span className="premium-reels__small">{[job.vehicle?.make, job.vehicle?.model].filter(Boolean).join(" ")}</span></td>
                  <td>{job.brand === "vanfinance" ? `${job.vehicle?.retail || "—"}${job.vehicle?.vat === "plus" ? " + VAT" : ""} · ${job.vehicle?.monthly || "—"}/mo` : `${gbp(job.vehicle?.monthlyExVat)} pm · ${gbp(job.vehicle?.initialExVat)} initial (ex VAT)`}</td>
                  <td>{job.templateId} v{job.templateVersion}</td>
                  <td><span className={`status-pill premium-reels__pill premium-reels__pill--${job.status}`}>{STATUS_LABELS[job.status] || job.status}</span></td>
                  <td>{seconds(job.processingMs)}</td>
                  <td className="premium-reels__small">
                    {job.status === "failed" && <span className="is-bad">{job.error?.message}</span>}
                    {job.status === "ready" && `${megabytes(job.output?.sizeBytes)} · join ${job.checks?.seamPsnr ?? "—"} dB`}
                    {job.status === "deleted" && (job.deletedReason === "retention" ? "Removed by storage limit" : "Video deleted")}
                    {job.status === "rendering" && "In progress"}
                  </td>
                  <td className="premium-reels__row-actions">
                    {job.status === "ready" && job.output?.url && (
                      <>
                        <button type="button" className="button button--ghost" onClick={() => setResult(job)}>Preview</button>
                        <a className="button button--ghost" href={job.output.downloadUrl || job.output.url} download>Download</a>
                        <button type="button" className="button button--danger" onClick={() => deleteJob(job.jobId)}>Delete</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {!jobsLoading && jobs.length === 0 && (
                <tr><td colSpan={8} className="empty-state">No premium Reels yet for this brand.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

export default function PremiumVehicleReelsPage() {
  const [accessStatus, setAccessStatus] = useState(() => (getStoredMarketingAccessKey() ? "checking" : "locked"));
  const [accessKey, setAccessKey] = useState("");
  const [accessError, setAccessError] = useState("");

  useEffect(() => {
    let active = true;
    const stored = getStoredMarketingAccessKey();
    if (!stored) return undefined;
    validateMarketingAccessKey(stored)
      .then(() => { if (active) setAccessStatus("unlocked"); })
      .catch((caught) => {
        clearMarketingAccessKey();
        if (!active) return;
        setAccessStatus("locked");
        setAccessError(isMarketingAccessDenied(caught) ? "Your saved access is not valid for this deployment." : caught.message);
      });
    return () => { active = false; };
  }, []);

  async function unlock(event) {
    event.preventDefault();
    setAccessError("");
    const key = accessKey.trim();
    try {
      await validateMarketingAccessKey(key);
      saveMarketingAccessKey(key);
      setAccessKey("");
      setAccessStatus("unlocked");
    } catch (caught) {
      clearMarketingAccessKey();
      setAccessStatus("locked");
      setAccessError(isMarketingAccessDenied(caught) ? "Access key not recognised." : caught.message);
    }
  }

  if (accessStatus === "unlocked") return <PremiumReelsWorkspace />;
  return (
    <div className="page-stack premium-reels">
      <section className="panel">
        <p className="eyebrow">Protected internal tool</p>
        <h2>Premium Reels</h2>
        <p className="premium-reels__lede">Unlock with the existing Marketing CRM access key.</p>
        {accessStatus === "checking" ? (
          <div className="notice">Validating protected access…</div>
        ) : (
          <form className="field-grid" onSubmit={unlock}>
            <label className="field">
              <span className="field__label">Marketing CRM access key</span>
              <input className="field__input" type="password" autoComplete="off" value={accessKey} onChange={(event) => setAccessKey(event.target.value)} />
            </label>
            <div className="card-actions" style={{ alignSelf: "end" }}>
              <button type="submit" className="button button--primary">Unlock</button>
            </div>
            {accessError ? <div className="notice notice--error">{accessError}</div> : null}
          </form>
        )}
      </section>
    </div>
  );
}
