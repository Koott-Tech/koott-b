/**
 * The steps of bookingFlow.js, the same for both databases: what the site does, what Razorpay
 * does, and what is then in the rows. Everyone here is made up; the phone numbers are from the
 * range set aside for fiction (555-01xx) and the addresses end in example.invalid.
 */
const crypto = require('crypto');
const http = require('http');
const { answerText } = require('./flowRows');

const PEOPLE = {
  asha: { name: 'Asha Example', phone: '+12025550101', email: 'asha@example.invalid', ip: '203.0.113.11' },
  bala: { name: 'Bala Example', phone: '+12025550102', email: 'bala@example.invalid', ip: '203.0.113.12' },
  // Not a test number: her code goes through the phone_verifications table.
  chitra: { name: 'Chitra Example', phone: '+12025550103', email: 'chitra@example.invalid', ip: '203.0.113.13' },
};
const TEST_PHONES = [PEOPLE.asha.phone, PEOPLE.bala.phone];
const PRICE = 1500;
const PACKAGE_PRICE = 3900; // three sessions
const PLAN = { slug: 'flow-plan', price: 3200, sessions: 2 };

const istDate = (plusDays, from = Date.now()) => new Date(from + 330 * 60000 + plusDays * 864e5).toISOString().slice(0, 10);
/** The proof's dates (IST), and a time 21 hours from now, on the hour. */
function makeDays() {
  const soon = new Date(Date.now() + 330 * 60000 + 21 * 3600e3);
  return { one: istDate(3), two: istDate(4), soonDate: soon.toISOString().slice(0, 10), soonTime: `${String(soon.getUTCHours()).padStart(2, '0')}:00:00` };
}
const label = (h) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? 'AM' : 'PM'}`;
const hours = (from, to) => Array.from({ length: to - from }, (_, i) => label(from + i));
const at = (h) => `${String(h).padStart(2, '0')}:00:00`;

/** One request, with nothing added: { status, body, headers }. Rejects if koott-b hangs up. */
function request(port, method, target, { headers = {}, raw } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, agent: false, headers: { ...headers, ...(raw !== undefined && { 'content-length': Buffer.byteLength(raw) }) } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let body = text; try { body = JSON.parse(text); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, body, headers: res.headers }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(raw);
  });
}

async function run(ctx) {
  const { which, days, client, koott, world, made, check, bug, until, sleep, site, ports, say, hookHost, tap } = ctx;
  const pay = world.razorpay;
  const answers = [];
  const raced = []; // orders whose webhook and browser call go out at the same moment
  const q = async (sql, params) => (await client.query(sql, params)).rows;
  const one = async (sql, params) => (await q(sql, params))[0] || null;
  const count = async (sql, params) => Number((await one(`select count(*)::int as n from ${sql}`, params)).n);

  /** A browser: its own address, its cookie, and the site's Origin on every write. */
  function browser(person) {
    const b = { cookie: null, last: null, port: ports.api };
    b.ask = async (method, target, body, { origin = site, name = target } = {}) => {
      const headers = { 'x-forwarded-for': person.ip, 'user-agent': 'Mozilla/5.0 (booking flow)', accept: 'application/json', ...(origin && { origin }), ...(b.cookie && { cookie: b.cookie }) };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const r = await request(b.port, method, target, { headers, raw: body === undefined ? undefined : JSON.stringify(body) });
      const set = (r.headers['set-cookie'] || []).find((c) => c.startsWith('koott_session='));
      if (set) { [b.cookie] = set.split(';'); b.last = set; }
      // Answers that race, or hold the time of day, are not compared between databases.
      if (!name.startsWith('~')) answers.push(`${method} ${name.replace(/[0-9a-f-]{36}/g, '<id>')} ${r.status} ${answerText(r.body)}`);
      return r;
    };
    return b;
  }
  const asha = browser(PEOPLE.asha);
  const bala = browser(PEOPLE.bala);
  const chitra = browser(PEOPLE.chitra);
  const who = new Map([[asha, PEOPLE.asha], [bala, PEOPLE.bala], [chitra, PEOPLE.chitra]]);

  const webhook = async (event, entities, { port = ports.api, secret, change, name = event } = {}) => {
    const { raw, headers } = pay.webhook(event, entities, secret);
    if (change) change(headers);
    const r = await request(port, 'POST', '/api/payment/webhook', { headers, raw });
    if (!name.startsWith('~')) answers.push(`webhook ${name} ${r.status} ${answerText(r.body)}`);
    return r;
  };
  const captured = (payment, opts) => webhook('payment.captured', { payment }, opts);
  const book = (b, { date = days.one, time, therapist, amount = PRICE, ...more }, opts) => b.ask('POST', '/api/payment/create-order', {
    psychologistId: therapist || thara, scheduledDate: date, scheduledTime: time, amount, sessionType: 'Individual Session', sessionMode: 'video', sessionPlace: 'online',
    clientName: who.get(b).name, clientEmail: who.get(b).email, clientPhone: who.get(b).phone, clientTimeZone: 'Asia/Kolkata', ...more,
  }, opts);
  const slots = async (b, date, therapist = thara) => {
    const r = await b.ask('GET', `/api/availability/public/psychologist/${therapist}/slots?startDate=${date}&endDate=${date}&type=individual`);
    return (r.body.data?.days?.[0]?.slots || []).map((s) => s.time);
  };
  const payment = (order) => one('select * from payments where razorpay_order_id = $1', [order]);
  const lock = (order) => one('select * from slot_locks where order_id = $1', [order]);
  const at_ = (date, time, therapist = thara) => q("select * from sessions where psychologist_id = $1 and scheduled_date = $2 and scheduled_time = $3 and status not in ('canceled', 'cancelled', 'refunded')", [therapist, date, time]);
  /** One of everything a paid booking makes, or what there is instead. */
  const tally = async (order) => {
    const p = await payment(order);
    return {
      payment: p.status, lock: (await lock(order))?.status, sessions: await count('sessions where payment_id = $1', [p.id]), linked: Boolean(p.session_id),
      receipts: await count('receipts where payment_id = $1', [p.id]), attribution: await count('booking_attribution where payment_id = $1', [p.id]),
      outbox: await count("analytics_outbox where payment_id = $1 and provider = 'internal'", [p.id]), locks: await count('slot_locks where order_id = $1', [order]),
    };
  };
  const BOOKED = { payment: 'success', lock: 'SESSION_CREATED', sessions: 1, linked: true, receipts: 1, attribution: 1, outbox: 1, locks: 1 };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** Waits for the Meet link, receipt, emails and markers, which koott-b does after it answers. */
  const settled = async (order) => {
    const p = await payment(order);
    return until('the after-booking work', () => one('select * from sessions where payment_id = $1 and notified_at is not null and email_sent_at is not null', [p.id]));
  };
  const lapse = (order) => q("update slot_locks set slot_expires_at = now() - interval '2 minutes', created_at = now() - interval '20 minutes' where order_id = $1", [order]);
  const job = (name, more = {}) => koott.once(['worker.js', '--run', name], { LIVE_JOBS: 'on', ...more });

  // ── Made-up therapists, a package and a plan ───────────────────────────────────────────────
  const therapist = async (first, price) => (await one(`insert into psychologists (first_name, last_name, email, phone, password_hash, designation, description, individual_session_price, is_active, shown_on_site, slug, display_order)
    values ($1, 'Sample', $2, null, 'x', 'Counselling Psychologist', 'Made up for the booking flow', $3, true, true, $4, $5) returning id`, [first, `${first.toLowerCase()}@example.invalid`, price, `${first.toLowerCase()}-sample`, first === 'Thara' ? 1 : 2])).id;
  const thara = await therapist('Thara', PRICE);
  const vivek = await therapist('Vivek', PRICE);
  const open = (id, date, list) => q('insert into availability (psychologist_id, date, time_slots) values ($1, $2, $3)', [id, date, JSON.stringify(list)]);
  await open(thara, days.one, hours(9, 17));
  await open(thara, days.two, hours(9, 17));
  await open(vivek, days.one, hours(9, 17));
  await open(vivek, days.soonDate, hours(0, 24));
  const packageId = (await one("insert into packages (psychologist_id, name, package_type, session_count, price) values ($1, 'Three sessions', 'package_3', 3, $2) returning id", [thara, PACKAGE_PRICE])).id;
  await q("insert into plans (slug, name, kind, price, session_count, validity_days, status, sort_order) values ($1, 'Flow plan', 'package', $2, $3, 45, 'on_sale', 900)", [PLAN.slug, PLAN.price, PLAN.sessions]);

  const api = await koott.api(ports.api);
  await api.ready;
  const hookSet = await koott.once(['scripts/setListingWebhook.js'], { LISTING_WEBHOOK_URL: `http://${hookHost}:${ports.api}/api/internal/listing-changed` });
  const workers = [koott.start(['worker.js']), koott.start(['worker.js'])]; // live jobs off: the listing refresh goes by their clocks

  // ── 1 ──────────────────────────────────────────────────────────────────────────────────────
  say('1 sign-in');
  const signIn = async (b, code) => {
    const p = who.get(b);
    const verified = await b.ask('POST', '/api/phone-verification/verify', { phone: p.phone, code, psychologistId: thara });
    return { verified, account: await b.ask('POST', '/api/phone-verification/create-account', { phoneToken: verified.body.data?.token, name: p.name, email: p.email, yearOfBirth: 1990, gender: 'Female', psychologistId: thara }) };
  };
  const sent = await asha.ask('POST', '/api/phone-verification/send', { phone: PEOPLE.asha.phone });
  const wrong = await asha.ask('POST', '/api/phone-verification/verify', { phone: PEOPLE.asha.phone, code: made.code === '111111' ? '222222' : '111111' });
  check(sent.status === 200 && wrong.status === 400 && !asha.cookie, 'a code is asked for; a wrong one is refused and gives no cookie', [sent.body, wrong.body]);
  const a = await signIn(asha, made.code);
  check(a.verified.body.data?.found === false && a.account.status === 200 && a.account.body.data?.created === true && !a.account.body.data.auth?.token, 'the right one makes the account; no token in the answer', [a.verified.body, a.account.body]);
  check(/HttpOnly/i.test(asha.last) && /Secure/i.test(asha.last) && /SameSite=Lax/i.test(asha.last), 'the session is a cookie: HttpOnly, Secure, SameSite=Lax');
  await signIn(bala, made.code);
  // A real code, as WhatsApp would bring it: the row koott-b writes, made here because nothing can be sent.
  const codeKey = crypto.createHash('sha256').update(`${made.jwt}:phone-verification`).digest('hex');
  await q("insert into phone_verifications (phone, code_hash, expires_at) values ($1, $2, now() + interval '5 minutes')", [PEOPLE.chitra.phone, crypto.createHmac('sha256', codeKey).update(`${PEOPLE.chitra.phone}:424242`).digest('hex')]);
  const cWrong = await chitra.ask('POST', '/api/phone-verification/verify', { phone: PEOPLE.chitra.phone, code: '424243' });
  const c = await signIn(chitra, '424242');
  const code = await one('select attempts, verified_at from phone_verifications where phone = $1', [PEOPLE.chitra.phone]);
  check(cWrong.status === 400 && c.account.status === 200 && code.attempts === 2 && code.verified_at, 'a number that is not a test number is checked against its stored code, once', [cWrong.body, c.account.body, code]);
  await until('the leads', async () => (await count("booking_leads where status = 'account'")) === 3);
  check((await count('users')) === 3 && (await count('clients')) === 3, 'rows: 3 users, 3 clients, 3 leads', await count('clients'));
  const again = await asha.ask('POST', '/api/phone-verification/verify', { phone: PEOPLE.asha.phone, code: made.code });
  check(again.body.data?.attached === true && (await count('clients')) === 3, 'the same number again makes no second account', again.body);
  const fromElsewhere = await book(asha, { time: at(9) }, { origin: 'https://elsewhere.invalid' });
  const noOrigin = await book(asha, { time: at(9) }, { origin: null });
  const stranger = browser(PEOPLE.asha);
  who.set(stranger, PEOPLE.asha);
  const noCookie = await book(stranger, { time: at(9) });
  check(fromElsewhere.status === 403 && noOrigin.status === 403 && noCookie.status === 401 && pay.orders.size === 0 && (await count('payments')) === 0, 'an order from another origin (403), with none (403) or with no cookie (401) makes nothing', [fromElsewhere.status, noOrigin.status, noCookie.status]);

  // ── 2 ──────────────────────────────────────────────────────────────────────────────────────
  say('2 reading');
  const list = await asha.ask('GET', '/api/public/psychologists');
  const names = (list.body.data?.psychologists || []).map((p) => p.name || p.first_name);
  check(list.status === 200 && names.length === 2 && !JSON.stringify(list.body).includes('example.invalid'), 'the public list has both therapists and no email address', list.body);
  const open1 = await slots(asha, days.one);
  check(same(open1, [9, 10, 11, 12, 13, 14, 15, 16].map(at)), 'a therapist has 8 open slots that day', open1);

  // ── 3 ──────────────────────────────────────────────────────────────────────────────────────
  say('3 create-order');
  const cheap = await book(asha, { time: at(9), amount: 1 });
  check(cheap.status === 400 && cheap.body.code === 'PRICE_MISMATCH' && Number(cheap.body.expectedPrice) === PRICE && pay.orders.size === 0, "a made-up price is refused with the server's own", cheap.body);
  const first = await book(asha, { time: at(9) });
  const order = first.body.data?.orderId;
  check(first.status === 200 && first.body.data.amountInPaise === PRICE * 100 && pay.orders.get(order)?.amount === PRICE * 100, `an order for ${PRICE} rupees, and Razorpay was asked for the same`, first.body);
  let [p, l] = [await payment(order), await lock(order)];
  const minutes = (new Date(l.slot_expires_at) - Date.now()) / 60000;
  check(p.status === 'pending' && Number(p.amount) === PRICE && !p.session_id && l.status === 'SLOT_HELD' && minutes > 14 && minutes <= 15.1, 'rows: payment pending, slot held for 15 minutes, no session', [p, l]);
  check(!(await slots(browser(PEOPLE.bala), days.one)).includes(at(9)), 'the slot is gone from the public list');
  const held = await asha.ask('GET', `/api/payment/booking-status/${order}`, undefined, { name: 'booking-status held' });
  check(held.body.data?.status === 'SLOT_HELD' && held.body.data.session === null, 'booking-status says SLOT_HELD', held.body);

  // ── 4 ──────────────────────────────────────────────────────────────────────────────────────
  say('4 webhook');
  const paid = pay.pay(order);
  const hook = await captured(paid);
  check(hook.status === 200 && hook.body.success, 'the signed webhook is taken', hook.body);
  const session = await settled(order);
  p = await payment(order);
  check(same(await tally(order), BOOKED), 'rows: payment success, lock finished, and one session, receipt, attribution and outbox row', await tally(order));
  check(session.status === 'booked' && session.source === 'website' && Number(session.price) === PRICE && p.session_id === session.id && p.razorpay_payment_id === paid.id && p.completed_at, 'the session is the client’s, at the price paid, and linked both ways', session);
  check(/^https:\/\/meet\.google\.com\/flow-/.test(session.google_meet_link) && world.google.made.length === 1, 'one calendar event, and its Meet link is on the session', session.google_meet_link);
  check((await count('commission_history')) === 0, 'no commission row yet: koott-b writes it when the session is completed');

  // ── 5 ──────────────────────────────────────────────────────────────────────────────────────
  say('5 repeats');
  const mails = () => api.text.split('[EMAILS_OFF]').length;
  const [mailsBefore, eventsBefore] = [mails(), world.google.made.length];
  const hook2 = await captured(paid, { name: 'payment.captured again' });
  const success = await asha.ask('POST', '/api/payment/success', pay.handed(paid));
  await sleep(500);
  check(hook2.status === 200 && success.status === 200 && success.body.success, "the same webhook, then the browser's success call, are both answered 200", [hook2.body, success.body]);
  check(same(await tally(order), BOOKED) && mails() === mailsBefore && world.google.made.length === eventsBefore, 'still one of everything; no second email or calendar event', await tally(order));

  const second = (await book(asha, { time: at(10) })).body.data.orderId;
  raced.push(second);
  const paid2 = pay.pay(second);
  const together = await Promise.all([
    captured(paid2, { name: '~' }), captured(paid2, { name: '~' }), asha.ask('POST', '/api/payment/success', pay.handed(paid2), { name: '~' }), asha.ask('POST', '/api/payment/success', pay.handed(paid2), { name: '~' }),
    asha.ask('GET', `/api/payment/booking-status/${second}`, undefined, { name: '~' }),
  ]);
  await settled(second);
  check(together.every((r) => r.status === 200), 'two webhooks and two success calls at the same moment are all answered 200', together.map((r) => [r.status, r.body.message]));
  check(same(await tally(second), BOOKED) && (await at_(days.one, at(10))).length === 1 && world.google.made.length === eventsBefore + 1, 'they make one of everything', await tally(second));

  const third = (await book(asha, { time: at(14) })).body.data.orderId;
  const paid3 = pay.pay(third);
  const early = await asha.ask('POST', '/api/payment/success', pay.handed(paid3), { name: 'success first' });
  await settled(third);
  const after3 = await captured(paid3, { name: 'payment.captured after success' });
  await sleep(300);
  p = await payment(third);
  check(early.status === 200 && early.body.data?.sessionId === p.session_id && after3.status === 200 && same(await tally(third), BOOKED), 'the browser first and the webhook after it: one of everything too', [early.body, after3.body, await tally(third)]);
  bug(p.gateway_fee !== null && p.payment_method !== null, '5.8', "when the browser's call comes first, Razorpay's fee and the way it was paid are never stored", 'controllers/razorpayWebhookController.js processPaymentCaptured: the later webhook answers "already processed" before recordRazorpayFee', [p.gateway_fee, p.payment_method]);

  // ── 6 ──────────────────────────────────────────────────────────────────────────────────────
  say('6 booking-status');
  const status = await asha.ask('GET', `/api/payment/booking-status/${order}`, undefined, { name: 'booking-status done' });
  const d = status.body.data;
  check(d?.status === 'COMPLETED' && d.session?.id === session.id && d.session.scheduledDate === days.one && d.session.scheduledTime === at(9) && d.session.meetLink === session.google_meet_link && d.payment.status === 'success', 'COMPLETED, with the session, its time and Meet link', d);
  for (const [who, other] of [['a guest', browser({ ip: PEOPLE.bala.ip })], ['another client', bala]]) {
    const seen = await other.ask('GET', `/api/payment/booking-status/${order}`, undefined, { name: `booking-status for ${who}` });
    const o = seen.body.data;
    check(o?.status === 'COMPLETED' && o.session?.id === session.id && ![o.session, o.slotDetails].some((x) => ['scheduledDate', 'scheduledTime', 'meetLink'].some((k) => k in x)), `${who} sees that it was paid, and neither time nor Meet link (6.1)`, seen.body);
  }
  const unknown = await asha.ask('GET', '/api/payment/booking-status/order_NotOne', undefined, { name: 'booking-status unknown' });
  check(unknown.status === 404, 'an unknown order is 404', unknown.body);

  // The edit whose refresh step 11 looks at. Nothing was sent for the therapists made above: the
  // address was not set yet.
  const refreshes = world.site.length;
  const hookCalls = () => (api.text.match(/"event":"listing\.changed"/g) || []).length;
  const [listedAt, hooksBefore] = [Date.now(), hookCalls()];
  await q("update psychologists set designation = 'Clinical Psychologist' where id = $1", [vivek]);

  // ── 7 ──────────────────────────────────────────────────────────────────────────────────────
  say('7 second client');
  const mine = (await book(asha, { time: at(11) })).body.data.orderId;
  const ordersBefore = pay.orders.size;
  const refused = await book(bala, { time: at(11) });
  check(refused.status === 409 && refused.body.conflict === true && pay.orders.size === ordersBefore, 'before payment: 409 conflict, and no Razorpay order for the second client', refused.body);
  await lapse(mine);
  const theirs = (await book(bala, { time: at(11) })).body.data?.orderId;
  const balaPaid = pay.pay(theirs);
  await captured(balaPaid);
  await settled(theirs);
  const late = pay.pay(mine);
  const lateHook = await captured(late, { name: 'payment.captured late' });
  await captured(late, { name: 'payment.captured late again' });
  const lateBrowser = await asha.ask('POST', '/api/payment/success', pay.handed(late), { name: 'success late' });
  const lateStatus = await asha.ask('GET', `/api/payment/booking-status/${mine}`, undefined, { name: 'booking-status late' });
  const back = pay.refundsOf(late.id);
  check(back.length === 1 && back[0].amount === PRICE * 100, 'the first client pays after the hold ran out and the slot went: one full refund at Razorpay', back);
  check(lateHook.status === 200 && lateBrowser.status === 409 && lateStatus.body.data?.status === 'SLOT_TAKEN', "koott-b's answers: webhook 200, success 409, booking-status SLOT_TAKEN", [lateHook.body, lateBrowser.body, lateStatus.body]);
  const taken = await at_(days.one, at(11));
  const mineNow = await payment(mine);
  check(taken.length === 1 && taken[0].payment_id === (await payment(theirs)).id && mineNow.status === 'refunded' && !mineNow.session_id && (await lock(mine)).status === 'FAILED', "rows: one session, the second client's; the late payment refunded, its lock FAILED", [mineNow, await lock(mine)]);

  // ── 8 ──────────────────────────────────────────────────────────────────────────────────────
  say('8 refusals and lapses');
  const quiet = (await book(asha, { time: at(12) })).body.data.orderId;
  const quietPaid = pay.pay(quiet);
  const before = JSON.stringify([await payment(quiet), await lock(quiet), await count('sessions'), await count('analytics_outbox')]);
  const bad = [
    await captured(quietPaid, { secret: 'not the secret', name: 'wrong secret' }),
    await captured(quietPaid, { change: (h) => { h['x-razorpay-signature'] = `${h['x-razorpay-signature'].slice(0, -1)}${h['x-razorpay-signature'].endsWith('0') ? '1' : '0'}`; }, name: 'one digit off' }),
    await captured(quietPaid, { change: (h) => { delete h['x-razorpay-signature']; }, name: 'no signature' }),
    await asha.ask('POST', '/api/payment/success', { ...pay.handed(quietPaid), razorpay_signature: 'f'.repeat(64) }, { name: 'success forged' }),
  ];
  check(same(bad.map((r) => r.status), [401, 401, 400, 400]), 'a wrong, altered or missing webhook signature and a forged success call: 401, 401, 400, 400', bad.map((r) => [r.status, r.body.message]));
  check(before === JSON.stringify([await payment(quiet), await lock(quiet), await count('sessions'), await count('analytics_outbox')]), 'and they change no row', await payment(quiet));

  const failing = (await book(bala, { time: at(13) })).body.data.orderId;
  const attempt = pay.pay(failing, { fails: true });
  const failHook = await webhook('payment.failed', { payment: attempt });
  const failBrowser = await bala.ask('POST', '/api/payment/failure', { razorpay_order_id: failing, error: { code: attempt.error_code, description: attempt.error_description, source: 'customer', step: attempt.error_step, reason: attempt.error_reason, metadata: { order_id: failing, payment_id: attempt.id } } });
  check(failHook.status === 200 && failBrowser.status === 200 && (await payment(failing)).status === 'pending' && (await lock(failing)).status === 'SLOT_HELD', 'a failed attempt is recorded and the slot stays held for another try, as koott-b means it to', [failHook.body, failBrowser.body]);
  const retry = (await book(bala, { time: at(13) })).body.data?.orderId;
  check(retry && (await payment(failing)).status === 'failed' && (await lock(failing)).status === 'EXPIRED' && (await lock(retry)).status === 'SLOT_HELD', "the client's next try replaces it: the old payment failed, its hold EXPIRED", [await payment(failing), await lock(failing)]);
  const failedStatus = await bala.ask('GET', `/api/payment/booking-status/${failing}`, undefined, { name: 'booking-status failed' });
  bug(failedStatus.body.data?.status === 'FAILED' && Boolean(failedStatus.body.data.failureReason), '5.8', 'booking-status never says why a payment failed', 'controllers/paymentStatusController.js: failureReason reads razorpay_response, which its select leaves out', failedStatus.body);

  await Promise.all([lapse(quiet), lapse(retry)]);
  const cleaned = await job('slot-lock-cleanup');
  check(cleaned.code === 0 && (await lock(retry)).status === 'EXPIRED' && (await payment(retry)).status === 'failed', 'the slot-lock-cleanup job releases the lapsed hold: lock EXPIRED, payment failed', cleaned.text.slice(-600));
  check((await slots(browser(PEOPLE.asha), days.one)).includes(at(13)), 'and the slot is open again');
  const quietNow = await tally(quiet);
  check(quietNow.payment === 'success' && quietNow.sessions === 1 && quietNow.lock === 'SESSION_CREATED', 'the lapsed hold that was paid, with no webhook, becomes its booking instead', quietNow);

  // ── 9 ──────────────────────────────────────────────────────────────────────────────────────
  say('9 reschedule and cancel');
  const moved = await asha.ask('PUT', `/api/clients/sessions/${session.id}/reschedule`, { new_date: days.two, new_time: at(9), psychologist_id: thara });
  let now = await one('select * from sessions where id = $1', [session.id]);
  check(moved.status === 200 && now.status === 'rescheduled' && now.scheduled_time === at(9) && now.reschedule_count === 1 && (await at_(days.two, at(9))).length === 1 && (await at_(days.one, at(9))).length === 0, 'the session is at its new time, once, and no longer at the old', [moved.body, now]);
  const ontoTaken = await asha.ask('PUT', `/api/clients/sessions/${session.id}/reschedule`, { new_date: days.one, new_time: at(11), psychologist_id: thara }, { name: 'reschedule onto a taken slot' });
  check(ontoTaken.status === 409 && ontoTaken.body.code === 'SLOT_TAKEN', 'onto a taken slot: 409 SLOT_TAKEN', ontoTaken.body);
  const offered = (await slots(browser(PEOPLE.bala), days.one)).includes(at(9));
  const freed = await book(bala, { time: at(9) }, { name: 'create-order on a freed slot' });
  bug(offered && freed.status === 200, '5.8', 'a slot freed by a reschedule is offered, but refused with 409 until 15 minutes after its first booking', 'services/slotLockService.js holdSlot: a SESSION_CREATED lock counts as a live hold', [offered, freed.status, freed.body]);

  const gone = (await payment(second)).session_id;
  const cancel = await asha.ask('PUT', `/api/clients/sessions/${gone}/cancel`, { reason: 'Made up' });
  const request9 = await one('select * from refund_requests where session_id = $1', [gone]);
  const refund = pay.refundsOf(paid2.id);
  check(cancel.status === 200 && cancel.body.data?.refund?.status === 'sent' && refund.length === 1 && refund[0].amount === PRICE * 100, `cancelling more than 24 hours before refunds ${PRICE} rupees at Razorpay, once`, [cancel.body, refund]);
  now = await one('select * from sessions where id = $1', [gone]);
  check(['canceled', 'refunded'].includes(now.status) && (await payment(second)).status === 'refunded' && request9?.status === 'processing' && Number(request9.amount_refunded) === PRICE, 'rows: session cancelled, payment refunded, one refund request in progress', [now.status, (await payment(second)).status, request9]);
  Object.assign(refund[0], { status: 'processed' });
  const requests9 = await count('refund_requests'); // step 7 left one: a payment whose time was taken
  await webhook('refund.processed', { refund: refund[0], payment: pay.payments.get(paid2.id) });
  await webhook('refund.processed', { refund: refund[0], payment: pay.payments.get(paid2.id) }, { name: 'refund.processed again' });
  check((await one('select status from refund_requests where session_id = $1', [gone])).status === 'refunded' && (await count('refund_requests')) === requests9 && (await count('refund_requests where session_id = $1', [gone])) === 1, "Razorpay's refund.processed, twice, finishes it");
  const cancelAgain = await asha.ask('PUT', `/api/clients/sessions/${gone}/cancel`, {}, { name: 'cancel again' });
  check(cancelAgain.status === 400 && pay.refundsOf(paid2.id).length === 1, 'cancelling again: 400, no second refund', cancelAgain.body);

  const soon = (await book(chitra, { therapist: vivek, date: days.soonDate, time: days.soonTime })).body.data?.orderId;
  await captured(pay.pay(soon));
  const soonSession = await settled(soon);
  const cancelSoon = await chitra.ask('PUT', `/api/clients/sessions/${soonSession.id}/cancel`, {}, { name: '~' });
  check(cancelSoon.status === 409 && cancelSoon.body.code === 'WITHIN_24H', 'a session 21 hours away cannot be cancelled: 409 WITHIN_24H', cancelSoon.body);
  const moveSoon = await chitra.ask('PUT', `/api/clients/sessions/${soonSession.id}/reschedule`, { new_date: days.one, new_time: at(16), psychologist_id: vivek }, { name: '~' });
  bug(moveSoon.status === 409 && moveSoon.body.code === 'WITHIN_24H', '5.8', 'a session 21 hours away can still be moved: on a server in UTC the 24-hour rule is 5 h 30 min short', "controllers/clientController.js rescheduleSession: dayjs reads the IST time in the server's own zone", [moveSoon.status, moveSoon.body]);
  if (moveSoon.status === 200) await until('the new Meet link', async () => (await one('select reschedule_count from sessions where id = $1', [soonSession.id])).reschedule_count === 1);

  // ── 10 ─────────────────────────────────────────────────────────────────────────────────────
  say('10 package and plan');
  const wrongPack = await book(chitra, { date: days.two, time: at(10), packageId, amount: PRICE }, { name: 'package at a session price' });
  check(wrongPack.status === 400 && wrongPack.body.code === 'PRICE_MISMATCH', "a package at another price is refused with the package's own", wrongPack.body);
  const pack = (await book(chitra, { date: days.two, time: at(10), packageId, amount: PACKAGE_PRICE, sessionType: 'Package Session' })).body.data?.orderId;
  const packPaid = pay.pay(pack);
  await captured(packPaid);
  await captured(packPaid, { name: 'package again' });
  await chitra.ask('POST', '/api/payment/success', pay.handed(packPaid), { name: 'package success' });
  const packFirst = await settled(pack);
  const bought = await q('select * from client_packages where package_id = $1', [packageId]);
  check(same(await tally(pack), BOOKED) && bought.length === 1 && bought[0].total_sessions === 3 && bought[0].remaining_sessions === 2 && bought[0].first_session_id === packFirst.id, 'paid once, told three times: one purchase of 3 sessions, 2 left, the first one booked', [await tally(pack), bought]);
  const more = [];
  for (const h of [11, 12, 13]) more.push(await chitra.ask('POST', '/api/clients/book-remaining-session', { package_id: bought[0].id, scheduled_date: days.two, scheduled_time: at(h) }, { name: `book-remaining-session ${h}` }));
  check(more[0].status < 300 && more[1].status < 300 && more[2].status === 400 && (await count('sessions where package_id = $1', [packageId])) === 3, 'the other two sessions are booked from it, a fourth is refused', more.map((r) => [r.status, r.body.message]));
  await until('their Meet links', async () => (await count("sessions where package_id = $1 and google_meet_link like '%/flow-%'", [packageId])) === 3);
  const packCancel = await chitra.ask('PUT', `/api/clients/sessions/${packFirst.id}/cancel`, {}, { name: 'cancel a package session' });
  const packBack = pay.refundsOf(packPaid.id).reduce((n, r) => n + r.amount, 0) / 100;
  const packAsked = await q('select amount_suggested from refund_requests where session_id = $1', [packFirst.id]);
  check(packCancel.status === 200 && packAsked.length === 1, 'cancelling its first session opens one refund request', [packCancel.body, packAsked]);
  // Right is a third: suggested to staff with nothing sent yet (5.8's default), or sent.
  bug(Number(packAsked[0]?.amount_suggested) === PACKAGE_PRICE / 3 && [0, PACKAGE_PRICE / 3].includes(packBack), '5.8', `cancelling one session of a package of three refunds all ${PACKAGE_PRICE} rupees, not ${PACKAGE_PRICE / 3}, and the other two stay booked`, 'utils/refunds.js sessionAmount: payments.session_count is empty for a package, and the first session carries the whole price', [packBack, packAsked]);

  const plans = await asha.ask('GET', '/api/plans');
  check(JSON.stringify(plans.body).includes(`"slug":"${PLAN.slug}"`) && plans.status === 200, 'the plan is on the public list');
  const buy = await asha.ask('POST', '/api/payment/create-order', { planSlug: PLAN.slug, amount: PLAN.price, clientName: PEOPLE.asha.name, clientEmail: PEOPLE.asha.email, clientPhone: PEOPLE.asha.phone }, { name: 'create-order for a plan' });
  const planOrder = buy.body.data?.orderId;
  raced.push(planOrder);
  const planPaid = pay.pay(planOrder);
  await Promise.all([captured(planPaid, { name: '~' }), asha.ask('POST', '/api/payment/success', pay.handed(planPaid), { name: '~' })]);
  await captured(planPaid, { name: 'plan again' });
  const planPayment = await payment(planOrder);
  const owned = await q('select * from client_packages where payment_id = $1', [planPayment.id]);
  check(planPayment.status === 'success' && Number(planPayment.amount) === PLAN.price && owned.length === 1 && owned[0].session_count === PLAN.sessions && owned[0].expires_at && (await count('receipts where payment_id = $1', [planPayment.id])) === 1 && (await count('sessions where payment_id = $1', [planPayment.id])) === 0 && !(await lock(planOrder)), 'a plan bought and told three times: one purchase with its end date, one receipt, no session or hold', [planPayment, owned]);
  const withPlan = await asha.ask('POST', '/api/clients/book-remaining-session', { package_id: owned[0].id, psychologist_id: thara, scheduled_date: days.two, scheduled_time: at(14) }, { name: 'book with a plan' });
  const planSession = await one('select * from sessions where package_group_id = $1', [owned[0].id]);
  check(withPlan.status < 300 && planSession?.status === 'booked' && (await one('select psychologist_id from client_packages where id = $1', [owned[0].id])).psychologist_id === thara, 'a session booked with it, and the plan now belongs to that therapist', withPlan.body);
  await until('its Meet link', () => one("select 1 from sessions where id = $1 and google_meet_link like '%/flow-%'", [planSession.id]));

  // ── 11 ─────────────────────────────────────────────────────────────────────────────────────
  say('11 worker');
  check(hookSet.code === 0, 'scripts/setListingWebhook.js set the address', hookSet.text.slice(-300));
  await until('the listing refresh', () => world.site.length > refreshes, 60000);
  const took = (world.site[refreshes].at - listedAt) / 1000;
  await sleep(300);
  const shown = await browser(PEOPLE.bala).ask('GET', '/api/public/psychologists', undefined, { name: 'the list after the edit' });
  check(took < 60 && world.site.length === refreshes + 1 && world.site[refreshes].secret === made.revalidate, `an edit reaches koott-b's own /api/internal/listing-changed, and koott-f hears once, ${took.toFixed(1)} s later${which === 'plain' ? ', with two workers on the same clock' : ', by pg_net'}`, `${world.site.length - refreshes} calls`);
  check(JSON.stringify(shown.body).includes('Clinical Psychologist') && (await count('listing_changes')) === 0 && hookCalls() === hooksBefore + 1, 'the public list shows it, and no change is left waiting');

  // Story 6.1: they all accepted advertising, and one of those whose payment stands took it back since:
  // the first that was paid, so that it is the same one on both databases.
  const paidNow = (await q("select payment_id from analytics_outbox where status = 'pending' and event_name = 'payment_completed'")).map((r) => r.payment_id);
  const stand = (await q("select id from payments p where id = any($1) and status = 'success' and not exists (select 1 from refund_requests r where r.payment_id = p.id and r.status <> 'rejected' and r.amount_suggested >= r.amount_paid) order by exists (select 1 from refund_requests r where r.payment_id = p.id), created_at, id", [paidNow])).map((r) => r.id);
  // One session of a package cancelled: part of the money goes back, the purchase was one all the same.
  const inPart = (await q("select payment_id from refund_requests where payment_id = any($1) and status <> 'rejected' and amount_suggested < amount_paid", [stand])).map((r) => r.payment_id);
  await q('update booking_attribution set consent_advertising = true, anonymous_id = payment_id where payment_id = any($1)', [paidNow]);
  await q("insert into consent_records (anonymous_id, analytics, advertising, version) values ($1, true, false, 'v2')", [stand[0]]);
  const waiting = await count("analytics_outbox where status = 'pending'");
  const holdClaim = world.holdAt('POST', 'rpc/analytics_claim_outbox', 'before');
  const jobOne = job('analytics-outbox', tap);
  const claim = await Promise.race([holdClaim, jobOne.then((r) => { throw new Error(`the job ended early: ${r.text.slice(-500)}`); })]);
  const jobSecond = job('analytics-outbox');
  const secondEndedFirst = await Promise.race([jobSecond.then(() => true), sleep(6000).then(() => false)]);
  const stillWaiting = (await count("analytics_outbox where status = 'pending'")) === waiting;
  claim.release();
  const jobDone = await jobOne;
  const jobTwo = await jobSecond;
  check(!secondEndedFirst && stillWaiting && jobTwo.code === 0 && /another worker is running it/.test(jobTwo.text), 'while one worker runs analytics-outbox, a second is told so, touches nothing and waits for it', jobTwo.text.slice(-400));
  check(jobDone.code === 0 && waiting > 0 && (await count("analytics_outbox where provider = 'internal' and status <> 'sent'")) === 0 && (await count("analytics_events where event_name = 'booking_completed'")) > 0, `the first finishes the ${waiting} waiting rows, read and written`, jobDone.text.slice(-400));
  const forMeta = (await q("select payment_id from analytics_outbox where provider = 'meta' and payment_id = any($1) order by payment_id", [paidNow])).map((r) => r.payment_id);
  check(stand.length > 1 && inPart.length > 0 && !inPart.includes(stand[0]) && paidNow.length > stand.length && same(forMeta, stand.slice(1).sort()), `of ${paidNow.length} payments, a Purchase is prepared for the ${stand.length - 1} that stand: ${inPart.length} of them given back in part, none that went back whole, none without the consent any more`, { paidNow, stand, inPart, forMeta });
  for (const w of workers) w.child.kill('SIGTERM');
  await Promise.all(workers.map((w) => w.exit));
  check(workers.every((w) => w.code === 0), 'both workers stop cleanly on SIGTERM', workers.map((w) => [w.code, w.signal]));

  // ── 12 ─────────────────────────────────────────────────────────────────────────────────────
  say('12 stopping');
  let next = koott.api(ports.secondApi, tap);
  /**
   * Stops a second API at one moment of a request. Resolves to what the caller got: { status } or
   * { cut }. SIGTERM is a deploy: koott-b may finish the request first, and then gets the answer it
   * waits for. SIGKILL is a crash: nothing more happens.
   */
  async function killAt(holding, send, signal = 'SIGTERM', first = null) {
    const dying = await next;
    await dying.ready;
    const held12 = holding();
    const answer = send(dying.port).then((r) => ({ status: r.status }), () => ({ cut: true }));
    const caught = await Promise.race([held12, answer.then((r) => { throw new Error(`answered before it could be stopped: ${JSON.stringify(r)}`); })]);
    if (first) await first(); // what koott-b writes beside the request it is held at
    dying.child.kill(signal);
    const quick = await Promise.race([dying.exit.then(() => true), sleep(700).then(() => false)]);
    if (quick) caught.drop(); else { caught.release(); await dying.exit; }
    next = koott.api(ports.secondApi, tap);
    return answer;
  }
  const via = (b, options) => (port) => { b.port = port; const r = book(b, options, { name: '~' }); b.port = ports.api; return r; };
  const slot = (h) => ({ therapist: vivek, time: at(h) });
  const inRazorpay = () => new Promise((caught) => { pay.beforeNextOrder(() => new Promise((go) => { caught({ release: go, drop: go }); })); });
  const beforeRow = () => world.holdAt('POST', 'payments', 'before');
  const afterRow = () => world.holdAt('POST', 'payments', 'after');
  const locksAt = (h) => q('select l.status, l.order_id, p.status as payment from slot_locks l left join payments p on p.razorpay_order_id = l.order_id where l.psychologist_id = $1 and l.scheduled_date = $2 and l.scheduled_time = $3 order by l.created_at', [vivek, days.one, at(h)]);
  const live = (rows) => rows.filter((r) => ['SLOT_HELD', 'PAYMENT_PENDING', 'PAYMENT_SUCCESS'].includes(r.status));
  const outcome = [];

  for (const [h, when, holding] of [[9, 'while Razorpay makes the order', inRazorpay], [10, 'between the hold and the payment row', beforeRow], [12, 'after the payment row', afterRow]]) {
    const got = await killAt(holding, via(bala, slot(h)));
    outcome.push(got);
    const leftBehind = await locksAt(h);
    const again12 = await book(bala, slot(h), { name: `the same client tries again ${h}` });
    const o = again12.body.data?.orderId;
    if (o) { await captured(pay.pay(o)); await settled(o); }
    const after = await locksAt(h);
    check(again12.status === 200 && same(await tally(o), BOOKED) && live(after).length === 0 && (await at_(days.one, at(h), vivek)).length === 1, `stopped ${when} (${got.cut ? 'the client gets no answer' : `answered ${got.status}`}; left: ${leftBehind.map((r) => `${r.status}, payment ${r.payment || 'none'}`).join() || 'nothing'}): the same client tries again, pays, and has one session`, [again12.body, after]);
  }
  for (const [h, when, holding] of [[11, 'between the hold and the payment row', beforeRow], [13, 'after the payment row', afterRow]]) {
    await killAt(holding, via(bala, slot(h)), 'SIGKILL');
    const [stuck] = await locksAt(h);
    const other = await book(chitra, slot(h), { name: `another client meanwhile ${h}` });
    await lapse(stuck.order_id);
    const sweep = await job('slot-lock-cleanup');
    const [after] = await locksAt(h);
    const free = await book(chitra, slot(h), { name: `another client afterwards ${h}` });
    check(other.status === 409 && sweep.code === 0 && after.status === 'EXPIRED' && after.payment !== 'pending' && free.status === 200, `killed ${when}, and the client never comes back: after 15 minutes slot-lock-cleanup frees the slot for the next one`, [other.status, after, free.body]);
  }
  for (const [h, when, edge] of [[14, 'before the session is written', 'before'], [15, 'just after the session is written', 'after']]) {
    const o = (await book(asha, slot(h))).body.data.orderId;
    const money = pay.pay(o);
    await killAt(() => world.holdAt('POST', 'rpc/claim_therapist_time', edge), (port) => captured(money, { port, name: '~' }), 'SIGKILL', () => until('the fee', async () => (await payment(o)).gateway_fee !== null));
    const stuck = await tally(o);
    const recovery = await job('booking-recovery');
    const mended = await tally(o);
    check(recovery.code === 0 && mended.payment === 'success' && mended.lock === 'SESSION_CREATED' && mended.sessions === 1, `a paid webhook killed ${when} (left: lock ${stuck.lock}, ${stuck.sessions} session): the booking-recovery job completes it`, [stuck, mended]);
    if (edge === 'after') bug(Boolean(mended.linked), '7.3', 'after that recovery the payment does not name its session until booking-status is next read', 'services/sessionCreationService.js createSessionFromSlotLock: the "session already exists" answer does not write payments.session_id', mended);
    const st = await asha.ask('GET', `/api/payment/booking-status/${o}`, undefined, { name: `booking-status after recovery ${h}` });
    check(st.body.data?.status === 'COMPLETED' && (await payment(o)).session_id, 'and booking-status says COMPLETED, with the session linked to its payment', [st.body.data, mended]);
  }
  // Their Meet link, receipt and messages were lost with the process: the sweeper's work.
  const lost = await q('select id from sessions where notified_at is null and payment_id is not null');
  await q("update session_work set created_at = now() - interval '5 minutes', work_until = now() where finished_at is null");
  const onceSweep = lost.length ? await job('booking-sweeper') : null;
  const undone = await count('sessions where notified_at is null and payment_id is not null');
  check(lost.length > 0 && onceSweep.code === 0 && undone === 0, `\`worker.js --run booking-sweeper\` finishes ${lost.length} booking(s) whose Meet link, receipt and messages were lost, before it exits`, onceSweep && onceSweep.text.slice(-400));
  await job('analytics-outbox');

  // ── Session lengths (story 5.8, criterion 14) ───────────────────────────────────────────────
  say('lengths');
  const day = (from, n) => new Date(Date.parse(`${from}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  /** As the site asks (its lib/sessionSlots fetchSlots): a day more on each side, and the kind. */
  const freeFor = async (b, id, type) => {
    const r = await b.ask('GET', `/api/availability/public/psychologist/${id}/slots?startDate=${day(days.two, -1)}&endDate=${day(days.two, 1)}&type=${type}`, undefined, { name: `free times ${type}` });
    return { minutes: r.body.data?.sessionMinutes, times: (r.body.data?.days || []).filter((d) => d.date === days.two).flatMap((d) => d.slots.map((s) => s.time)) };
  };
  const [dev, divya, chaya] = [await therapist('Dev', PRICE), await therapist('Divya', PRICE), await therapist('Chaya', PRICE)];
  for (const id of [dev, divya, chaya]) await open(id, days.two, hours(8, 22));
  await q('delete from listing_changes'); // the workers that send these on plain Postgres are stopped by now
  const sells = async (id, type, price) => (await one('insert into packages (psychologist_id, name, package_type, session_count, price) values ($1, $2, $2, 1, $3) returning id', [id, type, price])).id;
  const KINDS = [[dev, 'psychiatry_15', 15, 800], [dev, 'psychiatry_30', 30, 1400], [dev, 'couple', 80, 2500], [dev, 'individual', 50, PRICE],
    [chaya, 'cs_init_parent', 60, 2100], [chaya, 'cs_init_child', 90, 2600], [chaya, 'cs_init_family', 120, 3100], [chaya, 'cs_fu_basic_parent', 60, 1900], [chaya, 'cs_fu_basic_family', 90, 2300]];
  await sells(divya, 'psychiatry_15', 800);
  const length = [];
  let consultation;
  for (const [id, type, mins, price] of KINDS) {
    const pack = type === 'individual' ? 'individual' : await sells(id, type, price);
    const free = await freeFor(chitra, id, type);
    const time = free.times[1];
    const res = await book(chitra, { therapist: id, date: days.two, time, amount: price, packageId: pack }, { name: `book ${type}` });
    const o = res.body.data?.orderId;
    if (o) { await captured(pay.pay(o)); await settled(o); }
    const [booked] = o ? await at_(days.two, time, id) : [];
    // To the last free time of its own kind, asked for again.
    const to = (await freeFor(chitra, id, type)).times.pop();
    const moved = booked ? await chitra.ask('PUT', `/api/clients/sessions/${booked.id}/reschedule`, { new_date: days.two, new_time: to, psychologist_id: id }, { name: `move ${type}` }) : { status: 0 };
    const [there] = await at_(days.two, to, id);
    length.push([type, free.minutes, free.times.length, time, res.status, to, moved.status, there?.id === booked?.id]);
    if (type === 'psychiatry_15') consultation = booked;
    check(free.minutes === mins && res.status === 200 && moved.status === 200 && Boolean(there) && there.id === booked.id, `${type}: ${free.times.length} free times of ${mins} minutes; ${time} is booked, then moved to ${to}`, [res.body, moved.body]);
  }
  for (const type of ['psychiatry_15', 'individual']) {
    const { times } = await freeFor(chitra, type === 'individual' ? dev : divya, type);
    const [id, to] = [type === 'individual' ? dev : divya, times[2]];
    const r = consultation ? await chitra.ask('POST', `/api/clients/sessions/${consultation.id}/switch-therapist`, { psychologist_id: id, new_date: days.two, new_time: to }, { name: `switch, asked as ${type}` }) : { status: 0 };
    check(r.status === 200 && (await at_(days.two, to, id)).length === 1, `the 15-minute consultation goes to another therapist at ${to}, a free time asked for as ${type}`, r.body);
  }

  // ── What must hold over the whole run ──────────────────────────────────────────────────────
  say('end');
  const doubles = await q("select psychologist_id, scheduled_date, scheduled_time from sessions where status in ('booked', 'rescheduled', 'confirmed', 'scheduled') group by 1, 2, 3 having count(*) > 1");
  const unpaid = await q("select p.id from payments p where p.status = 'success' and p.session_type is distinct from 'plan' and not exists (select 1 from sessions s where s.payment_id = p.id)");
  const kept = [...pay.payments.values()].filter((x) => x.status === 'captured' && x.amount_refunded === 0);
  const known = new Set((await q("select razorpay_payment_id as id from payments where status = 'success'")).map((r) => r.id));
  check(!doubles.length && !unpaid.length && kept.every((x) => known.has(x.id)), `no slot is booked twice, and each of the ${kept.length} payments Razorpay kept has its booking`, [doubles, unpaid]);
  const last = await next;
  await last.ready;
  for (const x of [api, last]) x.child.kill('SIGTERM');
  await Promise.all([api.exit, last.exit]);
  const named = await q('select google_calendar_event_id as id from sessions where google_calendar_event_id is not null');
  const events = [...world.google.events.values()].filter((e) => e.status !== 'cancelled');
  const nobodys = events.filter((e) => named.filter((s) => s.id === e.id).length !== 1);
  check(events.length > 0 && !nobodys.length, `each of the ${events.length} calendar events left belongs to one session`, nobodys.map((e) => [e.id, e.summary, e.start]));
  check([api, last].every((x) => x.code === 0 || x.signal === 'SIGTERM'), 'the API stops on SIGTERM', [api.code, api.signal, last.code, last.signal]);
  console.log(`     ${which}: ${api.signal === 'SIGTERM' ? 'the API stops at once on SIGTERM, cutting requests short (server.js has no handler)' : `on SIGTERM the API finishes first: ${outcome.map((o) => (o.cut ? 'no answer' : o.status)).join(', ')} for the three orders it was in the middle of`}`);
  return { answers, raced };
}

module.exports = { run, makeDays, TEST_PHONES };
