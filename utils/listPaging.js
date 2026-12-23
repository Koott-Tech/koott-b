/**
 * Opt-in paging for admin lists that answered "everything" (admin redesign Phase 5).
 *
 * Without ?page= a list answers exactly as before. With ?page=N (and ?limit=, default 50,
 * at most 500) it answers one page plus `pagination: { page, limit, total }`, where total is
 * how many rows the filters matched. The CSV export (utils/csvExport.js) pages this way
 * through the whole filtered set.
 *
 *   const paging = pagingOf(req.query);
 *   const build = (opts) => supabaseAdmin.from('x').select('*', opts).eq(…).order('created_at', { ascending: false }).order('id');
 *   if (paging) { const { data, count, error } = await pagedRows(build, paging); … }
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/** { page, limit, from, to } when ?page= was given, else null. */
function pagingOf(query = {}) {
  if (query.page === undefined || query.page === null || query.page === '') return null;
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const asked = Number.parseInt(query.limit, 10);
  const limit = Math.min(MAX_LIMIT, asked >= 1 ? asked : DEFAULT_LIMIT);
  return { page, limit, from: (page - 1) * limit, to: page * limit - 1 };
}

const NOT_COUNTED = () => ({ data: null, count: null, error: new Error('the list was not counted') });

/**
 * One page with the exact count. `build(selectOptions)` must return a new query with its
 * filters and a stable order and no limit. A page past the end (PostgREST answers 416,
 * PGRST103) is an empty page with the real total. A count that is not answered is an error.
 */
async function pagedRows(build, paging) {
  const r = await build({ count: 'exact' }).range(paging.from, paging.to);
  if (r.error && (r.error.code === 'PGRST103' || r.status === 416)) {
    const c = await build({ count: 'exact', head: true });
    if (c.error) return { data: null, count: null, error: c.error };
    return c.count == null ? NOT_COUNTED() : { data: [], count: c.count, error: null };
  }
  if (!r.error && r.count == null) return NOT_COUNTED();
  return { data: r.data, count: r.count ?? null, error: r.error || null };
}

/**
 * First and last row of a page for a list that always answers one page: numbers, because a
 * limit that is still text makes '10' + 9 row 109, and page 2 then holds rows of page 1 too.
 */
function pageOf(query = {}, defaultLimit = 10) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.max(1, Number.parseInt(query.limit, 10) || defaultLimit);
  const from = (page - 1) * limit;
  return { page, limit, from, to: from + limit - 1 };
}

/** The `pagination` block of a paged answer. */
const paginationOf = (paging, total) => ({ page: paging.page, limit: paging.limit, total: total ?? 0 });

module.exports = { pagingOf, pageOf, pagedRows, paginationOf, DEFAULT_LIMIT, MAX_LIMIT };
