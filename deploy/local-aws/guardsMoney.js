/**
 * More cases for guardsProof.js (story 5.8, fix round): Razorpay's answer is lost, late, or its
 * list is behind; a program stops half way; staff take another way round. Each case ends in the
 * ledger, the sessions and the refund requests, not in what an answer said. Cases marked `once`
 * have one order of events; the others are 50 rounds of two programs at the same moment.
 *
 * Here Razorpay never refuses a second refund and ignores the idempotency key, so koott-b's own
 * rule has to hold without it.
 */
const crypto = require('crypto');

exports.cases = (c) => {
  const { q, insert, one, two, both, program, therapist, pack, session, order, move, paid, purchase, requests, press, overlaps, count, good, winner, ledger, mails, razorpay, ravi, meera, staff, uuid, writes, sleep, DAY } = c;
  const real = { ...razorpay };
  const once = (f) => Object.assign(async () => { try { return await f(); } finally { Object.assign(razorpay, real); } }, { once: true });
  const back = (rzp) => ledger.get(rzp).refunds.reduce((n, r) => n + r.amount, 0) / 100;
  const request = async (id) => (await q('select *, amount_refunded::float as back from refund_requests where id = $1', [id]))[0];
  const requestOf = async (session_) => (await q('select id, status from refund_requests where session_id = $1 order by created_at', [session_]))[0];
  const stateOf = async (id) => (await q('select status, psychologist_id, scheduled_time::text as time, price::float as price from sessions where id = $1', [id]))[0];
  const live = (group) => count("sessions where package_group_id = $1 and status in ('booked', 'rescheduled', 'reschedule_requested')", [group]);
  const recorded = async (payment) => (await q("select coalesce(sum(amount_refunded), 0)::float as t from refund_requests where payment_id = $1 and status in ('processing', 'refunded')", [payment]))[0].t;
  const older = (id, how = '10 minutes') => q("update refund_requests set updated_at = now() - $2::interval, decided_at = now() - $2::interval where id = $1", [id, how]);
  const short = (r) => [r.status, r.body?.code || r.body?.message || r.body?.error];
  const is = (r, status, code) => r.status === status && (code === undefined || r.body.code === code);

  const next = (group, time = '15:00:00') => ['bookNext', { user: ravi.user, body: { package_id: group, scheduled_date: DAY, scheduled_time: time } }];
  const edit = (id, body) => ['staffMove', { user: staff, params: { sessionId: id }, body }];
  const cancel = (who, id) => ['cancel', { user: who.user, params: { sessionId: id }, body: {} }];
  const refuse = (id) => ['reject', { user: staff, params: { id }, body: { note: 'no refund' } }];
  const check = (id, body = {}) => ['checkOne', { user: staff, params: { id }, body }];
  const hook = (refund, rzp, event = 'refund.processed') => ['hook', { event, refund, payment: { id: rzp, amount: ledger.get(rzp).amount, amount_refunded: back(rzp) * 100 } }];
  /** Razorpay takes the refund, and its answer never arrives. `behind`: its list does not show it yet. */
  const loses = ({ behind = false } = {}) => {
    razorpay.refund = (r) => { real.refund(r); return { lost: true }; };
    if (behind) razorpay.refunds = () => ({ items: [] });
  };
  const tellsAgain = () => Object.assign(razorpay, real);
  /** A single session, paid through Razorpay. */
  const single = async (time = '11:00:00') => {
    const t = await therapist();
    const pay = paid((await one.run(...order(t, ravi, time))).body.data.orderId);
    await one.run(...pay);
    const [{ id }] = await q('select id from sessions where psychologist_id = $1', [t]);
    return { t, id, rzp: pay[1].id };
  };

  /** The booking's own work marks the session a moment after it was paid. An edit in that moment is refused
   *  as "changed by someone else" and saves nothing (0063), which is not what the case below asks. */
  const still = async (id) => {
    const stamp = async () => (await q('select updated_at::text as at from sessions where id = $1', [id]))[0].at;
    for (let i = 0, was = null, same = 0; i < 100 && same < 5; i += 1) { const at = await stamp(); same = at === was ? same + 1 : 0; was = at; await sleep(200); }
  };

  return {
    // ── 1, 2: a refund without a clear answer ────────────────────────────────────────────────
    'a lost answer: not sent again, not by hand, not refused; the job finds it, and the others stay within ₹3,900': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const ids = await requests(payment, sessions);
      loses({ behind: true });
      const sent = await one.run(...press('refund', ids[0], 1300));
      const tries = [await two.run(...press('refund', ids[0], 1300)), await two.run(...press('byHand', ids[0], 1300)), await two.run(...refuse(ids[0]))];
      const waiting = await request(ids[0]);
      await older(ids[0], '3 days'); // however long it takes, time alone decides nothing
      await two.run('refundCheck');
      const still = await request(ids[0]);
      const later = [await two.run(...press('refund', ids[0], 1300)), await two.run(...press('byHand', ids[0], 1300))];
      const asked = await two.run(...check(ids[0]));
      tellsAgain();
      await older(ids[0], '3 days');
      await two.run('refundCheck');
      const done = await request(ids[0]);
      await one.run(...hook(ledger.get(rzp).refunds[0], rzp)); // the late notice changes nothing more
      const rest = [await one.run(...press('byHand', ids[1], 1300)), await one.run(...press('byHand', ids[2], 1300))];
      const ok = is(sent, 502, 'REFUND_UNKNOWN') && tries.every((r) => r.status === 409) && later.every((r) => is(r, 409, 'REFUND_UNKNOWN'))
        && waiting.status === 'processing' && waiting.razorpay_status === 'unknown' && still.razorpay_status === 'unknown' && asked.body.data?.found === false
        && done.status === 'refunded' && done.back === 1300 && rest.every(good) && back(rzp) === 1300 && await recorded(payment) === 3900;
      return { ok, detail: [short(sent), tries.map(short), later.map(short), done.status, rest.map(short), back(rzp), await recorded(payment)] };
    }),
    'a lost answer that Razorpay’s list shows at once is settled by the same press': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      loses();
      const r = await one.run(...press('refund', id, 1300));
      return { ok: good(r) && back(rzp) === 1300 && (await request(id)).status === 'refunded', detail: [short(r), back(rzp)] };
    }),
    'a lost answer: refused, booked again or put back in between, and the notice then: refunded once, never a live session refunded': once(async () => {
      const { payment, rzp, group, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      loses({ behind: true });
      await one.run(...press('refund', id, 1300));
      const tries = [await two.run(...refuse(id)), await two.run(...next(group)), await two.run(...edit(sessions[0], { status: 'booked' })), await two.run('del', { user: staff, params: { sessionId: sessions[0] }, body: {} })];
      const [held, before] = [await live(group), await stateOf(sessions[0])];
      tellsAgain();
      await one.run(...hook(ledger.get(rzp).refunds[0], rzp));
      const after = await stateOf(sessions[0]);
      const ok = tries.every((r) => r.status >= 400 && r.status < 500) && held === 2 && await live(group) === 2 && before.status !== 'booked' && after.status !== 'booked' && back(rzp) === 1300 && (await request(id)).status === 'refunded';
      return { ok, detail: [tries.map(short), before, after, back(rzp)] };
    }),
    'the program stops while Razorpay is asked, which took it: the job settles it without anybody': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      const p = await program(); p.removeAllListeners('exit'); p.on('error', () => {});
      const gone = new Promise((stopped) => { razorpay.refund = (r) => { real.refund(r); p.kill('SIGKILL'); stopped(); return {}; }; });
      p.run(...press('refund', id, 1300)); await gone; await sleep(200); tellsAgain();
      const soon = await two.run(...press('refund', id, 1300));
      await older(id);
      const job = await two.run('refundCheck');
      const r = await request(id);
      return { ok: soon.status === 409 && r.status === 'refunded' && r.back === 1300 && back(rzp) === 1300, detail: [short(soon), job.body, r.status, back(rzp)] };
    }),
    'the program stops before Razorpay got it: shown as unclear; a person may say so after a day; sent once, same amount and key': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      const keys = [];
      const p = await program(); p.removeAllListeners('exit'); p.on('error', () => {});
      const gone = new Promise((stopped) => { razorpay.refund = (r) => { keys.push(r.key); p.kill('SIGKILL'); stopped(); return {}; }; });
      p.run(...press('refund', id, 1300)); await gone; await sleep(200);
      razorpay.refund = (r) => { keys.push(r.key); return real.refund(r); };
      await older(id, '23 hours');
      await two.run('refundCheck');
      const shown = await request(id);
      const early = await two.run(...check(id, { notSent: true, note: 'not in the dashboard' }));
      await older(id, '25 hours');
      const noNote = await two.run(...check(id, { notSent: true }));
      const said = await two.run(...check(id, { notSent: true, note: 'not in the dashboard' }));
      const other = await two.run(...press('refund', id, 1000));
      const again = await two.run(...press('refund', id, 1300));
      const ok = shown.razorpay_status === 'unknown' && is(early, 409, 'TOO_EARLY') && noNote.status === 400 && good(said) && other.status === 400 && good(again)
        && back(rzp) === 1300 && keys.length === 2 && keys[0] === keys[1] && /^[\w-]{10,}$/.test(keys[0]);
      return { ok, detail: [shown.razorpay_status, short(early), short(noNote), short(said), short(other), short(again), back(rzp), keys.length] };
    }),
    '“refund failed” arrives before Razorpay’s own answer: not refunded, no email, and it can be sent again': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      await q("update clients set email = 'ravi@example.test' where id = $1", [ravi.client]);
      const before = mails.length;
      razorpay.refund = async (r) => {
        const made = real.refund(r);
        ledger.get(rzp).refunds.pop(); // the money stays
        await two.run(...hook({ ...made, status: 'failed' }, rzp, 'refund.failed'));
        return made; // as it was taken: "processed"
      };
      const r = await one.run(...press('refund', id, 1300));
      const [failed, told] = [(await request(id)).status, mails.length - before];
      tellsAgain();
      const again = await one.run(...press('refund', id, 1300));
      const toldNow = mails.length - before;
      await q('update clients set email = $2 where id = $1', [ravi.client, ravi.email]);
      return { ok: !good(r) && failed === 'failed' && told === 0 && good(again) && toldNow === 1 && back(rzp) === 1300, detail: [short(r), failed, told, short(again), toldNow, back(rzp)] };
    }),
    'a notice never writes over a refund by hand: both are kept and counted': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const ids = await requests(payment, sessions);
      const hand = await one.run(...press('byHand', ids[0], 1300));
      const made = real.refund({ id: rzp, amount: 130000, notes: { refund_request_id: ids[0] } }); // from an older version, say
      await two.run(...hook(made, rzp)); await one.run(...hook(made, rzp));
      const kept = await request(ids[0]);
      const second = await one.run(...press('byHand', ids[1], 1300));
      const third = await one.run(...press('byHand', ids[2], 1300));
      const ok = good(hand) && kept.status === 'refunded' && kept.razorpay_refund_id === null && good(second) && third.status === 400 && await recorded(payment) === 3900;
      return { ok, detail: [short(hand), kept.razorpay_refund_id, short(second), short(third), await recorded(payment)] };
    }),
    'the same refund: its late answer and its notice at one moment': async (i) => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      let answered; const made = new Promise((r) => { answered = r; });
      let letGo; const go = new Promise((r) => { letGo = r; });
      razorpay.refund = async (r) => { const x = real.refund(r); answered(x); await go; return x; };
      const pressed = one.run(...press('refund', id, 1300));
      const x = await made; razorpay.refund = real.refund;
      const meanwhile = await two.run(...press('refund', id, 1300));
      const notice = two.run(...hook(x, rzp));
      if (i % 2) await sleep(i % 5);
      letGo();
      const [r] = await Promise.all([pressed, notice]);
      const row = await request(id);
      const ok = good(r) && meanwhile.status === 409 && row.status === 'refunded' && back(rzp) === 1300 && await recorded(payment) === 1300 && await count('refund_requests where payment_id = $1', [payment]) === 1;
      return { ok, won: i % 2, detail: [short(r), short(meanwhile), row.status, back(rzp)] };
    },

    // ── 5, 6, 12: a booking that is cut off, a cancel during the calendar call ───────────────
    'hold ran out, the session was written, the program stopped before the payment row: the notice finishes it': once(async () => {
      const t = await therapist();
      const o = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
      await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [o]);
      const [{ id: payment }] = await q('select id from payments where razorpay_order_id = $1', [o]);
      const own = await session(t, ravi, '11:00:00', { payment_id: payment });
      const pay = paid(o);
      const r = await two.run(...pay);
      const [row] = await q('select status, session_id from payments where id = $1', [payment]);
      const n = await count("sessions where psychologist_id = $1 and status = 'booked'", [t]);
      return { ok: r.body.success === true && n === 1 && back(pay[1].id) === 0 && row.status === 'success' && row.session_id === own, detail: [short(r), n, back(pay[1].id), row] };
    }),
    'free run: hold ran out: the browser and the notice finish one payment, in two programs': async (i) => {
      const t = await therapist();
      const o = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
      await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [o]);
      const pay = paid(o);
      const signature = crypto.createHmac('sha256', 'proof-only').update(`${o}|${pay[1].id}`).digest('hex');
      const browser = one.run('success', { body: { razorpay_order_id: o, razorpay_payment_id: pay[1].id, razorpay_signature: signature } });
      await sleep([0, 5, 15, 30, 45][i % 5]); // the notice comes at each step of it
      const rs = await Promise.all([browser, (i % 2 ? one : two).run(...pay)]);
      const n = await count("sessions where psychologist_id = $1 and status = 'booked'", [t]);
      const [row] = await q('select status from payments where razorpay_order_id = $1', [o]);
      return { ok: n === 1 && back(pay[1].id) === 0 && row.status === 'success', won: i % 2, detail: [rs.map(short), n, back(pay[1].id), row.status] };
    },
    'the time was taken, and Razorpay’s answer to the refund is lost: refunded once, on one request': once(async () => {
      const t = await therapist();
      const o = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
      await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [o]);
      await session(t, meera, '11:00:00');
      const pay = paid(o);
      loses({ behind: true });
      await one.run(...pay); await two.run(...pay); await two.run('recover');
      const [mid] = await q('select id, status, razorpay_status from refund_requests where razorpay_payment_id = $1', [pay[1].id]);
      // The time is free again before Razorpay answers: the payment still does not become a booking.
      await q("update sessions set status = 'cancelled' where psychologist_id = $1", [t]);
      await one.run(...pay); await two.run('recover');
      const booked = await count("sessions where psychologist_id = $1 and status = 'booked'", [t]);
      tellsAgain();
      if (mid) await older(mid.id);
      await two.run('refundCheck'); await one.run(...pay); await two.run('recover');
      const rows = await q('select status, amount_refunded::float as back from refund_requests where razorpay_payment_id = $1', [pay[1].id]);
      const ok = mid?.razorpay_status === 'unknown' && rows.length === 1 && rows[0].status === 'refunded' && rows[0].back === 1500 && back(pay[1].id) === 1500 && booked === 0 && await count("sessions where psychologist_id = $1 and status = 'booked'", [t]) === 0;
      return { ok, detail: [mid, rows, back(pay[1].id), booked] };
    }),
    'staff move a session, the client cancels it during the calendar call: cancelled, refunded, not brought back': once(async () => {
      const p = await program({ MEET: 'ask' });
      const out = [];
      for (const how of ['edit', 'transfer']) {
        const { id, rzp } = await single();
        const to = await therapist();
        await still(id);
        let client;
        razorpay.meet = async () => { if (!client) client = await two.run(...cancel(ravi, id)); return { success: true, meetLink: 'https://meet.example.test/new', eventId: 'evt_new' }; };
        const r = await p.run(...(how === 'edit' ? edit(id, { psychologist_id: to, scheduled_date: DAY, scheduled_time: '14:00:00' }) : ['transfer', { user: staff, params: { sessionId: id }, body: { new_psychologist_id: to, new_date: DAY, new_time: '14:00:00' } }]));
        razorpay.meet = real.meet;
        out.push([how, short(r), client && short(client), (await stateOf(id)).status, back(rzp), is(r, 409) && Boolean(client) && good(client) && (await stateOf(id)).status === 'refunded' && back(rzp) === 1500]);
      }
      p.removeAllListeners('exit'); p.kill('SIGKILL');
      return { ok: out.every((x) => x[5]), detail: out };
    }),

    // ── 3, 4, 7, 8, 9: every way staff change a session ──────────────────────────────────────
    'refused, its place booked again, then put back: never 4 live of 3 paid': once(async () => {
      const { payment, group, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      await one.run(...refuse(id));
      const again = await one.run(...next(group));
      const tries = [await one.run(...edit(sessions[0], { status: 'booked' })), await one.run('status', { user: staff, params: { sessionId: sessions[0] }, body: { status: 'booked' } })];
      return { ok: again.status === 200 && tries.every((r) => is(r, 409, 'NO_PLACE')) && await live(group) === 3, detail: [short(again), tries.map(short), await live(group)] };
    }),
    'put back while another client books its place: one of the two': async (i) => {
      const { payment, group, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      await one.run(...refuse(id));
      const rs = await both([['select pg_advisory_xact_lock(hashtextextended($1, 0))', [`package:${group}`]]], edit(sessions[0], { status: 'booked' }), next(group), i);
      return { ok: winner(rs) !== null && await live(group) === 3, won: winner(rs), detail: [rs.map(short), await live(group)] };
    },
    'put back while its refund is pressed: refunded or booked, not both': async (i) => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      const rs = await both([['select 1 from sessions where id = $1 for update', [sessions[0]]]], press('refund', id, 1300), edit(sessions[0], { status: 'booked' }), i);
      const [s, r] = [await stateOf(sessions[0]), await request(id)];
      const ok = winner(rs) === 0 ? s.status !== 'booked' && back(rzp) === 1300 : s.status === 'booked' && back(rzp) === 0 && r.status === 'rejected';
      return { ok: winner(rs) !== null && ok, won: winner(rs), detail: [rs.map(short), s.status, r.status, back(rzp)] };
    },
    'an open request of a session that is booked (put back by the code of before): refused by Refund and by hand': once(async () => {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, [sessions[0]]);
      await q("update sessions set status = 'booked' where id = $1", [sessions[0]]);
      const tries = [await one.run(...press('refund', id, 1300)), await two.run(...press('byHand', id, 1300))];
      return { ok: tries.every((r) => r.status === 409) && back(rzp) === 0 && (await request(id)).status === 'pending', detail: [tries.map(short), back(rzp)] };
    }),
    'one payment: its booking and its refund, asked of the database in either order: only the first': once(async () => {
      const t = await therapist();
      const ask = async (time) => {
        const o = (await one.run(...order(t, ravi, time))).body.data.orderId;
        const [p] = await q("update payments set status = 'success' where razorpay_order_id = $1 returning id, client_id", [o]);
        await q("update slot_locks set status = 'FAILED' where order_id = $1", [o]);
        return {
          book: async () => (await q("select claim_therapist_time($1, $2, $2, array['booked'], array['SLOT_HELD'], now(), (select coalesce(array_agg('s|' || id || '|' || to_char(scheduled_date, 'YYYY-MM-DD') || '|' || left(scheduled_time::text, 5) || '|'), '{}') from sessions where psychologist_id = $1), $3) as r",
            [t, DAY, { table: 'sessions', row: { client_id: p.client_id, psychologist_id: t, payment_id: p.id, scheduled_date: DAY, scheduled_time: time, status: 'booked', session_type: 'Individual Session', price: 1500 } }]))[0].r,
          giveBack: async () => (await q('select open_payment_refund($1, $2) as r', [p.id, { client_id: p.client_id, amount_paid: 1500, amount_suggested: 1500 }]))[0].r,
        };
      };
      const [a, b] = [await ask('11:00:00'), await ask('14:00:00')];
      const refundFirst = [await a.giveBack(), await a.book()];
      const bookedFirst = [await b.book(), await b.giveBack()];
      const reasons = [refundFirst, bookedFirst].map((x) => x.map((r) => (r.ok ? 'ok' : r.reason)));
      return { ok: JSON.stringify(reasons) === '[["ok","payment_refunding"],["ok","booked"]]', detail: reasons };
    }),
    'put back at a time taken meanwhile: refused, and its refund request stays open': once(async () => {
      const { t, payment, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1));
      await session(t, meera, '09:00:00');
      const r = await one.run(...edit(sessions[0], { status: 'booked' }));
      return { ok: is(r, 409, 'SLOT_TAKEN') && (await request(id)).status === 'pending', detail: [short(r), (await request(id)).status] };
    }),
    'a price that is no number: 400, and nothing moved': once(async () => {
      const t = await therapist();
      const s = await session(t, ravi, '09:00:00');
      const r = await one.run(...edit(s, { scheduled_date: DAY, scheduled_time: '14:00:00', price: 'abc' }));
      return { ok: r.status === 400 && (await stateOf(s)).time.startsWith('09:00'), detail: [short(r), await stateOf(s)] };
    }),
    'a single session, refunded: no way for staff brings it back': once(async () => {
      const out = [];
      for (const body of [{ status: 'booked' }, { status: 'rescheduled', scheduled_date: DAY, scheduled_time: '15:00:00' }]) {
        const { id, rzp } = await single();
        await one.run(...cancel(ravi, id));
        const r = await one.run(...edit(id, body));
        out.push([short(r), (await stateOf(id)).status, back(rzp), is(r, 409) && (await stateOf(id)).status === 'refunded' && back(rzp) === 1500]);
      }
      return { ok: out.every((x) => x[3]), detail: out };
    }),
    'every way staff or the therapist can change a session, its request open and its ₹1,300 sent': once(async () => {
      const asTherapist = (p) => ({ id: p.t, role: 'psychologist' });
      const s = (p) => p.sessions[0];
      const ways = {
        'staff edit': (p) => edit(s(p), { status: 'booked' }),
        'staff status': (p) => ['status', { user: staff, params: { sessionId: s(p) }, body: { status: 'booked' } }],
        transfer: async () => null,
        'therapist edit': (p) => ['tUpdate', { user: asTherapist(p), params: { sessionId: s(p) }, body: { status: 'booked' } }],
        'no-show': (p) => ['noShow', { user: staff, params: { sessionId: s(p) }, body: {} }],
        complete: (p) => ['complete', { user: staff, params: { sessionId: s(p) }, body: {} }],
        delete: (p) => ['del', { user: staff, params: { sessionId: s(p) }, body: {} }],
        'therapist delete': (p) => ['tDelete', { user: asTherapist(p), params: { sessionId: s(p) }, body: {} }],
      };
      ways.transfer = async (p) => ['transfer', { user: staff, params: { sessionId: s(p) }, body: { new_psychologist_id: await therapist(), new_date: DAY, new_time: '16:00:00' } }];
      const wrong = [];
      for (const state of ['open', 'sent']) {
        for (const [name, call] of Object.entries(ways)) {
          const p = await purchase({ booked: 3 });
          await one.run(...cancel(ravi, s(p)));
          const { id } = await requestOf(s(p));
          if (state === 'sent') await one.run(...press('refund', id, 1300));
          const r = await one.run(...await call(p));
          const [now, req, again] = [await stateOf(s(p)), (await request(id)).status, await two.run(...next(p.group))];
          const alive = now && ['booked', 'rescheduled', 'completed', 'no_show', 'noshow'].includes(now.status);
          const held = await live(p.group);
          const [{ used }] = await q('select package_places_used($1) as used', [p.group]);
          const ok = await count('payments where id = $1', [p.payment]) === 1 && used <= 3 && held <= 3
            // sent: nothing changes. open: changed and the request withdrawn with it, or (refused, or
            // only its therapist changed) still cancelled with its request. A no-show's place is free, as today.
            && (state === 'sent' ? !good(r) && now && !alive && again.status === 400 && back(p.rzp) === 1300
              : alive ? good(r) && req === 'rejected' && again.status === (name === 'no-show' ? 200 : 400) : now && req === 'pending' && again.status === 400);
          if (!ok) wrong.push([state, name, short(r), now?.status || 'gone', req, short(again), used, back(p.rzp)]);
        }
      }
      return { ok: !wrong.length, detail: wrong };
    }),

    // ── 10, 11: assessments, working hours ───────────────────────────────────────────────────
    'an assessment and a payment for one time': async (i) => {
      const t = await therapist();
      const rs = await both([['select pg_advisory_xact_lock(hashtextextended($1, 0))', [`therapist:${t}`]], writes('assessment_sessions, slot_locks')], await assessment(t), order(t, ravi, '11:00:00'), i);
      const w = winner(rs);
      return { ok: w !== null && rs[1 - w].status === 409, won: w, detail: rs.map(short) };
    },
    'an assessment is refused at a time somebody is paying for': once(async () => {
      const t = await therapist();
      await one.run(...order(t, ravi, '11:00:00'));
      const r = await one.run(...await assessment(t));
      return { ok: r.status === 409, detail: short(r) };
    }),
    'a transfer without a length keeps the 100 minutes staff typed': once(async () => {
      const [t, there] = [await therapist(), await therapist()];
      const s = await session(t, ravi, '09:00:00');
      await q('update sessions set duration_minutes = 100 where id = $1', [s]);
      await session(there, meera, '12:00:00');
      const to = (time) => one.run('transfer', { user: staff, params: { sessionId: s }, body: { new_psychologist_id: there, new_date: DAY, new_time: time } });
      const refused = await to('11:00:00'); // 50 minutes would fit before 12:00
      const fits = await to('10:00:00');
      return { ok: is(refused, 409, 'SLOT_TAKEN') && good(fits), detail: [short(refused), short(fits)] };
    }),
    'a therapist’s hours after a session leaves: an hour an older booking took out comes back, a lunch break and a day off stay': once(async () => {
      const free = async (t) => (await one.run('freeTimes', { therapist: t, day: DAY, type: 'individual' })).body;
      const hours = (t, list) => q('update availability set time_slots = $2::jsonb where psychologist_id = $1', [t, JSON.stringify(list)]);
      const ALL = ['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM'];
      const ways = {
        'client cancels': (s) => cancel(ravi, s), 'staff cancel': (s) => ['staffCancel', { user: staff, params: { sessionId: s }, body: {} }],
        'staff move': (s) => edit(s, { scheduled_date: DAY, scheduled_time: '14:00:00' }), 'client moves': (s, t) => move(t, ravi, s, '14:00:00'),
      };
      const out = {};
      for (const [name, call] of Object.entries(ways)) {
        const t = await therapist(); const s = await session(t, ravi, '11:00:00');
        await hours(t, ALL.filter((x) => x !== '11:00 AM'));
        const r = await one.run(...call(s, t));
        for (let i = 0; i < 20 && !(await free(t)).includes('11:00:00'); i += 1) await sleep(100);
        out[name] = good(r) && (await free(t)).includes('11:00:00');
      }
      const lunch = await therapist(); const at1 = await session(lunch, ravi, '13:00:00');
      await hours(lunch, ALL.filter((x) => !['12:00 PM', '1:00 PM'].includes(x)));
      const off = await therapist(); const s = await session(off, ravi, '11:00:00');
      await q("update availability set is_available = false, time_slots = '[]' where psychologist_id = $1", [off]);
      const early = await therapist(); const s9 = await session(early, ravi, '09:00:00');
      await hours(early, ['9:00 AM', '10:00 AM']);
      const moved = [await one.run(...edit(at1, { psychologist_id: await therapist() })), await one.run(...edit(s, { psychologist_id: await therapist() })), await one.run(...edit(s9, { psychologist_id: await therapist(), scheduled_date: DAY, scheduled_time: '15:00:00' }))];
      await sleep(500);
      const day = async (t) => (await q('select is_available, time_slots from availability where psychologist_id = $1', [t]))[0];
      out.lunch = moved.every(good) && !(await free(lunch)).some((x) => /^1[23]:/.test(x));
      out.off = (await day(off)).is_available === false && !(await free(off)).length;
      out.newTime = !(await free(early)).some((x) => x.startsWith('15'));
      return { ok: Object.values(out).every(Boolean), detail: [out, moved.map(short)] };
    }),

    // ── The join with story 5.5 ──────────────────────────────────────────────────────────────
    'a change of therapist and Mark as paid': async (i) => {
      const [t, other] = [await therapist(), await therapist()];
      // Without a rate the payout waits (story 5.8), and nobody would race.
      for (const psychologist_id of [t, other]) await insert('doctor_commissions', { psychologist_id, doctor_commission_first_session: 900, doctor_commission_followup: 900, effective_from: '2025-01-01', is_active: true });
      const id = await session(t, ravi, '10:00:00', { status: 'completed', price: 1500, scheduled_date: PAST });
      const rs = await both([['select 1 from sessions where id = $1 for update', [id]]],
        i % 4 < 2 ? edit(id, { psychologist_id: other }) : ['transfer', { user: staff, params: { sessionId: id }, body: { new_psychologist_id: other } }],
        ['markPaid', { user: staff, body: { psychologist_id: t, sessionIds: [id] } }], i);
      const s = await stateOf(id);
      const paidRows = await q("select psychologist_id from commission_history where session_id = $1 and payment_status = 'paid'", [id]);
      const w = winner(rs);
      const ok = w !== null && rs[1 - w].status === 409 && (w === 0 ? s.psychologist_id === other && !paidRows.length : s.psychologist_id === t && paidRows.length === 1 && paidRows[0].psychologist_id === t);
      return { ok, won: w, detail: [rs.map(short), s.psychologist_id === t ? 'stayed' : 'moved', paidRows.length] };
    },

    // ── Everything at once ───────────────────────────────────────────────────────────────────
    '40 mixed calls at once from two programs, three times: no overlap, no place or rupee too many, no deadlock': once(async () => {
      const wrong = [];
      for (let k = 0; k < 3; k += 1) {
        const ps = [await purchase({ booked: 3 }), await purchase({ booked: 3 })];
        const reqs = [];
        for (const p of ps) reqs.push((await requests(p.payment, p.sessions.slice(0, 1)))[0]);
        const calls = [];
        for (let i = 0; i < 40; i += 1) {
          const p = ps[i % 2]; const s = p.sessions[1 + (i >> 1) % 2]; const h = `${String(10 + (i % 8)).padStart(2, '0')}:00:00`;
          calls.push([
            () => edit(s, { scheduled_date: DAY, scheduled_time: h }), () => cancel(ravi, s), () => next(p.group, h), () => order(p.t, meera, h), () => press('refund', reqs[i % 2], 1300),
            () => press('byHand', reqs[i % 2], 1300), () => edit(s, { psychologist_id: ps[(i + 1) % 2].t }), () => edit(p.sessions[0], { status: 'booked' }),
          ][(i * 5 + k + (i >> 3)) % 8]());
        }
        const rs = await Promise.all(calls.map((x, i) => (i % 2 ? one : two).run(...x)));
        rs.filter((r) => !r.status || r.status >= 500).forEach((r) => wrong.push(short(r)));
        for (const p of ps) {
          const [{ used }] = await q('select package_places_used($1) as used', [p.group]);
          if (await overlaps(p.t) || used > 3 || back(p.rzp) > 3900 || await recorded(p.payment) > 3900 || await live(p.group) > 3) wrong.push([await overlaps(p.t), used, back(p.rzp)]);
        }
      }
      const [{ n }] = await q('select deadlocks::int as n from pg_stat_database where datname = current_database()');
      if (n) wrong.push(`${n} deadlocks`);
      return { ok: !wrong.length, detail: wrong };
    }),
  };

  async function assessment(t, time = '11:00:00') {
    const id = uuid();
    await insert('assessments', { id, slug: `a-${id.slice(0, 8)}`, status: 'published', hero_title: 'A', assessment_price: 5000 });
    return ['assess', { user: meera.user, body: { assessment_id: id, psychologist_id: t, scheduled_date: DAY, scheduled_time: time } }];
  }
};
const PAST = new Date(Date.now() + 330 * 60000 - 3 * 864e5).toISOString().slice(0, 10);
