#!/usr/bin/env node
/**
 * Counts every email address and phone number in the database that is neither made up nor public (story
 * 10.2, criterion 6). It must be 0 after the fill, and again before the beta is shown.
 *
 *   node scripts/beta/checkMadeUp.js        only reads, over DATABASE_URL. Exit 0: none. 1: some, or not read
 *
 * Every column that can hold a text is looked at, in every table and every schema of the database:
 *   made up   an address that ends in .invalid; a number of the range that Ofcom keeps for examples
 *             (+44 7700 900000 to 900999), or of the one for test bookings (utils/testNumbers.js)
 *   public    what stands in the texts of the public pages (PUBLIC): Koott's own contact details, and
 *             whatever a post names. They are koott.in's own words. Counted on a line of their own
 * It says table, column and count, never the address or the number.
 */
const path = require('path');
const { isMadeUp } = require('../../utils/testNumbers');

/** Tables that are the text of public pages from first to last. No person's record is in them. */
const PUBLIC = Object.freeze(['blogs', 'blog_authors', 'blog_categories', 'blog_topics', 'careers', 'event_pages', 'cms', 'page_meta', 'page_revisions', 'plans', 'curated_reviews', 'tag_options', 'counselling_services', 'assessments', 'better_parenting']);
const ADDRESS = /[\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
/** In running text: with a plus, or ten digits as an Indian mobile number has them. */
const NUMBER = /(?<![\w.+/-])(?:\+\d[\d ()-]{7,17}\d|(?:0|91)?[6-9]\d{4}[ -]?\d{5})(?![\w-])/g;
const PHONE_COLUMN = /phone|mobile|whatsapp|contact_number/i;
const digits = (v) => v.replace(/\D/g, '');
const isExample = (v) => /^(?:00)?447700900\d{3}$/.test(digits(v)) || /^07700900\d{3}$/.test(digits(v)) || isMadeUp(`+${digits(v)}`);

/** How many real ones a cell holds. Pure. */
function found(text, column = '') {
  const addresses = (text.match(ADDRESS) || []).filter((a) => !/\.invalid$/i.test(a)).length;
  // A column for a number holds nothing else, however it is written.
  const numbers = PHONE_COLUMN.test(column) && !/[@{[a-z]/i.test(text) ? [text].filter((v) => digits(v).length >= 6) : text.match(NUMBER) || [];
  return { addresses, numbers: numbers.filter((n) => !isExample(n)).length };
}

async function count(client) {
  const { rows: columns } = await client.query(`select n.nspname as s, c.relname as t, a.attname as c from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace join pg_type y on y.oid = a.atttypid
    left join pg_type e on e.oid = y.typelem and y.typcategory = 'A'
    where c.relkind in ('r', 'p', 'm') and not c.relispartition and a.attnum > 0 and not a.attisdropped and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
      and (y.typcategory = 'S' or y.typname in ('json', 'jsonb', 'xml', 'hstore', 'bytea') or y.typtype = 'd' or e.typcategory = 'S' or e.typname in ('json', 'jsonb')) order by 1, 2, a.attnum`);
  const id = (name) => `"${name.replace(/"/g, '""')}"`;
  const out = [];
  for (const { s, t, c } of columns) {
    // The database picks out the cells that could hold one; which they are is decided here.
    const { rows } = await client.query(`select x::text as v from (select ${id(c)} as x from ${id(s)}.${id(t)}) q where x::text ~ '@|[0-9]{5}'`);
    const sum = { addresses: 0, numbers: 0 };
    rows.forEach(({ v }) => { const f = found(v, c); sum.addresses += f.addresses; sum.numbers += f.numbers; });
    if (sum.addresses || sum.numbers) out.push({ at: `${s === 'public' ? '' : `${s}.`}${t}.${c}`, isPublic: s === 'public' && PUBLIC.includes(t), ...sum });
  }
  return { looked: columns.length, tables: new Set(columns.map(({ s, t }) => `${s}.${t}`)).size, found: out };
}

/** → the exit code. */
async function run({ env, out, Client = require('pg').Client }) {
  if (!env.DATABASE_URL) { out('DATABASE_URL is not set.'); return 1; }
  const client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-made-up-check' });
  try {
    await client.connect();
    // As one moment, and without a way to write.
    await client.query('begin transaction isolation level repeatable read read only');
    const r = await count(client);
    await client.query('rollback');
    const line = (f) => out(`  ${f.at}: ${f.addresses} address(es), ${f.numbers} number(s)`);
    const real = r.found.filter((f) => !f.isPublic);
    const open = r.found.filter((f) => f.isPublic);
    out(`Looked at ${r.looked} columns of ${r.tables} tables.`);
    if (open.length) { out('In the texts of public pages, as on koott.in:'); open.forEach(line); }
    const n = real.reduce((sum, f) => sum + f.addresses + f.numbers, 0);
    out(`Neither made up nor public: ${n}`);
    real.forEach(line);
    return n || !r.looked ? 1 : 0;
  } catch (err) {
    out(`The count did not come to its end (${err.code || err.name}).`);
    return 1;
  } finally {
    await client.end().catch(() => {});
  }
}

module.exports = { run, found, PUBLIC };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ env: process.env, out: (l) => console.log(l) }).then((code) => process.exit(code));
}
