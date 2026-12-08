import handler from "./marketing-daily-operations.js";
import { withMarketingUiNoLock } from "../lib/marketingUiNoLock.js";
import { secureMatch } from "../lib/youtubeShorts.js";
import { youtubeReportAllowed } from "../lib/youtubeShortsReporting.js";

const serve = withMarketingUiNoLock(handler, "Marketing operations");
export default function marketingOperationsUi(request, response) {
  request[youtubeReportAllowed] = secureMatch(
    request.headers?.["x-marketing-customer-database-key"], process.env.MARKETING_CUSTOMER_DATABASE_API_KEY,
  );
  return serve(request, response);
}
