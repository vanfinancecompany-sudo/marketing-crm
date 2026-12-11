import { useState } from "react";
import { buildMarketingAccessHeaders } from "../services/marketingAccess.js";

function money(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `£${number.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatFieldSummary(fields = {}) {
  return Object.entries(fields)
    .map(([key, value]) => `${key}: ${value === undefined || value === null || value === "" ? "blank" : value}`)
    .join(" · ");
}

function FinanceCalculationRow({ label, illustration }) {
  if (!illustration) {
    return (
      <div style={{ fontSize: 11, color: "#475569" }}>
        <strong>{label}:</strong> Not calculable (unverified VAT treatment)
      </div>
    );
  }
  return (
    <div style={{ fontSize: 11, color: "#1e293b" }}>
      <strong>{label}:</strong> Cash {money(illustration.cashPrice)}
      {illustration.vatAmount > 0 ? ` (incl. ${money(illustration.vatAmount)} VAT)` : " (no VAT added)"}
      {" · "}Default deposit {money(illustration.defaultDeposit)}
      {" · "}Financed {money(illustration.amountFinanced)}
      {" · "}Est. £{illustration.monthlyRounded}/mo ({illustration.months}m @ {illustration.apr}% APR)
    </div>
  );
}

export default function StockWatchVatCard({ record, onApplied }) {
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState(null);
  const [typedReg, setTypedReg] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  async function requestVat(action, options = {}) {
    setBusy(action);
    setError("");
    try {
      const response = await fetch("/api/dealerkit-vat-update", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buildMarketingAccessHeaders() },
        body: JSON.stringify({
          action,
          pipeline: "finance",
          registration: record.registration,
          supplierStockId: record.supplierStockId,
          ...options,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(payload.message || "Finance Vans VAT request failed.");
      }

      if (action === "preview") {
        setPreview(payload);
        setTypedReg("");
        return;
      }

      if (payload.verified !== true) {
        throw new Error("Live Wix VAT verification did not complete. The discrepancy remains open.");
      }

      setPreview(null);
      setSuccess(
        `Live Wix VAT verified (${payload.targetWixVatText}) across ${payload.changedRecords} collection(s). Refreshing Stock Watch...`,
      );
      if (onApplied) await onApplied();
    } catch (cause) {
      setError(cause?.message || "Finance Vans VAT update failed.");
      if (action === "apply") setPreview(null);
    } finally {
      setBusy("");
    }
  }

  const normalizedTyped = typedReg.replace(/[^A-Z0-9]/g, "");
  const retailDiffersFromDealerKit = Number.isFinite(record.dealerRetailPrice)
    && Number.isFinite(record.retailPrice)
    && record.dealerRetailPrice !== record.retailPrice;

  return (
    <article
      className="vansco-card"
      data-vat-pipeline="finance"
      data-vat-registration={record.registration}
      data-vat-priority={record.priority || "standard"}
    >
      <div className="vansco-card__image-wrap">
        {record.imageUrl
          ? <img src={record.imageUrl} alt={record.title || "Vehicle"} className="vansco-card__image" />
          : <div className="vansco-card__image vansco-card__image--placeholder">No image</div>}
      </div>
      <div className="vansco-card__body">
        <div className="vansco-card__badges">
          <span className="tag">Finance Vans</span>
          <span className="status-pill">VAT Discrepancy</span>
          {record.highRiskUnderstatedVat ? (
            <span
              className="status-pill"
              style={{ background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}
            >
              Advertised without + VAT
            </span>
          ) : null}
        </div>
        <h3>{record.title || "Untitled vehicle"}</h3>
        <div className="vehicle-card__meta">Registration: <strong>{record.registration}</strong></div>
        <div className="vehicle-card__meta"><strong>Retail price:</strong> {record.retailPriceText}</div>
        {retailDiffersFromDealerKit ? (
          <div className="vehicle-card__meta">
            DealerKit retail: {record.dealerRetailPriceText} (Update VAT preserves the retail figure; review Price differences separately)
          </div>
        ) : null}
        <div className="vehicle-card__meta"><strong>DealerKit VAT status:</strong> {record.dealerVatLabel}</div>
        <div className="vehicle-card__meta"><strong>Van Finance advertised VAT:</strong> {record.wixVatLabel}</div>

        <div className="card-actions">
          {!success && (
            <button
              className="button button--primary"
              type="button"
              disabled={Boolean(busy)}
              onClick={() => requestVat("preview")}
            >
              {busy === "preview" ? "Checking DealerKit and Wix..." : "Update VAT"}
            </button>
          )}
          {record.localStockUrl ? (
            <a className="button button--ghost" href={record.localStockUrl} target="_blank" rel="noreferrer">
              View published vehicle
            </a>
          ) : null}
          {record.stockUrl ? (
            <a className="button button--ghost" href={record.stockUrl} target="_blank" rel="noreferrer">
              Open DealerKit vehicle
            </a>
          ) : null}
        </div>

        {preview && (
          <div
            data-vat-preview="true"
            style={{
              marginTop: 10,
              border: "1px solid #cbd5e1",
              borderRadius: 10,
              padding: 12,
              background: "#fff",
              display: "grid",
              gap: 8,
              fontSize: 12,
            }}
          >
            <strong>Confirm Finance Vans VAT update: {preview.wixVatLabel} → {preview.targetWixVatText}</strong>
            <div>
              Retail price: <strong>{preview.retailPriceText}</strong> · Target Wix VAT: <strong>{preview.targetWixVatText}</strong> · Published collections to update: <strong>{preview.changedRecords}</strong> (of {preview.checkedCollections} checked)
            </div>

            <div style={{ padding: 8, borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", display: "grid", gap: 4 }}>
              <strong style={{ fontSize: 11 }}>Finance calculation impact (9.9% APR / 60 months)</strong>
              <FinanceCalculationRow label="Current website" illustration={preview.financeBefore} />
              <FinanceCalculationRow label="After Update VAT" illustration={preview.financeAfter} />
            </div>

            {(preview.targets || []).map((target) => (
              <div key={target.collectionId} style={{ paddingTop: 4, borderTop: "1px solid #f1f5f9" }}>
                <strong>{target.collectionLabel || target.collectionId}</strong> ({target.collectionId})
                <div>Current Wix: {formatFieldSummary(target.current)}</div>
                <div>Proposed Wix: {formatFieldSummary(target.proposed)}</div>
              </div>
            ))}

            {preview.reviewHold ? (
              <div style={{ padding: 8, borderRadius: 8, background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: 11 }}>
                <strong>Historic review note:</strong> {preview.reviewHold.issue} {preview.reviewHold.check}
              </div>
            ) : null}

            <div style={{ fontSize: 11, color: "#475569" }}>{preview.warning}</div>

            {preview.canApply && preview.writesEnabled ? (
              <>
                <label style={{ display: "grid", gap: 4 }}>
                  <span>Type the full registration ({record.registration}) to approve this live VAT update</span>
                  <input
                    className="field__input"
                    value={typedReg}
                    onChange={(event) => setTypedReg(event.target.value.toUpperCase())}
                    placeholder={record.registration}
                    aria-label="Confirm vehicle registration for VAT update"
                  />
                </label>
                <div className="card-actions">
                  <button
                    className="button button--primary"
                    type="button"
                    disabled={Boolean(busy) || normalizedTyped !== record.registration}
                    onClick={() => requestVat("apply", {
                      fingerprint: preview.fingerprint,
                      confirmRegistration: typedReg,
                    })}
                  >
                    {busy === "apply" ? "Updating and verifying live Wix..." : "Confirm Update VAT"}
                  </button>
                  <button
                    className="button button--ghost"
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => { setPreview(null); setTypedReg(""); }}
                  >
                    Cancel
                  </button>
                </div>
              </>
            ) : preview.canApply ? (
              <div role="status" style={{ padding: "9px 11px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 8, color: "#9a3412", fontWeight: 700 }}>
                Preview only. Finance Vans VAT writes are currently disabled by configuration.
              </div>
            ) : (
              <div>Published Wix Finance records already match DealerKit VAT status. No update is required.</div>
            )}
          </div>
        )}

        {error && <div className="error-banner" role="alert">{error}</div>}
        {success && <div className="success-banner" role="status">{success}</div>}
      </div>
    </article>
  );
}
