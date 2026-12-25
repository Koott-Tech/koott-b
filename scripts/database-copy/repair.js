/**
 * The answers to a clash that change something, all on the new side (story 2.1, criterion 6). The
 * old side is only read. Nothing here is done without a yes that names what it is for.
 *
 *   skip        lets the copy pass over the one transaction it stopped at, after listing every
 *               table and row in it, and writes each down as not repaired
 *   repair      makes rows of the new side what the old side has now: the skipped ones, one named, or
 *               every row of one table that is not the same ('*')
 *   takeOut     removes a row of the new side that is in the copy's way, and keeps it aside
 *   addColumn   gives the new side a column the old one was given
 *
 * Only tables, ids and kinds are printed. No trigger runs and no link is followed (writes.js). A link
 * that is checked holds for the row in hand only: a row comes back after the one it points at, and
 * goes before it, whatever else is still wrong in the two tables. So a second round always gets on.
 */
const { NAME, TABLES, PRODUCTION_COLUMNS, Say, q, keyColumn, pause } = require('./sides');
const { readOld, readNew, look } = require('./state');
const { unrepaired, forget } = require('./notes');
const { quietly, inOne, withoutTriggers } = require('./writes');
const { transactionAt, lsnNumber, lsnText } = require('./changes');
const { appliedTo, standsAt } = require('./stuck');
const { compare, columnsOf, isTime } = require('./compare');
const { WHOLE_TIME } = require('../production-upgrade/times');

/** Who said yes: initials, for the record. */
const whoOf = (argv) => {
  const by = (argv.find((a) => a.startsWith('--by=')) || '').slice(5);
  if (!/^[A-Za-z]{2,5}$/.test(by)) throw new Say('say who decides, with initials: --by=AB');
  return by;
};
const copied = (table) => { if (!TABLES.includes(table)) throw new Say(`${table || 'no table'} is not one of the ${TABLES.length} copied tables`); return table; };

/** Waits until the new side has everything the old one had now, or says it does not come. */
async function arrived({ old, fresh }, ms = 60000) {
  const target = lsnNumber((await readOld(old)).now);
  for (const end = Date.now() + ms; ; await pause(300)) {
    const [slot, here] = [(await readOld(old)).slot, await readNew(fresh)];
    if (!slot || !here) throw new Say('the copy is not there on both sides. Look with copy.js status');
    if (!here.on) throw new Say('the copy is stopped. First: copy.js resume');
    if (!here.loading.length && lsnNumber(slot.confirmed) >= target) return;
    if (Date.now() > end) throw new Say('the copy does not catch up, so a repair could be overwritten by an older change. First deal with what copy.js status says');
  }
}

/**
 * Lets the copy get past the transactions in front of this one that change nothing on the new side, and note it.
 * Needed, because Postgres forgets which transaction to skip as soon as it has applied another one. That same
 * forgetting is a write, so it notes how far it came: each time one of them is behind it for good. The position
 * given here is inside a commit, where no transaction can begin or end one: so nothing is ever skipped by it,
 * also if one of them turned out to be a change that counts.
 */
async function passThose({ old, fresh, out }, lsn, patience = 90000) {
  const set = (to) => fresh.query(`alter subscription ${NAME} skip (lsn = ${to})`);
  let [before, end, touched] = [null, 0, false];
  try {
    for (; ; await pause(500)) {
      const { applied, transaction, passed } = await standsAt({ old, fresh });
      if (transaction?.lsn !== lsn) throw new Say('the copy no longer stands at this transaction. Nothing was skipped. Look again with copy.js status');
      if (!passed.length) return;
      if (before === null) out(`${passed.length} transaction(s) in front of it only change rows the new side does not have. The copy passes over them first, which takes up to 10 seconds for each.`);
      if (applied !== before) [before, end] = [applied, Date.now() + patience];
      if (Date.now() > end) throw new Say(`the copy does not get past the transaction ${passed[0].lsn} in front of it, though that one changes nothing here. Nothing was skipped. Call the builder`);
      if ((await readNew(fresh))?.skip !== '0/0') continue;
      // 22023: the copy got past it between the look and this, so the position is behind it. Look again.
      try { await set(`'${lsnText(lsnNumber(passed[0].lsn) + 1n)}'`); touched = true; } catch (err) { if (err.code !== '22023') throw err; }
    }
  } catch (err) {
    if (touched) await set('none').catch(() => {});
    throw err;
  }
}

