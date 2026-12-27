#!/usr/bin/env node
/**
 * The return feed (story 2.3): what the new system writes reaches the old database, so that Koott can go
 * back without losing a booking. What may go and what not: backRules.js. How it travels: backWay.js
 * chooses that. For databases on this Mac Postgres's own copy (backFeed.js). For hosted ones our own sender,
 * a task that must run beside these commands: node scripts/database-copy/sender.js.
 * What to do when something is wrong: ANSWERS.md, 21.
 *
 *   node scripts/database-copy/back.js <command> [--allow-production]
 *
 *   mark      fixes the point the feed begins at. After `copy.js stop` and `copy.js compare` said match,
 *             before the content load (it refuses after it), rules.js --on and copy.js open. It keeps the present values of
 *             event_pages and psychologists, and from here on the new side keeps every change on its disk
 *   start     the old side takes everything since the mark, and then every change. Before copy.js open,
 *             which refuses while a marked feed does not run
 *   status    0: everything the new side had at this moment has arrived. 1: not marked, not started,
 *             behind or stopped, with how far, where and why, or that no sender runs. 2: it could not be looked at
 *   stop      holds the feed; the new side keeps every change. start goes on from there
 *   skip      when the old side refuses a change: says which rows are in its transaction and does nothing;
 *             with --yes=<position> --by=<initials> passes over it, so that the others go on, and brings
 *             each of its rows by itself. The ones still refused are noted down, and `held` names them
 *   repair    tries the noted rows again, with what the new side has now
 *   held      what the old side does not get, by table and id with the reason, or by column and number of rows
 *   compare   every row and value of both sides, as `copy.js compare` does, also while the feed runs. What
 *             `held` lists as not sent does not count. Its last line: match (0), differ (1), could not compare (2)
 *   put-back  puts the content load's two tables back on the old side, without the feed: when new-load.js undo
 *             or the feed broke halfway. After end. Before copy.js open: as they were at the mark. After it: only
 *             what the load wrote and nobody changed since; it names the rest
 *   end       takes the feed away on both sides, and looks again. Only when nothing more can be written
 *             on the new side (copy.js close) and everything has arrived. Cut off halfway, it is run again.
 *             --leave            also when not: it says first which rows the old side does not have.
 *                                For the way back before the opening, and when Koott will never go back
 *             --new-side-only    when the old database cannot be reached: frees the new side's disk. Nobody then
 *                                checks what the old side misses, or whether it still takes writes
 *             After the opening it must be told which end this is:
 *             --going-back       the old system is in use again. This database opens again only while the old one
 *                                can be reached and took nothing since
 *             --never-going-back Koott stays with the new system and gives the way back up. Counts as --leave
 *
 * Each says what it did, may be run again, and ends with 0 done, 1 not, 2 it could not run.
 *
 * Going back before the opening:   new-load.js undo, status until it says ARRIVED, end, rules.js --off,
 *                                  copy.js resume. When undo stopped: end --leave, put-back, copy.js remove
 *                                  --leave=all; the first copy does not go on, and another try begins with a
 *                                  freshly made database
 * Going back after the opening:    copy.js close, new-load.js undo, status until it says ARRIVED, held,
 *                                  end --going-back, copy.js remove, put-back when undo stopped. The new database is
 *                                  then kept as it is; another try begins with a freshly made one
 * When the old system then cannot lead after all, and took nothing: close it again, mark (it looks at that), start,
 *                                  status until ARRIVED, copy.js open, and the content load again
 *
 * Settings: sides.js; mark, start, stop, status, skip, repair and end need BACK_LOGIN_URL too, whose login
 * backRights.js makes. Nothing printed holds a password or what a row says.
 */
const path = require('path');
const { NAME, BACK, problems, connect, leave, pause, safeError, Say, TABLES } = require('./sides');
const { describeTarget } = require('../migrate');
const slots = require('./backSlot');
const { transportFor } = require('./backWay');
const rules = require('./backRules');
const sides = require('./backSides');
const notes = require('./notes');
const { gate, inOne, notEqual, tookSinceEnd } = require('./writes');
const { takesWrites, listed } = require('./waiting');
const { waitingUpTo, lsnNumber } = require('./changes');
const { wayOf, endOf } = require('./way');
const { size } = require('./words');

