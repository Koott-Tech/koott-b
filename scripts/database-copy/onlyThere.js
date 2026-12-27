/**
 * What only the old side has, looked at in the rows themselves (story 2.3): for copy.js open, when the site was open here
 * before. Notes can be missing or wrong, such as when somebody went back without back.js end. Rows are not.
 *
 *   lookAtRows({ old, fresh, feed, was, left, unseen, openedAt })   { rows: [{ table, id, how }], why, blind }
 *       feed       the return feed: 'none', 'waiting' or 'running'
 *       was        the fingerprint the old side had when nothing of the new one went there any more, or null: not noted
 *       left       the rows that were not the same at that moment, and may be the old system's (back.js end)
 *       unseen     the feed ended, and nobody could say what the old side was then
 *       openedAt   when this side opened first (public.old_system_handover, which stays when the notes are dropped)
 *       why        null: nothing to look at. 'took': the old system wrote these, or some of them; 'behind': the feed has
 *                  not brought everything, so it is not known which of them are only on their way; 'passed': only rows
 *                  back.js skip passed over; 'left': the old side is what it was, and these were left behind then;
 *                  'unknown': it is not what it was; 'unseen'; 'untold': nobody noted what it was. The last three also
 *                  without a row: a password that was changed there, or a row that was taken away, is none
 *
 *       blind      a row the old system deleted cannot be told from one that is new here, so none is named
 *
 * With a feed that brought everything both sides are the same, so each other row is the old system's, also one that is
 * missing there: it was deleted. Without a feed the new side went on alone, and rows are different by right. Then the
 * old side must be what it was. When it is not, or nobody noted it, every row that is there and not the same is named:
 * most of the old system's updates leave a row's own times as they are, so those only say which come first. A row that
 * is only on the new side is then none of them: the new side lacks nothing by it.
 */
const { q, keyColumn, pause } = require('./sides');
const { typesOf, wholeOf } = require('./look');
const { lsnNumber } = require('./changes');
const { endOf } = require('./way');

/** Of these, the ones written there after `openedAt`, by their own times. One that has no time to go by counts too. */
async function writtenSince(old, rows, openedAt) {
  const out = [];
  for (const table of new Set(rows.map((r) => r.table))) {
    const its = rows.filter((r) => r.table === table);
    const types = await typesOf(old, table);
    const [made, changed] = ['created_at', 'updated_at'].map((c) => (/^timestamp/.test(types.get(c) || '') ? `${q(c)}::timestamptz` : null));
    const key = `${q(keyColumn(table))}::text`;
    const late = (times) => (times.filter(Boolean).length ? `coalesce(greatest(${times.filter(Boolean).join(', ')}) >= $2::timestamptz, true)` : 'true');
    const { rows: is } = await old.query(`select ${key} as id, ${late([made, changed])} as came, ${changed ? late([changed]) : 'true'} as changed from public.${q(table)} where ${key} = any($1)`, [its.map((r) => r.id), openedAt]);
    const by = new Map(is.map((r) => [r.id, r]));
    out.push(...its.filter((r) => by.get(r.id)?.[r.how === 'differs' ? 'changed' : 'came'] !== false));
  }
  return out;
}

const MISSING = 'missing on the old side';
const named = (r) => `${r.table} ${r.id}`;

async function lookAtRows({ old, fresh, feed, was = null, left = [], unseen = false, openedAt, ms = 15000 }) {
  const { notSame, refusedRows } = require('./backSides');
  const look = () => notSame({ old, fresh });
  if (feed === 'none') {
    const before = new Set(left.map(named));
    // Before the rows: what comes between the two is then one of them, or makes it another one the next time.
    const same = Boolean(was) && was === await wholeOf(old);
    if (same && !left.length) return { rows: [], why: null };
    const all = await look();
    if (same) {
      const still = all.filter((r) => before.has(named(r)));
      return { rows: still, why: still.length ? 'left' : null };
    }
    const rows = all.filter((r) => r.how !== MISSING || before.has(named(r)));
    const took = rows.length ? await writtenSince(old, rows, openedAt) : [];
    const why = took.length ? 'took' : unseen ? 'unseen' : was ? 'unknown' : rows.length ? 'untold' : null;
    return { rows: [...took, ...rows.filter((r) => !took.includes(r))], why, blind: true }; // the surest first
  }
  let rows = await look();
  if (!rows.length) return { rows, why: null };
  const { readNew } = require('./backSlot');
  const target = endOf(await readNew(fresh));
  for (const end = Date.now() + (feed === 'running' ? ms : 0); ; await pause(300)) {
    const { slot } = await readNew(fresh);
    if (slot?.confirmed && lsnNumber(slot.confirmed) >= target) break;
    if (Date.now() >= end) return { rows, why: 'behind' };
  }
  rows = await look();
  // One that was passed over is different by right, but the old system may have changed it since: nobody can tell.
  const passed = new Set((await refusedRows(fresh)).map(named));
  return { rows, why: !rows.length ? null : rows.every((r) => passed.has(named(r))) ? 'passed' : 'took' };
}

module.exports = { lookAtRows, writtenSince };
