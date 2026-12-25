#!/usr/bin/env node
/**
 * No payment of the switch's pause is lost (story 2.3, criterion 6). Three looks; none writes anything.
 *
 *   node scripts/switch/payments.js open [--old] [--wait 15m]
 *        before the pause: payments that were begun and are not finished. With --wait it looks again
 *        every 15 seconds until none can finish by itself any more, or the time is over
 *   node scripts/switch/payments.js counts
 *        on the new database, before any job runs: open payments, which the jobs would ask Razorpay
 *        about and book or send back (must be 0), and paid ones without a session
 *   node scripts/switch/payments.js check [--old] --from <moment> [--to <moment>]
 *        after the opening: asks Razorpay for every payment of that time and compares each with our rows.
 *        Take --from a day before the pause: Razorpay lists a payment by the moment it was begun, and a
 *        slow bank can finish it hours later. Run it once more the next day, with the same --from.
 *        A moment names its clock: 2027-01-10T01:00+05:30. Without --to: until now
 *
 *   --old                look at the old database (OLD_DATABASE_URL), else the new one (DATABASE_URL)
 *   --allow-production   needed for production, by the rules of scripts/migrate.js
 *
 * Exit code: 0 nothing to do; 1 the list is not empty; 2 it could not look, so nothing is known. A list is
 * whole only with its last line, "End of the list".
 *
 * The one Razorpay account also takes the payments of the public Wix site and of payment links. A payment
 * is ours when a row of ours names it or its order, or when its order has our receipt
 * (config/razorpay.js, OUR_RECEIPT). Those that are not are only counted.
 *
 * Printed are ids, amounts and moments: no name, address, number or note, and no key.
 */
const { describeTarget } = require('../migrate');
const { problems } = require('../database-copy/sides');

const MINUTE = 60e3;
const LOOK_AGAIN_MS = 15e3;
/** Past this no client is still paying, and no job closes it: it was left open. */
const STILL_PAYING = 60 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const PAGE = 100; // the most Razorpay gives at once

/** A refusal or a failure in our own words. The text of any other error is not printed: it can hold an address. */
class Say extends Error {}

const inr = (rupees) => `₹${Number(rupees).toLocaleString('en-IN')}`;
const clock = (ms) => `${new Date(ms + 330 * MINUTE).toISOString().slice(0, 19).replace('T', ' ')} IST`;

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const usage = 'Usage: payments.js open [--old] [--wait 15m] | counts | check [--old] --from <moment> [--to <moment>]   (production: --allow-production)';
  const takes = { open: ['--old', '--wait'], counts: [], check: ['--old', '--from', '--to'] }[mode];
  if (!takes) throw new Say(usage);
  const args = { mode, old: false, allowProduction: false, waitMs: 0 };
  for (let i = 0; i < rest.length; i += 1) {
    const [name, given] = rest[i].split(/=(.*)/s);
    const value = () => { if (given === undefined) i += 1; return given ?? rest[i] ?? ''; };
    if (rest[i] === '--allow-production') args.allowProduction = true;
    else if (!takes.includes(name)) throw new Say(`unknown argument ${name}. ${usage}`);
    else if (name === '--old') args.old = true;
    else if (name === '--wait') {
      const [, n] = /^(\d{1,3})m$/.exec(value()) || [];
      if (!n) throw new Say('--wait needs minutes, such as 15m');
      args.waitMs = n * MINUTE;
    } else {
      const text = value();
      const at = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(text) ? Date.parse(text) : NaN;
      if (Number.isNaN(at)) throw new Say(`${name} needs a moment with its clock, such as 2027-01-10T01:00+05:30 or 2027-01-09T19:30Z`);
      args[name.slice(2)] = at;
    }
  }
  if (mode === 'check' && args.from === undefined) throw new Say('check needs --from: a day before the pause began');
  return args;
}

// ── The database: reading only ───────────────────────────────────────────────────────────────
/** One look: a transaction in which Postgres itself refuses every write, and hides no row in silence. */
async function look(client, work) {
  await client.query('begin transaction isolation level repeatable read read only');
  try {
    await client.query('set local row_security = off');
    return await work((sql, params) => client.query(sql, params).then((r) => r.rows));
  } finally {
    await client.query('rollback').catch(() => {});
  }
}

