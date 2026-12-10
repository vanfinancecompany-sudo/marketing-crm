// Scheduled daily (06:00 UTC) and authenticated manual/backfill Google Search Console sync worker.
// Protected by CRON_SECRET (Vercel cron) or MARKETING_CUSTOMER_DATABASE_API_KEY via timingSafeEqual.
// Never consumes AI credits or depends on an AI agent.

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import {
  MANUAL_REFRESH_COOLDOWN_MS,
  SEO_SITE_LIST,
  resolveSeoSite,
} from "../lib/seoRankingConfig.js";
import { runSeoSync } from "../lib/seoRankingSync.js";

export const config = { maxDuration: 300 };

const ACCESS_HEADER = "x-marketing-customer-database-key";

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return right.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function authorizeSeoSync(request, environment = process.env) {
  const auth = String(request?.headers?.authorization || "");
  if (environment.CRON_SECRET && safeEqual(auth, `Bearer ${environment.CRON_SECRET}`)) {
    return "cron";
  }
  const key = environment.MARKETING_CUSTOMER_DATABASE_API_KEY;
  if (key && (safeEqual(request?.headers?.[ACCESS_HEADER], key) || safeEqual(auth, `Bearer ${key}`))) {
    return "operator";
  }
  return "";
}

function getSupabase(environment = process.env) {
  if (!environment.SUPABASE_URL || !environment.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Supabase server credentials are not configured.");
  }
  return createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function parseBody(request) {
  if (!request?.body) return {};
  if (typeof request.body === "object") return request.body;
  try {
    return JSON.parse(String(request.body));
  } catch {
    return {};
  }
}

async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (request.method !== "GET" && request.method !== "POST") {
    response.setHeader("Allow", "GET, POST");
    return response.status(405).json({ ok: false, error: "Method not allowed." });
  }

  const access = authorizeSeoSync(request);
  if (!access) {
    return response.status(401).json({ ok: false, error: "Not authorised." });
  }

  try {
    const db = getSupabase();
    const body = request.method === "POST" ? parseBody(request) : {};
    const requestedSite = request.query?.site || body.site;
    const sites = requestedSite ? [resolveSeoSite(requestedSite)].filter(Boolean) : SEO_SITE_LIST;
    if (!sites.length) {
      return response.status(400).json({ ok: false, error: "Unknown website key." });
    }

    // Automatic daily cron: runs daily finalized + 7-day recheck for both websites,
    // and advances resumable backfill ONLY if backfill_status is explicitly set to 'running'.
    if (access === "cron" && request.method === "GET") {
      const dailyResult = await runSeoSync({ db, sites, mode: "daily" });
      const { data: states } = await db
        .from("seo_sync_state")
        .select("site_id,backfill_status")
        .eq("backfill_status", "running");
      const activeBackfillIds = new Set((states || []).map((s) => s.site_id));
      const backfillSites = sites.filter((s) => activeBackfillIds.has(s.siteId));
      let backfillResult = null;
      if (backfillSites.length) {
        backfillResult = await runSeoSync({
          db,
          sites: backfillSites,
          mode: "backfill",
          maxBackfillDaysPerRun: 7,
          timeBudgetMs: 120_000,
        });
      }
      const ok = dailyResult.ok && (!backfillResult || backfillResult.ok);
      return response.status(ok ? 200 : 207).json({
        ok,
        daily: dailyResult,
        backfill: backfillResult,
      });
    }

    // Operator manual refresh / backfill chunk with strict server-side rate-limit cooldown
    const mode = body.mode === "backfill" ? "backfill" : "manual";
    if (mode === "manual") {
      const { data: states } = await db
        .from("seo_sync_state")
        .select("site_id,last_manual_refresh_at")
        .in("site_id", sites.map((s) => s.siteId));
      const nowMs = Date.now();
      for (const st of states || []) {
        const lastMs = st.last_manual_refresh_at ? Date.parse(st.last_manual_refresh_at) : 0;
        if (lastMs && nowMs - lastMs < MANUAL_REFRESH_COOLDOWN_MS) {
          const retrySec = Math.ceil((MANUAL_REFRESH_COOLDOWN_MS - (nowMs - lastMs)) / 1000);
          response.setHeader("Retry-After", String(retrySec));
          return response.status(429).json({
            ok: false,
            error: `Manual refresh is rate-limited. Please wait ${retrySec} seconds before refreshing again.`,
            retry_after_seconds: retrySec,
          });
        }
      }
    }

    const maxDays = Math.max(1, Math.min(20, Number(body.maxBackfillDays || 7)));
    const result = await runSeoSync({ db, sites, mode, maxBackfillDaysPerRun: maxDays });
    return response.status(result.ok ? 200 : 207).json(result);
  } catch (error) {
    console.error("[seo-ranking-sync] failed", { message: String(error?.message || error).slice(0, 250) });
    return response.status(500).json({
      ok: false,
      error: String(error?.message || "SEO Ranking Centre synchronisation failed.").slice(0, 300),
    });
  }
}

export default withCronHealth("/api/seo-ranking-sync", handler);
