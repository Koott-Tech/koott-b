/**
 * Create (or reset) a marketing-dashboard login — role "marketing", totals only.
 *
 *   node scripts/createMarketingUser.js <email> ["Full name"]
 *
 * A strong random password is generated and printed once; set
 * MARKETING_USER_PASSWORD to choose it instead (it is then not printed; staging needs it). Running it again for the same
 * email resets that account's password. Sign in at /marketing/login.
 */

require('dotenv').config();
const { hash } = require('../utils/passwordHash');
const { supabaseAdmin } = require('../config/supabase');
const { makePassword } = require('../utils/makePassword');
const { isValidEmail } = require('../utils/emailAddress');

(async () => {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  const name = process.argv[3] || 'Koott Marketing';
  if (!isValidEmail(email)) {
    console.error('Usage: node scripts/createMarketingUser.js <email> ["Full name"]');
    process.exit(1);
  }
  // Staging holds made-up people only, and what is printed there stands in a log (story 10.2).
  const staging = String(process.env.KOOTT_ENV).trim().toLowerCase() === 'staging';
  if (staging && (!/\.invalid$/.test(email) || !process.env.MARKETING_USER_PASSWORD)) {
    console.error('On staging the address ends in .invalid and the password comes from MARKETING_USER_PASSWORD. Nothing done.');
    process.exit(1);
  }
  const password = process.env.MARKETING_USER_PASSWORD || makePassword();

  const { data: existing, error: findError } = await supabaseAdmin.from('users').select('id, role').eq('email', email).maybeSingle();
  if (findError) { console.error('❌', findError.message); process.exit(1); }
  if (existing && !['marketing'].includes(existing.role)) {
    console.error(`❌ ${email} already exists with role "${existing.role}". Use a different email.`);
    process.exit(1);
  }

  const row = { email, name, role: 'marketing', password_hash: await hash(password), is_active: true };
  const { error } = existing
    ? await supabaseAdmin.from('users').update(row).eq('id', existing.id)
    : await supabaseAdmin.from('users').insert([row]);
  if (error) { console.error('❌', error.message); process.exit(1); }

  console.log(`✅ Marketing login ${existing ? 'reset' : 'created'}`);
  console.log(`   Email:    ${email}`);
  console.log(process.env.MARKETING_USER_PASSWORD ? '   Password: the one in MARKETING_USER_PASSWORD' : `   Password: ${password}`);
  console.log(`   Sign in at /marketing/login.${process.env.MARKETING_USER_PASSWORD ? '' : ' Store the password somewhere safe — it is not shown again.'}`);
  process.exit(0);
})();
