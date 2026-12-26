/**
 * Story 5.8: every kind of order the site can make, ended in every way. guardsProof.js runs these
 * ("orders: ...") with two whole APIs (server.js, over HTTP, with a signed-in client) and the jobs in
 * a program of their own, as the worker is.
 *
 * No state is set by hand: each row starts with POST /api/payment/create-order as the site sends it
 * (an assessment first reserves its time), is paid at the stand-in for Razorpay, and is then told to
 * koott-b by the browser (/success), by Razorpay's notice (/webhook), or by nobody, so that only the
 * jobs find it. `later` lets minutes pass: it moves every time of this client back, nothing else.
 *
 * WHAT MUST COME OUT was written down before the first run, and is the same for all ways:
 *
 *   order                                     booked                          sent back   tasks
 *   one session, a consultation, a couple's   that session, once              nothing     none
 *   a package                                 its first session, 1 purchase   nothing     none
 *   an assessment                             its time, and 2 to be planned   nothing     none
 *   a plan                                    nothing, 1 purchase             nothing     none
 *   two tabs, one time, both paid             one of them                     the other   none
 *   two tabs, one time, only one paid         that one                        nothing     none
 *   two tabs, two times, both paid            both                            nothing     none
 *   an everyday act in between                as without it                   nothing     none
 *   staff booked by hand before the client paid   both                        nothing     none
 *   staff booked by hand after the client paid    only by hand                nothing     one (an
 *                                             assessment: its time too, and no task)
 *   paid after koott-b closed the order as failed: as without it; its time taken meanwhile: sent back
 *   an assessment deleted by staff, or settled in cash, before the payment    nothing     one
 *
 * With the hold still running and nobody telling koott-b, nothing happens until it has run out.
 * What cannot be ordered, or costs nothing, has a row of its own that shows it (`orders: no payment`).
 */
const crypto = require('crypto');

const SECRET = 'proof-only'; // guardsProof.js, env()
const sign = (text) => crypto.createHmac('sha256', SECRET).update(text).digest('hex');

