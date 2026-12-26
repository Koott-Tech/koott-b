#!/usr/bin/env node
/**
 * Which plans that can be booked today are wrong (story 5.8)? koott-b corrects none of them by itself:
 * staff look at each.
 *
 *   DATABASE_URL=… node scripts/list-wrong-plans.js     read only: ids, types and amounts, no names
 *   --allow-production   needed for production
 *
 * One line for each plan that is switched on and wrong in one of these ways:
 *   ₹0                  it has no price, or ₹0: nobody can book it
 *   a couple's?         its type says one person, but its name or a session booked with it says a couple's
 *   one person's?       its type says a couple's, but its name says one person
 *   another price       a single session of one person, at another price than the therapist's own. It may be
 *                       meant: koott-b cannot tell. Not looked at for a psychiatrist, whose prices are others
 *   the therapist has no price    the same, where the therapist's own price is empty or ₹0
 * A plan in another currency is only looked at for its type. "(switched off)" behind the therapist says that they are.
 *
 * Runs on production's tables and on koott-b's. Exit 0 none; 1 the list is not empty; 2 it could not run.
 */
const { runCommand, start } = require('./production-upgrade/command');

/** to_jsonb: a database without one of these columns can be read too. */
const PLANS = `select p.id, p.psychologist_id as therapist, coalesce(p.package_type, '') as type, coalesce(p.session_count, 1) as sessions, p.price,
    coalesce(p.name, '') ~* 'couple|cpl' as named_couple, coalesce(p.name, '') ~* '\\m(individual|one person)\\M' as named_one,
    exists (select 1 from public.sessions s where s.package_id = p.id and s.session_type ~* 'couple|cpl') as booked_couple,
    coalesce(nullif(upper(to_jsonb(p) ->> 'currency'), ''), 'INR') as currency,
    (to_jsonb(t) ->> 'individual_session_price')::numeric as own, t.is_active is false as off, coalesce(t.designation, '') ~* 'psychiatr' as psychiatrist
  from public.packages p join public.psychologists t on t.id = p.psychologist_id
 where p.is_active is not false
 order by p.psychologist_id, p.id`;

const rupees = (n) => (n === null ? 'no price' : `₹${Number(n)}`);

/** What is wrong with one plan, in words. */
function wrongWith(p) {
  const wrong = [];
  const couple = /couple|cpl/i.test(p.type);
  const inRupees = p.currency === 'INR';
  if (inRupees && !(Number(p.price) > 0)) wrong.push('no price or ₹0');
  if (!couple && (p.named_couple || p.booked_couple)) wrong.push(`a couple's? by ${[p.named_couple && 'its name', p.booked_couple && 'a session booked with it'].filter(Boolean).join(' and ')}`);
  if (couple && p.named_one && !p.named_couple) wrong.push("one person's? by its name");
  if (inRupees && p.type === 'individual' && Number(p.sessions) === 1 && Number(p.price) > 0 && !p.psychiatrist) {
    if (!(Number(p.own) > 0)) wrong.push('the therapist has no price');
    else if (Number(p.own) !== Number(p.price)) wrong.push(`another price than the therapist's ₹${Number(p.own)}`);
  }
  return wrong;
}

async function run(options) {
  const { out } = options;
  let found = 0;
  const code = await runCommand({ ...options, name: 'list-wrong-plans' }, async (client) => {
    await client.query('begin transaction read only');
    const { rows } = await client.query(PLANS);
    await client.query('rollback');
    const list = rows.map((p) => ({ p, wrong: wrongWith(p) })).filter((x) => x.wrong.length);
    found = list.length;
    list.forEach(({ p, wrong }) => out(`plan ${p.id}, therapist ${p.therapist}${p.off ? ' (switched off)' : ''}: ${p.type || 'no type'}, ${p.sessions} session${Number(p.sessions) === 1 ? '' : 's'}, ${p.currency === 'INR' ? rupees(p.price) : `${p.currency} ${Number(p.price)}`}: ${wrong.join('; ')}`));
    const count = (what) => list.filter((x) => x.wrong.some((w) => w.startsWith(what))).length;
    out(`${rows.length} plans that can be booked were looked at, ${found} to look at. Nothing was changed.`);
    out(`₹0: ${count('no price or')}. A couple's as one person's: ${count("a couple's?")}. One person's as a couple's: ${count("one person's?")}. Another price: ${count('another price')}. The therapist has no price: ${count('the therapist has')}.`);
    return 0;
  });
  return code ? 2 : Number(found > 0);
}

module.exports = { run, wrongWith };

if (require.main === module) start(run);
