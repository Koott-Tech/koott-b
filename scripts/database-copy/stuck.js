/**
 * What the copy stands at, found without the server's log (story 2.1, criterion 6). On AWS nobody can
 * read that log, and it leaves the table and the position out on purpose.
 *
 *   standsAt({ old, fresh })             { applied, transaction, passed }: the one transaction the copy cannot get
 *                                        past, and the ones in front of it that it passes over without a trace
 *   findOut({ old, fresh, loading })     { at, trouble }: the same, and which row and why, or null for either
 *
 * Where: Postgres notes on the new side, together with each transaction it applies, where that one ended
 * on the old side (the replication origin). It applies them one after the other, in the order the slot
 * gives them. So the first one in the slot that ends after that note is the one it stands at, whatever the
 * old side was told so far, and after a crash of either side too. One exception: a transaction that changes
 * nothing on the new side is passed over and not noted. passesOver() knows those by the rows themselves.
 *
 * Why: the transaction's changes are tried on copies of the tables they touch: temporary ones, in a
 * transaction that is always taken back, with the same columns, rules and rows. Postgres then refuses the same
 * row for the same reason. Links and triggers are left out, because the copy sets neither off.
 *
 * The values are in memory only. What is answered holds tables, columns, rules, ids and positions.
 */
const { NAME, TABLES, Say, q, keyColumn } = require('./sides');
const { waitingUpTo, lsnNumber } = require('./changes');

/** How long a try may take, in ms. After that the reason is not known. */
const LONGEST = 60000;

/** Where the new side's last applied transaction ended on the old side. rights.js gives the right to ask. */
async function appliedTo(fresh) {
  try {
    return (await fresh.query('select production_upgrade.copy_applied_to()::text as at')).rows[0].at || '0/0';
  } catch (err) {
    if (['42883', '3F000', '42501'].includes(err.code)) throw new Say('this login may not ask how far the new side has come. The new server\'s admin runs once: node scripts/database-copy/rights.js');
    throw err;
  }
}

/** What decides, before any row is looked at, whether the copy may change this table; undefined when the new side does not have it. */
const tableHere = async (fresh, table) => (await fresh.query(`select
    (select r.srsubstate::text from pg_subscription_rel r join pg_subscription s on s.oid = r.srsubid
      where s.subname = '${NAME}' and s.subdbid = (select oid from pg_database where datname = current_database()) and r.srrelid = c.oid) as state,
    c.relkind = 'r' and c.relreplident = 'd' and coalesce((select array_agg(a.attname::text) from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = c.oid and i.indisprimary and i.indisvalid), '{}') = array[$2::text] as keyed,
    has_table_privilege(c.relowner, c.oid, 'update') and has_table_privilege(c.relowner, c.oid, 'delete') and not c.relforcerowsecurity as may,
    (select array_agg(a.attname::text) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '') as columns
  from pg_class c where c.oid = to_regclass($1)`, [`public.${q(table)}`, keyColumn(table)])).rows[0];

/**
 * Whether the copy passes over this transaction and leaves no trace of it. Only a plain yes counts; at every
 * doubt the answer is no, and the copy counts as standing there. Yes, when each of its changes is one of these:
 *
 * - One of a table the subscription does not have. Postgres never applies those, whatever they are.
 * - A changed or deleted row that is not on the new side. Postgres looks for it by its key, does not find it and
 *   goes on. Nothing is lost by it: there is no row that could get the change. The one that is missing was skipped
 *   and is written down, or is one that compare names; repair brings it as the old side has it then.
 *
 * And none of them is refused before Postgres looks for the row: the table and all its columns are there, it has
 * its key, its owner may write, and the values fit their columns. In a table of the copy an added row or an
 * emptied table is never passed over, nor a change to a row that is there, even to the same values: each of
 * them writes, so it is noted.
 * No changes at all: nothing to apply. The rows are looked at as they are now. That is right for a later
 * transaction too, because nothing in front of it changes any.
 */
async function passesOver(fresh, { changes }) {
  const rows = new Map();
  const tables = new Map();
  for (const c of changes) {
    if (!tables.has(c.table)) tables.set(c.table, await tableHere(fresh, c.table));
    const here = tables.get(c.table);
    if (!here?.columns || c.columns.some((name) => !here.columns.includes(name))) return false;
    if (here.state === null) continue;
    if (here.state !== 'r' || !here.keyed || !here.may || !['changed', 'deleted'].includes(c.does)) return false;
    // A row whose id changes is looked for by the id it had.
    rows.set(c.table, (rows.get(c.table) || new Set()).add(c.was ?? c.id));
  }
  for (const [table, ids] of rows) {
    if ((await fresh.query(`select 1 from public.${q(table)} where ${q(keyColumn(table))}::text = any($1::text[]) limit 1`, [[...ids]])).rowCount) return false;
  }
  return !(await tryOut(fresh, async () => {
    for (const c of changes.filter((x) => rows.has(x.table))) try { await readAsPostgresDoes(fresh, c); } catch (err) { return { err }; }
    return null;
  }));
}

