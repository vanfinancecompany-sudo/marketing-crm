// Supabase persistence for Facebook Reel first comments. Service-role only; no credentials stored.
import { createClient } from "@supabase/supabase-js";
import { BRANDS, normaliseRegistration } from "./plan.js";
import { isActiveMarketingRow, normalizeRegistrationKey } from "../../services/marketingVehicleContract.js";
import { projectPublicDealerKitAvailability } from "../dealerKitPublicAvailability.mjs";

const TASKS = "facebook_reel_comment_tasks";
const CALLS = "facebook_reel_comment_proxy_calls";
const STATE = "facebook_reel_comment_state";
const WORK_STATUSES = ["pending", "resolved", "ready", "uncertain"];

async function rows(query) {
  const result = await query;
  if (result.error) throw result.error;
  return result.data || [];
}

export function serviceClient(environment = process.env) {
  if (!environment.SUPABASE_URL || !environment.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Missing server Supabase environment variables.");
  }
  return createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function createSupabaseStore(db) {
  return {
    /** Buffer-confirmed Facebook Reels for a brand, newest first. */
    async loadReelEvents(brandKey, { sinceIso, limit = 1000 }) {
      const brand = BRANDS[brandKey];
      const data = await rows(db.from("marketing_daily_activity_events")
        .select("source_id,metadata,occurred_at")
        .eq("source", "buffer_publish")
        .eq("activity_type", brand.activityType)
        .gte("occurred_at", sinceIso)
        .order("occurred_at", { ascending: false })
        .limit(limit));
      return data
        .map((row) => ({
          sourceId: String(row.source_id || ""),
          bufferPostId: String(row.metadata?.buffer_post_id || ""),
          registration: normaliseRegistration(row.metadata?.registration),
          sentAt: String(row.metadata?.sent_at || row.occurred_at || ""),
          sent: String(row.metadata?.buffer_status || "") === "sent",
        }))
        .filter((e) => e.sent && e.bufferPostId && e.registration.length >= 2 && Number.isFinite(Date.parse(e.sentAt)));
    },

    async listTasks(brandKey) {
      return rows(db.from(TASKS)
        .select("id,brand,buffer_post_id,origin,status,sent_at,video_id")
        .eq("brand", brandKey)
        .order("sent_at", { ascending: false })
        .limit(2000));
    },

    async insertTasks(newRows) {
      if (!newRows.length) return 0;
      const data = await rows(db.from(TASKS)
        .upsert(newRows, { onConflict: "buffer_post_id", ignoreDuplicates: true })
        .select("id"));
      return data.length;
    },

    async loadWorkTasks(nowIso) {
      const [due, stranded] = await Promise.all([
        rows(db.from(TASKS).select("*").in("status", WORK_STATUSES).lte("next_attempt_at", nowIso)
          .order("sent_at", { ascending: false }).limit(300)),
        rows(db.from(TASKS).select("*").eq("status", "writing").lt("lease_until", nowIso).limit(50)),
      ]);
      return [...due, ...stranded];
    },

    /** Conditional update: applies only while the task is still in fromStatus. */
    async updateTask(id, patch, { fromStatus } = {}) {
      let query = db.from(TASKS).update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
      if (fromStatus) query = query.eq("status", fromStatus);
      const data = await rows(query.select("*"));
      return data[0] || null;
    },

    async proxyCallCounts(nowIso, windowDays) {
      const now = Date.parse(nowIso);
      const windowStart = new Date(now - windowDays * 86400000).toISOString();
      const dayStart = new Date(now - 86400000).toISOString();
      const [month, day] = await Promise.all([
        db.from(CALLS).select("id", { count: "exact", head: true }).gte("called_at", windowStart),
        db.from(CALLS).select("id", { count: "exact", head: true }).gte("called_at", dayStart),
      ]);
      if (month.error) throw month.error;
      if (day.error) throw day.error;
      return { used31d: month.count || 0, usedToday: day.count || 0 };
    },

    async recordProxyCall(row) {
      await rows(db.from(CALLS).insert([row]).select("id"));
    },

    async getState(key) {
      const data = await rows(db.from(STATE).select("value").eq("key", key).limit(1));
      return data[0]?.value || null;
    },

    async setState(key, value) {
      await rows(db.from(STATE).upsert([{ key, value, updated_at: new Date().toISOString() }], { onConflict: "key" }).select("key"));
    },

    async acquireLock(runId, nowIso, leaseMs) {
      await rows(db.from(STATE).upsert([{ key: "worker_lock", value: {} }], { onConflict: "key", ignoreDuplicates: true }).select("key"));
      const leaseUntil = new Date(Date.parse(nowIso) + leaseMs).toISOString();
      const data = await rows(db.from(STATE)
        .update({ value: { runId }, lease_until: leaseUntil, updated_at: nowIso })
        .eq("key", "worker_lock")
        .or(`lease_until.is.null,lease_until.lt."${nowIso}"`)
        .select("key"));
      return data.length === 1;
    },

    async releaseLock(runId) {
      await rows(db.from(STATE).update({ lease_until: null, value: { runId, releasedAt: new Date().toISOString() } })
        .eq("key", "worker_lock").contains("value", { runId }).select("key"));
    },

    /**
     * Actual stock availability per registration: an active row in the brand's CRM stock table
     * (rent_vehicles for Rent2Buy, facebook_adverts for VFC, the same tables the publishing
     * workers use) and not reserved or sold in DealerKit's latest status. Throws if any source
     * cannot be read, so the caller fails closed.
     */
    async stockAvailability(brandKey, registrations) {
      const wanted = new Set(registrations.map(normaliseRegistration).filter(Boolean));
      const result = new Map();
      if (!wanted.size) return result;
      const since = new Date(Date.now() - 14 * 86400000).toISOString();
      const [stock, dealerKit] = await Promise.all([
        brandKey === "rent2buy"
          ? rows(db.from("rent_vehicles").select("registration,webLink,is_active").eq("is_active", true).limit(1000))
          : rows(db.from("facebook_adverts").select("title,weblink,is_active").eq("is_active", true).limit(1000)),
        rows(db.from("dealerkit_stock_state").select("registration,supplier_stock_id,source_status,last_status,last_seen_at")
          .gte("last_seen_at", since).order("last_seen_at", { ascending: false }).limit(2000)),
      ]);
      const active = new Map();
      for (const row of stock) {
        if (!isActiveMarketingRow(row)) continue;
        const reg = brandKey === "rent2buy" ? normaliseRegistration(row.registration) : normalizeRegistrationKey(row.title);
        if (reg) active.set(reg, String(row.webLink || row.weblink || ""));
      }
      const unavailable = new Map(projectPublicDealerKitAvailability(dealerKit, []).map((r) => [r.registration, r.status]));
      for (const reg of wanted) {
        if (!active.has(reg)) result.set(reg, { available: false, reason: "not_in_active_stock" });
        else if (unavailable.has(reg)) result.set(reg, { available: false, reason: unavailable.get(reg) === "reserved" ? "reserved" : "sold_or_removed" });
        else result.set(reg, { available: true, reason: "", webLink: active.get(reg) });
      }
      return result;
    },

    async healthSnapshot(nowIso, windowDays) {
      const since = new Date(Date.parse(nowIso) - 45 * 86400000).toISOString();
      const [tasks, counts, identity, lastRun] = await Promise.all([
        rows(db.from(TASKS).select("brand,status,origin,sent_at,posted_at,last_error,last_error_kind,updated_at,next_attempt_at")
          .gte("sent_at", since).order("sent_at", { ascending: false }).limit(2000)),
        this.proxyCallCounts(nowIso, windowDays),
        Promise.all(Object.keys(BRANDS).map((b) => this.getState(`identity:${b}`))),
        this.getState("last_run"),
      ]);
      return { tasks, counts, identity: Object.fromEntries(Object.keys(BRANDS).map((b, i) => [b, identity[i]])), lastRun };
    },
  };
}

/** Free HTTP check that the vehicle's listing is live (200 without a redirect away). */
export async function checkListingLive(url, { fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "MarketingCRM-ReelComments/1.0 (listing check)" },
      signal: AbortSignal.timeout(10_000),
    });
    return { live: response.status === 200, status: response.status };
  } catch {
    return { live: false, status: 0, transient: true };
  }
}
