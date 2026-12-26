/**
 * Story 5.3: a plan that a client bought or ordered is switched off instead of deleted (0097, utils/therapistPlans.js).
 * Part of guardsOrders.js ("plans: ..."): two whole APIs over HTTP on a real Postgres.
 *
 * WHAT MUST COME OUT was written down before the first run:
 *   deleted while its client pays, told in every way     booked as without it, by the browser, the notice, the
 *     (three kinds, the hold running or run out)           status page or the jobs; a package with its purchase
 *   each thing that can point to a plan                  switched off; a plan that nothing points to is deleted
 *   a plan bought, then deleted                          the client and staff book its other sessions, nobody else
 *                                                        can order it, and staff can still sell it by hand
 *   a booking that stopped halfway, then deleted         the jobs finish it, with its purchase
 *   deleted while Razorpay makes the order               the order is refused as for an unknown plan, no time held
 *   two connections: an order is being written           the deletion waits, sees it, and switches off
 *                    the deletion is not committed yet   the order waits, and its foreign key refuses it
 *   two deletions, a deletion and an approval at once    one deletes it, the other finds it gone
 *   an older koott-b calls the function of 0094          the same rule
 *   0097 is not there                                    nothing is deleted, all else is saved; the file runs again
 */
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

exports.cases = (c) => {
  const { q, holder, insert, uuid, pack, therapist, person, staff, razorpay, DAY, start, http, good, place, pay, browser, notice, later, jobs, sleep, databaseUrl, superuser, table, ways, KINDS, nextBy, look } = c;
  const hr = { id: uuid(), role: 'hr' };
  const put = (who, t, body) => http(who, 'PUT', `/admin/psychologists/${t}`, body);
  const remove = (t, ids) => put(staff, t, { deletePlanIds: ids });
  const said = (r) => `${r.status}${r.body.code ? ` ${r.body.code}` : ''}`;
  const state = async (id) => { const [p] = await q('select is_active from packages where id = $1', [id]); if (!p) return 'gone'; return p.is_active ? 'on' : 'off'; };
  const idsOf = async (t) => (await q('select id from packages where psychologist_id = $1', [t])).map((p) => p.id);
  const outcome = async (r, id) => `${r.body.data?.removed_plans?.map((p) => [p.result, p.why].filter(Boolean).join(' ')).join('+') || said(r)}, ${await state(id)}`;
  const order = (w, packageId, amount, time) => http(w.who.user, 'POST', '/payment/create-order', { psychologistId: w.t, scheduledDate: DAY, scheduledTime: time, clientName: w.who.first, clientEmail: w.who.email, clientPhone: '+12025550100', clientTimeZone: 'Asia/Kolkata', packageId, sessionType: 'Package Session', amount });
  const world = async () => ({ payments: [], t: await therapist(), who: await person('Ravi') });
  const kind = (packageId, amount) => ({ booked: 'session+purchase', body: async () => ({ data: { packageId, amount, sessionType: 'Package Session' } }) });
  /** So many calls wait for a lock now. */
  const waiting = async (n) => { for (let i = 0; i < 200; i += 1) { if ((await q('select count(distinct pid)::int as n from pg_locks where not granted'))[0].n >= n) return; await sleep(20); } throw new Error(`${n} are not waiting`); };
  const deletePlans = async (w) => {
    const r = await remove(w.t, await idsOf(w.t));
    if (r.status !== 200 || !r.body.data.removed_plans.length || r.body.data.removed_plans.some((p) => p.result !== 'switched_off')) throw new Error(`not switched off: ${said(r)} ${JSON.stringify(r.body.data?.removed_plans)}`);
  };

  const LIST = [
    ['what can point to a plan', 'none: deleted, gone; session: switched_off bought, off; purchase: switched_off bought, off; paid: switched_off bought, off; pending: switched_off ordered, off; failed: switched_off ordered, off; notes only: switched_off ordered, off; 3 columns', async () => {
      const w = await world(); const out = [];
      const payment = (more) => insert('payments', { id: uuid(), client_id: w.who.client, psychologist_id: w.t, amount: 3900, ...more });
      const WAYS = {
        none: () => {},
        session: (id) => insert('sessions', { id: uuid(), client_id: w.who.client, psychologist_id: w.t, package_id: id, status: 'cancelled', session_type: 'individual', scheduled_date: DAY, scheduled_time: '10:00', price: 0 }),
        purchase: (id) => insert('client_packages', { id: uuid(), client_id: w.who.client, package_id: id, status: 'completed' }),
        paid: (id) => payment({ package_id: id, status: 'success' }), pending: (id) => payment({ package_id: id, status: 'pending' }), failed: (id) => payment({ package_id: id, status: 'failed' }),
        'notes only': (id) => payment({ status: 'pending', razorpay_params: JSON.stringify({ notes: { packageId: id } }) }),
      };
      for (const [name, make] of Object.entries(WAYS)) { const id = await pack(w.t, 'package_3', 3900, 3); await make(id); out.push(`${name}: ${await outcome(await remove(w.t, [id]), id)}`); }
      const [{ n }] = await q("select count(*)::int as n from pg_constraint where contype = 'f' and confrelid = 'public.packages'::regclass");
      return `${out.join('; ')}; ${n} columns`;
    }],
    ['bought, then deleted', 'off; client 200, staff 200, 3 sessions of the purchase; listed; another client 400 Invalid package selected, 0 payments; by hand 201', async () => {
      const w = await world(); const id = await pack(w.t, 'package_3', 3900, 3);
      const p = await place(w, kind(id, 3900), '09:00:00'); await pay(p); good(await browser(p), 'bought');
      await remove(w.t, [id]);
      [w.group] = await q('select id, package_id from client_packages where client_id = $1', [w.who.client]);
      const now = await state(id);
      const r = await fetchGet('/admin/bookings/packages-with-remaining');
      const listed = JSON.stringify(r.body).includes(w.who.client);
      const [mine, theirs] = [await nextBy.client(w), await http(staff, 'POST', '/admin/bookings/book-package-next-session', { client_id: w.who.client, package_id: id, package_group_id: w.group.id, scheduled_date: DAY, scheduled_time: '13:00' })];
      const [{ n }] = await q('select count(*)::int as n from sessions where package_group_id = $1 and package_id = $2', [w.group.id, id]);
      const other = { ...w, who: await person('Meera') };
      const refused = await order(other, id, 3900, '11:00:00');
      const [{ k }] = await q('select count(*)::int as k from payments where client_id = $1', [other.who.client]);
      const byHand = await http(staff, 'POST', '/admin/bookings/manual', { client_id: other.who.client, psychologist_id: w.t, package_id: id, session_type: 'package_3', scheduled_date: DAY, scheduled_time: '11:00', amount: 3900, payment_received_date: new Date().toISOString().slice(0, 10), payment_method: 'cash' });
      return `${now}; client ${mine.status < 300 ? 200 : JSON.stringify(mine.body)}, staff ${theirs.status < 300 ? 200 : JSON.stringify(theirs.body)}, ${n} sessions of the purchase; ${listed ? 'listed' : 'NOT listed'}; another client ${refused.status} ${refused.body.message}, ${k} payments; by hand ${byHand.status}`;
    }],
    ['stopped halfway, then deleted', 'off; success, sessions 1, assessments -, purchases 1, sent 0, open refunds 0, tasks 0', async () => {
      const w = await world(); const id = await pack(w.t, 'package_3', 3900, 3);
      const p = await place(w, kind(id, 3900), '09:00:00'); await pay(p); good(await notice(p), 'the notice');
      // As it is when the program stops after the session's row: no purchase, nothing on the payment.
      await q('update sessions set package_group_id = null, package_session_number = null where client_id = $1', [w.who.client]);
      await q('delete from client_packages where client_id = $1', [w.who.client]);
      await q('update payments set session_id = null where client_id = $1', [w.who.client]);
      await q("update slot_locks set status = 'PAYMENT_SUCCESS' where client_id = $1", [w.who.client]);
      await remove(w.t, [id]);
      for (let i = 0; i < 3; i += 1) { await later(w, 16); await jobs(); }
      return `${await state(id)}; ${await look(p)}`;
    }],
    ['the status page tells it', 'off; 200; success, sessions 1, assessments -, purchases 1, sent 0, open refunds 0, tasks 0', async () => {
      const w = await world(); const id = await pack(w.t, 'package_3', 3900, 3);
      const p = await place(w, kind(id, 3900), '09:00:00');
      await remove(w.t, [id]); await pay(p);
      const r = await fetchGet(`/payment/booking-status/${p.order}`);
      for (let i = 0; i < 2; i += 1) { await later(w, 16); await jobs(); }
      return `${await state(id)}; ${r.status}; ${await look(p)}`;
    }],
    ['deleted while Razorpay makes the order', 'deleted, gone; 400 Invalid package selected; 0 payments, 0 holds', async () => {
      const w = await world(); const id = await pack(w.t, 'package_3', 3900, 3);
      const real = razorpay.order; let what;
      razorpay.order = async (o) => { const r = await real(o); what ||= await outcome(await remove(w.t, [id]), id); return r; };
      let r;
      try { r = await order(w, id, 3900, '11:00:00'); } finally { razorpay.order = real; }
      const [{ n, k }] = await q("select (select count(*)::int from payments where client_id = $1) as n, (select count(*)::int from slot_locks where client_id = $1 and status in ('SLOT_HELD', 'PAYMENT_PENDING')) as k", [w.who.client]);
      return `${what}; ${r.status} ${r.body.message}; ${n} payments, ${k} holds`;
    }],
    ['an order being written, and the other way round', 'switched_off ordered, off, with its plan; deleted, 23503, gone', async () => {
      const w = await world(); const [a, b] = [await pack(w.t, 'package_3', 3900, 3), await pack(w.t, 'package_4', 5000, 4)];
      const write = "insert into payments (id, client_id, psychologist_id, package_id, amount, status) values ($1, $2, $3, $4, 3900, 'pending')";
      const paymentId = uuid();
      let asked;
      await holder.query('begin');
      try { await holder.query(write, [paymentId, w.who.client, w.t, a]); asked = remove(w.t, [a]); await waiting(1); } finally { await holder.query('commit'); }
      const first = await outcome(await asked, a);
      const [kept] = await q('select package_id from payments where id = $1', [paymentId]);
      const other = new Client({ connectionString: databaseUrl }); await other.connect();
      let done; let late;
      try {
        await holder.query('begin');
        try {
          done = (await holder.query('select public.save_and_remove_plans($1, null, null, array[$2]::uuid[]) as r', [w.t, b])).rows[0].r.removed[0].result;
          late = other.query(write, [uuid(), w.who.client, w.t, b]).then(() => 'WRITTEN', (e) => e.code); await waiting(1);
        } finally { await holder.query('commit'); }
        late = await late;
      } finally { await other.end(); }
      return `${first}, ${kept.package_id === a ? 'with its plan' : 'WITHOUT ITS PLAN'}; ${done}, ${late}, ${await state(b)}`;
    }],
    ['every order of a plan has it in its own column', 'the column and the notes', async () => {
      const w = await world(); const id = await pack(w.t, 'package_3', 3900, 3); await place(w, kind(id, 3900), '09:00:00');
      const [p] = await q("select package_id as a, razorpay_params -> 'notes' ->> 'packageId' as b from payments where client_id = $1", [w.who.client]);
      return p.a === id && p.b === id ? 'the column and the notes' : JSON.stringify(p);
    }],
    ['two deletions at once, and a deletion with an approval, eight times each', 'right', async () => {
      const wrong = [];
      for (let i = 0; i < 16; i += 1) {
        const t = await therapist(); const id = await pack(t, 'package_3', 3900, 3);
        const [s] = i % 2 ? good(await put(hr, t, { deletePlanIds: [id] }), 'HR').price_suggestions : [];
        const rs = await Promise.all([remove(t, [id]), s ? http(staff, 'POST', `/admin/price-suggestions/${s.id}/approve`, {}) : remove(t, [id])]);
        const got = `${rs.map(said).join(' ')} ${await state(id)}`;
        const one = rs.filter((r) => /deleted/.test(r.body.message)).length;
        if (!(s ? ['200 200 gone', '200 409 PLAN_GONE gone'] : ['200 200 gone']).includes(got) || one !== 1) wrong.push(`${got}, ${one} deleted`);
      }
      return wrong.join('; ') || 'right';
    }],
    ['an older koott-b', 'off, gone; a stranger’s stays', async () => {
      const w = await world(); const [a, b] = [await pack(w.t, 'package_3', 3900, 3), await pack(w.t, 'package_4', 5000, 4)]; const theirs = await pack(await therapist(), 'package_3', 3900, 3);
      await insert('client_packages', { id: uuid(), client_id: w.who.client, package_id: a });
      await q('select public.save_therapist_plans($1, null, null, $2)', [w.t, [a, b, theirs]]);
      return `${await state(a)}, ${await state(b)}; a stranger’s ${await state(theirs) === 'on' ? 'stays' : 'IS GONE'}`;
    }],
    ['without 0097, then the file twice', '503 DATABASE_UPDATE_NEEDED, 503 DATABASE_UPDATE_NEEDED, on; 200; 200 gone; service_role, 3 functions as their caller, anon refused, authenticated refused', async () => {
      const t = await therapist(); const id = await pack(t, 'package_3', 3900, 3);
      const [s] = good(await put(hr, t, { deletePlanIds: [id] }), 'HR').price_suggestions;
      const file = (name) => fs.readFileSync(path.join(__dirname, `../../supabase/migrations/${name}.sql`), 'utf8');
      const approve = () => http(staff, 'POST', `/admin/price-suggestions/${s.id}/approve`, {});
      await q('drop function save_and_remove_plans(uuid, jsonb, jsonb, uuid[])'); await q('drop function take_plans_away(uuid, uuid[])'); await q(file('0094_price_and_plans_together'));
      for (let i = 0; said(await approve()) !== '503 DATABASE_UPDATE_NEEDED'; i += 1) { if (i > 60 || await state(id) === 'gone') throw new Error(`PostgREST still knows it, the plan is ${await state(id)}`); await sleep(250); }
      const without = `${said(await remove(t, [id]))}, ${said(await approve())}, ${await state(id)}; ${said(await put(staff, t, { price: 1700 }))}`;
      for (let i = 0; i < 2; i += 1) await q(file('0097_bought_plans_stay'));
      let r; for (let i = 0; i < 60; i += 1) { r = await approve(); if (r.status !== 503) break; await sleep(250); }
      const NAMES = "array['take_plans_away', 'save_and_remove_plans', 'save_therapist_plans']";
      const may = await q(`select distinct r.rolname as r from pg_proc p, pg_roles r where p.proname = any(${NAMES}) and r.rolname in ('anon', 'authenticated', 'service_role') and has_function_privilege(r.oid, p.oid, 'execute')`);
      const [f] = await q(`select count(*)::int as n, bool_or(prosecdef) as owner from pg_proc where proname = any(${NAMES})`);
      const shut = ['anon', 'authenticated'].map((role) => { try { superuser(`set role ${role}; select public.take_plans_away('${t}', null);`); return `${role} LET IN`; } catch { return `${role} refused`; } });
      return `${without}; ${said(r)} ${await state(id)}; ${may.map((x) => x.r).join('+')}, ${f.n} functions as their ${f.owner ? 'OWNER' : 'caller'}, ${shut.join(', ')}`;
    }],
  ];
  const fetchGet = (address) => http(staff, 'GET', address);
  const PAYING = ['one session', 'a package, its first session', 'a couple’s session'];
  const single = { ...KINDS['one session'], body: async (w) => ({ data: { packageId: await pack(w.t, 'individual', 1500), amount: 1500, sessionType: 'Individual Session' } }) };
  return {
    'plans: a plan is deleted while its client pays: booked as without it': table(PAYING.flatMap((name) => ways(() => ({
      name, kinds: [[name === 'one session' ? single : KINDS[name], '11:00:00']], act: { before: deletePlans },
    })))),
    'plans: a plan is deleted right after its client paid: booked as without it': table(ways(() => ({ name: 'a package', kinds: [[KINDS['a package, its first session'], '11:00:00']], act: { after: deletePlans } }))),
    'plans: a plan that was bought is switched off, not deleted': Object.assign(async () => {
      await start();
      await insert('users', { id: hr.id, email: `hr${hr.id.slice(0, 6)}@example.invalid`, password_hash: 'x', role: 'hr' });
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
