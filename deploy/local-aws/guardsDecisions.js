/**
 * More cases for guardsProof.js (story 5.8, second review): what staff decided stays decided.
 *
 * Under PACKAGE_SESSION_REFUND=staff nothing but a person's press sends money for a package
 * session: no job, no notice of Razorpay's, no row from before the release. A request that staff
 * closed is never opened again. A refund by hand and its session are one step. Money sent back in
 * Razorpay's dashboard ends the package. Lengths are the same wherever they are shown.
 */
const crypto = require('crypto');

exports.cases = (c) => {
  const { q, insert, one, two, both, program, therapist, pack, session, order, paid, purchase, requests, press, count, good, winner, ledger, razorpay, ravi, meera, staff, uuid, writes, sleep, atPurchase, DAY, ROUNDS } = c;
  const real = { ...razorpay };
  const once = (f) => Object.assign(async () => { try { return await f(); } finally { Object.assign(razorpay, real); } }, { once: true });
  const back = (rzp) => ledger.get(rzp).refunds.reduce((n, r) => n + r.amount, 0) / 100;
  const request = async (id) => (await q('select *, amount_refunded::float as back from refund_requests where id = $1', [id]))[0];
  const statusOf = async (id) => (await q('select status from sessions where id = $1', [id]))[0]?.status;
  const live = (group) => count("sessions where package_group_id = $1 and status in ('booked', 'rescheduled')", [group]);
  const older = (id, how = '10 minutes') => q("update refund_requests set updated_at = now() - $2::interval, decided_at = decided_at - $2::interval where id = $1", [id, how]);
  const short = (r) => [r.status, r.body?.code || r.body?.message || r.body?.error];
  const is = (r, status, code) => r.status === status && (code === undefined || r.body.code === code);
  const next = (group, time = '15:00:00') => ['bookNext', { user: ravi.user, body: { package_id: group, scheduled_date: DAY, scheduled_time: time } }];
  const staffNext = (p, time, more = {}) => ['staffNext', { user: staff, body: { client_id: ravi.client, package_id: p.packageId, package_group_id: p.group, scheduled_date: DAY, scheduled_time: time, ...more } }];
  const edit = (id, body) => ['staffMove', { user: staff, params: { sessionId: id }, body }];
  const cancel = (who, id) => ['cancel', { user: who.user, params: { sessionId: id }, body: {} }];
  const staffDoes = (name, id, body = {}) => [name, { user: staff, params: { id }, body }];
  /** A notice as Razorpay sends it: signed, to the address it calls. */
  const notice = (event, { payment, refund } = {}) => {
    const body = { event, payload: { ...(payment && { payment: { entity: payment } }), ...(refund && { refund: { entity: refund } }) } };
    return ['notice', { body, headers: { 'x-razorpay-signature': crypto.createHmac('sha256', 'proof-only').update(JSON.stringify(body)).digest('hex'), 'x-razorpay-event-id': uuid() } }];
  };
  const paymentAt = (rzp, more = {}) => ({ id: rzp, amount: ledger.get(rzp).amount, amount_refunded: back(rzp) * 100, ...more });
  const row = (more) => insert('refund_requests', {
    id: uuid(), client_id: ravi.client, amount_paid: 3900, amount_suggested: 1300, source: 'system', requested_by_type: 'system', status: 'pending',
    updated_at: new Date(Date.now() - 864e5), ...more,
  });
  const minutesFrom = ({ startTime, endTime }) => { const at = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; }; return at(endTime) - at(startTime); };
  /** A payment whose time somebody else took while the client was paying; Razorpay refuses the refund. */
  const taken = async () => {
    const t = await therapist();
    const o = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
    await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [o]);
    const other = await session(t, meera, '11:00:00');
    const pay = paid(o); const rzp = pay[1].id;
    razorpay.refund = () => ({ refused: 'Invalid request sent' });
    const first = await one.run(...pay);
    Object.assign(razorpay, real);
    const [r] = await q('select id, status from refund_requests where razorpay_payment_id = $1', [rzp]);
    return { t, o, other, pay, rzp, first, r, captured: { ...pay[1], amount: ledger.get(rzp).amount } };
  };
  /** A client's request to cancel within 24 hours: the session is still booked. */
  const lateRequest = async () => {
    const p = await purchase({ booked: 3 });
    const r = await row({ session_id: p.sessions[0], payment_id: p.payment, razorpay_payment_id: p.rzp, source: 'client_request', requested_by_type: 'client' });
    return { ...p, id: r.id, session: p.sessions[0] };
  };

  return {
    // ── j1 ───────────────────────────────────────────────────────────────────────────────────
    'under staff, every job and every notice, with every kind of old row: not one refund goes to Razorpay': once(async () => {
      const asked = [];
      const p = await purchase({ booked: 3 });
      const o = (await q('select razorpay_order_id as o from payments where id = $1', [p.payment]))[0].o;
      razorpay.refund = (r) => { asked.push(r.notes); return real.refund(r); };
      // Three sessions cancelled in three ways; the request of the second loses its session.
      const did = [await one.run(...cancel(ravi, p.sessions[0])), await one.run('staffCancel', { user: staff, params: { sessionId: p.sessions[1] }, body: {} }), await one.run(...edit(p.sessions[2], { status: 'canceled' }))];
      await two.run('check');
      await q('delete from sessions where id = $1', [p.sessions[1]]);
      const kinds = {
        noSession: await row({ payment_id: p.payment, razorpay_payment_id: p.rzp }),
        noPayment: await row({ razorpay_payment_id: p.rzp }),
        nothing: await row({}),
        oldOfPackage: await row({ session_id: await (async () => { const s = await session(p.t, ravi, '16:00:00', { package_id: p.packageId, package_group_id: p.group, status: 'canceled', price: 0 }); return s; })(), payment_id: p.payment, razorpay_payment_id: p.rzp }),
        otherSource: await row({ payment_id: p.payment, razorpay_payment_id: p.rzp, source: 'staff', requested_by_type: 'user' }),
      };
      const before = await q('select id, status from refund_requests where payment_id = $1 or id = any($2) order by id', [p.payment, Object.values(kinds).map((r) => r.id)]);
      const errors = [];
      const everything = async () => {
        await q("update refund_requests set updated_at = now() - interval '2 days', created_at = now() - interval '2 days'");
        for (const program_ of [one, two]) {
          const jobs = await program_.run('allJobs');
          errors.push(...jobs.body.filter((j) => j.error && ['refund-check', 'booking-recovery', 'auto-tasks', 'slot-lock-cleanup', 'booking-sweeper'].includes(j.name)));
        }
        const captured = { id: p.rzp, order_id: o, amount: ledger.get(p.rzp).amount, currency: 'INR', status: 'captured', method: 'card' };
        const strange = { id: `rfnd_${uuid().slice(0, 14)}`, payment_id: p.rzp, amount: 100, status: 'failed', notes: {} };
        for (const n of [notice('payment.captured', { payment: captured }), notice('payment.failed', { payment: captured }), notice('payment.authorized', { payment: captured }),
          notice('refund.created', { refund: { ...strange, status: 'pending' }, payment: paymentAt(p.rzp) }), notice('refund.failed', { refund: strange, payment: paymentAt(p.rzp) })]) await one.run(...n);
        const signature = crypto.createHmac('sha256', 'proof-only').update(`${o}|${p.rzp}`).digest('hex');
        await one.run('success', { body: { razorpay_order_id: o, razorpay_payment_id: p.rzp, razorpay_signature: signature } });
        for (const id of Object.values(kinds).map((r) => r.id)) await one.run(...staffDoes('checkOne', id));
      };
      await everything();
      // The payment's own session is gone as well, and its time is somebody else's.
      const [{ time }] = await q('select scheduled_time::text as time from sessions where id = $1', [p.sessions[0]]);
      await q('delete from sessions where id = $1', [p.sessions[0]]);
      await session(p.t, meera, time);
      await everything();
      const after = await q('select id, status from refund_requests where id = any($1) order by id', [before.map((r) => r.id)]);
      const pressed = await one.run(...press('refund', (await q("select id from refund_requests where payment_id = $1 and session_id = $2 and status = 'pending'", [p.payment, p.sessions[2]]))[0].id, 1300));
      const ok = did.every(good) && asked.length === 1 && good(pressed) && back(p.rzp) === 1300 && !errors.length && JSON.stringify(after) === JSON.stringify(before)
        && await count("sessions where client_id = $1 and psychologist_id = $2 and status = 'booked'", [ravi.client, p.t]) === 0;
      return { ok, detail: [did.map(short), 'asked', asked, back(p.rzp), errors, before.length, short(pressed), before, after] };
    }),
    'the database itself refuses a refund nobody pressed, for a staff request and for one without its session': once(async () => {
      const p = await purchase({ booked: 3 });
      const [id] = await requests(p.payment, p.sessions.slice(0, 1));
      await q("update refund_requests set package_rule = 'staff' where id = $1", [id]);
      const gone = await row({ payment_id: p.payment, razorpay_payment_id: p.rzp });
      const claim = async (rid, by = null) => (await q('select claim_refund($1, 1300, false, null, $2, null) as r', [rid, by]))[0].r;
      const got = [await claim(id), await claim(gone.id), await claim(id, staff.id)];
      // A payment that had its sessions, all cancelled since: no request opens by itself.
      const had = await purchase({ booked: 2 });
      await q("update sessions set status = 'canceled' where package_group_id = $1", [had.group]);
      const none = (await q("select open_payment_refund($1, jsonb_build_object('amount_paid', 3900, 'amount_suggested', 3900, 'razorpay_payment_id', $2::text)) as r", [had.payment, had.rzp]))[0].r;
      const opened = await count('refund_requests where payment_id = $1', [had.payment]);
      return { ok: got[0].reason === 'needs_staff' && got[1].reason === 'needs_staff' && got[2].ok === true && none.reason === 'was_booked' && opened === 0, detail: [got.map((r) => r.reason || r.ok), none, opened] };
    }),
    // ── j2 ───────────────────────────────────────────────────────────────────────────────────
    'time taken, staff close the refund, Razorpay tells the payment again: 200, no second request, no refund': once(async () => {
      const x = await taken();
      const closed = await one.run(...staffDoes('reject', x.r.id, { note: 'Booked at 14:00 by hand instead' }));
      const again = [await two.run(...notice('payment.captured', { payment: x.captured })), await one.run(...x.pay)];
      for (const job of ['refundCheck', 'recover', 'allJobs']) await two.run(job);
      const rows = await q('select status from refund_requests where razorpay_payment_id = $1', [x.rzp]);
      return { ok: x.r.status === 'failed' && good(closed) && again[0].status === 200 && back(x.rzp) === 0 && rows.length === 1 && rows[0].status === 'rejected', detail: [short(closed), again.map(short), rows, back(x.rzp)] };
    }),
    'the same, and its time is free again: it does not become a booking either': once(async () => {
      const x = await taken();
      await one.run(...staffDoes('reject', x.r.id, { note: 'no' }));
      await q("update sessions set status = 'cancelled' where id = $1", [x.other]);
      const again = await two.run(...notice('payment.captured', { payment: x.captured }));
      const signature = crypto.createHmac('sha256', 'proof-only').update(`${x.o}|${x.rzp}`).digest('hex');
      const browser = await one.run('success', { body: { razorpay_order_id: x.o, razorpay_payment_id: x.rzp, razorpay_signature: signature } });
      await two.run('allJobs');
      const direct = (await q("select claim_therapist_time($1::uuid, $2::text::date, $2::text::date, '{booked}', '{SLOT_HELD}', now(), '{}', jsonb_build_object('table', 'sessions', 'row', jsonb_build_object('payment_id', (select id from payments where razorpay_order_id = $3), 'client_id', $4::text, 'psychologist_id', $1::uuid::text, 'scheduled_date', $2::text, 'scheduled_time', '11:00:00', 'status', 'booked'))) as r", [x.t, DAY, x.o, ravi.client]))[0].r;
      const n = await count("sessions where psychologist_id = $1 and status = 'booked'", [x.t]);
      return { ok: again.status === 200 && browser.status === 409 && n === 0 && back(x.rzp) === 0 && direct.reason === 'payment_refunding', detail: [short(again), short(browser), n, back(x.rzp), direct] };
    }),
    'staff close it in the moment the payment is told again: closed or sent, never both': Object.assign(async (i) => {
      const x = await taken();
      const rs = await both([writes('refund_requests')], staffDoes('reject', x.r.id, { note: 'no' }), notice('payment.captured', { payment: x.captured }), i);
      const rows = await q('select status from refund_requests where razorpay_payment_id = $1', [x.rzp]);
      const closed = good(rs[0]);
      return { ok: rows.length === 1 && rows[0].status === (closed ? 'rejected' : 'refunded') && back(x.rzp) === (closed ? 0 : 1500), won: closed ? 0 : 1, detail: [rs.map(short), rows, back(x.rzp)] };
    }),
    'paid, the time taken, and no notice comes again: a failed step or a kill in between, and the jobs still find the payment': once(async () => {
      const out = {}; let bad = 0; let took = 80;
      const make = async () => {
        const t = await therapist();
        const o = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
        await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [o]);
        await q("update payments set created_at = now() - interval '20 minutes' where razorpay_order_id = $1", [o]);
        await session(t, meera, '11:00:00');
        const pay = paid(o);
        razorpay.orderPayments = (id) => ({ items: id === o ? [{ id: pay[1].id, status: 'captured', amount: 150000, currency: 'INR', order_id: o, method: 'card', created_at: 1 }] : [] });
        return { o, pay, rzp: pay[1].id };
      };
      const look = async (how, x) => {
        for (let i = 0; i < 3; i += 1) { await q("update refund_requests set updated_at = now() - interval '10 minutes' where razorpay_payment_id = $1", [x.rzp]); await two.run('allJobs'); }
        const [{ status }] = await q('select status from payments where razorpay_order_id = $1', [x.o]);
        const rows = await q('select id, status, razorpay_refund_id from refund_requests where razorpay_payment_id = $1', [x.rzp]);
        const refunded = back(x.rzp) === 1500 && status === 'refunded' && rows.length === 1 && rows[0].status === 'refunded';
        // Killed after the request was claimed and before Razorpay was asked: nobody can know whether
        // it was sent, so it is not sent again. Staff have it in their list as unclear, and Check answers.
        const seen = how === 'killed' && back(x.rzp) === 0 && rows.length === 1 && rows[0].status === 'processing' && !rows[0].razorpay_refund_id
          && (await two.run('refundList', { user: staff, query: { status: 'open' } })).body.data.requests.find((r) => r.id === rows[0].id)?.unclear === true;
        if (!refunded && !seen) bad += 1;
        const k = `${how}: ${refunded ? 'refunded once' : seen ? 'unclear, in the staff list' : `LOST: payment ${status}, ₹${back(x.rzp)}, requests ${JSON.stringify(rows.map((o) => o.status))}`}`; out[k] = (out[k] || 0) + 1;
      };
      await q("create function proof_fail() returns trigger language plpgsql as $f$ begin raise exception 'connection lost'; end $f$");
      await q('create trigger proof_fail before insert on refund_requests for each row execute function proof_fail()');
      const failed = await make();
      await two.run('allJobs');
      await q('drop trigger proof_fail on refund_requests'); await q('drop function proof_fail()');
      await look('its insert failed in the job', failed);
      // (Every write one by one: guardsStops.js.)
      const N = 24; // each round runs the jobs three times over every row that the cases before left
      for (let i = 0; i < N; i += 1) {
        const x = await make();
        const p = await program(); p.removeAllListeners('exit'); p.on('error', () => {});
        const from = Date.now();
        const how = await Promise.race([p.run(...x.pay).then(() => 'finished'), sleep(i ? (i / N) * took : 5000).then(() => 'killed')]);
        if (!i) took = Date.now() - from;
        p.kill('SIGKILL'); await sleep(50);
        await look(how, x);
      }
      console.log(`     ${JSON.stringify(out)}`);
      return { ok: !bad, detail: out };
    }),
    // ── j3 ───────────────────────────────────────────────────────────────────────────────────
    'a refund by hand of a late request, its program killed at any moment: refunded and cancelled, or neither': once(async () => {
      const out = {};
      let took = 60; let bad = 0;
      for (let i = 0; i < ROUNDS; i += 1) {
        const x = await lateRequest();
        const p = await program(); p.removeAllListeners('exit'); p.on('error', () => {});
        const from = Date.now();
        const how = await Promise.race([p.run(...press('byHand', x.id, 1300)).then(() => 'finished'), sleep(i ? (i / ROUNDS) * took : 5000).then(() => 'killed')]);
        if (!i) took = (Date.now() - from) * 1.1;
        p.kill('SIGKILL'); await sleep(40);
        const [r, s] = [(await request(x.id)).status, await statusOf(x.session)];
        if ((r === 'refunded') !== (s === 'refunded') || (r !== 'refunded' && s !== 'booked')) bad += 1;
        out[`${how}: request ${r}, session ${s}`] = (out[`${how}: request ${r}, session ${s}`] || 0) + 1;
      }
      console.log(`     ${JSON.stringify(out)}`);
      return { ok: !bad && Object.keys(out).filter((k) => k.startsWith('killed')).length > 1, detail: out };
    }),
    'the same state from before the release: the job cancels the session; one changed since gets a task': once(async () => {
      const [x, y] = [await lateRequest(), await lateRequest()];
      for (const z of [x, y]) await q("update refund_requests set status = 'refunded', amount_refunded = 1300, decided_at = clock_timestamp(), refunded_at = now() where id = $1", [z.id]);
      await sleep(50);
      await q("update sessions set scheduled_time = '18:00:00', updated_at = clock_timestamp() where id = $1", [y.session]); // as the code of before could
      await two.run('refundCheck'); await two.run('refundCheck');
      const got = [await statusOf(x.session), await statusOf(y.session), await count('tasks where auto_key = $1', [`refund-booked:${y.id}`])];
      return { ok: JSON.stringify(got) === '["refunded","booked",1]' && back(x.rzp) === 0, detail: got };
    }),
    // ── j4 ───────────────────────────────────────────────────────────────────────────────────
    'the whole payment sent back in Razorpay’s dashboard: no new booking for client or staff, live sessions stay, one task names them': once(async () => {
      const p = await purchase({ booked: 2 });
      const refund = real.refund({ id: p.rzp, amount: 390000, notes: {} });
      const told = notice('refund.processed', { refund, payment: paymentAt(p.rzp) });
      const hooks = [await one.run(...told), await two.run(...told)];
      const tries = [await one.run(...next(p.group)), await one.run(...staffNext(p, '15:00:00')), await one.run(...edit(await session(p.t, ravi, '16:00:00'), { package_group_id: p.group }))];
      const states = [await statusOf(p.sessions[0]), await statusOf(p.sessions[1])];
      const tasks = await q('select details from tasks where auto_key = $1', [`refund-package:${p.payment}`]);
      const ok = hooks.every((r) => r.status === 200) && tries.every((r) => is(r, 409, 'PACKAGE_REFUNDED')) && states.every((s) => s === 'booked') && await live(p.group) === 2
        && tasks.length === 1 && p.sessions.slice(0, 2).every((s) => tasks[0].details.includes(s));
      return { ok, detail: [hooks.map(short), tries.map(short), states, tasks] };
    }),
    'a part sent back in the dashboard: one task, nothing refused': once(async () => {
      const p = await purchase({ booked: 2 });
      const refund = real.refund({ id: p.rzp, amount: 50000, notes: {} });
      const told = notice('refund.processed', { refund, payment: paymentAt(p.rzp) });
      await one.run(...told); await two.run(...told);
      const booked = await one.run(...next(p.group));
      const tasks = await count('tasks where auto_key = $1', [`refund-dashboard:${refund.id}`]);
      return { ok: tasks === 1 && good(booked) && await live(p.group) === 3 && (await q('select status from payments where id = $1', [p.payment]))[0].status === 'success', detail: [tasks, short(booked)] };
    }),
    // ── j5, j6 ───────────────────────────────────────────────────────────────────────────────
    'staff put another session into a full package: refused, by its group and by its plan': once(async () => {
      const p = await purchase({ booked: 3 });
      const s = await session(p.t, ravi, '15:00:00');
      const tries = [await one.run(...edit(s, { package_group_id: p.group })), await one.run(...edit(s, { package_id: p.packageId }))];
      const room = await purchase({ booked: 2 });
      const fits = await one.run(...edit(await session(room.t, ravi, '15:00:00'), { package_group_id: room.group }));
      return { ok: tries.every((r) => is(r, 409, 'NO_PLACE')) && await live(p.group) === 3 && good(fits) && await live(room.group) === 3, detail: [tries.map(short), short(fits)] };
    }),
    'two sessions put into the last place of a package: one of the two': async (i) => {
      const p = await purchase({ booked: 2 });
      const [a, b] = [await session(p.t, ravi, '15:00:00'), await session(p.t, ravi, '16:00:00')];
      const rs = await both([atPurchase(p.group)[0], writes('sessions')], edit(a, { package_group_id: p.group }), edit(b, { package_group_id: p.group }), i);
      const w = winner(rs);
      return { ok: w !== null && is(rs[1 - w], 409, 'NO_PLACE') && await live(p.group) === 3, won: w, detail: rs.map(short) };
    },
    'a session made longer by its type: refused when the next one is in its way, saved when not': once(async () => {
      const t = await therapist();
      const [a, b] = [await session(t, ravi, '11:00:00'), await session(t, meera, '14:00:00')];
      await session(t, meera, '12:00:00');
      const rs = [await one.run(...edit(a, { session_type: 'Couple Session' })), await one.run(...edit(b, { session_type: 'Couple Session' }))];
      const [{ session_type: kept }] = await q('select session_type from sessions where id = $1', [a]);
      return { ok: is(rs[0], 409, 'SLOT_TAKEN') && good(rs[1]) && kept === 'Individual Session', detail: [rs.map(short), kept] };
    }),
    'made longer while another client pays for the time after it: one of the two': async (i) => {
      const t = await therapist();
      const a = await session(t, ravi, '11:00:00');
      const rs = await both([['select pg_advisory_xact_lock(hashtextextended($1, 0))', [`therapist:${t}`]]], edit(a, { session_type: 'Couple Session' }), order(t, meera, '12:00:00'), i);
      const w = winner(rs);
      const [{ session_type: type }] = await q('select session_type from sessions where id = $1', [a]);
      const held = await count("slot_locks where psychologist_id = $1 and status = 'SLOT_HELD'", [t]);
      return { ok: w !== null && rs[1 - w].status === 409 && (type === 'Couple Session') === (w === 0) && held === w, won: w, detail: [rs.map(short), type, held] };
    },
    // ── j7, j8 ───────────────────────────────────────────────────────────────────────────────
    'a lost answer that Razorpay then lists as failed: settled as failed, by Check and by the job, and sent again': once(async () => {
      const p = await purchase({ booked: 3 });
      const ids = await requests(p.payment, p.sessions.slice(0, 2));
      razorpay.refund = (r) => { real.refund(r).status = 'failed'; return { lost: true }; };
      const first = [];
      for (const id of ids) { razorpay.refunds = () => ({ items: [] }); first.push(await one.run(...press('refund', id, 1300))); }
      Object.assign(razorpay, real);
      for (const id of ids) await older(id);
      const checked = await two.run(...staffDoes('checkOne', ids[0]));
      await two.run('refundCheck');
      const rows = [await request(ids[0]), await request(ids[1])];
      ledger.get(p.rzp).refunds.length = 0;
      const again = await one.run(...press('refund', ids[0], 1300));
      const ok = first.every((r) => is(r, 502, 'REFUND_UNKNOWN')) && checked.body.data?.found === true && rows.every((r) => r.status === 'failed' && r.failure_reason && r.back === null) && good(again) && back(p.rzp) === 1300;
      return { ok, detail: [first.map(short), short(checked), checked.body.data?.found, rows.map((r) => r.status), short(again)] };
    }),
    'an older refund of the request failed and has no key: it is not the answer to the try that is out now, and ₹1,300 goes once': once(async () => {
      const p = await purchase({ booked: 3 });
      const [id] = await requests(p.payment, p.sessions.slice(0, 1));
      const old = { id: `rfnd_${uuid().slice(0, 14)}`, payment_id: p.rzp, amount: 130000, status: 'failed', notes: { refund_request_id: id } };
      ledger.get(p.rzp).refunds.push(old);
      await q("update refund_requests set status = 'failed', razorpay_status = 'failed', razorpay_refund_id = $2 where id = $1", [id, old.id]);
      razorpay.refund = (r) => { real.refund(r); return { lost: true }; };
      razorpay.refunds = () => ({ items: [old] }); // the new one is not listed yet
      const first = await one.run(...press('refund', id, 1300));
      const states = [];
      const look = async (what) => { states.push([what, (await request(id)).status]); };
      await older(id);
      await two.run('hook', { event: 'refund.failed', refund: old, payment: paymentAt(p.rzp) }); await look('told again');
      await two.run(...staffDoes('checkOne', id)); await look('Check');
      await two.run('refundCheck'); await look('the job');
      const again = await one.run(...press('refund', id, 1300));
      Object.assign(razorpay, real);
      await older(id); await two.run('refundCheck'); await look('listed');
      const sent = ledger.get(p.rzp).refunds.filter((r) => r.status !== 'failed').map((r) => r.amount);
      return { ok: is(first, 502, 'REFUND_UNKNOWN') && is(again, 409, 'REFUND_UNKNOWN') && JSON.stringify(states.map((s) => s[1])) === '["processing","processing","processing","refunded"]' && JSON.stringify(sent) === '[130000]', detail: [short(first), states, short(again), sent] };
    }),
    'after “not sent”: Razorpay’s clear no is shown with its reason, and the next try has the same key and amount': once(async () => {
      const p = await purchase({ booked: 3 });
      const [id] = await requests(p.payment, p.sessions.slice(0, 1));
      const keys = [];
      razorpay.refund = (r) => { keys.push(r.key); return { lost: true }; };
      await one.run(...press('refund', id, 1300));
      await older(id, '25 hours');
      const said = await two.run(...staffDoes('checkOne', id, { notSent: true, note: 'looked' }));
      razorpay.refund = (r) => { keys.push(r.key); return { refused: 'Your account has not enough balance' }; };
      const no = await one.run(...press('refund', id, 1300));
      const shown = await request(id);
      const other = await one.run(...press('refund', id, 1000));
      razorpay.refund = (r) => { keys.push(r.key); return real.refund(r); };
      const sent = await one.run(...press('refund', id, 1300));
      const ok = good(said) && no.status === 502 && no.body.code !== 'REFUND_UNKNOWN' && /balance/.test(no.body.message) && shown.status === 'failed' && /balance/.test(shown.failure_reason)
        && is(other, 400, 'SAME_AMOUNT') && good(sent) && keys.length === 3 && new Set(keys).size === 1 && back(p.rzp) === 1300;
      return { ok, detail: [short(said), short(no), shown.status, shown.failure_reason, short(other), short(sent), new Set(keys).size] };
    }),
    'Razorpay cannot be reached: RAZORPAY_NOT_REACHED for Refund, by hand and Check, and nothing changes': once(async () => {
      const p = await purchase({ booked: 3 });
      const ids = await requests(p.payment, p.sessions.slice(0, 2));
      razorpay.refund = () => ({ lost: true });
      await one.run(...press('refund', ids[1], 1300));
      await older(ids[1], '25 hours');
      razorpay.fetch = () => ({ lost: true }); razorpay.refunds = () => ({ lost: true });
      const before = [await request(ids[0]), await request(ids[1])];
      const rs = [await one.run(...press('refund', ids[0], 1300)), await one.run(...press('byHand', ids[0], 1300)), await one.run(...staffDoes('checkOne', ids[1])), await one.run(...staffDoes('checkOne', ids[1], { notSent: true, note: 'x' }))];
      const after = [await request(ids[0]), await request(ids[1])];
      return { ok: rs.every((r) => is(r, 502, 'RAZORPAY_NOT_REACHED')) && JSON.stringify(before) === JSON.stringify(after) && back(p.rzp) === 0, detail: rs.map(short) };
    }),
    // ── h4, h5, h7, h8 ───────────────────────────────────────────────────────────────────────
    'an older couple’s package: shown, offered, booked, blocked and put in the calendar as 80 minutes, for client and staff': once(async () => {
      const wrong = [];
      const p = await program({ MEET: 'ask' }); const calendar = [];
      razorpay.meet = ({ call, data }) => { if (call === 'generateSessionMeetLink') calendar.push(minutesFrom(data)); return { success: false }; };
      // More package sessions than PostgREST answers at once (1,000): the staff list still has every row.
      const many = await therapist();
      await q(`insert into sessions (id, psychologist_id, client_id, package_id, scheduled_date, scheduled_time, status, session_type, price)
        select gen_random_uuid(), $1, $2, $3, $4::text::date - n, '09:00:00', 'canceled', 'Package Session', 0 from generate_series(1, 1100) n`, [many, meera.client, await pack(many, 'package_3', 3900, 3), DAY]);
      for (const type of ['package_3', 'package', 'grouped']) {
        const x = await purchase({ booked: 1, type });
        await q("update sessions set session_type = 'Couple Session' where id = $1", [x.sessions[0]]);
        const mine = (await one.run('packages', { user: ravi.user })).body.data.clientPackages.find((r) => r.id === x.group)?.session_minutes;
        const theirs = (await one.run('packagesLeft', { user: staff })).body.data.packages.find((r) => r.package_id === x.packageId)?.session_minutes;
        // Opened from a session that says nothing about couples.
        const plain = await session(x.t, ravi, '16:00:00', { package_id: x.packageId, package_group_id: x.group, session_type: 'package', status: 'canceled', package_cancel_rule: 'give_back', price: 0 });
        const detail = (await one.run('sessionById', { user: staff, params: { sessionId: plain } })).body.data?.session;
        const offered = (await one.run('freeTimes', { therapist: x.t, day: DAY, type: 'couple' })).body;
        const at = offered.find((t) => t >= '12:30:00');
        const booked = await p.run(...next(x.group, at));
        const second = offered.find((t) => t >= '10:30:00' && t < '12:00:00');
        const byStaff = await p.run(...staffNext(x, second));
        await sleep(300);
        const made = await q("select session_type, scheduled_time::text as t from sessions where package_group_id = $1 and status = 'booked' and id <> $2", [x.group, x.sessions[0]]);
        const after = async (t) => { const [h, m] = t.split(':').map(Number); const end = h * 60 + m + 80; return ['order', { ...order(x.t, meera, `${String(Math.floor((end - 20) / 60)).padStart(2, '0')}:${String((end - 20) % 60).padStart(2, '0')}:00`)[1] }]; };
        const blocked = [await one.run(...await after(at)), await one.run(...await after(second))];
        const lengths = calendar.splice(0);
        const noneLeft = (await one.run('sessionById', { user: staff, params: { sessionId: plain } })).body.data?.session?.next_session_minutes;
        if (mine !== 80 || theirs !== 80 || detail?.next_session_minutes !== 80 || detail?.session_minutes !== 50 || !good(booked) || !good(byStaff) || made.length !== 2 || made.some((s) => !/couple/i.test(s.session_type))
          || blocked.some((r) => r.status !== 409) || lengths.length !== 2 || lengths.some((n) => n !== 80) || noneLeft !== null) {
          wrong.push([type, mine, theirs, detail?.next_session_minutes, detail?.session_minutes, short(booked), short(byStaff), made, blocked.map(short), lengths, noneLeft]);
        }
      }
      p.removeAllListeners('exit'); p.kill('SIGKILL');
      return { ok: !wrong.length, detail: wrong };
    }),
    'typed lengths of 65 and 100 minutes: booked, next, moved and transferred, with a session right after and at the end of the day': once(async () => {
      const wrong = [];
      for (const minutes of [65, 100]) {
        const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
        const wall = 14 * 60; // a session of 50 minutes at 14:00
        const [close, fits] = [clock(wall - minutes - 5), clock(wall - minutes - 10)];
        const p = await purchase({ booked: 1 });
        await session(p.t, meera, '14:00:00');
        const packageId = await pack(p.t, 'individual', 1500);
        const manual = (time) => ['manual', { user: staff, body: { client_id: ravi.client, psychologist_id: p.t, package_id: packageId, session_type: 'individual', scheduled_date: DAY, scheduled_time: time, amount: 1500, payment_method: 'cash', payment_received_date: DAY, duration_minutes: minutes } }];
        const typed = await session(p.t, ravi, '16:00:00', { duration_minutes: minutes });
        const t2 = await therapist(); await session(t2, meera, '14:00:00');
        const transfer = (time) => ['transfer', { user: staff, params: { sessionId: typed }, body: { new_psychologist_id: t2, new_date: DAY, new_time: time } }];
        const step = async (name, no, yes) => {
          const a = await one.run(...no); const b = await one.run(...yes);
          if (!is(a, 409, 'SLOT_TAKEN') || ![200, 201].includes(b.status)) wrong.push([minutes, name, short(a), short(b)]);
        };
        await step('Book next', staffNext(p, close, { duration_minutes: minutes }), staffNext(p, fits, { duration_minutes: minutes }));
        const [{ id: nextId, d }] = await q("select id, duration_minutes as d from sessions where package_group_id = $1 and scheduled_time::text like $2", [p.group, `${fits.slice(0, 5)}%`]);
        if (d !== minutes) wrong.push([minutes, 'stored', d]);
        await q("update sessions set status = 'cancelled' where id = $1", [nextId]);
        await step('Book', manual(close), manual(fits));
        await q("update sessions set status = 'cancelled' where psychologist_id = $1 and scheduled_time::text like $2", [p.t, `${fits.slice(0, 5)}%`]);
        await step('move', edit(typed, { scheduled_date: DAY, scheduled_time: close }), edit(typed, { scheduled_date: DAY, scheduled_time: fits }));
        await step('transfer', transfer(close), transfer(fits));
        // The last hour is 16:00 to 17:00: staff may run over it, a client's own move may not.
        const late = await therapist();
        const own = await session(late, ravi, '09:00:00', { duration_minutes: minutes });
        const ends = [await one.run('move', { user: ravi.user, params: { sessionId: own }, body: { new_date: DAY, new_time: '16:00:00', psychologist_id: late } }), await one.run(...edit(own, { scheduled_date: DAY, scheduled_time: '16:00:00' }))];
        if (!is(ends[0], 409, 'SLOT_TAKEN') || !good(ends[1])) wrong.push([minutes, 'end of the day', ends.map(short)]);
      }
      return { ok: !wrong.length, detail: wrong };
    }),
    'after an approved refund the package session is refunded, through Razorpay and by hand': once(async () => {
      const p = await purchase({ booked: 3 });
      await one.run(...cancel(ravi, p.sessions[0])); await one.run(...cancel(ravi, p.sessions[1]));
      const ids = [];
      for (const s of p.sessions.slice(0, 2)) ids.push((await q('select id from refund_requests where session_id = $1', [s]))[0].id);
      const waiting = await statusOf(p.sessions[0]);
      const rs = [await one.run(...press('refund', ids[0], 1300)), await one.run(...press('byHand', ids[1], 1300))];
      const got = [await statusOf(p.sessions[0]), await statusOf(p.sessions[1])];
      return { ok: waiting === 'canceled' && rs.every(good) && got.every((s) => s === 'refunded'), detail: [waiting, rs.map(short), got] };
    }),
  };
};
