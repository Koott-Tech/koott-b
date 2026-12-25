/**
 * How the copy is, read from both sides (story 2.1, criteria 6 and 7). It only reads. For the old
 * side the copy's own login is enough.
 *
 *   look({ old, fresh, log })   { state, words, held, … }; old or fresh is null when unreachable
 *
 * Why it stopped is found without the server's log (stuck.js). COPY_LOG, where one can be read, is asked
 * only when that finds nothing.
 *
 * state   none       no copy: neither side has anything of it
 *         loading    the first load goes on
 *         healthy    everything the old side had when the look began has arrived
 *         behind     changes are still on their way, and it moves or has only just begun to wait
 *         clash      it stopped at a row; `trouble` says where
 *         stopped    switched off by copy.js stop, or it cannot go on and nothing says why; `at` says where
 *         apart      one side is not there, or they do not reach each other
 *         lost       the old side threw waiting changes away. Only copy.js again helps
 *         partly     something of the copy is left on one side: copy.js remove
 */
const { NAME, TABLES, PRODUCTION_COLUMNS, PRODUCTION_TABLES, pause } = require('./sides');
const { readLog, troubles, rowOf, inTheWay } = require('./clash');
const { transactionAt, lsnNumber } = require('./changes');
const { findOut } = require('./stuck');
const { gate } = require('./writes');
const { unrepaired } = require('./notes');

const OLD_SQL = `select
  (select to_jsonb(s) from (select active, wal_status, invalidation_reason, restart_lsn::text, confirmed_flush_lsn::text as confirmed, safe_wal_size,
     pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint as held from pg_replication_slots where slot_name = '${NAME}') s) as slot,
  (select count(*)::int from pg_publication where pubname = '${NAME}') as publication,
  (select count(*)::int from pg_roles where rolname = '${NAME}') as login,
  (select setting::bigint * 1024 * 1024 from pg_settings where name = 'max_slot_wal_keep_size') as keep,
  pg_current_wal_lsn()::text as now`;
const NEW_SQL = `select s.oid::int as oid, s.subenabled as on, s.subslotname as slot, s.subskiplsn::text as skip,
  (select count(*)::int from pg_subscription_rel r where r.srsubid = s.oid) as tables,
  (select coalesce(array_agg(c.relname::text order by c.relname), '{}') from pg_subscription_rel r join pg_class c on c.oid = r.srrelid where r.srsubid = s.oid and r.srsubstate <> 'r') as loading,
  (select coalesce(bool_or(w.pid is not null), false) from pg_stat_subscription w where w.subid = s.oid and w.relid is null) as working,
  (select apply_error_count + sync_error_count from pg_stat_subscription_stats t where t.subid = s.oid)::int as errors
  from pg_subscription s where s.subname = '${NAME}' and s.subdbid = (select oid from pg_database where datname = current_database())`;

const readOld = async (old) => (await old.query(OLD_SQL)).rows[0];
const readNew = async (fresh) => (await fresh.query(NEW_SQL)).rows[0] || null;

/** What the old side has that the copy does not send, or that will stop it: tables and columns. */
async function news(old, fresh) {
  const read = async (client) => (await client.query(`select c.relname::text as t, array_agg(a.attname::text order by a.attnum) as columns
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') group by 1 order by 1`)).rows;
  const here = await read(old);
  const there = fresh ? new Map((await read(fresh)).map((r) => [r.t, r.columns])) : null;
  return {
    tables: here.map((r) => r.t).filter((t) => !PRODUCTION_TABLES.includes(t)),
    gone: TABLES.filter((t) => !here.some((r) => r.t === t)),
    goneColumns: here.filter((r) => TABLES.includes(r.t)).flatMap((r) => PRODUCTION_COLUMNS[r.t].filter((c) => !r.columns.includes(c)).map((c) => `${r.t}.${c}`)),
    columns: here.filter((r) => TABLES.includes(r.t)).flatMap((r) => r.columns.filter((c) => !(there ? there.get(r.t) || [] : PRODUCTION_COLUMNS[r.t]).includes(c)).map((c) => `${r.t}.${c}`)),
  };
}

