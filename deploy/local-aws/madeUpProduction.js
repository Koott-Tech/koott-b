#!/usr/bin/env node
/**
 * Made-up rows at production's size on 22 December, and a small set, for the copy's proofs
 * (story 2.1). The same rows each time; nothing here was read from production, only the counts.
 *
 *   DATABASE_URL=<production's structure, empty, on this machine> node deploy/local-aws/madeUpProduction.js [small]
 *
 * The rows are made inside the database, so no file holds them. After them come productionRows.js's:
 * every shape a row of production can have. Those need a superuser, because some point at a deleted
 * record.
 */
const { productionRows, insertRows } = require('./productionRows');
const { loadProduction } = require('../../scripts/production-upgrade/structure');

const FULL = Object.freeze({ users: 15518, clients: 15515, psychologists: 44, packages: 49, sessions: 8184, payments: 1352, commission_history: 3223, payouts: 77, client_packages: 131, assessment_submissions: 156, availability: 968, audit_logs: 2176, therapist_sheets: 32, wix_bookings: 8157, event_registrations: 60, receipts: 90, expenses: 40, security_logs: 50, messages: 30 });
const SMALL = Object.freeze({ users: 60, clients: 57, psychologists: 12, packages: 8, sessions: 80, payments: 40, commission_history: 30, payouts: 6, client_packages: 6, assessment_submissions: 6, availability: 40, audit_logs: 20, therapist_sheets: 8, wix_bookings: 40, event_registrations: 6, receipts: 8, expenses: 6, security_logs: 6, messages: 6 });

