/**
 * What `copy.js compare` says about the two databases: "match", "differ" or "could not compare"
 * (story 2.2). Never "match" when it does not know, and never a difference that is only a change
 * still on its way.
 *
 *   lookAtBoth({ old, fresh, table, way })   the facts, without a word printed or a note written
 *   answerOf(result)                         the answer and its exit code
 *   linesOf(result)                          what is said, by table, id and column: no value, no fingerprint
 *   compareCommand(ctx) / acceptCommand(ctx) / historyCommand(ctx)      the commands of copy.js
 *
 * The order: the structure of both sides against story 2.4's list (agreed.js); every row once, table
 * by table; what was not the same looked at again until it is settled (settle.js); then the rows a
 * person accepted (accepted.js) and those of skipped transactions.
 *
 * `way` (way.js) says which side leads and whether the other has passed a point. Without one it is the
 * copy of story 2.1, from the old side into the new. When the copy was stopped by hand, as before
 * open, what still waits on the old side is asked for, and a row that waits is not called a difference:
 * the answer is then "could not compare". After open nothing arrives any more, so every difference is one.
 *
 * Both sides are only read, in transactions that cannot write (look.js). What it notes on the new side
 * (the answer for open, the history) is written before and after, on its own.
 */
const { TABLES, PRODUCTION_COLUMNS, Say } = require('./sides');
const { reading, scan, totals, unreadable, why } = require('./look');
const { check, structureOf, leftOut } = require('./agreed');
const { settle, keyOf } = require('./settle');
const { wayOf, still } = require('./way');
const { oursOf } = require('./compare');
const { lostLinks, uncheckedLinks } = require('../production-upgrade/rules');
const accepted = require('./accepted');
const notes = require('./notes');
const runs = require('./history');

const EXIT = Object.freeze({ match: 0, differ: 1, 'could not compare': 2 });

async function wayFor({ old, fresh, way, passMs }) {
  if (way) return way({ old, fresh });
  if (await notes.opening(fresh)) return still('old');
  return wayOf({ from: old, to: fresh, leads: 'old', passMs, waits: () => reading(fresh, () => require('./waiting').notArrived({ old, fresh })) });
}

/** The rows that point at a deleted record on both sides: equal, and for staff to know. */
async function pointingAtNothing(old, fresh) {
  const links = (await reading(fresh, () => uncheckedLinks(fresh))).filter((l) => TABLES.includes(l.table) && TABLES.includes(l.target) && PRODUCTION_COLUMNS[l.table].includes(l.column));
  const [here, there] = [await reading(old, () => lostLinks(old, links)), await reading(fresh, () => lostLinks(fresh, links))];
  return there.flatMap((l) => {
    const same = new Set(here.find((x) => x.table === l.table && x.column === l.column)?.ids);
    const ids = l.ids.filter((id) => same.has(id));
    return ids.length ? [{ table: l.table, column: l.column, ids }] : [];
  });
}

/** Everything of the first reading that is not the same: a side at a time, a table at a time. */
async function firstReading({ leader, follower, plan }) {
  const [tables, suspects] = [[], []];
  for (const [table, columns] of Object.entries(plan)) {
    const read = {};
    for (const side of [leader, follower]) {
      const types = side.types.get(table);
      try {
        read[side.name] = await reading(side.client, async () => ({ rows: await scan(side.client, table, columns, { types, side: side.name }), amounts: await totals(side.client, table, columns, types) }), side.onEnd);
      } catch (err) { throw unreadable(err, table, side.name); }
    }
    const [a, b] = [read[leader.name].rows, read[follower.name].rows];
    for (const [id, f] of a) if (b.get(id) !== f) suspects.push({ table, id });
    for (const id of b.keys()) if (!a.has(id)) suspects.push({ table, id });
    const { old, new: fresh } = read;
    tables.push({ table, columns, rows: [old.rows.size, fresh.rows.size], amounts: old.amounts.map((x, i) => ({ column: x.column, totals: [x.total, fresh.amounts[i].total] })) });
  }
  return { tables, suspects };
}

