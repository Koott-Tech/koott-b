#!/usr/bin/env node
/**
 * Amounts from the old system that finance should know of, because koott-b and the old site show them
 * differently or a stored one is not to be trusted (story 2.1, "Money in old rows"). For the database
 * production's rows were copied into, after copy.js fill-in and again at the switch.
 *
 *   DATABASE_URL=… node scripts/count-old-money.js     read only: numbers, months and ids
 *   --allow-production   needed for production
 *
 *   closed by hand     months that are locked. koott-b shows a stored month only when all its figures
 *                      are known; one from the old system has no refund total, so it is worked out
 *   share too large    rows that give Koott more than the session's whole amount: koott-b counts the
 *                      amount, the old site the larger number
 *   moved after paid   sessions that stand under another therapist now than the one who was paid:
 *                      koott-b counts them for the one who was paid
 *   typed by hand      shares finance typed: koott-b uses them on every page, the old site not in its
 *                      totals by month and by therapist
 *   nothing for Koott  sessions with an amount whose row in commission_history says 0, or nothing, for
 *                      Koott's part, not paid out yet. The old system wrote such rows where no rate was
 *                      entered: the therapist is still due the whole amount, here as on the old site.
 *                      Finance looks at them before Mark as paid; one sold for no more than the rate is right.
 *                      Not counted: a share typed by hand, a session cancelled or given back, a row that
 *                      is another therapist's, one of a package without an amount (its share comes from the
 *                      rates), and rows from after old_system_handover, where that says when koott-b opened
 *   stored and worked out   past months whose stored figures are not what koott-b works out today. This
 *                      asks the database's API with koott-b's own settings (DATABASE_API_URL and its
 *                      key, else SUPABASE_URL), by the same code as the dashboard. Reading only
 *   without a share    held and paid sessions whose therapist gets ₹0 only because no rate was found, by
 *                      the same code as finance's tasks about them (services/shareMissingTasks.js), those
 *                      whose payout waits for a rate too (services/payoutsWithoutARate.js). These
 *                      tasks leave out sessions from before SHARE_TASKS_SINCE (the second kind: from before the month
 *                      before it), so these are only here
 *
 * Exit code: 0 everything was counted, whatever the numbers; 1 something could not be.
 */
const { runCommand, start } = require('./production-upgrade/command');

const PAID = "lower(coalesce(h.payment_status, '')) = 'paid'";
/** As services/financeMoney.js reads such a row: without an amount of its own a single session's is its price. */
const NOTHING_FOR_KOOTT = `select distinct s.id::text as id from public.commission_history h join public.sessions s on s.id = h.session_id
  where not ${PAID} and coalesce(h.commission_amount, 0) = 0 and coalesce(h.notes, '') not like '%MANUAL\\_COMMISSION\\_EDIT%'
    and (h.session_amount > 0 or (coalesce(h.session_amount, 0) = 0 and s.price > 0 and coalesce(s.session_count, 1) <= 1 and coalesce(s.session_type, '') not ilike '%package%'))
    and lower(coalesce(s.status, '')) not in ('cancelled', 'canceled', 'refunded', 'deleted') and coalesce(h.psychologist_id = s.psychologist_id, true)
    and not exists (select 1 from public.commission_history p where p.session_id = s.id and lower(coalesce(p.payment_status, '')) = 'paid')
    and coalesce(h.created_at < (select max(opened_at) from public.old_system_handover), true) order by 1`;
const COUNTS = [
  ['share too large', 'commission row(s) give Koott more than the session\'s amount', 'select h.session_id::text as id from public.commission_history h where h.session_amount > 0 and h.commission_amount > h.session_amount order by 1'],
  ['moved after paid', 'session(s) were paid to one therapist and stand under another now', `select distinct s.id::text as id from public.commission_history h join public.sessions s on s.id = h.session_id where ${PAID} and h.psychologist_id <> s.psychologist_id order by 1`],
  ['typed by hand', 'session(s) have a share that finance typed', "select distinct h.session_id::text as id from public.commission_history h where h.notes like '%MANUAL\\_COMMISSION\\_EDIT%' order by 1"],
  ['nothing for Koott', 'session(s) not paid out yet give the therapist the whole amount', NOTHING_FOR_KOOTT],
];
/** The dashboard's name for a figure → the stored column. */
const FIGURES = { total_revenue: 'total_revenue', total_company_commission: 'total_company_commission', total_doctor_wallet: 'total_doctor_wallet', refund_total: 'refund_total', total_expenses: 'total_expenses', net_profit: 'net_profit', payout: 'payout_received', completed_sessions: 'completed_sessions' };
const nameOf = (m) => `${m.year}-${String(m.month).padStart(2, '0')}${m.snapshot_locked ? ' (locked)' : ''}`;
const some = (ids) => (ids.length > 100 ? `${ids.slice(0, 100).join(', ')} and ${ids.length - 100} more` : ids.join(', '));
const amount = (v) => (v === null || v === undefined ? 'not known' : String(Math.round(Number(v) * 100) / 100));