const BOTH = ['OLD_DATABASE_URL', 'DATABASE_URL'];
const ALL = [...BOTH, 'BACK_LOGIN_URL']; // whose login reads the slot, whoever carries the rows
const COMMANDS = {
  mark: { needs: ALL, run: mark },
  start: { needs: ALL, run: start },
  status: { needs: ALL, run: status },
  stop: { needs: ALL, run: stop },
  skip: { needs: ALL, flags: /^--(yes|by)=\S+$/, run: skip },
  repair: { needs: ALL, run: repair },
  held: { needs: BOTH, run: heldBack },
  compare: { needs: BOTH, run: compare },
  'put-back': { needs: BOTH, run: putBack },
  end: { needs: ALL, flags: /^--(leave|new-side-only|going-back|never-going-back)$/, run: end },
};
const NOTES = ['back_marked', 'back_started'];
/** Stands until copy.js open lets the site in again (mayOpen.js): this database holds what the site took, so copy.js never fills it again. */
const RETURNED = 'returned';
/** The other end after the opening: Koott stays, and gave the way back up. */
const GIVEN_UP = 'way_back_given_up';
/** Said before anything is left behind on a return, while there is still a choice. */
const SHUT = 'Know this first: when a row that is different there, only there, or was deleted there, is left behind, this database never opens again after that. For another try: a freshly made one';
const MISSING = 'missing on the old side';
const key = (r) => `${r.table} ${r.id}`;
const shuts = (rows) => rows.some((r) => r.how !== MISSING);
const leaves = (argv) => argv.includes('--leave') || argv.includes('--never-going-back');
/** From here on somebody is told: the new database's disk holds every change until the old side took it. */
const MUCH = 1024 ** 3;

/** What is said when the old side's subscription carries the rows; a transport may say it in its own words (backWay.js). */
const WORDS = {
  left: 'the old side still has a subscription of an earlier feed',
  gone: 'GONE. The feed was started, and the old side has no subscription any more. ANSWERS.md, 21',
  goneStart: 'the feed was started, and its subscription on the old side is gone. Begun again, it could bring rows twice',
  stopped: 'STOPPED. The subscription on the old side is switched off. To go on: back.js start',
  notYet: 'the feed was set up, but the old server did not connect to the new one within 40 seconds. Look with back.js status',
  only: 'the old side has a subscription and nothing else',
};
const words = (ctx) => ({ ...WORDS, ...ctx.way.words });

const lost = (slot) => !slot || slot.wal_status === 'lost' || slot.invalidation_reason;
/** Of this session only: the old side may be closed for writing. */
const mayWrite = (old) => old.query('set default_transaction_read_only = off');
async function structuresFit(ctx) {
  const wrong = await sides.problemsBetween(ctx);
  if (wrong.length) throw new Say(`the feed could stop on the old side, because the two structures do not fit: ${wrong.slice(0, 20).join('; ')}${wrong.length > 20 ? ` and ${wrong.length - 20} more` : ''}. Nothing was changed. Call the builder`);
}

/** Why no second feed may begin after a return, in words; [] when the old side is still what the first one left. */
async function sinceTheReturn(ctx) {
  const took = await tookSinceEnd(ctx);
  if (took) return [took.unknown || took];
  const missing = await sides.notSame(ctx);
  return missing.length ? [`${missing.length} row(s) are not the same on the old side: ${listed(missing)}`] : [];
}

async function mark(ctx) {
  const { old, fresh, out } = ctx;
  const is = await slots.readNew(fresh);
  const noted = await notes.noted(fresh);
  if (noted.back_marked) {
    if (lost(is.slot)) throw new Say('the point was marked, and the new side no longer has the changes since then. The old side would miss some. Go back with: back.js end --leave');
    out(`Marked already, on ${noted.back_marked.moment} (UTC). Nothing was changed.`);
    return 0;
  }
  const again = Boolean(noted.returned); // a way back ended here, and the old system did not lead after all
  if (!again && await notes.opening(fresh)) throw new Say('the site was opened already, so what it wrote before now would never reach the old side. The mark comes before copy.js open');
  if (await ctx.way.state(ctx)) throw new Say(`${words(ctx).left}. First: back.js end --leave`);
  const stands = await notes.loaded(fresh, TABLES);
  if (stands.length) throw new Say(`the content load already stands in ${stands.join(' and ')} here. The old side would never get it, and the values kept for a way back would be the loaded ones. Nothing was changed. First: node scripts/wix-backup/new-load.js undo, then copy.js compare, back.js mark, and the load again`);
  if ((await require('./state').readNew(fresh))?.on) throw new Say('the copy from the old side is still running. First: copy.js stop, then copy.js compare');
  const open = await gate(fresh);
  if (open.off.length) throw new Say(`${open.off.length} table(s) of the new side are open to other writes, so the two sides may not be equal any more. First: copy.js close, copy.js compare`);
  const missing = again ? await sinceTheReturn(ctx) : await notEqual(fresh);
  const writes = again ? null : await takesWrites(old, undefined, fresh);
  if (writes) missing.push(`${writes}. Close it with the lines of scripts/switch/old-side.js`);
  if (missing.length) throw new Say(`the feed can only begin where the two sides are equal. Missing: ${missing.map((m, i) => `(${i + 1}) ${m}`).join('; ')}`);
  await structuresFit(ctx);
  await slots.asBack(ctx, () => null); // can it sign in? Asked before anything is changed

  if (is.slot) await slots.unpublish(ctx); // of a mark that was cut off: nothing went by it yet
  const kept = await inOne(fresh, async () => {
    await sides.guard(fresh);
    await slots.publish(fresh);
    return sides.keep(fresh);
  });
  await slots.makeSlot(ctx);
  // Between the two a content load may have begun: its first values would be kept and never sent.
  if (await sides.sinceKept(fresh)) {
    await slots.unpublish(ctx);
    throw new Say(`somebody wrote in ${rules.KEPT.join(' or ')} at this moment. Nothing begins there. Run mark again when that has ended`);
  }
  await notes.note(fresh, 'back_marked');
  if (again) out('The way back that ended here still stands until copy.js open: it looks at the old side once more.');
  out(`Marked: ${TABLES.length} tables. Everything the new side writes from here on goes to the old one once the feed has started, and stays on the new side's disk until then.`);
  out(`Kept: ${kept} rows of ${rules.KEPT.join(' and ')} as they are now, for back.js put-back.`);
  out('The new database now refuses: a role the old system does not know for an account it has, and emptying a table in one go. No migration may change these tables until back.js end.');
  if ((await require('../production-upgrade/rules').state(fresh)).every((r) => r.on)) out('Note: rules.js --on ran before the mark, so the expense category it added is not sent.');
  return 0;
}

