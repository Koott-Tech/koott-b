/**
 * What the old side has and the new one never got (story 2.1): for copy.js open, before the site
 * writes in the copied tables, and for copy.js remove, before the only list of it is thrown away.
 *
 * and how long they have waited, for copy.js status.
 *
 *   takesWrites(old)             why the old side is not closed, in words, or null when it is
 *   warning({ old, s })          why the waiting changes are too many or too old, in words, or null
 *   notArrived({ old, fresh })   { rows: [{ table, id }] }, or { unknown: why } when the slot cannot say
 *
 * The slot holds every change the new side has not confirmed. Some of those did arrive, so each row
 * they name is looked at on both sides, as compare does. Without the new side all of them count.
 */
const { NAME, TABLES, Say } = require('./sides');
const { readOld } = require('./state');
const { waitingUpTo } = require('./changes');
const { compare } = require('./compare');

const GB = 1024 ** 3;
/** From here on somebody is told: the live database's disk holds every change until the copy took it. */
const LIMIT = { bytes: GB, minutes: 60 };

/**
 * Closed means that every new session of the old database is read-only, whoever signs in, so that a
 * booking there fails instead of getting lost. A session that began before can still write; what it
 * writes waits in the slot, where open and remove find it. These commands never close it themselves:
 * that is a change of the live database (story 2.3).
 */
async function takesWrites(old) {
  const { rows: [is] } = await old.query(`select
    (select setting = 'on' and source in ('database', 'configuration file') from pg_settings where name = 'default_transaction_read_only') as closed,
    (select coalesce(array_agg(distinct r.rolname::text), '{}') from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
      where r.rolcanlogin and r.rolname <> $1 and s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
        and exists (select 1 from unnest(s.setconfig) c where c ~* '^default_transaction_read_only=(off|false|no|0)$')) as still`, [NAME]);
  if (!is.closed) return 'the old side still takes writes (default_transaction_read_only is not on for the whole database), so a booking there would be lost';
  return is.still.length ? `the old side still takes writes from the login(s) ${is.still.join(', ')}, so a booking there would be lost` : null;
}

async function warning({ old, s, limit = LIMIT }) {
  if (!old || s.held === null || ['healthy', 'none', 'lost'].includes(s.state)) return null;
  // A smaller limit of the server itself: a quarter of it, as 1 GB is of the 4 GB agreed.
  const most = Math.min(limit.bytes, s.keep ? s.keep / 4 : Infinity);
  if (s.held >= most) return { held: s.held, most };
  let first;
  try { [first] = await waitingUpTo(old, null, { tries: 12, most: 1 }); } catch (err) {
    if (err instanceof Say || err.code === '42704') return null; // in use all the time, or no publication: what else status says stands
    throw err;
  }
  if (!first) return null;
  const { rows: [{ now }] } = await old.query('select extract(epoch from clock_timestamp()) * 1000 as now');
  const minutes = Math.floor((Number(now) - first.at) / 60000);
  return minutes >= limit.minutes ? { minutes } : null;
}

async function notArrived({ old, fresh }) {
  const { slot, publication } = await readOld(old);
  if (!slot) return { unknown: 'the old side keeps no list of changes any more' };
  if (slot.wal_status === 'lost' || slot.invalidation_reason) return { unknown: 'the old side threw waiting changes away' };
  if (Number(slot.held) >= LIMIT.bytes) return { unknown: 'more than 1 GB of changes waits, too much to list' };
  if (!publication) return { unknown: 'the publication is gone, so the waiting changes cannot be read' };
  const named = new Map();
  for (const { changes } of await waitingUpTo(old, null)) for (const c of changes) named.set(c.table, (named.get(c.table) || new Set()).add(c.id));
  const rows = [];
  for (const [table, set] of named) {
    let ids = [...set];
    if (fresh && TABLES.includes(table)) {
      try {
        const { tables: [t] } = await compare({ old, fresh, tables: [table], ids: set.has('*') ? null : ids });
        ids = [...t.missing, ...t.differ, ...t.extra];
      } catch (err) {
        if (!(err instanceof Say)) throw err; // a table or column that is gone cannot be compared: all of them count
      }
    }
    ids.forEach((id) => rows.push({ table, id }));
  }
  return { rows };
}

const listed = (rows) => `${rows.slice(0, 100).map((r) => `${r.table} ${r.id === '*' ? '(every row)' : r.id}`).join(', ')}${rows.length > 100 ? ` and ${rows.length - 100} more` : ''}`;

module.exports = { notArrived, takesWrites, warning, listed };