/** Sides, plan and way for a table or for all of them; `reasons` when the structure is not the agreed one. */
async function prepare(ctx, table) {
  const { old, fresh } = ctx;
  await old.query('set default_transaction_read_only = on'); // of this session, for what runs outside a look
  const way = await wayFor(ctx);
  const kind = await way.kind();
  const longest = { old: 0, new: 0 };
  const sideOf = (client, name) => ({ client, name, onEnd: (ms) => { longest[name] = Math.max(longest[name], ms); } });
  const sides = { old: sideOf(old, 'old'), new: sideOf(fresh, 'new') };
  for (const s of Object.values(sides)) {
    try { s.types = await reading(s.client, () => structureOf(s.client)); } catch (err) { throw unreadable(err, 'the structure', s.name); }
  }
  const { reasons, columns: plan } = check({ old: sides.old.types, fresh: sides.new.types, tables: table ? [table] : TABLES });
  return { way, kind, longest, reasons, plan, leader: sides[way.leads], follower: sides[way.leads === 'old' ? 'new' : 'old'] };
}

/** settle(), in the words of old and new: { table, id, only: 'old' | 'new' | null, columns, pair, pairs }. */
async function settled(p, suspects, rounds) {
  const turned = (pair) => (p.way.leads === 'old' ? pair : [...pair].reverse());
  const { found, same, restless } = await settle({ ...p, suspects, rounds });
  return {
    restless,
    same: new Map([...same].map(([k, pair]) => [k, turned(pair)])),
    found: found.map(({ absent, pair, pairs, ...f }) => ({ ...f, only: absent ? { leader: p.follower.name, follower: p.leader.name }[absent] : null, pair: turned(pair), pairs: Object.fromEntries(Object.entries(pairs).map(([c, x]) => [c, turned(x)])) })),
  };
}

/** Which rows still wait in a copy that was stopped by hand. */
async function waitingIn(p) {
  if (p.kind !== 'stopped') return { rows: [] };
  return p.way.waits();
}

/** Splits what was found into accepted and not, and says which acceptances are void now. */
function sortOut({ found, same, restless }, standing, skipped) {
  const [accepts, ends, differences] = [[], [], []];
  const by = new Map(found.map((f) => [keyOf(f), f]));
  const undecided = new Set(restless.map(keyOf));
  const taken = new Map(); // 'table id' → accepted columns
  for (const one of standing) {
    const key = keyOf(one);
    if (undecided.has(key)) continue;
    const row = by.get(key);
    const pair = one.column === '*' ? row?.pair || same.get(key) : row?.pairs[one.column];
    // A whole row that is the same on both sides is only of interest while its transaction counts as skipped.
    const is = pair && accepted.holds(one, pair) && (row || skipped.has(key));
    if (!is) { ends.push([one, pair ? 'a value changed again' : 'the difference is gone']); continue; }
    accepts.push(one);
    taken.set(key, (taken.get(key) || new Set()).add(one.column));
  }
  for (const f of found) {
    const mine = taken.get(keyOf(f)) || new Set();
    if (mine.has('*')) continue;
    const columns = f.columns.filter((c) => !mine.has(c));
    if (f.only || columns.length) differences.push({ ...f, columns });
  }
  return { accepts, ends, differences };
}

