/**
 * Story 5.8, criterion 15: a reopened session gets its price back. Part of guardsOrders.js ("price: ...").
 * Each row begins with an order as the site makes it, paid at the stand-in for Razorpay; everything
 * after it goes over HTTP too, as the staff pages, Razorpay's notices and finance send it.
 *
 * WHAT MUST COME OUT was written down before the first run (₹ of the client's sessions in order, the
 * first one's status, and what the answer to staff says: `back 1000`, a reason, or `-` for nothing):
 *
 *   cancelled or refund request, then a live status without a price     1000            back 1000
 *   completed instead, on both of the staff's ways                      1000            back 1000
 *   no-show instead, in the form or with its own button                 1000            back 1000
 *   no-show: undone, then again                                         0, then 1000    back 1000
 *   no-show: a part refunded by hand / a free one                       0               refused, 409 / -
 *   no-show: a package's first / a later session                        4500/0/0        back 4500 / -
 *   with a coupon of 20 % on ₹1,000                                     as before       back as before
 *   paid in cash, entered by staff                                      1500            back 1500
 *   a package of ₹4,500, its first session                              4500/0/0        back 4500
 *   a package, a later session                                          4500/0/0        -
 *   ₹700 typed while putting back                                       700             -
 *   ₹0 typed while putting back; then cancelled and back once more      0               -
 *   ₹0 typed while live, then cancelled and back                        0               -
 *   twice; two staff at the same moment                                 1000, one entry back 1000
 *   one types ₹700 at the moment another puts it back or completes it   700             -
 *   the whole round a second time; an undo, then back again             1000            back 1000
 *   a part refunded by hand, or by koott-b through Razorpay             0, stays refunded   refused, 409
 *   a refund through Razorpay whose answer was lost                     0               refused, 409
 *   a part refunded in Razorpay's dashboard: done / begun / failed      0 / 0 / 1000    REFUNDED / REFUND_UNDER_WAY / back 1000
 *   the package's second session refunded by hand, the first put back   0 for the first     REFUNDED
 *   the package's second session with an open refund                    0 for the first     REFUND_UNDER_WAY
 *   completed after coming back, and paid out: the therapist's share    the same as for one never cancelled
 *   paid out, then cancelled and put back                               the paid row is the same to the letter
 *
 * And in every row: putting it back asks Razorpay nothing.
 */
