#!/usr/bin/env node
/**
 * The rules left off while production's rows are copied in (story 2.4, criterion 6).
 *
 *   DATABASE_URL=… node scripts/production-upgrade/rules.js          which are off, and which rows break them
 *   DATABASE_URL=… node scripts/production-upgrade/rules.js --on     all of them on, or none
 *   DATABASE_URL=… node scripts/production-upgrade/rules.js --off    all of them off (before going back to the old system)
 *   (each with --allow-production on production)
 *
 * Only the new system has these five. Production does not keep them, so a row that breaks one can
 * arrive at any time while the old system leads, and the rule would stop the whole copy there.
 * --on also adds the expense category "Razorpay fees" of 0027 when production's rows had none.
 * They are off from 0067 until the switch. koott-b must not take bookings while they are off:
 * nothing then stops two active sessions in one slot, and saving a day's availability fails.
 *
 * A rule counts as on only when Postgres shows exactly that rule: the same table, columns and
 * condition, unique and valid. Anything else with its name is said, and --on and --off refuse.
 *
 * It prints ids and counts, never what a row says. Exit code: 0 done, or no row breaks a rule;
 * 1 refused, failed, or (when only looking) a row breaks a rule or something else has a rule's name.
 *
 * Links to deleted records are counted apart, for staff. Production has some, they are copied as
 * they are, and they never keep a rule off.
 */
const { runCommand, whole, start, isUpgraded } = require('./command');

/** The expense category --on adds: only the new system has it by itself (0027). */
const FEES = 'Razorpay fees';
const ACTIVE = "status in ('booked', 'scheduled', 'confirmed', 'rescheduled')";
const ACTIVE_KEPT = "(status = ANY (ARRAY['booked'::text, 'scheduled'::text, 'confirmed'::text, 'rescheduled'::text]))";
const RULES = Object.freeze([
  { name: 'sessions_no_double_booking', says: 'one active session per therapist and time', table: 'sessions', columns: ['psychologist_id', 'scheduled_date', 'scheduled_time'], where: ACTIVE },
  { name: 'commission_history_session_uniq', says: 'one commission record per session', table: 'commission_history', columns: ['session_id'] },
  { name: 'availability_psychologist_id_date_key', says: 'one availability row per therapist and day', table: 'availability', columns: ['psychologist_id', 'date'], constraint: true },
  { name: 'psychologist_recurring_blocks_psych_day_key', says: 'one weekly block per therapist and weekday', table: 'psychologist_recurring_blocks', columns: ['psychologist_id', 'day_of_week'], constraint: true },
  { name: 'receipts_receipt_number_key', says: 'a receipt number is used once', table: 'receipts', columns: ['receipt_number'], constraint: true },
].map(Object.freeze));

const onSql = (r) => (r.constraint
  ? `alter table public.${r.table} add constraint ${r.name} unique (${r.columns.join(', ')})`
  : `create unique index ${r.name} on public.${r.table} (${r.columns.join(', ')})${r.where ? ` where ${r.where}` : ''}`);
/** The rule as Postgres writes it back. */
const asKept = (r) => `CREATE UNIQUE INDEX ${r.name} ON public.${r.table} USING btree (${r.columns.join(', ')})${r.where ? ` WHERE ${ACTIVE_KEPT}` : ''}`;
const NAMED_SQL = `
  select pg_get_indexdef(i.indexrelid) as definition, i.indisvalid and i.indisready and i.indimmediate as works,
    exists (select 1 from pg_constraint k where k.conindid = i.indexrelid and k.contype = 'u') as "constraint"
  from (select to_regclass($1) as oid) o left join pg_index i on i.indexrelid = o.oid where o.oid is not null`;
const offSql = (r) => (r.constraint ? `alter table public.${r.table} drop constraint ${r.name}` : `drop index public.${r.name}`);
/** Rows that share their values with another one. An empty value never counts as the same. */
const breakersSql = (r) => `
  select id::text as id from (
    select id, count(*) over (partition by ${r.columns.join(', ')}) as same from public.${r.table}
    where ${[...r.columns.map((c) => `${c} is not null`), ...(r.where ? [r.where] : [])].join(' and ')}) t
  where same > 1 order by id`;

async function state(client) {
  const rules = [];
  for (const rule of RULES) {
    const { rows: [named] } = await client.query(NAMED_SQL, [`public.${rule.name}`]);
    const on = Boolean(named && named.works && named.definition === asKept(rule) && named.constraint === Boolean(rule.constraint));
    const other = !named || on ? null : `${named.definition || 'not an index'}${named.definition && !named.works ? ', not valid' : ''}`;
    const { rows } = on ? { rows: [] } : await client.query(breakersSql(rule));
    rules.push({ rule, on, other, ids: rows.map((r) => r.id) });
  }
  return rules;
}

