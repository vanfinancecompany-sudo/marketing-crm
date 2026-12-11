import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Apply AFTER apply-dealerkit-vat-watch.mjs and all earlier Stock Watch transforms.
// Wires complete Finance Vans Price & VAT reconciliation (price-only, VAT-only, combined Price & VAT)
// and Rent2Buy Vans underlying retail price differences (Felix matrix, protected specials, dual-website verification),
// plus extended Stock Watch Monitor summary counts.
const file = fileURLToPath(new URL("../pages/VanscoStockWatchPage.jsx", import.meta.url));
let source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
if (source.includes("DEALERKIT_PRICE_VAT_RECONCILIATION_UI")) process.exit(0);

function replaceOnce(before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error("Price/VAT reconciliation transform: " + label + " expected once, found " + count + ".");
  source = source.replace(before, after);
}

function changeSection(start, end, update, label) {
  const begin = source.indexOf(start);
  if (begin < 0 || source.indexOf(start, begin + 1) >= 0) throw new Error("Price/VAT reconciliation: " + label + " start ambiguous.");
  const finish = source.indexOf(end, begin + start.length);
  if (finish < 0) throw new Error("Price/VAT reconciliation: " + label + " end missing.");
  const original = source.slice(begin, finish);
  const changed = update(original);
  if (!changed || changed === original) throw new Error("Price/VAT reconciliation: " + label + " was not changed.");
  source = source.slice(0, begin) + changed + source.slice(finish);
}

// 1. Add reconciliation imports.
replaceOnce(
  'import { buildFinanceVatDiscrepancies } from "../lib/dealerKitVatWatch.js";\nimport StockWatchVatCard from "../components/StockWatchVatCard.jsx";\n// DEALERKIT_VAT_WATCH_UI',
  'import { buildFinancePriceDifferences as buildReconciledFinancePriceDifferences, buildFinanceVatDiscrepancies } from "../lib/dealerKitVatWatch.js";\nimport { buildRent2BuyPriceDifferences as buildReconciledRent2BuyPriceDifferences } from "../lib/dealerKitRent2BuyPriceWatch.js";\nimport StockWatchVatCard from "../components/StockWatchVatCard.jsx";\nimport StockWatchRent2BuyPriceCard from "../components/StockWatchRent2BuyPriceCard.jsx";\n// DEALERKIT_VAT_WATCH_UI\n// DEALERKIT_PRICE_VAT_RECONCILIATION_UI',
  "reconciliation imports",
);

// 2. Load active Rent2Buy specials (read-only) once on mount so protected manual specials are excluded in UI.
replaceOnce(
  '  const [showDiagnostics, setShowDiagnostics] = useState(false);',
  `  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [rent2buyActiveSpecials, setRent2buyActiveSpecials] = useState([]);
  useEffect(() => {
    let active = true;
    fetch("/api/rent2buy-special-deals", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!active || !Array.isArray(payload?.offers)) return;
        setRent2buyActiveSpecials(payload.offers.filter((offer) => offer?.enabled !== false && offer?.source !== "protected_legacy"));
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);`,
  "rent2buy active specials state",
);

// 3. Replace priceDifferenceRecords memo so Finance never suppresses price differences when VAT differs,
// and Rent2Buy compares underlying retail price via the authoritative Felix matrix (passing registrationYear & specials).
replaceOnce(
  `  const priceDifferenceRecords = useMemo(() => {
    if (positiveComparisonPaused) return [];
    if (selectedPipeline === "finance") return buildFinancePriceDifferences(currentRawRecords, activeLocalVehicles).map((record) => ({ ...record, pipeline: "finance" }));
    if (selectedPipeline === "cars") return buildCarPriceDifferences(currentRawRecords, activeLocalVehicles);
    if (selectedPipeline === "rent2buy") return buildRent2BuyPriceDifferences(currentRawRecords, activeLocalVehicles);
    return [];
  }, [activeLocalVehicles, currentRawRecords, positiveComparisonPaused, selectedPipeline]);`,
  `  const priceDifferenceRecords = useMemo(() => {
    if (positiveComparisonPaused) return [];
    if (selectedPipeline === "finance") {
      return buildReconciledFinancePriceDifferences(currentRawRecords, activeAdvertisedWixVehicles, "finance");
    }
    if (selectedPipeline === "cars") return buildCarPriceDifferences(currentRawRecords, activeLocalVehicles);
    if (selectedPipeline === "rent2buy") {
      const financeListings = sessionCacheRef.current?.peek?.()?.lanes?.finance?.comparison?.presence?.publishedListings || [];
      return buildReconciledRent2BuyPriceDifferences(currentRawRecords, activeAdvertisedWixVehicles, {
        pipeline: "rent2buy",
        activeManualSpecials: rent2buyActiveSpecials,
        financeListings,
      });
    }
    return [];
  }, [activeAdvertisedWixVehicles, activeLocalVehicles, currentRawRecords, positiveComparisonPaused, rent2buyActiveSpecials, selectedPipeline]);`,
  "reconciled priceDifferenceRecords memo",
);

