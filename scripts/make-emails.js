#!/usr/bin/env node
/**
 * Shows every kind of email that this koott-b makes, with made-up people (switch guide, page 1.22). Nothing is
 * sent, and no connection to any computer is possible while they are made.
 *
 *   node scripts/make-emails.js                       one page with an index and every email, on standard output:
 *                                                     node scripts/make-emails.js > emails.html
 *   node scripts/make-emails.js --to-folder=<new>     the same page as index.html, and each email and attachment as a file
 *
 *   node scripts/make-emails.js send --to=<address>   SENDS one of each to that one address, through the mail server
 *                                                     of the settings. Started by a person only
 *   node scripts/make-emails.js send --to-ourselves   the same, to the mailbox that koott-b sends from (EMAIL_USER):
 *                                                     for AWS, where a typed address stays readable in the task
 *   --allow-production   needed for `send` in production
 *
 * The kinds stand in scripts/emails/catalogue.js. The page names for each: the kind, for whom it is, its subject
 * and what sends it. Reads no table; an address is never printed.
 *
 * Exit code: 0 all made, or all sent; 1 some were not; 2 refused, nothing was done.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

const USAGE = 'Usage: make-emails.js [--to-folder=<new folder>] | make-emails.js send --to=<one address>|--to-ourselves [--allow-production]';
/** So that koott-b's files load on a Mac without settings. A setting that is there stays. Keys are random: none stands in the code. */
const MADE_UP = {
  FRONTEND_URL: 'https://koott.example', SUPABASE_URL: 'http://127.0.0.1:9', NODE_ENV: 'development',
  EMAIL_USER: 'koott@example.com', COMPANY_ADMIN_EMAIL: 'staff@example.com',
  ...Object.fromEntries(['SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET', 'RAZORPAY_TEST_KEY_ID', 'RAZORPAY_TEST_KEY_SECRET']
    .map((name) => [name, crypto.randomBytes(16).toString('hex')])),
};

/** No connection can be opened, and koott-b's own log lines stay away. Answers what undoes it. */
function sealed(env) {
  const { connect } = net.Socket.prototype;
  const { fetch } = globalThis;
  const words = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map((k) => [k, console[k]]));
  const before = Object.fromEntries(['EMAILS_OFF', 'LOG_LEVEL', ...Object.keys(MADE_UP)].map((k) => [k, env[k]]));
  net.Socket.prototype.connect = () => { throw new Error('no connection while the emails are made'); };
  // An answer, not a failure: the database client would try a failed connection again for seconds.
  globalThis.fetch = async () => new Response('{"message":"no database while the emails are made"}', { status: 400, headers: { 'content-type': 'application/json' } });
  Object.keys(words).forEach((k) => { console[k] = () => {}; });
  Object.entries(MADE_UP).forEach(([k, v]) => { if (!env[k]) env[k] = v; });
  // Loading utils/emailService.js asks the mail server whether it is there; not with this.
  Object.assign(env, { EMAILS_OFF: 'true', LOG_LEVEL: 'silent' });
  return () => {
    net.Socket.prototype.connect = connect;
    globalThis.fetch = fetch;
    Object.assign(console, words);
    Object.entries(before).forEach(([k, v]) => { if (v === undefined) delete env[k]; else env[k] = v; });
  };
}

/** { emails: [{ kind, to, when, mail }], failed: [kind: why] }. */
async function makeAll(kinds) {
  const emailService = require('../utils/emailService');
  const security = require('../utils/securityNotifications');
  let made = [];
  const collector = { sendMail: async (mail) => { made.push(mail); return { messageId: 'made-up', accepted: [].concat(mail.to), rejected: [] }; } };
  emailService.transporter = collector;
  security.emailTransporter = collector;
  const emails = [];
  const failed = [];
  for (const [kind, { when, mails, make }] of Object.entries(kinds)) {
    made = [];
    let why = null;
    try { await make(); } catch (err) { why = err.message; }
    if (!why && made.length !== mails.length) why = `${made.length} emails were made, not ${mails.length}`;
    if (!why && made.some((m) => !m.subject || !(m.html || m.text))) why = 'an email without a subject or a text';
    if (why) failed.push(`${kind}: ${why}`);
    else made.forEach((mail, i) => emails.push({ kind, to: mails[i], when, mail }));
  }
  return { emails, failed };
}

