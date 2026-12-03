import { createHash, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  cleanImportRow,
  findExactContact,
  findPossibleDuplicate,
  mergeContactPayload,
} from "../lib/marketingCustomerUpsert.js";
import { normalizeEmailIdentity } from "../lib/customerDatabaseCleanse.js";
import {
  addCleanedImportCounts,
  buildImportResult,
  buildPossibleDuplicateResult,
  decideCleanedImportAction,
  emptyCleanedImportCounts,
  importResultsToCsv,
} from "../lib/cleanedCustomerImport.js";

const API_KEY_HEADER = "x-marketing-customer-database-key";
const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 1000;
const EXPORT_PAGE_SIZE = 1000;
const REPORT_LIMIT = 10000;

function json(response, status, payload) { response.status(status).json(payload); }
function getSupabase() { const supabaseUrl = process.env.SUPABASE_URL; const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY; if (!supabaseUrl || !serviceRoleKey) throw new Error("Missing server Supabase environment variables."); return createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } }); }
function authorize(request) { const expectedSecret = process.env.MARKETING_CUSTOMER_DATABASE_API_KEY; if (!expectedSecret) return false; const headerSecret = request.headers[API_KEY_HEADER] || ""; const authHeader = request.headers.authorization || ""; const bearerSecret = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : ""; return headerSecret === expectedSecret || bearerSecret === expectedSecret; }
function parseBody(request) { if (!request.body) return {}; if (typeof request.body === "string") { try { return JSON.parse(request.body); } catch { return {}; } } return request.body; }
function assertSupabase(result, fallbackMessage) { if (result.error) throw new Error(result.error.message || fallbackMessage); return result; }
function csvEscape(value) { const text = String(value ?? ""); return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text; }
function toCsv(rows, columns) { return [columns.join(","), ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(","))].join("\n"); }
function compactRawData(row) { const copy = { ...row }; delete copy.raw_data; delete copy.rawData; return Object.fromEntries(Object.entries(copy).slice(0, 30)); }
function rawEmailFromRow(row = {}) { const entry = Object.entries(row).find(([key]) => /^(e-?mail([ _]?address)?|email_address|entry|input[ _]?email)$/i.test(String(key || "").trim())); return String(entry?.[1] || "").trim(); }
function safeBatchSize(value) { return Math.min(Math.max(Math.floor(Number(value)) || DEFAULT_BATCH_SIZE, 1), MAX_BATCH_SIZE); }
function buildFingerprint({ filename, fileSize, totalRows, pipeline, checksum }) { return [filename || "", fileSize || 0, totalRows || 0, pipeline || "", checksum || ""].join(":"); }
function batchKey(importFingerprint, batchIndex) { return `${importFingerprint}:batch:${batchIndex}`; }
function durationSeconds(startedAt) { const start = startedAt ? new Date(startedAt).getTime() : Date.now(); return Math.max(0, Math.round((Date.now() - start) / 1000)); }

async function createBackup(supabase) {
  const columns = ["customer_id", "first_name", "last_name", "company", "email", "email_normalized", "phone", "phone_normalized", "postcode", "pipeline", "source", "notes", "marketing_status", "lifecycle_status", "lifecycle_changed_at", "suppression", "suppression_history", "created_at", "updated_at", "last_seen_at", "duplicate_count"];
  const rows = [];
  let page = 0;
  while (true) {
    const from = page * EXPORT_PAGE_SIZE;
    const to = from + EXPORT_PAGE_SIZE - 1;
    const { data } = assertSupabase(await supabase.from("marketing_contacts").select(columns.join(",")).order("customer_id", { ascending: true }).range(from, to), "Could not create pre-import backup.");
    rows.push(...(data || []));
    if ((data || []).length < EXPORT_PAGE_SIZE) break;
    page += 1;
  }
  const now = new Date();
  const stamp = now.toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");
  const filename = `marketing_contacts_backup_${stamp}.csv`;
  const csv = toCsv(rows, columns);
  assertSupabase(await supabase.from("marketing_exports").insert({ export_type: "pre_import_backup", audience_name: "Marketing contacts backup", pipeline: "all", filters: {}, contact_count: rows.length, filename, metadata: { generated_at: now.toISOString(), reason: "pre_import_backup" } }), "Could not record backup export.");
  return { filename, contactCount: rows.length, csv };
}

