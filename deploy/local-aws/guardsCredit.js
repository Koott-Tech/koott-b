/**
 * Story 5.8: one payment leads to one thing. guardsProof.js runs these with two programs:
 *
 *   credit    a payment kept for another time (POST /clients/book-session-with-credit) against its
 *             own refund, Razorpay's notice, the jobs, itself, and a program that is killed
 *   own time  the client has a session at the paid time already, or staff booked one by hand
 *   package   a package whose purchase could not be written
 *   and the payments no job may settle: a time that passed, money sent back in Razorpay's dashboard,
 *   assessments
 */
exports.cases = (c) => {
  const { q, one, two, both, program, therapist, pack, session, order, paid, count, ledger, razorpay, ravi, meera, staff, uuid, writes, press, DAY } = c;
  const back = (rzp) => ledger.get(rzp).refunds.reduce((n, r) => n + r.amount, 0) / 100;
  const atOrder = new Map();
  const real = razorpay.refund;
  const PAST = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);


  /** A payment of 1,500 made `age` minutes ago. status null: the order is open, nobody told koott-b yet. */
  const make = async ({ status = 'success', hold = 'EXPIRED', age = 10, taken, packs, dash = 0 } = {}) => {
    // What an earlier round left behind is not this one's.
    await q("update payments set completed_at = now() - interval '30 days' where session_id is null");
    await q("update payments set status = 'failed' where status = 'pending'");
    razorpay.orderPayments = (o) => ({ items: atOrder.has(o) ? [atOrder.get(o)()] : [] });
    razorpay.refund = real;
    const t = await therapist();
    const more = packs ? { packageId: await pack(t, 'package_3', 1500, 3) } : {};
    const o = (await one.run(...order(t, ravi, '11:00:00', more))).body.data.orderId;
    const pay = paid(o);
    const rzp = pay[1].id;
    pay[1].created_at = Math.floor(Date.now() / 1000) - age * 60;
    if (dash) ledger.get(rzp).refunds.push({ id: `rfnd_dash${rzp.slice(4)}`, payment_id: rzp, amount: dash * 100, status: 'processed', notes: {} });
    atOrder.set(o, () => ({ ...pay[1], amount_refunded: back(rzp) * 100, status: back(rzp) >= 1500 ? 'refunded' : 'captured' }));
    await q('update payments set created_at = now() - make_interval(mins => $2) where razorpay_order_id = $1', [o, age]);
    if (status) await q('update payments set status = $2, razorpay_payment_id = $3, completed_at = now() - make_interval(mins => $4) where razorpay_order_id = $1', [o, status, rzp, age]);
    if (hold === 'none') await q('delete from slot_locks where order_id = $1', [o]);
    else if (hold === 'live') await q("update slot_locks set slot_expires_at = now() + interval '9 minutes' where order_id = $1", [o]);
    else if (hold) await q("update slot_locks set status = $2, slot_expires_at = now() - interval '1 minute' where order_id = $1", [o, hold]);
    if (taken) await session(t, meera, '11:00:00');
    const [{ id }] = await q('select id from payments where razorpay_order_id = $1', [o]);
    return { t, o, rzp, pay, id };
  };
  /** Minutes pass and the jobs run. */
  const jobs = async (n = 2, p = two) => {
    for (let i = 0; i < n; i += 1) {
      await q("update refund_requests set updated_at = now() - interval '10 minutes' where status in ('pending', 'processing')");
      await p.run('bookingJobs');
    }
  };
  const aged = (x) => q("update payments set completed_at = now() - interval '10 minutes' where id = $1 and status = 'success'", [x.id]);
  /** Everything one payment led to. */
  const end = async (x) => {
    const [p] = await q('select status, session_id from payments where id = $1', [x.id]);
    const own = await q("select id, status from sessions where payment_id = $1 and status not in ('canceled', 'cancelled', 'refunded')", [x.id]);
    return {
      payment: p.status, linked: Boolean(p.session_id),
      own: own.length,
      all: await count("sessions where client_id = $1 and psychologist_id = $2 and status not in ('canceled', 'cancelled', 'refunded')", [ravi.client, x.t]),
      sent: back(x.rzp),
      requests: (await q('select status from refund_requests where payment_id = $1', [x.id])).map((r) => r.status).join('+'),
      tasks: await count('tasks where auto_key = $1', [`paid-nothing:${x.id}`]),
    };
  };
  const like = (got, want) => Object.entries(want).every(([k, v]) => got[k] === v);
  const BOOKED = { payment: 'success', linked: true, own: 1, all: 1, sent: 0, requests: '', tasks: 0 };
  const REFUNDED = { payment: 'refunded', linked: false, own: 0, sent: 1500, requests: 'refunded', tasks: 0 };
  const FOR_STAFF = { payment: 'success', linked: false, own: 0, sent: 0, requests: '', tasks: 1 };
  const NOTHING_TOLD = { payment: 'success', linked: false, own: 0, sent: 0, requests: '', tasks: 0 };
  /** Many states, each its own payment: every one that ends otherwise is named. */
  const states = (list) => Object.assign(async () => {
    const wrong = [];
    for (const [name, want, run] of list) {
      const got = await run().catch((e) => ({ stopped: e.stack }));
      if (!like(got, want)) wrong.push([name, got]);
      razorpay.refund = real;
    }
    return { ok: !wrong.length, detail: wrong };
  }, { once: true });

  // As after the browser's "Your payment is safe": pending, with its Razorpay id, the hold over.
  const kept = (more = {}) => make({ status: 'pending', age: 15, ...more });
  const credit = async (x, time = '14:00') => ['credit', { user: ravi.user, body: { psychologist_id: x.t, scheduled_date: DAY, scheduled_time: time, transaction_id: (await q('select transaction_id as t from payments where id = $1', [x.id]))[0].t } }];
  const atPayment = (x) => ['select 1 from payments where id = $1 for no key update', [x.id]];
  const atTherapist = (x) => ['select pg_advisory_xact_lock(hashtextextended($1, 0))', [`therapist:${x.t}`]];
  /** A refusal a client can read: 409 with a code, or 400 once the payment itself says it is used. */
  const no = (r) => (r.status === 409 && ['PAYMENT_USED', 'PAYMENT_REFUNDING'].includes(r.body.code)) || r.status === 400;
  const oneThing = (r, e) => (r.status === 200 ? like(e, BOOKED) : no(r) && (like(e, { ...BOOKED }) || like(e, REFUNDED)));
  /**
   * Both wait at the lock when the client's request came first. When the other one came first, it has
   * written the payment or seen the clash before the lock, so the client is answered at once: that
   * order is right too, and must be there as well.
   */
  const against = (other, locks, state, eitherWay = true) => Object.assign(async (i) => {
    const x = await kept(state);
    const [r, o] = await both([locks[0](x), locks[1](x)], await credit(x), other(x), i);
    await jobs();
    const e = await end(x);
    return { ok: oneThing(r, e) && !(o.status >= 500), won: r.status === 200 ? 0 : 1, detail: [r.status, r.body.code || r.body.message, o.body?.message, e] };
  }, { eitherWay });
  const killedAfter = async (writesDone, what) => {
    const p = await program();
    p.removeAllListeners('exit');
    const gone = new Promise((resolve) => { p.on('exit', resolve); });
    await p.run('stopAt', { mode: 'upto', k: writesDone });
    await Promise.race([p.run(...what), gone]);
    p.kill('SIGKILL');
    await gone;
  };
  const byHand = (x, time = '11:00') => ['manual', { user: staff, body: { client_id: ravi.client, psychologist_id: x.t, session_type: 'individual', scheduled_date: DAY, scheduled_time: time, amount: 1500, payment_received_date: new Date().toISOString().slice(0, 10), payment_method: 'cash' } }];
  const browser = (x) => ['success', { body: { razorpay_order_id: x.o, razorpay_payment_id: x.rzp, razorpay_signature: require('crypto').createHmac('sha256', 'proof-only').update(`${x.o}|${x.rzp}`).digest('hex') } }];
  /** Notice, jobs, browser, all of them again: what staff were told once stays as it is. */
  const everybody = async (x, by) => {
    if (by === 'notice') await one.run(...x.pay);
    if (by === 'browser') await one.run(...browser(x));
    await aged(x);
    await jobs(2);
    await two.run(...x.pay);
    await one.run(...browser(x));
    await aged(x);
    await jobs(1);
    return end(x);
  };
  const BY = ['jobs', 'notice', 'browser'];
  const broken = async (table, when, condition, work) => {
    await q(`create function proof_lost() returns trigger language plpgsql as $f$ begin if ${condition} then raise exception 'lost'; end if; return new; end $f$`);
    await q(`create trigger proof_lost before ${when} on ${table} for each row execute function proof_lost()`);
    try { return await work(); } finally { await q(`drop trigger proof_lost on ${table}`); await q('drop function proof_lost()'); }
  };
  const noPurchase = (work) => broken('client_packages', 'insert', 'true', work);
  const whole = async (x) => ({
    ...await end(x), purchases: await count('client_packages where client_id = $1 and psychologist_id = $2', [ravi.client, x.t]),
    grouped: await count('sessions s join client_packages c on c.id = s.package_group_id where s.payment_id = $1', [x.id]),
  });
  const ONE_PACKAGE = { ...BOOKED, purchases: 1, grouped: 1 };

  return {
    'credit: its refund first, then another time': async (i) => {
      const x = await kept({ taken: true });
      const how = ['sent', 'answer lost', 'refused', 'killed after the request'][i % 4];
      if (how === 'answer lost') razorpay.refund = (r) => { real(r); return { lost: true }; };
      if (how === 'refused') razorpay.refund = () => ({ refused: 'Your account does not have enough balance' });
      if (i % 4 === 3) await killedAfter(1, x.pay); else await one.run(...x.pay);
      razorpay.refund = real;
      const r = await two.run(...await credit(x));
      await jobs();
      const e = await end(x);
      return { ok: no(r) && like(e, how === 'refused' ? { own: 0, sent: 0, requests: 'failed' } : REFUNDED), detail: [how, r.status, r.body, e] };
    },
    'credit: another time and its refund at the same moment': against((x) => x.pay, [atPayment, atTherapist], { taken: true }),
    'credit: another time beside the jobs, the first time taken': against(() => ['bookingJobs'], [atPayment, atPayment], { taken: true }, false),
    'credit: another time beside the notice, the first time free again': against((x) => x.pay, [atTherapist, atTherapist], {}),
    'credit: another time beside the jobs, the first time free again': against(() => ['bookingJobs'], [atTherapist, atTherapist], {}),
    'credit: another time beside the notice, the hold still runs': against((x) => x.pay, [atTherapist, atTherapist], { hold: 'live' }),
    'credit: two times at the same moment': async (i) => {
      const x = await kept();
      const rs = await both([atPayment(x), atTherapist(x)], await credit(x, '14:00'), await credit(x, '16:00'), i);
      await jobs();
      const e = await end(x);
      const w = rs.findIndex((r) => r.status === 200);
      return { ok: w > -1 && no(rs[1 - w]) && like(e, BOOKED), won: w, detail: [rs.map((r) => [r.status, r.body.code || r.body.message]), e] };
    },
    'credit: another time while its refund is being sent': async (i) => {
      const x = await kept({ taken: true });
      let r;
      razorpay.refund = async (o) => {
        if (i % 2) r = await two.run(...await credit(x));
        const out = real(o);
        if (i % 2) return out;
        r = await two.run(...await credit(x));
        return { lost: true };
      };
      await one.run(...x.pay);
      razorpay.refund = real;
      const again = await two.run(...await credit(x, '15:00'));
      await jobs();
      const e = await end(x);
      return { ok: r && no(r) && no(again) && like(e, REFUNDED), detail: [r?.status, r?.body, again.status, again.body, e] };
    },
    'credit: another time first, then the notice and every job': async (i) => {
      const x = await kept({ taken: i % 2 === 0 });
      const r = await one.run(...await credit(x));
      const n = await two.run(...x.pay);
      await q(`update payments set completed_at = now() - interval '10 minutes'${i % 4 > 1 ? ', session_id = null' : ''} where id = $1`, [x.id]);
      await Promise.all([one.run('recover'), two.run('recover')]);
      await two.run(...x.pay);
      await jobs(1);
      const e = await end(x);
      return { ok: r.status === 200 && n.body.success === true && like(e, BOOKED), detail: [r.status, n.body, e] };
    },
    'credit: killed between the session and its payment, then booked again': async (i) => {
      const x = await kept({ taken: i % 2 === 0 });
      await killedAfter(1, await credit(x));
      if (i % 4 < 2) await jobs();
      const r = await one.run(...await credit(x, '16:00'));
      await jobs();
      const e = await end(x);
      return { ok: no(r) && like(e, BOOKED), detail: [r.status, r.body, e] };
    },
    'the database itself: one payment, one session, or one package booked up front': Object.assign(async () => {
      const t = await therapist();
      const [p, p2] = [uuid(), uuid()];
      for (const id of [p, p2]) await q("insert into payments (id, client_id, psychologist_id, amount, status, transaction_id) values ($1, $2, $3, 1500, 'success', $4)", [id, ravi.client, t, `PROOF-${id}`]);
      const [g, other] = [uuid(), uuid()];
      let hour = 8;
      const claim = async (row, more = {}) => {
        hour += 1;
        const write = { table: 'sessions', row: { client_id: ravi.client, psychologist_id: t, scheduled_date: DAY, scheduled_time: `${hour}:00`, status: 'booked', ...row }, ...more };
        const [{ r }] = await q("select claim_therapist_time($1, '2000-01-01', '2000-01-01', '{booked}', '{SLOT_HELD}', now(), '{}', $2) as r", [t, write]);
        return r.ok ? 'ok' : r.reason;
      };
      const got = [await claim({ payment_id: p }), await claim({ payment_id: p })];
      const [{ id }] = await q('select id from sessions where payment_id = $1', [p]);
      await q("update sessions set status = 'canceled' where id = $1", [id]);
      got.push(await claim({ payment_id: p }), await claim({ payment_id: p, package_group_id: g }), await claim({ payment_id: p, package_group_id: '' }));
      got.push(await claim({ status: 'booked' }, { id, was: { status: 'canceled' } })); // the same session put back
      got.push(await claim({ payment_id: p2, package_group_id: g }), await claim({ payment_id: p2, package_group_id: g }), await claim({ payment_id: p2, package_group_id: other }), await claim({ payment_id: p2 }));
      got.push(await claim({}), await claim({ package_group_id: g }));
      const want = ['ok', 'payment_used', 'payment_used', 'payment_used', 'payment_used', 'ok', 'ok', 'ok', 'payment_used', 'payment_used', 'ok', 'ok'];
      return { ok: JSON.stringify(got) === JSON.stringify(want), detail: got };
    }, { once: true }),

    'own time: the client has it already, unpaid online: nothing sent, one task': states([
      ...['EXPIRED', 'FAILED', 'RECOVERY_FAILED', 'SLOT_HELD', 'PAYMENT_SUCCESS', 'live'].flatMap((hold) => BY.map((by) => [`${hold}, ${by}`, { ...FOR_STAFF, all: 1 }, async () => {
        const x = await make({ hold, status: by === 'jobs' ? 'success' : null });
        await session(x.t, ravi, '11:00:00', { status: hold === 'FAILED' ? 'rescheduled' : 'booked' });
        return everybody(x, by);
      }])),
      ...['pending', null].map((status) => [`the 10-minute sweeper, ${status || 'never told'}`, { ...FOR_STAFF, all: 1 }, async () => {
        const x = await make({ status, hold: 'SLOT_HELD', age: 15 }); await session(x.t, ravi, '11:00:00'); return everybody(x, 'jobs');
      }]),
      ['no held time, pending', { ...FOR_STAFF, all: 1 }, async () => { const x = await make({ status: 'pending', hold: 'none', age: 15 }); await session(x.t, ravi, '11:00:00'); return everybody(x, 'jobs'); }],
      ['a session that runs into it', { ...FOR_STAFF, all: 1 }, async () => { const x = await make(); await session(x.t, ravi, '10:30:00'); return everybody(x, 'jobs'); }],
      ...['jobs', 'notice'].map((by) => [`staff booked it by hand, ${by}`, { ...FOR_STAFF, all: 1, hand: 201 }, async () => {
        const x = await make({ status: by === 'jobs' ? 'success' : null }); const r = await one.run(...byHand(x)); return { ...await everybody(x, by), hand: r.status };
      }]),
    ]),
    'own time: staff booked another time by hand after the payment: nothing booked, one task': states([
      ...['EXPIRED', 'PAYMENT_SUCCESS', 'live', 'none'].flatMap((hold) => ['jobs', 'notice'].map((by) => [`${hold}, ${by}`, { ...FOR_STAFF, all: 1, hand: 201 }, async () => {
        const x = await make({ hold, status: by === 'jobs' ? (hold === 'none' ? 'pending' : 'success') : null, age: 15 });
        const r = await one.run(...byHand(x, '14:00'));
        return { ...await everybody(x, by), hand: r.status };
      }])),
      ['a session from before the payment is no answer to it', { ...BOOKED, all: 2 }, async () => { const x = await make(); await session(x.t, ravi, '14:00:00', { created_at: new Date(Date.now() - 864e5).toISOString() }); return everybody(x, 'jobs'); }],
      ['one that was cancelled neither', BOOKED, async () => { const x = await make(); await session(x.t, ravi, '14:00:00', { status: 'canceled' }); return everybody(x, 'jobs'); }],
    ]),
    'own time: paid in two tabs, one session and one refund': states(['live', 'SLOT_HELD', 'EXPIRED'].flatMap((hold) => [0, 1].map((first) => [`${hold}, ${first ? 'second' : 'first'} pays first`, { sessions: 1, sent: 1500, tasks: 0 }, async () => {
      const t = await therapist();
      const list = [];
      for (const p of [one, two]) {
        const o = (await p.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
        const pay = paid(o);
        atOrder.set(o, () => ({ ...pay[1], status: back(pay[1].id) ? 'refunded' : 'captured' }));
        list.push(pay);
      }
      await one.run(...list[first]);
      if (hold !== 'live') await q("update slot_locks set status = $2, slot_expires_at = now() - interval '1 minute' where order_id = $1", [list[1 - first][1].order_id, hold]);
      await two.run(...list[1 - first]);
      const orders = list.map((l) => l[1].order_id);
      await q("update payments set completed_at = now() - interval '10 minutes' where razorpay_order_id = any($1)", [orders]);
      await jobs();
      return {
        sessions: await count("sessions where psychologist_id = $1 and status = 'booked'", [t]), sent: back(list[0][1].id) + back(list[1][1].id),
        tasks: await count("tasks where auto_key in (select 'paid-nothing:' || id from payments where razorpay_order_id = any($1))", [orders]),
      };
    }]))),
    'own time: somebody else has it: refunded once, no task': states(['EXPIRED', 'FAILED', 'SLOT_HELD', 'live'].flatMap((hold) => BY.map((by) => [`${hold}, ${by}`, REFUNDED, async () => everybody(await make({ hold, status: by === 'jobs' && hold !== 'live' ? 'success' : null, taken: true }), by === 'jobs' && hold === 'live' ? 'notice' : by)]))),
    'a payment with its session is always finished': states([
      ...['EXPIRED', 'none', 'SESSION_CREATED'].flatMap((hold) => [['14:00:00', DAY, 'rescheduled'], ['11:00:00', PAST, 'completed'], ['11:00:00', DAY, 'canceled']].map(([time, date, status]) => [`hold ${hold}, ${date} ${status}`, { payment: 'success', linked: true, own: status === 'canceled' ? 0 : 1, sent: 0, requests: '', tasks: 0 }, async () => {
        const x = await make({ hold }); await session(x.t, ravi, time, { payment_id: x.id, scheduled_date: date, status });
        if (hold !== 'none') await q('update slot_locks set scheduled_date = $2 where order_id = $1', [x.o, date]);
        await jobs(); return end(x);
      }])),
      ...['PAYMENT_SUCCESS', 'live', 'EXPIRED'].map((hold) => [`hold ${hold}, moved, and another session at the old time`, { payment: 'success', linked: true, own: 1, all: 2, sent: 0, requests: '', tasks: 0 }, async () => {
        const x = await make({ hold }); await session(x.t, ravi, '14:00:00', { payment_id: x.id, status: 'rescheduled' }); await session(x.t, ravi, '11:00:00');
        await jobs(); return end(x);
      }]),
      ['no hold, its time passed, still pending', { payment: 'success', linked: true, own: 1, all: 1, sent: 0, tasks: 0 }, async () => {
        const x = await make({ hold: 'none', status: 'pending', age: 60 * 1440 }); await session(x.t, ravi, '11:00:00', { payment_id: x.id, scheduled_date: PAST, status: 'completed' });
        await q("update payments set razorpay_params = jsonb_set(razorpay_params, '{notes,scheduledDate}', to_jsonb($2::text)) where id = $1", [x.id, PAST]); await jobs(); return end(x);
      }],
    ]),
    'a time that has passed is never booked: one task': states([
      ...['none', 'EXPIRED'].flatMap((hold) => ['jobs', 'notice', 'browser'].map((by) => [`hold ${hold}, ${by}`, { ...FOR_STAFF, all: 0 }, async () => {
        const x = await make({ hold, status: by === 'jobs' ? 'pending' : null, age: 60 * 1440 });
        await q("update payments set razorpay_params = jsonb_set(razorpay_params, '{notes,scheduledDate}', to_jsonb($2::text)) where id = $1", [x.id, PAST]);
        if (hold !== 'none') await q('update slot_locks set scheduled_date = $2 where order_id = $1', [x.o, PAST]);
        return everybody(x, by);
      }])),
      ['no hold, a time still to come is booked', BOOKED, async () => { const x = await make({ hold: 'none', status: 'pending', age: 100 }); await jobs(); return end(x); }],
    ]),

    'package: its purchase cannot be written: finished by the jobs': states([
      ...['live', 'EXPIRED', 'none'].flatMap((hold) => ['notice', 'browser'].map((by) => [`hold ${hold}, ${by}`, { ...ONE_PACKAGE, before: 'unlinked' }, async () => {
        const x = await make({ hold, status: null, packs: true });
        await noPurchase(() => one.run(...(by === 'notice' ? x.pay : browser(x))));
        await one.run('settled');
        const before = (await end(x)).linked ? 'linked' : 'unlinked';
        await aged(x); await jobs(); return { ...await whole(x), before };
      }])),
      ['another time', { ...ONE_PACKAGE, answer: 200 }, async () => { const x = await kept({ packs: true }); const r = await noPurchase(async () => one.run(...await credit(x))); await aged(x); await jobs(); return { ...await whole(x), answer: r.status }; }],
      ['another time, nothing fails', { ...ONE_PACKAGE, answer: 200 }, async () => { const x = await kept({ packs: true }); const r = await one.run(...await credit(x)); return { ...await whole(x), answer: r.status }; }],
      ['its first session cannot be put into it', ONE_PACKAGE, async () => { const x = await make({ hold: 'live', status: null, packs: true }); await broken('sessions', 'update', 'new.package_group_id is not null', () => one.run(...x.pay)); await aged(x); await jobs(); return whole(x); }],
      ['still not after two hours: one task, and finished once it can be', { ...ONE_PACKAGE, tasks: 1, waiting: '{"linked":false,"tasks":1}' }, async () => {
        const x = await make({ hold: 'live', status: null, packs: true });
        const e = await noPurchase(async () => { await one.run(...x.pay); await q("update payments set completed_at = now() - interval '3 hours' where id = $1", [x.id]); await jobs(3); return end(x); });
        await q("update payments set completed_at = now() - interval '3 hours' where id = $1", [x.id]);
        await jobs(); return { ...await whole(x), waiting: JSON.stringify({ linked: e.linked, tasks: e.tasks }) };
      }],
    ]),
    'package: the notice and a job finish it at the same moment: one purchase': async (i) => {
      const x = await make({ hold: 'PAYMENT_SUCCESS', packs: true });
      const [{ package_id: p }] = await q('select package_id from payments where id = $1', [x.id]);
      await session(x.t, ravi, '11:00:00', { payment_id: x.id, package_id: p });
      await both([writes('client_packages')], x.pay, ['recover'], i);
      await jobs(1);
      const e = await whole(x);
      return { ok: like(e, ONE_PACKAGE), detail: e };
    },

    'sent back in Razorpay’s dashboard': states([
      ['a part, the time taken: staff see what is left, no second try, and Refund sends it', { request: 'failed 1000', asked: 0, sent: 500, pressed: 200, after: 1500 }, async () => {
        const x = await make({ taken: true, dash: 500 });
        let asked = 0;
        razorpay.refund = (r) => { asked += 1; return real(r); };
        await everybody(x, 'jobs');
        const [r] = await q('select id, status, amount_suggested::float as s from refund_requests where payment_id = $1', [x.id]);
        const got = { request: `${r?.status} ${r?.s}`, asked, sent: back(x.rzp) };
        const seen = (await two.run('refundList', { user: staff, query: { status: 'open' } })).body.data.requests.find((y) => y.id === r?.id);
        const res = r && seen?.canRefund ? await one.run(...press('refund', r.id, seen.amount_suggested)) : {};
        return { ...got, pressed: res.status, after: back(x.rzp) };
      }],
      ['the whole, the time taken: nothing asked, nothing open', { payment: 'refunded', own: 0, sent: 1500, requests: 'rejected', tasks: 0, asked: 0 }, async () => {
        const x = await make({ taken: true, dash: 1500, status: null });
        let asked = 0;
        razorpay.refund = (r) => { asked += 1; return real(r); };
        await one.run(...x.pay); await jobs(); await two.run(...x.pay);
        return { ...await end(x), asked };
      }],
      ...[[1500, 'whole'], [500, 'part'], [0, 'nothing']].map(([dash, name]) => [`${name}, three hours ago: what the task says`, { tasks: 1, says: name }, async () => {
        const x = await make({ dash, age: 180 }); await jobs();
        const [t] = await q('select title, details from tasks where auto_key = $1', [`paid-nothing:${x.id}`]);
        const text = `${t?.title} ${t?.details}`;
        return { ...await end(x), says: /whole payment was already sent back/i.test(text) && !/no refund|or refunded|send the money back/i.test(text) ? 'whole' : /₹500 of it was already sent back/.test(text) && !/no refund|or refunded/i.test(text) ? 'part' : /no refund/i.test(text) ? 'nothing' : text };
      }]),
    ]),
    'assessments: a task only when koott-b knows that nothing was booked': states([['booked, linked nowhere', 'booked', NOTHING_TOLD], ['still reserved', 'reserved', FOR_STAFF], ['named, but not there', null, NOTHING_TOLD], ['not named at all', undefined, NOTHING_TOLD]].map(([name, status, want]) => [name, want, async () => {
      const x = await make({ age: 20 });
      const id = uuid();
      if (status) await q('insert into assessment_sessions (id, client_id, psychologist_id, status) values ($1, $2, $3, $4)', [id, ravi.client, x.t, status]);
      await q("update payments set razorpay_params = jsonb_set(razorpay_params, '{notes}', razorpay_params->'notes' || $2::jsonb) where id = $1", [x.id, JSON.stringify({ assessmentType: 'assessment', ...(status !== undefined && { assessmentSessionId: id }) })]);
      await jobs(); return end(x);
    }]).concat(['jobs', 'notice'].map((by) => [`booked with this payment, then ${by}`, NOTHING_TOLD, async () => {
      const x = await make({ hold: 'none', status: by === 'jobs' ? 'pending' : null, age: 20 });
      const id = uuid();
      await q("insert into assessment_sessions (id, client_id, psychologist_id, status, payment_id, scheduled_date, scheduled_time) values ($1, $2, $3, 'booked', $4, $5, '11:00')", [id, ravi.client, x.t, x.id, DAY]);
      await q("update payments set razorpay_params = jsonb_set(razorpay_params, '{notes}', razorpay_params->'notes' || $2::jsonb) where id = $1", [x.id, JSON.stringify({ assessmentType: 'assessment', assessmentSessionId: id })]);
      if (by === 'notice') { await one.run(...x.pay); await two.run(...x.pay); }
      await jobs(); return end(x);
    }]))),
  };
};
