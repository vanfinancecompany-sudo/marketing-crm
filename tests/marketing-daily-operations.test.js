import test from "node:test";
import assert from "node:assert/strict";
import { recordActivity } from "../api/marketing-daily-operations.js";
import { groupActivitySourceId } from "../lib/rent2buyGroupRenewals.js";
import {
  DEFAULT_DAILY_TARGETS,
  aggregatePeriod,
  londonDateKey,
  londonDateRange,
  resolveTargetsForDate,
  summarizeDailyActivity,
  countFacebookReelsByDate,
} from "../lib/marketingDailyOperations.js";

test("London dates and day ranges respect summer and winter time", () => {
  assert.equal(
    londonDateKey(new Date("2026-07-19T23:30:00Z")),
    "2026-07-20",
  );
  assert.deepEqual(londonDateRange("2026-07-19"), {
    start: "2026-07-18T23:00:00.000Z",
    end: "2026-07-19T23:00:00.000Z",
  });
  assert.deepEqual(londonDateRange("2026-01-19"), {
    start: "2026-01-19T00:00:00.000Z",
    end: "2026-01-20T00:00:00.000Z",
  });
});

test("Marketplace, Facebook Groups and Google Business have separate daily targets", () => {
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_groups_post, 5);
  assert.equal(DEFAULT_DAILY_TARGETS.rent2buy_groups_post, 5);
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_marketplace_post, 5);
  assert.equal(DEFAULT_DAILY_TARGETS.rent2buy_marketplace_post, 5);
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_google_business_post, 5);
  assert.equal(DEFAULT_DAILY_TARGETS.rent2buy_google_business_post, 5);

  const summary = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    events: [
      { activity_type: "van_finance_facebook_post", quantity: 1 },
      { activity_type: "van_finance_groups_post", quantity: 2 },
      { activity_type: "rent2buy_groups_post", quantity: 3 },
      { activity_type: "van_finance_marketplace_post", quantity: 4 },
      { activity_type: "rent2buy_marketplace_post", quantity: 5 },
    ],
  });

  assert.equal(summary.metrics.van_finance_facebook_post.completed, 1);
  assert.equal(summary.metrics.van_finance_groups_post.completed, 2);
  assert.equal(summary.metrics.rent2buy_groups_post.completed, 3);
  assert.equal(summary.metrics.van_finance_marketplace_post.completed, 4);
  assert.equal(summary.metrics.rent2buy_marketplace_post.completed, 5);
});

test("automatic renewal and manual group adverts count once in the existing Rent2Buy totals", async () => {
  const rows = [];
  const db = { rpc: async () => ({ data: [] }), from(table) {
    const where = [];
    const matching = () => table === "marketing_daily_activity_events" ? rows.filter((row) => where.every(([key, value]) => row[key] === value)) : [];
    const q = { select() { return q; }, eq(...filter) { where.push(filter); return q; }, gte() { return q; },
      lte() { return q; }, lt() { return q; }, in() { return q; }, order() { return q; }, limit() { return q; },
      maybeSingle: async () => ({ data: matching()[0] || null }),
      range: async () => ({ data: matching() }),
      then: (resolve) => resolve({ data: matching() }),
      insert: async (row) => {
        if (rows.some((saved) => saved.activity_type === row.activity_type && saved.source === row.source && saved.source_id === row.source_id)) {
          return { error: { code: "23505" } };
        }
        rows.push({ ...row, id: rows.length + 1 });
        return {};
      },
    };
    return q;
  } };
  const date = "2026-11-25";
  const event = (mode, group, product = "rent2buy") => ({
    activity_date: date, activity_type: product === "rent2buy" ? "rent2buy_groups_post" : "van_finance_groups_post", source: "facebook_groups",
    source_id: groupActivitySourceId(product, "https://www.facebook.com/groups/" + group + "/", "AB12 CDE", date),
    metadata: { posting_mode: mode },
  });
  const auto = event("automatic", "proven");
  await Promise.all([recordActivity(db, auto), recordActivity(db, auto)]);
  await recordActivity(db, event("manual", "manual"));
  await recordActivity(db, event("manual", "finance", "finance"));
  const { day } = await recordActivity(db, auto);
  const total = aggregatePeriod([day]);
  assert.equal(total.rent2buy_groups_post.completed, 2);
  assert.equal(total.van_finance_groups_post.completed, 1);
  assert.equal(rows.length, 3);
});

