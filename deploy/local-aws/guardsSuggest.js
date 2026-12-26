/**
 * Story 5.3: HR suggests a price, Admin approves it (0096, utils/priceSuggestions.js). Part of guardsOrders.js
 * ("plans: HR suggests ..."): two whole APIs over HTTP on a real Postgres.
 *
 * WHAT MUST COME OUT was written down before the first run:
 *   HR changes the price, a plan, adds one, deletes one    clients' prices stay; approved, each is as HR wrote it
 *   one session ordered before the approval, paid after    ₹1,500; the next one ₹1,800
 *   a therapist that HR adds with a price                  cannot be booked; after the approval at that price
 *   two approvals at once, twelve times                    one is done, the new plan is there once
 *   approve and refuse at once                             one is done, and the price agrees with it
 *   Admin changes the price while it is approved           each of the two first, six times: both held at the
 *                                                          therapist's row until both wait. Never a price nobody was told of
 *   the therapist's price and the plan that follows it, both suggested
 *                                                          in either order each is as HR wrote it, or stays when refused
 *   both suggested at the same price                       the plan's is approved with the therapist's, by the same
 *                                                          person; a later price brings nothing back. For 2 sessions: open
 *   a new plan at the old price, or one set to it, beside the therapist's new price
 *                                                          approved in either order it stays; a plan that is not in
 *                                                          that save follows. HR sends one changed field: only that
 *   which plans follow, on plans of every kind             the ones named before are the ones moved
 *   Admin changes that plan just before the approval       its own suggestion stays outdated
 *   psychiatry prices, and a plan is added since           refused until Admin has seen it; the ones seen go off
 *   a plan is added, and one switched on, in the middle of the approval (held there)
 *                                                          the ones seen go off, these two stay on
 *   six suggestions for one price at once                  one is open, five are replaced, all six are kept
 *   the price changed since, the plan is gone, HR sends an approved price again, the therapist is deleted
 *   psychiatry prices approved                             the same rows as after Admin's own save
 *   the old system leads, or the doors are shut            refused, nothing kept
 *   0096 is not there                                      HR's price refused, all else saved; the file runs again
 */
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');
const migrate = require('../../scripts/migrate');

