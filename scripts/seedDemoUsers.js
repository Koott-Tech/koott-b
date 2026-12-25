#!/usr/bin/env node
/**
 * Demo LOGIN accounts — one for every dashboard, so each can be opened and checked.
 *
 *   superadmin      /superadmin        admin            /admin
 *   finance         /finance           marketing        /marketing
 *   operations       /operations
 *   hr              /hr                staff            /staff (tasks only)
 *   client (India)  /profile           client (Dubai)   /profile  — emails/WhatsApp in Gulf time
 *   therapist       /psychologist      (demo therapist Rahul Nair)
 *   psychiatrist    /psychologist      (demo psychiatrist Vishnu Prasad, 15/30-min consults)
 *
 * All emails are on demo.koott.invalid — a reserved TLD that can never receive
 * mail. The two therapist logins are added to the demo profiles created by
 * seedDemoTherapists.js (run that first). NOT for production: remove before launch.
 *
 * Usage (from backend/):
 *   node scripts/seedDemoUsers.js           create / refresh the accounts (safe to re-run; resets the password)
 *   node scripts/seedDemoUsers.js --list    show what exists
 *   node scripts/seedDemoUsers.js --remove  delete the demo users + clients, clear the demo therapists' logins
 *
 * Password: DEMO_USERS_PASSWORD in backend/.env — required to create accounts; never
 * committed (these include a superadmin login).
 */

require('dotenv').config();
require('./footer/footerData').stopOnProduction(); // never production; before any client
const { supabaseAdmin } = require('../config/supabase');
const { hashPassword, comparePassword } = require('../utils/helpers');
const { validatePassword } = require('../utils/passwordPolicy');

const DOMAIN = '@demo.koott.invalid';
const PASSWORD = process.env.DEMO_USERS_PASSWORD;
if (!PASSWORD && !process.argv.includes('--list') && !process.argv.includes('--remove')) {
  console.error('Set DEMO_USERS_PASSWORD in backend/.env before creating demo accounts.');
  process.exit(1);
}

const STAFF = [
  { email: `demo.superadmin${DOMAIN}`, role: 'superadmin', name: 'Demo Superadmin', dashboard: '/superadmin' },
  { email: `demo.admin${DOMAIN}`, role: 'admin', name: 'Demo Admin', dashboard: '/admin' },
  { email: `demo.finance${DOMAIN}`, role: 'finance', name: 'Demo Finance', dashboard: '/finance' },
  { email: `demo.marketing${DOMAIN}`, role: 'marketing', name: 'Demo Marketing', dashboard: '/marketing' },
  { email: `demo.operations${DOMAIN}`, role: 'operations', name: 'Demo Operations', dashboard: '/operations' },
  { email: `demo.hr${DOMAIN}`, role: 'hr', name: 'Demo HR', dashboard: '/hr' },
  { email: `demo.staff${DOMAIN}`, role: 'staff', name: 'Demo Developer', dashboard: '/staff' },
];

// The phone numbers are from the range Britain's Ofcom keeps for films and examples (07700 900000 to
// 900999), so they ring nobody. India has no such range.
const CLIENTS = [
  { email: `demo.client${DOMAIN}`, first: 'Demo', last: 'Client', phone: '+447700900001', timeZone: 'Asia/Kolkata', label: 'client (India)' },
  { email: `demo.client.dubai${DOMAIN}`, first: 'Demo', last: 'Client Dubai', phone: '+447700900002', timeZone: 'Asia/Dubai', label: 'client (Dubai)' },
];

// Anjali Menon's login now uses a real inbox (Google Calendar testing), so the demo
// therapist login is Rahul Nair; matching is by demo email, so Anjali is never touched.
const THERAPISTS = [
  { email: `rahul.nair${DOMAIN}`, label: 'therapist' },
  { email: `vishnu.prasad${DOMAIN}`, label: 'psychiatrist' },
];

const stamp = () => new Date().toISOString();
const allUserEmails = [...STAFF, ...CLIENTS].map((a) => a.email);

/** Does the row hold these values already? Then it is left alone, so a second run changes nothing. */
const holds = (row, want) => Object.entries(want).every(([k, v]) => ['updated_at', 'password_hash'].includes(k) || row[k] === v);

async function upsertUser({ email, role, name, phone }, passwordHash) {
  const { data: existing, error: readErr } = await supabaseAdmin.from('users').select('id, role, name, phone_number, is_active, password_hash').eq('email', email).maybeSingle();
  if (readErr) throw readErr;
  const fields = { password_hash: passwordHash, role, name, phone_number: phone || null, is_active: true, updated_at: stamp() };
  if (existing) {
    if (holds(existing, fields) && existing.password_hash && await comparePassword(PASSWORD, existing.password_hash)) return existing.id;
    const { error } = await supabaseAdmin.from('users').update(fields).eq('id', existing.id);
    if (error) throw error;
    return existing.id;
  }
  const { data, error } = await supabaseAdmin
    .from('users')
    .insert({ email, ...fields, created_at: stamp() })
    .select('id')
    .single();
  if (error) throw error;
  return data.id;
}

