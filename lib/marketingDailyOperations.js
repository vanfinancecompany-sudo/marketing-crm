export const DAILY_ACTIVITY_TYPES = Object.freeze([
  "van_finance_facebook_post",
  "van_finance_facebook_story",
  "van_finance_instagram_post",
  "van_finance_instagram_story",
  "van_finance_instagram_reel",
  "rent2buy_facebook_post",
  "rent2buy_facebook_story",
  "vansco_facebook_post",
  "vansco_facebook_story",
  "vansco_emails_sent",
  "vansco_333_google_business_post",
  "vansco_airport_google_business_post",
  "vansco_new_forest_google_business_post",
  "van_finance_google_business_post",
  "rent2buy_google_business_post",
  "van_finance_groups_post",
  "rent2buy_groups_post",
  "van_finance_marketplace_post",
  "rent2buy_marketplace_post",
  "van_finance_reel",
  "rent2buy_reel",
  "emails_sent",
  "knowledge_hub_article",
]);

export const EVENT_ACTIVITY_TYPES = Object.freeze(DAILY_ACTIVITY_TYPES.filter((type) => !["emails_sent","vansco_emails_sent"].includes(type)));
export const SOCIAL_ACTIVITY_TYPES = Object.freeze(EVENT_ACTIVITY_TYPES.filter((type) => type !== "knowledge_hub_article"));

export const DEFAULT_DAILY_TARGETS = Object.freeze({
  van_finance_facebook_post: 10,
  van_finance_facebook_story: 3,
  van_finance_instagram_post: 20,
  van_finance_instagram_story: 3,
  van_finance_instagram_reel: 10,
  rent2buy_facebook_post: 10,
  rent2buy_facebook_story: 3,
  vansco_facebook_post: 30,
  vansco_facebook_story: 5,
  vansco_emails_sent: 0,
  vansco_333_google_business_post: 10,
  vansco_airport_google_business_post: 10,
  vansco_new_forest_google_business_post: 10,
  van_finance_google_business_post: 5,
  rent2buy_google_business_post: 5,
  van_finance_groups_post: 5,
  rent2buy_groups_post: 5,
  van_finance_marketplace_post: 5,
  rent2buy_marketplace_post: 5,
  van_finance_reel: 10,
  rent2buy_reel: 10,
  emails_sent: 200,
  knowledge_hub_article: 0,
  off_day: false,
});

export const ACTIVITY_LABELS = Object.freeze({
  van_finance_facebook_post: "Van Finance Facebook posts",
  van_finance_facebook_story: "Van Finance Facebook Stories",
  van_finance_instagram_post: "Van Finance Instagram posts",
  van_finance_instagram_story: "Van Finance Instagram Stories",
  van_finance_instagram_reel: "Van Finance Instagram Reels",
  rent2buy_facebook_post: "Rent2Buy Facebook posts",
  rent2buy_facebook_story: "Rent2Buy Facebook Stories",
  vansco_facebook_post: "Vansco Facebook posts",
  vansco_instagram_post: "Vansco Instagram posts",
  vansco_facebook_story: "Vansco Facebook Stories",
  vansco_emails_sent: "Vansco Email Studio",
  vansco_333_google_business_post: "Vansco 333 Google Business",
  vansco_airport_google_business_post: "Vansco Airport Google Business",
  vansco_new_forest_google_business_post: "Vansco New Forest Google Business",
  van_finance_google_business_post: "Van Finance Google Business posts",
  rent2buy_google_business_post: "Rent2Buy Google Business posts",
  van_finance_groups_post: "Van Finance Groups & Classifieds",
  rent2buy_groups_post: "Rent2Buy Facebook Groups",
  van_finance_marketplace_post: "Van Finance Marketplace",
  rent2buy_marketplace_post: "Rent2Buy Marketplace",
  van_finance_reel: "Van Finance Facebook Reels",
  rent2buy_reel: "Rent2Buy Facebook Reels",
  emails_sent: "Marketing emails",
  knowledge_hub_article: "Knowledge Hub articles",
});

export function cleanTargetValue(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(10000, Math.floor(number))) : fallback;
}

export function normalizeTargets(value = {}) {
  return DAILY_ACTIVITY_TYPES.reduce((targets, type) => {
    targets[type] = cleanTargetValue(value[type], DEFAULT_DAILY_TARGETS[type]);
    return targets;
  }, { off_day: Boolean(value.off_day) });
}

