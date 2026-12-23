#!/usr/bin/env node
/**
 * Made-up finance data at production's size, for story 5.5: made-up people and amounts only, and
 * the same rows on every run. The jest suites load it into memory; run.js loads it into a real
 * Postgres 17; a checker can load it anywhere to work a payout out by hand.
 *
 *   node scripts/finance-check/seed.js [parts] > finance-seed.sql
 *   parts, comma separated: months (default), noshow, couple, package, clients, wix, salary
 *
 *   months    1,200 / 1,400 / 1,100 completed single sessions in September / October / November
 *             2026, each booked and held in that month. Many share one date and creation time.
 *             Asha Test has 1,050 of them. Two in three have a commission row, saved without a
 *             session date and without company revenue, as production's are.
 *   noshow    December: two completed, one no-show and one still to be held
 *   couple    a completed three-session package from Wix, typed only 'package'. `wix` adds the
 *             Wix data that says it was a couple's, for a database with sessions.wix_payload
 *   package   a completed three-session package paid for on its first session
 *   month     one therapist's December with one of each kind of session, and a second therapist with
 *             one session. month.js compares it with the figures worked out by hand
 *   clients   2,500 more clients, the last of them by name Zoya Thomas
 *   salary    the people of a salary certificate (story 5.11): two active, one not. For trying the
 *             Receipts page on a database on this machine
 *
 * What each therapist is paid is on their rate sheet (doctor_commissions). No total is written
 * down here: working them out is the point of the check.
 */
const crypto = require('crypto');