/** A row's id, in SQL and here: the same for the same table and number. */
const ID = (table, n) => `md5('${table}-' || (${n}))::uuid`;
const idOf = (table, n) => {
  const h = require('crypto').createHash('md5').update(`${table}-${n}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const at = (n, step = '7 minutes') => `timestamptz '2025-06-01 04:30:00+00' + (${n}) * interval '${step}'`;
const DATES = { created_at: at('n'), updated_at: `${at('n')} + interval '3 hours 1.234567 seconds'` };
const pick = (n, ...words) => `(array[${words.map((w) => (w === null ? 'null' : `'${w}'`)).join(', ')}])[1 + (${n}) % ${words.length}]`;

/** table → { column: SQL with n }. `c`: how many rows each table gets. */
const rowsOf = (c) => ({
  users: { id: ID('users', 'n'), email: "'user' || n || '@example.invalid'", password_hash: "'made-up-' || md5(n::text)", role: `case when n <= ${c.clients} then 'client' else ${pick('n', 'admin', 'finance', 'superadmin')} end`, is_active: 'n % 50 <> 0', ...DATES },
  psychologists: { id: ID('psychologists', 'n'), email: "'therapist' || n || '@example.invalid'", first_name: "'Sample' || n", last_name: "'Therapist'", phone: "'+1202555' || lpad(n::text, 4, '0')", area_of_expertise: pick('n', 'Anxiety and stress, grief (loss)', 'Sleep', null, 'Couples, trauma'), designation: pick('n', 'Consultant Psychologist | PhD', 'Clinical Psychologist - M.Phil', 'Consultant Psychiatrist MBBS, MD', 'Senior Psychologist', 'Child Psychologist', 'Counselling Psychologist', null, 'Couples Therapist'), description: "'Made up. Holds an M.Phil.'", experience_years: 'n % 20', google_calendar_credentials: "jsonb_build_object('token', md5(n::text))", ...DATES },
  clients: { id: ID('clients', 'n'), user_id: ID('users', 'n'), first_name: "'Client' || n", last_name: "'Sample'", email: "'user' || n || '@example.invalid'", phone_number: "'+1202555' || lpad((n % 10000)::text, 4, '0')", sex: pick('n', 'Female', 'male', null, 'Prefer not to say', 'woman'), age: '18 + n % 60', location: "'Made-up town ' || n % 90", ...DATES },
  packages: { id: ID('packages', 'n'), psychologist_id: ID('psychologists', `1 + n % ${c.psychologists}`), name: "'Package ' || n", package_type: pick('n', 'package_of_3', 'package_of_6', null), session_count: 'case when n % 9 = 0 then null else 3 end', price: '3000.005 + n', is_active: 'true', ...DATES },
  sessions: {
    id: ID('sessions', 'n'), client_id: ID('clients', `1 + (n * 7) % ${c.clients}`), psychologist_id: ID('psychologists', `1 + n % ${c.psychologists}`), session_type: pick('n', 'regular', 'individual', 'package'), status: pick('n', 'completed', 'completed', 'cancelled', 'no_show', 'completed'),
    scheduled_date: "date '2025-06-01' + (n % 400)::int", scheduled_time: "lpad((9 + n % 10)::text, 2, '0') || ':30' || case when n % 3 = 0 then ':00' else '' end", price: 'case when n % 128 = 0 then 1499.995 else 1200 + n % 7 * 100 end', amount: '1200 + n % 7 * 100', therapist_commission: '600',
    completion_date: "date '2025-06-01' + (n % 400)::int", source: `case when n <= ${c.wix_bookings} then 'wix' else 'manual' end`, wix_booking_id: `case when n <= ${c.wix_bookings} then 'wix-' || n end`, wix_payload: `case when n <= ${c.wix_bookings} then ${PAYLOAD()} end`, notes: "'Made-up note ' || n || E'\\nsecond line'", ...DATES,
  },
  payments: {
    id: ID('payments', 'n'), client_id: ID('clients', `1 + (n * 7) % ${c.clients}`), session_id: ID('sessions', `1 + n % ${c.sessions}`), psychologist_id: ID('psychologists', `1 + n % ${c.psychologists}`), amount: '1200 + n % 7 * 100.5', status: pick('n', 'success', 'success', 'success', 'refunded', 'failed', 'success', 'pending'),
    provider: pick('n', 'razorpay', 'manual', null), provider_payment_id: "case n % 3 when 0 then 'pay_made' || n when 1 then 'UPI-' || n else null end", provider_order_id: "case when n % 3 = 0 then 'order_made' || n end", razorpay_order_id: "case when n % 6 = 0 then 'order_made' || n end", payment_method: pick('n', 'upi', 'cash', 'razorpay_link', null), ...DATES,
  },
  commission_history: { id: ID('commission_history', 'n'), psychologist_id: ID('psychologists', `1 + n % ${c.psychologists}`), session_id: ID('sessions', `1 + n % ${c.sessions}`), amount: '1200', commission_amount: 'case when n % 43 = 0 then 666.665 else 600 end', session_amount: '1200', ...DATES },
  payouts: { id: ID('payouts', 'n'), psychologist_id: ID('psychologists', `1 + n % ${c.psychologists}`), payout_date: "date '2025-07-01' + n::int", total_commission: '12000.50', tds_amount: '1200.05', tds_percentage: '10', net_payout: '10800.45', status: "'paid'", ...DATES },
  client_packages: { id: ID('client_packages', 'n'), client_id: ID('clients', 'n'), package_id: ID('packages', `1 + n % ${c.packages}`), remaining_sessions: 'n % 3', status: "'active'", ...DATES },
  assessment_submissions: { id: ID('assessment_submissions', 'n'), assessment: "'phq9'", name: "'Client' || n", email: "'user' || n || '@example.invalid'", answers: "jsonb_build_object('q1', n % 4, 'note', '  ')", scores: "jsonb_build_object('total', n % 27)", created_at: at('n') },
  availability: { id: ID('availability', 'n'), psychologist_id: ID('psychologists', `1 + n % ${c.psychologists}`), date: "date '2025-06-01' + n::int", is_available: 'true', time_slots: '\'["10:00 AM", "11:00 AM"]\'::jsonb', ...DATES },
  audit_logs: { id: ID('audit_logs', 'n'), user_id: ID('users', `1 + n % ${c.users}`), action: "'made_up'", resource: "'sessions'", resource_id: 'n::text', details: "jsonb_build_object('n', n)", ip: "'203.0.113.' || n % 250", ip_address: "case when n % 2 = 0 then '203.0.113.' || n % 250 end", created_at: at('n'), timestamp: at('n') },
  therapist_sheets: { psychologist_id: ID('psychologists', 'n'), spreadsheet_id: "'made-up-sheet-' || n", ...DATES },
  wix_bookings: { id: ID('wix_bookings', 'n'), wix_booking_id: "'wix-' || n", status: "'CONFIRMED'", start_time: at('n'), client_full_name: "'Client' || n || ' Sample'", client_email: "'user' || n || '@example.invalid'", payload: PAYLOAD(), synced_at: at('n'), ...DATES },
  event_registrations: { id: ID('event_registrations', 'n'), event_slug: "'made-up-evening'", name: "'Guest ' || n", email: "'guest' || n || '@example.invalid'", phone: "'+1202555' || lpad(n::text, 4, '0')", status: "'registered'", ...DATES },
  receipts: { id: ID('receipts', 'n'), payment_id: ID('payments', `1 + n % ${c.payments}`), receipt_number: "'KT-' || n", amount: '1200', issued_at: at('n'), pdf_url: "case n % 4 when 0 then null when 1 then 'receipts/' || n || '.pdf' else 'https://files.example.invalid/' || n || '.pdf' end", ...DATES },
  expenses: { id: ID('expenses', 'n'), title: "'Made-up rent ' || n", amount: '500.25', total_amount: '500.25', expense_type: "'additional'", expense_date: "date '2025-06-01' + n::int", status: "'approved'", is_recurring: 'false', ...DATES },
  security_logs: { id: ID('security_logs', 'n'), level: "'warn'", event: "'made_up'", ip: "'203.0.113.9'", details: "'{}'::jsonb", created_at: at('n') },
  messages: { id: ID('messages', 'n'), sender_role: pick('n', 'client', 'psychologist'), content: "'Made up ' || n", is_read: 'false', ...DATES },
});
/** About 4 KB, as Wix sends for a booking. It does not compress to nothing. */
function PAYLOAD() {
  return "jsonb_build_object('booking', 'wix-' || n, 'contact', jsonb_build_object('email', 'user' || n || '@example.invalid'), 'parts', (select jsonb_agg(md5(n::text || '-' || p)) from generate_series(1, 105) p))";
}

const insertSql = (table, columns, from, to) => `insert into public.${table} (${Object.keys(columns).join(', ')}) select ${Object.values(columns).join(', ')} from generate_series(${from}, ${to}) n`;
/** Parents before children: the old side keeps its links. */
const ORDER = ['users', 'psychologists', 'clients', 'packages', 'wix_bookings', 'sessions', 'payments', 'commission_history', 'payouts', 'client_packages', 'assessment_submissions', 'availability', 'audit_logs', 'therapist_sheets', 'event_registrations', 'receipts', 'expenses', 'security_logs', 'messages'];

/**
 * The many rows alone, in the caller's transaction. They need no superuser: every link of production stays on.
 * `change`: { table: { column: SQL with n } }, for a caller who wants a column otherwise.
 */
async function fillMany(client, counts, change = {}) {
  let n = 0;
  for (const table of ORDER) n += (await client.query(insertSql(table, { ...rowsOf(counts)[table], ...change[table] }, 1, counts[table]))).rowCount;
  return n;
}

/** @param client a superuser's, on production's empty structure. Answers how many rows. */
async function fill(client, counts = FULL) {
  await client.query('begin');
  const n = await fillMany(client, counts);
  await client.query('commit');
  const shapes = productionRows(loadProduction());
  await insertRows(client, shapes);
  await client.query('analyze');
  return n + shapes.length;
}

/** More rows of one table, as the old system adds them: numbers from..to. */
const more = (client, table, from, to, counts = SMALL, change = {}) => client.query(insertSql(table, { ...rowsOf(counts)[table], ...change }, from, to));

module.exports = { fill, fillMany, more, idOf, FULL, SMALL };

if (require.main === module) {
  const { Client } = require('pg');
  const { isThisMachine } = require('../../config/env');
  const url = process.env.DATABASE_URL;
  if (!url || !isThisMachine(url)) { console.error('DATABASE_URL must be a database on this machine'); process.exit(1); }
  const client = new Client({ connectionString: url });
  client.connect().then(() => fill(client, process.argv[2] === 'small' ? SMALL : FULL)).then((n) => { console.log(`${n} made-up rows`); return client.end(); })
    .catch((err) => { console.error(err.message); process.exit(1); });
}
