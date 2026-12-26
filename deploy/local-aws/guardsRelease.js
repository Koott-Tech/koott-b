/**
 * The release of story 5.8, step by step, on a real Postgres. Run by guardsProof.js:
 *
 *   BEFORE=<folder with the koott-b that runs today, and its node_modules> node deploy/local-aws/guardsProof.js [plain | supabase]
 *
 *   rows      what the code before wrote after 0063, read and used by the code after it
 *   together  both at once on that database, as while the new one starts and the old one stops
 *   without   the code after it on a database that does not have 0063 (put back by its own rollback)
 *
 * `one` is the code before, `two` the code after. Here Razorpay refuses to pay back more than it
 * took, as the real one does. `gap ` lines are what only stopping the old code closes: they are
 * counted, with where each one ends, and do not fail the run.
 */
const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(__dirname, '..', '..', 'supabase', 'migrations', '0063_refund_and_booking_guards.sql');

async function run(c) {
  const { q, insert, uuid, sleep, one, two, both, writes, say, which, only, ROUNDS, DAY, therapist, pack, session, order, move, paid, purchase, requests, press, overlaps, count, good, ledger, razorpay, ravi, meera, staff, reload } = c;
  const send = razorpay.refund;
  const backOf = (id) => ledger.get(id).refunds.reduce((n, r) => n + r.amount, 0) / 100;
  razorpay.refund = (r) => (backOf(r.id) * 100 + r.amount > ledger.get(r.id).amount ? { refused: 'The total refund amount is greater than the refund payment amount' } : send(r));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const free = async (p, t) => (await p.run('freeTimes', { therapist: t, day: DAY, type: 'individual' })).body;
  const gap = (what) => console.log(`gap  ${which}: ${what}`);
  const part = (name) => !only || only === name;
  /** Both ways round: `f(first, second, 'before' | 'after')`. */
  const ways = async (what, f) => { for (const [a, b, name] of [[one, two, 'old, then new'], [two, one, 'new, then old']]) { const bad = await f(a, b, name); say(!bad, `${what} (${name})${bad ? `: ${JSON.stringify(bad)}` : ''}`); } };
  const cancel = (who, id) => ['cancel', { user: who.user, params: { sessionId: id }, body: {} }];
  const next = (group, time) => ['bookNext', { user: ravi.user, body: { package_id: group, scheduled_date: DAY, scheduled_time: time } }];
  const assessment = async (t, who, time) => {
    const id = uuid();
    await insert('assessments', { id, slug: `a-${id.slice(0, 8)}`, status: 'published', hero_title: 'A', assessment_price: 5000 });
    return ['assess', { user: who.user, body: { assessment_id: id, psychologist_id: t, scheduled_date: DAY, scheduled_time: time } }];
  };
  const statusOf = async (id) => (await q('select status from sessions where id = $1', [id]))[0].status;

  // ── What one writes, the other reads ───────────────────────────────────────────────────────
  if (part('rows')) {
    await ways('a held time is refused to others and not offered; its holder pays the other program and has the session', async (a, b) => {
      const t = await therapist();
      const held = await a.run(...order(t, ravi, '11:00:00'));
      const other = await b.run(...order(t, meera, '11:00:00'));
      const offered = (await free(b, t)).includes('11:00:00');
      const done = await b.run(...paid(held.body.data.orderId));
      const again = await a.run(...order(t, meera, '11:00:00'));
      const live = await count("sessions where psychologist_id = $1 and status = 'booked'", [t]);
      return !(good(held) && other.status === 409 && !offered && done.body.success && again.status === 409 && live === 1) && [held.status, other.status, offered, done.body, again.status, live];
    });
    await ways('a couple’s hold of 80 minutes keeps the times beside it from the other', async (a, b) => {
      const t = await therapist();
      const couple = await pack(t, 'couple', 2500);
      const [time, beside] = ['09:00:00', '10:00:00'];
      const held = await a.run(...order(t, ravi, time, { packageId: couple, amount: 2500, sessionType: 'Couple Session' }));
      const other = await b.run(...order(t, meera, beside));
      return !(good(held) && other.status === 409) && [held, other.status, other.body.message];
    });
    await ways('a moved session is at its new time for both', async (a, b) => {
      const t = await therapist();
      const s = await session(t, ravi, '09:00:00');
      const moved = await a.run(...move(t, ravi, s, '14:00:00'));
      const other = await b.run(...order(t, meera, '14:00:00'));
      const old = await b.run(...order(t, meera, '09:00:00'));
      return !(good(moved) && other.status === 409 && good(old)) && [moved, other.status, old.body];
    });
    {
      const { payment, rzp, group, sessions } = await purchase({ booked: 3 });
      await one.run(...cancel(ravi, sessions[0]));
      const before = backOf(rzp);
      const [r] = await q('select status, amount_refunded::float as a, package_rule from refund_requests where payment_id = $1', [payment]);
      const [{ used }] = await q('select package_places_used($1) as used', [group]);
      const again = await two.run(...next(group, '15:00:00'));
      const second = await two.run(...cancel(ravi, sessions[1]));
      const third = await two.run('staffCancel', { user: staff, params: { sessionId: sessions[2] }, body: {} });
      say(before === 3900 && used === 3 && again.status === 400 && good(second) && good(third) && backOf(rzp) === 3900 && (await count('refund_requests where payment_id = $1', [payment])) === 1,
        `a client cancels session 1 of a package of 3 in the old code, which sends all of ₹${before} (fault 1, as today; request ${r.status}, ₹${r.a}); the new code counts it: that place is not booked again, and cancelling 2 and 3 asks for nothing more: ${JSON.stringify([used, again.status, second.body.message, backOf(rzp)])}`);
    }
    {
      const { payment, group, rzp, sessions } = await purchase({ booked: 3 });
      const [id] = await requests(payment, sessions.slice(0, 1), one);
      const [{ s }] = await q('select amount_suggested::float as s from refund_requests where id = $1', [id]);
      const place = await two.run(...next(group, '15:00:00'));
      const share = await two.run(...press('refund', id, 1300));
      const [id2] = await requests(payment, sessions.slice(1, 2), two);
      const tooMuch = await two.run(...press('refund', id2, 2600.01));
      const rest = await two.run(...press('refund', id2, 1300));
      const [{ status }] = await q('select status from payments where id = $1', [payment]);
      say(place.status === 400 && good(share) && tooMuch.status === 400 && good(rest) && backOf(rzp) === 2600 && status === 'success',
        `staff "Cancel & refund" in the old code opens a request that suggests ₹${s}; the new code takes the amount staff type, counts it (${tooMuch.body.message}), and does not book that place again`);
    }
    for (const first of ['book', 'check']) {
      const { t, group, payment, rzp, sessions } = await purchase({ booked: 3 });
      await one.run(...cancel(ravi, sessions[1])); // the old code opens no request for it
      const none = await count('refund_requests where payment_id = $1', [payment]);
      const steps = { book: () => two.run(...next(group, '15:00:00')), check: () => two.run('check') };
      const a = await steps[first]();
      const b = await steps[first === 'book' ? 'check' : 'book']();
      const [asked, booked] = [await count('refund_requests where session_id = $1', [sessions[1]]), await count("sessions where package_group_id = $1 and status = 'booked'", [group]) - 2];
      await q("update sessions set updated_at = now() - interval '30 days' where psychologist_id = $1", [t]);
      say(none === 0 && asked + booked === 1 && backOf(rzp) === 0, `a client cancels session 2 in the old code, which leaves no request; in the new one ${first === 'book' ? 'it is booked again, and then not refunded' : 'the 15-minute check asks for its ₹1,300, and then it is not booked again'}: ${JSON.stringify([none, asked, booked, a.status || a.body, b.status || b.body])}`);
    }
    await ways('a session not held (no-show) of a package opens no refund, and its place is free as today', async (a, b) => {
      const { t, group, payment, sessions } = await purchase({ booked: 3 });
      const mark = await a.run('noShow', { user: staff, params: { sessionId: sessions[1] }, body: {} });
      await two.run('check');
      const again = await b.run(...next(group, '15:00:00'));
      const asked = await count('refund_requests where payment_id = $1', [payment]);
      await q("update sessions set updated_at = now() - interval '30 days' where psychologist_id = $1", [t]);
      return !(good(mark) && asked === 0 && again.status === 200) && [mark, asked, again.status, again.body.message];
    });
    await ways('one session paid on its own: cancelled by one, all of it refunded, once', async (a, b) => {
      const t = await therapist();
      const pay = paid((await a.run(...order(t, ravi, '11:00:00'))).body.data.orderId);
      await a.run(...pay);
      const [{ id }] = await q('select id from sessions where psychologist_id = $1', [t]);
      const first = await a.run(...cancel(ravi, id));
      const second = await b.run(...cancel(ravi, id));
      return !(first.body.data?.refund?.status === 'sent' && second.status === 400 && backOf(pay[1].id) === 1500 && await statusOf(id) === 'refunded') && [first, second.status, second.body, backOf(pay[1].id), await statusOf(id)];
    });
  }

  if (part('rows')) {
    // The old code takes the hour of a moved session out of the therapist's hours.
    const t = await therapist();
    const s = await session(t, ravi, '09:00:00');
    const there = await one.run(...move(t, ravi, s, '14:00:00'));
    await sleep(500);
    const out = !(await q('select time_slots::text as h from availability where psychologist_id = $1', [t]))[0].h.includes('2:00 PM');
    const away = await two.run('staffMove', { user: staff, params: { sessionId: s }, body: { scheduled_date: DAY, scheduled_time: '11:00:00' } });
    for (let i = 0; i < 20 && !(await free(two, t)).includes('14:00:00'); i += 1) await sleep(100);
    say(good(there) && good(away) && (await free(two, t)).includes('14:00:00'), `a session the old code moved to 14:00 is moved away by the new one: 14:00 is offered again (the old one ${out ? 'had taken it out of the hours' : 'left the hours alone'}) ${JSON.stringify([there, away].map((r) => r.body.message))}`);
    if (out) gap('while the old code runs, a session it books or moves still takes its hour out of the therapist’s hours; the new code gives it back when that session leaves');
    await ways('an assessment at 11:00 keeps a payment for 11:00 away', async (a, b) => {
      const t2 = await therapist();
      const first = await a.run(...await assessment(t2, meera, '11:00:00'));
      const pay = await b.run(...order(t2, ravi, '11:00:00'));
      return !(first.status < 300 && pay.status === 409) && [first.status, first.body.message, pay.status];
    });
  }

  // ── Both at the same moment ────────────────────────────────────────────────────────────────
  if (part('together')) {
    // `worst`: both are stopped at their last step, after each has looked, and let go together.
    const worst = [writes('sessions, slot_locks')];
    const rounds = async (what, lock, f) => {
      const out = new Map();
      for (let i = 0; i < ROUNDS; i += 1) { const k = await f(lock, i); out.set(k, (out.get(k) || 0) + 1); }
      return [...out].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} × ${k}`).join('; ');
    };
    const couples = new Map();
    const orders = (same_) => async (lock, i) => {
      const t = await therapist();
      const later = same_ ? order(t, meera, '11:00:00') : order(t, meera, '10:00:00');
      if (!same_) couples.set(t, await pack(t, 'couple', 2500));
      const first = same_ ? order(t, ravi, '11:00:00') : order(t, ravi, '09:00:00', { packageId: couples.get(t), amount: 2500, sessionType: 'Couple Session' });
      const rs = await both(lock, first, later, i);
      const won = rs.filter(good);
      if (won.length < 2) return won.length === 1 && rs.some((r) => r.status === 409) ? 'one has it, the other told before paying' : `UNEXPECTED ${JSON.stringify(rs.map((r) => [r.status, r.body.message]))}`;
      // Both were let to pay. Razorpay's notices go to the old code, the new one, or one to each.
      const pays = rs.map((r) => paid(r.body.data.orderId));
      if (!same_) { pays[0][1].amount = 250000; ledger.set(pays[0][1].id, { amount: 250000, refunds: [] }); }
      const [a, b] = [[one, one], [two, two], [one, two], [two, one]][i % 4];
      for (const [p, x] of [[a, pays[0]], [b, pays[1]]]) await p.run(...x);
      const ends = async () => [await count("sessions where psychologist_id = $1 and status = 'booked'", [t]), pays.filter(([, x]) => ledger.get(x.id).refunds.reduce((n, r) => n + r.amount, 0) === x.amount).length];
      let [live, refunded] = await ends();
      let how = `notices to ${a === b ? (a === one ? 'the old' : 'the new') : 'both'}`;
      if (live + refunded < 2) { // the old code leaves this one for its recovery job, which gives up
        await two.run('recover');
        [live, refunded] = await ends();
        how += ', then the new recovery job';
      }
      const clash = await overlaps(t);
      return `both held it and paid (${how}): ${live} session(s), ${refunded} refunded in full${clash ? ', TWO SESSIONS OVERLAP' : ''}${live + refunded === 2 ? '' : ' UNEXPECTED'}`;
    };
    for (const [what, f] of [['the same time', orders(true)], ['overlapping times', orders(false)]]) {
      const apart = await rounds(what, null, f);
      const worstOut = await rounds(what, worst, f);
      say(!/UNEXPECTED/.test(apart + worstOut), `an order in the old code and one in the new for ${what}: every payment ends as a session or a full refund`);
      gap(`${what}, started together: ${apart}`);
      gap(`${what}, both stopped at their last step: ${worstOut}`);
    }
    const moves = async (lock, i) => {
      const t = await therapist();
      const s = await session(t, ravi, '09:00:00');
      const rs = await both(lock, i % 4 < 2 ? move(t, ravi, s, '12:00:00') : order(t, ravi, '12:00:00'), i % 4 < 2 ? order(t, meera, '12:00:00') : move(t, meera, await session(t, meera, '14:00:00'), '12:00:00'), i);
      const won = rs.filter(good).length;
      return won === 1 ? 'one has it, the other is told' : won === 2 ? 'both have it: a session moved there and a hold' : `UNEXPECTED ${JSON.stringify(rs.map((r) => [r.status, r.body.message]))}`;
    };
    for (const [how, lock] of [['started together', null], ['both stopped at their last step', worst]]) {
      const out = await rounds('', lock, moves);
      say(!/UNEXPECTED/.test(out), `a move in one and an order in the other, ${how}: each is answered`);
      gap(`a move and an order for one time, ${how}: ${out}`);
    }
    const assess = async (lock, i) => {
      const t = await therapist();
      const rs = await both(lock, await assessment(t, meera, '11:00:00'), order(t, ravi, '11:00:00'), i);
      const won = rs.filter((r) => r.status < 300).length;
      return won === 1 ? 'one has it, the other is told' : won === 2 ? 'both have it: an assessment and a hold' : `UNEXPECTED ${JSON.stringify(rs.map((r) => [r.status, r.body.message]))}`;
    };
    const aside = await rounds('', [writes('assessment_sessions, slot_locks')], assess);
    say(!/UNEXPECTED/.test(aside), 'an assessment in the old code and an order in the new one: each is answered');
    gap(`an assessment in the old code and an order in the new one, both stopped at their last step: ${aside}`);
    // Refunds: old and new, by the button and by hand.
    for (const [a, b] of [['refund', 'refund'], ['byHand', 'refund'], ['refund', 'byHand'], ['byHand', 'byHand']]) {
      const round = (lock, order_) => async (_l, i) => {
        const { payment, rzp, sessions } = await purchase({ booked: 3 });
        const ids = await requests(payment, sessions.slice(0, 2), two);
        const [x, y] = [press(a, ids[0], 2600), press(b, ids[1], 1300.01)];
        const rs = order_ === 'old first' ? [await one.run(...x), await two.run(...y)] : order_ === 'new first' ? [await two.run(...y), await one.run(...x)].reverse() : await both(lock, x, y, i);
        const [{ total }] = await q("select coalesce(sum(amount_refunded), 0)::float as total from refund_requests where payment_id = $1 and status in ('processing', 'refunded')", [payment]);
        if (backOf(rzp) > 3900) return `UNEXPECTED Razorpay sent ₹${backOf(rzp)}`;
        return total <= 3900 ? `within ₹3,900 (${rs.filter(good).length} went through)` : `₹${total} recorded, ₹${backOf(rzp)} of it by Razorpay`;
      };
      const names = `old ${a === 'refund' ? 'Refund' : 'by hand'} ₹2,600, new ${b === 'refund' ? 'Refund' : 'by hand'} ₹1,300.01`;
      const n = [];
      for (const [how, lock, order_] of [['old first', null, 'old first'], ['new first', null, 'new first'], ['started together', null, ''], ['both stopped at their last step', [writes('refund_requests')], '']]) n.push([how, await rounds('', lock, round(lock, order_))]);
      say(!/UNEXPECTED/.test(JSON.stringify(n)), `${names}: Razorpay never sends more than ₹3,900`);
      say(/^\d+ × within/.test(n[0][1]) && !n[0][1].includes(';'), `${names}: what the old one sent is counted by the new one`);
      n.slice(1).filter(([, out]) => out.includes('recorded')).forEach(([how, out]) => gap(`${names}, ${how}: ${out}`));
    }
  }

  // ── The new code without 0063 ──────────────────────────────────────────────────────────────
  if (part('without')) {
    const t = await therapist();
    const single = await session(t, meera, '09:00:00');
    const held = (await two.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
    const own = (await two.run(...order(t, meera, '15:00:00'))).body.data.orderId;
    const ownPay = paid(own);
    await two.run(...ownPay);
    const [{ id: mine }] = await q("select id from sessions where psychologist_id = $1 and scheduled_time = '15:00'", [t]);
    const { payment, group, rzp, sessions } = await purchase({ booked: 2 });
    const [asked] = await requests(payment, sessions.slice(1), two);
    const state = async () => JSON.stringify(await Promise.all([
      q('select id, status, scheduled_date, scheduled_time from sessions order by id'), q('select id, status from payments order by id'),
      q('select id, status, amount_refunded from refund_requests order by id'), q('select id, status from slot_locks order by id'), [...ledger.values()].map((x) => x.refunds.length),
    ]));
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    await q(sql.split('\n').filter((l) => /^--   (drop|alter)/.test(l)).map((l) => l.slice(2)).join('\n'));
    await reload(false);
    const before = await state();
    const tries = [
      ['a client asks for free times', ['freeTimes', { therapist: t, day: DAY, type: 'individual' }]],
      ['a client pays for a time', order(t, meera, '13:00:00')],
      ['a client moves a session', move(t, meera, single, '13:00:00')],
      ['a client books the next session of a package', next(group, '15:00:00')],
      ['a client cancels a session of a package', cancel(ravi, sessions[0])],
      ['staff press "Cancel & refund" on it', ['staffCancel', { user: staff, params: { sessionId: sessions[0] }, body: {} }]],
      ['staff press Refund', press('refund', asked, 1300)],
      ['staff press "Refunded by hand"', press('byHand', asked, 1300)],
      ['staff move a session', ['staffMove', { user: staff, params: { sessionId: single }, body: { scheduled_date: DAY, scheduled_time: '13:00:00' } }]],
    ];
    for (const [what, call] of tries) {
      const r = await two.run(...call);
      const kept = (await state()) === before;
      say(!(r.status >= 200 && r.status < 300) && kept && !(Array.isArray(r.body) && r.body.length), `without 0063, ${what}: ${r.status ? `${r.status} "${r.body.message || r.body.error}"` : `fails (${String(r.body.error).slice(0, 90)})`}; nothing changed${kept ? '' : ': NO, IT DID'}`);
    }
    // One session paid on its own: refused too, and it stays booked.
    const c1 = await two.run(...cancel(meera, mine));
    const noRequest = await count('refund_requests where session_id = $1', [mine]);
    say(c1.status === 500 && await statusOf(mine) === 'booked' && backOf(ownPay[1].id) === 0 && noRequest === 0, `without 0063, a client cancels a session paid on its own: ${c1.status} "${c1.body.message}"; it stays booked, ₹0 sent, no request`);
    // Razorpay takes the money of a hold made before.
    const late = paid(held);
    const hook = await two.run(...late);
    const [l1] = await q('select status from slot_locks where order_id = $1', [held]);
    say(hook.body.success === false && (await count("sessions where psychologist_id = $1 and scheduled_time = '11:00' and status = 'booked'", [t])) === 0 && backOf(late[1].id) === 0, `without 0063, Razorpay's notice of a payment: answered with a failure, so Razorpay sends it again (lock ${l1.status}); no session, no refund: ${JSON.stringify(hook.body.error || hook.body.message)}`);
    await q(sql);
    await reload(true);
    const rec = await two.run('recover');
    const [l2] = await q('select status from slot_locks where order_id = $1', [held]);
    const done = await count("sessions where psychologist_id = $1 and scheduled_time = '11:00' and status = 'booked'", [t]);
    const hook2 = await two.run(...late);
    const once = await count("sessions where psychologist_id = $1 and scheduled_time = '11:00' and status = 'booked'", [t]);
    const back = await two.run(...cancel(meera, mine));
    say(once === 1 && hook2.body.success && good(back) && backOf(ownPay[1].id) === 1500, `then 0063 is run: that payment has its session (${done ? 'from the recovery job' : "from Razorpay's next notice"}, lock ${l2.status} before it), and the client’s cancel goes through with its ₹1,500: ${JSON.stringify([rec.body, once, back.body.message])}`);
    say(same((await q('select package_places_used($1) as n', [group]))[0].n, 2) && backOf(rzp) === 0, 'and the package is as it was');
  }
}

module.exports = { run };
