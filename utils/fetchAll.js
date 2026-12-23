/**
 * Read every row of a query, 1,000 at a time. Supabase (PostgREST) answers at most
 * 1,000 rows per request whatever .limit() says, so a report that did
 * `.select(...).limit(20000)` silently counted only the first 1,000 rows.
 *
 *   const rows = await fetchAll(() => supabaseAdmin.from('leads').select('stage, source').order('id'));
 *
 * makeQuery must return a NEW query each time, and its order must be unique: end it with
 * `.order('id')`. Rows that share a date have no order among themselves, so between two pages
 * they can repeat or go missing. Throws the Supabase error, so callers' error handling (missing
 * table → 503) still works. All or nothing: a failed page fails the read, and more than `max`
 * rows is an error too, never a shorter answer.
 *
 *   fetchAllByIds(ids, (part) => supabaseAdmin.from('sessions').select('id').in('id', part).order('id'))
 *     the same for a long list of ids: `.in()` with hundreds of UUIDs does not fit in the URL, so
 *     they go 100 at a time, a few requests at once.
 *   fetchWindow(makeQuery, offset, limit)
 *     one page of a list whose page may be larger than 1,000 rows: { rows, count }. Ask for
 *     { count: 'exact' } in the select to get the count.
 */
const PAGE = 1000;
const ID_CHUNK = 100;
const AT_ONCE = 8;

async function fetchAll(makeQuery, { pageSize = PAGE, max = 100000 } = {}) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (out.length > max) throw new Error(`fetchAll: more than ${max} rows`);
    if (!data || data.length < pageSize) return out;
  }
}

async function fetchAllByIds(ids, makeQuery) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  const parts = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK) parts.push(unique.slice(i, i + ID_CHUNK));
  const out = [];
  for (let i = 0; i < parts.length; i += AT_ONCE) {
    const pages = await Promise.all(parts.slice(i, i + AT_ONCE).map((part) => fetchAll(() => makeQuery(part))));
    pages.forEach((rows) => out.push(...rows));
  }
  return out;
}

async function fetchWindow(makeQuery, offset, limit) {
  const rows = [];
  let count = null;
  while (rows.length < limit) {
    const size = Math.min(PAGE, limit - rows.length);
    const from = offset + rows.length;
    const { data, error, count: total } = await makeQuery().range(from, from + size - 1);
    if (error) throw error;
    if (count === null) count = total ?? null;
    rows.push(...(data || []));
    if (!data || data.length < size || (count !== null && offset + rows.length >= count)) break;
  }
  return { rows, count };
}

module.exports = { fetchAll, fetchAllByIds, fetchWindow };