async function start(ctx) {
  const { old, fresh, out } = ctx;
  const noted = await notes.noted(fresh);
  if (!noted.back_marked) throw new Say('no point is marked for the feed to begin at. First: back.js mark');
  const is = await slots.readNew(fresh);
  if (lost(is.slot)) throw new Say('the new side no longer has the changes since the mark, so the old side would miss some. Nothing was started. Go back with: back.js end --leave');
  const there = await ctx.way.state(ctx);
  await mayWrite(old);
  if (there) {
    if (!noted.back_started) await notes.note(fresh, 'back_started');
    if (there.on && there.running !== false) { out('The feed is there already and running. Nothing was changed.'); return 0; }
    await ctx.way.goOn(ctx);
  } else {
    if (noted.back_started) throw new Say(`${words(ctx).goneStart}. back.js end --leave names what is missing there`);
    await structuresFit(ctx);
    await ctx.way.begin(ctx);
    await notes.note(fresh, 'back_started');
  }
  for (const end = Date.now() + 40000; ; await pause(300)) {
    if ((await slots.readNew(fresh)).slot?.active) break;
    if (((await ctx.way.state(ctx))?.errors || 0) > (there?.errors || 0)) { out('It is connected, but a change was refused. Look with back.js status'); return 1; }
    if (Date.now() > end) throw new Say(words(ctx).notYet);
  }
  out(there ? 'It goes on from where it stopped.' : `The feed has started at the mark of ${noted.back_marked.moment} (UTC). Nothing was loaded; ${words(ctx).only}.`);
  return 0;
}

const KIND = {
  rule: 'another row there has a value that may be there only once', value: 'a value does not fit the column', size: 'a value is too long or too large', empty: 'a value is empty that must be there',
  check: 'a value is not one the old side allows', column: 'the old side does not have a column', table: 'the old side does not have the table',
};

/** What waits: { all, rows, first, seconds }: the transactions, the rows that are not the same yet, and the first transaction that has one. */
async function waits(ctx) {
  const { old, fresh } = ctx;
  const all = await slots.asBack(ctx, (client) => waitingUpTo(client, null, { name: BACK, tries: 40, most: 10000 }));
  const named = new Map();
  for (const t of all) for (const c of t.changes) named.set(c.table, (named.get(c.table) || new Set()).add(c.id));
  const open = new Set();
  for (const [table, ids] of named) for (const r of await sides.notSame({ old, fresh, tables: [table], ids: [...ids] })) open.add(`${table} ${r.id}`);
  const first = all.find((t) => t.changes.some((c) => open.has(`${c.table} ${c.id}`)));
  const { rows: [{ now }] } = await fresh.query('select extract(epoch from clock_timestamp()) * 1000 as now');
  const rows = [...open].map((r) => { const [table, id] = r.split(' '); return { table, id }; });
  return { all, rows, first, seconds: first ? Math.max(1, Math.floor((Number(now) - first.at) / 1000)) : 0 };
}

/** The change the feed stands at: { at, why }, with null where that is not known. What is tried on the old side is taken back. */
async function standing({ old }, w) {
  await mayWrite(old); // for temporary tables
  const { whyNot } = require('./stuck');
  // A row that was added, refused and taken away again is the same on both sides: so the others are tried too.
  for (const at of [w.first, ...w.all.filter((t) => t !== w.first).slice(0, 50)].filter(Boolean)) {
    const why = await whyNot(old, at);
    // One that has arrived already is only in its own way.
    if (why && !(why.sameId && why.inTheWay?.includes(why.id))) return { at, why };
  }
  return { at: w.first || null, why: null };
}
const reasonOf = (why) => `${KIND[why.kind] || 'Postgres refused it'}${why.column ? `, column ${why.column}` : ''}${why.rule ? `, rule ${why.rule}` : ''}`;

