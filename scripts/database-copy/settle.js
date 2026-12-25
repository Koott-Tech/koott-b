/**
 * Rows that were not the same at the first reading, looked at again until each is known to be the
 * same, a real difference, or a row that changes all the time (story 2.2, criterion 3).
 *
 *   settle({ leader, follower, way, kind, plan, suspects })
 *       leader, follower   { client, types, onEnd }: the side that is written to, and the one the copy fills
 *       plan               { table: [column] }
 *       suspects           [{ table, id }]
 *     → { found, same, restless }
 *       found      [{ table, id, absent, columns, pair, pairs }]: real. absent: 'leader' or 'follower', the side
 *                  that lacks the row; otherwise `columns` are the ones that differ
 *       same       Map: 'table id' → pair, for the rows that are the same
 *       restless   [{ table, id }]: changed at every look, so nobody can say
 *       `pair` and `pairs` are fingerprints, for accepted.js. Never to be printed
 *
 * One round: look at the row where it is written to; fix a point after that; wait until the copy has
 * passed it; read the other side; look again where it is written to.
 *   - The other side has what one of the two looks saw: the same.
 *   - The row is the same version in both looks: nothing was on its way, so what differs is real.
 *   - The row was changed meanwhile: another round. Postgres sends a changed row whole, and that puts an
 *     ordinary difference right by itself. What stays wrong all the same is known at once: a row that is
 *     missing on the other side (seen twice), and a long value that lies outside the row and was not
 *     touched, which Postgres does not send again.
 */
const { reading, rowsOf, unreadable, AT_ONCE } = require('./look');
const { pause } = require('./sides');

const ROUNDS = 8;
const keyOf = ({ table, id }) => `${table} ${id}`;

function* chunks(rows) {
  const by = new Map();
  for (const { table, id } of rows) { if (!by.has(table)) by.set(table, []); by.get(table).push(id); }
  for (const [table, ids] of by) for (let i = 0; i < ids.length; i += AT_ONCE) yield [table, ids.slice(i, i + AT_ONCE)];
}

/** What is known of one row after a round: { same } | { real } | { again }. */
function judge({ first, last, there, columns, missed }) {
  if ((last?.f === there?.f) || (first && there && first.f === there.f)) return { same: true, pair: [there?.f ?? '-', there?.f ?? '-'] };
  const pair = [last?.f ?? '-', there?.f ?? '-'];
  const quiet = first?.x === last?.x; // also when it was in neither look
  if (!last || !there) {
    const absent = there ? 'leader' : 'follower';
    if (quiet || (first && last && missed)) return { real: { absent, columns: [], pair, pairs: {} } };
    return { again: true, missed: Boolean(first && last) };
  }
  const real = columns.map((c, i) => [c, i]).filter(([, i]) => last.c[i] !== there.c[i] && (quiet || (first?.toast[i] && first.toast[i] === last.toast[i])));
  if (!real.length) return { again: true, missed: false };
  return { real: { absent: null, columns: real.map(([c]) => c), pair, pairs: Object.fromEntries(real.map(([c, i]) => [c, [last.c[i], there.c[i]]])) } };
}

async function settle({ leader, follower, way, kind, plan, suspects, rounds = ROUNDS, pauseMs = 300 }) {
  const read = async (side, table, ids, each) => {
    try {
      return await reading(side.client, () => rowsOf(side.client, table, plan[table], { types: side.types.get(table), ids, each, side: side.name }), side.onEnd);
    } catch (err) { throw unreadable(err, table, side.name); }
  };
  const [found, same, missed] = [[], new Map(), new Set()];
  let left = suspects;
  for (let round = 1; left.length && round <= rounds; round += 1) {
    if (round > 1) await pause(pauseMs);
    const before = new Map();
    for (const [table, ids] of chunks(left)) before.set(table, new Map([...(before.get(table) || []), ...(await read(leader, table, ids, false))]));
    if (kind === 'running') await way.passed(await way.point());
    const next = [];
    for (const [table, ids] of chunks(left)) {
      const there = await read(follower, table, ids, true);
      const now = await read(leader, table, ids, true);
      for (const id of ids) {
        const key = keyOf({ table, id });
        const says = judge({ first: before.get(table).get(id), last: now.get(id), there: there.get(id), columns: plan[table], missed: missed.has(key) });
        if (says.same) same.set(key, says.pair);
        else if (says.real) found.push({ table, id, ...says.real });
        else { next.push({ table, id }); if (says.missed) missed.add(key); else missed.delete(key); }
      }
    }
    left = next;
  }
  return { found, same, restless: left };
}

module.exports = { settle, judge, keyOf, ROUNDS };
