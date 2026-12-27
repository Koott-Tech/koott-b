/**
 * Who may write in the tables the copy fills (story 2.1, criterion 8).
 *
 *   gate(fresh)           { on, off }: tables that refuse writes, and tables that do not
 *   close(fresh)          only the copy writes. start does this before the first row
 *   open({ old, fresh })  everyone may again, when mayOpen.js lets them. `old` is null only when that side
 *                         cannot be reached
 *   quietly(fresh, table, work)   the copy's own commands write here (repair.js, fillIn.js)
 *
 * The trigger is migration 0077's. All of them are turned in one transaction, which first waits
 * for every write that is going on.
 */
const { BACK, TABLES, Say, q, pause } = require('./sides');
const rules = require('../production-upgrade/rules');
const { mayOpen, sinceReturn, isSilent } = require('./mayOpen');
const { noted, note, oldWas, forget, hasNotes, opening, noteOpening, unrepaired } = require('./notes');

const GATE = 'copy_refuses_writes';

async function gate(fresh) {
  const { rows } = await fresh.query(`select c.relname as t, t.tgenabled = 'O' as on from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where t.tgname = $1 and not t.tgisinternal and c.relnamespace = 'public'::regnamespace and c.relname = any($2)`, [GATE, TABLES]);
  const on = rows.filter((r) => r.on).map((r) => r.t);
  return { on, off: TABLES.filter((t) => !on.includes(t)), missing: TABLES.filter((t) => !rows.some((r) => r.t === t)) };
}

/** All of work or none of it. It waits at most 5 seconds for a table, and tries three times. */
async function inOne(client, work, { tries = 3 } = {}) {
  for (let i = 1; ; i += 1) {
    await client.query('begin');
    try {
      await client.query("set local lock_timeout = '5s'");
      const answer = await work();
      await client.query('commit');
      return answer;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      if (!['55P03', '40P01'].includes(err.code) || i >= tries) throw err;
      await pause(1000);
    }
  }
}

const turn = async (client, tables, how) => { for (const t of tables) await client.query(`alter table public.${q(t)} ${how} trigger ${GATE}`); };

async function close(fresh, alsoWhenClosed = async () => {}) {
  return inOne(fresh, async () => {
    const { missing } = await gate(fresh);
    if (missing.length) throw new Say(`migration 0077 has not run here: ${missing[0]} has no trigger ${GATE}. Run scripts/migrate.js`);
    await fresh.query(`lock table ${TABLES.map((t) => `public.${q(t)}`).join(', ')} in share row exclusive mode`);
    const { off } = await gate(fresh);
    await turn(fresh, off, 'enable');
    await alsoWhenClosed();
    return off.length;
  });
}

/** A number counter that is behind the numbers already used would give one out twice. */
async function counters(fresh) {
  const { rows } = await fresh.query(`select s.oid::regclass::text as seq, c.relname as t, a.attname as col
    from pg_class s join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.deptype in ('a', 'i')
      join pg_class c on c.oid = d.refobjid join pg_attribute a on a.attrelid = c.oid and a.attnum = d.refobjsubid
    where s.relkind = 'S' and c.relnamespace = 'public'::regnamespace order by 1`);
  const moved = [];
  for (const { seq, t, col } of rows) {
    const { rows: [n] } = await fresh.query(`select (select max(${q(col)}) from public.${q(t)})::bigint as top, last_value::bigint as last, is_called as used from ${seq}`);
    if (n.top !== null && (BigInt(n.top) > BigInt(n.last) || (n.top === n.last && !n.used))) {
      await fresh.query('select setval($1::regclass, $2, true)', [seq, n.top]);
      moved.push(t);
    }
  }
  return { counted: rows.length, moved };
}