/** { state, … }: none, marked, lost, stopped, arrived, or behind (with `refused` when it does not get on). */
async function look(ctx) {
  const { fresh, waitMs = 13000 } = ctx;
  const noted = await notes.noted(fresh);
  const first = { fresh: await slots.readNew(fresh), old: await ctx.way.state(ctx) };
  const is = (state, more) => ({ state, held: Number(first.fresh.slot?.held || 0), keep: Number(first.fresh.keep), noted, ...more });
  if (!noted.back_marked && !first.fresh.slot && !first.fresh.publication && !first.old) return is('none');
  if (!noted.back_marked) return is('partly');
  if (lost(first.fresh.slot)) return is('lost');
  if (!first.old) return is(noted.back_started ? 'gone' : 'marked');
  if (!first.old.on) return is('stopped');
  const target = endOf(first.fresh);
  for (const end = Date.now() + waitMs; ; await pause(300)) {
    const slot = (await slots.readNew(fresh)).slot;
    if (slot?.confirmed && lsnNumber(slot.confirmed) >= target) return is('arrived');
    if (Date.now() > end) { const now = await ctx.way.state(ctx); return is('behind', { refused: now?.errors > first.old.errors, working: slot?.active, says: now?.says }); }
  }
}

async function status(ctx) {
  const { old, out } = ctx;
  const s = await look(ctx);
  if (s.state === 'none') out('NO FEED. Neither side has anything of it.');
  if (s.state === 'partly') out('PARTLY THERE. Something of a feed is left, and no point is marked. back.js mark begins again before the content load; back.js end --leave takes it away.');
  if (s.state === 'marked') out(`MARKED on ${s.noted.back_marked.moment} (UTC), and not started. Nothing of the new side goes to the old one yet. Next: back.js start`);
  if (s.state === 'lost') out('LOST. The new side no longer has the waiting changes, so the old side misses some for good. ANSWERS.md, 21');
  if (s.state === 'gone') out(words(ctx).gone);
  if (s.state === 'arrived') out('ARRIVED. The old side has everything the new side had at this moment, but for what back.js held names.');
  if (s.state === 'stopped') out(words(ctx).stopped);
  if (s.state === 'behind') out(s.refused ? 'STOPPED AT A CHANGE. The old side refuses it, and tries again every few seconds.' : s.working ? 'BEHIND. Changes are on their way. Look again in a minute.' : `NOT CONNECTED. ${s.says || 'The old server does not reach the new one, or is not let in. It goes on by itself when both are there.'}`);
  if (['marked', 'stopped', 'behind'].includes(s.state)) {
    let w = null;
    try { w = await waits(ctx); } catch (err) { if (!(err instanceof Say)) throw err; out(`What waits could not be read: ${err.message.replace(/copy\.js stop/, 'back.js status again')}`); }
    if (w?.rows.length) out(`${w.rows.length} row(s) have not arrived, for ${w.seconds} second(s): ${listed(w.rows)}`);
    else if (w) out('No row that waits is different on the old side.');
    if (w && s.refused) {
      const { at, why } = await standing(ctx, w);
      out(why ? `Table: ${why.table}. Row: ${why.id}. Why: ${reasonOf(why)}.${why.inTheWay?.length ? ` In the way on the old side: ${why.table} ${why.inTheWay.join(', ')}.` : ''} To let the others go on: back.js skip` : `${at ? `It stands at the transaction ${at.lsn} of the new side. ` : ''}The reason is not known.${s.says ? ` ${s.says}` : ''}`);
      out('ANSWERS.md, 21');
    }
  }
  const refused = s.state === 'none' ? [] : await sides.refusedRows(ctx.fresh);
  if (refused.length) out(`${refused.length} row(s) were passed over and are not right on the old side yet: ${listed(refused)}. back.js held says why, back.js repair tries them again`);
  if (!['none', 'arrived', 'lost'].includes(s.state) || s.held > MUCH) out(`The new side holds ${size(s.held)} of changes for the old one${s.keep > 0 ? `, of ${size(s.keep)} it may` : ', and has no limit for it'}.${s.held > MUCH ? ' ACT NOW: its own disk fills up. ANSWERS.md, 21' : ''}`);
  return s.state === 'arrived' && !refused.length && s.held <= MUCH ? 0 : 1;
}

async function stop(ctx) {
  const { old, fresh, out } = ctx;
  const there = await ctx.way.state(ctx);
  if (!there) throw new Say('there is no feed to stop');
  if (there.on) {
    await mayWrite(old);
    await ctx.way.hold(ctx);
    if (!(await slots.quiet(fresh))) throw new Say('the feed was switched off, but the new side still shows it at work after 40 seconds. Look with back.js status');
  }
  out(`${there.on ? 'Stopped.' : 'It was stopped already. Nothing was changed.'} The new side keeps every change until back.js start: do not forget it, its disk fills up.`);
  return 0;
}

