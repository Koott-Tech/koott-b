#!/usr/bin/env node
/**
 * Carries the return feed (story 2.3) between hosted databases: it reads what the new database wrote since the mark
 * and writes it into the old one. A program that keeps running (one task on AWS, inside the new database's network,
 * beside nothing else) and only connects outwards. back.js starts, stops and ends the feed; this one waits for that.
 *
 *   node scripts/database-copy/sender.js [--allow-production]
 *
 * It ends with 0 when back.js end took the feed away or when it is told to end (TERM); 1 when a person must look: it
 * cannot know what the old side has, or another one sends already; 2 when its settings are wrong. Every other trouble
 * is tried again every 5 seconds, and back.js status says what it is. It may be started again at any time.
 * Settings: OLD_DATABASE_URL, DATABASE_URL, BACK_LOGIN_URL, as for back.js (sides.js). For databases on this Mac it
 * refuses: there Postgres's own copy carries the feed (backFeed.js).
 *
 * What is written: what backRules.goes() answers for each change, in one transaction for one, in their order. The
 * values are the text Postgres wrote, and are never read here.
 *
 * Nothing missing, nothing twice. Before a transaction is completed on the old side, its number there is noted on the
 * new one (backSend.js, upto and xid). After a crash the old side is asked what became of that number. For this the
 * number must be on the old server's disk first: one that is not can be given out again after a crash, to somebody
 * else's transaction. pg_logical_emit_message puts it there. Postgres's own way, a replication origin, is a superuser's.
 *
 * Only one sends. Postgres lets one program read the slot; and whoever is not named in the row any more cannot
 * note, and so completes nothing.
 *
 * A connection can hang: it stands, and nothing comes. That is found out within a minute or two (stuck, below), and a
 * statement that is only slow is left alone. TERM ends the program within 20 seconds, whatever hangs: a transaction
 * that is cut off there is asked for by the next one, as after a crash.
 *
 * Printed: counts, positions, ids. Never a password or what a row says. The same trouble once in 5 minutes, and a line
 * at least that often, so that whoever watches the log sees that it lives. On AWS also {"event":"way-back.alive"}, once
 * a minute, and only when it got on or has nothing to do: without it an alarm rings (infra, way-back-silent).
 */
const path = require('path');
const { randomUUID } = require('crypto');
const { Client: PgClient } = require('pg');
const { describeTarget } = require('../migrate');
const { BACK, Say, q, pause, keyColumn, hosted, problems, connect, leave, safeError } = require('./sides');
const { readMessage, lsnText, lsnNumber } = require('./changes');
const { freshAsBack } = require('./backSlot');
const { goes, SENT } = require('./backRules');
const { noteRefused, refusedRows } = require('./backSides');
const { read, outcome, ready, TABLE, OLD_IS } = require('./backSend');

const ALL = ['OLD_DATABASE_URL', 'DATABASE_URL', 'BACK_LOGIN_URL'];
/** How much may wait in memory: read and not written yet, and written and not answered yet. */
const MOST = { bytes: 4 * 1024 * 1024, statements: 500 };
/**
 * In ms. `again`: until the next try. `alive`: the new server gives the slot free when the reader is silent this long.
 * `other`: whoever holds the slot longer than that is no dead program but another sender. `open`: the old server ends
 * a transaction that waits this long for its sender. `silent`: a statement without an answer for so long is looked
 * into. `limit`: for the small statements, and to connect and set up. `cut`: told to end, what still hangs is cut off
 * after this. `tick`: how often it says what it sent. `quiet`: the longest it says nothing, and the same trouble again.
 */
const TIMES = { again: 5000, alive: 60000, other: 90000, open: 120000, silent: 30000, limit: 30000, cut: 4000, tick: 60000, quiet: 300000 };
const DOES = { I: 'added', U: 'changed', D: 'deleted' };

/**
 * What the last minute means. `calm`: the trouble is over; `alive`: a sign of life for the alarm. After a trouble only
 * a completed transaction counts, or that nothing waits: that no trouble was heard of for a minute can also mean that
 * the next try stands at the same locked row. Without one, statements the old side took count too: one big
 * transaction can go on for many minutes.
 */