function addCounts(a, b) {
  const cleaned = addCleanedImportCounts(a, b);
  return { ...cleaned, contactsCreated: cleaned.newActiveContacts, contactsUpdated: 0, restoredCustomers: cleaned.restoredContacts, duplicatesMerged: 0, possibleDuplicates: Number(a.possibleDuplicates || 0) + Number(b.possibleDuplicates || 0), suppressedEmails: cleaned.suppressedContacts, invalidEmails: cleaned.invalidRows, rejectedRows: cleaned.invalidRows + cleaned.otherRejectedRows };
}

async function loadSuppressedEmails(supabase, emails) {
  const uniqueEmails = [...new Set(emails.map(normalizeEmailIdentity).filter(Boolean))];
  if (!uniqueEmails.length) return new Set();
  const suppressed = new Set();
  for (let index = 0; index < uniqueEmails.length; index += 200) {
    const { data } = assertSupabase(await supabase.from("marketing_suppression_identities").select("email_normalized").in("email_normalized", uniqueEmails.slice(index, index + 200)), "Could not check permanent suppression identities.");
    (data || []).forEach((row) => suppressed.add(normalizeEmailIdentity(row.email_normalized)));
  }
  return suppressed;
}

async function startImport(supabase, body) {
  const pipeline = ["finance", "rent2buy", "both", "unknown"].includes(body.pipeline) ? body.pipeline : "";
  if (!pipeline) throw new Error("Choose an import classification before importing.");
  const filename = String(body.filename || "").trim();
  const totalRows = Number(body.totalRows || 0);
  const batchSize = safeBatchSize(body.batchSize);
  const fileSize = Number(body.fileSize || 0);
  const checksum = String(body.checksum || "");
  if (!filename || !Number.isSafeInteger(totalRows) || totalRows <= 0) throw new Error("Import filename and row count are required.");
  const importFingerprint = buildFingerprint({ filename, fileSize, totalRows, pipeline, checksum });
  const existing = await supabase.from("marketing_imports").select("*").eq("metadata->>import_fingerprint", importFingerprint).order("created_at", { ascending: false }).limit(1);
  if (existing.error) throw existing.error;
  const previous = existing.data?.[0];
  if (previous && previous.status !== "completed") return { import: previous, batchSize: previous.metadata?.batch_size || batchSize, resume: true };
  const totalBatches = Math.ceil(totalRows / batchSize);
  const metadata = { workflow_version: 2, total_rows: totalRows, batch_size: batchSize, total_batches: totalBatches, last_completed_batch: -1, processed_rows: 0, pipeline, filename, file_size: fileSize, checksum, import_fingerprint: importFingerprint, completed_batches: [], batch_results: {}, seen_emails: [], cleaned_import_counts: emptyCleanedImportCounts(), failed_batch: null, active_batch: null, backup: body.backup || null };
  const created = await supabase.from("marketing_imports").insert({ filename, source: pipeline, status: "pending", rows_imported: 0, started_at: new Date().toISOString(), metadata }).select("*").single();
  if (created.error?.code === "23505") {
    const existingImport = assertSupabase(await supabase.from("marketing_imports").select("*")
      .eq("metadata->>import_fingerprint", importFingerprint).eq("metadata->>workflow_version", "2")
      .in("status", ["pending", "processing", "partially_failed", "failed"]).single(), "Could not reload the original import.").data;
    return { import: existingImport, batchSize: existingImport.metadata.batch_size, resume: true };
  }
  return { import: assertSupabase(created, "Could not start import.").data, batchSize, resume: false };
}