/** Passes over the one transaction the old side refuses, and brings each of its rows by itself. */
async function skip(ctx) {
  const { old, fresh, argv, out } = ctx;
  const s = await look(ctx);
  if (s.state !== 'behind' || !s.refused) throw new Say('the feed has not stopped at a change, so there is nothing to skip. Look with back.js status');
  const { at, why } = await standing(ctx, await waits(ctx));
  if (!why) throw new Say('it is not known why the old side refuses it, so nothing is skipped. ANSWERS.md, 21');
  const rows = [...new Map(at.changes.map((c) => [`${c.table} ${c.id}`, { table: c.table, id: c.id }])).values()];
  out(`The old side refuses one row, and with it this whole transaction (${at.lsn}), ${rows.length} row(s): ${listed(rows)}`);
  out(`The refused one: ${why.table} ${why.id}: ${reasonOf(why)}`);
  if (!argv.includes(`--yes=${at.lsn}`)) {
    out('Nothing was changed. To pass over it and bring its other rows one by one, with your own initials for AB:');
    out(`  back.js skip --yes=${at.lsn} --by=AB`);
    return 1;
  }
  const by = require('./repair').whoOf(argv);
  // Noted first: a note too many is found out by repair, a missing one by nobody.
  await sides.noteRefused(fresh, rows.map((r) => ({ ...r, reason: r.table === why.table && r.id === why.id ? reasonOf(why) : `it was in one transaction with ${why.table} ${why.id}` })), by);
  await mayWrite(old);
  await ctx.way.pass(ctx, at.lsn);
  for (const end = Date.now() + 40000; ; await pause(500)) {
    const { slot } = await slots.readNew(fresh);
    if (slot?.confirmed && lsnNumber(slot.confirmed) >= lsnNumber(at.end)) break;
    if (Date.now() > end) throw new Say('it is noted down, but the feed has not passed it after 40 seconds. Look with back.js status');
  }
  out('Passed over. The others go on.');
  return repair(ctx);
}

async function repair(ctx) {
  const { old, fresh, out } = ctx;
  const noted = await sides.refusedRows(fresh);
  if (!noted.length) { out('No row that was passed over is waiting.'); return 0; }
  // Else a change that is still on its way could clash with what is written here, or undo it.
  if ((await look(ctx)).state !== 'arrived') throw new Say(`other changes are still on their way, so the ${noted.length} row(s) passed over were not tried. When back.js status says ARRIVED: back.js repair`);
  out('This writes what the new side has over these rows of the old side. What the old system changed in them since is lost there.');
  await mayWrite(old);
  let left = noted;
  // A row can wait for another of the same list, so again as long as one of them got through.
  for (let before = Infinity; left.length && left.length < before;) {
    before = left.length;
    const still = [];
    for (const r of left) {
      try {
        const did = await sides.bring(ctx, r.table, r.id);
        await sides.forgetRefused(fresh, r);
        out(`${r.table} ${r.id}: ${did}`);
      } catch (err) {
        if (!/^(22|23|54)/.test(err.code || '')) throw err;
        still.push({ ...r, reason: safeError(err) });
      }
    }
    left = still;
  }
  for (const r of left) out(`NOT brought: ${r.table} ${r.id}: ${r.reason}`);
  out(left.length ? `${left.length} row(s) are still not right on the old side. They stay noted, and everything else goes on.` : 'Every row that was passed over is as on the new side now.');
  return left.length ? 1 : 0;
}

async function heldBack({ old, fresh, out }) {
  const h = await sides.held({ old, fresh });
  for (const u of h.users) out(`HELD BACK  users ${u.id}: the old system does not know the role ${u.role}`);
  for (const r of h.refused) out(`REFUSED    ${r.table} ${r.id}: ${r.reason}. back.js repair tries it again`);
  for (const p of h.passwords) out(`PASSWORD   ${p.table} ${p.id}: changed or closed here, and not sent; ${p.how}`);
  for (const r of h.rows) out(`LOOK AT    ${r.column.split('.')[0]} ${r.id}: ${r.why} (${r.column})`);
  for (const t of h.tables) out(t.own ? `NOT SENT   ${t.table}: ${t.rows} row(s). The old system keeps its own: ${t.own}` : `ONLY HERE  ${t.table}: ${t.rows} row(s). The old system has no such table`);
  for (const c of h.columns) out(`ONLY HERE  ${c.column}: in ${c.rows} row(s). The old system has no such column`);
  if (h.filled.length) out(`ONLY HERE  worked out from the old row at first, so only what was changed or added here since is missing there: ${h.filled.map((c) => `${c.column} (${c.rows})`).join(', ')}`);
  out(`${h.users.length} account(s) held back, ${h.refused.length} refused row(s), ${h.passwords.length} password(s) not sent, ${h.rows.length} row(s) to look at, ${h.tables.length} table(s) and ${h.columns.length + h.filled.length} column(s) the old system cannot show. All of it stays in the new database.`);
  return 0;
}

