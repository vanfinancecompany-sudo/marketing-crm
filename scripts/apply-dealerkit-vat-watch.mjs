import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Apply AFTER apply-dealerkit-sold-review.mjs and all earlier Stock Watch transforms.
// Strictly Finance Vans only: never alters Rent2Buy or Cars views, pricing, images, or descriptions.
const file = fileURLToPath(new URL("../pages/VanscoStockWatchPage.jsx", import.meta.url));
let source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
if (source.includes("DEALERKIT_VAT_WATCH_UI")) process.exit(0);

function replaceOnce(before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error("VAT UI transform: " + label + " expected once, found " + count + ".");
  source = source.replace(before, after);
}

function changeSection(start, end, update, label) {
  const begin = source.indexOf(start);
  if (begin < 0 || source.indexOf(start, begin + 1) >= 0) throw new Error("VAT UI: " + label + " start ambiguous.");
  const finish = source.indexOf(end, begin + start.length);
  if (finish < 0) throw new Error("VAT UI: " + label + " end missing.");
  const original = source.slice(begin, finish);
  const changed = update(original);
  if (!changed || changed === original) throw new Error("VAT UI: " + label + " was not changed.");
  source = source.slice(0, begin) + changed + source.slice(finish);
}

replaceOnce(
  'import StockWatchMileageCard from "../components/StockWatchMileageCard.jsx";',
  'import StockWatchMileageCard from "../components/StockWatchMileageCard.jsx";\nimport { buildFinanceVatDiscrepancies } from "../lib/dealerKitVatWatch.js";\nimport StockWatchVatCard from "../components/StockWatchVatCard.jsx";\n// DEALERKIT_VAT_WATCH_UI',
  "imports",
);

// Finance Vans filter dropdown includes VAT Discrepancies; Rent2Buy and Cars remain unchanged.
changeSection('function filtersForPipeline(pipeline) {', '\nfunction normalizeWatchRegistration(', (section) => {
  const needle = '    { value: "price_difference", label: "Price differences" },';
  if (!section.includes(needle)) throw new Error("VAT UI: price_difference filter anchor missing.");
  return section.replace(
    needle,
    needle + '\n    ...(pipeline === "finance" ? [{ value: "vat_discrepancy", label: "VAT Discrepancies" }] : []),',
  );
}, "finance-only filter option");

// Allow Price differences to recognise verified Wix N/A (No VAT) listings alongside NO VAT.
replaceOnce(
  'if (/NO\\s*VAT|VAT\\s*FREE|\\bFALSE\\b|\\bNO\\b|^0$/.test(text)) return "no_vat";',
  'if (/NO\\s*VAT|NON[\\s-]*VAT|VAT\\s*FREE|\\bN\\/?A\\b|\\bFALSE\\b|\\bNO\\b|^0$/.test(text)) return "no_vat";',
  "local VAT N/A recognition",
);

// Include VAT labels and retail price text in search matching.
replaceOnce(
  'record.advertisedPriceText, record.localPriceText]',
  'record.advertisedPriceText, record.localPriceText, record.retailPriceText, record.dealerVatLabel, record.wixVatLabel]',
  "search text fields",
);

// Display status label for VAT Discrepancy badge.
replaceOnce(
  '    case "price_difference": return "Price difference";',
  '    case "price_difference": return "Price difference";\n    case "vat_discrepancy": return "VAT Discrepancy";',
  "display status label",
);

// Compute Finance-only VAT discrepancies from the already-loaded DealerKit records & live Wix listings.
replaceOnce(
  '  const mileageDifferenceRecords = useMemo(() => buildMileageDifferences(currentRawRecords, activeAdvertisedWixVehicles, selectedPipeline), [currentRawRecords, activeAdvertisedWixVehicles, selectedPipeline]);',
  '  const mileageDifferenceRecords = useMemo(() => buildMileageDifferences(currentRawRecords, activeAdvertisedWixVehicles, selectedPipeline), [currentRawRecords, activeAdvertisedWixVehicles, selectedPipeline]);\n  const vatDiscrepancyRecords = useMemo(() => selectedPipeline === "finance" ? buildFinanceVatDiscrepancies(currentRawRecords, activeAdvertisedWixVehicles, selectedPipeline) : [], [currentRawRecords, activeAdvertisedWixVehicles, selectedPipeline]);',
  "vat discrepancy computation",
);

changeSection('  const displayRecords = useMemo(', '  const summary = useMemo(', (section) => {
  if (!section.includes("...mileageDifferenceRecords]")) throw new Error("VAT UI: displayRecords mileage anchor missing.");
  let next = section.replace("...mileageDifferenceRecords]", "...mileageDifferenceRecords, ...vatDiscrepancyRecords]");
  const last = next.lastIndexOf("mileageDifferenceRecords");
  if (last <= 0) throw new Error("VAT UI: displayRecords dependency anchor missing.");
  next = next.slice(0, last) + "vatDiscrepancyRecords, " + next.slice(last);
  return next;
}, "displayRecords merge");