async function skip(ctx) {
  const { old, fresh, argv, out, log } = ctx;
  const s = await look({ old, fresh, log });
  if (s.state !== 'clash' || !s.trouble.lsn) {
    throw new Say(s.trouble?.first ? 'it stopped during the first load, where there is no transaction to pass over. Correct the row in the old system, or take the row that is in the way out' : 'the copy has not stopped at a clash, so there is nothing to skip');
  }
  const { lsn } = s.trouble;
  // The table and the row are known here. A stop nobody can explain may be no transaction's fault, so none is dropped for it.
  const transaction = await transactionAt(old, lsn);
  if (!transaction) throw new Say('the transaction is no longer waiting. Look again with copy.js status');
  const seen = new Map();
  transaction.changes.forEach((c) => seen.set(`${c.does} ${c.table} ${c.id}`, c));
  const changes = [...seen.values()];
  out(`Skipping drops this whole transaction of the old side (${lsn}), ${changes.length} change(s), not only the row it stopped at:`);
  changes.forEach((c) => out(`  ${c.does.padEnd(7)} ${c.table} ${c.id === '*' ? '(every row)' : c.id}`));
  if (!argv.includes(`--yes=${lsn}`)) {
    out('Each of these rows must be repaired afterwards (copy.js repair). Until then the two sides do not count as equal.');
    out('To skip it, with your own initials for AB:');
    out(`  copy.js skip --yes=${lsn} --by=AB`);
    return 1;
  }
  const by = whoOf(argv);
  await passThose(ctx, transaction.lsn);
  // Written down and skipped together, or neither.
  await inOne(fresh, async () => {
    for (const c of changes) {
      await fresh.query('insert into production_upgrade.skipped_rows (lsn, table_name, row_id, does, approved_by) values ($1, $2, $3, $4, $5) on conflict do nothing', [lsn, c.table, c.id, c.does, by]);
    }
    await fresh.query(`alter subscription ${NAME} skip (lsn = '${/^[0-9A-F]+\/[0-9A-F]+$/.exec(lsn)[0]}')`);
  });
  for (const end = Date.now() + 40000; ; await pause(500)) {
    const { slot } = await readOld(old);
    if (lsnNumber(await appliedTo(fresh)) >= lsnNumber(transaction.end) || (slot && lsnNumber(slot.confirmed) > lsnNumber(lsn))) break;
    if (Date.now() > end) throw new Say('it is written down, but the copy has not passed it after 40 seconds. Look with copy.js status');
  }
  out(`Skipped, and written down: ${changes.length} row(s) are not repaired. Next: copy.js repair`);
  return 0;
}

/** One row of the old side as text, or null. */
const readRow = async (old, table, id, columns) => (await old.query(`select ${columns.map((c) => `${q(c)}::text as ${q(c)}`).join(', ')} from public.${q(table)} where ${q(keyColumn(table))}::text = $1`, [id])).rows[0] || null;

/** Keeps a row of the new side aside, whole. */
const keep = (fresh, table, id, by) => fresh.query(`insert into production_upgrade.taken_out (table_name, row_id, row_was, approved_by) select $1::text, $2::text, to_jsonb(t), $3::text from public.${q(table)} t where t.${q(keyColumn(table))}::text = $2::text`, [table, id, by]);

/**
 * Inside quietly(). A row that others belong to by a checked link stays: the link is in place, and would
 * change or delete the others. Those tables are held, so that none comes in between; and their triggers
 * are off, for a link asks its table also when nothing is found there, and a closed one refuses that.
 */
async function removeRow(fresh, table, id) {
  const { rows } = await fresh.query("select distinct conrelid::regclass::text as t from pg_constraint where contype = 'f' and convalidated and confrelid = $1::regclass order by 1", [`public.${q(table)}`]);
  const tied = rows.map((r) => r.t);
  for (const t of tied) await fresh.query(`lock table ${t} in share row exclusive mode`);
  if ((await belonging(fresh, table, id)).some((b) => b.checked)) throw Object.assign(new Error('other rows belong to it'), { code: '23503' });
  await withoutTriggers(fresh, tied, () => fresh.query(`delete from public.${q(table)} where ${q(keyColumn(table))}::text = $1`, [id]));
}