/** Story 2.2's comparison with the new side leading. It writes no note: the clean days are the first copy's. */
async function compare(ctx) {
  const { old, fresh, out, passMs } = ctx;
  const { lookAtBoth, answerOf, linesOf, lastLine, EXIT } = require('./report');
  const way = () => wayOf({ from: fresh, to: old, leads: 'new', name: BACK, passMs, there: () => ctx.way.state(ctx), waits: async () => ({ unknown: 'look with back.js status' }) });
  let r;
  try { r = await lookAtBoth({ old, fresh, way }); } catch (err) { out(`could not compare: ${require('./look').why(err)}`); return 2; }
  const users = new Set((await sides.heldUsers(fresh)).map((u) => u.id));
  const [all, skipped] = [r.differences, []];
  const differences = all.map((found) => rules.meant({ found, users })).filter(Boolean);
  r = { ...r, differences, skipped };
  linesOf(r).filter((l) => !/^The old side was read/.test(l)).forEach((l) => out(l));
  out(`Not counted, because they are held back: ${all.length - differences.length} row(s). back.js held names them.`);
  const answer = answerOf(r);
  out(answer === 'differ' ? `differ: ${differences.length} row(s), and none of them is only on its way. ANSWERS.md, 21` : lastLine(r, answer, null));
  return EXIT[answer];
}

async function putBack(ctx) {
  const { old, fresh, out } = ctx;
  const opened = await notes.opening(fresh);
  const { returned } = await notes.noted(fresh);
  if (!opened && !(await sides.hasKept(fresh))) throw new Say('nothing is kept: back.js mark did not run here');
  if (await ctx.way.state(ctx)) throw new Say('the feed is still there and could bring the load\'s values again. First: back.js end, or before the opening back.js end --leave');
  const writes = await takesWrites(old, undefined, fresh);
  if (writes) throw new Say(`${writes.replace(/, so a booking.*$/, '')}, and what staff changed there since would be undone. This belongs before the old system starts again`);
  const wholeOf = () => require('./look').wholeOf(old);
  const now = returned?.old_was && await wholeOf();
  const untouched = now && notes.oldWas(returned).includes(now);
  let after = now;
  // Noted before the commit on the old side: cut off between the two, either of them is still nobody else's write.
  const before = async () => { if (untouched) { after = await wholeOf(); await notes.note(fresh, RETURNED, { old_was: now, or: after, missing: returned.missing }, returned.moment); } };
  await mayWrite(old);
  // At the mark is long ago once the site was open: then only the load's own values go back.
  const done = await (opened ? sides.putBackLoad : sides.putBack)({ old, fresh, before });
  const n = done.changed + done.added + done.removed;
  out(n ? `Put back on the old side: ${done.changed} row(s) changed, ${done.added} added again, ${done.removed} taken out.` : 'The old side has the earlier values already. Nothing was changed.');
  // What this command wrote is no write of the old system. Only when nobody else wrote there before.
  if (untouched) await notes.note(fresh, RETURNED, { old_was: after, missing: returned.missing }, returned.moment);
  else if (returned) out('The old side was not what back.js end had left there, so copy.js open stays refused here.');
  if (done.stay.length) { out(`NOT put back, for staff to look at: ${done.stay.join(', ')}`); return 1; }
  return 0;
}

/** The feed may only end when nothing is left behind, or a person said that it may. `arrived`: so a row that is missing there was deleted. */
async function nothingLeft(ctx) {
  const { fresh, argv, out } = ctx;
  const s = await look(ctx);
  if (s.state === 'none') return { missing: [], arrived: false };
  if (leaves(argv)) {
    const missing = await sides.notSame(ctx);
    if (!missing.length) out('Both sides are the same in everything the feed sends.');
    else out(`LEFT BEHIND: ${missing.length} row(s) are not the same on the old side:`);
    // Every one of them: after this no command knows them any more.
    for (const at of new Set(missing.map((r) => `${r.table}, ${r.how}`))) out(`  ${at}: ${missing.filter((r) => `${r.table}, ${r.how}` === at).map((r) => r.id).join(', ')}`);
    return { missing, arrived: s.state === 'arrived' };
  }
  const cut = ['stopped', 'gone', 'lost', 'partly'].includes(s.state); // perhaps an end that was cut off: then every row tells
  const wait = 'not everything has arrived on the old side. Nothing was removed. Look with back.js status. Only if it may be left behind: back.js end --leave' + (argv.includes('--going-back') ? ` (with --going-back). ${SHUT}` : '');
  if (s.state !== 'arrived' && !cut) throw new Say(wait);
  const { off } = await gate(fresh);
  if (off.length) throw new Say(`${off.length} table(s) of the new side still take writes, and what comes next would be missing on the old side. Nothing was removed. First: copy.js close. Only when Koott will never go back: back.js end --never-going-back`);
  const missing = await sides.notSame(ctx);
  if (missing.length && cut) throw new Say(`${wait}. It would leave ${missing.length} row(s): ${listed(missing)}`);
  if (missing.length) throw new Say(`everything has arrived, and ${missing.length} row(s) are still not the same: ${listed(missing)}. Nothing was removed. ANSWERS.md, 21${argv.includes('--going-back') ? `. ${SHUT}` : ''}`);
  return { missing: [], arrived: s.state === 'arrived' };
}

