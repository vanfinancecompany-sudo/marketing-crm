// Facebook Reel first comments worker (Rent2Buy and Van Finance Company).
//   Cron (CRON_SECRET):            runs the worker; posts only when FACEBOOK_REEL_COMMENTS_ENABLED=true.
//   CRM key + ?dryRun=1:           read-only plan of the tasks a run would create; no Composio calls.
// Responses never contain credentials.
import { timingSafeEqual } from "node:crypto";
import { withCronHealth } from "../lib/cronHealthTelemetry.js";
import { runReelComments } from "../lib/reelComments/worker.js";
import { checkListingLive, createSupabaseStore, serviceClient } from "../lib/reelComments/store.js";

const ACCESS_HEADER = "x-marketing-customer-database-key";

function same(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return y.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

export function accessFor(request, environment = process.env) {
  const authorization = String(request.headers?.authorization || "");
  if (environment.CRON_SECRET && same(authorization, `Bearer ${environment.CRON_SECRET}`)) return "cron";
  const key = environment.MARKETING_CUSTOMER_DATABASE_API_KEY;
  if (key && (same(request.headers?.[ACCESS_HEADER], key) || same(authorization, `Bearer ${key}`))) return "operator";
  return "";
}

async function handler(request, response) {
  response.setHeader("Cache-Control", "no-store, max-age=0");
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return response.status(405).json({ ok: false, error: "Method not allowed." });
  }
  const access = accessFor(request);
  if (!access) return response.status(401).json({ ok: false, error: "Not authorised." });
  const dryRun = access !== "cron" || String(request.query?.dryRun || "") === "1";
  try {
    const store = createSupabaseStore(serviceClient());
    const result = await runReelComments({ store, dryRun, checkListing: (url) => checkListingLive(url) });
    return response.status(200).json(result);
  } catch (error) {
    console.error("[facebook-reel-comments] run failed", { message: String(error?.message || error).slice(0, 200), code: error?.code });
    return response.status(500).json({ ok: false, state: "failed", error: "Reel comment run failed; see the server log." });
  }
}

export default withCronHealth("/api/facebook-reel-comments", handler);