// 4. Deduplicate combined Finance Price & VAT cards when viewing "all" filter while preserving both dedicated filters.
changeSection('  const filteredRecords = useMemo(', '  const lastCheckedAt = useMemo(', (section) => {
  const anchor = '      ? displayRecords.filter((record) => actionStatuses.includes(record.displayStatus))';
  if (!section.includes(anchor)) throw new Error("Price/VAT reconciliation: filteredRecords anchor missing.");
  const dedupeExpr = '      ? displayRecords.filter((record) => actionStatuses.includes(record.displayStatus) && !(selectedPipeline === "finance" && record.displayStatus === "price_difference" && record.reconciliationMode === "combined_price_and_vat"))';
  return section
    .replace(anchor, dedupeExpr)
    .replace("}, [activeFilter, displayRecords, activeSearch]);", "}, [activeFilter, displayRecords, activeSearch, selectedPipeline]);");
}, "combined card deduplication in all view");

// 5. Add Rent2Buy pending dual-website verification state sync handler alongside handleVatUpdateState.
replaceOnce(
  '  function handleRecordSaved(originalRecord, actionRecord) {',
  `  async function handleRent2BuyPriceUpdateState(registration, payload) {
    const normalized = normalizeWatchRegistration(registration);
    if (!normalized) return;
    const nextPending = payload?.verified === true ? null : (payload?.pendingPublicVerification || null);
    setRecordsByPipeline((prev) => ({
      ...prev,
      rent2buy: (prev.rent2buy || []).map((item) => (
        normalizeWatchRegistration(item.registration) === normalized
          ? { ...item, rent2buyPublicVerificationPending: nextPending }
          : item
      )),
    }));
    const session = sessionCacheRef.current?.peek?.();
    if (session?.lanes?.rent2buy?.records) {
      session.lanes.rent2buy.records = session.lanes.rent2buy.records.map((item) => (
        normalizeWatchRegistration(item.registration) === normalized
          ? { ...item, rent2buyPublicVerificationPending: nextPending }
          : item
      ));
    }
    if (payload?.verified === true) {
      await handleReloadComparison();
    }
  }

  function handleRecordSaved(originalRecord, actionRecord) {`,
  "Rent2Buy pending state sync handler",
);

// 6. Render StockWatchVatCard for Finance price_difference (Update Price / Update Price & VAT)
// and StockWatchRent2BuyPriceCard for Rent2Buy price_difference (Update Price), keeping Cars PriceDifferenceCard intact.
replaceOnce(
  'record.displayStatus === "price_difference" ? <PriceDifferenceCard key={record.id} record={record} /> : ',
  'record.displayStatus === "price_difference" ? (selectedPipeline === "finance" ? <StockWatchVatCard key={record.id} record={record} onApplied={handleVatUpdateState} /> : selectedPipeline === "rent2buy" ? <StockWatchRent2BuyPriceCard key={record.id} record={record} onApplied={handleRent2BuyPriceUpdateState} /> : <PriceDifferenceCard key={record.id} record={record} />) : ',
  "Finance and Rent2Buy price difference card rendering",
);

// 7. Update Price differences explanatory copy to reflect Finance combined Price & VAT and Rent2Buy underlying retail comparison.
replaceOnce(
  '<div className="vansco-watch-note"><strong>Price differences:</strong> Finance and Cars compare the published Wix cash price with DealerKit. Rent2Buy compares the published Wix monthly rental with the current DealerKit-derived rental. Nothing changes until Update Wix price is previewed and confirmed.</div>',
  '<div className="vansco-watch-note"><strong>Price differences:</strong> Finance flags retail price differences even when VAT classifications differ, providing Update Price or Update Price &amp; VAT. Rent2Buy compares DealerKit retail prices against the underlying retail basis of published Rent2Buy rentals using the authoritative Felix matrix while protecting fixed/manual specials. Nothing changes until previewed and manually approved.</div>',
  "price differences note update",
);

// 8. Surface complete reconciliation counts (including unverified states) in Stock Watch Monitor strip.
replaceOnce(
  '{counts.financeVatDiscrepancies !== undefined ? <span>Finance VAT discrepancies: {counts.financeVatDiscrepancies}</span> : null}',
  '{counts.financePriceDiscrepancies !== undefined ? <span>Finance price: {counts.financePriceDiscrepancies === null ? "unverified" : counts.financePriceDiscrepancies}</span> : null}{counts.financeVatDiscrepancies !== undefined ? <span>Finance VAT discrepancies: {counts.financeVatDiscrepancies === null ? "unverified" : counts.financeVatDiscrepancies}</span> : null}{counts.financeCombinedPriceVatDiscrepancies !== undefined ? <span>Finance combined Price &amp; VAT: {counts.financeCombinedPriceVatDiscrepancies === null ? "unverified" : counts.financeCombinedPriceVatDiscrepancies}</span> : null}{counts.rent2buyPriceDiscrepancies !== undefined ? <span>Rent2Buy price: {counts.rent2buyPriceDiscrepancies === null ? "unverified" : counts.rent2buyPriceDiscrepancies}</span> : null}{counts.pendingPublicVerifications ? <span>Pending web verify: {counts.pendingPublicVerifications}</span> : null}',
  "monitor panel reconciliation counts",
);

fs.writeFileSync(file, source);
console.log("Applied DealerKit complete Finance Price & VAT and Rent2Buy Price differences reconciliation UI.");
