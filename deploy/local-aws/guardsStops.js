/**
 * Story 5.8: the program is stopped at every write between Razorpay's answer and the last one, for
 * every way a paid booking is finished. Not at random moments: guardsProof.js counts the writes
 * (each call that changes the database, and the refund at Razorpay), and each of them is, in a
 * program and a payment of its own,
 *
 *   the last one     every write up to it is saved, no later one is sent, SIGKILL
 *   the missing one  it is never sent, what runs beside it is saved, SIGKILL
 *
 * so two writes side by side are also seen with only the one and only the other. No notice comes
 * again and no browser asks again: only the jobs run. Then each payment must have led to exactly one
 * thing: a session, its money back once, a refund that staff see as unclear (stopped after the
 * refund was claimed, so nobody can know whether it was sent), or a task. Of a payment whose time was
 * taken, staff and the client also get one email each, or it is noted that one may have arrived (0088).
 */
const crypto = require('crypto');

exports.cases = (c) => {
  const { q, one, two, program, therapist, pack, session, order, paid, count, ledger, razorpay, ravi, meera, staff, mails } = c;
  const back = (rzp) => ledger.get(rzp).refunds.reduce((n, r) => n + r.amount, 0) / 100;
  const atOrder = new Map();
  const TOLD = ['taken_email_staff', 'taken_email_client'];

  /** A paid order in the state a scenario starts from. */
  const make = async ({ lapsed, taken, noHold, packs, finished }) => {
    razorpay.orderPayments = (o) => ({ items: atOrder.has(o) ? [atOrder.get(o)] : [] });
    await q("update users set email = 'ravi@example.test' where id = $1", [ravi.user.id]); // an address that can be written to
    const t = await therapist();
    const more = packs ? { packageId: await pack(t, 'package_3', 1500, 3) } : {};
    const o = (await one.run(...order(t, ravi, '11:00:00', more))).body.data.orderId;
    if (lapsed) await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [o]);
    if (noHold) await q('delete from slot_locks where order_id = $1', [o]);
    if (taken) await session(t, meera, '11:00:00');
    const pay = paid(o);
    const rzp = pay[1].id;
    atOrder.set(o, { ...pay[1], created_at: 1 });
    if (finished) {
      await q("update payments set status = 'success', razorpay_payment_id = $2, completed_at = now() - interval '10 minutes' where razorpay_order_id = $1", [o, rzp]);
      await q('update slot_locks set status = $2 where order_id = $1', [o, finished]);
    }
    const signature = crypto.createHmac('sha256', 'proof-only').update(`${o}|${rzp}`).digest('hex');
    return { o, rzp, packs, notice: pay, browser: ['success', { body: { razorpay_order_id: o, razorpay_payment_id: rzp, razorpay_signature: signature } }], jobs: ['bookingJobs'] };
  };
  /** Minutes pass, and every job runs, four times. */
  const jobs = async (list) => {
    const orders = list.map((x) => x.o);
    for (let i = 0; i < 4; i += 1) {
      await q("update payments set created_at = now() - interval '20 minutes', completed_at = case when completed_at is null then null else now() - interval '10 minutes' end where razorpay_order_id = any($1)", [orders]);
      await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = any($1)", [orders]);
      await q("update refund_requests set updated_at = now() - interval '10 minutes', created_at = now() - interval '10 minutes' where razorpay_payment_id = any($1)", [list.map((x) => x.rzp)]);
      for (const c of TOLD) await q(`update refund_requests set ${c} = 'sending 2020-01-01T00:00:00.000Z' where razorpay_payment_id = any($1) and ${c} like 'sending %'`, [list.map((x) => x.rzp)]);
      if (process.env.STEPS) console.log(`       jobs, round ${i + 1}`);
      await two.run('allJobs');
    }
  };
  /** What is wrong with the two emails about a taken time, or null. */
  const untold = async (p, request) => {
    const [row] = await q(`select ${TOLD.join(', ')} from refund_requests where id = $1`, [request.id]);
    for (const [column, to] of [[TOLD[0], 'to staff'], [TOLD[1], 'to the client']]) {
      const n = mails.filter((m) => m.about?.id === p.id && m.about.kind === `Paid after the slot was taken, ${to}`).length;
      const tasks = await count('tasks where auto_key = $1', [`taken-email:${request.id}:${column}`]);
      if (!(row[column] === 'sent' && n === 1 && !tasks) && !(row[column] === 'may have arrived' && n <= 1 && tasks === 1)) return `EMAIL ${to}: ${row[column]}, ${n} sent, ${tasks} tasks`;
    }
    return null;
  };
  const outcome = async (x) => {
    const [p] = await q('select id, status, session_id from payments where razorpay_order_id = $1', [x.o]);
    const live = await q("select id from sessions where payment_id = $1 and status in ('booked', 'rescheduled')", [p.id]);
    const rows = await q('select id, status, razorpay_refund_id from refund_requests where payment_id = $1', [p.id]);
    const tasks = await count('tasks where auto_key = $1', [`paid-nothing:${p.id}`]);
    const sent = back(x.rzp);
    const wrong = rows.length === 1 && await untold(p, rows[0]);
    if (wrong) return wrong;
    if (live.length === 1 && !sent && !rows.length && !tasks && p.status === 'success') {
      if (p.session_id !== live[0].id) return 'BOOKED, NOT ON ITS PAYMENT';
      if (x.packs && (await count('client_packages where first_session_id = $1', [live[0].id])) !== 1) return 'BOOKED, NO PACKAGE';
      return 'booked';
    }
    if (!live.length && sent === 1500 && ledger.get(x.rzp).refunds.length === 1 && rows.length === 1 && rows[0].status === 'refunded' && p.status === 'refunded') return 'refunded';
    if (!live.length && !sent && rows.length === 1 && rows[0].status === 'processing' && !rows[0].razorpay_refund_id
      && (await two.run('refundList', { user: staff, query: { status: 'open' } })).body.data.requests.find((r) => r.id === rows[0].id)?.unclear === true) return 'unclear for staff';
    if (!live.length && !sent && !rows.length && tasks === 1) return 'task';
    return `LOST (payment ${p.status}, ${live.length} sessions, ₹${sent} back, requests ${rows.map((r) => r.status)}, ${tasks} tasks)`;
  };

  /** One payment, one stop. */
  const stopped = async (scenario, by, stop) => {
    const x = await make(scenario);
    const p = await program();
    p.removeAllListeners('exit');
    const gone = new Promise((resolve) => { p.on('exit', resolve); });
    const inTime = async (what, work) => {
      let timer;
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} takes over 20 s: ${by} ${JSON.stringify([scenario, stop])}`)), 20000); });
      try { return await Promise.race([work, gone.then(() => null), late]); } finally { clearTimeout(timer); }
    };
    await inTime('arming', p.run('stopAt', stop));
    const answer = await inTime('the call', p.run(...x[by]));
    if (answer) await inTime('its background work', p.run('settled'));
    // Nobody waits for some writes, so the answer can be out before the program stops for a missing one
    if (answer && stop.mode) await Promise.race([gone, new Promise((go) => { setTimeout(go, 2000); })]);
    x.names = p.steps || (answer && !stop.mode ? (await inTime('its steps', p.run('steps'))).body : null);
    x.killed = Boolean(p.steps);
    p.kill('SIGKILL');
    await gone;
    return x;
  };
  /** Work beside the booking can shift the numbers by one: a stop that was missed is made again. */
  const hit = async (scenario, by, stop) => {
    const missed = [];
    for (let i = 0; i < 3; i += 1) {
      const x = await stopped(scenario, by, stop);
      if (x.killed) return { stop, x, missed };
      missed.push(x);
    }
    return { stop, x: missed.pop(), missed };
  };
  const every = (by, scenario, allowed) => Object.assign(async () => {
    const whole = await stopped(scenario, by, {});
    if (by === 'jobs') await jobs([whole]);
    const stops = whole.names.flatMap((_n, i) => ['upto', 'without'].map((mode) => ({ mode, k: i + 1 })));
    const runs = [];
    const atOnce = by === 'jobs' ? 1 : 4; // a job takes every payment it finds, so those go one by one
    for (let i = 0; i < stops.length; i += atOnce) {
      const part = await Promise.all(stops.slice(i, i + atOnce).map((stop) => hit(scenario, by, stop)));
      if (by === 'jobs') await jobs(part.flatMap((r) => [r.x, ...r.missed]));
      runs.push(...part);
    }
    if (by !== 'jobs') await jobs([whole, ...runs.flatMap((r) => [r.x, ...r.missed])]);
    const bad = [];
    const seen = {};
    const lines = [];
    for (const { stop, x } of [{ stop: {}, x: whole }, ...runs]) {
      const end = await outcome(x);
      seen[end] = (seen[end] || 0) + 1;
      const where = stop.mode ? `${stop.mode === 'upto' ? 'last' : 'missing'} ${stop.k} ${x.names?.[stop.k - 1] || whole.names[stop.k - 1]}` : 'not stopped';
      lines.push(`${where}: ${end}`);
      if (!allowed.includes(end) || (stop.mode && !x.killed)) bad.push(`${where}${stop.mode && !x.killed ? ' (NOT REACHED)' : ''}: ${end}`);
    }
    console.log(`     ${whole.names.length} writes, ${runs.length} stops: ${JSON.stringify(seen)}`);
    if (process.env.STEPS) lines.forEach((l) => console.log(`       ${l}`));
    return { ok: !bad.length && whole.names.length > 1, detail: bad };
  }, { once: true });

  const BACK = ['refunded', 'unclear for staff'];
  return {
    'stopped at every write, notice: the time is free': every('notice', {}, ['booked']),
    'stopped at every write, notice: a package of three': every('notice', { packs: true }, ['booked']),
    'stopped at every write, notice: the hold ran out, the time is free': every('notice', { lapsed: true }, ['booked']),
    'stopped at every write, notice: the hold ran out and the time was taken': every('notice', { lapsed: true, taken: true }, BACK),
    'stopped at every write, notice: the clash is seen while the session is written': every('notice', { taken: true }, BACK),
    'stopped at every write, notice: no held time, the time is free': every('notice', { noHold: true }, ['booked', 'task']),
    'stopped at every write, notice: no held time, the time was taken': every('notice', { noHold: true, taken: true }, [...BACK, 'task']),
    'stopped at every write, browser: the time is free': every('browser', {}, ['booked']),
    'stopped at every write, browser: the hold ran out and the time was taken': every('browser', { lapsed: true, taken: true }, BACK),
    'stopped at every write, browser: the clash is seen while the session is written': every('browser', { taken: true }, BACK),
    'stopped at every write, browser: no held time, the time is free': every('browser', { noHold: true }, ['booked', 'task']),
    'stopped at every write, jobs: paid and held, no session yet': every('jobs', { finished: 'PAYMENT_SUCCESS' }, ['booked']),
    'stopped at every write, jobs: paid and held, the time was taken': every('jobs', { finished: 'PAYMENT_SUCCESS', taken: true }, BACK),
    'stopped at every write, jobs: paid with nothing, the time is free': every('jobs', { finished: 'EXPIRED', lapsed: true }, ['booked']),
    'stopped at every write, jobs: paid with nothing, the time was taken': every('jobs', { finished: 'FAILED', lapsed: true, taken: true }, BACK),
    /** What the job must leave alone, and what it hands to staff. */
    'paid with nothing: what is staff’s own doing is left alone, and what no job may settle becomes one task': Object.assign(async () => {
      const old = async (x, hours) => { await q("update payments set completed_at = now() - make_interval(hours => $2) where razorpay_order_id = $1", [x.o, hours]); return x; };
      const nothing = { finished: 'EXPIRED', lapsed: true };
      const list = {
        deleted: await old(await make({ finished: 'SESSION_CREATED' }), 1),
        threeHours: await old(await make(nothing), 3),
        noHold: await old(await make({ finished: 'EXPIRED', noHold: true }), 1),
        passed: await old(await make(nothing), 1),
        justNow: await old(await make(nothing), 0),
        week: await old(await make(nothing), 24 * 8),
      };
      await q("update slot_locks set scheduled_date = current_date - 1 where order_id = $1", [list.passed.o]);
      const got = {};
      for (let i = 0; i < 3; i += 1) await two.run('recover');
      for (const [name, x] of Object.entries(list)) got[name] = [await outcome(x)].map((o) => (o.startsWith('LOST') ? 'untouched' : o))[0];
      const want = { deleted: 'untouched', threeHours: 'task', noHold: 'task', passed: 'task', justNow: 'untouched', week: 'untouched' };
      await q('delete from tasks where auto_key like $1', ['paid-nothing:%']);
      return { ok: JSON.stringify(got) === JSON.stringify(want), detail: got };
    }, { once: true }),
  };
};
