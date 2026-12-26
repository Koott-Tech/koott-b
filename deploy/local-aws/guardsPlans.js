/**
 * Story 5.8: a therapist's plans when staff save the therapist (utils/therapistPlans.js), and the list of wrong
 * plans (scripts/list-wrong-plans.js). Part of guardsOrders.js ("plans: ..."): two whole APIs over HTTP.
 *
 * WHAT MUST COME OUT was written down before the first run:
 *   a therapist added without a price, then ₹1,800, then a couple's plan   individual 1800, couple 2600
 *   a therapist added with plans, one of which the database cannot store     the others are saved, that one is named
 *   one session paid at ₹1,500, one ordered at ₹1,500 and paid after the price is ₹1,800
 *                                                                          both stay ₹1,500; the next costs ₹1,800
 *   six people give one therapist six prices at once, twelve times         the plan has the therapist's price, always
 *   a plan that the database cannot store, in a save with a price            nothing of that save is stored
 *   the plan sent back at the old price, beside a new one                    it follows; typed at another, it is that
 *   a plan at the old price, added in the save that changes the price         it stays; the one sent back unchanged follows
 *   only what changed is sent, one thing at a time                           nothing else of that plan or of any other
 *   a plan stored without a type                                            gets the one staff say; a stranger's plan stays
 *   the connection is cut after the database has committed the save          it is saved, and staff read that it
 *                                                                          is not certain, never "Nothing was saved"
 *   who may call the function in the database                               only the server's role; anon and a
 *                                                                          signed-in one are refused; the file runs again
 *   the list, from the database's owner, on rows of every kind             each wrong one, by its own reason
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

exports.cases = (c) => {
  const { q, therapist, person, staff, DAY, start, http, good, place, pay, browser, notice, ofType, databaseUrl, superuser } = c;
  const put = (t, body) => http(staff, 'PUT', `/admin/psychologists/${t}`, body);
  const plans = async (t) => (await q('select package_type, price::float as price from packages where psychologist_id = $1 order by created_at, id', [t])).map((p) => `${p.package_type} ${p.price}`).join(', ');
  const list = () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/list-wrong-plans.js')], { env: { PATH: process.env.PATH, HOME: process.env.HOME, KOOTT_ENV: 'local', DATABASE_URL: databaseUrl, DOTENV_CONFIG_PATH: '/nonexistent' }, encoding: 'utf8' });
    return { code: r.status, lines: r.stdout.split('\n'), err: r.stderr };
  };

  const codeOf = (r) => r.body?.code ?? r.code;

  const LIST = [
    ['a new therapist, then a price and a couple’s plan', 'individual 1800, couple 2600', async () => {
      const email = `new${Date.now()}@example.test`;
      const { psychologist } = good(await http(staff, 'POST', '/admin/psychologists', { first_name: 'New', last_name: 'Sample', email, phone: '+12025550100' }), 'add');
      good(await put(psychologist.id, { price: 1800, packages: [{ name: 'For two', package_type: 'couple', sessions: 1, price: 2600 }] }), 'save');
      return plans(psychologist.id);
    }],
    ['paid, ordered and next', 'booked 1500, booked 1500, booked 1800; payments 1500 1500 1800', async () => {
      const w = { payments: [], t: await therapist(), who: await person('Ravi') };
      const single = ofType('individual', 1500);
      const first = await place(w, single, '09:00:00'); await pay(first); good(await browser(first), 'the first');
      const [{ package_id: packageId }] = await q('select package_id from sessions where client_id = $1', [w.who.client]);
      const own = (amount) => ({ booked: 'session', type: 'individual', body: async () => ({ data: { packageId, amount, sessionType: 'Individual Session' } }) });
      const second = await place(w, own(1500), '11:00:00');
      good(await put(w.t, { price: 1800 }), 'the price');
      await pay(second); good(await notice(second), 'the second');
      const third = await place(w, own(1800), '13:00:00'); await pay(third); good(await browser(third), 'the third');
      const sessions = await q('select status, price::float as price from sessions where client_id = $1 order by scheduled_time', [w.who.client]);
      const payments = await q('select amount::float as a from payments where client_id = $1 order by created_at', [w.who.client]);
      return `${sessions.map((s) => `${s.status} ${s.price}`).join(', ')}; payments ${payments.map((p) => p.a).join(' ')}`;
    }],
    ['six prices at once, twelve times', 'always the therapist’s', async () => {
      const wrong = []; const said = new Set();
      for (let i = 0; i < 12; i += 1) {
        const t = await therapist();
        good(await put(t, { packages: [{ name: 'Single Session', package_type: 'individual', sessions: 1, price: 1500 }] }), 'the plan');
        const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => put(t, { price: 1600 + n * 10 })));
        answers.forEach((r) => said.add(r.status));
        const [{ own }] = await q('select individual_session_price::float as own from psychologists where id = $1', [t]);
        if (own === 1500 || await plans(t) !== `individual ${own}`) wrong.push(`${own}: ${await plans(t)}`);
      }
      if ([...said].some((s) => ![200, 409].includes(s))) wrong.push(`answers ${[...said].join()}`);
      return wrong.join('; ') || 'always the therapist’s';
    }],
    ['a plan the database cannot store', '500 PLANS_NOT_SAVED: First 1500 1500, 1 plan', async () => {
      const t = await therapist();
      good(await put(t, { first_name: 'First', price: 1500, packages: [{ name: 'Single Session', package_type: 'individual', sessions: 1, price: 1500 }] }), 'the plan');
      const [{ id }] = await q('select id from packages where psychologist_id = $1', [t]);
      const r = await put(t, { first_name: 'Second', price: 1800, packages: [{ id, name: 'Single Session', sessions: 1, price: 1700 }, { name: 'Good', sessions: 2, price: 3000 }, { name: 'Too much', sessions: 99999999999, price: 4200 }] });
      const [p] = await q('select first_name, individual_session_price::float as own from psychologists where id = $1', [t]);
      const all = await q('select price::float as price from packages where psychologist_id = $1', [t]);
      return `${r.status} ${codeOf(r)}: ${p.first_name} ${p.own} ${all[0].price}, ${all.length} plan`;
    }],
    ['sent back at the old price, typed, without a type, deleted, a stranger’s', '1800; 1700; couple; individual 1700, package_3 4200; 409 PLAN_GONE 1700', async () => {
      const t = await therapist(); const other = await therapist();
      const of = async (id) => (await q('select price::float as price, package_type as type, validity_days as days from packages where id = $1', [id]))[0];
      good(await put(t, { price: 1500, packages: [{ name: 'Single Session', package_type: 'individual', sessions: 1, price: 1500 }] }), 'the plan');
      const [{ id }] = await q('select id from packages where psychologist_id = $1', [t]);
      good(await put(t, { price: 1800, packages: [{ id, name: 'Single Session', sessions: 1, price: 1500 }] }), 'sent back'); const back = (await of(id)).price;
      good(await put(t, { price: 1900, packages: [{ id, price: 1700 }] }), 'typed'); const typed = (await of(id)).price;
      const [{ id: none }] = await q("insert into packages (psychologist_id, session_count, price, name) values ($1, 1, 2500, 'For two') returning id", [t]);
      good(await put(t, { packages: [{ id: none, name: 'For two', package_type: 'couple', sessions: 1, price: 2500 }] }), 'the type'); const type = (await of(none)).type;
      good(await put(t, { deletePackages: true, packages: [{ id, name: 'Single Session', sessions: 1, price: 1700 }, { name: 'Three', sessions: 3, price: 4200, validity_days: 90 }] }), 'one deleted');
      const left = await plans(t);
      const r = await put(other, { packages: [{ id, name: 'x', sessions: 1, price: 10 }] });
      return `${back}; ${typed}; ${type}; ${left}; ${r.status} ${codeOf(r)} ${(await of(id)).price}`;
    }],
    ['a new therapist with plans, one of them impossible', '201; 3 sessions package_3 3 4200 90, Single Session individual 1 1500 null; Not saved: “Too big”. Please add this plan again.', async () => {
      const r = await http(staff, 'POST', '/admin/psychologists', { first_name: 'New', last_name: 'Sample', email: `p${Date.now()}@example.test`, phone: '+12025550100', price: 1500, packages: [{ name: 'Too big', sessions: 99999999999, price: 2000 }, { name: '3 sessions', sessions: 3, price: 4200, validity_days: 90 }] });
      const rows = await q('select name, package_type, session_count, price::float as price, validity_days from packages where psychologist_id = $1 order by name', [r.body.data.psychologist.id]);
      return `${r.status}; ${rows.map((p) => Object.values(p).map(String).join(' ')).join(', ')}; ${r.body.message.replace('Psychologist created successfully. ', '')}`;
    }],
    ['added at the old price beside a new price', 'Added 1500, Single Session 1800; Saved. The plan for a single session now costs ₹1,800 too.', async () => {
      const t = await therapist();
      good(await put(t, { packages: [{ name: 'Single Session', package_type: 'individual', sessions: 1, price: 1500 }] }), 'the plan');
      const [{ id }] = await q('select id from packages where psychologist_id = $1', [t]);
      const r = await put(t, { price: 1800, packages: [{ id, name: 'Single Session', sessions: 1, price: 1500 }, { name: 'Added', package_type: 'individual', sessions: 1, price: 1500 }] });
      return `${(await q('select name, price::float as price from packages where psychologist_id = $1 order by name', [t])).map((p) => `${p.name} ${p.price}`).join(', ')}; ${r.body.message}`;
    }],
    ['only what changed is sent', 'price: price; sessions: package_type session_count; validity_days: validity_days; no other plan', async () => {
      const t = await therapist();
      const rows = [['Three', 'package_3', 3, 4200, 90], ['Old one', 'individual', 3, 4100, null], ['No type', null, 2, 3000, 30], ['Two of you', 'couple_package_3', 3, 6900, 60]];
      for (const r of rows) await q('insert into packages (psychologist_id, name, package_type, session_count, price, validity_days, description) values ($1, $2, $3, $4, $5, $6, $7)', [t, ...r, 'About it']);
      const all = async () => new Map((await q('select * from packages where psychologist_id = $1', [t])).map((p) => [p.id, p]));
      const said = new Map(); const others = new Set();
      for (const [id, plan] of await all()) {
        for (const sent of [{ price: 4500 }, { sessions: 5 }, { validity_days: 45 }]) {
          const before = await all();
          good(await put(t, { packages: [{ id, ...sent }] }), plan.name);
          const key = Object.keys(sent)[0];
          for (const [other, now] of await all()) {
            const changed = Object.keys(now).filter((k) => k !== 'updated_at' && JSON.stringify(now[k]) !== JSON.stringify(before.get(other)[k]));
            if (other !== id && JSON.stringify(now) !== JSON.stringify(before.get(other))) others.add(now.name);
            if (other === id && plan.name === 'Three') said.set(key, changed.sort().join(' '));
            if (other === id && key !== 'sessions' && changed.join() !== key) others.add(`${plan.name} ${key}: ${changed.join()}`);
            if (other === id && key === 'sessions' && (changed.some((k) => !['package_type', 'session_count'].includes(k)) || now.session_count !== 5)) others.add(`${plan.name} ${key}: ${changed.join()}`);
          }
        }
      }
      return `${[...said].map(([k, v]) => `${k}: ${v}`).join('; ')}; ${[...others].join(', ') || 'no other plan'}`;
    }],
    ['cut after it was committed', 'cut 1: 500 PLANS_NOT_CERTAIN, 1800', async () => {
      const t = await therapist();
      // A commit waits here for a second server that does not exist: it is written, and nobody has been told.
      superuser("alter system set synchronous_standby_names = 'nobody'; select pg_reload_conf();");
      // Only the save is cut, known by its lock on the therapist: koott-b commits other things at any moment.
      let cut = 0; let answer;
      try {
        const asked = put(t, { price: 1800, first_name: 'Changed' });
        for (let i = 0; i < 100 && !cut; i += 1) {
          await new Promise((r) => { setTimeout(r, 50); });
          cut = Number(superuser("select count(pg_terminate_backend(pid)) from pg_stat_activity a where usename = 'authenticator' and wait_event = 'SyncRep' and exists (select 1 from pg_locks l where l.pid = a.pid and l.relation = 'public.psychologists'::regclass and l.mode = 'RowExclusiveLock')"));
        }
        answer = await asked;
      } finally { superuser('alter system reset synchronous_standby_names; select pg_reload_conf();'); }
      const [{ own }] = await q('select individual_session_price::float as own from psychologists where id = $1', [t]);
      return `cut ${cut}: ${answer.status} ${codeOf(answer)}, ${own}`;
    }],
    ['0094 and 0097 run twice more, and who may call it', 'service_role; anon refused, authenticated refused, 1500; one function, as its caller, path search_path=public', async () => {
      // One after the other: 0094 alone would bring back the rules from before 0097.
      const file = ['0094_price_and_plans_together', '0097_bought_plans_stay'].map((name) => fs.readFileSync(path.join(__dirname, `../../supabase/migrations/${name}.sql`), 'utf8')).join('\n');
      // 0046 already keeps new functions closed. Opened here by hand, so that the file's own line is tried too.
      await q('grant execute on function public.save_therapist_plans(uuid, jsonb, jsonb, uuid[]) to public, anon, authenticated');
      for (let i = 0; i < 2; i += 1) await q(file);
      const may = (await q("select string_agg(rolname, ', ') as may from pg_roles where rolname = any(array['anon', 'authenticated', 'service_role']) and has_function_privilege(oid, 'public.save_therapist_plans(uuid, jsonb, jsonb, uuid[])', 'execute')"))[0].may;
      // And really called, as each of them.
      const t = await therapist(); const said = [];
      for (const role of ['anon', 'authenticated']) {
        try { superuser(`set role ${role}; select public.save_therapist_plans('${t}', '{"from":1500,"to":1}', null, null);`); said.push(`${role} LET IN`); } catch (e) { said.push(`${role} ${/permission denied for function save_therapist_plans/.test(e.message) ? 'refused' : e.message}`); }
      }
      const [{ own }] = await q('select individual_session_price::float as own from psychologists where id = $1', [t]);
      const [f] = await q("select count(*)::int as n, bool_or(prosecdef) as owner, string_agg(array_to_string(proconfig, ' '), '') as set, bool_or(coalesce(proacl::text, '=X/') ~ '[{,]=X/') as everybody from pg_proc where proname = 'save_therapist_plans'");
      return `${may}; ${said.join(', ')}, ${own}; ${f.n === 1 ? 'one function' : `${f.n} functions`}, as its ${f.owner ? 'OWNER' : 'caller'}, path ${f.set.split(' lock_timeout')[0]}${f.everybody ? ', EVERYBODY may' : ''}`;
    }],
    ['the list of wrong plans', '1: ₹0; a couple’s by its name; a couple’s by a session; one person’s; another price; no price of their own; right ones not named; nothing written', async () => {
      const t = await therapist(); const free = await therapist(); const who = await person('Meera');
      await q('update psychologists set individual_session_price = null where id = $1', [free]);
      const add = async (type, price, name = 'Plan', of = t) => (await q('insert into packages (psychologist_id, package_type, price, name) values ($1, $2, $3, $4) returning id', [of, type, price, name]))[0].id;
      const ids = { zero: await add('individual', 0), named: await add('individual', 1500, 'Couple Session'), booked: await add('individual', 1500), one: await add('couple', 2500, 'Individual session'), other: await add('individual', 1200), none: await add('individual', 1500, 'Plan', free) };
      const right = [await add('individual', 1500), await add('couple', 2500, 'For two')];
      const off = await add('individual', 0); await q('update packages set is_active = false where id = $1', [off]);
      await q("insert into sessions (client_id, psychologist_id, package_id, session_type, status, scheduled_date, scheduled_time, price) values ($1, $2, $3, 'couple', 'cancelled', $4, '10:00', 0)", [who.client, t, ids.booked, DAY]);
      const all = () => q("select md5(string_agg(p::text, '|' order by id)) as sum from packages p");
      const before = JSON.stringify(await all());
      const { code, lines, err } = list();
      const says = (key, text) => lines.some((l) => l.startsWith(`plan ${ids[key]},`) && l.includes(text));
      const seen = [
        [says('zero', 'no price or ₹0'), '₹0'], [says('named', "a couple's? by its name"), 'a couple’s by its name'], [says('booked', "a couple's? by a session booked with it"), 'a couple’s by a session'],
        [says('one', "one person's? by its name"), 'one person’s'], [says('other', "another price than the therapist's ₹1500"), 'another price'], [says('none', 'the therapist has no price'), 'no price of their own'],
        [![...right, off].some((i) => lines.join().includes(i)), 'right ones not named'], [JSON.stringify(await all()) === before, 'nothing written'],
      ].map(([ok, what]) => (ok ? what : `NOT ${what}`)).join('; ');
      return `${code}: ${seen}${seen.includes('NOT') ? ` ${lines.slice(0, 12).join(' / ')} ${err}` : ''}`;
    }],
  ];
  return {
    'plans: a therapist’s plans when staff save the therapist': Object.assign(async () => {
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
