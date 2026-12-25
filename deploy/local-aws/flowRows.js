/**
 * Reads what a run of bookingFlow.js left in a database, in a form two databases can be compared in.
 *
 * Every row of every table in `public` is kept, every column too. Ids, moments and random text
 * become placeholders. An id that is some row's own becomes that row's table and a short hash of
 * its other columns, so "this session's payment" still has to be the same payment on both sides.
 */
const crypto = require('crypto');

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MOMENT = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:?\d\d)?)?/g;
/** Rows of the proof itself or of the migrations, not of the flow. */
const SKIP = new Set(['schema_migrations']);
/** Columns that are random or a clock by nature. For Meta: event_time in seconds, external_id the hash of the client's id. */
const RANDOM = new Set(['devCode', 'password_hash', 'code_hash', 'secret', 'token_hash', 'access_token', 'refresh_token', 'signature', 'event_time', 'external_id']);

const plainText = (text) => text
  .replace(MOMENT, '<moment>')
  .replace(/\b\d{13}\b/g, '<ms>')
  .replace(/-\d{20}\b/g, '-<moment>') // refund_requests.refund_key
  .replace(/\bTXN_[0-9a-f<>ms_]+/g, '<transaction>')
  .replace(/\bRCP-\d+/g, '<receipt>')
  .replace(/\bey[\w-]+\.ey[\w-]+\.[\w-]+/g, '<token>')
  .replace(/\bkoott[0-9a-f]{40}\d*/g, '<event>') // made from the session's id (utils/calendarEventId.js)
  .replace(/\brzp_test_\w+/g, '<key>')
  .replace(/http:\/\/(127\.0\.0\.1|host\.docker\.internal):/g, '<this Mac>:');

function walk(value, onText, key = '') {
  if (value === null || typeof value === 'boolean') return value;
  if (RANDOM.has(key)) return '<random>';
  if (typeof value === 'number') return value > 1e12 ? '<ms>' : value;
  if (typeof value === 'string') return onText(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, onText));
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, walk(v, onText, k)]));
}

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8);

/** What koott-b keeps of a payment only when Razorpay's webhook is the first to report it. */
const FIRST_TOLD = ['payment_method', 'gateway_fee'];

/**
 * { table: [row text, …] }, sorted, for every table that has a row. `raced`: the orders whose
 * webhook and browser call were sent at the same moment, so either may have been first.
 */
async function rowsOf(client, raced = []) {
  const { rows: tables } = await client.query(`select c.relname as name, (select a.attname from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey) where i.indrelid = c.oid and i.indisprimary limit 1) as key
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`);
  const read = {};
  const names = new Map();
  const racedPayments = new Set((await client.query('select id from payments where razorpay_order_id = any($1)', [raced])).rows.map((r) => r.id));
  for (const t of tables.filter((x) => !SKIP.has(x.name))) {
    const { rows } = await client.query(`select to_jsonb(t) as row from public."${t.name}" t`);
    if (!rows.length) continue;
    if (t.name === 'payments') for (const { row } of rows.filter((r) => raced.includes(r.row.razorpay_order_id))) for (const c of FIRST_TOLD) row[c] = '<raced>';
    if (t.name === 'receipts') for (const { row } of rows) if (racedPayments.has(row.payment_id)) row.receipt_details.payment_method = '<raced>';
    read[t.name] = rows.map((r) => r.row);
    for (const { row } of rows) {
      const { [t.key]: own, ...rest } = row;
      if (typeof own === 'string' && own.replace(UUID, '') === '') names.set(own, `${t.name}:${hash(walk(rest, (s) => plainText(s.replace(UUID, '<id>'))))}`);
    }
  }
  const out = {};
  for (const [table, rows] of Object.entries(read)) {
    const { key } = tables.find((t) => t.name === table);
    out[table] = rows.map((row) => {
      const shown = walk(row, (s) => plainText(s.replace(UUID, (id) => names.get(id) || '<id>')));
      if (typeof row[key] === 'number') shown[key] = '<number>';
      return JSON.stringify(shown);
    }).sort();
  }
  return out;
}

/** What two lists of texts do not share, counting repeats. */
function unlike(a, b) {
  const left = [...b];
  const onlyA = a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; });
  return { onlyA, onlyB: left };
}

/** The columns in which two rows differ, as text. */
function columns(a, b) {
  const [x, y] = [JSON.parse(a), JSON.parse(b)];
  return Object.keys({ ...x, ...y }).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).map((k) => `${k}: ${JSON.stringify(x[k])} | ${JSON.stringify(y[k])}`);
}

function differences(a, b) {
  const out = [];
  for (const table of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const { onlyA, onlyB } = unlike(a[table] || [], b[table] || []);
    if (!onlyA.length && !onlyB.length) continue;
    // The nearest pair says most: the fewest columns apart.
    const near = onlyA.flatMap((x) => onlyB.map((y) => columns(x, y))).sort((p, q) => p.length - q.length)[0];
    out.push(`${table}: ${onlyA.length} row(s) only on the first, ${onlyB.length} only on the second${near ? `; nearest pair differs in ${near.map((c) => c.slice(0, 300)).join('; ')}` : `: ${(onlyA[0] || onlyB[0]).slice(0, 400)}`}`);
  }
  return out;
}

const answerText = (body) => JSON.stringify(walk(body, (s) => plainText(s.replace(UUID, '<id>'))));

module.exports = { rowsOf, differences, unlike, answerText };
