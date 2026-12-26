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
 *   the setting turned off after the first, then on after the second (utils/coupleRate.js):
 *     told by the browser, by Razorpay's notice, or found by the jobs alone    900 500 700
 *     the same, then all three moved to another day before they are held       900 500 700
 *     booked with a credit, in place of a payment that found no time    900 500 700
 *     off, but staff book the couple's session         900
 *     off, the client books a couple's package and its two next ones    1100 800 800
 *     the same, but the last one's number and count were not written    1100 800 800
 *     off after the first, then both go to another therapist (a couple ₹1,000 and ₹750, one person ₹650
 *       and ₹550): theirs, by what was set when each was booked          1000 550
 *     booked while on, cancelled, and another booked while off            600
 *     booked while on, cancelled, off, and put back by staff              900
 *     booked while off, then Finance corrects it to ₹700, then on         700
 *     Finance's screens after booking, and after three more changes: the same; a session booked after
 *       the last one (off) pays ₹500, and is called a couple's in every list
 *   the setting damaged by hand: every amount and the setting itself answer an error, nothing is paid; put
 *     right, all is paid as it should be. Deleted: on, and each program says so once in its log
 *   who may see and change it: finance, admin and superadmin; the others get 403, without a sign-in 401
 *   ten people change the setting at once while couples book: every change is kept, one after the other,
 *     and each session pays what was set at its own moment, before and after more changes
 *   paid out, then the rates change                  what was paid stays; the next one pays the new rate
 */
