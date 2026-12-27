/**
 * What the return feed (story 2.3) needs done in the two databases, whatever carries its rows: the guard on
 * the new side, the earlier values of the content load's tables, one row written by hand, and what is not the
 * same and why. The rules themselves are in backRules.js.
 *
 *   guard, unguard      GUARD and UNGUARD, on the new side
 *   keep, putBack       the present values of event_pages and psychologists, and those back into the old side:
 *                       for a way back before the opening
 *   putBackLoad         after the opening: only what the content load wrote and nobody changed since
 *   bring               makes one row of the old side what the new one has now
 *   refusedRows, noteRefused, forgetRefused    the rows of a change that was passed over (back.js skip)
 *   notSame, held       what differs and should not; and what the old side will not get, with the reason
 */
const { TABLES, NOT_COPIED, Say, q, keyColumn } = require('./sides');
const { typesOf, scan } = require('./look');
const { oursOf } = require('./compare');
const { inOne } = require('./writes');
const { readStructure } = require('../production-upgrade/structure');
const { SENT, NOT_SENT, KEPT, KNOWN, GUARD, UNGUARD, BY_ID, namedAs, between, goes } = require('./backRules');

/** Map: id → fingerprint of the row in these columns; what counts as the same value is look.js's. */
const fingerprints = async (client, table, columns, { ids = null } = {}) => scan(client, table, [...columns].sort(), { types: await typesOf(client, table), ids });
const problemsBetween = async ({ old, fresh }) => between(await readStructure(old), await readStructure(fresh));
const guard = async (fresh) => { for (const sql of GUARD) await fresh.query(sql); };
const unguard = async (fresh) => { for (const sql of UNGUARD) await fresh.query(sql); };
const hasTable = async (fresh, name) => (await fresh.query('select to_regclass($1) is not null as yes', [name])).rows[0].yes;

// ── The earlier values of the content load's tables ──────────────────────────────────────────
/** What the old side holds of a row, as JSON, without a password or a Google key: nobody needs those kept twice. */
const NOT_KEPT = ['google_calendar_credentials'];
const keptColumns = (t) => SENT[t].filter((c) => !NOT_KEPT.includes(c));
const rowAs = (t) => `(select to_jsonb(s) from (select ${keptColumns(t).map((c) => `x.${q(c)}`).join(', ')}) s)`;

async function keep(fresh) {
  await fresh.query('create table if not exists production_upgrade.back_kept (table_name text not null, row_id uuid not null, was jsonb not null, primary key (table_name, row_id))');
  await fresh.query('alter table production_upgrade.back_kept enable row level security');
  await fresh.query('delete from production_upgrade.back_kept');
  let n = 0;
  for (const t of KEPT) n += (await fresh.query(`insert into production_upgrade.back_kept select '${t}', x.id, ${rowAs(t)} from public.${q(t)} x`)).rowCount;
  return n;
}
/** How many rows of the two tables are not what is kept any more. */
async function sinceKept(fresh) {
  let n = 0;
  for (const t of KEPT) {
    const { rows: [r] } = await fresh.query(`select count(*)::int as n from (select id, ${rowAs(t)} as is from public.${q(t)} x) x full join (select row_id, was from production_upgrade.back_kept where table_name = '${t}') k on k.row_id = x.id where x.is is distinct from k.was`);
    n += r.n;
  }
  return n;
}
const hasKept = (fresh) => hasTable(fresh, 'production_upgrade.back_kept');
const dropKept = (fresh) => fresh.query('drop table if exists production_upgrade.back_kept');

/** Whether another row of the old side points at this one. */
async function pointedAt(old, at, id) {
  const { rows: links } = await old.query("select k.conrelid::regclass::text as t, a.attname::text as c from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1] where k.contype = 'f' and k.confrelid = $1::regclass", [at]);
  for (const l of links) if ((await old.query(`select 1 from ${l.t} where ${q(l.c)} = $1 limit 1`, [id])).rowCount) return true;
  return false;
}

