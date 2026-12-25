#!/usr/bin/env node
/**
 * Which therapist's rate sheet lacks a rate or an amount of Koott's that an earlier sheet of theirs had
 * (story 5.8)? The old system wrote each day's new sheet with only what finance's page sent, and the page
 * did not send what it did not show. So a value could be lost by saving another one, and the payout then
 * works with something else. Finance looks at each before the opening. Nothing is written.
 *
 *   DATABASE_URL=… node scripts/list-lost-rates.js     read only: ids, days and amounts, no names
 *   --allow-production   needed for production
 *
 * A missing value may also have been emptied on purpose: the sheets do not say which, so a person decides.
 * Each is named with the newest earlier sheet that had it. A value lost by a second save on the same
 * day left no trace and is not found. An amount of Koott's counts as there when the map or the old column has it.
 * Looked at is each therapist's sheet that counts: the newest active one, else the newest.
 *
 * Exit 0 no sheet lacks anything; 1 the list is not empty; 2 it could not run.
 */
const { runCommand, start } = require('./production-upgrade/command');

const RATES = {
  doctor_commission_individual: 'rate for a session', doctor_commission_first_session: 'rate for a first session', doctor_commission_followup: 'rate for a follow-up session',
  doctor_commission_first_session_package: 'package rate, first session', doctor_commission_followup_package: 'package rate, follow-up session',
};
// The sheets in the order in which they count, the one that counts first (as in list-couple-rates.js).
const SHEETS = `select d.psychologist_id as id, ${Object.keys(RATES).map((k) => `d.${k}`).join(', ')}, d.doctor_commission_packages, d.commission_amounts,
    d.commission_amount_individual, d.commission_amount_package, to_char(d.effective_from, 'YYYY-MM-DD') as day,
    (select min(e.employee_id) from public.finance_salary_employees e where lower(trim(e.email)) = lower(trim(p.email)) and p.email <> '') as employee
  from public.doctor_commissions d join public.psychologists p on p.id = d.psychologist_id
 order by d.psychologist_id, (d.is_active is not false) desc, d.effective_from desc nulls last, d.created_at desc nulls last, d.id`;

/** What one sheet holds: name -> amount. An empty one is not there; 0 is an amount. */
function valuesOf(sheet) {
  const found = {};
  const add = (name, v) => { if (!(name in found) && Number.isFinite(parseFloat(v))) found[name] = parseFloat(v); };
  const map = (v) => Object.entries(v && typeof v === 'object' ? v : {});
  for (const [column, name] of Object.entries(RATES)) add(name, sheet[column]);
  map(sheet.doctor_commission_packages).forEach(([k, v]) => add(`rate ${k}`, v));
  map(sheet.commission_amounts).forEach(([k, v]) => add(`Koott's amount ${k}`, v));
  add("Koott's amount individual", sheet.commission_amount_individual);
  add("Koott's amount package", sheet.commission_amount_package);
  return found;
}

/** What the sheet that counts lacks: [{ name, amount, day }], each from the newest earlier sheet that had it. */
function lostOf([counts, ...others]) {
  const has = valuesOf(counts);
  const lost = {};
  others.filter((s) => (s.day || '') <= (counts.day || '')).sort((a, b) => (b.day || '').localeCompare(a.day || ''))
    .forEach((s) => Object.entries(valuesOf(s)).forEach(([name, amount]) => { if (!(name in has)) lost[name] ??= { name, amount, day: s.day }; }));
  return Object.values(lost);
}

async function run(options) {
  const { out } = options;
  let found = 0;
  const code = await runCommand({ ...options, name: 'list-lost-rates' }, async (client) => {
    await client.query('begin transaction read only');
    const { rows } = await client.query(SHEETS);
    await client.query('rollback');
    const therapists = new Map();
    rows.forEach((r) => therapists.set(r.id, [...(therapists.get(r.id) || []), r]));
    const list = [...therapists.values()].map((sheets) => ({ who: sheets[0].employee ? `employee ${sheets[0].employee}` : `therapist ${sheets[0].id}`, day: sheets[0].day, lost: lostOf(sheets) }))
      .filter((t) => t.lost.length).sort((a, b) => a.who.localeCompare(b.who));
    found = list.length;
    list.forEach((t) => {
      out(`${t.who}, sheet of ${t.day || 'no day'} lacks:`);
      t.lost.forEach((l) => out(`  ${l.name}: ₹${l.amount} on the sheet of ${l.day || 'no day'}`));
    });
    out(`${therapists.size} therapists with a rate sheet were looked at, ${found} lack something an earlier sheet had. Nothing was changed.`);
    if (found) out('Each may be lost or emptied on purpose: finance decides, and types it again where it was lost.');
    return 0;
  });
  return code ? 2 : Number(found > 0);
}

module.exports = { run, valuesOf, lostOf };

if (require.main === module) start(run);
