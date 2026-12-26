/**
 * Razorpay's notices about payments that are not of this website, or whose row is not here (story 7.3).
 *
 *   node deploy/local-aws/foreignPaymentsProof.js        (under a minute)
 *
 * A Postgres 17 of its own with production's structure, upgraded and migrated, two koott-b programs, and Razorpay, Google, mail and
 * WhatsApp played on this Mac (sessionWorkOutside.cjs, sessionWorkWorld.js). Every notice is signed and
 * goes through koott-b's own handler. Ours begins with an order of the site.
 *
 * Written down before the first run:
 *   not ours (each event, another receipt or no order)   200; no row in any table but the record of notices,
 *                                                        and one per refund koott-b does not know (priceBack.js)
 *   ours without its row, twice at once                  200; kept once; the row comes: booked and told once
 *   Razorpay does not answer                             200 within 4 seconds, kept; later known as not ours
 *   ours and foreign mixed, each twice                   200 each; one session for each of ours
 *   nobody tells of it, closed as failed or not          two jobs and a notice at once: one session, told once;
 *                                                        a foreign one in the same list: nothing
 *   another amount than ordered, told twice at once      200, one task for Finance, nothing booked or sent back
 *   the browser and the notice at once, paid in   one task for Finance, nothing booked or sent back. Razorpay
 *   dollars or partly sent back                  silent: the browser's payment is booked within 6 seconds
 *   before the opening, tables closed by the copy        nothing in the copy's tables. What else
 *                                                        happens is printed: why the webhook is made at the opening
 *   ours, its row not copied yet                         200, kept; booked once when the row is there
 *   after it, a payment the old system finished          200, nothing booked or sent again
 *   0090 again                                           nothing changes; taken back: 200 and 500 as before it
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');

const CODE = path.resolve(process.env.CODE || path.join(__dirname, '..', '..'));
const SECRET = 'proof-only';

if (process.argv[2] === 'koott-b') {
  require('./sessionWorkOutside.cjs');
  const at = (m) => require(path.join(CODE, m));
  const handlers = { order: at('controllers/paymentController').createPaymentOrder, notice: at('controllers/razorpayWebhookController').handleRazorpayWebhook, browser: at('controllers/paymentController').handlePaymentSuccess };
  const calls = { look: () => at('services/unknownPayments').lookAgain(), late: () => at('services/latePayments').askForPayments(Date.now(), { withoutRow: true }), sweep: () => at('services/sessionCreationService').sweepUnfinishedBookings({ leaveMs: 0, againMs: 200 }) };
  const handle = (fn, req) => new Promise((resolve, reject) => {
    const begun = Date.now();
    const res = { statusCode: 200, headersSent: false, locals: {}, status(c) { this.statusCode = c; return this; }, set() { return this; }, setHeader() { return this; }, on() { return this; }, json(body) { resolve({ status: this.statusCode, body, ms: Date.now() - begun }); return this; } };
    Promise.resolve(fn({ params: {}, query: {}, headers: {}, get: () => undefined, ip: '127.0.0.1', originalUrl: '/', method: 'POST', ...req }, res)).catch(reject);
  });
  process.on('message', async ({ n, call, arg }) => {
    let answer;
    try { answer = handlers[call] ? await handle(handlers[call], arg) : await calls[call](); } catch (e) { answer = { threw: e.message }; }
    process.send({ n, answer });
  });
  process.send({ ready: true });
  return;
}

const { Client } = require('pg');
const stack = require('./stack');
const { readTables, rowFor } = require('./sampleRows');
const { of, outside, world, interakt, listen } = require('./sessionWorkWorld').make();

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 2500)}` : ''}`);
};
const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const running = new Set();
const logs = [];
let settings;

async function koott(more = {}) {
  const child = fork(__filename, ['koott-b'], { cwd: CODE, silent: true, execArgv: ['-r', path.join(__dirname, '../../__tests__/support/noDotenv.cjs')], env: { ...settings, ...more } });
  running.add(child);
  child.on('exit', () => running.delete(child));
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => logs.push(String(d))));
  const waiting = new Map();
  let n = 0;
  await new Promise((resolve, reject) => {
    child.on('exit', () => reject(new Error(`koott-b ended ${logs.join('').slice(-1500)}`)));
    child.on('message', (m) => { if (m.ready) resolve(); else { waiting.get(m.n)(m.answer); waiting.delete(m.n); } });
  });
  return (call, arg) => new Promise((resolve) => { n += 1; waiting.set(n, resolve); child.send({ n, call, arg }); });
}

async function prove(db) {
  let line = Promise.resolve();
  const q = async (text, values) => { const asked = line.then(() => db.query(text, values)); line = asked.catch(() => {}); return (await asked).rows; };
  const tables = new Map((await readTables(db)).map((t) => [t.name, t]));
  const add = async (name, more) => {
    const row = { ...rowFor(tables.get(name), {}), ...more };
    const names = Object.keys(row);
    return (await q(`insert into public."${name}" (${names.map((k) => `"${k}"`)}) values (${names.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row)))[0];
  };
  const DAY = new Date(Date.now() + 330 * 60000 + 20 * 864e5).toISOString().slice(0, 10);
  for (const name of ['Finance', 'Operations']) if (!(await q('select 1 from teams where name = $1', [name])).length) await add('teams', { name });
  const [a, b] = [await koott(), await koott()];

  let last = 0;
  const id = (what) => `${what}_${crypto.randomBytes(7).toString('hex')}`;
  const paid = (order, rupees, more) => {
    const p = { id: id('pay'), order_id: order, amount: rupees * 100, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, created_at: Math.floor(Date.now() / 1000), email: 'private@example.test', contact: '+910000000009', notes: { name: 'Private Person' }, ...more };
    outside.payments.set(p.id, p);
    return p;
  };
  /** An order the site makes, and its payment. */
  async function ours({ by = a, plan = null } = {}) {
    last += 1;
    const t = await add('psychologists', { first_name: 'Anil', last_name: 'Test', email: `anil${last}@example.test`, phone: `+9190000${String(last).padStart(5, '0')}`, individual_session_price: 1500, is_active: true, shown_on_site: true, slug: `anil-${last}`, designation: 'Counselling Psychologist', google_calendar_credentials: null });
    await add('users', { email: t.email, role: 'psychologist' });
    await add('availability', { psychologist_id: t.id, date: DAY, time_slots: JSON.stringify(['10:00 AM', '11:00 AM', '12:00 PM']) });
    const user = await add('users', { email: `client${last}@example.test`, role: 'client' });
    const client = await add('clients', { user_id: user.id, first_name: `Meera${last}x`, last_name: 'Test', phone_number: `+9190001${String(last).padStart(5, '0')}` });
    const made = await by('order', { user: { id: user.id, role: 'client', client_id: client.id, email: user.email }, body: {
      psychologistId: t.id, scheduledDate: DAY, scheduledTime: '11:00:00', clientName: client.first_name, clientEmail: user.email, clientPhone: client.phone_number, clientTimeZone: 'Asia/Kolkata',
      packageId: 'individual', sessionType: 'Individual Session', amount: 1500, ...(plan && { planSlug: plan.slug, amount: plan.price }),
    } });
    if (made.status !== 200) throw new Error(`create-order: ${JSON.stringify(made)}`);
    const order = made.body.data.orderId;
    return { n: last, therapist: t.id, client: client.id, order, pay: paid(order, made.body.data.amountInPaise / 100) };
  }
  const send = (p, event, payload) => {
    const rawBody = JSON.stringify({ entity: 'event', event, payload });
    return p('notice', { rawBody, body: JSON.parse(rawBody), headers: { 'x-razorpay-event-id': id('evt'), 'x-razorpay-signature': crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex') } });
  };
  const captured = (p, payment) => send(p, 'payment.captured', { payment: { entity: payment } });
  /** Every table's number of rows and its rows' text, but for the record that a notice came. */
  const NOTICES = ['user_interaction_logs', 'audit_logs'];
  const all = async () => {
    const out = {};
    for (const t of tables.keys()) if (!NOTICES.includes(t)) [out[t]] = (await q(`select count(*)::int as n, md5(coalesce(string_agg(x::text, '' order by x::text), '')) as h from public."${t}" x`)).map((r) => `${r.n} ${r.h}`);
    return out;
  };
  const changed = (x, y) => Object.keys(y).filter((t) => x[t] !== y[t]);
  const sessions = async (c) => (await q('select id from sessions where client_id = $1', [c.client])).length;
  const told = (c) => [of(c.n).mails.length, of(c.n).whatsapps.length];
  const finish = async (list) => { for (let i = 0; i < 60 && list.some((c) => told(c)[0] < 3 || told(c)[1] < 2); i += 1) { await sleep(250); if (i % 8 === 7) await a('sweep'); } };

  // ── Not ours ─────────────────────────────────────────────────────────────────────────────────
  outside.orders.set('order_wix1', { id: 'order_wix1', receipt: 'wix-0001', notes: { clientName: 'Private Person' } });
  outside.orders.set('order_link1', { id: 'order_link1', receipt: null, notes: [] });
  const wix = paid('order_wix1', 2000);
  const refund = (more) => ({ refund: { entity: { id: 'rfnd_x', payment_id: wix.id, amount: 200000, status: 'processed', notes: [], ...more } } });
  const FOREIGN = [
    ['payment.captured', { payment: { entity: wix } }], ['payment.captured', { payment: { entity: paid('order_link1', 900) } }], ['payment.captured', { payment: { entity: paid(null, 900) } }],
    ['order.paid', { payment: { entity: wix }, order: { entity: outside.orders.get('order_wix1') } }], ['payment.failed', { payment: { entity: { ...wix, status: 'failed' } } }], ['payment.failed', { payment: { entity: { ...wix, order_id: null, status: 'failed' } } }],
    ['refund.created', { ...refund(), payment: { entity: wix } }], ['refund.processed', { ...refund(), payment: { entity: { ...wix, status: 'refunded', amount_refunded: 200000 } } }],
    ['refund.processed', { ...refund({ amount: 50000 }), payment: { entity: { ...wix, amount_refunded: 50000 } } }], ['refund.failed', { ...refund({ status: 'failed' }), payment: { entity: wix } }],
  ];
  const [before, from] = [await all(), logs.length];
  const answers = [];
  for (const [event, payload] of FOREIGN) answers.push(await send(a, event, payload), await send(b, event, payload));
  await sleep(500);
  is([answers.map((r) => r.status).filter((s) => s !== 200), changed(before, await all())], [[], []], `${FOREIGN.length} foreign notices, each twice: 200, and no table changed (slowest ${Math.max(...answers.map((r) => r.ms))} ms)`);
  check(!/Private Person|private@|910000000009/.test(logs.slice(from).join('')), '  no name, address or number in the log');
  check(!outside.asked.includes('refund'), '  nothing is sent back');
  const kept = await q("select details from audit_logs where resource = 'payment' and resource_id = $1", [wix.id]);
  is([kept.map((r) => r.details.state).sort(), /Private|@|\+91/.test(JSON.stringify(kept))], [['failed', 'processed'], false], '  its refund is in the change log once for each state, numbers only');

  // ── Ours, its row comes later ────────────────────────────────────────────────────────────────
  const late = await ours();
  const [row] = await q('select to_jsonb(p) as r from payments p where razorpay_order_id = $1', [late.order]);
  await q('delete from slot_locks where order_id = $1', [late.order]); // as the copy: it does not bring the hold
  await q('delete from payments where razorpay_order_id = $1', [late.order]);
  const two = await Promise.all([captured(a, late.pay), captured(b, late.pay)]);
  const lines = await q('select * from unknown_payments');
  is([two.map((r) => r.status), lines.length, lines[0]?.is_ours, await sessions(late)], [[200, 200], 1, true, 0], 'ours without its row, told twice at once: kept once');
  await a('look');
  await q('insert into payments select * from jsonb_populate_record(null::payments, $1)', [row.r]);
  await Promise.all([a('look'), b('look'), captured(b, late.pay)]);
  await a('look');
  await finish([late]);
  is([await sessions(late), told(late), (await q('select ended from unknown_payments'))[0].ended], [1, [3, 2], 'handled'], '  the row comes, two jobs and a repeated notice at once: one session, 3 emails and 2 WhatsApp messages');

  // ── Razorpay does not answer ─────────────────────────────────────────────────────────────────
  outside.razorpaySilent = true;
  const quiet = await captured(a, paid('order_wix1', 700));
  outside.razorpaySilent = false;
  check(quiet.status === 200 && quiet.ms < 4000, `Razorpay does not answer: kept, 200 after ${quiet.ms} ms`, quiet);
  await b('look');
  is([(await q('select ended from unknown_payments where is_ours is null')).map((r) => r.ended), (await q("select 1 from tasks where auto_key like 'paid-unknown:%'")).length], [['foreign'], 0], '  it answers again: not ours, no task');

  // ── Mixed ────────────────────────────────────────────────────────────────────────────────────
  const some = [];
  for (let i = 0; i < 6; i += 1) some.push(await ours());
  const day = [...some.flatMap((c, i) => [captured(i % 2 ? a : b, c.pay), send(i % 2 ? b : a, 'order.paid', { payment: { entity: c.pay }, order: { entity: outside.orders.get(c.order) } })]), ...FOREIGN.flatMap(([e, p]) => [send(a, e, p), send(b, e, p)])];
  const got = await Promise.all(day);
  await finish(some);
  is([got.filter((r) => r.status !== 200).length, await Promise.all(some.map(sessions)), some.map(told)], [0, some.map(() => 1), some.map(() => [3, 2])], `6 of ours and ${FOREIGN.length} foreign ones, each twice, all at once: one session each, told once (slowest ${Math.max(...got.map((r) => r.ms))} ms)`);

  // ── Nobody tells koott-b, and another amount ─────────────────────────────────────────────────
  const [waits, shut, odd] = [await ours(), await ours(), await ours()];
  const TEN_AGO = Math.floor(Date.now() / 1000) - 600;
  waits.pay.created_at = TEN_AGO;
  shut.pay.created_at = TEN_AGO;
  paid('order_wix1', 300, { created_at: TEN_AGO });
  await q("update payments set status = 'failed', completed_at = now() where razorpay_order_id = $1", [shut.order]); // as slot-lock-cleanup
  await q("update slot_locks set status = 'EXPIRED' where order_id = $1", [shut.order]);
  const unknown = async () => (await q('select count(*)::int as n from unknown_payments'))[0].n;
  const had = await unknown();
  outside.razorpaySilent = true;
  const silent = await a('late');
  outside.razorpaySilent = false;
  check(/no answer in time/.test(silent.threw || ''), 'Razorpay does not answer the list: the job says so', silent);
  const runs = await Promise.all([a('late'), b('late'), captured(b, shut.pay)]);
  await a('late');
  await finish([waits, shut]);
  is([runs.filter((r) => r.threw), await Promise.all([waits, shut].map(sessions)), [waits, shut].map(told), await unknown() - had], [[], [1, 1], [[3, 2], [3, 2]], 0], 'nobody told koott-b, one still open and one closed as failed: two jobs and a notice at once, one session each, told once; the foreign one leaves nothing');
  const less = { ...odd.pay, amount: 100000 };
  const said = [...await Promise.all([captured(a, less), captured(b, less)]), await captured(a, less)];
  const [{ status: is2, id: rowId }] = await q('select id, status from payments where razorpay_order_id = $1', [odd.order]);
  is([said.map((r) => r.status), await sessions(odd), is2, (await q('select 1 from tasks where auto_key = $1', [`paid-nothing:${rowId}`])).length, (await q('select 1 from refund_requests where payment_id = $1', [rowId])).length], [[200, 200, 200], 0, 'success', 1, 0], 'another amount than ordered, told three times: 200, one task for Finance, nothing booked or sent back');

  // ── The browser comes first, and what was paid is not as ordered ─────────────────────────────
  const browser = (p, c) => p('browser', { body: { razorpay_order_id: c.order, razorpay_payment_id: c.pay.id, razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${c.order}|${c.pay.id}`).digest('hex') } });
  for (const [what, more] of [['in dollars', { currency: 'USD' }], ['partly sent back', { amount_refunded: 50000 }]]) {
    for (const together of [false, true]) {
      const c = await ours();
      Object.assign(c.pay, more);
      const first = await Promise.all([browser(a, c), ...(together ? [captured(b, c.pay)] : [])]);
      await captured(b, c.pay);
      const [r] = await q("select p.status, (select count(*)::int from tasks t where t.auto_key = 'paid-nothing:' || p.id) as tasks, (select count(*)::int from refund_requests f where f.payment_id = p.id) as back from payments p where razorpay_order_id = $1", [c.order]);
      is([await sessions(c), r, first.some((x) => x.body?.data?.sessionId)], [0, { status: 'success', tasks: 1, back: 0 }, false], `the browser ${together ? 'and the notice at once' : 'first'}, paid ${what}: one task for Finance, nothing booked or sent back`);
    }
  }
  const slug = `four-${id('p').slice(-6)}`;
  await add('plans', { slug, name: 'Four sessions', kind: 'package', price: 5200, session_count: 4, validity_days: 60, status: 'on_sale', therapist_types: ['counselling'] });
  const gst = await koott({ GST_MODE: 'added' });
  const KINDS = [['a plan', () => ours({ plan: { slug, price: 5200 } }), a, 5200], ['GST added', () => ours({ by: gst }), gst, 1770], ['a payment that names no client', async () => { const c = await ours(); await q('update payments set client_id = null where razorpay_order_id = $1', [c.order]); return c; }, a, 1500]];
  for (const [what, make, by, whole] of KINDS) {
    for (const [how, more] of [['in dollars', () => ({ currency: 'USD' })], ['with another amount', () => ({ amount: 100000 })], ['partly sent back', () => ({ amount_refunded: 50000 })]]) {
      const c = await make();
      Object.assign(c.pay, more());
      await Promise.all([browser(by, c), captured(b, c.pay)]);
      await captured(b, c.pay);
      const [r] = await q("select p.amount::int as amount, p.status, (select count(*)::int from tasks t where t.auto_key = 'paid-nothing:' || p.id) as tasks, (select count(*)::int from client_packages k where k.payment_id = p.id) as plans from payments p where razorpay_order_id = $1", [c.order]);
      is([await sessions(c), r], [0, { amount: whole, status: 'success', tasks: 1, plans: 0 }], `${what}, paid ${how}: one task for Finance, nothing booked or granted`);
    }
    const c = await make();
    if (what === 'a payment that names no client') continue;
    const [r] = [await browser(by, c), await captured(b, c.pay)];
    const [{ n }] = await q('select count(*)::int as n from client_packages where client_id = $1', [c.client]);
    if (what !== 'a plan') await finish([c]);
    is([r.status, await sessions(c), n], [200, what === 'a plan' ? 0 : 1, what === 'a plan' ? 1 : 0], `${what}, paid as ordered: ${what === 'a plan' ? 'granted' : 'booked'} once`);
  }
  const unpaid = await ours();
  unpaid.pay.status = 'failed';
  const no = await browser(a, unpaid);
  const before2 = await sessions(unpaid);
  unpaid.pay.status = 'captured';
  await captured(b, unpaid.pay);
  await finish([unpaid]);
  is([no.status, no.body.code, before2, await sessions(unpaid)], [402, 'NOT_PAID', 0, 1], 'Razorpay calls it failed: not booked; paid after all, the notice books it');
  const unasked = await ours();
  outside.razorpaySilent = true;
  const alone = await browser(a, unasked);
  outside.razorpaySilent = false;
  await captured(b, unasked.pay);
  await finish([unasked]);
  is([alone.status, alone.ms < 6000, await sessions(unasked), told(unasked)], [200, true, 1, [3, 2]], `Razorpay is silent while the browser waits: booked and told once (${alone.ms} ms)`);

  // The site's own work of the orders above is done: nothing else writes from here on
  await sleep(1500);

  // ── Before the opening: the old system leads, the copy fills the tables ──────────────────────
  const turn = async (how) => { for (const { t } of await q("select tgrelid::regclass::text as t from pg_trigger where tgname = 'copy_refuses_writes'")) await q(`alter table ${t} ${how} trigger copy_refuses_writes`); };
  const old = {};
  for (const name of ['open', 'taken', 'past', 'done']) { old[name] = await ours(); await q('delete from slot_locks where order_id = $1', [old[name].order]); }
  const theirs = async (c, client, more) => (await add('sessions', { client_id: client, psychologist_id: c.therapist, scheduled_date: DAY, scheduled_time: '11:00:00', status: 'booked', session_type: 'individual', payment_id: null, price: 1500, ...more })).id;
  await theirs(old.taken, some[0].client);
  await q("update payments set razorpay_params = jsonb_set(razorpay_params::jsonb, '{notes,scheduledDate}', '\"2026-01-05\"') where razorpay_order_id = $1", [old.past.order]);
  const pay = (await q('select id from payments where razorpay_order_id = $1', [old.done.order]))[0].id;
  const s = await theirs(old.done, old.done.client, { payment_id: pay });
  await q("update payments set status = 'success', session_id = $1, razorpay_payment_id = $2 where id = $3", [s, old.done.pay.id, pay]);
  const early = await ours();
  const [[earlyRow]] = [await q('select to_jsonb(p) as r from payments p where razorpay_order_id = $1', [early.order])];
  await q('delete from slot_locks where order_id = $1', [early.order]);
  await q('delete from payments where razorpay_order_id = $1', [early.order]);
  await sleep(500);
  await turn('enable');
  const COPIED = (await q("select tgrelid::regclass::text as t from pg_trigger where tgname = 'copy_refuses_writes'")).map((r) => r.t.replace(/^public\./, ''));
  check(COPIED.includes('payments') && COPIED.includes('sessions'), `${COPIED.length} tables are closed by the copy`);
  for (const [name, what] of [['open', 'not booked yet'], ['taken', 'its time has another booking'], ['past', 'its time has passed'], ['done', 'booked by the old system']]) {
    const c = old[name];
    const was = await all();
    outside.asked.length = 0;
    const r = await captured(a, c.pay);
    await sleep(700);
    const now = changed(was, await all());
    is(now.filter((t) => COPIED.includes(t)), [], `before the opening, ${what}: nothing in the copy’s tables`);
    console.log(`       answer ${r.status}; emails and WhatsApp ${told(c).join(' and ')}; other tables changed: ${now.join(', ') || 'none'}; money sent back: ${outside.asked.includes('refund') ? 'YES' : 'no'}`);
  }
  const back = await send(a, 'refund.processed', { refund: { entity: { id: 'rfnd_old', payment_id: old.done.pay.id, amount: 150000, status: 'processed', notes: [] } }, payment: { entity: { ...old.done.pay, status: 'refunded', amount_refunded: 150000 } } });
  is((await q('select status from payments where id = $1', [pay]))[0].status, 'success', `before the opening, a refund made in the old system: nothing written (answer ${back.status})`);
  const noRow = await all();
  const kept0 = await captured(a, early.pay);
  await a('look');
  is([kept0.status, changed(noRow, await all())], [200, ['unknown_payments']], 'before the opening, ours and its row is not copied yet: 200, kept, and nothing else written');
  // The copy brings the row, past its own trigger
  await turn('disable');
  await q('insert into payments select * from jsonb_populate_record(null::payments, $1)', [earlyRow.r]);
  await a('look');
  await finish([early]);
  is([await sessions(early), told(early), (await q('select ended from unknown_payments where razorpay_payment_id = $1', [early.pay.id]))[0]?.ended], [1, [3, 2], 'handled'], '  its row is there and the tables are open: booked and told once');
  const was = await all();
  const again = await captured(a, old.done.pay);
  await sleep(500);
  is([again.status, await sessions(old.done), told(old.done), changed(was, await all()).filter((t) => t !== 'payments')], [200, 1, [0, 0], []], 'after the opening, a payment the old system booked: 200, no second session, nobody told');
  const open = await captured(a, old.open.pay);
  await finish([old.open]);
  is([open.status, await sessions(old.open), told(old.open)], [200, 1, [3, 2]], 'after the opening, one the old system had not finished: booked and told once');

  const rights = await q("select r, array(select p from unnest(array['select', 'insert', 'update', 'delete']) p where has_table_privilege(r, 'public.unknown_payments', p)) as may from unnest(array['anon', 'authenticated', 'service_role']) r");
  is(rights.map((r) => r.may), [[], [], ['select', 'insert', 'update', 'delete']], 'unknown_payments: the service role’s only');
  check(!/Private|example\.test|\+91/.test(JSON.stringify(await q('select * from unknown_payments'))), 'no name, address or number in unknown_payments');

  // ── The change of the database itself: again, and taken back ─────────────────────────────────
  const sql = fs.readFileSync(path.join(CODE, 'supabase/migrations/0090_unknown_payments.sql'), 'utf8');
  const shape = () => q("select (select count(*)::int from unknown_payments) as n, (select relacl::text from pg_class where oid = 'public.unknown_payments'::regclass) as acl, (select relrowsecurity from pg_class where oid = 'public.unknown_payments'::regclass) as rls, (select count(*)::int from pg_constraint where conrelid = 'public.unknown_payments'::regclass) as rules, (select count(*)::int from pg_index where indrelid = 'public.unknown_payments'::regclass) as indexes");
  const once = await shape();
  await q(sql);
  is(await shape(), once, `0090 again, with ${once[0].n} rows there: nothing changes`);
  await q(/^-- {3}(drop table .*;)$/m.exec(sql)[1]);
  const gone = await ours();
  await q('delete from payments where razorpay_order_id = $1', [gone.order]);
  is([(await captured(a, wix)).status, (await captured(a, gone.pay)).status, (await a('look')).open], [200, 500, 0], 'without 0090: not ours 200, ours without its row 500 (Razorpay repeats it), the job does not stop');
}

(async () => {
  let db;
  const run = require('./ownRun').ownRun('koott-foreign-paid', { plain: [55882, 55883] });
  run.plain.production = true; // the database the copy fills
  run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
  try {
    const ports = [await listen(world), await listen(interakt)];
    const s = stack.start(run.plain, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, NODE_ENV: 'test', LIVE_JOBS: 'on', KOOTT_ENV: 'local', TZ: 'UTC', CODE,
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
      RAZORPAY_TEST_KEY_ID: 'rzp_test_proof', RAZORPAY_TEST_KEY_SECRET: SECRET, RAZORPAY_TEST_WEBHOOK_SECRET: SECRET,
      EMAIL_USER: 'koott@example.test', EMAIL_PASSWORD: 'none', EMAILS_OFF: 'off', COMPANY_ADMIN_EMAIL: 'staff@example.test',
      GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'robot@example.test', private_key: 'made-up' }),
      INTERAKT_API_KEY: 'made-up', OUTSIDE_PORT: String(ports[0]), INTERAKT_PORT: String(ports[1]),
    };
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    await prove(db);
  } catch (err) {
    check(false, `stopped: ${err.stack}`, logs.join('').slice(-2500));
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    [world, interakt].forEach((server) => { server.closeAllConnections(); server.close(); });
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exitCode = failed ? 1 : 0;
})();