exports.cases = (c) => {
  const { q, holder, insert, uuid, therapist, person, staff, DAY, start, http, good, place, pay, browser, sleep, databaseUrl, superuser } = c;
  const hr = { id: uuid(), role: 'hr' };
  const put = (who, t, body) => http(who, 'PUT', `/admin/psychologists/${t}`, body);
  const decide = (what, id, body = {}) => http(staff, 'POST', `/admin/price-suggestions/${id}/${what}`, body);
  const own = async (t) => (await q('select individual_session_price::float as p from psychologists where id = $1', [t]))[0]?.p ?? null;
  const plans = async (t) => (await q('select package_type, session_count as n, price::float as price, is_active as on from packages where psychologist_id = $1 order by created_at, id', [t])).map((p) => `${p.package_type} ${p.price}${p.on ? '' : ' off'}`).join(', ');
  const statuses = async (t) => (await q('select status, count(*)::int as n from price_suggestions where psychologist_id = $1 group by 1 order by 1', [t])).map((r) => `${r.n} ${r.status}`).join(', ');
  const said = (r) => `${r.status}${r.body.code ? ` ${r.body.code}` : ''}`;
  const suggest = async (t, body) => good(await put(hr, t, body), 'HR').price_suggestions || [];
  const single = async (price = 1500) => { const t = await therapist(); await insert('packages', { id: uuid(), psychologist_id: t, name: 'Single Session', package_type: 'individual', session_count: 1, price }); return t; };
  const planOf = async (t, type) => (await q('select id from packages where psychologist_id = $1 and package_type = $2', [t, type]))[0].id;
  const add = async (t, type, n, price) => { const id = uuid(); await insert('packages', { id, psychologist_id: t, name: type, package_type: type, session_count: n, price }); return id; };
  const many = async (rounds, run) => { const wrong = []; const seen = {}; for (let i = 0; i < rounds; i += 1) { const [ok, what] = await run(i); seen[what] = (seen[what] || 0) + 1; if (!ok) wrong.push(what); } if (process.env.ROWS) console.log(`         ${JSON.stringify(seen)}`); return wrong.length ? `WRONG ${wrong.join('; ')}` : 'right'; };

  /** So many calls wait for a lock now; they wait for `holder`, or behind one that does. */
  const waiting = async (n) => { for (let i = 0; i < 200; i += 1) { if ((await q('select count(distinct pid)::int as n from pg_locks where not granted'))[0].n >= n) return; await sleep(20); } throw new Error(`${n} are not waiting`); };
  /** The calls take the therapist's row in this order: each one waits for it before the next is made. */
  const inOrder = async (t, calls) => {
    const started = [];
    await holder.query('begin');
    try {
      await holder.query('select 1 from psychologists where id = $1 for update', [t]);
      for (const call of calls) { started.push(call()); await waiting(started.length); }
    } finally { await holder.query('commit'); }
    return Promise.all(started);
  };
  const DOCTOR = { price15: 900, price30: 1600, bundles: [{ sessions: 3, price: 2500 }] };
  const doctor = async () => { const t = await single(); await q("update psychologists set designation = 'Psychiatrist' where id = $1", [t]); good(await http(staff, 'PUT', `/admin/psychologists/${t}/psychiatry-pricing`, DOCTOR), 'first'); return t; };
  const NEW = { price15: 1000, price30: 1800, bundles: [{ sessions: 6, price: 5000 }] };
  const forDoctor = async (t) => good(await http(hr, 'PUT', `/admin/psychologists/${t}/psychiatry-pricing`, NEW), 'HR').price_suggestions[0];
  const names = async (t) => (await q('select name from packages where psychologist_id = $1 and is_active order by name', [t])).map((p) => p.name).join(', ');

  const LIST = [
    ['every way, then approved', 'individual 1500, package_3 4200, package_4 5000 and 1500; individual 1800, package_3 4500, package_6 8000 and 1800; 4 approved', async () => {
      const t = await single(); const three = await add(t, 'package_3', 3, 4200); await add(t, 'package_4', 4, 5000);
      const list = await suggest(t, { first_name: 'Changed', price: 1800, deletePackages: true, packages: [{ id: await planOf(t, 'individual'), name: 'Single Session', sessions: 1, price: 1500 }, { id: three, name: 'package_3', sessions: 3, price: 4500, validity_days: 90 }, { name: '6 sessions', sessions: 6, price: 8000 }] });
      const before = `${await plans(t)} and ${await own(t)}`;
      const [{ name, days }] = await q('select t.first_name as name, p.validity_days as days from psychologists t, packages p where t.id = $1 and p.id = $2', [t, three]);
      if (name !== 'Changed' || days !== 90) return `the rest was not saved: ${name} ${days}`;
      for (const s of list) good(await decide('approve', s.id), s.kind);
      return `${before}; ${await plans(t)} and ${await own(t)}; ${await statuses(t)}`;
    }],
    ['ordered before the approval', 'booked 1500, booked 1800', async () => {
      const w = { payments: [], t: await single(), who: await person('Ravi') };
      const packageId = await planOf(w.t, 'individual');
      const kind = (amount) => ({ booked: 'session', type: 'individual', body: async () => ({ data: { packageId, amount, sessionType: 'Individual Session' } }) });
      const [s] = await suggest(w.t, { price: 1800 });
      const first = await place(w, kind(1500), '09:00:00');
      good(await decide('approve', s.id), 'approve');
      await pay(first); good(await browser(first), 'the first');
      const next = await place(w, kind(1800), '13:00:00'); await pay(next); good(await browser(next), 'the next');
      return (await q('select status, price::float as price from sessions where client_id = $1 order by scheduled_time', [w.who.client])).map((x) => `${x.status} ${x.price}`).join(', ');
    }],
    ['a therapist that HR adds', 'none, individual 0; refused refused; 1500, individual 1500; 200', async () => {
      const who = await person('Meera');
      const made = good(await http(hr, 'POST', '/admin/psychologists', { first_name: 'New', last_name: 'Sample', email: `s${Date.now()}@example.test`, phone: '+12025550100', price: 1500 }), 'add');
      const t = made.psychologist.id;
      await q('update psychologists set shown_on_site = true, is_active = true where id = $1', [t]);
      await q('delete from availability where psychologist_id = $1', [t]);
      await insert('availability', { psychologist_id: t, date: DAY, time_slots: JSON.stringify(['10:00 AM', '11:00 AM', '12:00 PM']) });
      const order = (amount, packageId = 'individual') => http(who.user, 'POST', '/payment/create-order', { psychologistId: t, scheduledDate: DAY, scheduledTime: '11:00:00', clientName: who.first, clientEmail: who.email, clientPhone: '+12025550100', clientTimeZone: 'Asia/Kolkata', packageId, sessionType: 'Individual Session', amount });
      const before = `${await own(t) ?? 'none'}, ${await plans(t)}`;
      const tried = [await order(1500), await order(1500, await planOf(t, 'individual'))].map((r) => (r.status === 400 ? 'refused' : said(r))).join(' ');
      good(await decide('approve', made.price_suggestions[0].id), 'approve');
      return `${before}; ${tried}; ${await own(t)}, ${await plans(t)}; ${(await order(1500)).status}`;
    }],
    ['two approvals at once, twelve times', 'right', () => many(12, async () => {
      const t = await single();
      const [s] = await suggest(t, { packages: [{ name: '6 sessions', sessions: 6, price: 8000 }] });
      const rs = (await Promise.all([decide('approve', s.id), decide('approve', s.id)])).map(said).sort().join(', ');
      const now = await plans(t);
      return [rs === '200, 409 SUGGESTION_DECIDED' && now === 'individual 1500, package_6 8000', `${rs}: ${now}`];
    })],
    ['approve and refuse at once, twelve times', 'right', () => many(12, async (i) => {
      const t = await single();
      const [s] = await suggest(t, { price: 1800 });
      const both = i % 2 ? ['approve', 'refuse'] : ['refuse', 'approve'];
      const rs = await Promise.all(both.map((what) => decide(what, s.id)));
      const won = both[rs.findIndex((r) => r.status === 200)];
      const now = `${await own(t)}, ${await plans(t)}, ${await statuses(t)}`;
      const want = won === 'approve' ? '1800, individual 1800, 1 approved' : '1500, individual 1500, 1 refused';
      return [rs.map(said).sort().join() === '200,409 SUGGESTION_DECIDED' && now === want, `${won}: ${now}`];
    })],
    ['Admin changes the price in the same moment, each first six times', 'right', () => many(12, async (i) => {
      const t = await single();
      const [s] = await suggest(t, { price: 1800 });
      const calls = [() => decide('approve', s.id), () => put(staff, t, { price: 1700 })];
      const rs = await inOrder(t, i % 2 ? calls : calls.reverse());
      const now = `${rs.map(said).join('/')}: ${await own(t)}, ${await plans(t)}, ${await statuses(t)}`;
      return [now === (i % 2
        ? '200/409 PRICE_CHANGED: 1800, individual 1800, 1 approved' // the approval first: Admin is told, and nothing of that save counts
        : '200/409 PRICE_CHANGED: 1700, individual 1700, 1 open'), `${i % 2 ? 'approval' : 'change'} first ${now}`];
    })],
    ['the therapist’s price and its plan, both suggested', '1500>1800: 1800 1800, 1800>1700 open; 1700: 1800 1700 | 1800 1800 after a refusal | plan first: 1500 1700, follows none; 1800 1700 | outdated before: 1800 1800, 409 PRICE_CHANGED', async () => {
      const both = async () => {
        const t = await single(); const plan = await planOf(t, 'individual');
        const list = await suggest(t, { price: 1800, packages: [{ id: plan, name: 'Single Session', sessions: 1, price: 1700 }] });
        return { t, own: list.find((s) => s.kind === 'therapist_price'), plan: list.find((s) => s.kind === 'plan_price') };
      };
      const prices = async (t) => `${await own(t)} ${(await plans(t)).split(' ')[1]}`;
      const open = async (t) => good(await http(hr, 'GET', `/admin/price-suggestions?therapist=${t}`), 'list').suggestions;
      const a = await both();
      good(await decide('approve', a.own.id), 'the therapist’s');
      const [left] = await open(a.t);
      const first = `${a.own.also_changes.map((p) => `${p.old}>${p.new}`).join()}: ${await prices(a.t)}, ${left.old_price}>${left.new_price} ${left.outdated ? 'OUTDATED' : left.status}`;
      good(await decide('approve', a.plan.id), 'the plan’s');
      const b = await both();
      good(await decide('approve', b.own.id), 'the therapist’s'); good(await decide('refuse', b.plan.id), 'refused');
      const c2 = await both();
      good(await decide('approve', c2.plan.id), 'the plan’s');
      const between = `${await prices(c2.t)}, follows ${(await open(c2.t))[0].also_changes.length || 'none'}`;
      good(await decide('approve', c2.own.id), 'the therapist’s');
      const d = await both(); // its plan's price changed before, and then follows from ₹0 as well
      await q("update packages set price = 0 where psychologist_id = $1", [d.t]);
      good(await decide('approve', d.own.id), 'the therapist’s');
      const outdated = `${await prices(d.t)}, ${said(await decide('approve', d.plan.id))}`;
      return `${first}; 1700: ${await prices(a.t)} | ${await prices(b.t)} after a refusal | plan first: ${between}; ${await prices(c2.t)} | outdated before: ${outdated}`;
    }],
    ['both suggested at the same price', '2 approved by one person in one step, 1500>1800, 1800 1800; later 2000 2000, 0 open, 409 SUGGESTION_DECIDED, 2000 2000 | 2 sessions: 1 approved, 1 open, 1800>1800 of 2', async () => {
      const both = async (sessions) => {
        const t = await single();
        const [plan] = await suggest(t, { packages: [{ id: await planOf(t, 'individual'), name: 'Single Session', sessions, price: 1800 }] });
        const [mine] = await suggest(t, { price: 1800 });
        good(await decide('approve', mine.id), 'the therapist’s');
        return { t, plan };
      };
      const prices = async (t) => `${await own(t)} ${(await plans(t)).split(' ')[1]}`;
      const read = async (t, status) => good(await http(hr, 'GET', `/admin/price-suggestions?therapist=${t}&status=${status}`), 'list').suggestions;
      const a = await both(1);
      const [one] = await q('select count(distinct (decided_by, decided_at))::int as n, bool_and(decided_by = $2) as mine from price_suggestions where psychologist_id = $1', [a.t, staff.id]);
      const shown = (await read(a.t, 'decided')).find((s) => s.id === a.plan.id);
      const first = `${await statuses(a.t)} by ${one.n === 1 && one.mine ? 'one person in one step' : 'OTHERS'}, ${shown?.old_price}>${shown?.new_price}, ${await prices(a.t)}`;
      good(await put(staff, a.t, { price: 2000 }), 'Admin');
      const later = `${await prices(a.t)}, ${(await read(a.t, 'open')).length} open, ${said(await decide('approve', a.plan.id))}, ${await prices(a.t)}`;
      const b = await both(2);
      const [left] = await read(b.t, 'open');
      return `${first}; later ${later} | 2 sessions: ${await statuses(b.t)}, ${left?.old_price}>${left?.new_price} of ${left?.new_sessions}`;
    }],
    ['a plan at the old price beside the new one', 'its own first: follows Single Session; Added 1500, Set 1500, Single Session 1800 | the therapist’s first: Added 1500, Set 1500, Single Session 1800 | suggested before: follows Added, Single Session', async () => {
      const names_ = async (t) => (await q('select name, price::float as price from packages where psychologist_id = $1 order by name', [t])).map((p) => `${p.name} ${p.price}`).join(', ');
      const ADDED = { name: 'Added', package_type: 'individual', sessions: 1, price: 1500 };
      const both = async () => {
        const t = await single(); const set = await add(t, 'individual', 1, 1200); await q("update packages set name = 'Set' where id = $1", [set]);
        const list = await suggest(t, { price: 1800, packages: [{ id: set, price: 1500 }, ADDED] });
        return { t, own: list.find((s) => s.kind === 'therapist_price').id, plans: list.filter((s) => s.kind !== 'therapist_price').map((s) => s.id) };
      };
      const follows = async (t) => (await q("select id from price_suggestions where psychologist_id = $1 and status = 'open' and kind = 'therapist_price'", [t])).length && good(await http(hr, 'GET', `/admin/price-suggestions?therapist=${t}`), 'list').suggestions.find((s) => s.kind === 'therapist_price').also_changes.map((p) => p.name).sort().join(', ');
      const a = await both();
      for (const id of a.plans) good(await decide('approve', id), 'a plan');
      const before = await follows(a.t);
      good(await decide('approve', a.own), 'the therapist’s');
      const b = await both();
      for (const id of [b.own, ...b.plans]) good(await decide('approve', id), 'each');
      const d = await single(); const [first] = await suggest(d, { packages: [ADDED] });
      await suggest(d, { price: 1800 }); good(await decide('approve', first.id), 'the earlier one');
      return `its own first: follows ${before}; ${await names_(a.t)} | the therapist’s first: ${await names_(b.t)} | suggested before: follows ${await follows(d)}`;
    }],
    ['HR sends only what changed', 'validity_days 45 at once; price 4500; session_count 5, package_type package_5; nothing else', async () => {
      const t = await single(); const id = await add(t, 'package_3', 3, 4200);
      const all = async () => new Map((await q('select * from packages where psychologist_id = $1', [t])).map((p) => [p.id, p]));
      const out = []; let more = 'nothing else';
      for (const [sent, waits] of [[{ validity_days: 45 }, 0], [{ price: 4500 }, 1], [{ sessions: 5 }, 1]]) {
        const before = await all();
        const list = await suggest(t, { packages: [{ id, ...sent }] });
        if (list.length !== waits) more = `${list.length} suggestions for ${JSON.stringify(sent)}`;
        if (waits && JSON.stringify([...await all()].map(([, p]) => [p.price, p.session_count, p.package_type])) !== JSON.stringify([...before].map(([, p]) => [p.price, p.session_count, p.package_type]))) more = 'COUNTED AT ONCE';
        for (const s of list) good(await decide('approve', s.id), 'approve');
        for (const [other, now] of await all()) {
          const changed = Object.keys(now).filter((k) => k !== 'updated_at' && JSON.stringify(now[k]) !== JSON.stringify(before.get(other)[k]));
          if (other !== id && changed.length) more = `another plan: ${changed}`;
          if (other === id) out.push(changed.map((k) => `${k} ${Number(now[k]) || now[k]}`).sort().reverse().join(', '));
        }
      }
      return `${out[0]} at once; ${out.slice(1).join('; ')}; ${more}`;
    }],
    ['which plans follow', 'Old, Zero moved; the same as said', async () => {
      const t = await single();
      const row = (name, price, more = {}) => insert('packages', { id: uuid(), psychologist_id: t, name, package_type: 'individual', session_count: 1, price, ...more });
      await row('Zero', 0); await row('Other', 1200); await row('For a couple', 1500); await row('Off', 1500, { is_active: false }); await row('Two', 1500, { session_count: 2 }); await row('Pair', 1500, { package_type: 'couple' });
      await q("update packages set name = 'Old' where psychologist_id = $1 and name = 'Single Session'", [t]);
      const all = () => q('select id, name, price::float as price from packages where psychologist_id = $1 order by name', [t]);
      const before = await all();
      const [s] = await suggest(t, { price: 1800 });
      good(await decide('approve', s.id), 'approve');
      const after = await all();
      const moved = after.filter((p, i) => p.price !== before[i].price);
      const asSaid = JSON.stringify(s.also_changes.map((p) => [p.id, p.new]).sort()) === JSON.stringify(moved.map((p) => [p.id, p.price]).sort());
      return `${moved.map((p) => p.name).join(', ')} moved; ${asSaid ? 'the same as said' : JSON.stringify(s.also_changes)}`;
    }],
    ['Admin changes the plan just before the approval, six times', 'right', () => many(6, async () => {
      const t = await single(); const plan = await planOf(t, 'individual');
      const list = await suggest(t, { price: 1800, packages: [{ id: plan, name: 'Single Session', sessions: 1, price: 1700 }] });
      const of = (kind) => list.find((s) => s.kind === kind).id;
      const rs = await inOrder(t, [() => put(staff, t, { packages: [{ id: plan, name: 'Single Session', sessions: 1, price: 1650 }] }), () => decide('approve', of('therapist_price'))]);
      const now = `${rs.map(said).join('/')}, ${said(await decide('approve', of('plan_price')))}: ${await own(t)}, ${await plans(t)}`;
      return [now === '200/200, 409 PRICE_CHANGED: 1800, individual 1650', now];
    })],
    ['six suggestions at once, six times', 'right', () => many(6, async () => {
      const t = await single();
      const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => put(hr, t, { price: 1600 + n * 10 })));
      const chain = await q('select count(distinct replaces)::int as n from price_suggestions where psychologist_id = $1', [t]);
      const now = `${rs.map((r) => r.status).join()} ${await statuses(t)}, ${chain[0].n} named, ${await own(t)}`;
      return [now === '200,200,200,200,200,200 1 open, 5 replaced, 5 named, 1500', now];
    })],
    ['changed since; sent again; a plan and a therapist gone', '409 PRICE_CHANGED outdated 1600; 200; approved, none new; 409 PLAN_GONE; 200, 0 left', async () => {
      const t = await single(); const three = await add(t, 'package_3', 3, 4200);
      const [s] = await suggest(t, { price: 1800 });
      good(await put(staff, t, { price: 1600 }), 'Admin');
      const late = await decide('approve', s.id);
      const shown = good(await http(hr, 'GET', `/admin/price-suggestions?therapist=${t}`), 'list').suggestions[0];
      const first = `${said(late)}${shown.outdated ? ' outdated' : ''} ${await own(t)}`;
      const refused = said(await decide('refuse', s.id));
      const [again] = await suggest(t, { price: 1800 });
      good(await decide('approve', again.id), 'again');
      const none = (await suggest(t, { price: 1800 })).length;
      const [p] = await suggest(t, { packages: [{ id: three, name: 'package_3', sessions: 3, price: 4500 }] });
      good(await put(staff, t, { deletePackages: true, packages: [{ id: await planOf(t, 'individual') }] }), 'deleted');
      const gone = said(await decide('approve', p.id));
      const deleted = said(await http(staff, 'DELETE', `/admin/psychologists/${t}`, {}));
      const [{ n }] = await q('select count(*)::int as n from price_suggestions where psychologist_id = $1', [t]);
      return `${first}; ${refused}; approved, ${none || 'none'} new; ${gone}; ${deleted}, ${n} left`;
    }],
    ['psychiatry: as after Admin’s own save', 'the same; unchanged until then; Approved. The new price counts from now on. 1 plan was switched off. 1', async () => {
      const rows = async (t) => JSON.stringify([await q('select psychiatrist_15min_price::float as a, psychiatrist_30min_price::float as b, individual_session_price::float as c from psychologists where id = $1', [t]), await q('select package_type, session_count, price::float as price, name, description, is_active, validity_days from packages where psychologist_id = $1 order by package_type', [t])]);
      const [mine, theirs] = [await doctor(), await doctor()];
      const before = await rows(theirs);
      good(await http(staff, 'PUT', `/admin/psychologists/${mine}/psychiatry-pricing`, NEW), 'Admin');
      const s = await forDoctor(theirs);
      const kept = before === await rows(theirs);
      const done = await decide('approve', s.id, { switches_off: s.switches_off.map((p) => p.id) });
      const [a, b] = [await rows(mine), await rows(theirs)];
      return `${a === b ? 'the same' : `${a} and ${b}`}; ${kept ? 'unchanged until then' : 'CHANGED'}; ${done.body.message} ${done.body.data?.switched_off}`;
    }],
    ['a plan added after Admin looked', '1 seen; 409 PLANS_CHANGED, 409 PLANS_CHANGED, 409 PLANS_CHANGED: nothing changed, 1 open; then Single Session 1500 of 1, 3 × 15-min consultations 2500 of 3; 200, 2 off: 15-min consultation, 30-min consultation, 6 × 15-min consultations', async () => {
      const t = await doctor();
      const s = await forDoctor(t);
      const seen = s.switches_off.map((p) => p.id);
      await q("update packages set is_active = true where psychologist_id = $1 and package_type = 'individual'", [t]);
      const before = `${await own(t)} ${await plans(t)}`;
      const rs = [await decide('approve', s.id, { switches_off: seen }), await decide('approve', s.id), await decide('approve', s.id, { switches_off: [...seen, uuid()] })];
      const same = before === `${await own(t)} ${await plans(t)}` ? 'nothing changed' : 'CHANGED';
      const open = await statuses(t);
      const [now] = good(await http(staff, 'GET', `/admin/price-suggestions?therapist=${t}`), 'list').suggestions;
      const done = await decide('approve', s.id, { switches_off: now.switches_off.map((p) => p.id).reverse() });
      return `${seen.length} seen; ${rs.map(said).join(', ')}: ${same}, ${open}; then ${now.switches_off.map((p) => `${p.name} ${p.price} of ${p.sessions}`).join(', ')}; ${done.status}, ${done.body.data?.switched_off} off: ${await names(t)}`;
    }],
    ['a plan added, and one switched on, in the middle of the approval', '200, 1 off: 15-min consultation, 30-min consultation, 6 × 15-min consultations, Added, Single Session', async () => {
      const t = await doctor();
      const s = await forDoctor(t);
      // The approval stops at its first write of a plan, after its look at which plans it switches off.
      await q('create function public.proof_waits() returns trigger language plpgsql as $f$ begin perform pg_advisory_xact_lock(9653); return new; end $f$');
      await q("create trigger proof_waits before update on public.packages for each row when (old.package_type = 'psychiatry_15') execute function public.proof_waits()");
      const other = new Client({ connectionString: databaseUrl }); // q has one connection, and this one waits
      await other.connect();
      let calls;
      try {
        await holder.query('begin');
        await holder.query('select pg_advisory_xact_lock(9653)');
        calls = [decide('approve', s.id, { switches_off: s.switches_off.map((p) => p.id) })];
        await waiting(1);
        await insert('packages', { id: uuid(), psychologist_id: t, name: 'Added', package_type: 'package_4', session_count: 4, price: 5000 });
        calls.push(other.query("update packages set is_active = true where psychologist_id = $1 and package_type = 'individual'", [t])); // waits for the approval
        await waiting(2);
      } finally { await holder.query('commit'); await Promise.allSettled(calls || []); await other.end(); await q('drop function public.proof_waits() cascade'); }
      const [done] = await Promise.all(calls);
      return `${done.status}, ${done.body.data?.switched_off} off: ${await names(t)}`;
    }],
    ['the old system leads', '500 SUGGESTION_NOT_SAVED, 500 DECISION_NOT_SAVED, 500 DECISION_NOT_SAVED: 1500, individual 1500, 1 open', async () => {
      const t = await single();
      const [s] = await suggest(t, { price: 1800 });
      await q(`create function public.proof_refuses() returns trigger language plpgsql as $f$ begin raise exception 'the old system leads' using errcode = '25006'; end $f$`);
      await q('create trigger copy_refuses_writes before insert or update or delete or truncate on public.psychologists for each statement execute function public.proof_refuses()'); // as 0077
      let rs;
      try { rs = [await put(hr, t, { price: 1900 }), await decide('approve', s.id), await decide('refuse', s.id)]; } finally { await q('drop function public.proof_refuses() cascade'); }
      return `${rs.map(said).join(', ')}: ${await own(t)}, ${await plans(t)}, ${await statuses(t)}`;
    }],
    ['the doors are shut', '503 NOT_SAVED, 503 NOT_SAVED, 200: 1500, 1 open; then 200', async () => {
      const t = await single();
      const [s] = await suggest(t, { price: 1800 });
      let rs;
      await q("insert into switch_doors (bookings, jobs) values ('shut', 'shut')");
      try {
        await sleep(5000); // both programs ask every 2 seconds
        rs = [await put(hr, t, { price: 1900 }), await decide('approve', s.id), await http(hr, 'GET', '/admin/price-suggestions')];
      } finally { await q('delete from switch_doors'); }
      const during = `${rs.map(said).join(', ')}: ${await own(t)}, ${await statuses(t)}`;
      await sleep(5000);
      return `${during}; then ${said(await decide('approve', s.id))}`;
    }],
    ['without 0096, then the file twice', '503 DATABASE_UPDATE_NEEDED, 503 DATABASE_UPDATE_NEEDED, 200: 1500, 90 days, Admin 200; 200, service_role, 6 functions as their caller, table: service_role', async () => {
      const t = await single(); const three = await add(t, 'package_3', 3, 4200);
      const reload = async (want) => { await q("notify pgrst, 'reload schema'"); for (let i = 0; i < 60; i += 1) { if ((await http(hr, 'GET', '/admin/price-suggestions')).status === want) return; await sleep(250); } throw new Error(`PostgREST never answered ${want}`); };
      await q('drop function price_suggestions_now(uuid[]), decide_price_suggestion(uuid, boolean, uuid, uuid[]), suggest_prices(uuid, uuid, jsonb, jsonb), plans_it_switches_off(uuid, text, jsonb), plans_that_follow(uuid, numeric), price_now(uuid, text, uuid, jsonb)');
      await q('drop table price_suggestions');
      // 0097 comes after 0096, so it is not there either.
      await q('drop function save_and_remove_plans(uuid, jsonb, jsonb, uuid[]), take_plans_away(uuid, uuid[]), plans_with_own_price(uuid, numeric)');
      await q(fs.readFileSync(path.join(__dirname, '../../supabase/migrations/0094_price_and_plans_together.sql'), 'utf8'));
      await reload(503);
      const days = [{ id: three, name: 'package_3', sessions: 3, price: 4200, validity_days: 90 }];
      const rs = [await put(hr, t, { price: 1800, packages: days }), await http(hr, 'POST', '/admin/psychologists', { first_name: 'No', email: `no${Date.now()}@example.test`, price: 1500 }), await put(hr, t, { price: 1500, packages: days })];
      const [{ d }] = await q('select validity_days as d from packages where id = $1', [three]);
      const without = `${rs.map(said).join(', ')}: ${await own(t)}, ${d} days, Admin ${said(await put(staff, t, { price: 1600 }))}`;
      // As a release does it: where service_role may not pass by row security (AWS), the runner ends by giving it a
      // policy on the new table. The file run by hand alone leaves the table shut for koott-b there.
      const release = async () => {
        await q("delete from schema_migrations where file_name like '0096%' or file_name like '0097%'");
        if ((await migrate.run({ argv: [], connectionString: databaseUrl, source: { KOOTT_ENV: 'local' }, out: () => {} })) !== 0) throw new Error('the runner did not finish');
      };
      await release();
      await q('grant execute on function public.decide_price_suggestion(uuid, boolean, uuid, uuid[]) to public, anon, authenticated');
      await release();
      await reload(200);
      const now = said(await put(hr, t, { price: 1900 }));
      const NAMES = "array['price_now', 'suggest_prices', 'decide_price_suggestion', 'price_suggestions_now', 'plans_it_switches_off', 'plans_that_follow']";
      const may = await q(`select distinct r.rolname as r from pg_proc p, pg_roles r where p.proname = any(${NAMES}) and r.rolname in ('anon', 'authenticated', 'service_role') and has_function_privilege(r.oid, p.oid, 'execute')`);
      const [f] = await q(`select count(*)::int as n, bool_or(prosecdef) as owner from pg_proc where proname = any(${NAMES})`);
      const table = await q("select rolname as r from pg_roles where rolname in ('anon', 'authenticated', 'service_role') and has_table_privilege(oid, 'public.price_suggestions', 'select, insert, update, delete')");
      for (const role of ['anon', 'authenticated']) {
        let let_in = true;
        try { superuser(`set role ${role}; select public.decide_price_suggestion('${uuid()}', true, '${uuid()}');`); } catch { let_in = false; }
        if (let_in) return `${role} LET IN`;
      }
      return `${without}; ${now}, ${may.map((x) => x.r).join('+')}, ${f.n} functions as their ${f.owner ? 'OWNER' : 'caller'}, table: ${table.map((x) => x.r).join('+')}`;
    }],
  ];
  return {
    'plans: HR suggests a price, Admin approves it': Object.assign(async () => {
      await start();
      await insert('users', { id: hr.id, email: 'hr@example.invalid', password_hash: 'x', role: 'hr' });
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