/**
 * Writes the kept values into the old side's two tables, all or nothing. Rows that came since are taken
 * out; one that other rows there point at stays, and is named.
 */
async function putBack({ old, fresh }) {
  return inOne(old, async () => {
    const done = { changed: 0, added: 0, removed: 0, stay: [] };
    for (const t of KEPT) {
      const at = `public.${q(t)}`;
      const names = keptColumns(t).map(q).join(', ');
      const { rows } = await fresh.query('select row_id::text as id, was::text as was from production_upgrade.back_kept where table_name = $1 order by 1', [t]);
      if (!rows.length && (await old.query(`select 1 from ${at} limit 1`)).rowCount) throw new Say(`nothing is kept of ${t}, and the old side has rows of it`);
      await old.query(`lock table ${at} in share row exclusive mode`);
      const now = new Map((await old.query(`select x.id::text as id, ${rowAs(t)}::text as is from ${at} x`)).rows.map((r) => [r.id, r.is]));
      for (const { id, was } of rows.filter((r) => now.get(r.id) !== r.was)) { // both as jsonb writes it
        // The database reads the values itself: through JavaScript a number could change.
        if (now.has(id)) await old.query(`update ${at} set (${names}) = (select ${names} from jsonb_populate_record(null::${at}, $2::jsonb)) where id = $1`, [id, was]);
        else await old.query(`insert into ${at} (${names}) select ${names} from jsonb_populate_record(null::${at}, $1::jsonb)`, [was]);
        done[now.has(id) ? 'changed' : 'added'] += 1;
      }
      const kept = new Set(rows.map((r) => r.id));
      for (const id of [...now.keys()].filter((x) => !kept.has(x))) {
        if (await pointedAt(old, at, id)) { done.stay.push(`${t} ${id} (other rows point at it)`); continue; }
        await old.query(`delete from ${at} where id = $1`, [id]);
        done.removed += 1;
      }
    }
    return done;
  });
}

/**
 * The same after the opening, when staff may have changed the two tables since: only what new-load.js wrote
 * itself goes back, column by column, from its own list of that (content_load.kept). A value somebody changed
 * since stays, and is named; so does an added row that is not the load's alone any more.
 * `before`: called with all of it done and not committed yet, so that a cut leaves no write nobody noted.
 */
async function putBackLoad({ old, fresh, before = async () => {} }) {
  const done = { changed: 0, added: 0, removed: 0, stay: [] };
  if (!(await hasTable(fresh, 'content_load.kept'))) return done;
  const { rows } = await fresh.query('select table_name as t, row_id::text as id, how, was::text as was, is_now::text as now, array(select jsonb_object_keys(is_now)) as columns from content_load.kept where table_name = any($1) order by id desc', [KEPT]);
  return inOne(old, async () => {
    Object.assign(done, { changed: 0, removed: 0, stay: [] }); // inOne may try again
    for (const k of rows) {
      const at = `public.${q(k.t)}`;
      const columns = keptColumns(k.t).filter((c) => k.columns.includes(c));
      // Compared inside the database, as jsonb: 1.50 is 1.5, and nothing goes through JavaScript.
      const { rows: [is] } = await old.query(`select array(select c from unnest($2::text[]) c where to_jsonb(x) -> c is not distinct from $3::jsonb -> c) as load,
        array(select c from unnest($2::text[]) c where to_jsonb(x) -> c is not distinct from $4::jsonb -> c) as before from ${at} x where x.id = $1`, [k.id, columns, k.now, k.was]);
      if (!is) { if (k.how !== 'added') done.stay.push(`${k.t} ${k.id} (the row is gone)`); continue; }
      if (k.how === 'added') {
        if (is.load.length < columns.length) done.stay.push(`${k.t} ${k.id} (somebody changed it since the load)`);
        else if (await pointedAt(old, at, k.id)) done.stay.push(`${k.t} ${k.id} (other rows point at it)`);
        else { await old.query(`delete from ${at} where id = $1`, [k.id]); done.removed += 1; }
        continue;
      }
      const back = is.load.filter((c) => !is.before.includes(c));
      if (back.length) {
        await old.query(`update ${at} set (${back.map(q).join(', ')}) = (select ${back.map((c) => `p.${q(c)}`).join(', ')} from jsonb_populate_record(null::${at}, $2::jsonb) p) where id = $1`, [k.id, k.was]);
        done.changed += 1;
      }
      const theirs = columns.filter((c) => c !== 'updated_at' && !is.load.includes(c) && !is.before.includes(c));
      if (theirs.length) done.stay.push(`${k.t} ${k.id} (somebody changed ${theirs.join(', ')} since the load)`);
    }
    await before();
    return done;
  });
}