async function upsertClientProfile(userId, c) {
  const { data: existing, error: readErr } = await supabaseAdmin.from('clients').select('*').eq('user_id', userId).maybeSingle();
  if (readErr) throw readErr;
  const fields = {
    first_name: c.first, last_name: c.last, email: c.email, phone_number: c.phone,
    terms_accepted: true, therapy_agreement_accepted: true, updated_at: stamp(),
  };
  const withZone = { ...fields, time_zone: c.timeZone };
  if (existing && holds(existing, withZone)) return;
  const write = async (row) => (existing
    ? supabaseAdmin.from('clients').update(row).eq('id', existing.id)
    : supabaseAdmin.from('clients').insert({ user_id: userId, ...row, created_at: stamp() }));
  let { error } = await write(withZone);
  if (error && /time_zone/.test(error.message || '')) ({ error } = await write(fields)); // before migration 0005
  if (error) throw error;
}

/** The same check login runs: stored hash vs the password. */
async function verify(table, email) {
  const { data } = await supabaseAdmin.from(table).select('id, password_hash').eq('email', email).maybeSingle();
  return Boolean(data?.password_hash) && comparePassword(PASSWORD, data.password_hash);
}

async function seed() {
  const policy = validatePassword(PASSWORD);
  if (!policy.valid) {
    console.error('Password does not meet the site policy:', policy.errors.join('; '));
    process.exit(1);
  }
  const passwordHash = await hashPassword(PASSWORD);
  const rows = [];

  for (const s of STAFF) {
    try {
      await upsertUser(s, passwordHash);
      rows.push([s.role, s.email, s.dashboard, await verify('users', s.email) ? 'ok' : 'CHECK FAILED']);
    } catch (e) {
      rows.push([s.role, s.email, s.dashboard, `NOT CREATED: ${e.message}`]);
    }
  }

  for (const c of CLIENTS) {
    try {
      const userId = await upsertUser({ email: c.email, role: 'client', name: `${c.first} ${c.last}`, phone: c.phone }, passwordHash);
      await upsertClientProfile(userId, c);
      rows.push([c.label, c.email, '/profile', await verify('users', c.email) ? 'ok' : 'CHECK FAILED']);
    } catch (e) {
      rows.push([c.label, c.email, '/profile', `NOT CREATED: ${e.message}`]);
    }
  }

  for (const t of THERAPISTS) {
    const { data, error } = await supabaseAdmin
      .from('psychologists')
      .update({ password_hash: passwordHash, updated_at: stamp() })
      .eq('email', t.email)
      .select('id');
    if (error) rows.push([t.label, t.email, '/psychologist', `NOT SET: ${error.message}`]);
    else if (!data?.length) rows.push([t.label, t.email, '/psychologist', 'not here (seedDemoTherapists.js makes the profile)']);
    else rows.push([t.label, t.email, '/psychologist', await verify('psychologists', t.email) ? 'ok' : 'CHECK FAILED']);
  }

  console.log('\nDemo logins (the password is the one in DEMO_USERS_PASSWORD):\n');
  rows.forEach(([role, email, dash, status]) => console.log(`  ${role.padEnd(18)} ${email.padEnd(40)} ${dash.padEnd(17)} ${status}`));
  console.log('\nThese are test accounts. Remove before launch: node scripts/seedDemoUsers.js --remove\n');
  if (rows.some(([, , , status]) => /^(NOT |CHECK )/.test(status))) process.exit(1);
}

async function list() {
  const { data: users } = await supabaseAdmin.from('users').select('email, role, is_active').in('email', allUserEmails);
  const { data: psychs } = await supabaseAdmin.from('psychologists').select('email, password_hash').in('email', THERAPISTS.map((t) => t.email));
  (users || []).forEach((u) => console.log(`  ${u.role.padEnd(16)} ${u.email}${u.is_active === false ? ' (inactive)' : ''}`));
  (psychs || []).forEach((p) => console.log(`  ${'psychologist'.padEnd(16)} ${p.email}${p.password_hash ? '' : ' (no login)'}`));
  if (!(users || []).length) console.log('  (no demo users)');
}

async function remove() {
  const { data: users } = await supabaseAdmin.from('users').select('id').in('email', allUserEmails);
  const ids = (users || []).map((u) => u.id);
  if (ids.length) {
    const { error: cErr } = await supabaseAdmin.from('clients').delete().in('user_id', ids);
    if (cErr) console.warn('client profiles not removed:', cErr.message);
    const { error: uErr } = await supabaseAdmin.from('users').delete().in('id', ids);
    if (uErr) { console.error('remove failed:', uErr.message); process.exit(1); }
  }
  await supabaseAdmin.from('psychologists').update({ password_hash: null }).in('email', THERAPISTS.map((t) => t.email));
  console.log(`removed ${ids.length} demo user(s); demo therapist logins cleared`);
}

(async () => {
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  const argv = process.argv.slice(2);
  if (argv.includes('--list')) await list();
  else if (argv.includes('--remove')) await remove();
  else await seed();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