/**
 * Both sides were just found to be the same, so what the first copy's slot holds up to then is on the new side.
 * It is passed over, so that copy.js resume does not bring a row `skip` wrote by hand as it was then.
 */
async function seen(old, now) {
  await old.query("select pg_replication_slot_advance(slot_name, $2::pg_lsn) from pg_replication_slots where slot_name = $1 and not active and wal_status <> 'lost' and confirmed_flush_lsn < $2::pg_lsn", [NAME, now]);
}

/**
 * What copy.js open goes by when Koott stays and the feed is gone: { was, left }. Only once nothing of the new side can
 * arrive any more, because an open site still sends. The fingerprint comes first: a write of the old system before it is
 * among the rows, and a later one makes it another. `missing`: the rows nothingLeft named when everything had arrived,
 * so one that was missing there was deleted there.
 */
async function leftThere(ctx, missing) {
  const was = await require('./look').wholeOf(ctx.old);
  const named = new Set(missing.map(key));
  const left = (await sides.notSame(ctx)).filter((r) => r.how !== MISSING || named.has(key(r)));
  return { was, left: left.map(({ table, id }) => ({ table, id })) };
}

/**
 * What copy.js open goes by after a return, { old_was }: the fingerprint of the old side, or 'unsure' when a row there may be the
 * old system's work. A missing one is, when everything had arrived, when an earlier end noted it (`before`: old_side), or when
 * it is new in the second look: that finds what came between the first and the fingerprint. `missing`: rows of which nobody can tell; open names them.
 */
async function untouched(ctx, { missing, arrived }, before) {
  const [seenNow, noted] = [new Set(missing.map(key)), new Set((before?.left || []).map(key))];
  const theirs = (r) => r.how !== MISSING || arrived || noted.has(key(r)) || !seenNow.has(key(r));
  if (missing.some(theirs)) return { old_was: 'unsure' };
  const was = await require('./look').wholeOf(ctx.old);
  if (missing.length && before && before.was !== was) return { old_was: 'unsure' }; // it wrote since, and may have deleted one of them
  const now = await sides.notSame(ctx);
  if (now.some(theirs)) return { old_was: 'unsure' };
  return { old_was: was, ...(now.length && !before && { missing: now.map(({ table, id }) => ({ table, id })) }) };
}