changeSection('  const summary = useMemo(', '  const filterCounts = useMemo(', (section) => {
  if (!section.includes("mileageDifference: mileageDifferenceRecords.length,")) throw new Error("VAT UI: summary mileage anchor missing.");
  let next = section.replace(
    "mileageDifference: mileageDifferenceRecords.length,",
    "mileageDifference: mileageDifferenceRecords.length,\n    vatDiscrepancy: vatDiscrepancyRecords.length,",
  );
  const last = next.lastIndexOf("mileageDifferenceRecords");
  if (last < 0) throw new Error("VAT UI: summary dependency anchor missing.");
  next = next.slice(0, last + "mileageDifferenceRecords".length) + ", vatDiscrepancyRecords" + next.slice(last + "mileageDifferenceRecords".length);
  return next;
}, "summary counts");

changeSection('  const filterCounts = useMemo(', '  const filteredRecords = useMemo(', (section) => {
  const needle = "    mileage_difference: summary.mileageDifference,\n";
  if (!section.includes(needle)) throw new Error("VAT UI: filterCounts mileage anchor missing.");
  let next = section.replace(needle, needle + "    vat_discrepancy: summary.vatDiscrepancy,\n");
  if (!next.includes("summary.mileageDifference +")) throw new Error("VAT UI: filterCounts total anchor missing.");
  next = next.replace("summary.mileageDifference +", "summary.mileageDifference + summary.vatDiscrepancy +");
  return next;
}, "filterCounts");

changeSection('  const filteredRecords = useMemo(', '  const lastCheckedAt = useMemo(', (section) => {
  const needle = '"mileage_difference",';
  if (!section.includes(needle)) throw new Error("VAT UI: actionStatuses anchor missing.");
  return section.replace(needle, needle + ' "vat_discrepancy",');
}, "filteredRecords actionStatuses");

// Show VAT Discrepancies SummaryCard in the Finance Vans view ONLY.
replaceOnce(
  '          <SummaryCard label="Mileage changes"',
  '          {selectedPipeline === "finance" ? <SummaryCard label="VAT Discrepancies" value={positiveCount(summary.vatDiscrepancy)} tone="amber" onClick={() => setFiltersByPipeline((prev) => ({ ...prev, finance: "vat_discrepancy" }))} /> : null}\n          <SummaryCard label="Mileage changes"',
  "Finance-only VAT Discrepancies summary card",
);

// Show explanatory note in Finance Vans view ONLY.
replaceOnce(
  '        <div className="vansco-watch-note"><strong>Mileage changes:</strong>',
  '        {selectedPipeline === "finance" ? <div className="vansco-watch-note"><strong>VAT Discrepancies:</strong> Finance Vans only. Compares live DealerKit VAT status against Van Finance Company\'s published Wix VAT status, prioritising vehicles advertised as No VAT or VAT included when DealerKit specifies + VAT. Click Update VAT to preview exact Wix changes and finance calculations before confirming; discrepancies clear only after live Wix verification.</div> : null}\n        <div className="vansco-watch-note"><strong>Mileage changes:</strong>',
  "Finance-only explanatory note",
);

// Keep in-memory Finance VAT pending verification synchronized with persisted stock action records.
replaceOnce(
  '  function handleRecordSaved(originalRecord, actionRecord) {',
  `  async function handleVatUpdateState(registration, payload) {
    const normalized = normalizeWatchRegistration(registration);
    if (!normalized) return;
    const nextPending = payload?.verified === true ? null : (payload?.pendingPublicVerification || null);
    setRecordsByPipeline((prev) => ({
      ...prev,
      finance: (prev.finance || []).map((item) => (
        normalizeWatchRegistration(item.registration) === normalized
          ? { ...item, vatPublicVerificationPending: nextPending }
          : item
      )),
    }));
    const session = sessionCacheRef.current?.peek?.();
    if (session?.lanes?.finance?.records) {
      session.lanes.finance.records = session.lanes.finance.records.map((item) => (
        normalizeWatchRegistration(item.registration) === normalized
          ? { ...item, vatPublicVerificationPending: nextPending }
          : item
      ));
    }
    if (payload?.verified === true) {
      await handleReloadComparison();
    }
  }

  function handleRecordSaved(originalRecord, actionRecord) {`,
  "VAT verification state sync handler",
);

// Render StockWatchVatCard for vat_discrepancy records.
replaceOnce(
  'record.displayStatus === "mileage_difference" ? <StockWatchMileageCard key={record.id} record={record} onApplied={handleReloadComparison} /> : ',
  'record.displayStatus === "vat_discrepancy" ? <StockWatchVatCard key={record.id} record={record} onApplied={handleVatUpdateState} /> : record.displayStatus === "mileage_difference" ? <StockWatchMileageCard key={record.id} record={record} onApplied={handleReloadComparison} /> : ',
  "VAT discrepancy card rendering",
);

// Surface Finance VAT discrepancy count in the existing Stock Watch Monitor Agent summary strip.
replaceOnce(
  '<span>Rent2Buy reserved: {counts.rent2buyReserved ?? "?"}</span>',
  '<span>Rent2Buy reserved: {counts.rent2buyReserved ?? "?"}</span>{counts.financeVatDiscrepancies !== undefined ? <span>Finance VAT discrepancies: {counts.financeVatDiscrepancies}</span> : null}',
  "monitor panel VAT discrepancy count",
);

fs.writeFileSync(file, source);
console.log("Added DealerKit Finance Vans VAT Discrepancies card, results section, and monitor visibility.");
