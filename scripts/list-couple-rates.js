#!/usr/bin/env node
/**
 * Whose rate for a couple's follow-up session is another one than for a couple's first (story 5.8)?
 * Finance's page has saved both for long, but the old system paid only the first of the two. This one
 * pays the follow-up rate from a couple's second single session on, for sessions booked here. So
 * finance looks at each before the opening: is the follow-up amount still the right one?
 *
 *   DATABASE_URL=… node scripts/list-couple-rates.js     read only: ids and amounts, no names
 *   --allow-production   needed for production
 *
 * One line for each therapist whose two rates differ, by the employee id of the salary list when the
 * same email stands there, else by the therapist's own id. Then how many have only one of the two:
 *   only the couple session rate    one flat rate for all their couple sessions
 *   only the follow-up rate         a couple's first session has no rate of its own
 * A follow-up rate of 0 is a rate: the therapist gets nothing (utils/sessionCommission.js,
 * coupleFollowupOf). Finance's page used to copy the couple session rate into an empty follow-up field
 * on every save, and such a copy looks like a typed one. While the two are equal it changes nothing.
 * Where the couple session rate was changed later in another way, it stands in this list. Looked at is each therapist's rate sheet that counts: the newest active one, else the newest.
 *
 * Exit 0 no therapist's two rates differ; 1 the list is not empty; 2 it could not run.
 */
const { runCommand, start } = require('./production-upgrade/command');

const SHEETS = `select distinct on (d.psychologist_id) d.psychologist_id as id, d.doctor_commission_individual as base, d.doctor_commission_packages as packages,
    (select min(e.employee_id) from public.finance_salary_employees e where lower(trim(e.email)) = lower(trim(p.email)) and p.email <> '') as employee
  from public.doctor_commissions d join public.psychologists p on p.id = d.psychologist_id
 order by d.psychologist_id, (d.is_active is not false) desc, d.effective_from desc nulls last, d.created_at desc nulls last, d.id`;

/** { session, followup } of one rate sheet, null for none. */
function ratesOf({ base, packages }) {
  const sheet = packages && typeof packages === 'object' ? packages : {};
  const amount = (v) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : null);
  return { session: amount(sheet.couple_session ?? sheet.cpl_session ?? base), followup: amount(sheet.couple_followup) };
}

async function run(options) {
  const { out } = options;
  let differ = 0;
  const code = await runCommand({ ...options, name: 'list-couple-rates' }, async (client) => {
    await client.query('begin transaction read only');
    const { rows } = await client.query(SHEETS);
    await client.query('rollback');
    const all = rows.map((r) => ({ who: r.employee ? `employee ${r.employee}` : `therapist ${r.id}`, ...ratesOf(r) }));
    const both = all.filter((r) => r.session !== null && r.followup !== null);
    const list = both.filter((r) => r.session !== r.followup).sort((a, b) => a.who.localeCompare(b.who));
    differ = list.length;
    list.forEach((r) => out(`${r.who}: couple session ₹${r.session}, couple follow-up ₹${r.followup}`));
    out(`${all.length} therapists with a rate sheet were looked at, ${differ} have two different rates. Nothing was changed.`);
    out(`${both.length - differ} have the same amount for both, ${all.filter((r) => r.session !== null && r.followup === null).length} only the couple session rate, ${
      all.filter((r) => r.session === null && r.followup !== null).length} only the follow-up rate, ${all.filter((r) => r.session === null && r.followup === null).length} neither.`);
    return 0;
  });
  return code ? 2 : Number(differ > 0);
}

module.exports = { run, ratesOf };

if (require.main === module) start(run);