/** Why the two sides do not count as equal since the copy was stopped, in words; [] when they do. */
async function notEqual(fresh) {
  const out = [];
  const { rows: [{ t: loading }] } = await fresh.query(`select coalesce(array_agg(c.relname::text order by 1), '{}') as t from pg_subscription s
    join pg_subscription_rel r on r.srsubid = s.oid join pg_class c on c.oid = r.srrelid
    where s.subname = 'koott_copy' and s.subdbid = (select oid from pg_database where datname = current_database()) and r.srsubstate <> 'r'`);
  const { stopped, compared } = await noted(fresh);
  const unfinished = [...new Set([...loading, ...(stopped?.unfinished || [])])];
  if (unfinished.length) out.push(`${unfinished.length} table(s) were never fully loaded: ${unfinished.join(', ')}. Let the first load finish (copy.js resume), or copy.js again`);
  const waiting = await unrepaired(fresh);
  if (waiting.length) out.push(`${waiting.length} skipped row(s) are not repaired, such as ${waiting[0].table} ${waiting[0].id}: copy.js repair`);
  if (!stopped) out.push('the copy was not stopped with copy.js stop, so nobody knows since when nothing arrives');
  if (!compared) out.push('the two sides were not compared to the end: copy.js compare');
  else if (stopped && compared.at < stopped.at) out.push('the last comparison was before the copy was stopped: copy.js compare');
  else if (!compared.equal) out.push('the last comparison did not say match: repair what it names, then copy.js compare');
  return out;
}
/** Why the site may not have these tables yet, in words; [] when it may. */
const notReady = async (fresh) => [...await notEqual(fresh), ...await rulesOff(fresh)];
async function rulesOff(fresh) {
  const off = (await rules.state(fresh)).filter((r) => !r.on).map((r) => r.rule.says);
  return off.length ? [`${off.length} rule(s) are still off, such as "${off[0]}": scripts/production-upgrade/rules.js --on`] : [];
}

/**
 * Whether anything came on the old side since it was compared, such as a payment reported late: it would be missing
 * here for good. [] when not. Looked at last, when it is known whether that side is closed, right before the opening.
 */
async function cameSince({ old, fresh }) {
  const { notArrived, listed } = require('./waiting');
  const out = [];
  const { rows, unknown } = await notArrived({ old, fresh });
  if (rows?.length) out.push(`${rows.length} row(s) of the old side changed after the copy was stopped and are not here: ${listed(rows)}. When the old side is closed: copy.js resume, wait for HEALTHY, stop, compare`);
  if (rows) return out;
  // The slot does not say, so nothing else than looking at every row tells.
  const { equal } = await require('./compare').compare({ old, fresh });
  return equal ? out : [...out, `${unknown}, and the two sides are not equal: copy.js compare names the rows, copy.js again starts over`];
}

/**
 * Whether the way back is ready: 'none' when no point was marked for it (back.js mark), 'running', or 'waiting'
 * when it is marked and nothing carries the changes. Whoever carries them reads the slot, so that tells.
 */
async function wayBack(fresh, ms = 15000) {
  if (!(await noted(fresh)).back_marked) return 'none';
  for (const end = Date.now() + ms; ; await pause(500)) {
    const { rows: [is] } = await fresh.query('select active from pg_replication_slots where slot_name = $1', [BACK]);
    if (is?.active) return 'running';
    if (Date.now() > end) return 'waiting';
  }
}

/** What mayOpen.js needs to know of the old side: closed first, then compared with what it was, so that nothing comes between. */
async function ofOldSide({ old, fresh, returned, tell }) {
  if (!old) return { writes: null, whole: null, same: null };
  const writes = await require('./waiting').takesWrites(old, tell, fresh);
  const whole = await require('./look').wholeOf(old);
  const same = returned?.old_was ? oldWas(returned).includes(whole) : null;
  const rows = same === false ? (await require('./backSides').notSame({ old, fresh })).filter((r) => r.how !== 'missing on the old side') : [];
  return { writes, whole, same, ...(same === false && { there: { rows, why: 'took' } }) };
}

/**
 * After a way back ended here (back.js end --going-back): did the old system take a write since? null: nothing, and it is
 * closed. Else why this database may not go on, in words, or { unknown: why } when nothing can tell.
 */
async function tookSinceEnd({ old, fresh }, tell) {
  const { returned } = await noted(fresh);
  if (!returned) return { unknown: 'no way back ended here' };
  const stop = sinceReturn({ returned, old: old ? 'here' : 'silent', ...await ofOldSide({ old, fresh, returned, tell }) });
  if (!stop) return null;
  return stop.kind === 'unknown' ? { unknown: stop.why } : `${stop.why}${stop.kind === 'writes' ? `. ${stop.next}` : ''}`;
}

/**
 * Gives the tables to the site when mayOpen.js lets it. `word`: 'gone' or 'destroyed' when the old side is not there,
 * with `by` and `seen`; `fault`: how the connection to it failed. `lookedAt`: so many rows that may be the old
 * system's were looked at by a person.
 */
