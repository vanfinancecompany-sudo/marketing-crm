import { useEffect, useState } from "react";
import { buildMarketingAccessHeaders, parseMarketingJsonResponse } from "../services/marketingAccess.js";
import { parseCsv } from "../utils/contactCleaning.js";

async function request(action, payload = {}) {
  const response = await fetch("/api/rent2buy-contact-recovery", {
    method: "POST",
    headers: buildMarketingAccessHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ action, ...payload }),
  });
  return parseMarketingJsonResponse(response, "Rent2Buy Contact Verification is unavailable.");
}

function downloadFile(filename, csv) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export default function Rent2BuyContactRecovery() {
  const [counts, setCounts] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [confirmEligibility, setConfirmEligibility] = useState(false);

  useEffect(() => {
    let mounted = true;
    request("status").then(result => {
      if (mounted) setCounts(result.counts);
    }).catch(failure => {
      if (mounted) { setError(true); setMessage(failure.message); }
    });
    return () => { mounted = false; };
  }, []);

  async function run(action, payload) {
    setBusy(true);
    setConfirmEligibility(false);
    setError(false);
    setMessage("");
    try {
      const result = await request(action, payload);
      if (action === "download_all") {
        if (result.count) downloadFile(result.filename, result.csv);
        if (result.limited) setError(true);
        setMessage(!result.count ? "No contacts are awaiting verification."
          : result.limited ? "Limit reached: downloaded the first " + result.count + " of " + (result.counts?.pending ?? "more") + " outstanding contacts (maximum " + result.limit + " per file). Upload these results, then download again for the rest."
          : "Downloaded " + result.count + " outstanding contacts. Upload the Verifalia results when cleaning is complete.");
      } else if (action === "upload") {
        setMessage("Recorded " + result.recorded + " verification results.");
      } else if (action === "import") {
        setConfirmEligibility(false);
        setMessage("Added " + result.imported + " eligible contacts to the Rent2Buy audience.");
      }
      setCounts(result.counts || (await request("status")).counts);
    } catch (failure) {
      setError(true);
      setMessage(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function upload(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv") || file.size > 1_000_000) {
      setError(true);
      setMessage("Choose a Verifalia CSV smaller than 1 MB.");
      return;
    }
    try {
      await run("upload", { rows: parseCsv(await file.text()) });
    } catch (failure) {
      setError(true);
      setMessage(failure.message);
    }
  }

  return <section className="panel" style={{ padding: 16 }} aria-labelledby="rent2buy-recovery-title">
    <div className="panel__header">
      <div>
        <h3 id="rent2buy-recovery-title">Rent2Buy Contact Verification</h3>
        <p>Each week, download all outstanding contacts for Verifalia, then upload the results. Contacts stay outstanding until their results are uploaded, and deliverable contacts stay here until you confirm marketing eligibility.</p>
      </div>
    </div>
    {counts && <dl className="field-grid">
      <div><dt>Awaiting verification</dt><dd>{counts.pending}</dd></div>
      <div><dt>Verified deliverable</dt><dd>{counts.verified}</dd></div>
      <div><dt>Imported to Rent2Buy</dt><dd>{counts.imported}</dd></div>
    </dl>}
    <div className="card-actions">
      <button className="button button--primary" type="button" disabled={busy || !counts?.pending} onClick={() => run("download_all")}>Download all outstanding contacts</button>
      <button className="button button--ghost" type="button" disabled={busy} onClick={() => run("status", { sync: true })}>Refresh contacts</button>
    </div>
    <label className="field" style={{ marginTop: 12 }}>
      <span className="field__label">Upload Verifalia results</span>
      <input className="field__input" type="file" accept=".csv,text/csv" disabled={busy || !counts} onChange={upload} />
    </label>
    {counts?.ready > 0 && <div style={{ marginTop: 12 }}>
      <label>
        <input type="checkbox" checked={confirmEligibility} disabled={busy} onChange={event => setConfirmEligibility(event.target.checked)} />
        {" "}I confirm these {counts.ready} contacts are eligible for Rent2Buy marketing.
      </label>
      <div className="card-actions">
        <button className="button button--primary" type="button" disabled={busy || !confirmEligibility}
          onClick={() => run("import", { confirmEligibility, expectedReady: counts.ready })}>Add verified contacts to Rent2Buy</button>
      </div>
    </div>}
    {message && <p className={error ? "notice notice--error" : "notice"} role={error ? "alert" : "status"}>{message}</p>}
  </section>;
}