exports.cases = (c) => {
  const { q, holder, ownPorts, insert, program, therapist, pack, count, ledger, razorpay, person, staff, uuid, sleep, DAY } = c;
  const real = razorpay.refund;
  const orders = new Map(); // Razorpay's: order → the payment made for it
  let apis;
  let said = [];
  const start = async () => {
    razorpay.refund = real;
    razorpay.allPayments = ({ from, to, count: size, skip }) => ({ items: [...orders.values()].filter((p) => p.paid && p.at >= from && p.at <= to).map(entity).slice(skip, skip + size) });
    razorpay.orderPayments = (o) => { const p = orders.get(o); return { items: p?.paid ? [entity(p)] : [] }; };
    if (apis) return;
    apis = await Promise.all([ownPorts.api, ownPorts.secondApi].map(async (port) => {
      const p = await program({ PORT: String(port), CHANGE_LOG: '1', ALLOWED_ORIGINS: `http://localhost:${ownPorts.site}` });
      const gone = new Promise((_, no) => { p.on('exit', (code) => no(new Error(`the API stopped (${code})`))); });
      gone.catch(() => {});
      await Promise.race([p.run('serve'), gone]);
      said = [...said, p.said];
      return port;
    }));
    for (const port of apis) for (let i = 0; !(await fetch(`http://127.0.0.1:${port}/health`).catch(() => ({}))).ok; i += 1) { if (i > 200) throw new Error('koott-b does not answer'); await sleep(100); }
  };
  const back = (rzp) => (ledger.get(rzp)?.refunds || []).reduce((n, r) => n + r.amount, 0);
  const entity = (p) => ({ id: p.rzp, entity: 'payment', order_id: p.order, amount: p.amount, currency: 'INR', status: back(p.rzp) >= p.amount ? 'refunded' : 'captured', method: 'upi', fee: Math.round(p.amount * 0.0236), created_at: p.at, amount_refunded: back(p.rzp) });

  // ── The site ──
  let turn = 0;
  const http = async (who, method, path, body, headers = {}) => {
    turn += 1;
    const raw = JSON.stringify(body);
    const token = who && require('jsonwebtoken').sign({ userId: who.id, role: who.role, iat_ms: Date.now() }, SECRET, { expiresIn: 600 });
    const r = await fetch(`http://127.0.0.1:${apis[turn % 2]}/api${path}`, {
      method, body: raw,
      headers: { 'content-type': 'application/json', origin: `http://localhost:${ownPorts.site}`, 'x-forwarded-for': `203.0.${turn % 250}.${Math.floor(turn / 250) + 1}`, ...(token && { authorization: `Bearer ${token}` }), ...headers },
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = { message: text.slice(0, 200) }; }
    return { status: r.status, body: json };
  };
  /** A time the site offers for this kind of session, on this day, from `from` on. */
  const freeTime = async (w, type, from) => {
    const r = await fetch(`http://127.0.0.1:${apis[0]}/api/availability/public/psychologist/${w.t}/slots?startDate=${DAY}&endDate=${DAY}&type=${type}`, { headers: { 'x-forwarded-for': `198.51.${Math.floor(turn / 250) % 250}.${(turn += 1) % 250}` } });
    const slot = (await r.json()).data.days.flatMap((d) => d.slots).find((x) => x.time >= from);
    if (!slot) throw new Error(`no free ${type} time from ${from}`);
    return `${slot.time.slice(0, 5)}:00`;
  };
  const good = (r, what) => { if (r.status >= 300 || r.body.success === false) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body.data; };
  const bodyFor = (w, more) => ({ psychologistId: w.t, scheduledDate: DAY, scheduledTime: '11:00:00', clientName: w.who.first, clientEmail: w.who.email, clientPhone: '+12025550100', clientTimeZone: 'Asia/Kolkata', packageId: 'individual', sessionType: 'Individual Session', amount: 1500, ...more });
  const create = (w, body) => http(w.who.user, 'POST', '/payment/create-order', body);
  /** One order: the site's own call, and what Razorpay will know of it. */
  const place = async (w, kind, time = '11:00:00') => {
    const { data, amount } = await kind.body(w, time);
    // Both tabs were opened before either ordered, so they show the same free time.
    w.at ||= {};
    w.at[time] ||= kind.type ? await freeTime(w, kind.type, time.slice(0, 5)) : time;
    const at = w.at[time];
    const made = good(await create(w, bodyFor(w, { scheduledTime: at, ...data })), 'create-order');
    const p = { w, kind, order: made.orderId, amount: Math.round((amount ?? data.amount ?? 1500) * 100), rzp: `pay_${crypto.randomBytes(7).toString('hex')}` };
    if (made.amountInPaise !== p.amount) throw new Error(`asked ${made.amountInPaise}, expected ${p.amount}`);
    ledger.set(p.rzp, { amount: p.amount, refunds: [] });
    orders.set(p.order, p);
    w.payments.push(p);
    return p;
  };
  /** Paid at Razorpay, whose times are whole seconds: never in the second of what happened before. */
  const pay = async (p) => { await sleep(1001 - (Date.now() % 1000)); p.at = Math.floor(Date.now() / 1000); ledger.get(p.rzp).at = p.at; p.paid = true; };
  const browser = (p) => http(null, 'POST', '/payment/success', { razorpay_order_id: p.order, razorpay_payment_id: p.rzp, razorpay_signature: sign(`${p.order}|${p.rzp}`) });
  const notice = (p) => {
    const body = { entity: 'event', event: 'payment.captured', payload: { payment: { entity: entity({ ...p }) } } };
    return http(null, 'POST', '/payment/webhook', body, { 'x-razorpay-signature': sign(JSON.stringify(body)), 'x-razorpay-event-id': uuid() });
  };
  const later = async (w, minutes) => {
    const m = [w.who.client, minutes];
    await q('update payments set created_at = created_at - make_interval(mins => $2), completed_at = completed_at - make_interval(mins => $2) where client_id = $1', m);
    await q('update slot_locks set created_at = created_at - make_interval(mins => $2), updated_at = updated_at - make_interval(mins => $2), slot_expires_at = slot_expires_at - make_interval(mins => $2) where client_id = $1', m);
    await q('update sessions set created_at = created_at - make_interval(mins => $2) where client_id = $1', m);
    await q('update refund_requests set updated_at = updated_at - make_interval(mins => $2) where client_id = $1', m);
    w.payments.forEach((p) => { if (p.at) { p.at -= minutes * 60; ledger.get(p.rzp).at = p.at; } });
  };
  let worker;
  let running = Promise.resolve();
  const jobs = () => { running = running.catch(() => {}).then(async () => { worker ||= await program(); await worker.run('bookingJobs'); }); return running; };
  /** The hold runs out, Razorpay knows of no payment, and the jobs close the order. Only then the client pays. */
  const closedFirst = async (w) => {
    await later(w, 16);
    await jobs();
    const open = await count("payments where client_id = $1 and status <> 'failed'", [w.who.client]);
    if (open) throw new Error('the order is not closed');
  };

  // ── What can be ordered ── (controllers/paymentController.js, createPaymentOrder)
  const ofType = (type, amount, count_ = 1, sessionType) => ({
    type: type === 'package' ? 'individual' : type,
    booked: count_ > 1 ? 'session+purchase' : 'session',
    body: async (w) => ({ data: { packageId: await pack(w.t, type, amount, count_), amount, sessionType: sessionType || (count_ > 1 ? 'Package Session' : 'Individual Session') } }),
  });
  const ASSESSMENT = {
    booked: 'assessment',
    body: async (w, time) => {
      const id = uuid();
      await insert('assessments', { id, slug: `a-${id.slice(0, 8)}`, status: 'published', hero_title: 'An assessment', assessment_price: 5000 });
      const r = good(await http(w.who.user, 'POST', '/clients/assessments/reserve-slot', { assessment_id: id, psychologist_id: w.t, scheduled_date: DAY, scheduled_time: time }), 'reserve-slot');
      w.assessment = { id: r.assessmentSessionId, amount: r.amount, assessment: id };
      return { data: { packageId: null, amount: r.amount, sessionType: 'Assessment Session', assessmentSessionId: r.assessmentSessionId, assessmentType: 'assessment' } };
    },
  };
  const SINGLE = { booked: 'session', body: async () => ({ data: { sessionMode: 'video', sessionPlace: 'online' } }) };
  const KINDS = {
    'one session': SINGLE,
    'one session, for somebody else, in person': { booked: 'session', body: async () => ({ data: { sessionPlace: 'in_person', bookingFor: { name: 'Anu Example', relationship: 'Sister', age: 30 } } }) },
    'one session, with a coupon': {
      booked: 'session',
      body: async () => { const code = `P${uuid().slice(0, 8).toUpperCase()}`; await insert('coupons', { code, discount_type: 'percentage', discount_value: 20, is_active: true }); return { data: { couponCode: code }, amount: 1200 }; },
    },
    'a couple’s session': ofType('couple', 2500),
    'a package, its first session': ofType('package_3', 3900, 3),
    'a couple’s package, typed as an older one': ofType('package', 6900, 3, 'Couple Session'),
    'a consultation of 15 minutes': ofType('psychiatry_15', 900),
    'a consultation of 30 minutes': ofType('psychiatry_30', 1600),
    'a package of consultations': ofType('psychiatry_15_package_3', 2400, 3),
    'a child specialist’s first consultation': ofType('cs_init_psychologist_family', 3200),
    'a child specialist’s follow-up': ofType('cs_fu_psychologist_child', 1800),
    'an assessment': ASSESSMENT,
    'a plan': {
      booked: 'plan',
      body: async () => { const slug = `p-${uuid().slice(0, 8)}`; await insert('plans', { slug, name: 'Four sessions', kind: 'package', price: 5200, session_count: 4, validity_days: 60, status: 'on_sale', therapist_types: ['counselling'] }); return { data: { planSlug: slug, amount: 5200 } }; },
    },
  };

  // ── How it ends ──
  const TOLD = { 'browser, then notice': [browser, notice], 'notice, then browser': [notice, browser], 'the notice alone': [notice], 'the jobs alone': [] };
  const HOLD = {
    'the hold runs': async () => {},
    'it has run out': async (w) => later(w, 16),
  };

  // ── What must come out ──
  const LIVE = "status not in ('canceled', 'cancelled', 'refunded')";
  const ONCE = { session: 'sessions 1, assessments -, purchases 0', 'session+purchase': 'sessions 1, assessments -, purchases 1', assessment: 'sessions 0, assessments booked+pending+pending, purchases 0', plan: 'sessions 0, assessments -, purchases 1' };
  const BOOKED = (p) => `success, ${ONCE[p.kind.booked]}, sent 0, open refunds 0, tasks 0`;
  const SENT_BACK = () => 'refunded, sessions 0, assessments -, purchases 0, sent all, open refunds 0, tasks 0';
  const ONE_TASK = () => 'success, sessions 0, assessments -, purchases 0, sent 0, open refunds 0, tasks 1';
  const NOT_PAID = () => 'failed, sessions 0, assessments -, purchases 0, sent 0, open refunds 0, tasks 0';
  const look = async (p) => {
    const [{ id, status, session_id: linked }] = await q('select id, status, session_id from payments where razorpay_order_id = $1', [p.order]);
    const sessions = await q(`select id, package_group_id from sessions where payment_id = $1 and ${LIVE}`, [id]);
    const tests = await q('select status from assessment_sessions where payment_id = $1 order by status', [id]);
    const purchases = await count('client_packages where payment_id = $1 or id = any($2)', [id, sessions.map((s) => s.package_group_id).filter(Boolean)]);
    if (sessions.length && sessions[0].id !== linked) return 'its session is not on the payment';
    const sent = back(p.rzp);
    return `${status}, sessions ${sessions.length}, assessments ${tests.map((r) => r.status).join('+') || '-'}, purchases ${purchases}, sent ${sent === p.amount ? 'all' : sent / 100}, `
      + `open refunds ${await count("refund_requests where payment_id = $1 and status not in ('refunded')", [id])}, tasks ${await count('tasks where details like $1', [`%${p.rzp}%`])}`;
  };

  /**
   * Many rows side by side, each with a client and a therapist of its own, and one worker for all.
   * row: { kinds: [[kind, time]], act: { before, after }, told, hold, only (the order that is paid), want(payments) → texts, all }
   */
  const table = (rows) => Object.assign(async () => {
    await start();
    const wrong = [];
    const list = rows.map((r) => ({ ...r, w: { payments: [] } }));
    const each = async (what) => {
      const open = list.filter((r) => !r.stopped);
      const next = async () => { for (let r = open.shift(); r; r = open.shift()) { const now = r; await what(now).catch((e) => { now.stopped = true; wrong.push([now.name, `stopped: ${e.message}`]); }); } };
      await Promise.all(Array.from({ length: 6 }, next));
    };
    await each(async (r) => {
      const { w } = r;
      [w.t, w.who, w.other] = [await therapist(), await person('Ravi'), await person('Meera')];
      // An address that can be written to: without one, Operations have a task when the time was taken (takenSlotEmails.js)
      for (const p of [w.who, w.other]) {
        p.email = p.user.email = p.email.replace('.invalid', '.test');
        await q('update users set email = $2 where id = $1', [p.user.id, p.email]);
        await q('update clients set email = $2 where id = $1', [p.client, p.email]);
      }
      if (r.prepare) await r.prepare(w);
      for (const [kind, time] of r.kinds) await place(w, kind, time);
      if (r.act?.before) await r.act.before(w);
      for (const [n, p] of w.payments.entries()) if ((r.only ?? n) === n) await pay(p);
      if (r.act?.after) await r.act.after(w);
      await HOLD[r.hold](w);
      w.said = [];
      for (const tell of TOLD[r.told]) for (const p of (r.order ? r.order(w.payments) : w.payments).filter((x) => x.paid)) w.said.push((await tell(p)).status);
    });
    await jobs();
    // With the hold running, the jobs leave an order alone that nobody told koott-b about.
    await each(async (r) => {
      if (r.told !== 'the jobs alone' || r.hold !== 'the hold runs' || r.kinds[0][0].booked === 'plan') return;
      const early = await count(`payments where client_id = $1 and status = 'pending'`, [r.w.who.client]);
      if (early !== r.w.payments.length - (r.replaced || 0)) wrong.push([r.name, `${early} pending while the hold runs`]);
    });
    await each((r) => later(r.w, 16));
    for (let i = 0; i < 2; i += 1) { await jobs(); await each((r) => later(r.w, 10)); }
    // Everybody again: Razorpay repeats a notice, a client reloads the page.
    await each(async (r) => { for (const p of r.w.payments.filter((x) => x.paid)) { await notice(p); await browser(p); } await later(r.w, 10); });
    await jobs();
    await each(async (r) => {
      const { w } = r;
      const got = [];
      for (const p of w.payments) got.push(await look(p));
      const want = r.want ? r.want(w.payments) : w.payments.map(BOOKED);
      const all = await count(`sessions where client_id = $1 and ${LIVE}`, [w.who.client]);
      const should = r.all ?? (want.filter((x) => x.includes('sessions 1')).length + (r.extra || 0));
      const same = r.any ? JSON.stringify([...got].sort()) === JSON.stringify([...want].sort()) : JSON.stringify(got) === JSON.stringify(want);
      if (!same || all !== should) wrong.push([r.name, { got, want, sessions: all, should, answers: w.said.join() }]);
      const refused = r.refused ? [] : w.said.filter((s) => s >= 300);
      if (refused.length && same) wrong.push([r.name, `right in the end, but answered ${w.said.join()}`]);
    });
    if (process.env.ROWS) list.forEach((r) => console.log(`       ${wrong.some(([n]) => n === r.name) ? 'WRONG' : 'right'} ${r.name}`));
    return { ok: !wrong.length, detail: [`${rows.length - new Set(wrong.map(([n]) => n)).size} of ${rows.length} right`, ...wrong] };
  }, { once: true, rows: rows.length });
  /** Each way with the hold running and run out. */
  const ways = (make) => Object.keys(HOLD).flatMap((hold) => Object.keys(TOLD).map((told) => { const r = make(told, hold); return { told, hold, ...r, name: `${r.name}: ${told}; ${hold}` }; }));

  // ── Everyday acts ──
  const buyPackage = async (w) => {
    const packageId = await pack(w.t, 'package_3', 3900, 3);
    const made = await place(w, { booked: 'session+purchase', body: async () => ({ data: { packageId, amount: 3900, sessionType: 'Package Session' } }) }, '09:00:00');
    await pay(made);
    good(await browser(made), 'the package');
    w.payments.pop(); // its own row is above
    orders.delete(made.order);
    [w.group] = await q('select id, package_id from client_packages where client_id = $1', [w.who.client]);
    await later(w, 60);
  };
  const nextBy = {
    client: (w) => http(w.who.user, 'POST', '/clients/book-remaining-session', { package_id: w.group.id, scheduled_date: DAY, scheduled_time: '15:00:00' }),
    staff: (w) => http(staff, 'POST', '/admin/bookings/book-package-next-session', { client_id: w.who.client, package_id: w.group.package_id, package_group_id: w.group.id, scheduled_date: DAY, scheduled_time: '15:00' }),
  };
  const byHand = (w, who, time) => http(staff, 'POST', '/admin/bookings/manual', { client_id: who.client, psychologist_id: w.t, session_type: 'individual', scheduled_date: DAY, scheduled_time: time, amount: 1500, payment_received_date: new Date().toISOString().slice(0, 10), payment_method: 'cash' });
  const act = (what, run) => async (w) => { good(await run(w), what); };
  const ACTS = {
    '“Book next” by the client before paying': { prepare: buyPackage, extra: 2, act: { before: act('Book next', nextBy.client) } },
    '“Book next” by the client after paying': { prepare: buyPackage, extra: 2, act: { after: act('Book next', nextBy.client) } },
    '“Book next” by staff before the client pays': { prepare: buyPackage, extra: 2, act: { before: act('Book next', nextBy.staff) } },
    '“Book next” by staff after the client paid': { prepare: buyPackage, extra: 2, act: { after: act('Book next', nextBy.staff) } },
    'staff book another client': { act: { before: act('another client', (w) => byHand(w, w.other, '14:00')), after: act('another client', (w) => byHand(w, w.other, '16:00')) } },
    'staff book this client by hand before the client pays': { extra: 1, act: { before: act('by hand', (w) => byHand(w, w.who, '15:00')) } },
  };
  const ACTED = ['one session', 'a couple’s session', 'a package, its first session', 'a consultation of 15 minutes', 'an assessment'];
  const twoTabs = (kind) => [
    ...ways(() => ({ name: 'one time, both paid', kinds: [[kind, '11:00:00'], [kind, '11:00:00']], replaced: 1, any: true, refused: true, want: (p) => [BOOKED(p[0]), SENT_BACK()] })),
    ...ways(() => ({ name: 'one time, both paid, the second told first', kinds: [[kind, '11:00:00'], [kind, '11:00:00']], replaced: 1, any: true, refused: true, order: (p) => [p[1], p[0]], want: (p) => [BOOKED(p[0]), SENT_BACK()] })),
    ...[0, 1].flatMap((only) => ways(() => ({ name: `one time, only the ${only ? 'second' : 'first'} paid`, kinds: [[kind, '11:00:00'], [kind, '11:00:00']], replaced: 1, only, want: (p) => p.map((x, n) => (n === only ? BOOKED(x) : NOT_PAID())) }))),
    ...ways(() => ({ name: 'two times, both paid', kinds: [[kind, '11:00:00'], [kind, '14:00:00']] })),
  ];

  // ── From the independent review ──
  const failed = (p) => { const body = { entity: 'event', event: 'payment.failed', payload: { payment: { entity: { id: `pay_f${crypto.randomBytes(6).toString('hex')}`, order_id: p.order, amount: p.amount, currency: 'INR', status: 'failed', method: 'upi', error_code: 'BAD_REQUEST_ERROR', error_reason: 'payment_failed', error_description: 'Payment failed' } } } }; return http(null, 'POST', '/payment/webhook', body, { 'x-razorpay-signature': sign(JSON.stringify(body)), 'x-razorpay-event-id': uuid() }); };
  const first = async (w) => { const p = await place(w, SINGLE, '11:00:00'); await pay(p); good(await browser(p), 'the first'); w.payments.pop(); w.old = p; [w.sid] = (await q('select id from sessions where client_id=$1', [w.who.client])).map((r) => r.id); await later(w, 60); w.at = {}; };
  const twoTimes = { booked: 'assessment', body: async (w, time) => { if (!w.a1) { const o = await ASSESSMENT.body(w, time); w.a1 = w.assessment; return o; } const r = good(await http(w.who.user, 'POST', '/clients/assessments/reserve-slot', { assessment_id: w.a1.assessment, psychologist_id: w.t, scheduled_date: DAY, scheduled_time: time }), 'reserve'); return { data: { packageId: null, amount: r.amount, sessionType: 'Assessment Session', assessmentSessionId: r.assessmentSessionId, assessmentType: 'assessment' } }; } };
  const dayClosed = async (w) => q("update availability set time_slots = '[]' where psychologist_id = $1", [w.t]);

  return {
    'orders: each kind, booked once, nothing sent back, no task (1)': table(Object.entries(KINDS).slice(0, 7).flatMap(([name, kind]) => ways(() => ({ name, kinds: [[kind, '11:00:00']] })))),
    'orders: each kind, booked once, nothing sent back, no task (2)': table(Object.entries(KINDS).slice(7).flatMap(([name, kind]) => ways(() => ({ name, kinds: [[kind, '11:00:00']] })))),
    ...Object.fromEntries(Object.entries(ACTS).map(([name, more]) => [`orders: ${name}: as without it`, table(ACTED.flatMap((k) => ways(() => ({ name: k, kinds: [[KINDS[k], '11:00:00']], ...more }))))])),
    'orders: staff book the client by hand after the client paid: a session gets one task': table(ACTED.flatMap((k) => ways(() => ({
      name: k, kinds: [[KINDS[k], '11:00:00']], extra: 1, refused: true, act: { after: act('by hand', (w) => byHand(w, w.who, '15:00')) },
      ...(k !== 'an assessment' && { want: ONE_TASK_EACH }),
    })))),
    'orders: two tabs, a session': table(twoTabs(SINGLE)),
    ...require('./guardsCouple').cases({ q, insert, uuid, logs: () => said.map((x) => x()).join('\n'), therapist, person, staff, DAY, start, http, good, place, pay, browser, notice, later, jobs, ofType, SINGLE }),
    'orders: two tabs, a package': table(twoTabs(KINDS['a package, its first session'])),
    'orders: two tabs, an assessment': table(twoTabs(sameAssessment())),
    'orders: an assessment that staff delete, or take the money for in cash, before the payment: one task': table([
      ...ways(() => ({ name: 'deleted', kinds: [[ASSESSMENT, '11:00:00']], refused: true, want: ONE_TASK_EACH, act: { before: act('delete', (w) => http(staff, 'DELETE', `/admin/assessment-sessions/${w.assessment.id}`, {})) } })),
      ...ways(() => ({ name: 'in cash', kinds: [[ASSESSMENT, '11:00:00']], refused: true, want: ONE_TASK_EACH, act: { before: act('cash', (w) => http(staff, 'POST', '/payment/cash', { ...bodyFor(w, { amount: w.assessment.amount }), clientId: w.who.client, assessmentSessionId: w.assessment.id, assessmentType: 'assessment' })) } })),
    ]),
    'orders: paid after koott-b had closed the order, each kind: as without it': table(Object.entries(KINDS).flatMap(([name, kind]) => ['the jobs alone', 'the notice alone'].map((told) => (
      { name: `${name}: ${told}`, told, hold: 'it has run out', refused: true, kinds: [[kind, '11:00:00']], act: { before: closedFirst } })))),
    'orders: paid after koott-b had closed the order, and the time was taken: sent back once': table(['the jobs alone', 'the notice alone'].map((told) => (
      { name: told, told, hold: 'it has run out', refused: true, kinds: [[SINGLE, '11:00:00']], want: (p) => p.map(SENT_BACK), act: { before: async (w) => { await closedFirst(w); good(await byHand(w, w.other, '11:00'), 'another client'); } } }))),
    'orders: no payment, or no order': Object.assign(noPayment, { once: true }),
    'orders: a payment that failed first, then paid on the same order': table(['one session', 'a package, its first session', 'an assessment'].flatMap((k) => ways(() => ({ name: k, kinds: [[KINDS[k], '11:00:00']], act: { before: async (w) => { const r = await failed(w.payments[0]); if (r.status >= 300) throw new Error(`failed notice ${r.status}`); } } })))),
    'orders: the therapist is switched off, hidden, or closes the day while the client pays': table([['switched off', (w) => q('update psychologists set is_active = false where id = $1', [w.t])], ['hidden', (w) => q('update psychologists set shown_on_site = false where id = $1', [w.t])], ['day closed', dayClosed]].flatMap(([n, f]) => ways(() => ({ name: n, kinds: [[SINGLE, '11:00:00']], act: { before: f } })))),
    'orders: the package is switched off while the client pays': table(ways(() => ({ name: 'package off', kinds: [[KINDS['a package, its first session'], '11:00:00']], act: { before: (w) => q('update packages set is_active = false where psychologist_id = $1', [w.t]) } }))),
    'orders: a session cancelled, then the same time bought again': table(ways(() => ({ name: 'cancelled before', prepare: async (w) => { await first(w); const r = await http(w.who.user, 'PUT', `/clients/sessions/${w.sid}/cancel`, { reason: 'x' }); w.c = r; if (r.status >= 300) throw new Error(`cancel ${r.status} ${JSON.stringify(r.body)}`); }, kinds: [[SINGLE, '11:00:00']] }))),
    'orders: a session moved, then its old time bought again': table(ways(() => ({ name: 'moved before', extra: 1, prepare: async (w) => { await first(w); const r = await http(w.who.user, 'PUT', `/clients/sessions/${w.sid}/reschedule`, { new_date: DAY, new_time: '16:00:00', psychologist_id: w.t }); if (r.status >= 300) throw new Error(`move ${r.status} ${JSON.stringify(r.body)}`); }, kinds: [[SINGLE, '11:00:00']] }))),
    'orders: one assessment, two times, both paid or only one': table([undefined, 0, 1].flatMap((only) => ways(() => ({ name: `paid ${only ?? 'both'}`, kinds: [[twoTimes, '11:00:00'], [twoTimes, '14:00:00']], only, ...(only !== undefined && { want: (p) => p.map((x, n) => (n === only ? BOOKED(x) : NOT_PAID())) }) })))),
    'orders: another client asks for the assessment’s time while it is paid': table(ways(() => ({ name: 'asked', kinds: [[ASSESSMENT, '11:00:00']], act: { before: async (w) => { const r = await http(w.other.user, 'POST', '/clients/assessments/reserve-slot', { assessment_id: w.assessment.assessment, psychologist_id: w.t, scheduled_date: DAY, scheduled_time: '11:00:00' }); const s = await http(w.other.user, 'POST', '/payment/create-order', { ...bodyFor(w, { amount: 1500 }), clientName: 'M', clientEmail: w.other.email }); if (r.status < 300 || s.status < 300) throw new Error(`let through ${r.status} ${s.status}`); } } }))),
    ...require('./guardsPlans').cases({ q, therapist, person, staff, DAY, start, http, good, place, pay, browser, notice, ofType, later, jobs, pack, databaseUrl: c.databaseUrl, superuser: c.superuser }),
    ...require('./guardsSuggest').cases({ q, holder, insert, uuid, therapist, person, staff, DAY, start, http, good, place, pay, browser, sleep, databaseUrl: c.databaseUrl, superuser: c.superuser }),
    ...require('./guardsRemove').cases({ q, holder, insert, uuid, pack, therapist, person, staff, razorpay, DAY, start, http, good, place, pay, browser, notice, later, jobs, sleep, databaseUrl: c.databaseUrl, superuser: c.superuser, table, ways, KINDS, nextBy, look }),
    ...require('./guardsPrice').cases({ q, holder, count, insert, pack, therapist, person, staff, razorpay, DAY, start, http, good, place, pay, browser, nextBy, byHand, sign, uuid }),
  };

  function ONE_TASK_EACH(payments) { return payments.map(ONE_TASK); }

  /** The second tab opens the same assessment: the site reserves again and gets the same place. */
  function sameAssessment() {
    return {
      booked: 'assessment',
      body: async (w, time) => {
        if (w.assessment?.time !== time) { const out = await ASSESSMENT.body(w, time); w.assessment.time = time; w.assessment.data = out.data; return out; }
        const again = good(await http(w.who.user, 'POST', '/clients/assessments/reserve-slot', { assessment_id: w.assessment.assessment, psychologist_id: w.t, scheduled_date: DAY, scheduled_time: time }), 'reserve-slot');
        if (again.assessmentSessionId !== w.assessment.id) throw new Error('another place was reserved');
        return { data: w.assessment.data };
      },
    };
  }

  /**
   * The rows without a payment: "Book next" (clientController.bookRemainingSession, its place is paid
   * already), a session that costs nothing (orderPrice: PRICE_NOT_SET), a coupon for all of it
   * (Razorpay takes no order below ₹1), an event (eventRegistrationController: it only registers), and
   * an assessment that names no reservation (the site always names it).
   */
  async function noPayment() {
    await start();
    const w = { t: await therapist(), who: await person('Ravi'), payments: [] };
    const got = {};
    await buyPackage(w);
    const next = await nextBy.client(w);
    got['Book next by the client'] = `${next.status}, orders ${await count('payments where client_id = $1', [w.who.client])}`;
    await jobs(); await later(w, 16); await jobs();
    got['Book next, after the jobs'] = `sessions ${await count(`sessions where client_id = $1 and ${LIVE}`, [w.who.client])}, payments ${await count('payments where client_id = $1', [w.who.client])}`;
    const free = { t: await therapist(), who: w.who, payments: [] };
    await q('update psychologists set individual_session_price = 0 where id = $1', [free.t]);
    const say = async (r) => `${r.status} ${r.body.code || r.body.message}, holds ${await count('slot_locks where psychologist_id = $1', [free.t])}, payments ${await count('payments where psychologist_id = $1', [free.t])}`;
    got['a price of 0'] = await say(await create(free, bodyFor(free, { amount: 0.001 })));
    await q('update psychologists set individual_session_price = 1500 where id = $1', [free.t]);
    const code = `F${uuid().slice(0, 8).toUpperCase()}`;
    await insert('coupons', { code, discount_type: 'percentage', discount_value: 100, is_active: true });
    const all = await create(free, bodyFor(free, { couponCode: code }));
    got['a coupon for all of it'] = await say({ status: all.status, body: { message: all.body.message } });
    const bare = await create(free, bodyFor(free, { assessmentType: 'assessment' }));
    got['an assessment without its reservation'] = await say({ status: bare.status, body: { message: bare.body.message } });
    got['an event'] = /razorpay|from\('payments'\)/i.test(require('fs').readFileSync(require('path').join(__dirname, '../../controllers/eventRegistrationController.js'), 'utf8')) ? 'takes a payment' : 'takes no payment';
    const want = {
      'Book next by the client': '200, orders 1',
      'Book next, after the jobs': 'sessions 2, payments 1',
      'a price of 0': '400 PRICE_NOT_SET, holds 0, payments 0',
      'a coupon for all of it': '500 Failed to create payment order with Razorpay, holds 0, payments 0',
      'an assessment without its reservation': '400 Missing required fields for payment, holds 0, payments 0',
      'an event': 'takes no payment',
    };
    return { ok: JSON.stringify(got) === JSON.stringify(want), detail: got };
  }
};
