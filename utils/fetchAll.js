/**
 * Read every row of a query, 1,000 at a time. Supabase (PostgREST) answers at most
 * 1,000 rows per request whatever .limit() says, so a report that did
 * `.select(...).limit(20000)` silently counted only the first 1,000 rows.
 *
 *   const rows = await fetchAll(() => supabaseAdmin.from('leads').select('id, stage, source').order('id'));
 *
 * Each page asks for the rows after the last id of the page before, not for "rows 1,001 to 2,000":
 * by position, a row added meanwhile is read twice and a deleted one hides another. So makeQuery
 * must return a NEW query each time, select the id and be ordered by it alone.
 *
 *   { key: 'slug' } or { key: ['blog_id', 'category_id'] }   for a table without an id: what is
 *     unique in it, and then what the query orders by.
 *   { order: [['scheduled_date', 'desc'], ['scheduled_time', 'desc']] }   the order the caller
 *     needs, made here once all rows are read; the key settles ties. Select those columns too.
 *
 * Throws the Supabase error, so callers' error handling (missing table → 503) still works. All or
 * nothing: a failed page fails the read, and more than `max` rows is an error too, never a shorter
 * answer.
 *
 *   fetchAllByIds(ids, (part) => supabaseAdmin.from('sessions').select('id').in('id', part).order('id'))
 *     the same for a long list of ids: `.in()` with hundreds of UUIDs does not fit in the URL, so
 *     they go 100 at a time, a few requests at once.
 *   fetchWindow(makeQuery, offset, limit)
 *     one page of a list whose page may be larger than 1,000 rows: { rows, count }. Ask for
 *     { count: 'exact' } in the select to get the count. By position, as any page of a list: not
 *     for a total.
 */
const PAGE = 1000;
const ID_CHUNK = 100;
const AT_ONCE = 8;

const NUMBER_FIRST = /^-?\d/;
const words = new Intl.Collator('en');
/** As the database orders: dates and numbers by value, names by letter, empty ones last (first when desc). */
function compareBy(a, b, columns) {
  for (const [column, direction, { nullsFirst = direction === 'desc' } = {}] of columns) {
    const [x, y] = [a[column] ?? null, b[column] ?? null];
    if (x !== y) {
      if (x === null || y === null) return (x === null) === nullsFirst ? -1 : 1;
      const plain = typeof x !== 'string' || typeof y !== 'string' || (NUMBER_FIRST.test(x) && NUMBER_FIRST.test(y));
      const c = plain ? Number(x > y) - Number(x < y) : words.compare(x, y);
      if (c) return direction === 'desc' ? -c : c;
    }
  }
  return 0;
}
/** Sorts `rows` by `order`, then by their key. */
const inOrder = (rows, order, keys) => rows.sort((a, b) => compareBy(a, b, [...order, ...keys.map((k) => [k])]));

const asText = (value) => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
const quoted = (value) => `"${String(asText(value)).replace(/[\\"]/g, '\\$&')}"`;
/** The rows after `last` in the order of the key. */
function after(query, keys, last) {
  if (keys.length === 1) return query.gt(keys[0], asText(last[keys[0]]));
  const [one, two] = keys;
  return query.or(`${one}.gt.${quoted(last[one])},and(${one}.eq.${quoted(last[one])},${two}.gt.${quoted(last[two])})`);
}
const UUID = /^[0-9a-f]{8}-/;
/** A full page that is not in the order of its key would lose rows without a word. */
function checkPage(page, keys) {
  if (keys.some((k) => page[page.length - 1][k] == null)) throw new Error(`fetchAll: select ${keys.join(', ')} to read more than one page`);
  const sure = keys.length === 1 && page.every(({ [keys[0]]: v }) => typeof v === 'number' || UUID.test(v));
  if (sure && page.some((row, i) => i && !(row[keys[0]] > page[i - 1][keys[0]]))) throw new Error(`fetchAll: order the query by ${keys[0]} alone`);
}

async function fetchAll(makeQuery, { pageSize = PAGE, max = 100000, key = 'id', order = null } = {}) {
  const keys = [key].flat();
  const out = [];
  for (let last = null; ;) {
    const { data, error } = await (last ? after(makeQuery(), keys, last) : makeQuery()).range(0, pageSize - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (out.length > max) throw new Error(`fetchAll: more than ${max} rows`);
    if (!data || data.length < pageSize) return order ? inOrder(out, order, keys) : out;
    checkPage(data, keys);
    last = data[data.length - 1];
  }
}

async function fetchAllByIds(ids, makeQuery, { key = 'id', order = null } = {}) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  const keys = [key].flat();
  const parts = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK) parts.push(unique.slice(i, i + ID_CHUNK));
  const out = [];
  const seen = new Set(); // a row given to another client meanwhile can come with two parts
  for (let i = 0; i < parts.length; i += AT_ONCE) {
    const pages = await Promise.all(parts.slice(i, i + AT_ONCE).map((part) => fetchAll(() => makeQuery(part), { key })));
    pages.flat().forEach((row) => {
      const its = keys.map((k) => row[k]);
      const name = its.some((v) => v == null) ? null : its.join('|');
      if (name !== null && seen.has(name)) return;
      seen.add(name);
      out.push(row);
    });
  }
  return order ? inOrder(out, order, keys) : out;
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