/** The two databases have different columns: a mix-up would answer 0 and mean nothing. */
async function rightSide(q, old) {
  const [{ is_new: isNew }] = await q("select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'payments' and column_name = 'plan_id') as is_new");
  if (isNew === old) throw new Say(old ? 'OLD_DATABASE_URL is a new database: its payments have plan_id' : 'DATABASE_URL is not the new database: its payments have no plan_id. For the old one: --old');
}

/** The ages and the time asked of Razorpay hang on this machine's clock: a wrong one would leave payments out. */
async function rightClock(q, now) {
  const before = now();
  const [{ clock: there }] = await q('select extract(epoch from clock_timestamp()) * 1000 as clock');
  const off = Math.max(before - Number(there), Number(there) - now());
  if (!(off <= 30e3)) throw new Say(`this machine's clock is ${Math.round(off / 1000)} seconds away from the database's. Set it right first`);
}

/** to_jsonb(p)->>'x' is empty, and no error, where a side does not have the column. */
const field = (name, row = 'p') => `to_jsonb(${row})->>'${name}'`;
const ORDER = `coalesce(p.razorpay_order_id, case when ${field('provider_order_id')} like 'order\\_%' then ${field('provider_order_id')} end)`;
const PAID_AS = `coalesce(${field('razorpay_payment_id')}, case when ${field('provider_payment_id')} like 'pay\\_%' then ${field('provider_payment_id')} end)`;

// ── Razorpay: two questions, and no way to ask for more ──────────────────────────────────────
function askRazorpay({ env, settings, sleep }) {
  const isProduction = require('../../config/env').koottEnv(env) === 'production';
  if (settings.RAZORPAY_USE_PRODUCTION !== isProduction) {
    throw new Say(isProduction ? 'KOOTT_ENV is production, but RAZORPAY_USE_PRODUCTION is off: the test account knows none of its payments' : 'RAZORPAY_USE_PRODUCTION is on, but KOOTT_ENV does not say production');
  }
  // The setting only says which key is meant. A test key there would read an account without a real payment.
  const live = String((isProduction ? settings.RAZORPAY_PROD_KEY_ID : settings.RAZORPAY_TEST_KEY_ID) || '').startsWith('rzp_live_');
  if (live !== isProduction) throw new Say(isProduction ? 'RAZORPAY_PROD_KEY_ID is not a live key (rzp_live_…)' : 'RAZORPAY_TEST_KEY_ID is a live key, and KOOTT_ENV does not say production');
  const { log } = console;
  let api;
  console.log = () => {}; // config/razorpay.js tells its settings each time
  try { api = require('../../config/razorpay').getRazorpayInstance(); } catch { throw new Say('Razorpay\'s keys are not set'); } finally { console.log = log; }
  /** Again after a moment when it is busy or silent. Never the error's own text. */
  async function ask(question) {
    for (let i = 1; ; i += 1) {
      let timer;
      try {
        return await Promise.race([question(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('silent')), 20e3); })]);
      } catch (err) {
        const code = Number(err?.statusCode) || 0;
        const passing = !code || code === 429 || code >= 500;
        if (!passing || i === 4) throw Object.assign(new Say(`Razorpay ${code ? `answered ${code}` : 'did not answer'}${code === 401 ? ' (are the keys right?)' : ''}`), { code });
        await sleep(i * 1000);
      } finally { clearTimeout(timer); }
    }
  }
  return {
    /**
     * Every payment begun from..to, whatever became of it. New ones come first, so one that arrives meanwhile
     * moves a page on: seen twice, never missed. Only an empty page is the end: a short one proves nothing.
     */
    async payments(from, to) {
      const all = new Map();
      let nothingNew = 0;
      for (let skip = 0; ;) {
        const { items } = (await ask(() => api.payments.all({ from: Math.floor(from / 1000), to: Math.ceil(to / 1000), count: PAGE, skip }))) || {};
        if (!Array.isArray(items)) throw new Say('Razorpay gave no list of payments');
        if (!items.length) return [...all.values()].sort((a, b) => a.created_at - b.created_at);
        const before = all.size;
        items.forEach((p) => all.set(p.id, p));
        nothingNew = all.size > before ? 0 : nothingNew + 1;
        if (nothingNew === 3) throw new Say('Razorpay gives the same payments again and again: its list has no end');
        skip += items.length;
      }
    },
    /** The order, or null when Razorpay does not know it. */
    order: (id) => ask(() => api.orders.fetch(id)).catch((err) => { if ([400, 404].includes(err.code)) return null; throw err; }),
  };
}

