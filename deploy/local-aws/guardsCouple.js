/**
 * Story 5.8: what a couple's single session pays the therapist. Part of guardsOrders.js ("couple: ...").
 * Each session is ordered as the site orders it, paid at the stand-in for Razorpay, and completed by
 * staff; the rates are saved as finance's page saves them. Everything goes over HTTP.
 *
 * WHAT MUST COME OUT was written down before the first run. The therapist's rates: a couple's session
 * ₹900, a couple's follow-up ₹700, one person ₹600 and then ₹500. The price is ₹2,500 for a couple.
 * One amount for each completed session in the order they were booked, and the same from the list of
 * payouts, the therapist's page of finance, the therapist's own list, and what
 * "Mark as paid" writes down:
 *
 *   a couple's first, second and third               900 700 700
 *   the first was cancelled                              900 700
 *   one person alone came first                      600 700
 *   a couple's package beside a single one           1100 800 800 700
 *   no follow-up rate, or an empty one               900 900
 *   a typed 0                                        900 0
 *   the follow-up rate higher, ₹1,200                900 1200
 *   a price of ₹600                                  600 600
 *   the first two booked in the old system           600 500 700 (the site orders a couple's session as
 *                                                    “Individual Session”, and the old system paid it so)
 *   paid out, then the rates change                  what was paid stays; the next one pays the new rate
 */
exports.cases = (c) => {
  const { q, therapist, person, staff, DAY, start, http, good, place, pay, browser, ofType, SINGLE } = c;
  const [year, month] = DAY.split('-').map(Number);
  const COUPLE = ofType('couple', 2500);
  const RATES = { couple_session: 900, couple_followup: 700, couple_package_3_first_session: 2700, couple_package_3_followup: 2400 };
  const HOURS = ['09:00:00', '12:00:00', '15:00:00'];

  const rates = async (w, packages) => good(await http(staff, 'PUT', `/finance/commissions/${w.t}`, {
    commission_amounts: { individual: 400 }, doctor_commission_first_session: 600, doctor_commission_followup: 500, doctor_commission_packages: packages,
  }), 'the rates');
  const world = async (packages = RATES) => { const w = { payments: [], t: await therapist(), who: await person('Ravi') }; await rates(w, packages); return w; };
  const buy = async (w, kind, time) => { const p = await place(w, kind, time); await pay(p); good(await browser(p), 'paid'); };
  const sessions = (w) => q('select id, status from sessions where client_id = $1 order by created_at, package_session_number', [w.who.client]);
  /** The work after a booking may still write to the session: staff are asked to try again, and do. */
  const put = async (id, body) => {
    let r = await http(staff, 'PUT', `/admin/sessions/${id}`, body);
    for (let i = 0; i < 5 && r.body.code === 'SESSION_CHANGED'; i += 1) r = await http(staff, 'PUT', `/admin/sessions/${id}`, body);
    good(r, JSON.stringify(body));
  };
  const complete = async (w) => { for (const s of await sessions(w)) if (s.status === 'booked') await put(s.id, { status: 'completed' }); };
  const recorded = async (w) => (await q("select (h.session_amount - h.commission_amount)::float8 as a from commission_history h join sessions s on s.id = h.session_id where s.client_id = $1 and h.payment_status = 'paid' order by s.created_at, s.package_session_number", [w.who.client])).map((r) => r.a);
  const payOut = async (w) => good(await http(staff, 'POST', '/finance/payouts/mark-paid', { psychologist_id: w.t, year, month }), 'mark as paid');

  /** Every place that shows it, before anything is paid; then what is paid. They must be one answer. */
  const all = async (w) => {
    await complete(w);
    const ids = (await sessions(w)).filter((s) => s.status === 'completed').map((s) => s.id);
    const by = (list, key = 'session_id') => ids.map((id) => { const r = list.find((x) => x[key] === id); return r && (r.doctor_wallet ?? r.doctor_amount); }).join(' ');
    const days = `dateFrom=${DAY}&dateTo=${DAY}`;
    const seen = {
      payouts: by(good(await http(staff, 'GET', `/finance/payouts/pending?month=${month}&year=${year}&psychologistId=${w.t}`), 'payouts').payouts.flatMap((p) => p.session_details)),
      page: by(good(await http(staff, 'GET', `/finance/doctors/${w.t}/profile?${days}`), 'page').sessions),
      own: by(good(await http({ id: w.t, role: 'psychologist' }, 'GET', '/psychologists/sessions?limit=50'), 'own').sessions, 'id'),
    };
    await payOut(w);
    seen.paid = (await recorded(w)).join(' ');
    const different = Object.entries(seen).filter(([, v]) => v !== seen.payouts);
    return different.length ? JSON.stringify(seen) : seen.payouts;
  };
  const singles = (n, packages) => async () => { const w = await world(packages); for (const time of HOURS.slice(0, n)) await buy(w, COUPLE, time); return all(w); };

  const LIST = [
    ['the first, the second and the third', '900 700 700', singles(3)],
    ['the first was cancelled', '900 700', async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]);
      await put((await sessions(w))[0].id, { status: 'cancelled', price: 0 });
      await buy(w, COUPLE, HOURS[1]); await buy(w, COUPLE, HOURS[2]);
      return all(w);
    }],
    ['one person alone came first', '600 700', async () => { const w = await world(); await buy(w, SINGLE, HOURS[0]); await buy(w, COUPLE, HOURS[1]); return all(w); }],
    ['a package beside a single one', '1100 800 800 700', async () => {
      const w = await world();
      await buy(w, ofType('couple_package_3', 6000, 3), '09:00:00');
      const [group] = await q('select id, package_id from client_packages where client_id = $1', [w.who.client]);
      for (const scheduled_time of ['11:00', '13:00']) good(await http(staff, 'POST', '/admin/bookings/book-package-next-session', { client_id: w.who.client, package_id: group.package_id, package_group_id: group.id, scheduled_date: DAY, scheduled_time }), 'the next');
      await buy(w, COUPLE, '15:00:00');
      return all(w);
    }],
    ['no follow-up rate', '900 900', singles(2, { couple_session: 900 })],
    ['an empty one', '900 900', singles(2, { ...RATES, couple_followup: null })],
    ['a typed 0', '900 0', singles(2, { ...RATES, couple_followup: 0 })],
    ['higher', '900 1200', singles(2, { ...RATES, couple_followup: 1200 })],
    ['a price below the rate', '600 600', async () => { const w = await world(); for (const time of HOURS.slice(0, 2)) await buy(w, ofType('couple', 600), time); return all(w); }],
    ['the first two booked in the old system', '600 500 700', async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]); await buy(w, COUPLE, HOURS[1]);
      await q('insert into old_system_handover (opened_at) values (clock_timestamp())');
      try { await buy(w, COUPLE, HOURS[2]); return await all(w); } finally { await q('delete from old_system_handover'); }
    }],
    ['paid out, then other rates', '900 700, then 900 700 650', async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]); await buy(w, COUPLE, HOURS[1]); await complete(w); await payOut(w);
      const before = (await recorded(w)).join(' ');
      await rates(w, { ...RATES, couple_session: 1000, couple_followup: 650 });
      await buy(w, COUPLE, HOURS[2]); await complete(w); await payOut(w);
      return `${before}, then ${(await recorded(w)).join(' ')}`;
    }],
  ];

  return {
    'couple: a couple’s follow-up session pays its own rate': Object.assign(async () => {
      await start();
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
