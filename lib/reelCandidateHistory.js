import { DAILY_REEL_HISTORY_SOURCES } from "./youtubeDailyBatch.js";

export async function loadRecentGeneration(supabase, now) {
  const cutoff = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const history = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase.from("marketing_daily_activity_events")
      .select("occurred_at,metadata")
      .in("source", DAILY_REEL_HISTORY_SOURCES)
      .gte("occurred_at", cutoff)
      .order("occurred_at").order("id").range(offset, offset + pageSize - 1);
    if (error) throw error;
    history.push(...(data || []));
    if ((data || []).length < pageSize) return history;
  }
}