// ── One row by hand ──────────────────────────────────────────────────────────────────────────
const REFUSED = 'production_upgrade.back_refused';
/** The rows of changes that were passed over and are not there yet: [{ table, id, reason }]. */
const refusedRows = async (fresh) => (await hasTable(fresh, REFUSED) ? (await fresh.query(`select table_name as "table", row_id as id, reason from ${REFUSED} order by 1, 2`)).rows : []);
async function noteRefused(fresh, rows, by) {
  await fresh.query(`create table if not exists ${REFUSED} (table_name text not null, row_id text not null, reason text not null, approved_by text not null, at timestamptz not null default now(), primary key (table_name, row_id))`);
  await fresh.query(`alter table ${REFUSED} enable row level security`);
  for (const r of rows) {
    await fresh.query(`insert into ${REFUSED} (table_name, row_id, reason, approved_by) values ($1, $2, $3, $4)
      on conflict (table_name, row_id) do update set reason = excluded.reason, approved_by = excluded.approved_by, at = now()`, [r.table, r.id, r.reason, by]);
  }
}
/** One of them, or with no row the whole list. */
async function forgetRefused(fresh, row = null) {
  if (!row) await fresh.query(`drop table if exists ${REFUSED}`);
  else await fresh.query(`delete from ${REFUSED} where table_name = $1 and row_id = $2`, [row.table, row.id]);
}

/**
 * Makes one row of the old side what the new one has at this moment, by the rules every change goes by.
 * Answers what it did; an error of Postgres passes through. Only while nothing else is on its way (back.js).
 */
async function bring({ old, fresh }, table, id) {
  const [key, at] = [q(keyColumn(table)), `public.${q(table)}`];
  const { rows: [row] } = await fresh.query(`select ${SENT[table].map((c) => `${q(c)}::text as ${q(c)}`).join(', ')} from ${at} where ${key}::text = $1`, [id]);
  const change = row ? goes({ does: 'added', table, id, row }) : null;
  if (change?.does === 'nothing') return `held back: ${change.why}`;
  const types = await typesOf(old, table);
  return inOne(old, async () => {
    const { rowCount: there } = await old.query(`select 1 from ${at} where ${key}::text = $1 for update`, [id]);
    if (!change) {
      if (there) await old.query(`delete from ${at} where ${key}::text = $1`, [id]);
      return there ? 'deleted, as on the new side' : 'is on neither side';
    }
    const names = Object.keys(change.values);
    const values = names.map((c) => change.values[c]);
    const given = names.map((c, i) => `$${i + 1}::${types.get(c)}`);
    if (there) await old.query(`update ${at} set ${names.map((c, i) => `${q(c)} = ${given[i]}`).join(', ')} where ${key}::text = $${names.length + 1}`, [...values, id]);
    else await old.query(`insert into ${at} (${names.map(q).join(', ')}) values (${given.join(', ')})`, values);
    return there ? 'made as on the new side' : 'added, as on the new side';
  });
}

// ── What is not the same, and what cannot go ─────────────────────────────────────────────────
/** Users whose role the old side does not know: [{ id, role }]. */
const heldUsers = async (fresh) => (await fresh.query(`select id::text as id, role from public.users where (role in ${KNOWN}) is not true order by role, id`)).rows;

/**
 * Rows that are not the same on both sides, in what the feed sends: [{ table, id, how }]. Held-back
 * users and passwords do not count, nor the expense category rules.js added before the mark.
 */
