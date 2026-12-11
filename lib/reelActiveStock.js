// Page through advertised CRM stock before applying per-channel Reel limits.
export async function readReelStock(supabase, table, columns) {
  const pageSize = 500;
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase.from(table).select(columns).eq("is_active", true)
      .order("id").range(offset, offset + pageSize - 1);
    if (error) throw new Error("CRM Reel stock could not be loaded: " + error.message);
    rows.push(...(data || []));
    if ((data || []).length < pageSize) return rows;
  }
}