async function end(ctx) {
  const { old, fresh, argv, out } = ctx;
  // The earlier values are for a way back before the opening. After it nobody may write them.
  const opened = await notes.opening(fresh);
  // Where no feed was ever marked nothing went back, and that list (ANSWERS.md, 18) still needs copy.js resume.
  const { back_marked: point, returned, old_side: before } = await notes.noted(fresh);
  const marked = opened && point;
  const back = opened && argv.includes('--going-back');
  if (marked && back === argv.includes('--never-going-back')) {
    throw new Say('the site was opened here, so say which end this is. Nothing was changed. With --going-back the old system is the one in use again, and this database opens again only while the old one can be reached and took nothing since. With --never-going-back Koott stays with the new system, and there is no way back any more');
  }
  if (back && !old) throw new Say('going back needs the old database, which this command was told to leave out. Nothing was changed. Without --new-side-only, when it can be reached again');
  if (back) { // also with --leave: a site that goes on writing here is no return, and both systems would take payments
    const { off } = await gate(fresh);
    if (off.length) throw new Say(`${off.length} table(s) of the new side still take writes, so the site could go on here while the old system is in use. Nothing was changed. First: copy.js close`);
  }
  let byHand = [];
  if (back && !marked && !returned) { // the site was open without a way back, so nothing carried anything there
    byHand = await sides.notSame(ctx);
    if (byHand.length && !leaves(argv)) throw new Say(`no way back was marked here, and ${byHand.length} row(s) are not the same on the old side: ${listed(byHand)}. Nothing was changed. Staff enter them there by hand (ANSWERS.md, 18). When that is done, or they may be left behind: back.js end --going-back --leave${shuts(byHand) ? `. ${SHUT}` : ''}`);
  }
  const stays = marked && !back && !returned;
  let there = { unseen: true };
  const writes = old && await takesWrites(old, undefined, fresh); // before this session may write itself
  if (old) {
    const { rows: [{ now }] } = await old.query('select pg_current_wal_lsn()::text as now');
    const { missing, arrived } = await nothingLeft(ctx);
    const left = [...byHand, ...missing];
    // Before anything is taken away: when this is cut off, or a second way back ends, the first look still counts.
    if (back && !returned) {
      const is = writes ? { old_was: 'open' } : await untouched(ctx, { missing: left, arrived }, before);
      if (is.old_was === 'unsure') out('Rows are different there, only there, or were deleted there, and nobody knows which system did that. So this database never opens again. For another try: a freshly made one.');
      await notes.note(fresh, RETURNED, is);
    }
    // Cut off from here on, a second run cannot tell any more what the old system deleted.
    if (stays) await notes.note(fresh, 'old_side', there);
    await mayWrite(old);
    await ctx.way.remove(ctx);
    if (stays && !writes && arrived) there = await leftThere(ctx, left);
    if (!leaves(argv)) await seen(old, now);
  } else if (ctx.way.onNewSide) {
    out('The old side was not looked at: nobody checked what it misses, or whether it still takes writes. It keeps the rows it got, and the login koott_sender, which may still write there. When it can be reached: node scripts/database-copy/senderLogin.js --away');
    await ctx.way.remove(ctx);
  } else out('The old side was not looked at: nobody checked what it misses, or whether it still takes writes. When it can be reached again: back.js end --leave takes the subscription away there too.');
  await slots.unpublish(ctx);
  await inOne(fresh, async () => {
    await sides.unguard(fresh);
    if (opened) await sides.dropKept(fresh);
    await sides.forgetRefused(fresh);
    if (stays) await notes.note(fresh, GIVEN_UP);
    // From here on nothing goes there: when it is another one at the next opening, the old system wrote (onlyThere.js).
    if (stays) await notes.note(fresh, 'old_side', there);
    await notes.forget(fresh, ...NOTES);
  });
  const left = [(old || ctx.way.onNewSide) && await ctx.way.state(ctx) && ctx.way.called, ...await slots.readNew(fresh).then((s) => [s.slot && 'the slot', s.publication && 'the publication'])].filter(Boolean);
  if (left.length) throw new Say(`NOT removed: ${left.join(', ')}`);
  out(`Removed, and looked at again: ${old && !ctx.stays ? 'the old side has nothing of the feed, and ' : ''}the new side has no slot and no publication of it, and refuses nothing for it any more.${!opened && await sides.hasKept(fresh) ? ' The kept values stay for back.js put-back, until the next mark.' : ''}`);
  if (back) out('The tables were given to the new system here, so this database is kept as it is: copy.js start, resume and again refuse from now on. Next, when the old system is in use again: copy.js remove, before it takes its first booking. ANSWERS.md, 18');
  if (returned && !back) out('This database did not open again since the way back that ended here, so that still stands: copy.js open asks for the old database, closed and untouched.');
  else if (marked && !back) out('The way back is given up: Koott stays with the new system. From now on nothing the site takes reaches the old one.');
  if (ctx.stays) { out(`One thing is left on the old side: ${ctx.stays}`); return 1; }
  return 0;
}

const NAMED = new RegExp(`(?<![\\w/.])(back|copy)\\.js (?=${Object.keys(COMMANDS).join('|')}|[a-z])`, 'g');
/** Every command a line names, whole, so that it runs when it is pasted in the koott-b folder. */
const pasted = (line) => String(line).replace(NAMED, 'node scripts/database-copy/$1.js ');

/** `way`: only for the proofs, which run the hosted form on databases of this Mac. No setting and no argument reaches it. */
async function run({ argv, env, out: print, Client, waitMs, way = null }) {
  const [name, ...rest] = argv;
  const out = (line) => print(pasted(line));
  const command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
  if (!command) { out(`Say what to do: ${Object.keys(COMMANDS).join(', ')}. See the top of scripts/database-copy/back.js`); return 2; }
  const wrong = rest.find((a) => a !== '--allow-production' && !command.flags?.test(a));
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  const newSideOnly = rest.includes('--new-side-only');
  const needs = command.needs.filter((n) => !newSideOnly || n !== 'OLD_DATABASE_URL');
  const refused = problems({ env, allowProduction: rest.includes('--allow-production'), needs });
  if (refused.length) { refused.forEach((reason) => out(`Refusing: ${reason}`)); return 2; }
  const ctx = { env, way: way || transportFor(env, needs), argv: rest, out, Client, waitMs, old: null, fresh: null };
  try {
    for (const [side, setting, called] of [['old', 'OLD_DATABASE_URL', 'Old'], ['fresh', 'DATABASE_URL', 'New']].filter(([, s]) => needs.includes(s))) {
      out(`${called} side: ${describeTarget(env[setting])}`);
      try { ctx[side] = await connect(env[setting], { Client }); } catch (err) { out(`${name} could not run: ${safeError(err)}`); return 2; }
    }
    return await command.run(ctx);
  } catch (err) {
    out(`${name} did not finish: ${safeError(err)}`);
    return name === 'status' && !(err instanceof Say) ? 2 : 1;
  } finally {
    await Promise.all([ctx.old, ctx.fresh].map((c) => c && leave(c)));
  }
}

module.exports = { run, pasted, COMMANDS };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