async function notSame({ old, fresh, tables = TABLES, ids = null }) {
  const out = [];
  const hidden = new Set((await heldUsers(fresh)).map((u) => u.id));
  for (const table of tables) {
    const columns = SENT[table];
    const [here, there] = [await fingerprints(fresh, table, columns, { ids }), await fingerprints(old, table, columns, { ids })];
    if (table === 'users') hidden.forEach((id) => here.delete(id));
    for (const [id, f] of here) if (there.get(id) !== f) out.push({ table, id, how: there.has(id) ? 'differs' : 'missing on the old side' });
    for (const id of there.keys()) if (!here.has(id)) out.push({ table, id, how: 'only on the old side' });
  }
  const fees = out.filter((r) => r.table === 'expense_categories' && r.how === 'missing on the old side').map((r) => r.id);
  const ours = fees.length ? await oursOf(fresh, fees) : [];
  return out.filter((r) => r.table !== 'expense_categories' || !ours.includes(r.id));
}

/**
 * What the old side does not have and will not get:
 *   { users: [{ id, role }], refused: [{ table, id, reason }], passwords: [{ table, id, how }], rows: [{ column, id, why }],
 *     tables: [{ table, rows, own }], columns: [{ column, rows }], filled: [{ column, rows }] }
 * The columns come from the database itself, so that one nobody has thought of is counted too.
 */
async function held({ old, fresh }) {
  const passwords = [];
  for (const [table, columns] of Object.entries(NOT_SENT)) {
    const [here, there] = [await fingerprints(fresh, table, columns), await fingerprints(old, table, columns)];
    const any = new Set((await old.query(`select ${q(keyColumn(table))}::text as id from public.${q(table)} where ${columns.map((c) => `${q(c)} is not null`).join(' or ')}`)).rows.map((r) => r.id));
    for (const [id, f] of here) if (there.has(id) && there.get(id) !== f) passwords.push({ table, id, how: any.has(id) ? 'the earlier one still opens the old system' : 'none there' });
  }
  const { rows: all } = await fresh.query(`select c.relname::text as t, a.attname::text as c, pg_get_expr(d.adbin, d.adrelid) as value
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'schema_migrations' order by 1, a.attnum`);
  const [rows, tables, columns, filled] = [[], [], [], []];
  for (const t of new Set(all.map((x) => x.t))) {
    if (!TABLES.includes(t)) {
      const { rows: [{ n }] } = await fresh.query(`select count(*)::int as n from public.${q(t)}`);
      if (n) tables.push({ table: t, rows: n, own: NOT_COPIED[t] || null });
      continue;
    }
    const count = [];
    for (const { c, value } of all.filter((x) => x.t === t)) {
      const how = namedAs(t, c);
      if (['sent', 'password'].includes(how)) continue;
      const name = `${t}.${c}`;
      if (how !== 'by id') { count.push({ name, to: how === 'filled' ? filled : columns, when: `${q(c)} is not null${how === 'not the default' && value ? ` and ${q(c)} is distinct from (${value})` : ''}` }); continue; }
      const found = await fresh.query(`select ${q(keyColumn(t))}::text as id from public.${q(t)} where ${BY_ID[name].when} order by 1`);
      rows.push(...found.rows.map((r) => ({ column: name, id: r.id, why: BY_ID[name].why })));
    }
    if (!count.length) continue;
    const { rows: [r] } = await fresh.query(`select ${count.map((x, i) => `(count(*) filter (where ${x.when}))::int as c${i}`).join(', ')} from public.${q(t)}`);
    count.forEach((x, i) => { if (r[`c${i}`]) x.to.push({ column: x.name, rows: r[`c${i}`] }); });
  }
  return { users: await heldUsers(fresh), refused: await refusedRows(fresh), passwords, rows, tables, columns, filled };
}

module.exports = { problemsBetween, guard, unguard, keep, sinceKept, hasKept, dropKept, putBack, putBackLoad, refusedRows, noteRefused, forgetRefused, bring, heldUsers, notSame, held };
