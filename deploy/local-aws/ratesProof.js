#!/usr/bin/env node
/**
 * Proves on a real Postgres, through the real API over HTTP, that a therapist's rate sheet is saved
 * whole or not at all (0082, save_therapist_rates). About a minute each:
 *
 *   node deploy/local-aws/ratesProof.js            a database made by the migrations alone
 *   node deploy/local-aws/ratesProof.js upgraded   production's structure, upgraded and migrated
 *   node deploy/local-aws/ratesProof.js supabase   the migrations on Supabase's image
 *
 * The end that is expected of each part, written down before the first run:
 *   1  the first sheet                       200; it is active, with who made it
 *   2  one that begins on another day        200; only the new one is active, the old one ended today
 *   3  the same day again, one rate only     200; no new sheet, still active, the other rates as they were
 *      an ended sheet, saved again         200; it is the active one
 *      a rate sent as null (0084)          200; it is taken away, one that is not sent stays
 *      on a later day, without the package and couple rates
 *                                            200; the new sheet has them. Sent as {}, alone: 200; they are gone
 *   4  a wrong one (below zero, no date, no such therapist, no such id, an amount too large)
 *                                            400, 400, 404, 400, 500; every row as before
 *   5  the database fails while it makes the sheet, writes the rates, or ends the old one
 *                                            500 RATES_NOT_SAVED; every row as before, the old sheet active
 *   6  two people at the same moment         200, 200; one active sheet: two days → two sheets, one day → one
 *   7  0082 once more                        no row and no column differs
 *   8  an income entry of the finance page   201, and it is in the list
 *   9  a therapist gives an assessment session a time, and completes it
 *                                            200, with Google's event and the meeting's link; 200, with every text
 *
 * A database of its own (ownRun.js), removed at the end, pass or fail. Everybody is made up.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { ownRun } = require('./ownRun');
const standIns = require('./flowStandIns');
const { processes, running, koottSettings, startDatabase, removeDatabase, until } = require('./bookingFlow');

const WHICH = process.argv[2] || 'plain';
if (!['plain', 'upgraded', 'supabase'].includes(WHICH)) { console.error('Usage: node deploy/local-aws/ratesProof.js [upgraded | supabase]'); process.exit(1); }
const ROUNDS = 6;
const run = ownRun('koott-rates', { ...(WHICH === 'supabase' ? { supabase: [55702, 55703] } : { plain: [55700, 55701] }), ports: { api: 55704, outside: 55705, nearby: 55706, tap: 55707, site: 55708 } });
if (WHICH === 'upgraded') run.plain.production = true;
const KIND = WHICH === 'supabase' ? 'supabase' : 'plain';
const PORTS = run.ports;

let passed = 0;
let failed = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${WHICH} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 1500)}` : ''}`);
}
const istDay = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function prove(open) {
  const db = await startDatabase(KIND, run);
  const [main, holder] = [await open(db.DATABASE_URL), await open(db.DATABASE_URL)];
  const q = async (text, params) => (await main.query(text, params)).rows;
  const staff = crypto.randomUUID();
  await q("insert into public.users (id, email, role, password_hash) values ($1, 'finance@example.invalid', 'finance', 'x')", [staff]);
  let made = 0;
  const therapist = async () => {
    const id = crypto.randomUUID(); made += 1;
    await q("insert into public.psychologists (id, first_name, last_name, email, password_hash) values ($1, 'Sample', $2, $3, 'x')", [id, `T${made}`, `t${made}@example.invalid`]);
    return id;
  };
  const DAY = "to_char(effective_from at time zone 'UTC', 'YYYY-MM-DD')";
  const day = WHICH === 'upgraded' ? 'effective_from::text' : DAY;
  const ends = WHICH === 'upgraded' ? 'effective_to::text' : DAY.replace('from', 'to');
  const sheets = (id) => q(`select id, ${day} as begins, ${ends} as ends, is_active, commission_amounts, doctor_commission_packages, doctor_commission_followup::float8 as followup, doctor_commission_first_session::float8 as first, notes, created_by, updated_at::text from public.doctor_commissions where psychologist_id = $1 order by effective_from, id`, [id]);
  const active = (rows) => rows.filter((r) => r.is_active);

  const world = await standIns.start({ dir: run.folder, ports: PORTS, databaseApi: db.DATABASE_API_URL });
  const secret = () => crypto.randomBytes(18).toString('hex');
  const words = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
  const at = run[KIND];
  const ports = [at.dbPort, at.restPort, PORTS.api, PORTS.outside, PORTS.nearby, PORTS.tap].filter(Boolean);
  const koott = processes({ settings: koottSettings({ db, razorpay: world.razorpay, certFile: world.certFile, ports: PORTS, guardPorts: ports, made: words }), ports, dir: run.folder, guardLog: path.join(run.folder, 'outside.log'), name: 'rates' });
  try {
    await (await koott.api(PORTS.api)).ready;
    const token = jwt.sign({ userId: staff, role: 'finance', iat_ms: Date.now(), jti: secret() }, words.jwt, { algorithm: 'HS256', expiresIn: '1h' });
    const ask = async (method, target, body, as = token) => {
      const res = await fetch(`http://127.0.0.1:${PORTS.api}${target}`, {
        method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000),
        headers: { 'x-forwarded-for': '203.0.113.9', origin: `http://localhost:${PORTS.site}`, 'content-type': 'application/json', authorization: `Bearer ${as}` },
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const save = (id, body) => ask('PUT', `/api/finance/commissions/${id}`, body);
    const SHEET = { commission_amounts: { individual: 400 }, doctor_commission_first_session: 600, doctor_commission_followup: 700, doctor_commission_packages: { package_3_followup: 1800 } };

    // ── 1 to 3 ──
    const one = await therapist();
    const first = await save(one, { ...SHEET, effective_from: '2026-01-01', notes: 'first' });
    let rows = await sheets(one);
    check(first.status === 200 && first.body.data?.id === rows[0]?.id && rows.length === 1 && rows[0].is_active && rows[0].begins === '2026-01-01' && rows[0].created_by === staff && rows[0].followup === 700 && rows[0].doctor_commission_packages.package_3_followup === 1800, '1: the first sheet is saved and active, with who made it', [first, rows]);
    const second = await save(one, { ...SHEET, doctor_commission_followup: 800 });
    rows = await sheets(one);
    check(second.status === 200 && rows.length === 2 && !rows[0].is_active && rows[0].ends === istDay(0) && rows[1].is_active && rows[1].ends === null && rows[1].begins === istDay(0) && rows[1].followup === 800, '2: the second one is active, the first ended today', [second, rows]);
    const third = await save(one, { commission_amounts: { individual: 400 }, doctor_commission_followup: 900 });
    rows = await sheets(one);
    check(third.status === 200 && third.body.data?.is_active === true && rows.length === 2 && active(rows).length === 1 && rows[1].is_active && rows[1].followup === 900 && rows[1].first === 600 && rows[1].doctor_commission_packages.package_3_followup === 1800, '3: saved again the same day: the same sheet, still active; what was not sent stays', [third, rows]);

    const again = await save(one, { commission_amounts: { individual: 400 }, effective_from: '2026-01-01' });
    rows = await sheets(one);
    check(again.status === 200 && rows.length === 2 && rows[0].is_active && rows[0].ends === null && rows[0].followup === 700 && !rows[1].is_active, '3: an ended sheet saved again is the active one again', [again, rows]);

    // An emptied rate (0084)
    const emptied = await therapist();
    const PACKAGE = { doctor_commission_first_session_package: 1500, doctor_commission_followup_package: 1600 };
    const four = async (id) => (await q('select doctor_commission_first_session::float8 as a, doctor_commission_followup::float8 as b, doctor_commission_first_session_package::float8 as c, doctor_commission_followup_package::float8 as d, doctor_commission_packages as p from public.doctor_commissions where psychologist_id = $1 and is_active', [id]));
    await save(emptied, { ...SHEET, ...PACKAGE });
    const kept = await save(emptied, { commission_amounts: { individual: 400 } });
    const allKept = await four(emptied);
    const gone = await save(emptied, { commission_amounts: { individual: 400 }, doctor_commission_followup: null, doctor_commission_followup_package: null, doctor_commission_packages: {} });
    const twoGone = await four(emptied);
    check(kept.status === 200 && same(allKept, [{ a: 600, b: 700, c: 1500, d: 1600, p: { package_3_followup: 1800 } }]) && gone.status === 200 && same(twoGone, [{ a: 600, b: null, c: 1500, d: null, p: {} }]), '3: a rate sent as null is taken away on the same day, one that is not sent stays', [allKept, twoGone]);

    // Not sent on a later day; and the last field emptied (5.8)
    const later = await therapist();
    const RATES = { package_3_followup: 1800, couple_session: 900, couple_followup: 700 };
    await save(later, { ...SHEET, doctor_commission_packages: RATES, doctor_commission_individual: 850, effective_from: '2026-01-01' });
    const unsent = await save(later, { commission_amounts: { individual: 400 }, doctor_commission_first_session: 650, doctor_commission_followup: 750 });
    const carried = await q("select doctor_commission_packages as p, doctor_commission_individual::float8 as i, is_active as on from public.doctor_commissions where psychologist_id = $1 order by effective_from", [later]);
    check(unsent.status === 200 && carried.length === 2 && !carried[0].on && carried[1].on && carried[1].i === 850 && ['package_3_followup', 'couple_session', 'couple_followup'].every((k) => carried[1].p[k] === RATES[k]),
      '3: a sheet of a later day has the package and couple rates that were not sent', [unsent, carried]);
    const last = await save(later, { doctor_commission_packages: {} });
    const left = active(await sheets(later));
    check(last.status === 200 && left.length === 1 && same(left[0].doctor_commission_packages, {}) && left[0].commission_amounts.individual === 400 && left[0].followup === 750, '3: {} alone takes them away, and nothing else', [last, left]);

    // A rate nobody typed, sent back as null, stays empty on the same day and on a later one (5.8)
    const quiet = await therapist();
    const shown = async () => { const r = (await ask('GET', '/api/finance/commissions?listOnly=true')).body.data.commissions.find((x) => (x.psychologist_id || x.id) === quiet); return [r.rates_on_sheet, r.doctor_commission_first_session, r.doctor_commission_followup]; };
    await save(quiet, { commission_amounts: { individual: 400 }, doctor_commission_first_session: 600, effective_from: '2026-01-01' });
    const seen = [await shown()];
    for (const effective_from of ['2026-01-01', istDay(0)]) {
      const r = await save(quiet, { commission_amounts: { individual: 400 }, doctor_commission_first_session: 600, doctor_commission_followup: null, effective_from });
      seen.push(await shown(), r.status, (await four(quiet)).at(-1).b);
    }
    const EMPTY = [['doctor_commission_first_session'], 600, 600];
    check(same(seen, [EMPTY, EMPTY, 200, null, EMPTY, 200, null]), '3: a rate nobody typed, sent as null, stays empty on the same day and on a later one', seen);

    // ── 4: wrong ones ──
    const nobody = crypto.randomUUID();
    const all = () => q('select * from public.doctor_commissions order by id');
    const before = await all();
    const wrong = [
      ['below zero', await save(one, { commission_amounts: { individual: 400 }, doctor_commission_followup: -1 }), 400],
      ['no date', await save(one, { ...SHEET, effective_from: '31-02-2027' }), 400],
      ['no such therapist', await save(nobody, SHEET), 404],
      ['no id', await save('abc', SHEET), 400],
      ['an amount too large for the column', await save(one, { ...SHEET, effective_from: '2026-05-05', doctor_commission_followup: 1e13 }), 500],
    ];
    check(wrong.every(([, r, status]) => r.status === status && r.body?.success === false) && same(await all(), before), '4: wrong ones are refused and change no row', wrong.map(([n, r]) => [n, r.status, r.body?.message]));

    // ── 5: the database fails at each of the three writes ──
    await q("create function public.proof_stop() returns trigger language plpgsql as $$ begin raise exception 'made to fail' using errcode = 'P0001'; end $$");
    const STOPS = [
      ['while it makes the sheet', 'before insert on public.doctor_commissions for each row'],
      ['while it writes the rates', 'before update on public.doctor_commissions for each row when (new.is_active)'],
      ['while it ends the old one', 'before update on public.doctor_commissions for each row when (old.is_active and not new.is_active)'],
    ];
    for (const [where, when] of STOPS) {
      await q(`create trigger proof_stop ${when} execute function public.proof_stop()`);
      const r = await save(one, { ...SHEET, effective_from: '2026-06-06' });
      await q('drop trigger proof_stop on public.doctor_commissions');
      check(r.status === 500 && r.body.code === 'RATES_NOT_SAVED' && /not saved/.test(r.body.message) && same(await all(), before), `5: it fails ${where}: Finance is told, every row is as before`, [r, await sheets(one)]);
    }
    await q('drop function public.proof_stop()');

    // ── 6: two at the same moment, both waiting for the table ──
    for (const [name, days, sheetsAtEnd] of [['two days', ['2026-02-02', '2026-03-03'], 3], ['the same day', [istDay(0), istDay(0)], 2]]) {
      const bad = [];
      for (let i = 0; i < ROUNDS; i += 1) {
        const t = await therapist();
        await save(t, { ...SHEET, effective_from: '2026-01-01' });
        await holder.query('begin');
        await holder.query('lock table public.doctor_commissions in exclusive mode');
        const both = Promise.all(days.map((d, k) => save(t, { ...SHEET, effective_from: d, doctor_commission_followup: 801 + k })));
        await until('both to wait', async () => (await q("select count(distinct pid)::int as n from pg_locks where not granted"))[0].n >= 2);
        await holder.query('commit');
        const answers = await both;
        const end = await sheets(t);
        const on = active(end);
        if (!answers.every((r) => r.status === 200) || on.length !== 1 || end.length !== sheetsAtEnd || ![801, 802].includes(on[0].followup) || end.filter((r) => !r.is_active).some((r) => r.ends !== istDay(0))) bad.push({ answers: answers.map((r) => [r.status, r.body?.message]), end });
      }
      check(!bad.length, `6: two people at the same moment, ${name}, ${ROUNDS} times: one active sheet`, bad[0]);
    }

    // ── 7: 0082 again, and who may call it ──
    const columns = () => q("select column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' and table_name = 'doctor_commissions' order by 1");
    const [rowsThen, columnsThen] = [await all(), await columns()];
    await q(fs.readFileSync(path.join(__dirname, '../../supabase/migrations/0082_rates_and_missing_columns.sql'), 'utf8'));
    const by = columnsThen.find((c) => c.column_name === 'created_by');
    check(same([await all(), await columns()], [rowsThen, columnsThen]) && by.data_type === 'uuid' && by.is_nullable === 'YES' && by.column_default === null, '7: 0082 once more changes no row and no column; created_by is as production has it', by);
    const [may] = await q("select has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as signed, has_function_privilege('service_role', p.oid, 'execute') as koott from pg_proc p where p.proname = 'save_therapist_rates'");
    check(may.koott && !may.anon && !may.signed, '7: only koott-b may call it', may);

    // ── 8 ──
    const income = await ask('POST', '/api/finance/income', { date: istDay(0), income_source: 'Workshop', amount: 1200, description: 'Made up' });
    const list = await ask('GET', '/api/finance/income');
    check(income.status < 300 && Number(income.body.data?.amount) === 1200 && JSON.stringify(list.body.data || {}).includes(income.body.data.id), '8: an income entry is saved and in the list', [income, list.status]);

    // ── 9 ──
    const assessed = crypto.randomUUID();
    await q("insert into public.assessment_sessions (id, psychologist_id, status, session_number) values ($1, $2, 'pending', 2)", [assessed, one]);
    const therapistToken = jwt.sign({ userId: one, role: 'psychologist', iat_ms: Date.now(), jti: secret() }, words.jwt, { algorithm: 'HS256', expiresIn: '1h' });
    const row = async () => (await q('select * from public.assessment_sessions where id = $1', [assessed]))[0];
    const timed = await ask('POST', `/api/psychologists/assessment-sessions/${assessed}/schedule`, { scheduled_date: istDay(3), scheduled_time: '10:00:00' }, therapistToken);
    const withLink = await row();
    check(timed.status === 200 && withLink.status === 'booked' && /^https:\/\/meet\.google\.com\/flow-/.test(withLink.google_meet_link) && /^flowevent/.test(withLink.google_calendar_event_id), "9: an assessment session gets a time, and keeps Google's event and link", [timed.body?.message, withLink]);
    const done = await ask('POST', `/api/psychologists/sessions/${assessed}/complete`, { report: 'Made up report', summary: 'Made up summary', summary_notes: 'Made up notes' }, therapistToken);
    const end = await row();
    check(done.status === 200 && end.status === 'completed' && end.completion_date && end.report === 'Made up report' && end.session_summary === 'Made up summary' && /Made up notes/.test(end.session_notes), '9: and is completed, with its texts', [done.body, end]);
  } finally {
    await koott.stop();
    await world.stop();
  }
}

async function main() {
  const started = Date.now();
  const clients = [];
  const open = async (connectionString) => { const c = new Client({ connectionString, statement_timeout: 30000 }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  run.atEnd(() => { for (const child of running) child.kill('SIGKILL'); });
  try {
    await prove(open);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    removeDatabase(KIND, run);
    fs.rmSync(run.folder, { recursive: true, force: true });
  }
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

main();