exports.cases = (c) => {
  const { q, insert, uuid, logs, therapist, person, staff, DAY, start, http, good, place, pay, browser, notice, later, jobs, ofType, SINGLE } = c;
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
  const complete = async (w) => { for (const s of await sessions(w)) if (['booked', 'rescheduled'].includes(s.status)) await put(s.id, { status: 'completed' }); };
  const recorded = async (w) => (await q("select (h.session_amount - h.commission_amount)::float8 as a from commission_history h join sessions s on s.id = h.session_id where s.client_id = $1 and h.payment_status = 'paid' order by s.created_at, s.package_session_number", [w.who.client])).map((r) => r.a);
  const payOut = async (w) => good(await http(staff, 'POST', '/finance/payouts/mark-paid', { psychologist_id: w.t, year, month }), 'mark as paid');

  /** Every place that shows it, before anything is paid; then what is paid. They must be one answer. */
  const all = async (w) => {
    await complete(w);
    const ids = (await sessions(w)).filter((s) => s.status === 'completed').map((s) => s.id);
    const by = (list, key = 'session_id') => ids.map((id) => { const r = list.find((x) => x[key] === id); return r && (r.doctor_wallet ?? r.doctor_amount); }).join(' ');
    const seen = {
      payouts: by(good(await pending(w), 'payouts').payouts.flatMap((p) => p.session_details)),
      page: by(good(await http(staff, 'GET', `/finance/doctors/${w.t}/profile?${days}`), 'page').sessions),
      own: by(good(await http({ id: w.t, role: 'psychologist' }, 'GET', '/psychologists/sessions?limit=50'), 'own').sessions, 'id'),
    };
    await payOut(w);
    seen.paid = (await recorded(w)).join(' ');
    const different = Object.entries(seen).filter(([, v]) => v !== seen.payouts);
    return different.length ? JSON.stringify(seen) : seen.payouts;
  };
  const singles = (n, packages) => async () => { const w = await world(packages); for (const time of HOURS.slice(0, n)) await buy(w, COUPLE, time); return all(w); };

  const setting = async (on) => good(await http(staff, 'PUT', '/finance/settings/couple-rate', { on }), `the setting ${on}`);
  /** As Koott starts: the setting was never touched. */
  const untouched = (run) => async () => { await q("delete from app_settings where key = 'couple_rate'"); try { return await run(); } finally { await q("delete from app_settings where key = 'couple_rate'"); } };
  const byNotice = async (w, kind, time) => { const p = await place(w, kind, time); await pay(p); good(await notice(p), 'the notice'); };
  const offAndOn = (order, before = async () => {}) => untouched(async () => {
    const w = await world();
    await order(w, COUPLE, HOURS[0]);
    await setting(false); await order(w, COUPLE, HOURS[1]);
    await setting(true); await order(w, COUPLE, HOURS[2]);
    await before(w);
    return all(w);
  });
  /** Nobody tells koott-b: the hold runs out and booking-recovery finds the payment. The order is made older, not what is booked. */
  const byJobs = async (w, kind, time) => {
    await pay(await place(w, kind, time));
    const were = await q('select id, created_at::text as at from sessions where client_id = $1', [w.who.client]);
    await later(w, 16);
    for (const s of were) await q('update sessions set created_at = $2 where id = $1', [s.id, s.at]);
    for (let i = 0; i < 3 && (await sessions(w)).length === were.length; i += 1) await jobs();
    if ((await sessions(w)).length !== were.length + 1) throw new Error('the jobs did not book it');
  };
  /** Paid, but nobody booked it: the client uses the payment for a session. */
  const byCredit = async (w, kind, time) => {
    const p = await place(w, kind, time); await pay(p);
    await q('update payments set razorpay_payment_id = $2 where razorpay_order_id = $1', [p.order, p.rzp]);
    await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where client_id = $1", [w.who.client]);
    const [{ transaction_id }] = await q('select transaction_id from payments where razorpay_order_id = $1', [p.order]);
    good(await http(w.who.user, 'POST', '/clients/book-session-with-credit', { psychologist_id: w.t, scheduled_date: DAY, scheduled_time: time, transaction_id }), 'with the credit');
  };
  const ownPackage = (spoil) => untouched(async () => {
    const w = await world(); await setting(false);
    await buy(w, ofType('couple_package_3', 6000, 3), '09:00:00');
    const [group] = await q('select id from client_packages where client_id = $1', [w.who.client]);
    for (const scheduled_time of HOURS.slice(1)) good(await http(w.who.user, 'POST', '/clients/book-remaining-session', { package_id: group.id, scheduled_date: DAY, scheduled_time }), 'the next');
    if (spoil) await q('update sessions set session_count = 1, package_session_number = null where client_id = $1 and package_session_number = 3', [w.who.client]);
    return all(w);
  });
  const days = `dateFrom=${DAY}&dateTo=${DAY}`;
  const pending = (w) => http(staff, 'GET', `/finance/payouts/pending?month=${month}&year=${year}&psychologistId=${w.t}`);
  /** What Finance sees of these sessions, screen by screen. */
  const screens = async (w) => {
    const seen = {};
    for (const [name, path] of Object.entries({ dashboard: `/finance/dashboard?${days}`, revenue: `/finance/revenue?${days}`, earnings: `/finance/commissions?${days}`, page: `/finance/doctors/${w.t}/profile?${days}`, sessions: `/finance/sessions?${days}&psychologistId=${w.t}` })) seen[name] = good(await http(staff, 'GET', path), name);
    seen.payouts = good(await pending(w), 'payouts');
    for (const { id } of await sessions(w)) seen[id] = good(await http(staff, 'GET', `/finance/sessions/${id}`), 'details');
    return seen;
  };
  const NEXT_DAY = new Date(Date.parse(`${DAY}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

  const LIST = [
    ['the setting off and on, told by the browser', '900 500 700', offAndOn(buy)],
    ['the setting off and on, told by Razorpay', '900 500 700', offAndOn(byNotice)],
    ['the setting off and on, found by the jobs', '900 500 700', offAndOn(byJobs)],
    ['the setting off and on, then all moved by staff', '900 500 700', offAndOn(buy, async (w) => {
      await q('insert into availability (psychologist_id, date, time_slots) select psychologist_id, $2, time_slots from availability where psychologist_id = $1 and date = $3 on conflict do nothing', [w.t, NEXT_DAY, DAY]);
      const ids = (await sessions(w)).map((s) => s.id);
      for (const id of ids) await put(id, { scheduled_date: NEXT_DAY });
      for (const id of ids) await put(id, { scheduled_date: DAY });
    })],
    ['the setting off, booked by staff', '900', untouched(async () => {
      const w = await world(); await setting(false);
      const { data } = await COUPLE.body(w);
      good(await http(staff, 'POST', '/admin/bookings/manual', { client_id: w.who.client, psychologist_id: w.t, package_id: data.packageId, session_type: 'couple', scheduled_date: DAY, scheduled_time: '09:00', amount: 2500, payment_received_date: new Date().toISOString().slice(0, 10), payment_method: 'cash' }), 'by hand');
      return all(w);
    })],
    ['the setting off and on, booked with a credit', '900 500 700', offAndOn(byCredit)],
    ['the setting off, a package and its next ones by the client', '1100 800 800', ownPackage(false)],
    ['the same, the last one not numbered', '1100 800 800', ownPackage(true)],
    ['both given to another therapist', '1000 550', untouched(async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]); await setting(false); await buy(w, COUPLE, HOURS[1]);
      const t = await therapist();
      good(await http(staff, 'PUT', `/finance/commissions/${t}`, { commission_amounts: { individual: 400 }, doctor_commission_first_session: 650, doctor_commission_followup: 550, doctor_commission_packages: { couple_session: 1000, couple_followup: 750 } }), 'the rates');
      for (const { id } of await sessions(w)) await put(id, { psychologist_id: t });
      return all({ ...w, t });
    })],
    ['cancelled, and booked again while off', '600', untouched(async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]);
      await put((await sessions(w))[0].id, { status: 'cancelled' });
      await setting(false); await buy(w, COUPLE, HOURS[1]);
      return all(w);
    })],
    ['cancelled, and put back while off', '900', untouched(async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]);
      const [{ id }] = await sessions(w);
      await put(id, { status: 'cancelled' }); await setting(false); await put(id, { status: 'booked' });
      return all(w);
    })],
    ['booked while off, corrected by Finance, then on', '700', untouched(async () => {
      const w = await world(); await setting(false); await buy(w, COUPLE, HOURS[0]); await complete(w);
      const [{ id }] = await sessions(w);
      good(await http(staff, 'PUT', `/finance/sessions/${id}/commission`, { session_amount: 2500, commission_amount: 1800 }), 'the correction');
      await setting(true);
      return all(w);
    })],
    ['Finance’s screens before and after a change', 'the same, then 900 500, all a couple’s', untouched(async () => {
      const w = await world(); await buy(w, COUPLE, HOURS[0]); await complete(w);
      const before = await screens(w);
      await setting(false); await setting(true); await setting(false);
      const after = await screens(w);
      const other = Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      await buy(w, COUPLE, HOURS[1]); await complete(w);
      const now = await screens(w);
      const lists = [now.sessions.sessions, now.page.sessions, now.payouts.payouts.flatMap((p) => p.session_details), (await sessions(w)).map((s) => now[s.id].session)];
      const called = lists.every((l) => l.length === 2 && l.every((s) => s.is_couple === true));
      return `${other.length ? `other: ${other.join()}` : 'the same'}, then ${await all(w)}, ${called ? 'all a couple’s' : JSON.stringify(lists.map((l) => l.map((s) => s.is_couple)))}`;
    })],
    ['the setting damaged, then put right', '500 500 500 500, nothing paid, then 600 500', untouched(async () => {
      const w = await world(); await setting(false); await buy(w, COUPLE, HOURS[0]); await complete(w);
      const [{ value }] = await q("select value from app_settings where key = 'couple_rate'");
      await q("update app_settings set value = '{\"on\": false}' where key = 'couple_rate'");
      await buy(w, COUPLE, HOURS[1]);
      const said = [await pending(w), await http(staff, 'GET', '/finance/settings/couple-rate'), await http(staff, 'PUT', '/finance/settings/couple-rate', { on: true }), await http(staff, 'POST', '/finance/payouts/mark-paid', { psychologist_id: w.t, year, month })].map((r) => r.status);
      const paid = (await recorded(w)).length;
      await q("update app_settings set value = $1 where key = 'couple_rate'", [JSON.stringify(value)]);
      return `${said.join(' ')}, ${paid ? `${paid} paid` : 'nothing paid'}, then ${await all(w)}`;
    })],
    ['the setting deleted: on, said once by each program', 'on, said 2, then 900', untouched(async () => {
      const w = await world(); await setting(false); await buy(w, COUPLE, HOURS[0]);
      const read = async (n) => { let r; for (let i = 0; i < n; i += 1) r = good(await http(staff, 'GET', '/finance/settings/couple-rate'), 'the setting'); return r; };
      const count = () => logs().split('is now gone').length - 1;
      await read(4);
      const before = count();
      await q("delete from app_settings where key = 'couple_rate'");
      const { on } = await read(8);
      const paid = await all(w);
      return `${on ? 'on' : 'off'}, said ${count() - before}, then ${paid}`;
    })],
    ['who may', 'finance 200 200, admin 200 200, superadmin 200 200, hr 403 403, operations 403 403, marketing 403 403, psychologist 403 403, client 403 403, nobody 401 401, nothing changed', untouched(async () => {
      const w = await world();
      const said = [];
      for (const role of ['finance', 'admin', 'superadmin', 'hr', 'operations', 'marketing', 'psychologist', 'client', 'nobody']) {
        let who = { psychologist: { id: w.t, role }, client: w.who.user, nobody: null }[role];
        if (who === undefined) { who = { id: uuid(), role }; await insert('users', { id: who.id, email: `${role}-${who.id.slice(0, 8)}@example.invalid`, password_hash: 'x', role }); }
        const may = ['finance', 'admin', 'superadmin'].includes(role);
        said.push(`${role} ${(await http(who, 'GET', '/finance/settings/couple-rate')).status} ${(await http(who, 'PUT', '/finance/settings/couple-rate', { on: may })).status}`);
      }
      return `${said.join(', ')}, ${(await q("select 1 from app_settings where key = 'couple_rate'")).length ? 'CHANGED' : 'nothing changed'}`;
    })],
    ['ten change the setting at once while couples book', 'all kept, all right', untouched(async () => {
      const worlds = await Promise.all(Array.from({ length: 6 }, () => world()));
      const said = [];
      let buying = true;
      const press = async (n) => { for (let i = 0; buying; i += 1) { said.push((await http(staff, 'PUT', '/finance/settings/couple-rate', { on: (n + i) % 2 === 0 })).status); await new Promise((r) => { setTimeout(r, 40 + 7 * n); }); } };
      const bought = Promise.all(worlds.map(async (w) => { for (const time of HOURS) await buy(w, COUPLE, time); })).finally(() => { buying = false; });
      await Promise.all([...Array.from({ length: 10 }, (_, n) => press(n)), bought]);
      const wrong = [];
      const { changes } = (await q("select value from app_settings where key = 'couple_rate'"))[0].value;
      if (said.some((s) => ![200, 409].includes(s))) wrong.push(`answers ${said.join()}`);
      if (!changes.every((x, i) => x.on === Boolean(i % 2) && (!i || x.at > changes[i - 1].at))) wrong.push('the changes are not one after the other');
      const logged = await q("select details->>'from' as at from audit_logs where action = 'FINANCE_COUPLE_RATE_CHANGED' and details->>'from' = any($1)", [changes.map((x) => x.at)]);
      if (new Set(logged.map((x) => x.at)).size !== changes.length) wrong.push(`${changes.length} changes, ${logged.length} in the audit log`);
      const right = [];
      for (const w of worlds) {
        const made = await q('select created_at as at from sessions where client_id = $1 order by created_at', [w.who.client]);
        right.push(made.map(({ at }, n) => {
          const last = changes.filter((x) => Date.parse(x.at) <= at.getTime()).at(-1);
          return last && !last.on ? [600, 500, 500][n] : [900, 700, 700][n];
        }).join(' '));
      }
      const kinds = new Set(right.join(' ').split(' ').map((a) => ['600', '500'].includes(a)));
      if (kinds.size !== 2) wrong.push('every session was booked with the same setting, so this shows nothing');
      await setting(false); await setting(true); await setting(false);
      for (const [i, w] of worlds.entries()) { const got = await all(w); if (got !== right[i]) wrong.push(`${got}, not ${right[i]}`); }
      const now = (await q("select value from app_settings where key = 'couple_rate'"))[0].value.changes;
      if (JSON.stringify(now.slice(0, changes.length)) !== JSON.stringify(changes)) wrong.push('an earlier change is gone');
      if (process.env.ROWS) console.log(`       ${changes.length} changes by ten people, sessions paid ${right.join(' | ')}, answers 409: ${said.filter((s) => s === 409).length}`);
      return wrong.length ? wrong.join('; ') : 'all kept, all right';
    })],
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