/**
 * Links that are not checked against the rows already there, and the rows that point at nothing.
 * `links`: look for those of another database, such as the old side, which has fewer of its own.
 */
async function lostLinks(client, links = null) {
  const lost = [];
  for (const l of links || await uncheckedLinks(client)) {
    const { rows } = await client.query(`select t.id::text as id from public."${l.table}" t
      where t."${l.column}" is not null and not exists (select 1 from public."${l.target}" p where p."${l.key}" = t."${l.column}") order by 1`);
    if (rows.length) lost.push({ ...l, ids: rows.map((r) => r.id) });
  }
  return lost;
}
const uncheckedLinks = async (client) => (await client.query(`
    select c.relname as "table", a.attname as "column", f.relname as target, b.attname as key
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class f on f.oid = k.confrelid
      join pg_attribute a on a.attrelid = c.oid and a.attnum = k.conkey[1]
      join pg_attribute b on b.attrelid = f.oid and b.attnum = k.confkey[1]
    where k.contype = 'f' and not k.convalidated and k.connamespace = 'public'::regnamespace and cardinality(k.conkey) = 1
    order by 1, 2`)).rows;

const some = (ids) => (ids.length > 100 ? `${ids.slice(0, 100).join(', ')} and ${ids.length - 100} more` : ids.join(', '));

async function run(options) {
  const { argv, out } = options;
  const turn = ['--on', '--off'].filter((f) => argv.includes(f));
  if (turn.length > 1) { out('Say --on or --off, not both.'); return 1; }
  return runCommand({ ...options, name: 'rules', flags: ['--on', '--off'] }, (client) => whole(client, async () => {
    if (!(await isUpgraded(client))) {
      out("Refusing: this database did not start as production's structure; its rules are always on. Nothing was changed.");
      return 1;
    }
    // Nobody may add a row that breaks a rule between the count and the switch.
    if (turn.length) await client.query(`lock table ${[...new Set(RULES.map((r) => `public.${r.table}`))].join(', ')} in share row exclusive mode`);
    const rules = await state(client);
    const broken = rules.filter((r) => r.ids.length);
    const others = rules.filter((r) => r.other);
    others.forEach(({ rule, other }) => out(`WRONG  ${rule.name} is not the rule it should be: ${other}. It should be: ${asKept(rule)}`));
    if (turn.length && others.length) {
      out(`Refusing: something else has the name of ${others.length} rule(s). Remove it, then run this again. Nothing was changed.`);
      return 1;
    }
    if (turn[0] === '--off') {
      const on = rules.filter((r) => r.on);
      for (const { rule } of on) await client.query(offSql(rule));
      out(on.length ? `Off: ${on.map((r) => r.rule.name).join(', ')}.` : 'All were off already. Nothing was changed.');
      return 0;
    }
    for (const { rule, on, ids } of rules) {
      out(`${on ? 'on ' : 'off'}  ${rule.name} (${rule.says})${on ? '' : `: ${ids.length} row(s) break it${ids.length ? `, ${rule.table} ${some(ids)}` : ''}`}`);
    }
    for (const l of await lostLinks(client)) {
      out(`for staff: ${l.ids.length} row(s) in ${l.table} point at a deleted record (${l.column}): ${some(l.ids)}`);
    }
    if (!turn.length) return broken.length || others.length ? 1 : 0;
    if (broken.length) {
      out(`Refusing: ${broken.length} rule(s) are broken by the rows above. Correct them, then run --on again. Nothing was changed.`);
      return 1;
    }
    const off = rules.filter((r) => !r.on);
    for (const { rule } of off) await client.query(onSql(rule));
    // The category 0027 adds, which 0067 took out so that only production's own were copied.
    // The tables may still be closed to everyone but the copy (0077). This is the owner's own row.
    await client.query("select set_config('koott.allow_write', 'on', true)");
    const { rowCount: added } = await client.query("insert into public.expense_categories (name, is_active) values ($1, true) on conflict (name) do nothing", [FEES]);
    if (added) out(`Added the expense category ${FEES}, which was missing.`);
    out(off.length ? `On: ${off.map((r) => r.rule.name).join(', ')}.` : 'All were on already. Nothing was changed.');
    return 0;
  }));
}

module.exports = { run, state, lostLinks, uncheckedLinks, RULES, FEES };

if (require.main === module) start(run);