async function lookAtBoth(ctx) {
  const { old, fresh, table = null, rounds } = ctx;
  const p = await prepare(ctx, table);
  const reasons = [...p.reasons];
  const { tables, suspects } = await firstReading(p);
  if (!table) {
    const forgotten = leftOut(tables);
    if (forgotten.length) reasons.push(`marked for copying and not compared: ${forgotten.join(', ')}`);
    if (!tables.some((t) => t.rows[p.way.leads === 'old' ? 0 : 1])) reasons.push(`the ${p.way.leads} side has not one row in any of these tables`);
  }

  const mine = (rows) => rows.filter((r) => p.plan[r.table] && r.id !== '*');
  const standing = mine(await accepted.standing(fresh, table));
  const skippedNow = async () => (await notes.unrepaired(fresh)).filter((r) => !table || r.table === table);
  const asked = new Set(suspects.map(keyOf));
  for (const r of standing) if (!asked.has(keyOf(r))) { asked.add(keyOf(r)); suspects.push({ table: r.table, id: r.id }); }
  if (!suspects.length && p.kind === 'running') await p.way.passed(await p.way.point());
  const judged = await settled(p, suspects, rounds);

  const extra = judged.found.filter((f) => f.only === 'new' && f.table === 'expense_categories').map((f) => f.id);
  const ours = extra.length ? await reading(fresh, () => oursOf(fresh, extra)) : [];
  judged.found = judged.found.filter((f) => !(f.table === 'expense_categories' && ours.includes(f.id)));

  const { rows: waits = [], unknown } = await waitingIn(p);
  if (unknown) reasons.push(`the copy is stopped, and what still waits is not known: ${unknown}`);
  const onWay = waits.filter((w) => !table || w.table === table);
  if (onWay.length) {
    reasons.push(`the copy is stopped, and ${onWay.length} changed row(s) of the ${p.way.leads} side still wait for it`);
    const waiting = new Set(onWay.map(keyOf));
    judged.found = judged.found.filter((f) => !waiting.has(keyOf(f)) && !waiting.has(`${f.table} *`));
  }
  if (judged.restless.length) reasons.push(`${judged.restless.length} row(s) changed at every look`);

  const allSkipped = await notes.skipped(fresh);
  const { accepts, ends, differences } = sortOut(judged, standing.filter((s) => !onWay.some((w) => keyOf(w) === keyOf(s))), new Set(allSkipped.map(keyOf)));
  return {
    tables, ours, onWay, again: suspects.length, restless: judged.restless, accepts, ends, differences, reasons, longest: p.longest, leads: p.way.leads, skipped: skippedNow,
    lost: table ? [] : await pointingAtNothing(old, fresh),
  };
}

const answerOf = (r) => (r.reasons.length ? 'could not compare' : r.differences.length || r.skipped.length ? 'differ' : 'match');

const MOST = 100;
const some = (all) => `${all.slice(0, MOST).join(', ')}${all.length > MOST ? ` and ${all.length - MOST} more` : ''}`;
const both = ([a, b]) => (a === b ? `${a} on both sides` : `${a} on the old side, ${b} on the new`);

/** What is not the same, by table, id and column: no value. Also kept in the history, for switch night. */
function namesOf(r) {
  const lines = [];
  const by = new Map();
  for (const d of r.differences) by.set(d.table, [...(by.get(d.table) || []), d]);
  for (const [table, rows] of [...by].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const ids = (which) => rows.filter(which).map((d) => `${d.id}${d.columns.length ? ` (${d.columns.join(', ')})` : ''}`).sort();
    const [missing, extra, differ] = [ids((d) => d.only === 'old'), ids((d) => d.only === 'new'), ids((d) => !d.only)];
    if (missing.length) lines.push(`${table}: ${missing.length} row(s) are missing on the new side: ${some(missing)}`);
    if (extra.length) lines.push(`${table}: ${extra.length} row(s) are only on the new side: ${some(extra)}`);
    if (differ.length) lines.push(`${table}: ${differ.length} row(s) differ: ${some(differ)}`);
  }
  if (r.skipped.length) lines.push(`${r.skipped.length} skipped row(s) were not repaired: ${some(r.skipped.map((w) => `${w.table} ${w.id === '*' ? '(every row)' : w.id}`))}`);
  return lines;
}

