/**
 * How the comparison reads a database (story 2.2): only ever inside a transaction that cannot write,
 * and one short transaction for each look, so that the live database's clean-up waits for none of
 * them longer than one table takes.
 *
 *   reading(client, work, onEnd)      runs work in such a transaction; onEnd is told how long it was open
 *   typesOf(client, table)            Map: column → type, of the columns that are there
 *   valueOf(table, column, type)      the SQL that gives a value one text on both sides
 *   scan(client, table, columns)      Map: id → fingerprint of the whole row. An id that comes twice is an error
 *   rowsOf(client, table, columns, ids)   Map: id → { x, toast, f, c }, for looking at a few rows closely
 *
 * What counts as the same value is story 2.4's answered list, and nothing else:
 *   text there and a time here   10:30 is 10:30:00. As text, so that `10:30 IST` is not
 *   an amount                    exactly production's type here, so 1500 and 1500.00 are one number, and
 *                                1500.005 is another
 *   a moment                     read in one time zone (sides.js, asText), so the same moment is one text
 *   json                         nothing in that list converts it, so its content must be the same, as
 *                                Postgres writes it back: spaces and the order of the names do not
 *                                count, and 1 beside 1.0 is a difference
 *   everything else              the same text. Empty and no value at all are two things
 *
 * The fingerprints are worked out inside each database: no value travels. One of a phone number alone
 * can be guessed, so none is ever printed or kept.
 */
const { TIME_COLUMNS } = require('../production-upgrade/times');
const { TABLES, Say, q, keyColumn, asText, safeError } = require('./sides');

const isTime = (t, c) => TIME_COLUMNS.some(([a, b]) => a === t && b === c);
const isAmount = (type) => /^numeric/.test(type || '');
/** So many rows are looked at closely in one query. */
const AT_ONCE = 500;

const LIMITS = { lock_timeout: '5s', statement_timeout: '290s', idle_in_transaction_session_timeout: '60s' };
async function reading(client, work, onEnd = () => {}) {
  const began = performance.now();
  await client.query('begin transaction isolation level repeatable read read only');
  try {
    await client.query(asText(true, LIMITS));
    return await work();
  } finally {
    await client.query('rollback').catch(() => {});
    onEnd(performance.now() - began);
  }
}

const typesOf = async (client, t) => new Map((await client.query("select attname::text as c, format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = to_regclass('public.' || quote_ident($1)) and attnum > 0 and not attisdropped order by attnum", [t])).rows.map((r) => [r.c, r.type]));

function valueOf(t, c, type) {
  if (type === 'text' && isTime(t, c)) return `case when ${q(c)} ~ '^[0-9]{2}:[0-9]{2}$' then ${q(c)} || ':00' else ${q(c)} end`;
  return isAmount(type) ? `trim_scale(${q(c)})::text` : `${q(c)}::text`;
}
const marks = (t, columns, types) => columns.map((c) => `coalesce(md5(${valueOf(t, c, types.get(c))}), '-')`);
/** The columns by name, so their order in the table does not matter. */
const whole = (t, columns, types) => `md5(${marks(t, columns, types).join(' || ')})`;

/**
 * The rows by id. An id that is there more than once (the primary key is gone, or a child table is read
 * through its parent) would leave one of its rows out without a word, such as a payment that counts twice.
 */
function byId(rows, t, side, valueOfRow) {
  const out = new Map(rows.map((r) => [r.id, valueOfRow(r)]));
  if (out.size === rows.length) return out;
  const [seen, twice] = [new Set(), new Set()];
  for (const { id } of rows) { if (seen.has(id)) twice.add(id); seen.add(id); }
  const ids = [...twice].sort();
  throw new Say(`${t} has ${ids.length} id(s) more than once${side ? ` on the ${side} side` : ''}: ${ids.slice(0, 100).join(', ')}${ids.length > 100 ? ` and ${ids.length - 100} more` : ''}`);
}

async function scan(client, t, columns, { types, ids = null, side = null }) {
  const { rows } = await client.query(`select ${q(keyColumn(t))}::text as id, ${whole(t, columns, types)} as f from public.${q(t)}${ids ? ` where ${q(keyColumn(t))}::text = any($1)` : ''}`, ids ? [ids] : []);
  return byId(rows, t, side, (r) => r.f);
}

/**
 * x      which version of the row this is: another one after every change
 * toast  for each column whose value lies outside the row, where: another place after every change of
 *        that value, and the same one while only other columns of the row change
 * f, c   the fingerprint of the row, and of each column in the order of `columns`
 */
async function rowsOf(client, t, columns, { types, ids, each = true, side = null }) {
  const key = keyColumn(t);
  const { rows } = await client.query(`select ${q(key)}::text as id, xmin::text as x, ${whole(t, columns, types)} as f,
      array_to_string(array[${columns.map((c) => `pg_column_toast_chunk_id(${q(c)})::text`).join(', ')}], ',', '') as toast${each ? `, array[${marks(t, columns, types).join(', ')}] as c` : ''}
    from public.${q(t)} where ${q(key)} = any($1::text[]::${types.get(key)}[])`, [ids]);
  return byId(rows, t, side, (r) => ({ ...r, toast: r.toast.split(',') }));
}

/** How many rows, and the total of every amount: [{ column, total }]. */
async function totals(client, t, columns, types) {
  const amounts = columns.filter((c) => isAmount(types.get(c)));
  if (!amounts.length) return [];
  const { rows: [r] } = await client.query(`select ${amounts.map((c, i) => `coalesce(trim_scale(sum(${q(c)})), 0)::text as a${i}`).join(', ')} from public.${q(t)}`);
  return amounts.map((column, i) => ({ column, total: r[`a${i}`] }));
}

const HIDDEN = 'The login may not read it, or row security hides rows from it';
/** An error in words; when the login may not see everything, that is said too. */
const why = (err) => `${safeError(err)}${err.code === '42501' ? `. ${HIDDEN}` : ''}`;
/** An error of a look, with the table and the side it is about. */
function unreadable(err, table, side) {
  if (err instanceof Say) return err;
  return new Say(`${table} could not be read on the ${side} side: ${why(err)}`);
}

/**
 * What the old side holds at this moment, as one text: every value of production's columns, passwords too. Kept
 * when a feed ends after the opening (`returned`): when it is another one later, the old system took writes since.
 */
async function wholeOf(old) {
  const out = [];
  for (const t of TABLES) {
    const { rows: [r] } = await old.query(`select count(*)::text || ':' || coalesce(sum(hashtextextended(x::text, 0)), 0)::text as is from only public.${q(t)} x`);
    out.push(`${t} ${r.is}`);
  }
  return require('crypto').createHash('sha256').update(out.join('\n')).digest('hex');
}

module.exports = { wholeOf, reading, typesOf, valueOf, scan, rowsOf, totals, unreadable, why, isTime, isAmount, AT_ONCE };