/** Refuses what Postgres refuses in a change before it looks for its row: a value its column cannot hold. */
async function readAsPostgresDoes(fresh, c) {
  // Of a row with a new id, or a deleted one, only the old key is read before the row is found.
  const values = c.does === 'changed' && c.was === undefined ? c.row : { [keyColumn(c.table)]: c.was ?? c.id };
  const temp = `pg_temp.${q(`values of ${c.table}`)}`;
  await fresh.query(`create temp table if not exists ${q(`values of ${c.table}`)} on commit drop as select * from public.${q(c.table)} with no data`);
  const names = Object.keys(values);
  await fresh.query(`insert into ${temp} (${names.map(q).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(values));
}

/** `transaction` is null when nothing waits that the copy could be standing at. */
async function standsAt({ old, fresh }) {
  const applied = await appliedTo(fresh);
  const end = Date.now() + LONGEST;
  const passed = new Map();
  // Almost always it is the first or the second. Only as much as is needed is read. As many transactions as the
  // time before does not mean the end: one large transaction alone can reach the limit.
  for (const most of [1, 100, 10000, null]) {
    const all = await waitingUpTo(old, null, { most });
    for (const t of all.filter((x) => lsnNumber(x.end) > lsnNumber(applied) && !passed.has(x.lsn))) {
      if (!(await passesOver(fresh, t))) return { applied, transaction: t, passed: [...passed.values()] };
      passed.set(t.lsn, t);
      if (Date.now() > end) throw new Say('so many changes wait for rows the new side does not have that where the copy stands was not found within a minute');
    }
  }
  return { applied, transaction: null, passed: [...passed.values()] };
}

const KIND = { 23505: 'rule', 23502: 'empty', 23514: 'check', 22001: 'size', 22003: 'size', 54000: 'size', '22P02': 'value', '22P05': 'value', 22007: 'value', 22008: 'value', 22009: 'value', 22021: 'value' };

/** An empty temporary table like this one, then its rows, then its rules, under the same names. */
async function copyOf(fresh, table, sent) {
  const [real, temp] = [`public.${q(table)}`, `pg_temp.${q(table)}`];
  await fresh.query(`create temp table ${q(table)} (like ${real} including defaults including generated) on commit drop`);
  const { rows: columns } = await fresh.query(`select a.attname::text as name, a.attgenerated <> '' as made, a.attidentity <> '' as counts, coalesce(pg_get_expr(d.adbin, d.adrelid), '') as default
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`, [real]);
  const own = columns.filter((c) => !c.made).map((c) => q(c.name)).join(', ');
  await fresh.query(`insert into ${temp} (${own}) select ${own} from ${real}`);
  for (const c of columns.filter((x) => !x.made && !sent.has(x.name))) {
    // A number the table counts by itself must not be used up by a try; a default that is not for copied rows (0078) is empty.
    if (c.counts || /nextval\(/.test(c.default)) await fresh.query(`alter table ${temp} alter column ${q(c.name)} drop default, alter column ${q(c.name)} drop not null`);
    else if (/session_replication_role/.test(c.default)) await fresh.query(`alter table ${temp} alter column ${q(c.name)} drop default`);
  }
  const { rows: rules } = await fresh.query("select conname::text as name, pg_get_constraintdef(oid) as is from pg_constraint where conrelid = $1::regclass and contype = 'c' order by conname", [real]);
  for (const r of rules) await fresh.query(`alter table ${temp} add constraint ${q(r.name)} ${r.is}${/ NOT VALID$/.test(r.is) ? '' : ' not valid'}`);
  // In the order Postgres looks at them, so that of two broken rules the same one is named.
  const { rows: indexes } = await fresh.query('select pg_get_indexdef(indexrelid) as is from pg_index where indrelid = $1::regclass and indisvalid order by indexrelid', [real]);
  for (const i of indexes) await fresh.query(i.is.replace(/ ON (?:ONLY )?public\./, ' ON pg_temp.'));
  return new Set(columns.map((c) => c.name));
}

/** Runs work() and takes everything back. An error of Postgres comes back as { err }. */
async function tryOut(fresh, work) {
  await fresh.query('begin');
  try {
    await fresh.query(`set local statement_timeout = ${LONGEST}; set local lock_timeout = '5s'`);
    return await work();
  } finally { await fresh.query('rollback'); }
}

const insert = (table, rows) => {
  const names = Object.keys(rows[0]);
  const values = rows.map((r, n) => `(${names.map((_, i) => `$${n * names.length + i + 1}`).join(', ')})`);
  return [`insert into pg_temp.${q(table)} (${names.map(q).join(', ')}) values ${values.join(', ')}`, rows.flatMap((r) => names.map((c) => r[c]))];
};

/** One change on the copies, as the copy itself does it: a row that is not there is passed over. */
async function make(fresh, c) {
  const temp = `pg_temp.${q(c.table)}`;
  const key = `${q(keyColumn(c.table))}::text`;
  if (c.does === 'emptied') await fresh.query(`delete from ${temp}`);
  else if (c.does === 'deleted') await fresh.query(`delete from ${temp} where ${key} = $1`, [c.id]);
  else if (c.does === 'added') await fresh.query(...insert(c.table, [c.row]));
  else {
    const names = Object.keys(c.row);
    const { rowCount } = await fresh.query(`update ${temp} set ${names.map((n, i) => `${q(n)} = $${i + 1}`).join(', ')} where ${key} = $${names.length + 1}`, [...names.map((n) => c.row[n]), c.was ?? c.id]);
    if (!rowCount) await readAsPostgresDoes(fresh, c);
  }
}

/** Which column a value does not fit: each is tried alone, for Postgres does not say. */
async function columnOf(fresh, table, row, code) {
  return tryOut(fresh, async () => {
    await fresh.query(`create temp table one_value on commit drop as select * from public.${q(table)} with no data`);
    await fresh.query('savepoint one');
    for (const [name, value] of Object.entries(row)) {
      try { await fresh.query(`insert into pg_temp.one_value (${q(name)}) values ($1)`, [value]); } catch (err) {
        if (err.code === code) return name;
        await fresh.query('rollback to savepoint one');
      }
    }
    return null;
  });
}

/** What Postgres refused, in names: { kind, table, id, column, rule, sameId, inTheWay }, or null when it is nothing the copy would meet. */
async function named(fresh, err, table, id, row) {
  const kind = KIND[err.code];
  if (!kind) return null;
  const trouble = { kind, table, id, column: err.column || null };
  if (['value', 'size'].includes(kind) && !trouble.column) trouble.column = await columnOf(fresh, table, row, err.code);
  if (kind === 'check') trouble.rule = err.constraint;
  if (kind === 'rule') {
    trouble.rule = err.constraint;
    const { rows: parts } = await fresh.query(`select i.indisprimary as key, pg_get_indexdef(i.indexrelid, n, true) as is from pg_index i, generate_series(1, i.indnkeyatts) n
      where i.indexrelid = to_regclass('public.' || quote_ident($1)) order by n`, [err.constraint]);
    trouble.sameId = Boolean(parts[0]?.key);
    const [, text] = /\)=\(([\s\S]*)\) already exists/.exec(err.detail || '') || [];
    trouble.inTheWay = parts.length && text !== undefined
      ? (await fresh.query(`select ${q(keyColumn(table))}::text as id from public.${q(table)} where concat_ws(', ', ${parts.map((p) => `coalesce((${p.is})::text, 'null')`).join(', ')}) = $1 limit 5`, [text])).rows.map((r) => r.id) : [];
  }
  return trouble;
}

const columnsHere = async (fresh, table) => new Set((await fresh.query("select attname::text as c from pg_attribute where attrelid = to_regclass($1) and attnum > 0 and not attisdropped", [`public.${q(table)}`])).rows.map((r) => r.c));
/** A table or a column the new side does not have, or null. */
async function lacking(fresh, table, columns) {
  const here = await columnsHere(fresh, table);
  if (!here.size) return { kind: 'table', table };
  const lacks = columns.filter((c) => !here.has(c));
  return lacks.length ? { kind: 'column', table, columns: lacks } : null;
}

/** Why this transaction cannot be applied, or null when nothing in it says so. */
async function whyNot(fresh, transaction) {
  const changes = transaction.changes.filter((c) => !c.moved);
  // What stops it before any value counts. Only the changes in front of it can stop it sooner.
  let [until, trouble] = [changes.length, null];
  const known = new Map();
  for (const [i, c] of changes.entries()) {
    if (!known.has(c.table)) known.set(c.table, await lacking(fresh, c.table, c.columns));
    trouble = known.get(c.table);
    if (!trouble && c.does === 'emptied') {
      const { rowCount } = await fresh.query("select 1 from pg_constraint where contype = 'f' and confrelid = $1::regclass and conrelid <> all($2::text[]::regclass[])", [`public.${q(c.table)}`, c.together.map((t) => `public.${q(t)}`)]);
      if (rowCount) trouble = { kind: 'emptied', table: c.table };
    }
    if (trouble) { until = i; trouble = { ...trouble, id: c.id }; break; }
  }
  const before = changes.slice(0, until);
  const end = Date.now() + LONGEST;
  const failed = await tryOut(fresh, async () => {
    try {
      for (const t of new Set(before.map((c) => c.table))) await copyOf(fresh, t, new Set(before.find((c) => c.table === t).columns));
    } catch (err) { return { err }; }
    for (const c of before) {
      if (Date.now() > end) return { err: {} };
      try { await make(fresh, c); } catch (err) { return { err, c }; }
    }
    return null;
  });
  if (!failed) return trouble;
  return failed.c ? named(fresh, failed.err, failed.c.table, failed.c.id, failed.c.row) : null;
}

const BATCH = 500;
/** Why the first load of one of these tables cannot end, or null. The old side's rows are tried as they are now, as each new try of Postgres reads them. */
async function whyNotLoaded({ old, fresh }, tables) {
  const end = Date.now() + LONGEST;
  for (const table of tables.filter((t) => TABLES.includes(t))) {
    const columns = [...(await columnsHere(old, table))];
    const lacks = await lacking(fresh, table, columns);
    if (lacks) return { ...lacks, first: true, id: null };
    const key = q(keyColumn(table));
    const failed = await tryOut(fresh, async () => {
      try { await copyOf(fresh, table, new Set(columns)); } catch (err) { return { err }; }
      await fresh.query('savepoint batch');
      for (let last = null; ;) {
        const { rows } = await old.query(`select ${columns.map((c) => `${q(c)}::text as ${q(c)}`).join(', ')} from public.${q(table)} ${last === null ? '' : `where ${key} > $1`} order by ${key} limit ${BATCH}`, last === null ? [] : [last]);
        if (!rows.length) return null;
        last = rows.at(-1)[keyColumn(table)];
        try { await fresh.query(...insert(table, rows)); await fresh.query('release savepoint batch; savepoint batch'); } catch (_) {
          await fresh.query('rollback to savepoint batch');
          for (const row of rows) try { await fresh.query(...insert(table, [row])); } catch (err) { return { err, row }; }
        }
        if (Date.now() > end) return { err: {} };
      }
    });
    if (failed?.row) return { ...(await named(fresh, failed.err, table, failed.row[keyColumn(table)], failed.row) || { kind: 'other', table, id: null }), first: true };
    if (failed) return null;
  }
  return null;
}

/** Tables whose first load has not put its rows down yet. */
const notLoaded = async (fresh) => (await fresh.query(`select c.relname::text as t from pg_subscription_rel r join pg_class c on c.oid = r.srrelid join pg_subscription s on s.oid = r.srsubid
  where s.subname = 'koott_copy' and r.srsubstate in ('i', 'd') order by 1`)).rows.map((r) => r.t);

async function findOut({ old, fresh }) {
  const loading = await notLoaded(fresh);
  if (loading.length) {
    const trouble = await whyNotLoaded({ old, fresh }, loading);
    return { at: null, trouble: trouble && (await notLoaded(fresh)).includes(trouble.table) ? { lsn: null, ...trouble } : null };
  }
  const { applied, transaction: next, passed } = await standsAt({ old, fresh });
  // If only such wait that it should pass over, and it stands all the same, the first is the place, and no reason is known.
  const transaction = next || passed[0];
  if (!transaction) return { at: null, trouble: null };
  const found = next && await whyNot(fresh, next);
  // It went on meanwhile: then what was tried was no longer the one it stands at.
  if (await appliedTo(fresh) !== applied) return { at: null, trouble: null };
  const at = { lsn: transaction.lsn, tables: [...new Set(transaction.changes.map((c) => c.table))], changes: transaction.changes.length, passed: next ? passed.length : 0 };
  return { at, trouble: found && { ...found, lsn: transaction.lsn, first: false, others: transaction.changes.length - 1 } };
}

module.exports = { appliedTo, standsAt, findOut, whyNot };
