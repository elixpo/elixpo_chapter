// D1 rejects any statement with more than 100 bound parameters ("too many SQL
// variables"), while local SQLite allows thousands, so an unbounded IN list
// passes tests and fails only in production. Chunk ID lists to fit.

export const D1_MAX_BOUND_PARAMS = 100;

/**
 * Run `${queryPrefix} (?, ?, …)` over `ids` in chunks that fit D1's limit and
 * concatenate the rows. `extraBinds` are bound before each chunk's ids.
 */
export async function batchQuery(db, queryPrefix, ids, extraBinds = []) {
  if (!ids.length) return [];
  const size = D1_MAX_BOUND_PARAMS - extraBinds.length;
  if (size < 1) throw new Error('batchQuery: too many extra binds for one D1 statement');
  const rows = [];
  for (let start = 0; start < ids.length; start += size) {
    const chunk = ids.slice(start, start + size);
    const placeholders = chunk.map(() => '?').join(',');
    const result = await db.prepare(`${queryPrefix} (${placeholders})`).bind(...extraBinds, ...chunk).all();
    rows.push(...(result?.results || []));
  }
  return rows;
}
