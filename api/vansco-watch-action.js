import {
  WATCH_TABLE,
  cacheRowToActionPayload,
  getSupabaseAdmin,
  normalizeActionRecord,
  normalizeRegistration,
  normalizeUrl,
} from "./_vansco-cache-utils.js";
import {
  encodeVatPendingVerificationInNotes,
  parseVatPendingVerification,
  stripVatPendingVerificationMarker,
} from "../lib/dealerKitVatWatch.js";
import {
  encodeRent2BuyPendingVerificationInNotes,
  parseRent2BuyPendingVerification,
  stripRent2BuyPendingVerificationMarker,
} from "../lib/dealerKitRent2BuyPriceWatch.js";

function stripAllPendingMarkers(notes = "") {
  return stripRent2BuyPendingVerificationMarker(stripVatPendingVerificationMarker(notes));
}

function preservePendingMarkers(baseNotes = "", pendingVat = null, pendingRent2Buy = null) {
  let next = stripAllPendingMarkers(baseNotes);
  if (pendingVat) next = encodeVatPendingVerificationInNotes(next, pendingVat);
  if (pendingRent2Buy) next = encodeRent2BuyPendingVerificationInNotes(next, pendingRent2Buy);
  return next;
}

const ALLOWED_MATCH_STATUSES = new Set([
  "missing",
  "listed",
  "needs_review",
  "no_longer_on_vansco",
  "reserved_still_listed",
]);

const ALLOWED_SOURCE_STATUSES = new Set([
  "available",
  "reserved",
  "sold",
  "deposit_taken",
  "unknown",
]);

export function isMarketingStockWatchActionAuthorized(request, environment = process.env) {
  const expected = String(environment.MARKETING_CUSTOMER_DATABASE_API_KEY || "").trim().slice(0, 2000);
  const header = String(request.headers?.["x-marketing-customer-database-key"] || "").trim().slice(0, 2000);
  const authorization = String(request.headers?.authorization || "").trim().slice(0, 2200);
  const bearer = authorization.replace(/^Bearer\s+/i, "");
  return Boolean(expected && (header === expected || bearer === expected));
}