async function open({ old, fresh, fault = null, word = null, by, seen, lookedAt = null, feedMs, tell = () => {} }) {
  return inOne(fresh, async () => {
    const { rows: [copy] } = await fresh.query("select subenabled as on from pg_subscription where subname = 'koott_copy' and subdbid = (select oid from pg_database where datname = current_database())");
    if (copy?.on) throw new Say('the copy is running. Two would then write in the same tables. Stop it first: copy.js stop');
    const { on } = await gate(fresh);
    if (!on.length) return { opened: 0, says: [] };
    // Closed for a while after the switch: the site has written here since, so neither the comparison
    // nor the old side says anything about these rows any more. They go back to it as they are.
    const before = await opening(fresh);
    const { returned = null, old_side: left } = await noted(fresh);
    const missing = before ? await rulesOff(fresh) : await notReady(fresh);
    const { whole, ...side } = await ofOldSide({ old, fresh, returned, tell });
    if (!before && !missing.length && old) missing.push(...await cameSince({ old, fresh }));
    const feed = await wayBack(fresh, before && !returned ? 0 : feedMs);
    // The last word: the rows themselves, whatever the notes say.
    if (before && !returned && old) side.there = await require('./onlyThere').lookAtRows({ old, fresh, feed, was: left?.was, left: left?.left, unseen: left?.unseen, openedAt: before.at, ms: feedMs });
    const notes = await hasNotes(fresh);
    const { refuse, says, noWayBack } = mayOpen({ first: !before, notes, lookedAt, returned, old: old ? 'here' : fault && !isSilent(fault) ? 'answers' : 'silent', ...side, feed, word, by, seen, missing });
    if (refuse) throw new Say(refuse);
    const numbers = await counters(fresh);
    await turn(fresh, on, 'disable');
    if (notes) { // production_upgrade may be gone
      if (word && !old) await note(fresh, `old_side_${word}`, { by, seen });
      if (side.there?.why) await note(fresh, 'old_side_looked_at', { by, rows: side.there.rows.length });
      await forget(fresh, 'returned'); // answered. The next way back asks anew
      // With a feed the rows themselves are compared. Without one an earlier note stays until there is a better one.
      if (feed !== 'none') await forget(fresh, 'old_side');
      // Without a feed nothing goes there from here on. So when it is another one later, the old system wrote.
      if (feed === 'none' && old && !side.writes) await note(fresh, 'old_side', { was: whole });
    }
    await noteOpening(fresh); // from here on the rows are koott-b's own (0081)
    return { opened: on.length, before, feed, says, noWayBack, ...numbers };
  });
}

/**
 * Writes in one copied table and sets nothing off: no trigger of the table runs, and no link to or
 * from it is followed, as when the copy writes. All of it is put back as it was in the same
 * transaction, so nobody else ever sees it off. For the owner of the tables; no superuser needed.
 *
 * @param {object} more  links: also for rows that point at a deleted record, which the old side has. The links
 *   that are not checked for rows already there are taken off. A checked one stays: put on again it would
 *   look at every row, and one row that is still to be repaired would then refuse the repair of all others.
 *   So whoever deletes looks first whether other rows belong to it by such a link (repair.js, removeRow)
 */
async function quietly(fresh, table, work, { links = false } = {}) {
  const at = `public.${q(table)}`;
  return inOne(fresh, async () => {
    await fresh.query(`lock table ${at} in ${links ? 'access exclusive' : 'share row exclusive'} mode`);
    const { rows: tied } = links ? await fresh.query(`select conrelid::regclass::text as t, conname as name, pg_get_constraintdef(oid) as is
      from pg_constraint where contype = 'f' and not convalidated and (conrelid = $1::regclass or confrelid = $1::regclass) order by 1, 2`, [at]) : { rows: [] };
    return withoutTriggers(fresh, [at], async () => {
      for (const l of tied) await fresh.query(`alter table ${l.t} drop constraint ${q(l.name)}`);
      const answer = await work();
      for (const l of tied) await fresh.query(`alter table ${l.t} add constraint ${q(l.name)} ${l.is}`);
      return answer;
    });
  });
}
/** Inside a transaction: no trigger of these tables runs. Each is named as Postgres writes it. */
async function withoutTriggers(fresh, tables, work) {
  const off = [];
  for (const t of tables) {
    const { rows } = await fresh.query("select tgname as name from pg_trigger where tgrelid = $1::regclass and not tgisinternal and tgenabled = 'O'", [t]);
    for (const { name } of rows) { await fresh.query(`alter table ${t} disable trigger ${q(name)}`); off.push([t, name]); }
  }
  const answer = await work();
  for (const [t, name] of off) await fresh.query(`alter table ${t} enable trigger ${q(name)}`);
  return answer;
}

module.exports = { GATE, gate, close, open, tookSinceEnd, inOne, quietly, withoutTriggers, notEqual, wayBack };
