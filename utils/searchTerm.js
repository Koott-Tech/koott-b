/**
 * Safe text search on PostgREST `.or()` filters (H148).
 *
 * `.or()` takes one filter string, so a raw search term like `x%,status.eq.draft` or `a)` would
 * change the filter itself (filter injection), and `%` / `_` would act as LIKE wildcards.
 *
 *   searchTerm(raw, { max })   the term a person typed, as plain text: the first value if the
 *                              query string repeats it, control characters and `*` removed
 *                              (PostgREST reads `*` as `%` even inside quotes), whitespace
 *                              collapsed, trimmed, at most `max` characters (100). '' = no search.
 *   ilikeAny(columns, term)    the `.or()` string matching `term` anywhere in any of `columns`:
 *                              `col.ilike."%<term>%"` joined by commas. The term is a LIKE literal
 *                              (`\`, `%`, `_` escaped) inside a PostgREST double-quoted value
 *                              (`\` and `"` escaped), so `,` `.` `:` `(` `)` and quotes are
 *                              matched as text and can't add or close a filter.
 *   ilikeValue(term)           just the quoted `"%<term>%"` value, for hand-built filters such as
 *                              `and(first_name.ilike.<value>,last_name.ilike.<value>)`.
 *
 *   const term = searchTerm(req.query.search);
 *   if (term) query = query.or(ilikeAny(['title', 'excerpt'], term));
 */
const MAX_SEARCH_LENGTH = 100;

function searchTerm(raw, { max = MAX_SEARCH_LENGTH } = {}) {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first == null || typeof first === 'object') return '';
  return String(first)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

/** `term` as a LIKE literal: its own `\`, `%` and `_` match themselves. */
const likeLiteral = (term) => String(term).replace(/[\\%_]/g, (c) => `\\${c}`);

/** A PostgREST double-quoted value: `\` and `"` escaped. */
const quoted = (value) => `"${String(value).replace(/[\\"]/g, (c) => `\\${c}`)}"`;

const ilikeValue = (term) => quoted(`%${likeLiteral(term)}%`);

function ilikeAny(columns, term) {
  const pattern = ilikeValue(term);
  return columns.map((column) => `${column}.ilike.${pattern}`).join(',');
}

module.exports = { MAX_SEARCH_LENGTH, searchTerm, ilikeAny, ilikeValue, likeLiteral };