function isCompleteImport(record) {
  const metadata = record.metadata || {};
  const count = Number(metadata.total_batches);
  const fingerprint = metadata.import_fingerprint;
  return Boolean(fingerprint && Number.isSafeInteger(count) && count > 0 &&
    Number(metadata.total_rows) === Number(record.rows_imported) &&
    Array.isArray(metadata.completed_batches) && metadata.completed_batches.length === count &&
    new Set(metadata.completed_batches).size === count &&
    metadata.completed_batches.every((key, index) => key === batchKey(fingerprint, index)));
}

export function classifyImportRecovery(record, now = Date.now()) {
  if (record.status === "completed") return "complete";
  const metadata = record.metadata || {};
  if (new Date(record.processing_until || 0).getTime() > now) return "active";
  if (metadata.workflow_version !== 2) {
    return now - new Date(record.last_progress_at || record.started_at || record.created_at).getTime() < 86400000
      ? "legacy_recent" : "staff_review";
  }
  if (isCompleteImport(record)) return "ready_to_finalize";
  return metadata.import_fingerprint ? "resume_from_matching_file" : "staff_review";
}

async function updateOwnedBatch(supabase, importId, token, patch) {
  return assertSupabase(await supabase.from("marketing_imports").update(patch)
    .eq("id", importId).eq("processing_token", token).select().maybeSingle(),
  "Could not update the owned import batch.").data;
}

async function readImport(supabase, importId) {
  return assertSupabase(await supabase.from("marketing_imports").select("*").eq("id", importId).single(),
    "Could not load import.").data;
}

async function claimImportBatch(supabase, record, batchIndex, hash) {
  const metadata = record.metadata || {};
  if (metadata.active_batch !== null && metadata.active_batch !== undefined &&
      (metadata.active_batch !== batchIndex || metadata.active_batch_hash !== hash)) {
    throw new Error("Select the original CSV and resume the interrupted batch.");
  }
  const now = new Date();
  if (new Date(record.processing_until || 0) > now) throw new Error("This import batch already has an active worker.");
  const token = randomUUID();
  let update = supabase.from("marketing_imports").update({
    status: "processing", processing_token: token,
    processing_until: new Date(now.getTime() + 3 * 60000).toISOString(),
    last_progress_at: now.toISOString(),
    metadata: { ...metadata, active_batch: batchIndex, active_batch_hash: hash, failed_batch: null, failure_message: "" },
  }).eq("id", record.id).eq("status", record.status);
  update = record.processing_token
    ? update.eq("processing_token", record.processing_token)
    : update.is("processing_token", null);
  update = record.last_progress_at
    ? update.eq("last_progress_at", record.last_progress_at)
    : update.is("last_progress_at", null);
  const result = assertSupabase(await update.select().maybeSingle(), "Could not claim import batch.").data;
  if (!result) throw new Error("Import progress changed. Reload before resuming.");
  return result;
}