async function readJsonBody(request) {
  if (request.body && typeof request.body === "object") return request.body;
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function uuidOrEmpty(value) {
  const text = String(value || "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text) ? text : "";
}

function storedWorkflowStatus(requestedStatus) {
  const status = String(requestedStatus || "new").toLowerCase();

  // Supabase table constraints already allow the older not_listing_* values.
  // Use not_listing_spec as the stored permanent no-go value and label it
  // as "Never show again" in the UI.
  if (status === "never_show_again" || status === "hard_delete") return "not_listing_spec";
  if (status === "hidden") return "ignored";
  return status;
}

function safeMatchStatus(record) {
  const fromRecord = String(record?.matchStatus || record?.match_status || "").toLowerCase();
  if (ALLOWED_MATCH_STATUSES.has(fromRecord)) return fromRecord;

  const displayStatus = String(record?.displayStatus || record?.display_status || "").toLowerCase();
  if (displayStatus === "reserved") return "reserved_still_listed";
  if (displayStatus === "hidden_already_ok") return "listed";
  if (displayStatus === "missing" || displayStatus === "back_in_stock" || displayStatus === "hidden" || displayStatus === "never") return "missing";

  return "missing";
}

export function safeImageReadySourceStatus(record) {
  const raw = String(record?.sourceStatus || record?.source_status || record?.status || record?.availability || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const aliases = {
    in_stock: "available",
    instock: "available",
    live: "available",
    for_sale: "available",
    due_in: "available",
    awaiting_delivery: "reserved",
  };
  const normalized = aliases[raw] || raw;
  return ALLOWED_SOURCE_STATUSES.has(normalized) ? normalized : "unknown";
}

export function safeActionPayload(pipeline, record, workflowStatus, notes) {
  const payload = cacheRowToActionPayload(pipeline, record, workflowStatus, notes);

  // The vansco_stock_watch.match_status check constraint only accepts the older
  // comparison statuses. New UI buckets such as Hidden, Back in stock, and Never
  // show again must be stored as workflow_status decisions, not match_status.
  payload.match_status = safeMatchStatus(record);

  // DealerKit has valid live statuses that the legacy watch-table constraint does
  // not know about. Persist schema-safe equivalents for every Stock Watch action.
  payload.source_status = safeImageReadySourceStatus(record);

  return payload;
}

async function findExistingAction({ supabase, pipeline, registration, stockUrl, actionId }) {
  if (actionId) {
    const { data, error } = await supabase
      .from(WATCH_TABLE)
      .select("*")
      .eq("id", actionId)
      .maybeSingle();
    if (error) throw error;
    if (data) return data;
  }

  if (registration) {
    const { data, error } = await supabase
      .from(WATCH_TABLE)
      .select("*")
      .eq("pipeline", pipeline)
      .eq("registration", registration)
      .maybeSingle();
    if (error) throw error;
    if (data) return data;
  }

  if (stockUrl) {
    const { data, error } = await supabase
      .from(WATCH_TABLE)
      .select("*")
      .eq("pipeline", pipeline)
      .eq("stock_url", stockUrl)
      .maybeSingle();
    if (error) throw error;
    if (data) return data;
  }

  return null;
}

async function removeExistingAction({ supabase, pipeline, registration, stockUrl, actionId }) {
  let deleted = null;

  if (actionId) {
    const { data, error } = await supabase
      .from(WATCH_TABLE)
      .delete()
      .eq("id", actionId)
      .select("*")
      .maybeSingle();
    if (error) throw error;
    if (data) deleted = data;
  }

  if (!deleted && registration) {
    const { data, error } = await supabase
      .from(WATCH_TABLE)
      .delete()
      .eq("pipeline", pipeline)
      .eq("registration", registration)
      .select("*");
    if (error) throw error;
    if (Array.isArray(data) && data[0]) deleted = data[0];
  }

  if (!deleted && stockUrl) {
    const { data, error } = await supabase
      .from(WATCH_TABLE)
      .delete()
      .eq("pipeline", pipeline)
      .eq("stock_url", stockUrl)
      .select("*");
    if (error) throw error;
    if (Array.isArray(data) && data[0]) deleted = data[0];
  }

  return deleted;
}

function canQueryExistingAction(supabase) {
  const probe = supabase?.from?.(WATCH_TABLE);
  if (!probe || typeof probe.select !== "function") return false;
  const selected = probe.select("*");
  return Boolean(selected && typeof selected.eq === "function");
}

export async function handleVanscoWatchAction(
  request,
  response,
  { environment = process.env, getSupabase = getSupabaseAdmin } = {},
) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (!isMarketingStockWatchActionAuthorized(request, environment)) {
    response.status(401).json({ ok: false, message: "Marketing CRM access is required." });
    return;
  }
  if (request.method !== "POST") {
    response.status(405).json({ ok: false, message: "Method not allowed." });
    return;
  }

  try {
    const body = await readJsonBody(request);
    const pipeline = String(body.pipeline || "finance").toLowerCase();
    const requestedWorkflowStatus = String(body.workflowStatus || "new").toLowerCase();
    const workflowStatus = storedWorkflowStatus(requestedWorkflowStatus);
    const notes = body.notes || "";
    const record = body.record || {};
    const supabase = getSupabase();

    const registration = normalizeRegistration(record.registration);
    const stockUrl = normalizeUrl(record.stockUrl || record.stock_url);
    const actionId = uuidOrEmpty(record.watchActionId || record.watch_action_id || "");
    const payload = safeActionPayload(pipeline, record, workflowStatus, notes);

    if (requestedWorkflowStatus === "new") {
      // Fail closed on any existing-action lookup error: never proceed to deletion
      // when we cannot verify whether pending Finance or Rent2Buy verification state is stored.
      const existingForReset = canQueryExistingAction(supabase)
        ? await findExistingAction({ supabase, pipeline, registration, stockUrl, actionId })
        : null;
      const incomingPendingVat = parseVatPendingVerification(record?.notes || "")
        || (record?.vatPublicVerificationPending?.targetWixVatText ? record.vatPublicVerificationPending : null);
      const incomingPendingRent2Buy = parseRent2BuyPendingVerification(record?.notes || "")
        || (record?.rent2buyPublicVerificationPending?.targetMonthlyExVat ? record.rent2buyPublicVerificationPending : null);
      if (!existingForReset && (incomingPendingVat || incomingPendingRent2Buy) && !canQueryExistingAction(supabase)) {
        throw new Error("Could not verify existing Stock Watch action record before reset.");
      }
      const pendingVat = parseVatPendingVerification(existingForReset?.notes || "");
      const pendingRent2Buy = parseRent2BuyPendingVerification(existingForReset?.notes || "");
      if (existingForReset?.id && (pendingVat || pendingRent2Buy)) {
        const preservedNotes = preservePendingMarkers(notes, pendingVat, pendingRent2Buy);
        const { data: savedReset, error: resetError } = await supabase
          .from(WATCH_TABLE)
          .update({ workflow_status: "new", notes: preservedNotes, updated_at: new Date().toISOString() })
          .eq("id", existingForReset.id)
          .select("*")
          .single();
        if (resetError) throw resetError;
        const normalizedReset = normalizeActionRecord(savedReset);
        response.status(200).json({
          ok: true,
          record: {
            ...normalizedReset,
            notes: stripAllPendingMarkers(normalizedReset.notes),
            vatPublicVerificationPending: parseVatPendingVerification(savedReset?.notes || ""),
            rent2buyPublicVerificationPending: parseRent2BuyPendingVerification(savedReset?.notes || ""),
          },
        });
        return;
      }
      await removeExistingAction({ supabase, pipeline, registration, stockUrl, actionId });
      response.status(200).json({
        ok: true,
        record: {
          ...record,
          workflowStatus: "new",
          workflow_status: "new",
          watchActionId: "",
          notes,
        },
      });
      return;
    }

    const existing = await findExistingAction({ supabase, pipeline, registration, stockUrl, actionId });
    const existingPendingVat = parseVatPendingVerification(existing?.notes || "")
      || parseVatPendingVerification(record?.notes || "")
      || (record?.vatPublicVerificationPending?.targetWixVatText ? record.vatPublicVerificationPending : null);
    const existingPendingRent2Buy = parseRent2BuyPendingVerification(existing?.notes || "")
      || parseRent2BuyPendingVerification(record?.notes || "")
      || (record?.rent2buyPublicVerificationPending?.targetMonthlyExVat ? record.rent2buyPublicVerificationPending : null);
    if (existingPendingVat || existingPendingRent2Buy) {
      payload.notes = preservePendingMarkers(payload.notes, existingPendingVat, existingPendingRent2Buy);
    }

    const query = existing
      ? supabase.from(WATCH_TABLE).update(payload).eq("id", existing.id).select("*").single()
      : supabase.from(WATCH_TABLE).insert(payload).select("*").single();

    const { data: saved, error: saveError } = await query;
    if (saveError) throw saveError;

    const normalized = normalizeActionRecord(saved);
    response.status(200).json({
      ok: true,
      record: {
        ...normalized,
        notes: stripAllPendingMarkers(normalized.notes),
        vatPublicVerificationPending: parseVatPendingVerification(saved?.notes || ""),
        rent2buyPublicVerificationPending: parseRent2BuyPendingVerification(saved?.notes || ""),
      },
    });
  } catch (error) {
    response.status(500).json({ ok: false, message: error?.message || "Could not save Vansco Stock Watch action." });
  }
}

export default function handler(request, response) {
  return handleVanscoWatchAction(request, response);
}
