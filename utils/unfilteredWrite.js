/**
 * Refuses an update or a delete that names no rows (story 1.2). On Supabase the database does it
 * (its safeupdate extension); RDS and plain Postgres do not have that, and one forgotten .eq()
 * there would change every row of a table. config/supabase.js asks this before each call to a
 * database with an address of its own; callers get the answer Supabase gives: 400, code 21000.
 *
 * A filter is a column (?id=eq.1), or, and, not.or, not.and. `select`, `columns`, `order`, `limit`,
 * `offset` and `on_conflict` are not, nor is anything on an embedded table (?clients.name=eq.x):
 * those do not choose the rows that change. Function calls (/rpc/) and other methods pass.
 *
 * Two edges: a filter on an embedded table by its bare name (?clients=is.null) is taken for a
 * column, and an update of no columns ({}), which Supabase lets through, is refused.
 */
const NOT_FILTERS = new Set(['select', 'columns', 'order', 'limit', 'offset', 'on_conflict']);
const STATEMENTS = { PATCH: 'UPDATE', DELETE: 'DELETE' };

const isFilter = (key) => !NOT_FILTERS.has(key) && (!key.includes('.') || key === 'not.and' || key === 'not.or');

/** The refusal as a fetch Response, or null: send the request. `target` is /<table>?<query>. */
function refuseUnfiltered(method, target) {
  const statement = STATEMENTS[String(method || 'GET').toUpperCase()];
  const [path, query = ''] = String(target).split('?');
  if (!statement || path.startsWith('/rpc/')) return null;
  if ([...new URLSearchParams(query).keys()].some(isFilter)) return null;
  return new Response(
    JSON.stringify({ code: '21000', details: null, hint: null, message: `${statement} requires a WHERE clause` }),
    { status: 400, statusText: 'Bad Request', headers: { 'content-type': 'application/json; charset=utf-8' } },
  );
}

module.exports = { refuseUnfiltered };