test("every visible Content Operations placement has its own target and durable metric", () => {
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_facebook_story, 3);
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_instagram_post, 20);
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_instagram_story, 3);
  assert.equal(DEFAULT_DAILY_TARGETS.van_finance_instagram_reel, 10);
  assert.equal(DEFAULT_DAILY_TARGETS.rent2buy_facebook_story, 3);
  assert.equal(DEFAULT_DAILY_TARGETS.vansco_facebook_post, 30);
  assert.equal(DEFAULT_DAILY_TARGETS.vansco_facebook_story, 5);
  assert.equal(DEFAULT_DAILY_TARGETS.vansco_333_google_business_post, 10);
  assert.equal(DEFAULT_DAILY_TARGETS.vansco_airport_google_business_post, 10);
  assert.equal(DEFAULT_DAILY_TARGETS.vansco_new_forest_google_business_post, 10);

  const summary = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    events: [
      { activity_type: "van_finance_facebook_story", quantity: 2 },
      { activity_type: "van_finance_instagram_post", quantity: 4 },
      { activity_type: "van_finance_instagram_story", quantity: 1 },
      { activity_type: "van_finance_instagram_reel", quantity: 3 },
      { activity_type: "rent2buy_facebook_story", quantity: 2 },
      { activity_type: "vansco_facebook_post", quantity: 7 },
      { activity_type: "vansco_facebook_story", quantity: 2 },
      { activity_type: "vansco_333_google_business_post", quantity: 5 },
      { activity_type: "vansco_airport_google_business_post", quantity: 6 },
      { activity_type: "vansco_new_forest_google_business_post", quantity: 4 },
    ],
  });

  assert.equal(summary.metrics.van_finance_facebook_story.completed, 2);
  assert.equal(summary.metrics.van_finance_instagram_post.completed, 4);
  assert.equal(summary.metrics.van_finance_instagram_story.completed, 1);
  assert.equal(summary.metrics.van_finance_instagram_reel.completed, 3);
  assert.equal(summary.metrics.rent2buy_facebook_story.completed, 2);
  assert.equal(summary.metrics.vansco_facebook_post.completed, 7);
  assert.equal(summary.metrics.vansco_facebook_story.completed, 2);
  assert.equal(summary.metrics.vansco_333_google_business_post.completed, 5);
  assert.equal(summary.metrics.vansco_airport_google_business_post.completed, 6);
  assert.equal(summary.metrics.vansco_new_forest_google_business_post.completed, 4);
});

test("Knowledge Hub defaults to maintenance mode instead of a forced daily production target", () => {
  assert.equal(DEFAULT_DAILY_TARGETS.knowledge_hub_article, 0);
  const summary = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    events: [{ activity_type: "knowledge_hub_article", quantity: 1 }],
  });
  assert.equal(summary.metrics.knowledge_hub_article.completed, 1);
  assert.equal(summary.metrics.knowledge_hub_article.target, 0);
  assert.equal(summary.metrics.knowledge_hub_article.remaining, 0);
  assert.equal(summary.metrics.knowledge_hub_article.percentage, 100);
});

test("effective schedules preserve history and a one-day override wins", () => {
  const schedules = [
    { effective_from: "2026-01-01", weekday: 1, ...DEFAULT_DAILY_TARGETS },
    {
      effective_from: "2026-07-01",
      weekday: 1,
      ...DEFAULT_DAILY_TARGETS,
      emails_sent: 250,
    },
  ];
  const overrides = [
    {
      activity_date: "2026-07-20",
      ...DEFAULT_DAILY_TARGETS,
      emails_sent: 50,
    },
  ];
  assert.equal(
    resolveTargetsForDate({
      dateKey: "2026-06-29",
      weekday: 1,
      schedules,
      overrides,
    }).emails_sent,
    200,
  );
  assert.equal(
    resolveTargetsForDate({
      dateKey: "2026-07-13",
      weekday: 1,
      schedules,
      overrides,
    }).emails_sent,
    250,
  );
  assert.equal(
    resolveTargetsForDate({
      dateKey: "2026-07-20",
      weekday: 1,
      schedules,
      overrides,
    }).emails_sent,
    50,
  );
});

test("off days have no shortfall and count as complete", () => {
  const summary = summarizeDailyActivity({
    targets: { ...DEFAULT_DAILY_TARGETS, off_day: true },
  });
  assert.equal(summary.remaining_total, 0);
  assert.equal(summary.completion_percentage, 100);
  assert.equal(summary.complete, true);
});