/** A fixed id per name. Their order has nothing to do with the order the rows are made in. */
function id(name) {
  const h = crypto.createHash('sha256').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const pad = (n, w = 2) => String(n).padStart(w, '0');

const MONTHS = [['2026-09', 1200], ['2026-10', 1400], ['2026-11', 1100]];
const THERAPISTS = ['Asha', 'Bina', 'Chitra', 'Divya', 'Esha', 'Fathima'].map((name) => ({
  id: id(`therapist ${name}`), first_name: name, last_name: 'Test', email: `${name.toLowerCase()}@therapist.example.test`, is_active: true,
}));
const PER_MONTH_FOR_ASHA = 350;

const rate = (therapist, sheet) => ({
  id: id(`rate ${therapist.first_name}`), psychologist_id: therapist.id, is_active: true, effective_from: '2026-01-01T00:00:00+05:30',
  commission_percentage: null, commission_amount_individual: null, commission_amount_package: null, commission_amounts: null,
  doctor_commission_first_session: null, doctor_commission_followup: null, doctor_commission_individual: null,
  doctor_commission_first_session_package: null, doctor_commission_followup_package: null, doctor_commission_packages: null, ...sheet,
});
/** ₹600 of a ₹1,000 session, first or follow-up. */
const SINGLE = { doctor_commission_first_session: 600, doctor_commission_followup: 600, commission_amounts: { individual: 400 } };

const client = (key, first, last) => ({
  id: id(`client ${key}`), user_id: id(`user ${key}`), first_name: first, last_name: last, email: null, phone_number: null, child_name: null, created_at: '2026-01-05T10:00:00+05:30',
});
const login = (key, email) => ({ id: id(`user ${key}`), email, role: 'client' });

const session = (key, over) => ({
  id: id(`session ${key}`), session_type: 'Individual Session', status: 'completed', source: 'website', price: 1000, therapist_commission: null,
  package_id: null, package_group_id: null, package_session_number: null, session_count: 1, payment_id: null, completion_date: null, ...over,
});
/** Booked and held on `date`, at one of a few times of day, so that many rows tie. */
const on = (date, hour = 9) => ({
  scheduled_date: date, original_scheduled_date: date, scheduled_time: `${pad(hour + 2)}:00:00`,
  created_at: `${date}T${pad(hour)}:00:00+05:30`, updated_at: `${date}T${pad(hour)}:00:00+05:30`, booking_created_at: `${date}T${pad(hour)}:00:00+05:30`,
});

const empty = () => ({ users: [], psychologists: [], clients: [], packages: [], doctor_commissions: [], sessions: [], commission_history: [] });

const PARTS = {
  months(db) {
    db.psychologists.push(...THERAPISTS);
    db.doctor_commissions.push(...THERAPISTS.map((t) => rate(t, SINGLE)));
    for (let i = 0; i < 90; i += 1) {
      db.users.push(login(`month ${i}`, `client${i}@example.test`));
      db.clients.push(client(`month ${i}`, `Client${pad(i, 3)}`, 'Mathew'));
    }
    let n = 0;
    for (const [month, count] of MONTHS) {
      for (let i = 0; i < count; i += 1) {
        const therapist = i < PER_MONTH_FOR_ASHA ? THERAPISTS[0] : THERAPISTS[1 + (i % (THERAPISTS.length - 1))];
        const s = session(`${month} ${i}`, { psychologist_id: therapist.id, client_id: id(`client month ${n % 90}`), ...on(`${month}-${pad(1 + (i % 30))}`, 9 + (i % 3)) });
        db.sessions.push(s);
        if (n % 3 !== 0) {
          db.commission_history.push({
            id: id(`ledger ${month} ${i}`), session_id: s.id, psychologist_id: therapist.id, payment_id: null, session_amount: 1000, commission_amount: 400,
            company_revenue: null, net_company_revenue: null, payment_status: 'pending', session_date: null, notes: null, created_at: s.created_at,
          });
        }
        n += 1;
      }
    }
  },

  noshow(db) {
    const t = { id: id('therapist Gauri'), first_name: 'Gauri', last_name: 'Noshow', email: 'gauri@therapist.example.test', is_active: true };
    db.psychologists.push(t);
    db.doctor_commissions.push(rate(t, SINGLE));
    db.users.push(login('noshow', 'noshow@example.test'));
    db.clients.push(client('noshow', 'Nila', 'Varghese'));
    const add = (key, date, status) => db.sessions.push(session(`noshow ${key}`, { psychologist_id: t.id, client_id: id('client noshow'), status, ...on(date) }));
    add('completed 1', '2026-12-02', 'completed');
    add('completed 2', '2026-12-04', 'completed');
    add('no-show', '2026-12-08', 'no_show');
    add('later', '2026-12-28', 'booked');
    db.sessions[db.sessions.length - 1].created_at = '2026-12-10T09:00:00+05:30';
    db.sessions[db.sessions.length - 1].booking_created_at = '2026-12-10T09:00:00+05:30';
  },

  couple(db) {
    const t = { id: id('therapist Hema'), first_name: 'Hema', last_name: 'Couple', email: 'hema@therapist.example.test', is_active: true };
    db.psychologists.push(t);
    db.doctor_commissions.push(rate(t, {
      ...SINGLE,
      commission_amounts: { individual: 400, package_3: 3000, couple_package_3: 1800 },
      doctor_commission_packages: { package_3_first_session: 1500, package_3_followup: 1500, couple_package_3_first_session: 2700, couple_package_3_followup: 2700 },
    }));
    db.users.push(login('couple', 'couple@example.test'));
    db.clients.push(client('couple', 'Tara', 'Joseph'));
    db.packages.push({ id: id('plan couple'), psychologist_id: t.id, name: 'Package of 3', package_type: 'package', session_count: 3, price: 4500 });
    [1, 2, 3].forEach((k) => db.sessions.push(session(`couple ${k}`, {
      psychologist_id: t.id, client_id: id('client couple'), session_type: 'package', package_id: id('plan couple'), package_group_id: id('purchase couple'),
      package_session_number: k, session_count: 3, price: k === 1 ? 4500 : 0, ...on(`2026-12-0${k + 1}`),
    })));
  },

  /** Only on a database that has the column. Personal fields stand in for what the real one holds. */
  wix(db) {
    const s = db.sessions.find((x) => x.id === id('session couple 1'));
    s.wix_payload = { bookingType: 'Couple Therapy Package', contact: { note: 'never read by finance' } };
  },

  package(db) {
    const t = { id: id('therapist Indu'), first_name: 'Indu', last_name: 'Package', email: 'indu@therapist.example.test', is_active: true };
    db.psychologists.push(t);
    db.doctor_commissions.push(rate(t, {
      ...SINGLE,
      commission_amounts: { individual: 400, package_3: 1800 },
      doctor_commission_packages: { package_3_first_session: 2700, package_3_followup: 2700 },
    }));
    db.users.push(login('package', 'package@example.test'));
    db.clients.push(client('package', 'Ravi', 'Menon'));
    db.packages.push({ id: id('plan package'), psychologist_id: t.id, name: 'Package of 3', package_type: 'package_3', session_count: 3, price: 4500 });
    [1, 2, 3].forEach((k) => db.sessions.push(session(`package ${k}`, {
      psychologist_id: t.id, client_id: id('client package'), session_type: 'Package Session', package_id: id('plan package'), package_group_id: id('purchase package'),
      package_session_number: k, session_count: 3, price: k === 1 ? 4500 : 0, ...on(`2026-12-0${k + 4}`),
    })));
  },

  month(db) {
    const past = { created_at: '2025-01-10T10:00:00+05:30' }; // been here before: each of their sessions is a follow-up
    const [t, other] = [['Meera', 'Month'], ['Kiran', 'Paisa']].map(([first, last]) => ({ id: id(`therapist ${first}`), first_name: first, last_name: last, email: `${first.toLowerCase()}@therapist.example.test`, is_active: true }));
    db.psychologists.push(t, other);
    db.doctor_commissions.push(rate(t, { ...SINGLE, doctor_commission_packages: { couple_package_3_first_session: 2700, couple_package_3_followup: 2700 } }), rate(other, SINGLE));
    ['one', 'pair x', 'pair y'].forEach((key, i) => {
      db.users.push(login(`month1 ${key}`, `${key.replace(' ', '')}@month.example.test`));
      db.clients.push({ ...client(`month1 ${key}`, ['Anju', 'Rekha', 'Sunil'][i], 'Pillai'), ...(i ? {} : past) });
    });
    const add = (n, day, over = {}) => db.sessions.push(session(`month1 ${n}`, { psychologist_id: t.id, client_id: id('client month1 one'), ...on(`2026-12-${pad(day)}`), ...over }));
    add(1, 2); add(2, 3); add(3, 5, { status: 'no_show' }); add(4, 7, { price: 500 });
    [['x', 4500, 5, [8, 9, 10]], ['y', 2000, 8, [11, 12, 14]]].forEach(([key, price, from, days]) => {
      db.packages.push({ id: id(`plan month1 ${key}`), psychologist_id: t.id, name: 'Couple package of 3', package_type: 'couple_package_3', session_count: 3, price });
      days.forEach((day, i) => add(from + i, day, {
        client_id: id(`client month1 pair ${key}`), session_type: 'Couple Package', package_id: id(`plan month1 ${key}`), package_group_id: id(`purchase month1 ${key}`), package_session_number: i + 1, session_count: 3, price: i ? 0 : price,
      }));
    });
    add(11, 15); add(12, 28, { status: 'booked' }); add(13, 16, { status: 'cancelled' }); add(14, 1);
    db.commission_history.push({
      id: id('ledger month1 14'), session_id: id('session month1 14'), psychologist_id: t.id, payment_id: null, session_amount: 1000, commission_amount: 400,
      company_revenue: null, net_company_revenue: null, payment_status: 'paid', session_date: null, notes: null, created_at: '2026-12-01T12:00:00+05:30',
    });
    db.sessions.push(session('month1 paisa', { psychologist_id: other.id, client_id: id('client month1 one'), price: 1500, ...on('2026-12-02') }));
  },

  clients(db) {
    const FIRST = ['Aarav', 'Anu', 'Arun', 'Bala', 'Devi', 'Gopi', 'Jaya', 'Kiran', 'Lekha', 'Manu', 'Nisha', 'Priya', 'Ravi', 'Sara', 'Usha'];
    for (let i = 0; i < 2499; i += 1) {
      const first = FIRST[i % FIRST.length];
      db.users.push(login(`pick ${i}`, `${first.toLowerCase()}.${pad(i, 4)}@pick.example.test`));
      db.clients.push(client(`pick ${i}`, first, `Nair ${pad(i, 4)}`));
    }
    db.users.push(login('zoya', 'zoya.thomas@pick.example.test'));
    db.clients.push(client('zoya', 'Zoya', 'Thomas'));
  },

  salary(db) {
    const person = (employee_id, name, email, is_active = true) => ({ id: id(`salary ${employee_id}`), employee_id, name, email, designation: 'Tester', location: 'Calicut, India', is_active });
    db.finance_salary_employees = [person('T-001', 'Asha Varma', 'asha@example.com'), person('T-002', 'Biju Nair', null), person('T-003', 'Chitra Das', null, false)];
  },
};

/** { table: rows } for the parts asked for, in the order the tables must be filled. */
function build(parts = ['months']) {
  const db = empty();
  parts.forEach((part) => {
    if (!PARTS[part]) throw new Error(`Unknown part: ${part}`);
    PARTS[part](db);
  });
  return db;
}

const literal = (v) => {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return `'${String(typeof v === 'object' ? JSON.stringify(v) : v).replace(/'/g, "''")}'`;
};

function toSql(db) {
  const out = ['begin;'];
  for (const [table, rows] of Object.entries(db)) {
    if (!rows.length) continue;
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    for (let i = 0; i < rows.length; i += 500) {
      out.push(`insert into public.${table} (${columns.join(', ')}) values\n${rows.slice(i, i + 500).map((r) => `(${columns.map((c) => literal(r[c])).join(', ')})`).join(',\n')};`);
    }
  }
  out.push('commit;', '');
  return out.join('\n');
}

module.exports = { build, toSql, id, session, on, rate, client, login, SINGLE, THERAPISTS };

if (require.main === module) process.stdout.write(toSql(build((process.argv[2] || 'months').split(',').filter(Boolean))));