/** Makes one row of the new side what the old side has at this moment. Answers what it did. A row it deletes is kept aside when `keepFor` names who decided. */
async function repairRow({ old, fresh }, table, id, keepFor = null) {
  const columns = await columnsOf(old, table);
  const key = keyColumn(table);
  const before = await readRow(old, table, id, [key]);
  await arrived({ old, fresh });
  try {
    return await quietly(fresh, table, make, { links: true });
  } catch (err) {
    // One refused row, which stays as it was, must not stop the repair of the others. Only its code: a message can hold a value.
    if (!/^(22|23|54)/.test(err.code || '')) throw err;
    throw Object.assign(new Say(`${table} ${id}: ${err.code === '23503' ? 'with it a row would belong to one that the new side does not have (code 23503). Repair that other one first' : err.code === '23505' ? 'another row of the new side has a value that may be there only once (code 23505). Repair that other one first; if the old side has both, staff correct it there' : `the new side refuses what the old side holds (code ${err.code}). Staff correct it there first`}`), { refused: true });
  }

  async function make() {
    // The table is held, so a change the copy brings now waits, and is applied on top of this.
    const row = await readRow(old, table, id, columns);
    // A row that is new since then still comes by the copy, and would clash with ours.
    if (row && !before) throw new Say(`${table} ${id} has just been added on the old side and comes by the copy. Run this again`);
    const { rowCount: there } = await fresh.query(`select 1 from public.${q(table)} where ${q(key)}::text = $1`, [id]);
    if (!row) {
      if (!there) return 'is on neither side';
      if (keepFor) await keep(fresh, table, id, keepFor);
      await removeRow(fresh, table, id);
      return 'deleted, as on the old side';
    }
    const cut = columns.filter((c) => isTime(table, c) && row[c] !== null && !new RegExp(WHOLE_TIME).test(row[c]));
    if (cut.length) throw new Say(`${table} ${id}: ${cut.join(', ')} still holds something that is not HH:MM on the old side. Staff correct it there first`);
    // Without the length: a cast to varchar(60) cuts a longer text and says nothing; storing it is refused.
    const types = new Map((await fresh.query('select attname::text as c, format_type(atttypid, -1) as type from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped', [`public.${q(table)}`])).rows.map((r) => [r.c, r.type]));
    const lacks = columns.filter((c) => !types.has(c));
    if (lacks.length) throw new Say(`the new side has no column ${table}.${lacks[0]}. First: copy.js add-column ${table}.${lacks[0]}`);
    const values = columns.map((c) => row[c]);
    // A default that is not for copied rows (0078) is not for this one either.
    const none = there ? [] : (await fresh.query("select a.attname::text as c from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = $1::regclass and pg_get_expr(d.adbin, d.adrelid) ~ 'session_replication_role'", [`public.${q(table)}`])).rows.map((r) => r.c);
    await fresh.query(there
      ? `update public.${q(table)} set ${columns.map((c, i) => `${q(c)} = $${i + 1}::${types.get(c)}`).join(', ')} where ${q(key)}::text = $${columns.length + 1}`
      : `insert into public.${q(table)} (${[...columns, ...none].map(q).join(', ')}) values (${[...columns.map((c, i) => `$${i + 1}::${types.get(c)}`), ...none.map(() => 'null')].join(', ')})`, there ? [...values, id] : values);
    return there ? 'made as on the old side' : 'added, as on the old side';
  }
}