test("Facebook Reel totals count unique confirmed Buffer publications on their UK day", () => {
  const date = "2026-07-19";
  const publication = (brand, postId, sentAt = "2026-07-18T23:15:00Z") => ({
    activity_type: `${brand}_reel`, activity_date: "2026-07-18", source: "buffer_publish", quantity: 5,
    metadata: { status_event: "facebook_published", buffer_post_id: postId, sent_at: sentAt },
  });
  const finance = publication("van_finance", "finance-1");
  const rent = publication("rent2buy", "rent-1");
  const later = publication("rent2buy", "rent-2", "2026-07-19T23:00:00Z");
  const events = [finance, rent, later, { ...finance },
    { ...rent, source_id: "buffer:rent-1", metadata: { ...rent.metadata, buffer_post_id: null } },
    publication("rent2buy", ""),
    { ...publication("van_finance", "scheduled"), metadata: { status_event: "facebook_scheduled", buffer_post_id: "scheduled" } },
    { ...publication("van_finance", "instagram"), activity_type: "van_finance_instagram_reel" },
  ];
  const facebookReels = countFacebookReelsByDate(events);
  assert.deepEqual(facebookReels.get(date), { van_finance_reel: 1, rent2buy_reel: 1 });
  assert.deepEqual(facebookReels.get("2026-07-20"), { rent2buy_reel: 1 });
  const summary = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    facebookReels: facebookReels.get(date),
    events: [
      { activity_type: "van_finance_facebook_post", quantity: 2 },
      {
        activity_type: "rent2buy_reel",
        quantity: 1,
        source: "youtube_generator",
      },
      {
        activity_type: "van_finance_reel",
        quantity: 1,
        metadata: { creative_id: "finance-reel" },
      },
    ],
    emailRecipients: [
      {
        id: "one",
        send_type: "production",
        first_sent_at: "2026-07-19T10:00:00Z",
      },
      {
        id: "one",
        send_type: "production",
        first_sent_at: "2026-07-19T10:00:00Z",
      },
      {
        id: "two",
        send_type: "production",
        provider_message_id: "sg-2",
      },
      {
        id: "test",
        send_type: "test",
        provider_message_id: "sg-test",
      },
    ],
  });
  assert.equal(summary.metrics.van_finance_facebook_post.completed, 2);
  assert.equal(summary.metrics.van_finance_reel.completed, 1);
  assert.equal(summary.metrics.rent2buy_reel.completed, 1);
  assert.equal(summary.metrics.van_finance_reel.target, DEFAULT_DAILY_TARGETS.van_finance_reel);
  assert.equal(summary.metrics.rent2buy_reel.target, DEFAULT_DAILY_TARGETS.rent2buy_reel);
  assert.equal(summary.metrics.emails_sent.completed, 2);
});

test("period totals still record Knowledge Hub output without creating a target shortfall", () => {
  const first = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    events: [{ activity_type: "knowledge_hub_article", quantity: 1 }],
  });
  const second = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    events: [{ activity_type: "knowledge_hub_article", quantity: 2 }],
  });
  const totals = aggregatePeriod([first, second]);
  assert.equal(totals.knowledge_hub_article.completed, 3);
  assert.equal(totals.knowledge_hub_article.target, 0);
  assert.equal(totals.knowledge_hub_article.shortfall, 0);
  assert.equal(totals.knowledge_hub_article.completion_percentage, 100);
});

test("completed production send batches keep existing email totals", () => {
  const summary = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    emailSends: [
      {
        id: "batch-one",
        send_type: "production",
        status: "completed",
        sent_count: 100,
      },
      {
        id: "batch-one",
        send_type: "production",
        status: "completed",
        sent_count: 100,
      },
      {
        id: "batch-two",
        send_type: "production",
        status: "partially_failed",
        sent_count: 25,
      },
    ],
  });
  assert.equal(summary.metrics.emails_sent.completed, 125);
});

test("Vansco Email Studio is independently counted from shared VFC/Rent2Buy email batches", () => {
  const summary = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    emailSends: [{id:"vfc-one",send_type:"production",status:"completed",sent_count:80}],
    vanscoEmailSends: [{activity_date:"2026-10-21",sent_count:457}],
  });
  assert.equal(summary.metrics.emails_sent.completed, 80);
  assert.equal(summary.metrics.vansco_emails_sent.completed, 457);
  assert.equal(summary.metrics.vansco_emails_sent.target, 0);
  assert.equal(summary.metrics.vansco_emails_sent.remaining, 0);
  assert.equal(summary.metrics.vansco_emails_sent.percentage, 100);
  const next = summarizeDailyActivity({
    targets: DEFAULT_DAILY_TARGETS,
    vanscoEmailSends: [{activity_date:"2026-10-22",sent_count:25}],
  });
  const period = aggregatePeriod([summary,next]);
  assert.equal(period.vansco_emails_sent.completed, 482);
  assert.equal(period.emails_sent.completed, 80);
  assert.equal(period.vansco_emails_sent.target, 0);
});
