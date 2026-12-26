/**
 * What only the user or the team has, for scripts/production/settings.js: what each value is, where it is
 * found today, and whether it has the right form. No sentence here ever repeats a value.
 *
 *   ASKED   [{ name, what, where, clean(text), wrong(value, others), later, extra, file, many }]
 *     clean   what was typed → what is stored      wrong   a plain sentence, or null
 *     later   the release goes out without it, and it is missed afterwards
 *     extra   only `type` asks for it, never `ask`
 *     file    the path of a file is typed, and what the file says is stored
 *     many    several entries, one after the other
 *   wrongIn(asked, value, others)   every rule for one value; `others(name)` is what is stored under api/
 *   readKeyFile(typed)              { value } or { wrong }
 *   readOldAddress(typed, password) { value }, { wrong } or { password: true }: the password has to be asked for
 *   projectOf(...)                  the short name of the Supabase project in an address or a key
 *
 * Where a value stands today is written in koott-backend's code (it reads the setting of that name, and runs
 * at Render) and in the guide of the switch. Whether it is really there, only the user can see.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const env = require('../../config/env');
const { isValidEmail } = require('../../utils/emailAddress');
const { passwordIn } = require('../settings/shared');

const LIVE = env.KNOWN_PRODUCTION_SUPABASE_REFS;
/** Parameter Store's ordinary size. */
const LONGEST = 4096;
const ONLY_THERE = ' Only if it is there.';
const render = (name, more = '') => `Render, the service of Koott's old backend, its setting ${name}.${more}`;