exports.cases = (c) => {
  const { q, holder, count, pack, therapist, person, staff, razorpay, DAY, start, http, good, place, pay, browser, nextBy, byHand, sign, uuid } = c;
  const [year, month] = DAY.split('-').map(Number);

  // Every question to Razorpay is counted.
  let asked = 0;
  const watch = () => ['order', 'fetch', 'orderPayments', 'oneRefund', 'refunds', 'refund'].forEach((k) => {
    const real = razorpay[k];
    if (!real.watched) razorpay[k] = Object.assign((...a) => { asked += 1; return real(...a); }, { watched: true });
  });

  const world = async (price = 1000) => {
    const w = { payments: [], t: await therapist(), who: await person('Ravi') };
    await q('update psychologists set individual_session_price = $2 where id = $1', [w.t, price]);
    return w;
  };
  const buy = async (w, kind) => { const p = await place(w, kind); await pay(p); good(await browser(p), 'paid'); w.p = p; [w.sid] = (await rows(w)).map((s) => s.id); return w; };
  const single = async (more = {}, amount = 1000) => buy(await world(), { body: async () => ({ data: { sessionMode: 'video', sessionPlace: 'online', amount: 1000, ...more }, amount }) });
  const coupon = async () => { const code = `P${uuid().slice(0, 8).toUpperCase()}`; await c.insert('coupons', { code, discount_type: 'percentage', discount_value: 20, is_active: true }); return single({ couponCode: code }, 800); };
  const packageOf3 = async () => {
    const w = await world();
    const packageId = await pack(w.t, 'package_3', 4500, 3);
    await buy(w, { body: async () => ({ data: { packageId, amount: 4500, sessionType: 'Package Session' } }) });
    [w.group] = await q('select id, package_id from client_packages where client_id = $1', [w.who.client]);
    good(await nextBy.client(w), 'the second');
    good(await http(staff, 'POST', '/admin/bookings/book-package-next-session', { client_id: w.who.client, package_id: w.group.package_id, package_group_id: w.group.id, scheduled_date: DAY, scheduled_time: '13:00' }), 'the third');
    [w.sid, w.second, w.third] = (await rows(w)).map((s) => s.id);
    return w;
  };
  const cash = async () => { const w = await world(1500); good(await byHand(w, w.who, '15:00'), 'by hand'); [w.sid] = (await rows(w)).map((s) => s.id); return w; };

  const rows = (w) => q('select id, status, price::float8 as price from sessions where client_id = $1 order by coalesce(package_session_number, 0), created_at', [w.who.client]);
  const put = (id, body) => http(staff, 'PUT', `/admin/sessions/${id}`, body);
  /** The staff form: a price of 0 goes with these two. */
  const off = async (w, status = 'cancelled', id = w.sid) => {
    let r = await put(id, { status, price: 0 });
    // The work after a booking may still write to the session: staff are asked to try again, and do.
    for (let i = 0; i < 5 && r.body.code === 'SESSION_CHANGED'; i += 1) r = await put(id, { status, price: 0 });
    good(r, status);
    const [s] = await q('select price::float8 as price from sessions where id = $1', [id]);
    if (s.price !== 0) throw new Error(`₹${s.price} after ${status}`);
  };
  const said = (r) => { const b = r.body.data?.price_back; return b ? (b.restored ? `back ${b.price}` : b.code) : r.status >= 300 ? `refused, ${r.status}` : '-'; };
  /** Put back, as the form sends it, and nobody asks Razorpay anything. */
  const back = async (w, more = {}, id = w.sid) => {
    const before = asked;
    const r = await put(id, { status: 'booked', ...more });
    if (asked !== before) throw new Error('Razorpay was asked');
    if (r.status < 300 && r.body.data.price_back && !r.body.data.price_back.message) throw new Error('no words for staff');
    return said(r);
  };
  const end = async (w, answer) => `${(await rows(w)).map((s) => s.price).join('/')} ${(await q('select status from sessions where id = $1', [w.sid]))[0].status}, ${answer}`;
  /** How often the change log says that the price came back. */
  const entries = (id) => count("audit_logs where resource_id = $1 and action = 'SESSION_UPDATED' and (details #>> '{price_back,restored}') = 'true' and (details #>> '{changes,price,to}')::numeric > 0 and (details #>> '{changes,price,from}')::numeric = 0", [id]);

  /** “Cancel & refund”: it is cancelled and Operations have a request. Then the form, which sends the price of 0. */
  const askBack = async (w, id = w.sid) => { good(await http(staff, 'PATCH', `/admin/sessions/${id}/cancel-refund`, { reason: 'made up' }), 'cancel and refund'); await off(w, 'refund_request', id); };
  /** Both have read the cancelled session before either is saved: its row is held until both wait for it. */
  const atOnce = async (one, two) => {
    const w = await single(); await off(w);
    const waiting = async (n) => { for (let i = 0; i < 300; i += 1) { if ((await q('select count(distinct pid)::int as n from pg_locks where not granted'))[0].n >= n) return; await new Promise((ok) => { setTimeout(ok, 20); }); } throw new Error(`${n} are not waiting`); };
    await holder.query('begin');
    let calls;
    try {
      await holder.query('select 1 from sessions where id = $1 for update', [w.sid]);
      const first = put(w.sid, one);
      await waiting(1);
      calls = [first, put(w.sid, two)];
      await waiting(2);
    } finally { await holder.query('commit'); }
    const bad = (await Promise.all(calls)).filter((r) => r.status >= 300 && r.status !== 409);
    const [s] = await rows(w);
    return `${s.price} ${s.status}, entries ${await entries(w.sid)}${bad.length ? ` ${JSON.stringify(bad[0].body)}` : ''}`;
  };
  const requestOf = async (id) => (await q('select id from refund_requests where session_id = $1 order by created_at desc limit 1', [id]))[0]?.id;
  const refund = async (id, how, body) => {
    const request = await requestOf(id);
    if (!request) throw new Error('no refund request');
    return http(staff, 'POST', `/refunds/${request}/${how}`, body);
  };
  const told = async (w, event, id) => {
    const body = { entity: 'event', event, payload: { refund: { entity: { id, payment_id: w.p.rzp, amount: 40000, currency: 'INR', status: event.split('.')[1], notes: {} } }, payment: { entity: { id: w.p.rzp, order_id: w.p.order, amount: w.p.amount, amount_refunded: event === 'refund.processed' ? 40000 : 0 } } } };
    const r = await http(null, 'POST', '/payment/webhook', body, { 'x-razorpay-signature': sign(JSON.stringify(body)), 'x-razorpay-event-id': uuid() });
    if (r.status !== 200) throw new Error(`${event}: ${r.status}`);
  };

  /** Finance works out the shares of the month and pays them: “Mark as paid”. */
  const payOut = async (w) => {
    // Without a rate the payout waits (story 5.8), and nothing would be paid.
    await c.insert('doctor_commissions', { psychologist_id: w.t, doctor_commission_first_session: 900, doctor_commission_followup: 900, effective_from: '2025-01-01', is_active: true });
    return good(await http(staff, 'POST', '/finance/payouts/mark-paid', { psychologist_id: w.t, year, month }), 'mark as paid');
  };
  const plain = (make, status, _ = '', how = back) => async () => { const w = await make(); await off(w, status); return end(w, await how(w)); };
  const noShow = async (w, id = w.sid) => { const before = asked; const r = await http(staff, 'PUT', `/admin/sessions/${id}/no-show`, {}); if (asked !== before) throw new Error('Razorpay was asked'); return said(r); };
  const complete = async (w) => said(await http(staff, 'POST', `/admin/sessions/${w.sid}/complete`, { summary: 'A made-up summary.', report: 'A made-up report.' }));

  const LIST = [
    ['cancelled, put back', '1000 booked, back 1000, entries 1', async () => { const w = await single(); await off(w); return `${await end(w, await back(w))}, entries ${await entries(w.sid)}`; }],
    ['refund request, put back', '1000 booked, back 1000, open 0', async () => { const w = await single(); await askBack(w); return `${await end(w, await back(w))}, open ${await count("refund_requests where session_id = $1 and status in ('pending', 'processing', 'failed')", [w.sid])}`; }],
    ['at finance’s address', '1000 booked, back 1000', plain(single, 'cancelled', '', async (w) => said(await http(staff, 'PUT', `/finance/sessions/${w.sid}`, { status: 'booked', status_was: 'cancelled' })))],
    ['set to completed', '1000 completed, back 1000', plain(single, 'cancelled', '', (w) => back(w, { status: 'completed' }))],
    ['completed with its report', '1000 completed, back 1000', plain(single, 'cancelled', '', complete)],
    ['no-show in the form', '1000 no_show, back 1000', plain(single, 'cancelled', '', (w) => back(w, { status: 'no_show' }))],
    ['no-show with its button', '1000 no_show, back 1000, entries 1', async () => { const w = await single(); await off(w); return `${await end(w, await noShow(w))}, entries ${await entries(w.sid)}`; }],
    ['refund request, then no-show', '1000 no_show, back 1000, open 0', async () => { const w = await single(); await askBack(w); return `${await end(w, await noShow(w))}, open ${await count("refund_requests where session_id = $1 and status in ('pending', 'processing', 'failed')", [w.sid])}`; }],
    ['no-show, undone, again', '0 cancelled, then 1000 no_show, back 1000', async () => {
      const w = await single(); await off(w); await noShow(w);
      good(await http(staff, 'POST', `/admin/sessions/${w.sid}/revert`, { field: 'status', to: 'cancelled' }), 'undo');
      const [s] = await rows(w);
      return `${s.price} ${s.status}, then ${await end(w, await noShow(w))}`;
    }],
    ...[['form', (w) => back(w, { status: 'no_show' })], ['button', (w) => noShow(w)]].flatMap(([way, run]) => [
      [`no-show, a part refunded, ${way}`, '0 refunded, refused, 409', async () => { const w = await single(); await askBack(w); good(await refund(w.sid, 'manual', { amount: 400, note: 'made-up transfer' }), 'by hand'); return end(w, await run(w)); }],
      [`no-show, a refund on its way in Razorpay, ${way}`, '0 no_show, REFUND_UNDER_WAY', async () => { const w = await single(); await off(w); await told(w, 'refund.created', `rfnd_${uuid().slice(0, 12)}`); return end(w, await run(w)); }],
      [`no-show, a free one, ${way}`, '0 no_show, -', async () => { const w = await single(); good(await put(w.sid, { price: 0 }), 'free'); await off(w); return end(w, await run(w)); }],
      [`no-show, a package's first, ${way}`, '4500/0/0 no_show, back 4500', plain(packageOf3, 'cancelled', '', run)],
      [`no-show, a package's later one, ${way}`, '4500/0/0 booked, -', async () => { const w = await packageOf3(); await off(w, 'cancelled', w.second); return end(w, way === 'form' ? await back(w, { status: 'no_show' }, w.second) : await noShow(w, w.second)); }],
    ]),
    ['with a coupon', 'as before', async () => { const w = await coupon(); const [{ price }] = await rows(w); await off(w); const got = await end(w, await back(w)); return price > 0 && got === `${price} booked, back ${price}` ? 'as before' : `${price}: ${got}`; }],
    ['paid in cash', '1500 booked, back 1500', plain(cash)],
    ['a package, its first session', '4500/0/0 booked, back 4500', plain(packageOf3)],
    ['a package, a later session', '4500/0/0 booked, -', async () => { const w = await packageOf3(); await off(w, 'cancelled', w.second); return end(w, await back(w, {}, w.second)); }],
    ['₹700 typed', '700 booked, -', plain(single, 'cancelled', '', (w) => back(w, { price: 700 }))],
    ['₹0 typed, and once more', '0 booked, --', async () => { const w = await single(); await off(w); const a = await back(w, { price: 0 }); await off(w); return end(w, a + await back(w)); }],
    ['₹0 typed while live', '0 booked, -', async () => { const w = await single(); good(await put(w.sid, { price: 0 }), 'free'); await off(w); return end(w, await back(w)); }],
    ['twice', '1000 booked, back 1000 -, entries 1', async () => { const w = await single(); await off(w); const a = await back(w); return `${await end(w, `${a} ${await back(w)}`)}, entries ${await entries(w.sid)}`; }],
    ['two staff put it back at one moment', '1000 booked, entries 1', () => atOnce({ status: 'booked' }, { status: 'booked' })],
    ['two staff complete it at one moment', '1000 completed, entries 1', () => atOnce({ status: 'completed' }, { status: 'completed' })],
    ['one types ₹700 while another puts it back', '700 booked, entries 0', () => atOnce({ price: 700 }, { status: 'booked' })],
    ['one types ₹700 while another completes it', '700 completed, entries 0', () => atOnce({ price: 700 }, { status: 'completed' })],
    ['the round a second time', '1000 booked, back 1000 back 1000', async () => { const w = await single(); await off(w); const a = await back(w); await off(w); return end(w, `${a} ${await back(w)}`); }],
    ['an undo, then back', '0 cancelled, then 1000 booked, back 1000', async () => {
      const w = await single(); await off(w); await back(w);
      good(await http(staff, 'POST', `/admin/sessions/${w.sid}/revert`, { field: 'status', to: 'cancelled' }), 'undo');
      const [s] = await rows(w);
      return `${s.price} ${s.status}, then ${await end(w, await back(w))}`;
    }],
    ['a part refunded by hand', '0 refunded, refused, 409', async () => { const w = await single(); await askBack(w); good(await refund(w.sid, 'manual', { amount: 400, note: 'made-up transfer' }), 'by hand'); return end(w, await back(w)); }],
    ['a part refunded through Razorpay', '0 refunded, refused, 409', async () => { const w = await single(); await askBack(w); good(await refund(w.sid, 'refund', { amount: 400 }), 'refund'); return end(w, await back(w)); }],
    ['a refund whose answer was lost', '0, refused, 409', async () => {
      const w = await single(); await askBack(w);
      const real = razorpay.refund;
      razorpay.refund = () => ({ lost: true });
      try { await refund(w.sid, 'refund', { amount: 400 }); } finally { razorpay.refund = real; }
      return (await end(w, await back(w))).replace(/ \w+,/, ',');
    }],
    ['dashboard: a part refunded', '0 booked, REFUNDED', async () => { const w = await single(); await off(w); await told(w, 'refund.processed', `rfnd_${uuid().slice(0, 12)}`); return end(w, await back(w)); }],
    ['dashboard: a refund begun', '0 booked, REFUND_UNDER_WAY', async () => { const w = await single(); await off(w); await told(w, 'refund.created', `rfnd_${uuid().slice(0, 12)}`); return end(w, await back(w)); }],
    ['dashboard: a refund that failed', '1000 booked, back 1000', async () => { const w = await single(); await off(w); const id = `rfnd_${uuid().slice(0, 12)}`; await told(w, 'refund.created', id); await told(w, 'refund.failed', id); return end(w, await back(w)); }],
    ['a package, the second session refunded', '0/0/0 booked, REFUNDED', async () => { const w = await packageOf3(); await askBack(w, w.second); good(await refund(w.second, 'manual', { amount: 400, note: 'made-up transfer' }), 'by hand'); await off(w); return end(w, await back(w)); }],
    ['a package, the second session with an open refund', '0/0/0 booked, REFUND_UNDER_WAY', async () => { const w = await packageOf3(); await askBack(w, w.second); await off(w); return end(w, await back(w)); }],
    ['the therapist’s share after coming back', 'the same', async () => {
      const share = async (w) => { good(await put(w.sid, { status: 'completed' }), 'completed'); await payOut(w); return q('select session_amount::float8 as a, commission_amount::float8 as c, payment_status as s from commission_history where session_id = $1', [w.sid]); };
      const [w, never] = [await single(), await single()];
      await off(w); await back(w);
      const [a, b] = [JSON.stringify(await share(w)), JSON.stringify(await share(never))];
      return a === b && JSON.parse(a).length === 1 && JSON.parse(a)[0].a === 1000 ? 'the same' : `${a} ${b}`;
    }],
    ['paid out before', 'the same', async () => {
      const w = await single();
      good(await put(w.sid, { status: 'completed' }), 'completed');
      await payOut(w);
      const paid = async () => JSON.stringify(await q("select * from commission_history where session_id = $1 and payment_status = 'paid'", [w.sid]));
      const before = await paid();
      const r = await put(w.sid, { status: 'cancelled', price: 0 });
      if (r.status < 300) await back(w);
      return before.length > 2 && await paid() === before ? 'the same' : `${before} ${await paid()}`;
    }],
  ];

  return {
    'price: a reopened session gets its price back (criterion 15)': Object.assign(async () => {
      await start();
      watch();
      const wrong = [];
      for (const [name, want, run] of LIST) {
        const got = await run().catch((e) => `stopped: ${e.message}`);
        if (process.env.ROWS) console.log(`       ${got === want ? 'right' : 'WRONG'} ${name}: ${got}`);
        if (got !== want) wrong.push([name, { got, want }]);
      }
      return { ok: !wrong.length, detail: [`${LIST.length - wrong.length} of ${LIST.length} right`, ...wrong] };
    }, { once: true, rows: LIST.length }),
  };
};
