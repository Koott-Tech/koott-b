/**
 * What the old side has and the new one never got (story 2.1): for copy.js open, before the site
 * writes in the copied tables, and for copy.js remove, before the only list of it is thrown away.
 *
 * and how long they have waited, for copy.js status.
 *
 *   takesWrites(old, tell, fresh) why the old side is not closed, in words, or null when it is
 *   warning({ old, s })          why the waiting changes are too many or too old, in words, or null
 *   behind({ old, s })           for how many seconds the new side has been behind, 0, or null: not known
 *   notArrived({ old, fresh })   { rows: [{ table, id }] }, or { unknown: why } when the slot cannot say
 *
 * The slot holds every change the new side has not confirmed. Some of those did arrive, so each row
 * they name is looked at on both sides, as compare does. Without the new side all of them count.
 */
const { TABLES, Say } = require('./sides');
const { readOld } = require('./state');
const { waitingUpTo } = require('./changes');
const { compare } = require('./compare');

const GB = 1024 ** 3;
/** From here on somebody is told: the live database's disk holds every change until the copy took it. */
const LIMIT = { bytes: GB, minutes: 60 };

/**
 * Closed means both locks: every new session is read-only, and nobody but the owner of the tables may write
 * there (oldSide.js, which also tries it). The first alone does not hold the old system's API. A transaction
 * from before can still be completed; what it wrote waits in the slot, where open and remove find it. These commands
 * never close it themselves: that is a change of the live database (scripts/switch/old-side.js prints the lines).
 * `tell`: is told how it was found out: tried, or only read. `fresh`: says whether a way back runs, for its sender's login.
 */
async function takesWrites(old, tell = () => {}, fresh = null) {
  const { why, how } = await require('./oldSide').stillOpen(old, fresh ? () => wayBackRuns(fresh) : undefined);
  tell(how);
  return why;
}

/** From back.js start to back.js end, also while it is stopped. */
const wayBackRuns = async (fresh) => Boolean((await require('./notes').noted(fresh)).back_started);

/**
 * How long the first change that did not arrive has waited, by the old side's own clock: { ms }, with
 * null when none waits; or null when the slot cannot be read just now. The slot is only looked at.
 */
async function firstWaits(old) {
  let first;
  try { [first] = await waitingUpTo(old, null, { tries: 12, most: 1 }); } catch (err) {
    if (err instanceof Say || err.code === '42704') return null; // in use all the time, or no publication
    throw err;
  }
  if (!first) return { ms: null };
  const { rows: [{ now }] } = await old.query('select extract(epoch from clock_timestamp()) * 1000 as now');
  return { ms: Number(now) - first.at };
}

/**
 * For how many seconds the new side has been behind the old one; 0 when everything has arrived. It comes
 * from the oldest change that waits, not from when the copy last moved: so it grows while the copy
 * stands still, and is 0 in a quiet night. Null, and no guess, when that cannot be known: a side is
 * away, the slot is lost, or in use because the copy is at work on it (state behind), the first load is not done; and after open, when nothing
 * is to arrive any more.
 */
async function behind({ old, s }) {
  if (!old || s.missing || s.opening || s.loading.length || ['none', 'partly', 'lost', 'loading'].includes(s.state)) return null;
  if (s.state === 'healthy') return 0;
  try {
    // warning() looked already, unless so much waits that it did not need to.
    if (s.waits === undefined) {
      await old.query("set statement_timeout = '30s'");
      try { s.waits = await firstWaits(old); } finally { await old.query('reset statement_timeout'); }
    }
  } catch { return null; }
  if (!s.waits) return null;
  return s.waits.ms === null ? 0 : Math.max(1, Math.floor(s.waits.ms / 1000));
}

async function warning({ old, s, limit = LIMIT }) {
  if (!old || s.held === null || ['healthy', 'none', 'lost'].includes(s.state)) return null;
  // A smaller limit of the server itself: a quarter of it, as 1 GB is of the 4 GB agreed.
  const most = Math.min(limit.bytes, s.keep ? s.keep / 4 : Infinity);
  if (s.held >= most) return { held: s.held, most };
  s.waits = await firstWaits(old); // null: what else status says stands
  if (!s.waits || s.waits.ms === null) return null;
  const minutes = Math.floor(s.waits.ms / 60000);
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

module.exports = { notArrived, takesWrites, wayBackRuns, warning, behind, listed };