export function londonDateKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value).reduce((result, part) => {
    if (part.type !== "literal") result[part.type] = part.value;
    return result;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function londonWeekday(value = new Date()) {
  const label = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short" }).format(value);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(label);
}

function londonMidnight(dateKey) {
  const [year, month, day] = String(dateKey || "").split("-").map(Number);
  if (!year || !month || !day) throw new Error("Invalid UK activity date.");
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  let start = new Date(targetUtc);
  for (let index = 0; index < 3; index += 1) {
    const displayed = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(start).reduce((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});
    const displayedUtc = Date.UTC(Number(displayed.year), Number(displayed.month) - 1, Number(displayed.day), Number(displayed.hour), Number(displayed.minute), Number(displayed.second));
    start = new Date(start.getTime() - (displayedUtc - targetUtc));
  }
  return start;
}

export function londonDateRange(dateKey) {
  const [year, month, day] = String(dateKey || "").split("-").map(Number);
  if (!year || !month || !day) throw new Error("Invalid UK activity date.");
  const nextDateKey = new Date(Date.UTC(year, month - 1, day + 1, 12)).toISOString().slice(0, 10);
  return { start: londonMidnight(dateKey).toISOString(), end: londonMidnight(nextDateKey).toISOString() };
}

export function resolveTargetsForDate({ dateKey, weekday, schedules = [], overrides = [] }) {
  const override = overrides.find((row) => row.activity_date === dateKey);
  if (override) return { ...normalizeTargets(override), source: "override", effective_from: dateKey };
  const eligible = schedules
    .filter((row) => Number(row.weekday) === Number(weekday) && String(row.effective_from || "") <= dateKey)
    .sort((a, b) => String(b.effective_from).localeCompare(String(a.effective_from)))[0];
  return { ...normalizeTargets(eligible || DEFAULT_DAILY_TARGETS), source: eligible ? "schedule" : "default", effective_from: eligible?.effective_from || null };
}

export function isProviderSubmittedRecipient(recipient = {}) {
  if (recipient.send_type && recipient.send_type !== "production") return false;
  if (recipient.first_sent_at || recipient.provider_message_id) return true;
  return ["accepted", "sent", "delivered", "opened", "clicked", "soft_bounce", "hard_bounce", "blocked", "deferred", "complaint", "unsubscribed"]
    .includes(String(recipient.status || "").toLowerCase());
}

const FACEBOOK_REEL_TYPES = ["van_finance_reel", "rent2buy_reel"];

export function countFacebookReelsByDate(events) {
  const days = new Map();
  const seen = new Set();
  for (const event of events) {
    const type = event.activity_type;
    if (!FACEBOOK_REEL_TYPES.includes(type) || event.source !== "buffer_publish" ||
        event.metadata?.status_event !== "facebook_published") continue;
    const postId = String(event.metadata.buffer_post_id || String(event.source_id || "").match(/^buffer:(.+)$/)?.[1] || "").trim();
    const publishedAt = new Date(event.metadata.sent_at || event.occurred_at || "");
    if (!postId || seen.has(postId) || !Number.isFinite(+publishedAt)) continue;
    seen.add(postId);
    const date = londonDateKey(publishedAt);
    const counts = days.get(date) || {};
    counts[type] = (counts[type] || 0) + 1;
    days.set(date, counts);
  }
  return days;
}

export function summarizeDailyActivity({ targets, events = [], emailRecipients = [], emailSends = [], vanscoEmailSends = [], facebookReels = {} }) {
  const normalizedTargets = normalizeTargets(targets);
  const actual = Object.fromEntries(DAILY_ACTIVITY_TYPES.map((type) => [type, 0]));
  for (const type of FACEBOOK_REEL_TYPES) actual[type] = facebookReels[type] || 0;

  events.forEach((event) => {
    const type = String(event.activity_type || "");
    if (!EVENT_ACTIVITY_TYPES.includes(type) || FACEBOOK_REEL_TYPES.includes(type)) return;
    actual[type] += Math.max(0, Number(event.quantity || 0));
  });

  if (emailSends.length) {
    const sendIds = new Set();
    emailSends.forEach((send) => {
      if (send.send_type && send.send_type !== "production") return;
      if (!["completed", "partially_failed"].includes(String(send.status || "").toLowerCase())) return;
      const identity = send.id || `${send.completed_at || ""}:${send.sent_count || 0}`;
      if (sendIds.has(identity)) return;
      sendIds.add(identity);
      actual.emails_sent += Math.max(0, Number(send.sent_count || 0));
    });
  } else {
    const emailIdentities = new Set();
    emailRecipients.filter(isProviderSubmittedRecipient).forEach((row) => emailIdentities.add(row.id || row.provider_message_id || `${row.send_id || ""}:${row.email || row.email_normalized || ""}`));
    actual.emails_sent = emailIdentities.size;
  }

  // Use the dedicated Vansco ledger, never the VFC/Rent2Buy email batch count.
  // The API groups accepted production submissions by UK calendar day.
  actual.vansco_emails_sent = vanscoEmailSends.reduce((sum, row) =>
    sum + Math.max(0, Number(row.sent_count || 0)), 0);

  const metrics = Object.fromEntries(DAILY_ACTIVITY_TYPES.map((type) => {
    const target = normalizedTargets.off_day ? 0 : normalizedTargets[type];
    const completed = actual[type];
    return [type, { type, target, completed, remaining: Math.max(0, target - completed), percentage: target === 0 ? 100 : Math.min(100, Math.round((completed / target) * 100)) }];
  }));
  const activeMetrics = DAILY_ACTIVITY_TYPES.map((type) => metrics[type]).filter((metric) => metric.target > 0);
  const remainingTotal = DAILY_ACTIVITY_TYPES.reduce((sum, type) => sum + metrics[type].remaining, 0);
  return {
    targets: normalizedTargets,
    metrics,
    completion_percentage: activeMetrics.length
      ? Math.round(activeMetrics.reduce((sum, metric) => sum + metric.percentage, 0) / activeMetrics.length)
      : 100,
    remaining_total: remainingTotal,
    complete: remainingTotal === 0,
    off_day: normalizedTargets.off_day,
  };
}

export function aggregatePeriod(days = []) {
  const totals = Object.fromEntries(DAILY_ACTIVITY_TYPES.map((type) => [type, { completed: 0, target: 0, shortfall: 0, daily_average: 0, completion_percentage: 100 }]));
  days.forEach((day) => DAILY_ACTIVITY_TYPES.forEach((type) => {
    totals[type].completed += Number(day.metrics?.[type]?.completed || 0);
    totals[type].target += Number(day.metrics?.[type]?.target || 0);
  }));
  DAILY_ACTIVITY_TYPES.forEach((type) => {
    const item = totals[type];
    item.shortfall = Math.max(0, item.target - item.completed);
    item.daily_average = days.length ? Number((item.completed / days.length).toFixed(1)) : 0;
    item.completion_percentage = item.target ? Math.min(100, Math.round((item.completed / item.target) * 100)) : 100;
  });
  return totals;
}