/** A table that was emptied in a skipped transaction: every row of it that is not the same now. It says how many first. */
const MOST = 1000;
async function repairTable(ctx, table) {
  await arrived(ctx);
  const { tables: [t] } = await compare({ ...ctx, tables: [table] });
  if (t.gone.length) throw new Say(`the old side no longer has the column(s) ${t.gone.join(', ')} of ${table}. Call the builder`);
  const ids = [...t.missing, ...t.extra, ...t.differ];
  if (ids.length > MOST) throw new Say(`${ids.length} rows of ${table} are not the same, too many to repair one by one. Start again at a quiet moment: copy.js again`);
  if (ids.length && !ctx.argv.includes('--yes')) {
    ctx.out(`${table}: this adds ${t.missing.length} row(s), changes ${t.differ.length} and deletes ${t.extra.length} that only the new side has. The deleted ones are kept whole in production_upgrade.taken_out.`);
    if (t.extra.length) ctx.out(`Only on the new side: ${t.extra.slice(0, 100).join(', ')}${t.extra.length > 100 ? ` and ${t.extra.length - 100} more` : ''}`);
    ctx.out('To do it, with your own initials for AB:');
    ctx.out(`  copy.js repair ${table} '*' --yes --by=AB`);
    return null;
  }
  const by = ids.length ? whoOf(ctx.argv) : null;
  let refused = 0;
  for (const id of ids) {
    try { await repairRow(ctx, table, id, by); } catch (err) {
      if (!err.refused) throw err;
      refused += 1;
      ctx.out(`NOT repaired: ${err.message}`);
    }
  }
  if (refused) { ctx.out(`${ids.length - refused} row(s) of ${table} are as on the old side now, ${refused} not. Then the same command again.`); return null; }
  return `${t.missing.length} row(s) added, ${t.differ.length} changed and ${t.extra.length} deleted, as on the old side`;
}

async function repair(ctx) {
  const { fresh, argv, out } = ctx;
  const [table, id] = argv.filter((a) => !a.startsWith('--'));
  if (table) {
    copied(table);
    if (!id) throw new Say('say which row: copy.js repair <table> <id>');
    const did = await (id === '*' ? repairTable(ctx, table) : repairRow(ctx, table, id));
    if (!did) return 1;
    out(`${table} ${id}: ${did}`);
    await fresh.query('update production_upgrade.skipped_rows set repaired_at = now() where table_name = $1 and row_id = $2 and repaired_at is null', [table, id]);
    return 0;
  }
  const waiting = await unrepaired(fresh);
  if (!waiting.length) { out('No skipped row is waiting for a repair.'); return 0; }
  let left = 0;
  for (const { table: t, id: row } of waiting) {
    try {
      // To empty a table is not done by the way: a person says it for each (ANSWERS.md, 5).
      if (row === '*') throw new Say(`${t} was emptied on the old side in that transaction. If that was meant: copy.js repair ${t} '*'`);
      const did = await repairRow(ctx, copied(t), row);
      await fresh.query('update production_upgrade.skipped_rows set repaired_at = now() where table_name = $1 and row_id = $2 and repaired_at is null', [t, row]);
      out(`${t} ${row}: ${did}`);
    } catch (err) {
      if (!(err instanceof Say)) throw err;
      left += 1;
      out(`NOT repaired: ${err.message}`);
    }
  }
  out(left ? `${left} row(s) are still to be repaired.` : 'Every skipped row is repaired.');
  return left ? 1 : 0;
}

/** The rows of the new side that belong to this one, by its links: [{ table, column, ids, checked }]. */
async function belonging(fresh, table, id) {
  const { rows: links } = await fresh.query(`select c.conrelid::regclass::text as at, t.relname::text as "table", a.attname::text as "column", f.attname::text as target, c.convalidated as checked,
      (select k.attname::text from pg_index i join pg_attribute k on k.attrelid = i.indrelid and k.attnum = i.indkey[0] where i.indrelid = c.conrelid and i.indisprimary) as key
    from pg_constraint c join pg_class t on t.oid = c.conrelid
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] join pg_attribute f on f.attrelid = c.confrelid and f.attnum = c.confkey[1]
    where c.contype = 'f' and c.confrelid = $1::regclass and cardinality(c.conkey) = 1 order by 2, 3`, [`public.${q(table)}`]);
  const found = [];
  for (const l of links) {
    const { rows } = await fresh.query(`select r.${q(l.key)}::text as id from ${l.at} r where r.${q(l.column)} = (select p.${q(l.target)} from public.${q(table)} p where p.${q(keyColumn(table))}::text = $1) order by 1`, [id]);
    const ids = rows.map((r) => r.id).filter((x) => !(l.table === table && x === id)); // a row may point at itself
    if (ids.length) found.push({ table: l.table, column: l.column, ids, checked: l.checked });
  }
  return found;
}

