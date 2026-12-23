/**
 * Made-up rows in every shape production can hold (story 2.4, criterion 5): what proveUpgrade.js
 * and upgradedFlow.js put in. Nothing here was read from production; the shapes come from its
 * structure and from the counts in the story.
 *
 *   const rows = productionRows(production);   // [{ table, row: { column: text or null } }]
 *   insertRow(client, { table, row })          // in the replica role, as a copy writes
 *
 * Every table gets a `full` row, with a value in each column, and an `empty` one, where every
 * column production lets be empty is empty. Then the shapes the story names. Every value is text,
 * as Postgres sends it from one database to another.
 */
const { readColumn } = require('../../scripts/production-upgrade/structure');

const id = (table, n) => {
  const code = [...table].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 0xffffff, 7).toString(16).padStart(6, '0');
  return `00000000-0000-4000-8000-${code}${String(n).padStart(6, '0')}`;
};
const DELETED = id('deleted', 1); // no row has it
const LINKS = {
  client_id: 'clients', user_id: 'users', psychologist_id: 'psychologists', original_psychologist_id: 'psychologists',
  session_id: 'sessions', payment_id: 'payments', package_id: 'packages', conversation_id: 'conversations', parent_category_id: 'expense_categories',
};
/** Columns production keeps as text and the new database as a time. */
const TIMES = new Set(['sessions.scheduled_time', 'sessions.original_scheduled_time', 'assessment_sessions.scheduled_time',
  'free_assessments.scheduled_time', 'psychologist_recurring_blocks.start_time', 'psychologist_recurring_blocks.end_time']);
/** Values a rule or the code asks for. The email matters to nobody: example.invalid. */
const SPECIAL = {
  'users.role': (n) => (n === 1 ? 'client' : 'psychologist'), 'sessions.therapist_session_sequence': () => 'followup',
  'monthly_finance_dashboard.month': (n) => String(n), 'sessions.status': () => 'completed', 'sessions.session_type': () => 'individual',
  'availability.time_slots': () => '["10:00 AM", "11:00 AM"]', 'psychologist_recurring_blocks.day_of_week': () => '1',
  'psychologists.experience_years': () => '7', 'clients.child_age': () => '9', 'payments.status': () => 'success',
};

function valueOf(table, column, type, n) {
  const at = `${table}.${column}`;
  if (SPECIAL[at]) return SPECIAL[at](n);
  if (column === 'id' && type === 'uuid') return id(table, n);
  if (type === 'uuid') return LINKS[column] ? id(LINKS[column], n) : id('other', n);
  if (TIMES.has(at)) return '10:30';
  if (/email$/.test(column)) return `${table}${n}@example.invalid`;
  const digits = /^numeric\((\d+),(\d+)\)$/.exec(type);
  if (digits) return `${'9'.repeat(digits[1] - digits[2])}.${'9'.repeat(digits[2])}`; // the largest that fits
  if (type === 'numeric') return '1499.995';
  if (/^(integer|bigint|smallint)$/.test(type)) return String(n);
  if (type === 'boolean') return 'true';
  if (type === 'date') return '2026-03-04';
  if (/^timestamp/.test(type)) return '2026-03-04 19:35:06.123456+00'; // the next day in India
  if (/^jsonb?$/.test(type)) return '{"b": 1.50, "a": ["x", null, "  "]}';
  if (type === 'text[]') return '{"one, two",three}';
  if (type === 'text') return ` ${column} ${n}, with "marks", a line\nbreak and a space at the end `;
  throw new Error(`productionRows: no made-up value for ${at} ${type}`);
}

function productionRows(production) {
  const columns = new Map(production.tables.map((t) => [t.name, t.columns.map(readColumn)]));
  const row = (table, n, { empty = false, ...given } = {}) => ({
    table,
    row: Object.fromEntries(columns.get(table).map((c) => [c.name, given[c.name] !== undefined ? given[c.name] : empty && !c.required ? null : valueOf(table, c.name, c.type, n)])),
  });
  const session = (n, given) => row('sessions', n, { empty: true, psychologist_id: id('psychologists', 3), client_id: id('clients', 1), scheduled_date: '2026-02-10', price: '1500', session_type: 'regular', status: 'completed', ...given });
  const slot = { psychologist_id: id('psychologists', 4), scheduled_date: '2026-02-11', scheduled_time: '16:00', status: 'booked' };
  return [
    ...production.tables.flatMap((t) => [row(t.name, 1), row(t.name, 2, { empty: true })]),
    // expertise as production writes it; the `empty` therapist has none
    row('psychologists', 3, { empty: true, first_name: 'Meera', last_name: 'Sample', email: 'meera@example.invalid', area_of_expertise: 'Anxiety and stress, grief (loss)' }),
    row('psychologists', 4, { empty: true, first_name: 'Dev', last_name: 'Sample', email: 'dev@example.invalid' }),
    // more than two decimals
    session(3, { price: '1499.995', amount: '1499.995', therapist_commission: '833.335', scheduled_time: '10:30', completion_date: '2026-02-10' }),
    row('commission_history', 3, { empty: true, session_id: id('sessions', 3), psychologist_id: id('psychologists', 3), commission_amount: '666.665', session_amount: '1499.99' }),
    // a time as staff type it, with seconds, and none
    session(4, { scheduled_time: '10:30:00', scheduled_date: '2026-02-12' }),
    session(5, { scheduled_date: '2026-02-13' }),
    // two active sessions, one therapist, one past slot
    session(6, slot),
    session(7, slot),
    // rows that point at a deleted record
    row('payments', 3, { empty: true, session_id: DELETED, amount: '1200', status: 'success' }),
    row('commission_history', 4, { empty: true, session_id: DELETED, commission_amount: '600' }),
    row('doctor_commissions', 3, { empty: true, psychologist_id: DELETED }),
  ];
}

const insertSql = ({ table, row }) => {
  const names = Object.keys(row);
  return [`insert into public."${table}" (${names.map((n) => `"${n}"`).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row)];
};

/** Writes the rows as a copy does: links and triggers do not run, everything else counts. */
async function insertRows(client, rows) {
  await client.query('begin');
  try {
    await client.query('set local session_replication_role = replica');
    for (const r of rows) {
      try { await client.query(...insertSql(r)); } catch (err) { throw new Error(`${r.table} ${r.row.id || ''}: ${err.message}`); }
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  }
}

module.exports = { productionRows, insertRows, insertSql, id, DELETED, TIMES };