async function importRow(supabase, job, batchIndex, position, row, cleaned, context) {
  const { contact, reason, invalidEmail, pipelineExplicit, sourceCustomerId } = cleaned;
  const email = contact?.email_normalized || rawEmailFromRow(row);
  let action;
  let previousLifecycle;
  let exact;
  let possible;
  let mutation;

  if (!contact) {
    action = { result: "invalid", reason, countKey: invalidEmail ? "invalidRows" : "otherRejectedRows", nextLifecycle: "" };
  } else if (context.seenEmails.has(email)) {
    action = { result: "duplicate_upload", reason: "Duplicate normalised email later in the uploaded CSV; first row was processed", countKey: "duplicateUploadRows", nextLifecycle: "" };
  } else {
    exact = await findExactContact(supabase, contact, sourceCustomerId);
    previousLifecycle = exact.contact?.lifecycle_status || "";
    if (context.suppressedEmails.has(email)) {
      action = { result: "suppressed", reason: "Permanent suppression identity preserved; contact was not reactivated", countKey: "suppressedContacts", nextLifecycle: previousLifecycle || "suppressed" };
    } else {
      action = decideCleanedImportAction(exact.contact);
      if (action.result === "new_active") {
        const duplicate = await findPossibleDuplicate(supabase, contact);
        if (duplicate) possible = buildPossibleDuplicateResult(email, duplicate);
        mutation = contact;
      } else if (["promoted", "restored"].includes(action.result)) {
        mutation = mergeContactPayload(exact.contact, contact, {
          pipelineExplicit, matchedOn: exact.matchedOn, fillMissingOnly: true, incrementDuplicate: false,
        });
      }
    }
  }

  return assertSupabase(await supabase.rpc("marketing_apply_import_row", {
    p_import: job.id, p_token: job.processing_token, p_batch: batchIndex, p_position: position,
    p_source_row: Number(row._rowNumber || row.sourceRow || 0) || null,
    p_raw: compactRawData(row), p_count_key: action.countKey, p_possible: possible || null,
    p_result: buildImportResult({ email, action, previousLifecycle, customerId: exact?.contact?.customer_id }),
    p_contact: mutation || null, p_existing: exact?.contact?.id || null,
    p_expected_updated_at: exact?.contact?.updated_at || null,
  }), "Could not commit import row.").data;
}

async function processBatch(supabase, body) {
  const { importId, pipeline, rows } = body;
  const batchIndex = Number(body.batchIndex ?? 0);
  if (!importId || !Array.isArray(rows) || !Number.isSafeInteger(batchIndex) || batchIndex < 0) {
    throw new Error("A valid import ID, batch index and input rows are required.");
  }
  const record = await readImport(supabase, importId);
  const metadata = record.metadata || {};
  if (pipeline !== metadata.pipeline || !metadata.import_fingerprint ||
      (body.importFingerprint && body.importFingerprint !== metadata.import_fingerprint)) {
    throw new Error("Choose the original file and import classification.");
  }
  const key = batchKey(metadata.import_fingerprint, batchIndex);
  const hash = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  const completed = metadata.completed_batches || [];
  if (completed.includes(key)) {
    if (metadata.completed_batch_hashes?.[key] && metadata.completed_batch_hashes[key] !== hash) {
      throw new Error("These rows do not match the completed batch.");
    }
    return { counts: metadata.batch_results?.[key] || {}, import: record, skipped: true };
  }
  if (metadata.workflow_version !== 2) {
    throw new Error("This older import needs a reconciliation review before any rows can be retried.");
  }
  if (record.status === "completed") throw new Error("This import is already complete.");
  const expectedRows = Math.min(metadata.batch_size, metadata.total_rows - batchIndex * metadata.batch_size);
  if (batchIndex !== completed.length || expectedRows <= 0 || rows.length !== expectedRows || rows.length > MAX_BATCH_SIZE) {
    throw new Error("Submit the next batch with its original row count.");
  }

  const job = await claimImportBatch(supabase, record, batchIndex, hash);
  const token = job.processing_token;
  try {
    const cleanedRows = rows.map((row) => cleanImportRow(row, pipeline));
    const context = {
      seenEmails: new Set((metadata.seen_emails || []).map(normalizeEmailIdentity).filter(Boolean)),
      suppressedEmails: await loadSuppressedEmails(supabase, cleanedRows.map((row) => row.contact?.email_normalized)),
    };
    const receipts = assertSupabase(await supabase.from("marketing_import_row_receipts")
      .select("row_index,outcome").eq("import_id", importId).eq("batch_index", batchIndex),
    "Could not load import receipts.").data || [];
    const outcomes = new Map(receipts.map((receipt) => [receipt.row_index, receipt.outcome]));
    const counts = { ...emptyCleanedImportCounts(rows.length), possibleDuplicates: 0 };

    for (const [position, row] of rows.entries()) {
      const cleaned = cleanedRows[position];
      const outcome = outcomes.get(position) || await importRow(supabase, job, batchIndex, position, row, cleaned, context);
      counts[outcome.count_key] += 1;
      if (outcome.possible_duplicate) counts.possibleDuplicates += 1;
      if (cleaned.contact) context.seenEmails.add(cleaned.contact.email_normalized);
    }

    const batchCounts = addCounts({}, counts);
    const totals = addCounts(metadata.cleaned_import_counts, counts);
    const checkpoint = {
      ...job.metadata, processed_rows: totals.rowsImported, last_completed_batch: batchIndex,
      completed_batches: [...completed, key],
      completed_batch_hashes: { ...metadata.completed_batch_hashes, [key]: hash },
      batch_results: { ...metadata.batch_results, [key]: batchCounts }, seen_emails: [...context.seenEmails],
      cleaned_import_counts: totals, failed_batch: null, active_batch: null, active_batch_hash: null,
    };
    const finish = isCompleteImport({ metadata: checkpoint, rows_imported: totals.rowsImported });
    const now = new Date().toISOString();
    const updated = await updateOwnedBatch(supabase, importId, token, {
      rows_imported: totals.rowsImported, contacts_created: totals.contactsCreated, contacts_updated: totals.contactsUpdated,
      restored_customers: totals.restoredCustomers, duplicates_merged: totals.duplicatesMerged,
      possible_duplicates: totals.possibleDuplicates, suppressed_emails: totals.suppressedEmails,
      invalid_emails: totals.invalidEmails, rejected_rows: totals.rejectedRows,
      status: finish ? "completed" : "processing", processing_token: null, processing_until: null,
      last_progress_at: now, metadata: checkpoint,
      ...(finish ? { completed_at: now, duration_seconds: durationSeconds(record.started_at) } : {}),
    });
    if (!updated) throw new Error("Import ownership expired. Resume from saved progress.");
    return { counts: batchCounts, import: updated, skipped: false };
  } catch (error) {
    await updateOwnedBatch(supabase, importId, token, {
      status: "partially_failed", processing_token: null, processing_until: null,
      last_progress_at: new Date().toISOString(),
      metadata: { ...job.metadata, failed_batch: batchIndex, failure_message: "Batch interrupted. Resume from saved progress." },
    }).catch(() => {});
    throw error;
  }
}