async function takeOut(ctx) {
  const { old, fresh, argv, out, log } = ctx;
  const [table, id] = argv.filter((a) => !a.startsWith('--'));
  copied(table);
  if (!id) throw new Say('say which row: copy.js take-out <table> <id>');
  const key = q(keyColumn(table));
  const count = async (c) => (await c.query(`select 1 from public.${q(table)} where ${key}::text = $1`, [id])).rowCount;
  if (!(await count(fresh))) { out(`${table} ${id} is not on the new side. Nothing was changed.`); return 0; }
  if (await count(old)) {
    // On both sides it is a copied row, unless the copy is stopped because it still has to bring it.
    const s = await look({ old, fresh, log });
    if (!(s.state === 'clash' && s.trouble.sameId && s.trouble.table === table && s.trouble.id === id)) {
      throw new Say(`${table} ${id} is also on the old side, and the copy is not stopped because of it. It stays`);
    }
  }
  const tied = await belonging(fresh, table, id);
  if (tied.length) {
    out(`On the new side these rows belong to ${table} ${id}:`);
    for (const b of tied) out(`  ${b.table}: ${b.ids.length} row(s), by ${b.column}${TABLES.includes(b.table) ? '' : ', a table the copy does not fill'}: ${b.ids.slice(0, 100).join(', ')}${b.ids.length > 100 ? ` and ${b.ids.length - 100} more` : ''}`);
    throw new Say(`without ${table} ${id} they would belong to nothing, so it stays and nothing was changed. ANSWERS.md, 2, says what to do with them first`);
  }
  if (!argv.includes('--yes')) {
    out(`This removes ${table} ${id} from the new side. The whole row is kept in production_upgrade.taken_out there. The old side is not touched.`);
    out('To do it, with your own initials for AB:');
    out(`  copy.js take-out ${table} ${id} --yes --by=AB`);
    return 1;
  }
  const by = whoOf(argv);
  await quietly(fresh, table, async () => {
    await keep(fresh, table, id, by);
    await removeRow(fresh, table, id);
  }, { links: true });
  await forget(fresh, 'compared');
  out(`Taken out: ${table} ${id}. The copy tries again by itself within a few seconds.`);
  return 0;
}

/** The old side's new column on the new side, empty or with the old one's default. */
async function addColumn({ old, fresh, argv, out }) {
  const [table, column, more] = (argv.find((a) => !a.startsWith('--')) || '').split('.');
  copied(table);
  if (!column || more) throw new Say('say which: copy.js add-column <table>.<column>');
  const read = async (c) => (await c.query(`select format_type(a.atttypid, a.atttypmod) as type, pg_get_expr(d.adbin, d.adrelid) as "default"
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = to_regclass($1) and a.attname = $2 and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity = ''`, [`public.${q(table)}`, column])).rows[0];
  const [there, here] = [await read(old), await read(fresh)];
  if (!there) throw new Say(`the old side has no plain column ${table}.${column}`);
  if (PRODUCTION_COLUMNS[table].includes(column)) throw new Say(`${table}.${column} is one production always had`);
  if (here && here.type !== there.type) throw new Say(`the new side has its own column ${table}.${column}, of another type (${here.type}, there ${there.type}). That needs the builder`);
  if (here) { out(`The new side has ${table}.${column} already. Nothing was changed.`); return 0; }
  await inOne(fresh, () => fresh.query(`alter table public.${q(table)} add column ${q(column)} ${there.type}${there.default ? ` default ${there.default}` : ''}`));
  out(`Added ${table}.${column} (${there.type}) to the new side. The copy tries again by itself within a few seconds.`);
  out(`For the builder, before the switch: a migration with "alter table public.${table} add column if not exists ${column} ${there.type}", production.json read again, and an answer in answers.js. Rows that already had a value in it: copy.js compare ${table}, then copy.js repair for each it names.`);
  return 0;
}

module.exports = { whoOf, skip, repair, repairRow, takeOut, addColumn, arrived };