function minuteOf({ transactions, taken, troubled, nothingToDo }) {
  const on = transactions > 0 || nothingToDo;
  return { calm: troubled && on, alive: on || (taken > 0 && !troubled) };
}

/** The sender ends for good: a person must look. */
class Halt extends Say {}
/** back.js stop, end, or TERM: no fault. */
class Rest extends Say {}
/** Statements go out without waiting for the answer to the one before. */
const piped = (Client) => class extends Client { constructor(config) { super({ ...config, pipeline: true }); } };
/** Kept in `open` while it is there, so that it can be cut off; and it knows since when it waits for an answer. */
const known = (Client, open) => class extends Client {
  constructor(config) { super(config); this.waits = 0; this.last = 0; open.add(this); this.once('end', () => open.delete(this)); }

  query(...args) {
    if (!this.waits) this.last = Date.now();
    this.waits += 1;
    const answer = super.query(...args);
    const came = () => { this.waits -= 1; this.last = Date.now(); };
    answer.then(came, came);
    return answer;
  }

  get silentMs() { return this.waits ? Date.now() - this.last : 0; }
};
/** Whatever waits on them fails at once. */
const cut = (open) => [...open].forEach((client) => client.connection?.stream?.destroy());
const noAnswer = (side) => Object.assign(new Error('timeout: no answer'), { side });

