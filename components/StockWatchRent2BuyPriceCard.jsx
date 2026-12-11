import { useEffect, useState } from "react";
import { buildMarketingAccessHeaders } from "../services/marketingAccess.js";

function wholeMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `£${number.toLocaleString("en-GB", { maximumFractionDigits: 0 })}`;
}

function money2(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `£${number.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatFieldSummary(fields = {}) {
  return Object.entries(fields)
    .map(([key, value]) => `${key}: ${value === undefined || value === null || value === "" ? "blank" : value}`)
    .join(" · ");
}

function formatPriceBasisBadge(record = {}) {
  const category = record.priceBasisCategory || "";
  if (category === "confirmed_retail_change") {
    const num = Number(record.confirmedRetailDelta ?? record.retailPriceDelta);
    if (Number.isFinite(num) && Math.abs(num) >= 1) {
      return num < 0
        ? `Confirmed retail reduction (-${wholeMoney(Math.abs(num))})`
        : `Confirmed retail increase (+${wholeMoney(num)})`;
    }
    return "Confirmed retail change";
  }
  if (category === "legacy_matrix_difference" || record.legacyPreMatrix) {
    return "Legacy pre-matrix pricing";
  }
  if (category === "term_eligibility_change") {
    return record.currentTermMonths && record.proposedTermMonths
      ? `Term eligibility change (${record.currentTermMonths}m → ${record.proposedTermMonths}m)`
      : "Term eligibility change";
  }
  if (category === "estimated_retail_drift") {
    const num = Number(record.estimatedRetailDelta ?? record.retailPriceDelta);
    if (Number.isFinite(num) && Math.abs(num) >= 25) {
      return `Estimated retail drift (${num < 0 ? "-" : "+"}${wholeMoney(Math.abs(num))} inferred)`;
    }
    return "Estimated retail drift (inferred)";
  }
  return "Matrix realignment";
}

function existingRetailHeading(record = {}) {
  if (record.retailPriceChangeConfirmed || record.priceBasisCategory === "confirmed_retail_change") {
    return "Confirmed prior retail price:";
  }
  if (record.priceBasisCategory === "legacy_matrix_difference" || record.legacyPreMatrix) {
    return "Prior retail basis:";
  }
  if (record.priceBasisCategory === "term_eligibility_change") {
    return "Existing retail / term basis:";
  }
  return "Estimated prior retail (inferred from matrix):";
}

export default function StockWatchRent2BuyPriceCard({ record, onApplied }) {
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState(null);
  const [typedReg, setTypedReg] = useState("");
  const [pendingPublicVerify, setPendingPublicVerify] = useState(record.pendingPublicVerification || null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    setPendingPublicVerify(record.pendingPublicVerification || null);
  }, [record.registration, record.pendingPublicVerification]);

  async function requestUpdate(action, options = {}) {
    setBusy(action);
    setError("");
    try {
      const response = await fetch("/api/dealerkit-rent2buy-price-update", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buildMarketingAccessHeaders() },
        body: JSON.stringify({
          action,
          pipeline: "rent2buy",
          registration: record.registration,
          supplierStockId: record.supplierStockId,
          ...options,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(payload.message || "Rent2Buy price update request failed.");
      }

      if (action === "preview") {
        setPreview(payload);
        setTypedReg("");
        return;
      }

      if (payload.verified === true) {
        setPreview(null);
        setPendingPublicVerify(null);
        setSuccess(
          `Verified live on Wix, Van Finance Company Rent2Buy, and Rent2BuyVans.co.uk (£${payload.proposedMonthlyExVat} +VAT/mo). Refreshing Stock Watch...`,
        );
        if (onApplied) await onApplied(record.registration, payload);
        return;
      }

      if (payload.wixVerified === true) {
        const pendingState = payload.pendingPublicVerification || payload.publicWebsiteVerification || {
          error: "Public Rent2Buy websites have not yet confirmed the updated pricing.",
        };
        setPreview(null);
        setPendingPublicVerify(pendingState);
        if (onApplied) await onApplied(record.registration, { ...payload, pendingPublicVerification: pendingState });
        return;
      }

      throw new Error(payload.message || "Live Rent2Buy verification did not complete. The discrepancy remains open.");
    } catch (cause) {
      setError(cause?.message || "Rent2Buy price update failed.");
      if (action === "apply") setPreview(null);
    } finally {
      setBusy("");
    }
  }

  const normalizedTyped = typedReg.replace(/[^A-Z0-9]/g, "");
  const priceBasisBlockers = Array.isArray(preview?.priceBasis?.blockers) ? preview.priceBasis.blockers : [];
  const priceBasisOk = preview?.priceBasis?.ok === true && !preview?.protectedSpecial;
  const canConfirm = Boolean(
    preview?.canApply
    && preview?.writesEnabled
    && !preview?.previewOnly
    && priceBasisOk
    && normalizedTyped === record.registration,
  );
  const changeLabel = formatPriceBasisBadge(record);
  const retailHeading = existingRetailHeading(record);
  const confirmedDelta = record.retailPriceChangeConfirmed
    ? Number(record.confirmedRetailDelta ?? record.retailPriceDelta)
    : null;
  const estimatedDelta = !record.retailPriceChangeConfirmed && record.priceBasisCategory === "estimated_retail_drift"
    ? Number(record.estimatedRetailDelta ?? record.retailPriceDelta)
    : null;

  return (
    <article
      className="vansco-card"
      data-rent2buy-price-pipeline="rent2buy"
      data-rent2buy-price-registration={record.registration}
    >
      <div className="vansco-card__image-wrap">
        {record.imageUrl
          ? <img src={record.imageUrl} alt={record.title || "Vehicle"} className="vansco-card__image" />
          : <div className="vansco-card__image vansco-card__image--placeholder">No image</div>}
      </div>
      <div className="vansco-card__body">
        <div className="vansco-card__badges">
          <span className="tag">Rent2Buy Vans</span>
          <span className="status-pill">Price difference</span>
          <span className="tag">{changeLabel}</span>
          {pendingPublicVerify ? (
            <span
              className="status-pill"
              style={{ background: "#fffbeb", color: "#92400e", border: "1px solid #fde68a" }}
            >
              Awaiting dual-website verification
            </span>
          ) : null}
        </div>
        <h3>{record.title || "Untitled vehicle"}</h3>
        <div className="vehicle-card__meta">Registration: <strong>{record.registration}</strong></div>
        <div className="vehicle-card__meta">
          <strong>{retailHeading}</strong> {record.existingUnderlyingRetailLabel || record.existingUnderlyingRetailText}
        </div>
        <div className="vehicle-card__meta">
          <strong>Latest DealerKit retail price:</strong> {record.dealerRetailPriceText}
          {Number.isFinite(confirmedDelta) && Math.abs(confirmedDelta) >= 1
            ? ` (confirmed ${confirmedDelta < 0 ? "-" : "+"}${wholeMoney(Math.abs(confirmedDelta))})`
            : Number.isFinite(estimatedDelta) && Math.abs(estimatedDelta) >= 25
              ? ` (estimated ${estimatedDelta < 0 ? "-" : "+"}${wholeMoney(Math.abs(estimatedDelta))} vs inferred matrix retail)`
              : ""}
        </div>
        <div className="vehicle-card__meta">
          <strong>Monthly rental (+VAT):</strong> {wholeMoney(record.currentMonthlyExVat)}/mo → <strong>{wholeMoney(record.proposedMonthlyExVat)}/mo</strong>
          {record.proposedInitialExVat ? ` · Initial: ${wholeMoney(record.currentInitialExVat)} → ${wholeMoney(record.proposedInitialExVat)} +VAT` : ""}
          {record.proposedTermMonths ? ` · Term: ${record.currentTermMonths ? `${record.currentTermMonths}m → ` : ""}${record.proposedTermMonths}m` : ""}
        </div>

        <div className="card-actions">
          {!success && !pendingPublicVerify && (
            <button
              className="button button--primary"
              type="button"
              disabled={Boolean(busy)}
              onClick={() => requestUpdate("preview")}
            >
              {busy === "preview" ? "Checking DealerKit and Rent2Buy Wix..." : "Update Price"}
            </button>
          )}
          {pendingPublicVerify && !success && (
            <button
              className="button button--primary"
              type="button"
              disabled={Boolean(busy)}
              onClick={() => requestUpdate("verify_public")}
            >
              {busy === "verify_public" ? "Checking both Rent2Buy websites..." : "Re-check both Rent2Buy websites"}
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

        {pendingPublicVerify && !success ? (
          <div
            role="status"
            style={{
              marginTop: 10,
              padding: "10px 12px",
              background: "#fffbeb",
              border: "1px solid #fde68a",
              borderRadius: 8,
              color: "#92400e",
              fontSize: 12,
              display: "grid",
              gap: 4,
            }}
          >
            <strong>Rent2Buy Wix CMS updated &amp; verified — awaiting live verification on both websites</strong>
            <div>{pendingPublicVerify.error || "Van Finance Company Rent2Buy and Rent2BuyVans.co.uk have not both confirmed the new pricing yet."}</div>
            <div style={{ fontSize: 11 }}>
              VFC page: {pendingPublicVerify.vfcVerified ? "Verified" : `Observed £${pendingPublicVerify.observedVfcMonthly ?? "?"}/mo`}
              {" · "}VFC calculator: {pendingPublicVerify.vfcCalculatorVerified ? "Verified" : "Unverified"}
              {" · "}Rent2BuyVans page: {pendingPublicVerify.standaloneVerified ? "Verified" : `Observed £${pendingPublicVerify.observedStandaloneMonthly ?? "?"}/mo`}
              {" · "}Rent2BuyVans calculator: {pendingPublicVerify.standaloneCalculatorVerified ? "Verified" : "Unverified"}
              {pendingPublicVerify.crmMirrorSynced === false ? " · CRM rent_vehicles mirror: Failed (pending retry)" : ""}
            </div>
          </div>
        ) : null}

        {preview && (
          <div
            data-rent2buy-price-preview="true"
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
            <strong>
              Confirm Rent2Buy Update Price: {wholeMoney(preview.currentMonthlyExVat)} +VAT/mo → {wholeMoney(preview.proposedMonthlyExVat)} +VAT/mo
            </strong>
            <div style={{ display: "grid", gap: 3 }}>
              <div>
                {existingRetailHeading(preview)} <strong>{preview.existingUnderlyingRetailLabel || preview.existingUnderlyingRetailText}</strong>
                {" · "}Latest verified DealerKit retail: <strong>{preview.dealerRetailPriceText}</strong>
              </div>
              <div>
                Proposed default rental (1,000 mi/mo · {preview.proposedTermMonths}m):{" "}
                <strong>{wholeMoney(preview.proposedMonthlyExVat)} +VAT ({money2(preview.proposedMonthlyIncVat)} inc VAT)/mo</strong>
                {" · "}Initial rental:{" "}
                <strong>{wholeMoney(preview.proposedInitialExVat)} +VAT ({money2(preview.proposedInitialIncVat)} inc VAT)</strong>
              </div>
              {preview.matrixPreview?.initialRentalOptionsExVat?.length ? (
                <div style={{ fontSize: 11, color: "#334155" }}>
                  Initial rental options (+VAT): {preview.matrixPreview.initialRentalOptionsExVat.map((v) => wholeMoney(v)).join(" / ")}
                </div>
              ) : null}
              {preview.matrixPreview?.mileageBands?.length ? (
                <div style={{ fontSize: 11, color: "#334155" }}>
                  Matrix bands (+VAT/mo):{" "}
                  {preview.matrixPreview.mileageBands.map((b) => `${b.milesPerMonth.toLocaleString("en-GB")} mi (${b.maximumTermMonths}m): ${wholeMoney(b.monthlyExVat)}`).join(" · ")}
                </div>
              ) : null}
              <div>
                Published Rent2Buy collections to update: <strong>{preview.changedRecords}</strong> (of {preview.checkedCollections} checked)
              </div>
            </div>

            {preview.listingDetailComparison ? (
              <div style={{ padding: 8, borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: 11, display: "grid", gap: 3 }}>
                <strong>Live Shared Rent2Buy Wix CMS (Listing vs Detail)</strong>
                <div>
                  ALLRENT2BUYVANS: {preview.listingDetailComparison.listing.mth || "blank"} · {preview.listingDetailComparison.listing.weekly || "blank"}
                  {preview.listingDetailComparison.listing.weeklyPrice1 ? ` · weeklyPrice1: ${preview.listingDetailComparison.listing.weeklyPrice1}` : ""}
                  {" · "}{preview.listingDetailComparison.listing.initialRental || "blank"}
                </div>
                <div>
                  VANPAGES: {preview.listingDetailComparison.detail.monthlyPayments || "blank"} · {preview.listingDetailComparison.detail.numberOfMonths || "blank"} · {preview.listingDetailComparison.detail.intialRentalCharge || "blank"}
                </div>
              </div>
            ) : null}

            {(preview.targets || []).map((target) => (
              <div key={target.collectionId} style={{ paddingTop: 4, borderTop: "1px solid #f1f5f9" }}>
                <strong>{target.collectionLabel || target.collectionId}</strong> ({target.collectionId} · Item {target.itemId})
                <div>Current Wix: {formatFieldSummary(target.current)}</div>
                <div>Proposed Wix: {formatFieldSummary(target.proposed)}</div>
              </div>
            ))}

            {!priceBasisOk && priceBasisBlockers.length > 0 ? (
              <div
                role="alert"
                style={{
                  padding: "9px 11px",
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  borderRadius: 8,
                  color: "#991b1b",
                  display: "grid",
                  gap: 4,
                }}
              >
                <strong>Update blocked</strong>
                {priceBasisBlockers.map((blocker) => (
                  <div key={blocker.code || blocker.message}>{blocker.message}</div>
                ))}
              </div>
            ) : null}

            <div style={{ fontSize: 11, color: "#475569" }}>{preview.quotationNotice}</div>
            <div style={{ fontSize: 11, color: "#475569" }}>{preview.warning}</div>

            {preview.previewOnly || !preview.writesEnabled ? (
              <div role="status" style={{ padding: "9px 11px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 8, color: "#9a3412", fontWeight: 700 }}>
                {preview.previewOnly
                  ? `Preview / ${preview.environmentMode || "development"} mode is read-only. Live Rent2Buy price updates are only enabled in an approved production deployment.`
                  : "Preview only. Rent2Buy price writes are currently disabled by configuration."}
              </div>
            ) : preview.canApply ? (
              <>
                <label style={{ display: "grid", gap: 4 }}>
                  <span>Type the full registration ({record.registration}) to approve this live Rent2Buy price update</span>
                  <input
                    className="field__input"
                    value={typedReg}
                    onChange={(event) => setTypedReg(event.target.value.toUpperCase())}
                    placeholder={record.registration}
                    aria-label="Confirm vehicle registration for Rent2Buy price update"
                  />
                </label>
                <div className="card-actions">
                  <button
                    className="button button--primary"
                    type="button"
                    disabled={Boolean(busy) || !canConfirm}
                    onClick={() => requestUpdate("apply", {
                      fingerprint: preview.fingerprint,
                      confirmRegistration: typedReg,
                    })}
                  >
                    {busy === "apply" ? "Updating Wix and verifying both websites..." : "Confirm Update Price"}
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
            ) : priceBasisOk ? (
              <div>Published Rent2Buy Wix records already match the authoritative Felix matrix. No update is required.</div>
            ) : (
              <div className="card-actions">
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => { setPreview(null); setTypedReg(""); }}
                >
                  Close preview
                </button>
              </div>
            )}
          </div>
        )}

        {error && <div className="error-banner" role="alert">{error}</div>}
        {success && <div className="success-banner" role="status">{success}</div>}
      </div>
    </article>
  );
}