// ── Forms ────────────────────────────────────────────────────────────────────────
const isAddress = (text) => isValidEmail(text) && !/[<>"'(),;:]/.test(text);
const oneAddress = (v) => (isAddress(v) ? null : 'That is not one mail address, such as name@example.com.');
const addresses = (v) => (v.split(',').every(isAddress) ? null : 'One of these is not a mail address, such as name@example.com. Put a comma between two addresses.');
const tidyList = (t) => t.split(',').map((x) => x.trim()).filter(Boolean).join(',');

/** What a key of Supabase says about itself: the older ones are signed texts whose middle part can be read. */
function insideKey(key) {
  try { return JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8')) || {}; } catch (_) { return {}; }
}
const projectOf = {
  url: (v) => /^https:\/\/([a-z0-9]+)\.supabase\.co$/.exec(v || '')?.[1] || null,
  key: (v) => insideKey(v || '').ref || null,
  database: (v) => { try { const u = new URL(v); return /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)?.[1] || /^[a-z_]+\.([a-z0-9]+)$/.exec(u.username)?.[1] || null; } catch (_) { return null; } },
};
const otherProject = (mine, others) => {
  const [url, key] = [projectOf.url(others('SUPABASE_URL')), projectOf.key(others('SUPABASE_SERVICE_ROLE_KEY')) || projectOf.key(others('SUPABASE_ANON_KEY'))];
  return mine && [url, key].some((p) => p && p !== mine) ? 'That belongs to another Supabase project than what is stored already. All of them have to be from the live project. Was the stored one wrong? Then replace that one first, with the command type.' : null;
};
const supabaseKey = (role, start, title) => (v, others) => {
  if (v.startsWith(start)) return null;
  const { role: is, ref } = insideKey(v);
  if (!is) return `That is not the ${title} of Supabase. It is one long text that begins with eyJ or ${start}.`;
  if (is !== role) return `That is another key of Supabase, not the ${title}.`;
  if (!LIVE.includes(ref)) return 'That key is not from a live Supabase project of Koott.';
  return otherProject(ref, others);
};

function phone(v) {
  if (/^\+?\d{10}$/.test(v)) return 'Write the number with its country code, for India +91 and then the ten digits.';
  return /^\+\d+$/.test(v) && parsePhoneNumberFromString(v)?.isValid() ? null : 'That is not a phone number with its country code, for India +91 and then the ten digits.';
}

// ── The list, in the order in which the values are found ─────────────────────────
const ASKED = [
  { name: 'RAZORPAY_PROD_KEY_ID', what: 'The live key id of Razorpay. It begins with rzp_live_.', where: render('RAZORPAY_PROD_KEY_ID'),
    wrong: (v) => (/^rzp_live_[A-Za-z0-9]+$/.test(v) ? null : /^rzp_test_/.test(v) ? 'That is a test key. Here only the live key is right; it begins with rzp_live_.' : 'That is not a live key id of Razorpay. It begins with rzp_live_.') },
  { name: 'RAZORPAY_PROD_KEY_SECRET', what: 'The secret that belongs to that live key id.', where: render('RAZORPAY_PROD_KEY_SECRET'),
    wrong: (v) => (/rzp_(live|test)_/.test(v) ? 'That is a key id of Razorpay, not the secret that belongs to it.' : null) },
  { name: 'RAZORPAY_PROD_WEBHOOK_SECRET', what: 'The secret of the NEW webhook entry at Razorpay, the one for https://api.koott.in/api/payment/webhook. At least 32 characters, without spaces. Type the same here and there.', where: 'You make it yourself, for instance with the password manager: a new password of 40 letters and digits, kept there. Then Razorpay\'s dashboard, live mode, "Account & Settings", "Webhooks", the new entry. Not the secret of the old entry. The new entry stays "Disabled" until the opening day.',
    wrong: (v) => (/rzp_(live|test)_/.test(v) ? 'That is a key id of Razorpay, not the secret of a webhook.' : v.length < 32 ? 'That is shorter than 32 characters. Let the password manager make a longer one, and put the same one into the new entry at Razorpay.' : null) },
  { name: 'SUPABASE_URL', what: 'The address of the live Supabase project, for the files. It looks like https://….supabase.co.', where: render('SUPABASE_URL', ' It may also be called NEXT_PUBLIC_SUPABASE_URL there. The old portal at Vercel has it as NEXT_PUBLIC_SUPABASE_URL.'),
    clean: (t) => t.replace(/\/$/, ''),
    wrong: (v, others) => (!projectOf.url(v) ? 'That is not the address of a Supabase project. It looks like https://….supabase.co, with nothing after it.' : !LIVE.includes(projectOf.url(v)) ? 'That is not a live Supabase project of Koott.' : otherProject(projectOf.url(v), others)) },
  { name: 'SUPABASE_ANON_KEY', what: 'The public key of the live Supabase project ("anon").', where: render('SUPABASE_ANON_KEY', ' It may also be called NEXT_PUBLIC_SUPABASE_ANON_KEY there, and at Vercel it is.'),
    wrong: supabaseKey('anon', 'sb_publishable_', 'public key ("anon")') },
  { name: 'SUPABASE_SERVICE_ROLE_KEY', what: 'The secret key of the live Supabase project ("service_role"). It opens everything there.', where: render('SUPABASE_SERVICE_ROLE_KEY'),
    wrong: supabaseKey('service_role', 'sb_secret_', 'secret key ("service_role")') },
  { name: 'GOOGLE_CLIENT_ID', what: 'The Google client for calendars and Meet, the same as today: only that one can open the therapists\' sheets.', where: render('GOOGLE_CLIENT_ID', ' Also Google Cloud console, "APIs & Services", "Credentials".'),
    wrong: (v) => (/^[\w-]+\.apps\.googleusercontent\.com$/.test(v) ? null : 'That is not the id of a Google client. It ends in .apps.googleusercontent.com.') },
  { name: 'GOOGLE_CLIENT_SECRET', what: 'The secret of that Google client.', where: render('GOOGLE_CLIENT_SECRET'),
    wrong: (v) => (/googleusercontent\.com$/.test(v) || /^[{[]/.test(v) ? 'That is not the secret of the Google client, but its id or a file.' : null) },
  { name: 'EMAIL_USER', what: 'The mailbox that Koott sends from, one mail address.', where: render('EMAIL_USER'), wrong: oneAddress },
  { name: 'EMAIL_PASSWORD', what: 'The password of that mailbox for programs (Google calls it "app password").', where: render('EMAIL_PASSWORD'),
    clean: (t) => (/^[a-z]{4}(\s[a-z]{4}){3}$/.test(t) ? t.replace(/\s/g, '') : t) }, // Google shows it in four groups
  { name: 'INTERAKT_API_KEY', what: 'The key of Interakt, which sends the WhatsApp messages.', where: render('INTERAKT_API_KEY'), clean: (t) => t.replace(/^Basic\s+/i, '') },
  { name: 'COMPANY_ADMIN_EMAIL', what: 'Who gets the staff copies of booking and sign-up mails. Several with a comma between them.', where: render('COMPANY_ADMIN_EMAIL', ' Or the team decides anew.'), clean: tidyList, wrong: addresses },
  { name: 'ASSESSMENT_REPORT_EMAIL', what: 'Which staff get each assessment report. It is health data. Several with a comma between them.', where: render('ASSESSMENT_REPORT_EMAIL', ' If it is not there, the team decides.'), clean: tidyList, wrong: addresses },
  { name: 'DAILY_REPORT_RECIPIENTS', what: 'Who gets the daily booking report at midnight. Several with a comma between them.', where: render('DAILY_REPORT_RECIPIENT', ' There it has no S at its end. If it is not there, the team decides.'), clean: tidyList, wrong: addresses },
  { name: 'DAILY_REPORT_ALERT_RECIPIENTS', what: 'Who is told when the daily booking report could not be made or sent. Several with a comma between them.', where: 'The team decides. The old backend has no setting for it.', clean: tidyList, wrong: addresses },
  { name: 'OPERATIONS_WHATSAPP_NUMBER', what: 'The WhatsApp number of the operations team, with its country code, for India +91.', where: render('OPERATIONS_WHATSAPP_NUMBER', ' Or ask the operations team.'),
    clean: (t) => { const n = t.replace(/[\s\-().]/g, ''); return /^\d{11,}$/.test(n) ? `+${n}` : n; }, wrong: phone },
  { name: 'SHARE_TASKS_SINCE', what: 'The day on which the new system opens, written as 2027-01-31. It can be typed again later when the day changes.', where: 'You and the team decide it. Without a day the release does not start.',
    wrong: (v) => (env.check({ SHARE_TASKS_SINCE: v }).some((p) => p.name === 'SHARE_TASKS_SINCE') ? 'That is not a day written as 2027-01-31.' : null) },
  { name: 'KNOWN_PASSWORD_RULES', many: true, what: 'The standard passwords that were ever given out. Koott does not accept them any more. Type one, then Enter, then the next one.', where: 'Staff tell you in person. Nobody writes them in a message.',
    wrong: (v) => (env.check({ KNOWN_PASSWORD_RULES: v }).some((p) => p.name === 'KNOWN_PASSWORD_RULES') ? 'That cannot be used as a password rule. A { or } has a meaning of its own here: write it twice.' : null) },
  { name: 'GOOGLE_SERVICE_ACCOUNT_JSON', file: true, later: true, what: 'The key file of Google\'s service account. Drag the downloaded file from the Finder into this window, then Enter. The file is only read.', where: 'Render, the service of Koott\'s old backend, its secret file google-service-account.json, saved as a file on this Mac. Delete that file afterwards.',
    wrong: (v) => { try { return keyFileWrong(JSON.parse(v)); } catch (_) { return NOT_JSON; } } },
  { name: 'PAYMENT_ALERT_EMAIL', later: true, what: 'Who is told about problems with a payment, one mail address. Without it: COMPANY_ADMIN_EMAIL.', where: 'The team decides. The old backend has no setting of this name.', wrong: oneAddress },
  { name: 'OVERBOOKING_ALERT_EMAIL', later: true, what: 'Who is told when a time was booked twice. Several with a comma between them. Without it: COMPANY_ADMIN_EMAIL.', where: render('OVERBOOKING_ALERT_EMAIL', ' If it is not there, the team decides.'), clean: tidyList, wrong: addresses },
  { name: 'CRAWLER_ALERT_RECIPIENTS', later: true, what: 'Who is told each day which sessions have no link. Several with a comma between them. Without it: COMPANY_ADMIN_EMAIL.', where: render('CRAWLER_ALERT_RECIPIENTS', ' If it is not there, the team decides.'), clean: tidyList, wrong: addresses },
  { name: 'EMAIL_REPLY_TO', extra: true, what: 'The mail address that answers go to. Without it: the mailbox that Koott sends from.', where: render('EMAIL_REPLY_TO', ' Only if it is there.'), wrong: oneAddress },
  { name: 'EMAIL_FROM', extra: true, what: 'The mail address that people see as the sender. Without it: the mailbox that Koott sends from.', where: render('EMAIL_FROM', ONLY_THERE), wrong: oneAddress },
  { name: 'SMTP_HOST', extra: true, what: 'The name of the mail server, only when mail does not go through Gmail.', where: render('SMTP_HOST', ' Only if it is there.'),
    wrong: (v) => (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(v) ? null : 'That is not the name of a mail server, such as smtp.example.com.') },
  { name: 'SMTP_PORT', extra: true, what: 'The port of that mail server. Without it: 587. It counts only together with SMTP_HOST.', where: render('SMTP_PORT', ONLY_THERE),
    wrong: (v) => (/^\d+$/.test(v) && v >= 1 && v <= 65535 ? null : 'That is not the number of a port, such as 465.') },
  { name: 'SMTP_SECURE', extra: true, what: 'Whether that mail server wants a sealed line from the start: on or off. Without it: off. With the port 465: on.', where: render('SMTP_SECURE', `${ONLY_THERE} There it says true or false; that is taken too.`),
    clean: (t) => ({ true: 'on', false: 'off' })[t.toLowerCase()] || t.toLowerCase(), wrong: (v) => (['on', 'off'].includes(v) ? null : 'Only on or off is right here.') },
  ...Object.entries({ BOOKING_CONFIRMATION: 'the booking confirmation', SESSION_NOTIFICATION: 'a new session, to the therapist', RESCHEDULED: 'a session that was moved', SESSION_FOLLOW_UP: 'the message after a session', SESSION_REMINDER: 'the reminder before a session' })
    .map(([type, title]) => [`INTERAKT_TPL_${type}`, title]).map(([name, title]) => ({ name, extra: true, what: `The name of Interakt's template for ${title}. Without it: ${env.SETTINGS.find((s) => s.name === name).default}, as in the old backend.`, where: render(name, ONLY_THERE),
      wrong: (v) => (/^[\w-]+$/.test(v) ? null : 'That is not the name of a template: letters, digits and _ only.') })),
].map((a) => ({ clean: (t) => t, wrong: () => null, ...a, secret: Boolean(env.SETTINGS.find((s) => s.name === a.name).secret) }));

function wrongIn(asked, value, others = () => undefined) {
  if (!asked.many && !asked.file && /\s/.test(value)) return 'That has a space or a line break in it.';
  if (value.includes('stand-in-')) return 'That is one of the made-up values of the beta.';
  if (Buffer.byteLength(value) > LONGEST) return 'That is too long to be stored.';
  return asked.wrong(value, others);
}

// ── The key file ─────────────────────────────────────────────────────────────────
const NOT_JSON = 'That file is not JSON, so it is not the key file.';
function keyFileWrong(key) {
  if (key?.web || key?.installed) return 'That is the file of a Google client, not of the service account.';
  return key?.type === 'service_account' && isAddress(String(key.client_email || '')) && /-----BEGIN PRIVATE KEY-----/.test(String(key.private_key || ''))
    ? null : 'That is JSON, but not the key file of a Google service account.';
}
function readKeyFile(typed) {
  if (/^\s*\{/.test(typed)) return { wrong: 'That is the text of the file. The file itself is wanted: drag it from the Finder into this window.' };
  // The Terminal writes a dragged file with a \ before each space, or in quotes.
  const quoted = /^(['"])(.*)\1$/.exec(typed.trim());
  const file = (quoted ? quoted[2] : typed.trim().replace(/\\(.)/g, '$1')).replace(/^~(?=\/)/, os.homedir());
  let text;
  try {
    if (!path.isAbsolute(file) || !fs.statSync(file).isFile() || fs.statSync(file).size > 100000) throw new Error('not such a file');
    text = fs.readFileSync(file, 'utf8');
  } catch (_) { return { wrong: 'There is no such file, or it cannot be read. Drag it from the Finder into this window.' }; }
  let key;
  try { key = JSON.parse(text); } catch (_) { return { wrong: NOT_JSON }; }
  const wrong = keyFileWrong(key);
  return wrong ? { wrong } : { value: JSON.stringify(key) }; // one line, as config/env.js wants it
}

// ── The login of the live database ───────────────────────────────────────────────
/** The end that koott-b wants for the old side (infra/README.md, "The certificate of the database"). */
const OLD_END = '?sslmode=verify-full&sslrootcert=/app/certs/supabase-root-2021.crt';
const PLACE_OF_PASSWORD = /\[YOUR[-_ ]PASSWORD\]/i;
function readOldAddress(typed, password) {
  const no = (wrong) => ({ wrong });
  let text = typed.trim();
  if (PLACE_OF_PASSWORD.test(text)) {
    if (!password) return { password: true };
    text = text.replace(PLACE_OF_PASSWORD, () => encodeURIComponent(password));
  }
  const spoilt = 'That is not an address of a database. It begins with postgresql:// . Does the password have special signs? Then leave [YOUR-PASSWORD] in the address as Supabase shows it, and the password is asked for by itself.';
  let u;
  try { u = new URL(text); } catch (_) { return no(spoilt); }
  if (!/^postgres(ql)?:$/.test(u.protocol) || u.hash || (u.pathname + u.search).includes('@')) return no(spoilt);
  if (!LIVE.includes(projectOf.database(text))) return no('That is not a live Supabase project of Koott.');
  if (!/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(u.hostname)) return no('That is not the "Session pooler". Amazon does not reach the direct address. In Supabase: "Connect", then "Session pooler".');
  if (u.port !== '5432') return no('That is the "Transaction pooler". Take the "Session pooler", with the port 5432.');
  if (!/^postgres\./.test(u.username)) return no('That is not the login postgres, which owns the tables.');
  if (u.pathname !== '/postgres') return no('That does not name the database postgres at its end.');
  const word = passwordIn(text) || '';
  if (/^\[.*\]$/s.test(word.trim())) return no('The password stands in square brackets. They belong to the words [YOUR-PASSWORD] and not to the password: give it without them.');
  if (word !== word.trim()) return no('The password has a space at its start or end. That comes along easily when it is copied, and the database would not take it: give it without.');
  if (!word) return no('The password is missing in it, or has a sign that has to be written in another way. Leave [YOUR-PASSWORD] in the address, and the password is asked for by itself.');
  if (u.search && u.search !== OLD_END) return no('Leave away everything from the question mark on. The right end is added by itself.');
  return { value: `${text.replace(/\?.*$/, '')}${OLD_END}` };
}

module.exports = { ASKED, wrongIn, readKeyFile, readOldAddress, projectOf };