/** The trouble in the log that still stands, with the row it is about; or null. `at`: where the copy stands, when that is known. */
async function standing({ old, fresh, log, slot, loading, at }) {
  const all = troubles(readLog(log));
  // It still stands when the slot has not passed it, or the table's first load is not done.
  const found = all.filter((t) => !at || !t.lsn || lsnNumber(t.lsn) === lsnNumber(at.lsn)).filter((t) => (t.lsn ? slot?.confirmed && lsnNumber(slot.confirmed) <= lsnNumber(t.lsn) : t.first ? loading.includes(t.table) : true)).at(-1);
  if (!found) return null;
  const { key, ...trouble } = found;
  if (found.table && old && !['away', 'login', 'lost'].includes(found.kind)) {
    const transaction = found.lsn ? await transactionAt(old, found.lsn) : null;
    trouble.id = await rowOf(found, transaction, old);
    trouble.others = transaction ? transaction.changes.length - 1 : 0;
    if (found.kind === 'rule' && fresh) {
      trouble.inTheWay = await inTheWay(found, fresh);
      const { rows: [index] } = await fresh.query("select indisprimary as yes from pg_index where indexrelid = to_regclass('public.' || quote_ident($1))", [found.rule]);
      trouble.sameId = Boolean(index?.yes);
    }
  }
  return trouble;
}

/**
 * @param {number} waitMs  how long changes may be on their way before they count as behind. Postgres
 *                         tries again every 5 seconds and reports every 10, so not less than 12000
 */
async function look({ old, fresh, log, waitMs = 13000, stepMs = 500 }) {
  const first = { old: old && await readOld(old), fresh: fresh && await readNew(fresh) };
  const slot = first.old?.slot;
  const report = {
    held: slot?.held === undefined || slot?.held === null ? null : Number(slot.held), keep: first.old?.keep === undefined || first.old?.keep === null || Number(first.old.keep) < 0 ? null : Number(first.old.keep),
    loading: first.fresh?.loading || [], errors: first.fresh?.errors || 0, on: first.fresh?.on ?? null,
    news: old ? await news(old, fresh) : null, gate: fresh ? await gate(fresh) : null, unrepaired: fresh ? await unrepaired(fresh) : [],
  };
  const is = (state, more = {}) => ({ state, ...report, ...more });
  if (slot && (slot.wal_status === 'lost' || slot.invalidation_reason)) return is('lost');
  if (old && fresh && first.fresh && !slot) return is('lost', { noSlot: true });
  if (!old || !fresh) return is('apart', { missing: old ? 'new' : 'old' });
  if (!first.fresh) return is(slot || first.old.publication || first.old.login ? 'partly' : 'none');
  if (!first.fresh.on) return is('stopped', { byHand: true });

  const target = lsnNumber(first.old.now);
  let now = first;
  let working = 0;
  let looks = 0;
  let failing = false;
  for (const end = Date.now() + waitMs; ;) {
    if (!now.fresh.loading.length && now.old.slot?.confirmed && lsnNumber(now.old.slot.confirmed) >= target) return is('healthy', { loading: [] });
    looks += 1;
    if (now.old.slot?.active || now.fresh.working) working += 1;
    if (now.fresh.loading.length && !now.fresh.errors) return is('loading');
    if (Date.now() > end) break;
    await pause(stepMs);
    const errors = now.fresh.errors;
    now = { old: await readOld(old), fresh: await readNew(fresh) };
    if (now.fresh?.errors > errors) failing = true;
    if (!now.fresh || !now.fresh.on || !now.old.slot) return look({ old, fresh, log, waitMs, stepMs });
  }
  report.loading = now.fresh.loading;
  report.held = Number(now.old.slot.held);
  // Without one error there is nothing it could have stopped at.
  let found = { at: null, trouble: null };
  let why = null;
  try {
    if (now.fresh.errors) found = await findOut({ old, fresh });
  } catch (err) { why = { kind: 'unread', why: err }; }
  if (found.trouble) return is('clash', { trouble: found.trouble });
  if (log) {
    try { why = await standing({ old, fresh, log, slot: now.old.slot, loading: now.fresh.loading, at: found.at }) || why; } catch (err) { why ||= { kind: 'unread', why: err }; }
  }
  if (why?.kind === 'lost') return is('lost');
  if (why && !['away', 'login', 'unread'].includes(why.kind)) return is('clash', { trouble: why });
  // Working all the time and no new error: it is only slow.
  if (!failing && working >= looks * 0.8) return is(now.fresh.loading.length ? 'loading' : 'behind');
  if (why?.kind === 'away' || why?.kind === 'login') return is('apart', { trouble: why });
  // Never there, and no error either: it does not even get to the old side.
  if (!why && !failing) return is('apart', { trouble: { kind: 'away', unsure: true } });
  return is('stopped', { trouble: why, at: found.at });
}

module.exports = { look, news, readOld, readNew, unrepaired };
