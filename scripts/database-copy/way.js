/**
 * Which side leads, and whether the other one has passed a point (story 2.2). The comparison asks
 * only this, so it does not care which way the copy goes: story 2.3 hands in its own.
 *
 *   wayOf({ from, to, leads, name, waits, passMs, there })
 *       from, to   connections: the database that is written to, and the one the copy fills
 *       leads      'old' or 'new': which of the two `from` is
 *       name       of the slot in `from` and of the subscription in `to`
 *       waits      () → { rows: [{ table, id }] } or { unknown: why }: what still waits in a copy that was
 *                  stopped. waiting.js, notArrived, for the copy of story 2.1
 *       there      () → { on } or null: whether something carries the rows, when that is no subscription in `to`
 *       passMs     how long the copy may need to get past a point before nobody waits any longer
 *
 *   way.leads
 *   way.kind()          'running'; 'stopped' by hand; 'none': nothing of a copy on either side. Otherwise
 *                       it throws why nothing can be compared
 *   way.point()         a place in the list of changes that has every change a reader could have seen
 *   way.passed(point)   returns when `to` has every change up to it, or throws why it has not
 *   way.waits()
 *
 *   still(leads)        for two sides between which nothing travels any more, such as after open
 */
const { NAME, Say, pause } = require('./sides');
const { lsnNumber } = require('./changes');

const PAGE = 8192n;
/**
 * Where the last change ends. The place where the next one would be written, not the place written to
 * disk so far: a commit that does not wait for the disk is seen by others before it is there. At the
 * begin of a page the two differ by the page's own head only, and nothing ever ends in there.
 */
function endOf({ inserted, written }) {
  const [next, disk] = [lsnNumber(inserted), lsnNumber(written)];
  return [24n, 40n].includes(next % PAGE) && next - disk === next % PAGE ? disk : next;
}

function wayOf({ from, to, leads = 'old', name = NAME, waits = null, passMs = 120000, stepMs = 100, there = null }) {
  const other = leads === 'old' ? 'new' : 'old';
  const look = async () => {
    const { rows: [slot] } = await from.query('select confirmed_flush_lsn::text as confirmed, wal_status, invalidation_reason from pg_replication_slots where slot_name = $1', [name]);
    const copy = there ? await there() : (await to.query(`select s.subenabled as on, (select count(*)::int from pg_subscription_rel r where r.srsubid = s.oid and r.srsubstate <> 'r') as loading
      from pg_subscription s where s.subname = $1 and s.subdbid = (select oid from pg_database where datname = current_database())`, [name])).rows[0];
    if (!slot && !copy) return { kind: 'none' };
    if (!slot || slot.wal_status === 'lost' || slot.invalidation_reason) throw new Say('the copy is lost: changes are missing that can never arrive. copy.js status');
    if (!copy) throw new Say('only a part of the copy is there. copy.js status');
    if (copy.loading) throw new Say(`the first load is not done: ${copy.loading} table(s) are still on their way`);
    return { kind: copy.on ? 'running' : 'stopped', confirmed: slot.confirmed };
  };
  return {
    leads,
    waits: waits || (async () => ({ unknown: 'nobody said how to find what waits' })),
    kind: async () => (await look()).kind,
    point: async () => endOf((await from.query('select pg_current_wal_insert_lsn()::text as inserted, pg_current_wal_lsn()::text as written')).rows[0]),
    async passed(point) {
      for (const end = Date.now() + passMs; ; await pause(stepMs)) {
        const now = await look();
        if (now.kind !== 'running') throw new Say('the copy was stopped while the two were compared');
        if (now.confirmed && lsnNumber(now.confirmed) >= point) return;
        if (Date.now() > end) throw new Say(`the copy has stopped, or is too far behind: after ${Math.round(passMs / 1000)} seconds the ${other} side did not have what the ${leads} side had when the look began. copy.js status`);
      }
    },
  };
}

const still = (leads = 'old') => ({ leads, kind: async () => 'none', waits: async () => ({ rows: [] }) });

module.exports = { wayOf, still, endOf };