// ── Showing ──────────────────────────────────────────────────────────────────────────────────
const fileOf = (e, i) => `${String(i + 1).padStart(2, '0')}-${e.kind}-${e.to.replace(/\W+/g, '-')}`;
const attachmentsOf = ({ mail }) => mail.attachments || [];

function page(emails) {
  const { escapeHtml } = require('../utils/escapeHtml');
  const text = (e) => `<pre style="white-space:pre-wrap;font:14px sans-serif">${escapeHtml(e.mail.text)}</pre>`;
  const rows = emails.map((e, i) => `<tr><td>${i + 1}</td><td><a href="#e${i + 1}">${escapeHtml(e.kind)}</a></td><td>${escapeHtml(e.to)}</td><td>${escapeHtml(e.mail.subject)}</td><td>${escapeHtml(e.when)}</td></tr>`);
  // Each in a frame of its own, without scripts: the styles of one do not reach another.
  const shown = emails.map((e, i) => `<h2 id="e${i + 1}">${i + 1}. ${escapeHtml(e.mail.subject)}</h2>
<p>${escapeHtml(e.kind)}, to: ${escapeHtml(e.to)}. ${escapeHtml(e.when)}.${attachmentsOf(e).length ? ` Attached: ${escapeHtml(attachmentsOf(e).map((a) => a.filename).join(', '))}.` : ''} <a href="#top">Index</a></p>
<iframe sandbox loading="lazy" title="${escapeHtml(e.kind)}" srcdoc="${escapeHtml(e.mail.html || text(e))}"></iframe>`);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Every email of koott-b, with made-up people</title>
<style>body{font:15px/1.5 sans-serif;margin:24px;color:#24352f}table{border-collapse:collapse}td,th{border:1px solid #cfd8d4;padding:4px 8px;text-align:left;vertical-align:top}iframe{width:100%;height:640px;border:1px solid #cfd8d4}</style></head>
<body id="top"><h1>Every email of koott-b, with made-up people</h1><p>${emails.length} emails. None was sent.</p>
<table><tr><th></th><th>Kind</th><th>To</th><th>Subject</th><th>What sends it</th></tr>
${rows.join('\n')}
</table>
${shown.join('\n')}
</body></html>
`;
}

function toFolder(folder, emails) {
  emails.forEach((e, i) => {
    const at = path.join(folder, fileOf(e, i));
    if (e.mail.html) fs.writeFileSync(`${at}.html`, e.mail.html);
    if (e.mail.text) fs.writeFileSync(`${at}.txt`, e.mail.text);
    attachmentsOf(e).forEach((a) => fs.writeFileSync(`${at}-${path.basename(a.filename)}`, a.content));
  });
  fs.writeFileSync(path.join(folder, 'index.html'), page(emails));
}

// ── Sending ──────────────────────────────────────────────────────────────────────────────────
async function sendAll(emails, { to, ourselves }, { env, say }) {
  const { openMail, readFailure } = require('../utils/mailServer');
  const sender = openMail({ user: env.EMAIL_USER, pass: env.EMAIL_PASSWORD });
  say(`${emails.length} emails with made-up people now go to ${ourselves ? 'the mailbox koott-b sends from' : 'the one address you gave'}.`);
  let sent = 0;
  for (const { kind, mail } of emails) {
    // Straight to the mail server, not through deliver(): a failure here is no task for the staff. Its own
    // Message-ID goes: the same one twice would be dropped as a copy.
    const { cc, bcc, headers: { 'Message-ID': id, ...headers } = {}, ...rest } = mail;
    try {
      await sender.sendMail({ ...rest, headers, from: mail.from || env.EMAIL_USER, to });
      sent += 1;
    } catch (err) {
      const { why, refused } = readFailure(err);
      say(`Not sent: ${kind}: ${why}.`);
      if (!refused) { say('Stopped here.'); break; }
    }
  }
  say(`${sent} of ${emails.length} were sent.`);
  return sent === emails.length ? 0 : 1;
}

/** { mode, to, folder } or { refused }. */
function parseArgs(argv, env) {
  const [mode, rest] = argv[0] === 'send' ? ['send', argv.slice(1)] : ['show', argv];
  const allowed = rest.includes('--allow-production');
  const values = (name) => rest.filter((a) => a.startsWith(`--${name}=`)).map((a) => a.slice(name.length + 3));
  const known = mode === 'send' ? /^--(to=|to-ourselves$|allow-production$)/s : /^--to-folder=./s;
  const unknown = rest.find((a) => !known.test(a));
  if (unknown !== undefined) return { refused: `not understood: ${unknown.split('=')[0]}. ${USAGE}` };
  if (mode === 'show') {
    const folders = values('to-folder');
    return folders.length > 1 ? { refused: `one folder only. ${USAGE}` } : { mode, folder: folders[0] };
  }
  const ourselves = rest.includes('--to-ourselves');
  if (ourselves && values('to').length) return { refused: 'either --to= or --to-ourselves.' };
  const to = ourselves ? [String(env.EMAIL_USER || '')] : values('to');
  if (ourselves && !to[0]) return { refused: 'EMAIL_USER is not set.' };
  if (!to.length || !to[0].trim()) return { refused: 'send needs --to=, the address that gets them all, or --to-ourselves.' };
  if (to.length > 1 || /[,;\s<>():]/.test(to[0].trim())) return { refused: 'send goes to one address, not to more.' };
  const settings = require('../config/env');
  if (!require('../utils/emailAddress').isValidEmail(to[0].trim())) return { refused: `${ourselves ? 'EMAIL_USER' : '--to'} is not an email address.` };
  if (settings.koottEnv(env) !== 'local' && !allowed) return { refused: 'this is not a local koott-b (KOOTT_ENV): add --allow-production.' };
  if (settings.read('EMAILS_OFF', env)) return { refused: 'EMAILS_OFF is on: no email goes out here.' };
  if (!env.EMAIL_USER || !env.EMAIL_PASSWORD) return { refused: 'EMAIL_USER and EMAIL_PASSWORD are not set.' };
  return { mode, to: to[0].trim(), ourselves };
}

async function run({ argv, env = process.env, out, say, kinds = require('./emails/catalogue').KINDS }) {
  const args = parseArgs(argv, env);
  if (args.refused) { say(`Refused: ${args.refused}`); return 2; }
  if (args.folder) {
    try { fs.mkdirSync(args.folder); } catch (err) { say(`Refused: the folder could not be made (${err.code}). It must be a new one.`); return 2; }
  }
  const open = sealed(env);
  let all;
  try { all = await makeAll(kinds); } finally { open(); }
  all.failed.forEach((f) => say(`Not made: ${f}`));
  if (args.mode === 'send') {
    if (all.failed.length) { say('Nothing was sent.'); return 1; }
    return sendAll(all.emails, args, { env, say });
  }
  if (args.folder) toFolder(args.folder, all.emails); else await out(page(all.emails));
  say(`${all.emails.length} emails of ${Object.keys(kinds).length - all.failed.length} kinds were made. None was sent.`);
  return all.failed.length ? 1 : 0;
}

module.exports = { run, MADE_UP };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  // The page is large: exit only when all of it is written.
  const out = (text) => new Promise((resolve) => { process.stdout.write(text, resolve); });
  run({ argv: process.argv.slice(2), out, say: (line) => console.error(line) }).then((code) => process.exit(code), (err) => { console.error(`Failed: ${err.message}`); process.exit(1); });
}
