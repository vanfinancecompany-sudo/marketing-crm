import { useEffect, useState } from "react";
import { buildMarketingAccessHeaders } from "../services/marketingAccess.js";

const HOLD_APPROVAL_DECISION = "reconcile_vat_with_verified_dealerkit_basis";

function money(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `£${number.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function wholeMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `£${number.toLocaleString("en-GB", { maximumFractionDigits: 2 })}`;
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

function modeActionLabel(mode) {
  if (mode === "combined_price_and_vat") return "Update Price & VAT";
  if (mode === "price_only") return "Update Price";
  return "Update VAT";
}

function confirmButtonLabel(mode, hasHold) {
  if (mode === "combined_price_and_vat") {
    return hasHold ? "Reconcile hold & Confirm Update Price & VAT" : "Confirm Update Price & VAT";
  }
  if (mode === "price_only") {
    return hasHold ? "Reconcile hold & Confirm Update Price" : "Confirm Update Price";
  }
  return hasHold ? "Reconcile hold & Confirm Update VAT" : "Confirm Update VAT";
}

function modeBadgeLabel(mode) {
  if (mode === "combined_price_and_vat") return "Price & VAT Discrepancy";
  if (mode === "price_only") return "Price Difference";
  return "VAT Discrepancy";
}

function formatPriceDelta(delta) {
  const num = Number(delta);
  if (!Number.isFinite(num) || num === 0) return "";
  const formatted = wholeMoney(Math.abs(num));
  return num < 0 ? `-${formatted} reduction` : `+${formatted} increase`;
}

export default function StockWatchVatCard({ record, onApplied }) {
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState(null);
  const [typedReg, setTypedReg] = useState("");
  const [holdConfirmed, setHoldConfirmed] = useState(false);
  const [pendingPublicVerify, setPendingPublicVerify] = useState(record.pendingPublicVerification || null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    setPendingPublicVerify(record.pendingPublicVerification || null);
  }, [record.registration, record.pendingPublicVerification]);

  const retailDiffersFromDealerKit = Number.isFinite(record.dealerRetailPrice)
    && Number.isFinite(record.wixRetailPrice ?? record.retailPrice)
    && Math.abs(record.dealerRetailPrice - (record.wixRetailPrice ?? record.retailPrice)) > 0.01;
  const effectiveMode = record.reconciliationMode
    || (retailDiffersFromDealerKit && record.hasVatDiscrepancy !== false
      ? "combined_price_and_vat"
      : retailDiffersFromDealerKit
        ? "price_only"
        : "vat_only");
  const actionLabel = modeActionLabel(effectiveMode);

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
          mode: options.mode || pendingPublicVerify?.mode || effectiveMode,
          registration: record.registration,
          supplierStockId: record.supplierStockId,
          ...options,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(payload.message || "Finance Vans price/VAT request failed.");
      }

      if (action === "preview") {
        setPreview(payload);
        setTypedReg("");
        setHoldConfirmed(false);
        return;
      }

      if (payload.verified === true) {
        setPreview(null);
        setPendingPublicVerify(null);
        setSuccess(
          `Verified live on Wix and Van Finance Company website (${wholeMoney(payload.retailPrice)} ${payload.targetWixVatText}). Refreshing Stock Watch...`,
        );
        if (onApplied) await onApplied(record.registration, payload);
        return;
      }

      if (payload.wixVerified === true) {
        const pendingState = payload.pendingPublicVerification || payload.publicWebsiteVerification || {
          mode: payload.mode || effectiveMode,
          error: "Public Van Finance Company website/calculator has not yet confirmed the change.",
        };
        setPreview(null);
        setPendingPublicVerify(pendingState);
        if (onApplied) await onApplied(record.registration, { ...payload, pendingPublicVerification: pendingState });
        return;
      }

      throw new Error(payload.message || "Live verification did not complete. The discrepancy remains open.");
    } catch (cause) {
      setError(cause?.message || "Finance Vans price/VAT update failed.");
      if (action === "apply") setPreview(null);
    } finally {
      setBusy("");
    }
  }

  const normalizedTyped = typedReg.replace(/[^A-Z0-9]/g, "");
  const deltaText = formatPriceDelta(record.priceDelta);

  const hasHold = Boolean(preview?.reviewHold);
  const priceBasisBlockers = Array.isArray(preview?.priceBasis?.blockers) ? preview.priceBasis.blockers : [];
  const priceBasisOk = preview?.priceBasis?.ok === true;
  const canConfirm = Boolean(
    preview?.canApply
    && preview?.writesEnabled
    && !preview?.previewOnly
    && priceBasisOk
    && normalizedTyped === record.registration
    && (!hasHold || holdConfirmed),
  );

  return (
    <article
      className="vansco-card"
      data-vat-pipeline="finance"
      data-reconciliation-mode={effectiveMode}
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
          <span className="status-pill">{modeBadgeLabel(effectiveMode)}</span>
          {record.highRiskUnderstatedVat ? (
            <span
              className="status-pill"
              style={{ background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}
            >
              Advertised without + VAT
            </span>
          ) : null}
          {pendingPublicVerify ? (
            <span
              className="status-pill"
              style={{ background: "#fffbeb", color: "#92400e", border: "1px solid #fde68a" }}
            >
              Awaiting live website verification
            </span>
          ) : null}
          {record.detailOnlyMismatch ? (
            <span
              className="status-pill"
              style={{ background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" }}
            >
              Detail page mismatch (VANFINANCEPAGES)
            </span>
          ) : null}
          {record.doubleVatRisk ? (
            <span
              className="status-pill"
              style={{ background: "#fff7ed", color: "#9a3412", border: "1px solid #fed7aa" }}
            >
              Double-VAT price check required
            </span>
          ) : null}
        </div>
        <h3>{record.title || "Untitled vehicle"}</h3>
        <div className="vehicle-card__meta">Registration: <strong>{record.registration}</strong></div>
        <div className="vehicle-card__meta"><strong>Current advertised retail:</strong> {record.wixRetailPriceText || record.retailPriceText}</div>
        {record.detailOnlyMismatch || record.detailRetailDisagrees || record.detailMonthlyDisagrees || record.detailVatDisagrees ? (
          <div className="vehicle-card__meta" style={{ color: "#1d4ed8" }}>
            <strong>Detail page (VANFINANCEPAGES):</strong> {record.detailPriceVat || record.detailRetailPriceText || "blank"}
            {record.detailMonthlyPrice ? ` · £${record.detailMonthlyPrice}/mo` : ""}
            {record.expectedMonthlyPrice && record.detailMonthlyDisagrees ? ` (expected £${record.expectedMonthlyPrice}/mo)` : ""}
          </div>
        ) : null}
        {retailDiffersFromDealerKit || record.detailRetailDisagrees ? (
          <div className="vehicle-card__meta" style={{ color: "#9a3412" }}>
            <strong>Latest DealerKit retail:</strong> {record.dealerRetailPriceText} ({record.dealerVatLabel})
            {deltaText ? ` · ${deltaText}` : ""}
          </div>
        ) : null}
        <div className="vehicle-card__meta"><strong>DealerKit VAT status:</strong> {record.dealerVatLabel}</div>
        <div className="vehicle-card__meta"><strong>Van Finance advertised VAT:</strong> {record.wixVatLabel}</div>

        <div className="card-actions">
          {!success && !pendingPublicVerify && (
            <button
              className="button button--primary"
              type="button"
              disabled={Boolean(busy)}
              onClick={() => requestVat("preview")}
            >
              {busy === "preview" ? "Checking DealerKit and Wix..." : actionLabel}
            </button>
          )}
          {pendingPublicVerify && !success && (
            <button
              className="button button--primary"
              type="button"
              disabled={Boolean(busy)}
              onClick={() => requestVat("verify_public")}
            >
              {busy === "verify_public" ? "Checking public website..." : "Re-check live website & calculator"}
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
            <strong>Wix CMS updated &amp; verified — awaiting live public website confirmation</strong>
            <div>{pendingPublicVerify.error || "Public Van Finance Company page/calculator has not yet reflected the updated VAT treatment."}</div>
            {pendingPublicVerify.observedApiRetail || pendingPublicVerify.observedDepositHelp ? (
              <div style={{ fontSize: 11 }}>
                Observed live: {pendingPublicVerify.observedApiRetail || "—"} ({pendingPublicVerify.observedApiVatStatus || "—"}) · Calculator: {pendingPublicVerify.observedDepositHelp || "not yet matched"}
              </div>
            ) : null}
            {pendingPublicVerify.crmMirrorSynced === false ? (
              <div style={{ fontSize: 11, fontWeight: 600 }}>
                CRM Finance mirror (facebook_adverts): Sync failed — pending state preserved until verified.
              </div>
            ) : null}
            {pendingPublicVerify.rent2buyCalculatorVerified === false ? (
              <div style={{ fontSize: 11, fontWeight: 600 }}>
                Live Rent2Buy quote calculators (VFC &amp; Rent2BuyVans.co.uk): Have not yet confirmed the updated underlying retail price.
              </div>
            ) : null}
            <div style={{ fontSize: 11 }}>The discrepancy stays open until all required records, live public pages, and calculators confirm the change.</div>
          </div>
        ) : null}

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
            <strong>
              Confirm Finance Vans {modeActionLabel(preview.mode || effectiveMode)}:{" "}
              {preview.currentRetailPriceText || preview.retailPriceText} {preview.wixVatLabel} → {preview.retailPriceText} {preview.targetWixVatText}
            </strong>
            <div style={{ display: "grid", gap: 3 }}>
              <div>
                Current advertised retail: <strong>{preview.currentRetailPriceText || preview.retailPriceText}</strong> ({preview.wixVatLabel})
              </div>
              <div>
                Latest verified DealerKit retail: <strong>{wholeMoney(preview.dealerRetailPrice)}</strong> ({preview.dealerVatLabel})
                {formatPriceDelta(preview.priceDelta) ? ` · ${formatPriceDelta(preview.priceDelta)}` : ""}
              </div>
              <div>
                VAT amount: <strong>{money(preview.financeAfter?.vatAmount)}</strong>
                {" · "}Total cash price incl. VAT: <strong>{money(preview.financeAfter?.cashPrice)}</strong>
                {" · "}Default finance deposit: <strong>{money(preview.financeAfter?.defaultDeposit)}</strong>
                {" · "}Advertised monthly: <strong>£{preview.financeAfter?.monthlyRounded ?? preview.monthlyPrice ?? "—"}/mo</strong>
              </div>
              <div>
                DealerKit verified gross cash: <strong>{wholeMoney(preview.dealerCashPrice)}</strong>
                {" · "}Published collections to update: <strong>{preview.changedRecords}</strong> (of {preview.checkedCollections} checked)
              </div>
            </div>

            {preview.listingDetailComparison ? (
              <div style={{ padding: 8, borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: 11, display: "grid", gap: 3 }}>
                <strong>Live Wix Listing vs Detail comparison</strong>
                <div>
                  VANFINANCE-ALLVANS: {preview.listingDetailComparison.listing.price || "blank"} · VAT: {preview.listingDetailComparison.listing.vat || "blank"} · {preview.listingDetailComparison.listing.salePrice || "blank"}
                </div>
                <div>
                  VANFINANCEPAGES: {preview.listingDetailComparison.detail.priceVat || "blank"} · Monthly: {preview.listingDetailComparison.detail.mthPrice || "blank"}
                </div>
                {(preview.listingDetailComparison.listingDetailRetailDisagrees
                  || preview.listingDetailComparison.listingDetailVatDisagrees
                  || preview.listingDetailComparison.listingDetailMonthlyDisagrees) ? (
                  <div style={{ color: "#9a3412", fontWeight: 600 }}>
                    Listing and detail records currently disagree — this update reconciles both to the verified DealerKit figures.
                  </div>
                ) : null}
              </div>
            ) : null}

            <div style={{ padding: 8, borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", display: "grid", gap: 4 }}>
              <strong style={{ fontSize: 11 }}>Finance calculation impact (9.9% APR / 60 months)</strong>
              <FinanceCalculationRow label="Current website" illustration={preview.financeBefore} />
              <FinanceCalculationRow label={`After ${modeActionLabel(preview.mode || effectiveMode)}`} illustration={preview.financeAfter} />
            </div>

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
                <strong>Update blocked: ambiguous or conflicting net/gross price basis</strong>
                {priceBasisBlockers.map((blocker) => (
                  <div key={blocker.code || blocker.message}>{blocker.message}</div>
                ))}
              </div>
            ) : null}

            {hasHold ? (
              <div style={{ padding: 8, borderRadius: 8, background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: 11, display: "grid", gap: 6 }}>
                <div>
                  <strong>Historic pricing review hold ({record.registration}):</strong> {preview.reviewHold.issue} {preview.reviewHold.evidence} Required check: {preview.reviewHold.check}
                </div>
                {priceBasisOk && preview.writesEnabled && !preview.previewOnly ? (
                  <label style={{ display: "flex", alignItems: "flex-start", gap: 6, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={holdConfirmed}
                      onChange={(event) => setHoldConfirmed(event.target.checked)}
                    />
                    <span>I have reconciled this historic hold against the live Wix listing/detail comparison and verified DealerKit net/gross price basis.</span>
                  </label>
                ) : null}
              </div>
            ) : null}

            <div style={{ fontSize: 11, color: "#475569" }}>{preview.warning}</div>

            {preview.previewOnly || !preview.writesEnabled ? (
              <div role="status" style={{ padding: "9px 11px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 8, color: "#9a3412", fontWeight: 700 }}>
                {preview.previewOnly
                  ? `Preview / ${preview.environmentMode || "development"} mode is read-only. Live Finance Vans VAT writes are only enabled in an approved production deployment.`
                  : "Preview only. Finance Vans VAT writes are currently disabled by configuration."}
              </div>
            ) : preview.canApply ? (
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
                    disabled={Boolean(busy) || !canConfirm}
                    onClick={() => requestVat("apply", {
                      fingerprint: preview.fingerprint,
                      confirmRegistration: typedReg,
                      ...(hasHold ? {
                        holdReview: {
                          registration: normalizedTyped,
                          confirmed: holdConfirmed,
                          decision: HOLD_APPROVAL_DECISION,
                        },
                      } : {}),
                    })}
                  >
                    {busy === "apply"
                      ? "Updating and verifying live website..."
                      : confirmButtonLabel(preview.mode || effectiveMode, hasHold)}
                  </button>
                  <button
                    className="button button--ghost"
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => { setPreview(null); setTypedReg(""); setHoldConfirmed(false); }}
                  >
                    Cancel
                  </button>
                </div>
              </>
            ) : priceBasisOk ? (
              <div>Published Wix Finance records already match DealerKit VAT status. No update is required.</div>
            ) : (
              <div className="card-actions">
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => { setPreview(null); setTypedReg(""); setHoldConfirmed(false); }}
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