/** koott-b's own sum for one month, and how many sessions its API sees: { figures(month), sessions(), shares() }. */
function ownCode() {
  const { readOnly } = require('./list-missing-prices');
  global.fetch = readOnly(global.fetch);
  const { computeDashboard } = require('../services/financeDashboard');
  const { supabaseAdmin } = require('../config/supabase');
  const { lastDayOfMonthYmd } = require('../utils/istDate');
  return {
    figures: async ({ year, month }) => (await computeDashboard({ from: `${year}-${String(month).padStart(2, '0')}-01`, to: lastDayOfMonthYmd(year, month) })).figures,
    shares: () => require('../services/shareMissingTasks').missing({ waiting: true }),
    sessions: async () => { const { count, error } = await supabaseAdmin.from('sessions').select('id', { count: 'exact', head: true }); if (error) throw error; return count; },
  };
}

const run = (options) => runCommand({ ...options, name: 'count-old-money' }, async (client) => {
  const { out, api = ownCode } = options;
  await client.query('begin transaction read only');
  const { rows: months } = await client.query(`select ${['year', 'month', 'snapshot_locked', ...Object.values(FIGURES)].join(', ')} from public.monthly_finance_dashboard
    where make_date(year, month, 1) < date_trunc('month', now() at time zone 'Asia/Kolkata') order by year, month`);
  const locked = months.filter((m) => m.snapshot_locked);
  out(`closed by hand: ${locked.length} of ${months.length} past month(s) are locked${locked.length ? `: ${locked.map((m) => nameOf(m).slice(0, 7)).join(', ')}` : ''}`);
  const unknown = months.filter((m) => m.refund_total === null).length;
  out(`refund total: ${unknown} of ${months.length} past month(s) have none, because the old system does not hold it. koott-b works these months out`);
  for (const [what, says, sql] of COUNTS) {
    const { rows } = await client.query(sql);
    out(`${what}: ${rows.length} ${says}${rows.length ? `: ${some(rows.map((r) => r.id))}` : ''}`);
  }
  const { rows: [{ n }] } = await client.query('select count(*)::int as n from public.sessions');
  await client.query('rollback'); // not held open while the API reads

  let what = 'stored and worked out';
  try {
    const own = api();
    const seen = await own.sessions();
    if (seen !== n) { out(`stored and worked out, without a share: NOT COUNTED. koott-b's settings lead to another database than DATABASE_URL (${seen} sessions there, ${n} here)`); return 1; }
    let other = 0;
    for (const m of months) {
      const now = await own.figures(m);
      const differ = Object.entries(FIGURES).filter(([k, c]) => m[c] !== null && Math.abs(Number(m[c]) - Number(now[k])) >= 1);
      if (!differ.length) continue;
      other += 1;
      out(`  ${nameOf(m)}: ${differ.map(([k, c]) => `${c} ${amount(m[c])} stored, ${amount(now[k])} worked out`).join('; ')}`);
    }
    out(months.length ? `stored and worked out: ${other} of ${months.length} past month(s) differ by a rupee or more` : 'stored and worked out: there is no past month');
    what = 'without a share';
    const shares = await own.shares();
    out(`${what}: ${shares.length} held and paid session(s) give the therapist ₹0 because no rate was found${shares.length ? `: ${some(shares.map((s) => s.id))}` : ''}`);
    return 0;
  } catch (err) {
    // An address or a key can be part of such a message.
    out(`${what}: NOT COUNTED. koott-b's own reading failed (${err.code || err.name})`);
    return 1;
  }
});

module.exports = { run };

if (require.main === module) start(run);