/** The answer, or nothing after this time. */
async function within(ms, answer) {
  let timer;
  try { return await Promise.race([answer, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); } finally { clearTimeout(timer); }
}

/** Closed politely, or by force when the other side does not answer. */
async function drop(client, ms = 4000) {
  let done = false;
  await within(ms, leave(client).then(() => { done = true; }));
  if (!done) client.connection?.stream?.destroy();
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────────
const clock = () => (BigInt(Date.now()) - 946684800000n) * 1000n; // Postgres counts from the year 2000

/**
 * The slot's changes as they come, over Postgres's own protocol for copies
 * (https://www.postgresql.org/docs/17/protocol-replication.html).
 *   next()           the next message: { data } or { end, reply }. It throws once fail() was called
 *   confirm(lsn)     the old side has everything up to here, so the new side may let go of it
 */
async function openFeed({ env, Client, times, slot = BACK, origin = 'none' }) {
  class Streaming extends Client { constructor(config) { super({ ...config, replication: 'database' }); } }
  const client = await connect(freshAsBack(env), { Client: Streaming, limitMs: times.limit });
  const waiting = [];
  let [bytes, held, failed, wake, heardAt] = [0, false, null, null, 0];
  let confirmed = 0n;
  const fail = (err) => { failed ||= err; wake?.(); };
  const tell = (reply = 0) => {
    if (failed) return;
    const b = Buffer.alloc(34);
    b[0] = 0x72; // 'r'
    [confirmed, confirmed, confirmed, clock()].forEach((n, i) => b.writeBigInt64BE(BigInt.asIntN(64, n), 1 + i * 8));
    b[33] = reply;
    client.connection.sendCopyFromChunk(b);
  };
  client.on('error', () => fail(new Error('Connection terminated')));
  client.on('end', () => fail(new Error('Connection terminated')));
  client.connection.on('copyData', ({ chunk }) => {
    if (failed) return;
    heardAt = Date.now();
    const data = Buffer.from(chunk); // pg uses its own memory again for what comes next
    if (data[0] === 0x6b) waiting.push({ end: data.readBigUInt64BE(1), reply: data[17] === 1, size: 0 });
    else if (data[0] === 0x77) waiting.push({ data: data.subarray(25), size: data.length });
    bytes += waiting.at(-1)?.size || 0;
    if (!held && bytes > MOST.bytes) { held = true; client.connection.stream.pause(); }
    wake?.();
  });
  await client.query(`set wal_sender_timeout = ${times.alive}`);
  client.connectionParameters.query_timeout = 0; // the next one never ends
  const began = new Promise((resolve) => { client.connection.once('replicationStart', resolve); });
  const whole = client.query(`START_REPLICATION SLOT ${q(slot)} LOGICAL 0/0 (proto_version '1', publication_names '${slot}', origin '${origin}')`);
  whole.catch(fail);
  let late;
  try {
    await Promise.race([began, whole, new Promise((_, no) => { late = setTimeout(() => no(noAnswer('new')), times.limit); })]);
  } catch (err) { await within(2000, client.end().catch(() => {})); client.connection.stream.destroy(); throw err; } finally { clearTimeout(late); }
  // Said again and again, also while the old side is slow: else the new server takes this program for dead.
  // And with the wish for an answer, which says that the new server still gives, also when nothing changes.
  const timer = setInterval(() => tell(1), times.alive / 6);
  return {
    fail, tell, pid: client.processID,
    /** Nothing waits here, and the new server was heard within this time. */
    empty: (ms) => !waiting.length && !failed && Date.now() - heardAt < ms,
    async next() {
      while (!waiting.length && !failed) await new Promise((resolve) => { wake = resolve; });
      wake = null;
      if (failed) throw failed;
      const m = waiting.shift();
      bytes -= m.size;
      if (held && bytes < MOST.bytes / 4) { held = false; client.connection.stream.resume(); }
      return m;
    },
    confirm(lsn) { if (lsn > confirmed) { confirmed = lsn; tell(); } },
    async close() {
      clearInterval(timer);
      if (!failed || failed instanceof Say) { client.connection.stream.resume(); client.connection.endCopyFrom(); await within(2000, whole.catch(() => {})); }
      failed ||= new Rest('closed');
      await within(2000, client.end().catch(() => {}));
      client.connection.stream.destroy();
    },
  };
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────────
/** SQL and values for what goes() answered. The columns' own types read the text; no cast, which could cut a value short. */
function statement(table, { does, key, values }) {
  const [at, id] = [`public.${q(table)}`, q(keyColumn(table))];
  if (does === 'delete') return [`delete from ${at} where ${id} = $1`, [key]];
  const names = Object.keys(values);
  const given = names.map((c) => values[c]);
  if (does === 'add') return [`insert into ${at} (${names.map(q).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})`, given];
  return [`update ${at} set ${names.map((c, i) => `${q(c)} = $${i + 1}`).join(', ')} where ${id} = $${names.length + 1}`, [...given, key]];
}
/** A new row that is not whole: Postgres leaves out a long value that did not change, also when an account gets a role the old side knows. */
function notWhole(change) {
  const lacks = change.does === 'deleted' ? [] : (SENT[change.table] || []).filter((c) => !(c in change.row));
  return lacks.length > 0 && goes({ ...change, row: { ...Object.fromEntries(lacks.map((c) => [c, null])), ...change.row } }).does === 'add';
}

/** One transaction on the old side. Statements are sent on without waiting for each answer; the first refusal counts. */
function writer(old, taken) {
  const known = new Map();
  let [open, first, size, count, wake, rows] = [null, null, 0, 0, null, 0];
  const missing = [];
  const send = (query, weight, then = () => {}) => {
    size += weight; count += 1;
    const answer = old.query(query);
    answer.then(then, (err) => { first ||= err; }).finally(() => { size -= weight; count -= 1; wake?.(); });
    return answer;
  };
  const until = async (done) => {
    while (!first && !done()) await new Promise((resolve) => { wake = resolve; });
    if (first) throw first;
  };
  return {
    missing, get rows() { return rows; }, get open() { return Boolean(open); },
    async write(table, id, plan, weight) {
      if (!open) {
        // The last one marks it for the first copy's slot, so that copy.js knows whose it is (changes.js, byFeed).
        open = send(`begin; select pg_current_xact_id()::text as xid; select pg_logical_emit_message(false, '${BACK}', '', true); select pg_logical_emit_message(true, '${BACK}', '')`, 0);
      }
      const [text, values] = statement(table, plan);
      if (!known.has(text)) known.set(text, `koott_${known.size}`);
      rows += 1;
      send({ name: known.get(text), text, values }, weight, (r) => {
        taken();
        if (!r.rowCount && plan.does === 'change') missing.push({ table, id });
      });
      await until(() => size < MOST.bytes && count < MOST.statements);
    },
    /** When every statement was taken: the transaction's number. */
    async taken() { await until(() => count === 0); return (await open)[1].rows[0].xid; },
    async commit() {
      const { command } = await old.query('commit');
      if (command !== 'COMMIT') throw new Error('the old side did not complete it');
      [open, first, rows] = [null, null, 0];
      missing.length = 0;
    },
  };
}

/** Of the old side's answers, these say that the change itself is refused. The others pass by themselves. */
const isRefusal = (err) => err instanceof Say || (/^[0-9A-Z]{5}$/.test(err.code || '') && Boolean(err.severity) && !/^(08|25|28|40|53|55|57|58)/.test(err.code));

// ── One session: from connecting until something ends it ─────────────────────────────────────
/** After which position of the new side the old one lacks everything. Asked of the old side, never guessed. */
async function settle({ desk, old, feed, row }) {
  const { rows: [{ is }] } = await old.query(OLD_IS).catch((err) => { throw err.code === '55000' ? new Say('The old side: the database takes no writes now') : err; }); // it is a copy that only reads
  if (is !== row.old_is) throw new Halt('The old database is not the one the feed was started with, or it was restored since. What it has is not known, so nothing more is sent. Call the builder. ANSWERS.md, 21');
  const done = row.done ? lsnNumber(row.done) : 0n;
  if (!row.upto) return done;
  const upto = lsnNumber(row.upto);
  if (!row.xid) return upto;
  const { rows: [{ at }] } = await desk.query('select confirmed_flush_lsn::text as at from pg_replication_slots where slot_name = $1', [feed.slot]);
  for (const end = Date.now() + 5 * 60 * 1000; ; await pause(1000)) {
    const was = await outcome(old, row.xid);
    if (was === 'committed') return upto;
    if (was === 'aborted' && at && lsnNumber(at) < upto) return done;
    if (was !== 'in progress') throw new Halt(`Nobody can say whether the old side has the transaction that ends at ${row.upto} of the new side: ${was === 'aborted' ? 'it was counted as arrived, and the old side says it never was' : 'the old side does not know its number'}. Nothing more is sent, because it could be missing or come twice. Call the builder. ANSWERS.md, 21`);
    if (Date.now() > end) throw new Say('the last transaction is still open on the old side, so whether it was completed is not known yet');
  }
}

/**
 * Does the connection of `old` hang? Asked over a second one: the server is at work on our statement, or waits for a
 * lock, then it is only slow. When it waits for us while we wait for it, or cannot be reached either, it hangs.
 */
async function stuck({ env, Client, times }, pid) {
  let other = null;
  try {
    other = await connect(env.OLD_DATABASE_URL, { Client, limitMs: times.limit / 3 });
    const { rows: [is] } = await other.query("select state = 'active' and wait_event_type is distinct from 'Client' as works from pg_stat_activity where pid = $1", [pid]);
    return !is?.works;
  } catch { return true; } finally { if (other) await drop(other, 1000); }
}

async function session(ctx, row) {
  const { env, Client, desk, me, at, counts, times } = ctx;
  let [old, pid, feed, timer, over, cutting] = [null, null, null, null, null, null];
  // Ends the session. What it is just waiting for on the old side gets a moment, and is then cut off.
  const end = (why, ms = times.cut) => { over ||= why; feed.fail(why); cutting ||= setTimeout(() => cut(ctx.open.old), ms); };
  try {
    try {
      old = await connect(env.OLD_DATABASE_URL, { Client: known(piped(Client), ctx.open.old), limitMs: times.limit });
      // Before the first row. A pooler can hand on a session from before the login got this: ended, the next try has a new one.
      await ready(old).catch(async (err) => {
        if (err.code !== '42501') throw err;
        await old.query('select pg_terminate_backend(pg_backend_pid())').catch(() => {});
        throw new Say('The old side: this login may not switch off links and triggers, so nothing is written');
      });
      await old.query(`set idle_in_transaction_session_timeout = ${times.open}`);
      pid = (await old.query('select pg_backend_pid() as pid')).rows[0].pid;
      old.connectionParameters.query_timeout = 0; // from here on stuck() tells a slow one from one that hangs
    } catch (err) { throw Object.assign(err, { side: 'old' }); }
    try { feed = await openFeed({ ...ctx, Client: known(Client, ctx.open.new) }); } catch (err) {
      if (err.code === '55000' && (await desk.query("select 1 from pg_replication_slots where slot_name = $1 and wal_status = 'lost'", [ctx.slot || BACK])).rowCount) throw new Halt('LOST. The new side no longer has the waiting changes, so the old side misses some for good. Nothing more is sent. ANSWERS.md, 21');
      throw err;
    }
    feed.slot = ctx.slot || BACK;
    ctx.busySince = null;
    ctx.stop = end;
    if (ctx.told) throw new Rest('told to end');
    at('reading');
    // Only who reads the slot takes the place: from now on an earlier sender can complete nothing.
    row = (await desk.query(`update ${TABLE} set sender = $1, says = null, ended = false, heard_at = clock_timestamp() returning *`, [me])).rows[0];
    if (!row) throw new Rest('gone');
    at('named');
    let from;
    let idle = true;
    let [beat, looking, alone] = [0, false, 0];
    timer = setInterval(() => {
      desk.query(`select wanted, sender, (select active_pid from pg_replication_slots where slot_name = $1) as reader from ${TABLE}`, [feed.slot]).then(({ rows: [is] }) => {
        if (!is?.wanted) end(new Rest('told to stand still'));
        else if (is.sender !== me) end(new Halt('Another sender has taken over. Only one may send, so this one ends.'));
        // The new server gives up a reader it does not hear for a minute. When its line hangs, only this tells us.
        alone = is?.reader === feed.pid ? 0 : alone + 1;
        if (alone > 1) end(new Error('Connection terminated'));
      }, end);
      beat += 1;
      // An address translator on the way forgets a connection nobody uses. Better found out now than with a booking.
      if (idle && beat % 10 === 0 && !old.waits) old.query('select 1').catch((err) => end(Object.assign(err, { side: 'old' })));
      if (!looking && old.silentMs > times.silent) {
        looking = true;
        const since = old.last;
        stuck(ctx, pid).then((yes) => {
          if (yes && old.waits && old.last === since) end(noAnswer('old'), 0);
          setTimeout(() => { looking = false; }, times.limit / 3);
        });
      }
    }, 2000);
    try { from = await settle({ desk, old, feed, row }); } catch (err) { throw err instanceof Say ? err : Object.assign(err, { side: 'old' }); }
    at('settled');
    ctx.nothingToDo = () => idle && feed.empty(times.alive);
    feed.confirm(from);
    counts.at = from;

    const relations = new Map();
    const w = writer(old, () => { counts.taken += 1; });
    let t = null;
    const write = async (change, size) => {
      change.fromOld = t.fromOld;
      if (notWhole(change)) { w.missing.push({ table: change.table, id: change.id }); return; }
      const plan = goes(change);
      if (plan.does === 'nothing') return;
      await w.write(change.table, change.id, plan, size);
      if (w.rows === 1) at('begun');
    };
    for (;;) {
      const m = await feed.next();
      if (!m.data) {
        if (!t) { feed.confirm(m.end); if (m.end > counts.at) counts.at = m.end; } // everything before it was given out, and is written
        if (m.reply) feed.tell();
        continue;
      }
      const c = readMessage(m.data, relations);
      if (c.what === 'B') {
        const lsn = lsnNumber(c.lsn);
        t = { lsn, fromOld: false, over: lsn < from, pass: row.pass !== null && lsn === lsnNumber(row.pass) };
        idle = false;
      } else if (c.what === 'O') t.fromOld = true;
      else if (c.what === 'C') {
        const end = lsnNumber(c.end);
        if (t.pass && !t.over) await note(ctx, { done: from, upto: end, xid: null });
        else if (w.open || w.missing.length) {
          let xid = null;
          if (w.open) { try { xid = await w.taken(); } catch (err) { throw Object.assign(err, { side: 'old', refused: isRefusal(err) }); } }
          await nameMissing(ctx, w.missing);
          at('written');
          await note(ctx, { done: from, upto: end, xid });
          at('noted');
          if (w.open) {
            counts.rows += w.rows;
            try { await w.commit(); } catch (err) { throw Object.assign(err, { side: 'old', refused: isRefusal(err) }); }
          } else w.missing.length = 0;
          at('completed');
          counts.transactions += 1;
        }
        if (end > from) from = end;
        feed.confirm(from);
        at('confirmed');
        counts.at = from;
        [t, idle] = [null, true];
      } else if (!t || t.over || t.pass) continue;
      else if (c.what === 'T') { try { for (const table of c.tables) goes({ does: 'emptied', table, id: '*', fromOld: t.fromOld }); } catch (err) { throw Object.assign(err, { side: 'old', refused: true }); } } else if (DOES[c.what]) {
        try { await write({ does: DOES[c.what], table: c.table, id: c.id, was: c.was, row: c.row, before: c.before }, m.size); } catch (err) { throw Object.assign(err, { side: 'old', refused: isRefusal(err) }); }
      }
    }
  } catch (err) { throw over || err; } finally { // cut off by us, the reason is ours and not the lost connection
    clearInterval(timer);
    ctx.stop = null;
    ctx.nothingToDo = null;
    // The old side first: when the slot is free again, nothing of this session is under way there.
    if (old) await within(3000, old.query('rollback').catch(() => {}));
    if (old) await drop(old);
    if (feed) await feed.close();
    clearTimeout(cutting);
  }
}

/** Before a transaction is completed on the old side. Refused when this sender may not send any more. */
async function note({ desk, me }, { done, upto, xid }) {
  const { rowCount } = await desk.query(`update ${TABLE} set done = $2, upto = $3, xid = $4, pass = null, says = null, heard_at = clock_timestamp() where sender = $1 and wanted`, [me, lsnText(done), lsnText(upto), xid]);
  if (!rowCount) throw new Rest('told to stand still, or another sender has taken over');
}
/** Changes of rows the old side does not have. Postgres's own copy leaves them out without a word; here they are named, for back.js repair. */
async function nameMissing({ desk }, missing) {
  if (!missing.length) return;
  const named = new Set((await refusedRows(desk)).map((r) => `${r.table} ${r.id}`));
  await noteRefused(desk, missing.filter((r) => !named.has(`${r.table} ${r.id}`)).map((r) => ({ ...r, reason: 'the old side did not have it when a change of it came, or a long value of it did not come along' })), 'sender');
}

// ── The program ──────────────────────────────────────────────────────────────────────────────
/** `forProof`, `at`, `slot`, `origin`, `times`: for the proofs on this Mac only; no setting and no argument reaches them. `at` is told each step. `alive`: called once a minute when it got on or has nothing to do. */
async function run({ argv, env, out, Client = PgClient, forProof = false, at = () => {}, slot, origin, times = {}, onStop = () => {}, alive = () => {} }) {
  const wrong = argv.find((a) => a !== '--allow-production');
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  const away = hosted(env, ALL).length > 0;
  if (!forProof && !away) { out('Refusing: these databases are on this Mac, where Postgres\'s own copy carries the return feed (back.js start). This program is for hosted ones. Nothing was changed'); return 2; }
  if (forProof && away) { out('Refusing: a proof never touches a hosted database'); return 2; }
  const refused = problems({ env, allowProduction: argv.includes('--allow-production'), needs: ALL });
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }
  out(`From the new side: ${describeTarget(env.DATABASE_URL)}`);
  out(`To the old side: ${describeTarget(env.OLD_DATABASE_URL)}`);

  const ctx = { env, Client, at, slot, origin, times: { ...TIMES, ...times }, me: randomUUID(), desk: null, stop: null, told: false, busySince: null, nothingToDo: null, counts: { rows: 0, transactions: 0, taken: 0, at: 0n }, open: { old: new Set(), new: new Set() } };
  const { times: { tick, quiet, limit, cut: grace } } = ctx;
  let wake = null;
  const rest = (ms) => (ctx.told ? null : Promise.race([pause(ms), new Promise((resolve) => { wake = resolve; })]));
  const cuts = [];
  onStop(() => {
    if (ctx.told) return;
    ctx.told = true;
    ctx.stop?.(new Rest('told to end'));
    wake?.();
    // Also while it connects. The new side later: there it still notes that it was told to end.
    cuts.push(setTimeout(() => cut(ctx.open.old), grace), setTimeout(() => { cut(ctx.open.old); cut(ctx.open.new); }, grace * 2.5));
  });
  let saw = false;
  let [does, printed, latest] = [null, 0, null];
  const troubles = new Map(); // what was said, and when
  const print = (text) => { out(text); printed = Date.now(); };
  const doing = (text) => { if (text !== does) print(text); does = text; };
  const trouble = (why) => {
    latest = why;
    if (Date.now() - (troubles.get(why) ?? -quiet) < quiet) return;
    print(why);
    troubles.set(why, Date.now());
  };
  const minute = setInterval(() => {
    const { rows, transactions, taken, at: upTo } = ctx.counts;
    const is = minuteOf({ transactions, taken, troubled: troubles.size > 0, nothingToDo: Boolean(ctx.nothingToDo?.()) });
    if (is.calm) troubles.clear();
    const has = `The old side has everything up to ${lsnText(upTo)}`;
    if (transactions) print(`Sent in the last minute: ${transactions} transaction(s), ${rows} row(s). ${has}`);
    else if (is.calm) print('Sending again.');
    else if (Date.now() - printed >= quiet) print(troubles.size ? `Still running, and trying again every few seconds. ${latest}` : does === 'Sending.' ? `Still running. Nothing new to send. ${has}` : `Still running. ${does}`);
    if (is.alive) alive();
    Object.assign(ctx.counts, { rows: 0, transactions: 0, taken: 0 });
  }, tick);
  try {
    while (!ctx.told) {
      let row = null;
      try {
        if (!ctx.desk) { ctx.desk = await connect(env.DATABASE_URL, { Client: known(piped(Client), ctx.open.new), limitMs: limit }); await ctx.desk.query('set synchronous_commit = on'); }
        row = await read(ctx.desk);
        if (!row && saw) { out('The feed was taken away with back.js end. There is nothing more to send.'); return 0; }
        saw ||= Boolean(row);
        if (!row?.wanted) { ctx.busySince = null; troubles.clear(); doing(row ? 'Standing still, as back.js stop said. Waiting for back.js start.' : 'No feed is set up yet. Waiting for back.js start.'); await rest(2000); continue; }
        doing('Sending.');
        await session(ctx, row);
      } catch (err) {
        if (err instanceof Rest) { ctx.busySince = null; await rest(300); continue; }
        // The slot is in use: by a person's status for a moment, by a sender that has just died, or by one that lives.
        const busy = err.code === '55006';
        ctx.busySince = busy ? ctx.busySince || Date.now() : null; // without a break: two looks of a person far apart are nobody's sender
        const other = busy && Date.now() - ctx.busySince > ctx.times.other;
        const why = other ? 'Another sender reads the feed. Only one may send, so this one ends.' : busy ? 'somebody else reads the feed just now' : `${err instanceof Say ? '' : `The ${err.side || 'new'} side: `}${safeError(err)}`;
        if (row && !busy) {
          // Not over the words of one that lives.
          await ctx.desk.query(`update ${TABLE} set errors = errors + $2, says = $3, ended = $4, heard_at = clock_timestamp() where sender = $1 or (not $4 and not exists (select 1 from pg_replication_slots where slot_name = '${BACK}' and active))`, [ctx.me, err.refused ? 1 : 0, why, err instanceof Halt])
            .catch(() => {});
        }
        if (other || err instanceof Halt) print(why); else trouble(why);
        if (other || err instanceof Halt) return 1;
        if (ctx.desk) { await drop(ctx.desk); ctx.desk = null; }
        await rest(ctx.times.again);
      }
    }
    if (ctx.desk) await ctx.desk.query(`update ${TABLE} set says = null, ended = true, heard_at = clock_timestamp() where sender = $1`, [ctx.me]).catch(() => {});
    out('Told to end. What is left stays on the new side until a sender runs again.');
    return 0;
  } finally {
    clearInterval(minute);
    if (ctx.desk) await drop(ctx.desk);
    cuts.forEach(clearTimeout);
  }
}

module.exports = { run, minuteOf, statement, isRefusal, notWhole };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  const { pasted } = require('./back');
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(pasted(line)), alive: () => console.log(JSON.stringify({ event: 'way-back.alive' })), onStop: (stop) => ['SIGTERM', 'SIGINT'].forEach((s) => process.on(s, stop)) }).then((code) => process.exit(code));
}
