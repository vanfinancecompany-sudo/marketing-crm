// Scheduled daily (06:00 UTC) and authenticated manual/backfill Google Search Console sync worker.
// Protected by CRON_SECRET (Vercel cron) or MARKETING_CUSTOMER_DATABASE_API_KEY via timingSafeEqual.
// Enforces: Preview write protection, shared execution time budget, server-side backfill approval,
// fail-closed storage guard, and strict incomplete-import reporting (never marks partial runs as success).

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import {
  MANUAL_REFRESH_COOLDOWN_MS,
  SEO_SITE_LIST,
  SHARED_SYNC_TIME_BUDGET_MS,
  assertDatabaseWriteAllowed,
  resolveSeoSite,
  resolveSupabaseCredentials,
} from "../lib/seoRankingConfig.js";
import {
  assertBackfillEligibility,
  runSeoSync,
  summarizeSyncOutcomeError,
} from "../lib/seoRankingSync.js";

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
  const { url, serviceRoleKey } = resolveSupabaseCredentials(environment, { forWrite: true });
  if (!url || !serviceRoleKey) {
    throw new Error("Supabase server credentials are not configured.");
  }
  return createClient(url, serviceRoleKey, {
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
    // Hard Preview isolation: block any write in Vercel Preview unless isolated DB is explicitly configured
    assertDatabaseWriteAllowed(process.env);

    const db = getSupabase();
    const body = request.method === "POST" ? parseBody(request) : {};
    const requestedSite = request.query?.site || body.site;
    const sites = requestedSite ? [resolveSeoSite(requestedSite)].filter(Boolean) : SEO_SITE_LIST;
    if (!sites.length) {
      return response.status(400).json({ ok: false, error: "Unknown website key." });
    }

    // Single shared deadline across the entire Vercel function invocation (daily + backfill)
    const sharedDeadlineMs = Date.now() + SHARED_SYNC_TIME_BUDGET_MS;

    if (access === "cron" && request.method === "GET") {
      const dailyResult = await runSeoSync({ db, sites, mode: "daily", deadlineMs: sharedDeadlineMs });
      const { data: states } = await db
        .from("seo_sync_state")
        .select("site_id,backfill_status,backfill_approved_at,sample_verified_ok,property_verified_at")
        .eq("backfill_status", "running");

      const activeBackfillIds = new Set(
        (states || [])
          .filter((s) => s.backfill_approved_at && s.sample_verified_ok && s.property_verified_at)
          .map((s) => s.site_id),
      );
      const backfillSites = sites.filter((s) => activeBackfillIds.has(s.siteId));
      let backfillResult = null;
      if (backfillSites.length && Date.now() < sharedDeadlineMs - 20_000) {
        backfillResult = await runSeoSync({
          db,
          sites: backfillSites,
          mode: "backfill",
          maxBackfillDaysPerRun: 7,
          deadlineMs: sharedDeadlineMs,
        });
      }

      const complete = Boolean(dailyResult.complete && (!backfillResult || backfillResult.complete));
      const ok = Boolean(dailyResult.ok && (!backfillResult || backfillResult.ok));
      const anyFailed = dailyResult.state === "failed" || backfillResult?.state === "failed";
      const status = anyFailed ? 500 : complete ? 200 : 207;

      const combinedError = [
        dailyResult.error || summarizeSyncOutcomeError(dailyResult.sites),
        backfillResult ? (backfillResult.error || summarizeSyncOutcomeError(backfillResult.sites)) : "",
      ].filter(Boolean).join(" · ");

      return response.status(status).json({
        ok: ok && complete,
        complete,
        state: anyFailed ? "failed" : complete ? "success" : "partial",
        ...(combinedError ? { error: combinedError } : {}),
        daily: dailyResult,
        backfill: backfillResult,
      });
    }

    const mode = body.mode === "backfill" ? "backfill" : "manual";

    // Server-side backfill approval enforcement on operator backfill endpoint
    if (mode === "backfill") {
      for (const site of sites) {
        await assertBackfillEligibility(db, site.siteId, { requireExistingApproval: true });
      }
    } else {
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
    const result = await runSeoSync({
      db,
      sites,
      mode,
      maxBackfillDaysPerRun: maxDays,
      deadlineMs: sharedDeadlineMs,
    });
    const status = result.state === "failed" ? 500 : result.complete ? 200 : 207;
    const topError = result.error || summarizeSyncOutcomeError(result.sites);
    return response.status(status).json({
      ...result,
      ...(topError ? { error: topError, message: topError } : {}),
    });
  } catch (error) {
    const code = Number(error?.status) || 500;
    console.error("[seo-ranking-sync] failed", { status: code, message: String(error?.message || error).slice(0, 250) });
    return response.status(code).json({
      ok: false,
      error: String(error?.message || "SEO Ranking Centre synchronisation failed.").slice(0, 350),
    });
  }
}

export default withCronHealth("/api/seo-ranking-sync", handler);