function linesOf(r) {
  const lines = [];
  for (const t of r.tables) {
    lines.push(`${t.table}: rows ${both(t.rows)}`);
    for (const a of t.amounts) lines.push(`  total of ${a.column}: ${both(a.totals)}`);
  }
  for (const l of r.lost) lines.push(`For staff, and no difference: ${l.ids.length} row(s) of ${l.table} point at a deleted record on both sides (${l.column}): ${some(l.ids)}`);
  if (r.ours.length) lines.push(`expense_categories: the row ${r.ours[0]} is only on the new side, as it should be: rules.js --on added it. It does not count`);
  for (const a of r.accepts) lines.push(`Accepted: ${a.table} ${a.id} ${a.column === '*' ? '(the whole row)' : `(${a.column})`}, by ${a.by} on ${a.day}: ${a.reason}`);
  for (const [a, reason] of r.ends) lines.push(`No longer accepted: ${a.table} ${a.id} ${a.column === '*' ? '(the whole row)' : `(${a.column})`}: ${reason}`);
  lines.push(...namesOf({ ...r, skipped: [] }));
  if (r.onWay.length) lines.push(`Still on their way: ${some(r.onWay.map((w) => `${w.table} ${w.id === '*' ? '(every row)' : w.id}`))}`);
  if (r.restless.length) lines.push(`Changed at every look, so nobody can say: ${some(r.restless.map((w) => `${w.table} ${w.id}`))}`);
  if (r.skipped.length) lines.push(`${r.skipped.length} skipped row(s) are not repaired yet, so the two sides do not count as equal: ${some(r.skipped.map((w) => `${w.table} ${w.id === '*' ? '(every row)' : w.id}`))}. copy.js repair`);
  if (r.again) lines.push(`Looked at again, because they were not the same at the first reading or were accepted before: ${r.again} row(s).`);
  if (r.longest) lines.push(`The old side was read in short looks that hold no booking up. The longest took ${(r.longest.old / 1000).toFixed(1)} seconds, and its clean-up waited no longer than that.`);
  return lines;
}

/**
 * After back.js mark both sides stand still, and the step compare of switch night has said match. Then the content load
 * writes on the new side, and a comparison (AWS makes one each night by itself) finds just that. keep: it says nothing against
 * that match, so the note for open stays: only the load's tables differ, or it could not finish and names no other table.
 * ofLoad: those tables, when they are all that differs.
 */
function newsOf(r, { marked, before, loaded }) {
  const other = r.skipped.length > 0 || r.differences.some((d) => !loaded.includes(d.table));
  const answer = answerOf(r);
  if (!marked || other || answer === 'match') return { keep: false, ofLoad: null };
  return { keep: Boolean(before?.equal), ofLoad: answer === 'differ' ? [...new Set(r.differences.map((d) => d.table))].sort() : null };
}

function lastLine(r, answer, open, ofLoad = null) {
  if (answer === 'could not compare') return `could not compare: ${r.reasons.join('; ')}`;
  const rows = r.tables.reduce((n, t) => n + t.rows[r.leads === 'new' ? 1 : 0], 0);
  if (answer === 'match') {
    const moved = r.tables.some((t) => t.rows[0] !== t.rows[1] || t.amounts.some((a) => a.totals[0] !== a.totals[1])) && !r.accepts.length && !r.ours.length;
    return `match: ${rows} rows in ${r.tables.length} table(s), every value${r.accepts.length ? `, but for ${r.accepts.length} accepted difference(s)` : ''}.${moved ? ' A count or total that is not the same was read while a change was on its way.' : ''}`;
  }
  if (open) return `differ. The site was opened on ${open.moment} (India), so what is only here, or not the same, can be its own bookings and payments. Do not repair. What came late on the old side: ANSWERS.md, 15.`;
  if (ofLoad) return `differ, and only in the tables that the content load of switch night wrote: ${ofLoad.join(', ')}. That is as it should be while the load stands. Do not repair. The match before it stays, and this one counts neither for nor against a clean day.`;
  return 'differ. None of this is only a change on its way. For each row: copy.js repair <table> <id>, or copy.js accept. ANSWERS.md, 13.';
}

const EMPTY = { tables: [], ours: [], onWay: [], restless: [], accepts: [], ends: [], differences: [], lost: [], skipped: [], longest: null, again: 0 };