async function completeImport(supabase, body) {
  if (!body.importId) throw new Error("Import ID is required.");
  const record = await readImport(supabase, body.importId);
  if (record.status !== "completed") {
    throw new Error("The import is incomplete. Resume using the matching original file or review its recovery status.");
  }
  return { import: record };
}

async function legacyImportHasCompleteEvidence(supabase, record) {
  if (!isCompleteImport(record)) return false;
  const rows = new Set();
  for (let offset = 0; ; offset += EXPORT_PAGE_SIZE) {
    const { data } = assertSupabase(await supabase.from("marketing_import_rows").select("source_row")
      .eq("import_id", record.id).neq("status", "possible_duplicate").order("id")
      .range(offset, offset + EXPORT_PAGE_SIZE - 1), "Could not verify the legacy import row outcomes.");
    for (const item of data || []) {
      if (!Number.isSafeInteger(item.source_row) || item.source_row < 1 || rows.has(item.source_row)) return false;
      rows.add(item.source_row);
    }
    if ((data || []).length < EXPORT_PAGE_SIZE) break;
  }
  return rows.size === Number(record.metadata.total_rows);
}

async function listImportRecovery(supabase) {
  const imports = [];
  for (let offset = 0; ; offset += EXPORT_PAGE_SIZE) {
    const { data } = assertSupabase(await supabase.from("marketing_imports")
      .select("id,status,created_at,started_at,last_progress_at,processing_until,rows_imported,metadata")
      .eq("status", "processing").order("id").range(offset, offset + EXPORT_PAGE_SIZE - 1),
    "Could not load processing imports.");
    for (const record of data || []) {
      const status = classifyImportRecovery(record);
      const accounted = status === "staff_review" && await legacyImportHasCompleteEvidence(supabase, record);
      imports.push({ id: record.id, started_at: record.started_at || record.created_at,
        last_progress_at: record.last_progress_at, processed_rows: record.rows_imported,
        expected_rows: record.metadata?.total_rows ?? null, recovery_status: accounted ? "ready_to_finalize" : status });
    }
    if ((data || []).length < EXPORT_PAGE_SIZE) break;
  }
  return { imports, totals: Object.fromEntries([...new Set(imports.map((item) => item.recovery_status))]
    .map((status) => [status, imports.filter((item) => item.recovery_status === status).length])) };
}

