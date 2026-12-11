// PostgREST returning rows are the acknowledgement of the update.
export function confirmDealerKitMirrorUpdate(expectedRows, returnedRows, identityField, patch) {
  const expected = new Map(expectedRows.map((row) => [row.id, row[identityField]]));
  const confirmed = new Set();
  const rows = Array.isArray(returnedRows) ? returnedRows : [];
  for (const row of rows) {
    if (!expected.has(row?.id) || row.is_active !== true || row[identityField] !== expected.get(row.id)) continue;
    const matches = Object.entries(patch).every(([field, value]) => {
      const stored = row[field];
      if (typeof value !== "number") return stored === value;
      return (typeof stored === "number" || typeof stored === "string" && /^-?\d+(?:\.\d+)?$/.test(stored))
        && Number(stored) === value;
    });
    if (matches) confirmed.add(row.id);
  }
  return {
    synced: expected.size > 0 && rows.length === expected.size && confirmed.size === expected.size,
    updatedRows: confirmed.size,
  };
}