async function compareCommand(ctx) {
  const { old, fresh, argv, out } = ctx;
  const table = argv.find((a) => !a.startsWith('--')) || null;
  if (table && !TABLES.includes(table)) throw new Say(`${table} is not one of the ${TABLES.length} copied tables`);
  const since = performance.now();
  const began = fresh && await notes.clock(fresh);
  // Until this one is done there is none, for open; and the history says that it was interrupted.
  let run = null;
  const was = fresh ? await notes.noted(fresh) : {};
  const marked = Boolean(was.back_marked);
  if (fresh && !table) { if (!(marked && was.compared?.equal)) await notes.forget(fresh, 'compared'); run = await runs.begin(fresh, began); }
  let r;
  try {
    const away = [!old && 'old', !fresh && 'new'].filter(Boolean);
    if (away.length) throw new Say(`the ${away.join(' and the ')} database could not be reached`);
    r = await lookAtBoth({ ...ctx, table });
    // Void for good before anything is counted: a skipped row that was accepted counts again then.
    for (const [one, reason] of r.ends) await accepted.end(fresh, one, reason);
    r.skipped = await r.skipped();
  } catch (err) { r = { ...EMPTY, reasons: [why(err)] }; }
  const answer = answerOf(r);
  const seconds = Math.round((performance.now() - since) / 100) / 10;
  linesOf(r).forEach((line) => out(line));
  const { keep, ofLoad } = newsOf(r, { marked, before: was.compared, loaded: marked ? await notes.loaded(fresh, TABLES) : [] });
  if (run) {
    const rows = [0, 1].map((i) => r.tables.reduce((n, t) => n + t.rows[i], 0));
    await runs.finish(fresh, run, { answer, seconds, ...(r.tables.length && { tables: r.tables.length, rows, differences: r.differences.length + r.skipped.length, accepted: r.accepts.length }), ...(answer === 'differ' && { named: namesOf(r) }), ...(ofLoad && { ofLoad }), ...(r.reasons.length && { reason: r.reasons.join('; ') }) });
    if (!keep) await notes.note(fresh, 'compared', { equal: answer === 'match', answer }, began);
  }
  out(`It took ${seconds} seconds.`);
  out(lastLine(r, answer, fresh && await notes.opening(fresh), ofLoad));
  return EXIT[answer];
}

/** One difference, by name. It is looked at first: only what is really there can be accepted. */
async function acceptCommand(ctx) {
  const { fresh, argv, out } = ctx;
  const [table, id, column] = argv.filter((a) => !a.startsWith('--'));
  if (!TABLES.includes(table)) throw new Say(`${table || 'no table'} is not one of the ${TABLES.length} copied tables`);
  if (!id || !column) throw new Say("say which: copy.js accept <table> <id> <column>, with '*' as the column for a whole row");
  const by = require('./repair').whoOf(argv);
  const reason = accepted.reasonOf(argv);
  const p = await prepare(ctx, table);
  if (p.reasons.length) throw new Say(p.reasons.join('; '));
  const { found, same, restless } = await settled(p, [{ table, id }]);
  const { rows: waits = [], unknown } = await waitingIn(p);
  if (restless.length || unknown || waits.some((w) => w.table === table && [id, '*'].includes(w.id))) throw new Say(`${table} ${id} is still changing, or a change of it is on its way. Nothing was accepted`);
  const skipped = (await notes.skipped(fresh)).some((r) => r.table === table && r.id === id);
  const [row] = found;
  if (!row && !skipped) throw new Say(`${table} ${id} is the same on both sides. There is nothing to accept`);
  if (row && !row.only && !skipped && column === '*') throw new Say(`${table} ${id} is on both sides. Accept each column that differs by its name: ${row.columns.join(', ')}`);
  if ((!row || row.only) && column !== '*') throw new Say(`${table} ${id} can only be accepted as a whole row: '*' as the column`);
  if (column !== '*' && !row.columns.includes(column)) throw new Say(`${table}.${column} is the same on both sides, or no copied column. What differs in ${id}: ${row.columns.join(', ')}`);
  await accepted.accept(fresh, { table, id, column, reason, by, pair: column === '*' ? row?.pair || same.get(`${table} ${id}`) : row.pairs[column] });
  out(`Accepted: ${table} ${id} ${column === '*' ? '(the whole row)' : `(${column})`}, by ${by}. It stays on every report, and counts again as soon as either side changes. Next: copy.js compare`);
  return 0;
}

const historyCommand = ({ fresh, out }) => runs.history(fresh, out);

module.exports = { lookAtBoth, answerOf, linesOf, namesOf, newsOf, lastLine, sortOut, compareCommand, acceptCommand, historyCommand, EXIT, EMPTY };