async function getHistory(supabase) { const { data } = assertSupabase(await supabase.from("marketing_imports").select("*").order("created_at", { ascending: false }).limit(12), "Could not load import history."); return { imports: (data || []).map((record) => ({ ...record, recovery_status: classifyImportRecovery(record) })) }; }
// Reports cover one import: the requested one, or the latest import when none is given.
// Previously an unscoped request sorted the whole marketing_import_rows table (raw_data included)
// to return the oldest rows, which caused the 3 Dec statement timeouts and showed stale results.
async function latestImportId(supabase) { const { data } = assertSupabase(await supabase.from("marketing_imports").select("id").order("created_at", { ascending: false }).limit(1), "Could not load import history."); return data?.[0]?.id || ""; }
async function getReports(supabase, body) { const importId = String(body.importId || "").trim() || await latestImportId(supabase); if (!importId) return { importId: "", importResults: [], importResultsCsv: importResultsToCsv([]), rejectedRows: [], duplicateRows: [], promotedRows: [], restoredRows: [], alreadyActiveRows: [], newActiveRows: [], suppressedRows: [], invalidEmailRows: [], possibleDuplicates: [] }; const query = supabase.from("marketing_import_rows").select("*").eq("import_id", importId).order("created_at", { ascending: true }).limit(REPORT_LIMIT); const { data } = assertSupabase(await query, "Could not load import reports."); const rows = data || []; const importResults = rows.map((row) => row.raw_data?._import_result).filter(Boolean); return { importId, importResults, importResultsCsv: importResultsToCsv(importResults), rejectedRows: rows.filter((row) => ["rejected", "error"].includes(row.status)), duplicateRows: rows.filter((row) => row.status === "duplicate_upload"), promotedRows: rows.filter((row) => row.status === "promoted"), restoredRows: rows.filter((row) => row.status === "restored"), alreadyActiveRows: rows.filter((row) => row.status === "already_active"), newActiveRows: rows.filter((row) => row.status === "new_active"), suppressedRows: rows.filter((row) => row.status === "suppressed"), invalidEmailRows: rows.filter((row) => row.status === "invalid"), possibleDuplicates: rows.filter((row) => row.status === "possible_duplicate") }; }

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (request.method !== "POST") { json(response, 405, { ok: false, message: "Method not allowed." }); return; }
  if (!authorize(request)) { json(response, 401, { ok: false, message: "Customer import API access denied." }); return; }
  const body = parseBody(request);
  try {
    const supabase = getSupabase();
    const action = body.action || "history";
    let result;
    if (action === "backup") result = { backup: await createBackup(supabase) };
    else if (action === "start") result = await startImport(supabase, body);
    else if (action === "batch") result = await processBatch(supabase, body);
    else if (action === "complete") result = await completeImport(supabase, body);
    else if (action === "history") result = await getHistory(supabase);
    else if (action === "recovery") result = await listImportRecovery(supabase);
    else if (action === "reports") result = await getReports(supabase, body);
    else throw new Error("Unknown import API action.");
    json(response, 200, { ok: true, ...result });
  } catch (error) {
    console.error("Marketing contact import API error", { action: body.action, code: error?.code });
    json(response, 500, { ok: false, message: error?.message || "Import API error." });
  }
}