// ── open ─────────────────────────────────────────────────────────────────────────────────────
const AGES = [[5, 'under 5 minutes'], [15, '5 to 15 minutes'], [60, '15 to 60 minutes'], [Infinity, 'over an hour']];

const openPayments = (q) => q(`select p.id::text as id, extract(epoch from now() - p.created_at) * 1000 as age from public.payments p where lower(p.status) = 'pending' and ${ORDER} is not null order by p.created_at`);

const closedPayments = async (q) => (await q(`select count(*)::int as closed from public.payments p where lower(p.status) = 'failed' and ${ORDER} is not null and p.created_at > now() - interval '1 hour'`))[0].closed;

async function open({ args, client, out, sleep, now }) {
  const until = now() + args.waitMs;
  let said = null;
  for (;;) {
    const rows = await look(client, async (q) => { await rightSide(q, args.old); return Object.assign(await openPayments(q), { closed: args.old ? await closedPayments(q) : 0 }); });
    const left = rows.filter((r) => Number(r.age) >= STILL_PAYING);
    const counts = AGES.map(([to, name], i) => [rows.filter((r) => r.age < to * MINUTE && r.age >= (AGES[i - 1]?.[0] || 0) * MINUTE).length, name]).filter(([n]) => n);
    // The old system closes an open one after 10 minutes, unasked, and its client may still be paying.
    const { closed } = rows;
    const text = `Open payments: ${rows.length}${rows.length ? ` (${counts.map(([n, name]) => `${n} ${name}`).join(', ')})` : ''}${closed ? `. Closed as failed by the old system and begun in the last hour: ${closed}. Their clients may still pay, and waiting does not show it: \`check\` finds each that is paid` : ''}`;
    if (text !== said) out(`${clock(now())}  ${text}`);
    said = text;
    const paying = rows.length - left.length;
    if (!paying || now() >= until) {
      if (paying && args.waitMs) out('The time is over. Whoever pays now is found by `check` after the opening.');
      if (left.length) out(`Open for over an hour, so waiting does not help. Look each up in Razorpay and settle it by hand: payment row ${left.map((r) => r.id).join(', ')}`);
      return rows.length ? 1 : 0;
    }
    await sleep(Math.min(LOOK_AGAIN_MS, Math.max(1, until - now())));
  }
}

// ── counts ───────────────────────────────────────────────────────────────────────────────────
const list = (rows) => (rows.length ? `: ${rows.map((r) => r.id).join(', ')}` : '');

async function counts({ client, out }) {
  return look(client, async (q) => {
    await rightSide(q, false);
    const pending = await openPayments(q);
    // What jobs/paidWithNothing.js makes a task of; it looks at the same 7 days.
    const paid = await q(`select p.id::text as id,
        exists (select 1 from public.sessions x where x.payment_id = p.id) or exists (select 1 from public.refund_requests x where x.payment_id = p.id)
        or exists (select 1 from public.client_packages x where x.payment_id = p.id) or exists (select 1 from public.assessment_sessions x where x.payment_id = p.id)
        or exists (select 1 from public.tasks x where x.auto_key = 'paid-nothing:' || p.id) as known
      from public.payments p where p.status = 'success' and p.session_id is null and p.plan_id is null and p.razorpay_order_id is not null
        and p.completed_at >= now() - interval '7 days' order by p.completed_at`);
    const tasks = paid.filter((r) => !r.known);
    out(`1. Open payments with a Razorpay order: ${pending.length}${list(pending)}`);
    out(`2. Paid in the last 7 days, no session on the payment: ${paid.length}${list(paid)}`);
    out(`   Of these, ${tasks.length} lead to nothing at all; Finance gets at most one task for each when the jobs start${list(tasks)}`);
    out(pending.length ? 'STOP: the first number must be 0. Settle each by hand before the jobs start: they would ask Razorpay, and book or send back.' : 'The first number is 0: the jobs may start.');
    return pending.length ? 1 : 0;
  });
}

// ── check ────────────────────────────────────────────────────────────────────────────────────
/** The payments Finance has a task for already because no row or no booking could be made (services/unknownPayments.js). */
async function withFinance(q, payments) {
  if (!(await q("select to_regclass('public.tasks') is not null as tasks"))[0].tasks) return new Set();
  const found = await q(`select t.k from (select ${field('auto_key', 't')} as k from public.tasks t) t where t.k = any($1)`, [payments.map((p) => `paid-unknown:${p.id}`)]);
  return new Set(found.map((t) => t.k.slice('paid-unknown:'.length)));
}

/** Our rows that a payment or its order names, with what each led to. */
async function ourRows(q, payments) {
  const rows = await q(`select p.id::text as id, lower(p.status) as status, p.amount::numeric as amount, ${ORDER} as order_id, ${PAID_AS} as paid_as, p.session_id::text as session_id, p.created_at,
      p.client_id::text as client_id, p.package_id::text as package_id, ${field('plan_id')} as plan_id, p.razorpay_params->'notes'->>'kind' as kind,
      coalesce(p.razorpay_params->'notes'->>'assessmentSessionId', '') as assessment_id, p.razorpay_params->'notes'->>'assessmentType' as assessment_type,
      (select k.session_count from public.packages k where k.id = p.package_id) as package_sessions
    from public.payments p where ${ORDER} = any($1) or ${PAID_AS} = any($2)`, [payments.map((p) => p.order_id).filter(Boolean), payments.map((p) => p.id)]);
  const ids = rows.map((r) => r.id);
  const sessions = await q('select s.id::text as id, s.payment_id::text as payment_id, lower(s.status) as status from public.sessions s where s.payment_id::text = any($1) or s.id::text = any($2)', [ids, rows.map((r) => r.session_id).filter(Boolean)]);
  const bought = await q(`select c.client_id::text as client_id, c.package_id::text as package_id, ${field('payment_id', 'c')} as payment_id, ${field('first_session_id', 'c')} as first_session_id, c.created_at from public.client_packages c
    where ${field('payment_id', 'c')} = any($1) or c.client_id::text = any($2)`, [ids, rows.map((r) => r.client_id).filter(Boolean)]);
  const assessments = await q(`select a.id::text as id, ${field('payment_id', 'a')} as payment_id, lower(a.status) as status from public.assessment_sessions a where ${field('payment_id', 'a')} = any($1) or a.id::text = any($2)`, [ids, rows.map((r) => r.assessment_id)]);
  const [{ tasks, refunds }] = await q("select to_regclass('public.tasks') is not null as tasks, to_regclass('public.refund_requests') is not null as refunds");
  const told = tasks ? await q(`select t.k from (select ${field('auto_key', 't')} as k from public.tasks t) t where t.k = any($1)`, [ids.map((id) => `paid-nothing:${id}`)]) : [];
  const asked = refunds ? await q(`select ${field('payment_id', 'r')} as payment_id, r.status from public.refund_requests r where ${field('payment_id', 'r')} = any($1)`, [ids]) : [];
  return rows.map((r) => ({
    ...r,
    sessions: sessions.filter((s) => s.payment_id === r.id || s.id === r.session_id),
    // A purchase of the old system does not name its first session: there the client and the package do.
    // Only one written after this payment was begun: the same package may have been bought before.
    bought: bought.filter((c) => c.payment_id === r.id || sessions.some((x) => x.id === c.first_session_id && (x.payment_id === r.id || x.id === r.session_id))
      || (!c.first_session_id && !c.payment_id && r.package_id && c.client_id === r.client_id && c.package_id === r.package_id && c.created_at >= r.created_at)),
    assessments: assessments.filter((a) => a.payment_id === r.id || a.id === r.assessment_id),
    told: told.some((t) => t.k === `paid-nothing:${r.id}`),
    refund: asked.find((a) => a.payment_id === r.id)?.status || null,
  }));
}

const ENDED = ['cancelled', 'canceled', 'refunded', 'refund_request'];

/**
 * One payment: [kind, what is wrong]. a: has its one booking. b: paid and nothing booked. c: booked more
 * than once, or another amount. d: not ours. e: cannot tell. `back`: all of it was sent back. `none`: no
 * money moved. b, c and e are the list for staff.
 */
function judge(p, { rows, order, twice, old, now }) {
  if (p.status === 'failed') return ['none'];
  if (!rows.length) {
    if (!p.order_id) return ['d'];
    if (!order) return ['e', 'Razorpay does not know its order, so nobody can say whose it is'];
    if (!require('../../config/razorpay').OUR_RECEIPT.test(String(order.receipt || ''))) return ['d'];
  }
  if (p.status === 'created') return now - p.created_at * 1000 < STILL_PAYING ? ['e', 'the client is still paying: run this again in a few minutes'] : ['none'];
  const whole = p.status === 'refunded' || Number(p.amount_refunded) >= Number(p.amount);
  const part = !whole && Number(p.amount_refunded) > 0 ? ` ${inr(p.amount_refunded / 100)} of it was sent back already.` : '';
  if (p.status === 'authorized') return ['e', 'authorised and not captured: Koott does not have the money yet. Look again in an hour; if it still says so, capture it or let it go in Razorpay'];
  if (!['captured', 'refunded'].includes(p.status)) return ['e', `Razorpay says "${String(p.status).replace(/[^a-z_]/gi, '')}", which this command does not know`];
  if (!rows.length) {
    if (whole) return ['back'];
    const notes = order.notes || {};
    const what = notes.kind === 'plan' ? ' It was for a plan.' : notes.assessmentSessionId || notes.assessmentType === 'assessment' ? ' It was for an assessment.' : '';
    return ['b', `our order, and this database has no row for it.${what}${part}`];
  }
  if (rows.length > 1) return ['e', `${rows.length} payment rows name it: ${rows.map((r) => r.id).join(', ')}`];
  const [r] = rows;
  const row = `payment row ${r.id}`;
  const plan = Boolean(r.plan_id) || r.kind === 'plan';
  const assessment = Boolean(r.assessment_id) || r.assessment_type === 'assessment';
  const booked = r.sessions.map((s) => s.id);
  const other = r.paid_as && r.paid_as !== p.id; // the row was paid by another payment of the same order
  if (whole) {
    if (other) return ['back'];
    const stands = r.sessions.filter((s) => !ENDED.includes(s.status));
    if (stands.length) return ['e', `all of it was sent back, and its session ${stands.map((s) => s.id).join(', ')} still stands`];
    // koott-b takes a purchase as given back once its payment row says so.
    if (r.bought.length && (old || r.status !== 'refunded')) return ['e', `all of it was sent back, and the ${plan ? 'plan' : 'package'} it bought still stands (${row})`];
    const still = r.assessments.filter((a) => ![...ENDED, 'reserved', 'pending'].includes(a.status));
    return still.length ? ['e', `all of it was sent back, and its assessment ${still.map((a) => a.id).join(', ')} still stands`] : ['back'];
  }
  if (other) return ['c', `its order was paid by another payment before, ${r.paid_as} (${row})`];
  if (twice) return ['c', `its order was paid more than once (${row})`];
  if (p.currency !== 'INR' || Number(p.amount) !== Math.round(Number(r.amount) * 100)) return ['c', `another amount: ${row} says ${inr(r.amount)}.${part}`];
  if (plan) {
    if (old) return ['e', `a plan of the new system, which the old one cannot show: look in the new database (${row})`];
    const own = r.bought.filter((c) => c.payment_id === r.id).length;
    return own === 1 ? ['a'] : ['b', `a plan was paid and not given (${row}, ${r.status}).${part}`];
  }
  const more = `${part}${r.told ? ' Finance has a task for it.' : ''}${r.refund ? ` A refund is in the Refunds list (${r.refund}).` : ''}`;
  if (assessment) {
    const had = r.assessments.filter((a) => !['reserved', 'pending'].includes(a.status));
    return had.length === 1 && !booked.length ? ['a'] : had.length + booked.length ? ['c', `${had.length + booked.length} bookings for one assessment (${row})`] : ['b', `an assessment was paid and not booked (${row}, ${r.status}).${more}`];
  }
  if (!booked.length) return ['b', `paid, and no session (${row}, ${r.status}).${more}`];
  // The old system can write several sessions of one package on its payment.
  if (booked.length > Math.max(1, Number(r.package_sessions) || 1)) return ['c', `${booked.length} sessions: ${booked.join(', ')} (${row})`];
  if (Number(r.package_sessions) > 1 && !r.bought.length) return ['b', `its session is there, but the package it bought is not (${row}).${part}`];
  return ['a'];
}

const SAYS = { a: 'has its one booking', b: 'paid, ours, nothing booked', c: 'booked twice, or another amount', d: 'not ours (the Wix site, payment links)', e: 'cannot tell', back: 'ours, all of it sent back', none: 'no money moved (failed or given up)' };
const FOR_STAFF = ['b', 'c', 'e'];

async function check({ args, client, out, now, razorpay }) {
  const to = args.to ?? now();
  if (to > now()) throw new Say('--to is still to come: what is paid until then could not be on the list');
  if (args.from >= to) throw new Say('--from must be before --to');
  // First the database's side is made sure of: a wrong address should not cost a long read.
  await look(client, (q) => rightSide(q, args.old));
  out(`Payments begun ${clock(args.from)} to ${clock(to)}`);
  const api = razorpay();
  // Without --to a little into the future: Razorpay's clock may be ahead of this one.
  const payments = await api.payments(args.from, args.to ?? to + 10 * MINUTE);
  // The rows after Razorpay's list: a booking finished meanwhile is then seen.
  const [rows, told] = payments.length ? await look(client, async (q) => [await ourRows(q, payments), await withFinance(q, payments)]) : [[], new Set()];
  const captured = new Map();
  for (const p of payments.filter((x) => x.order_id && ['captured', 'refunded'].includes(x.status))) captured.set(p.order_id, (captured.get(p.order_id) || 0) + 1);
  const found = Object.fromEntries(Object.keys(SAYS).map((k) => [k, []]));
  for (const p of payments) {
    const own = rows.filter((r) => (p.order_id && r.order_id === p.order_id) || r.paid_as === p.id);
    const order = !own.length && p.order_id && p.status !== 'failed' ? await api.order(p.order_id) : null;
    const [kind, what] = judge(p, { rows: own, order, twice: captured.get(p.order_id) > 1, old: args.old, now: now() });
    found[kind].push({ p, what });
  }
  out(`${payments.length} payment(s) at Razorpay:`);
  for (const [kind, of] of Object.entries(found)) {
    out(`  ${kind.length === 1 ? kind : ' '}  ${String(of.length).padStart(4)}  ${SAYS[kind]}${of.length && kind !== 'none' ? `, ${inr(of.reduce((n, x) => n + Number(x.p.amount), 0) / 100)}` : ''}`);
  }
  const staff = FOR_STAFF.flatMap((kind) => found[kind].map((x) => ({ ...x, kind }))).sort((x, y) => x.p.created_at - y.p.created_at);
  if (staff.length) out(`For staff: ${staff.length}`);
  for (const { p, what, kind } of staff) out(`  ${kind}  ${p.id}  ${p.order_id || 'no order'}  ${p.currency === 'INR' ? inr(p.amount / 100) : `${p.amount} (hundredths of ${String(p.currency).slice(0, 3)})`}  ${clock(p.created_at * 1000)}  ${what}${told.has(p.id) && !/Finance has a task/.test(what) ? ' Finance has a task for it.' : ''}`);
  if (to - args.from < DAY) out('NOTE: less than a day was read. A payment begun earlier and paid in the pause is not here: take --from a day before the pause.');
  // The last line, also for whoever reads this later: without it the list was cut off.
  out(staff.length ? `End of the list: ${staff.length} for staff.` : 'End of the list: nothing for staff to do.');
  return staff.length ? 1 : 0;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
async function run({ argv, env, out, Client = require('pg').Client, settings = null, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), now = Date.now, razorpay = null }) {
  let client;
  try {
    const args = parseArgs(argv);
    const name = args.old ? 'OLD_DATABASE_URL' : 'DATABASE_URL';
    const refused = problems({ env, allowProduction: args.allowProduction, needs: [name] });
    if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }
    out(`Target: ${describeTarget(env[name])}, reading only`);
    client = new Client({ connectionString: env[name], application_name: 'koott-switch-payments', connectionTimeoutMillis: 20e3 });
    client.on('error', () => {});
    await client.connect();
    await look(client, (q) => rightClock(q, now));
    const ask = razorpay || (() => askRazorpay({ env, settings: settings || require('../../config/env'), sleep }));
    return await { open, counts, check }[args.mode]({ args, client, out, sleep, now, razorpay: ask });
  } catch (err) {
    out(`Could not look, so nothing is known: ${err instanceof Say ? err.message : `code ${err.code || err.name}`}`);
    return 2;
  } finally {
    await client?.end().catch(() => {});
  }
}

module.exports = { run, judge, look };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => {
    // It ends here, also while a silent Razorpay still holds a connection open.
    process.stdout.write('', () => process.exit(code));
  });
}
