#!/usr/bin/env node
/**
 * Gives two of the therapists of koott.in a made-up login on the beta, so that the therapist's pages can
 * be tried (story 10.2, gap 23): the first psychologist and the first psychiatrist of
 * data/koott-therapists.json. Run after importKoottTherapists.js; safe to run again.
 *
 *   node scripts/beta/therapistLogins.js
 *
 * The address is the made-up one of the import, <slug>@therapists.koott.invalid. The password is
 * DEMO_USERS_PASSWORD, as for the staff. Neither is the person's own, and no password is printed.
 */
if (require.main === module) { require('dotenv').config({ quiet: true }); require('../footer/footerData').stopOnProduction(); }
const { DATA, DOMAIN, isPsychiatrist } = require('../importKoottTherapists');

/** By the list and not by the database: staff may put the therapists in another order there. */
const chosen = (data = DATA) => {
  const all = [...data].sort((a, b) => a.display_order - b.display_order);
  return [['psychologist', all.find((t) => !isPsychiatrist(t))], ['psychiatrist', all.find(isPsychiatrist)]].map(([label, t]) => ({ label, email: `${t.slug}${DOMAIN}` }));
};

async function main() {
  const { supabaseAdmin } = require('../../config/supabase');
  await require('../footer/footerData').stopByMark(supabaseAdmin);
  const { hashPassword, comparePassword } = require('../../utils/helpers');
  const { validatePassword } = require('../../utils/passwordPolicy');
  const password = process.env.DEMO_USERS_PASSWORD;
  if (!password || !validatePassword(password).valid) throw new Error('DEMO_USERS_PASSWORD is not set, or koott-b would not accept it as a password');
  for (const { label, email } of chosen()) {
    const { data: is } = await supabaseAdmin.from('psychologists').select('password_hash').eq('email', email).maybeSingle();
    if (is?.password_hash && await comparePassword(password, is.password_hash)) { console.log(`  ${label.padEnd(14)} ${email}  /psychologist, as before`); continue; }
    const { data, error } = await supabaseAdmin.from('psychologists').update({ password_hash: await hashPassword(password), updated_at: new Date().toISOString() }).eq('email', email).select('password_hash');
    if (error) throw new Error(`${email}: ${error.message}`);
    if (data?.length !== 1 || !await comparePassword(password, data[0].password_hash)) throw new Error(`${email} is not here; run importKoottTherapists.js first`);
    console.log(`  ${label.padEnd(14)} ${email}  /psychologist`);
  }
}

module.exports = { chosen };

if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
