/**
 * scripts/make-emails.js (switch guide, page 1.22): every kind of email, made and shown, none sent.
 * The command runs as a program of its own, with a login and a mail server on this machine that counts who
 * connects. One of each is only ever sent to that stand-in.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
require('./support/journeyApp.cjs').setTestEnv();
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runningFiles, ROOT } = require('./support/slowPatterns.cjs');
const { authority, mailServer } = require('./support/mailStandin.cjs');
const { KINDS, SITES } = require('../scripts/emails/catalogue');

jest.setTimeout(30000); // programs of their own, and 59 emails one after the other

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const serviceSource = read('utils/emailService.js');
const METHODS = [...serviceSource.matchAll(/^ {2}async (send\w+)\(/gm)].map((m) => m[1]);
const ALL = Object.values(KINDS).reduce((n, k) => n + k.mails.length, 0);

/** 'file function' -> how many calls that send an email stand there. */
function sitesIn(sources) {
  const found = {};
  const call = new RegExp(`(?<!whatsapp)\\.(${METHODS.join('|')}|sendOTPEmail|sendMail)\\(|(?<!function )\\b(tellClient|sendLink|deliver|openMail)\\(`, 'g');
  const add = (file, name) => { found[`${file} ${name}`] = (found[`${file} ${name}`] || 0) + 1; };
  sources.forEach(([file, src]) => {
    if (['utils/emailService.js', 'utils/mailServer.js'].includes(file)) return;
    const code = src.replace(/^\s*(\*|\/\/|\/\*).*$/gm, '');
    // utils/whatsapp has a deliver() of its own, for messages.
    for (const m of code.matchAll(call)) if (m[2] !== 'deliver' || /require\('[./]+mailServer'\)/.test(code)) add(file, m[1] || m[2]);
    for (const _ of code.matchAll(/\.createAlert\(\s*'\w+',\s*'(high|critical)'/g)) add(file, 'createAlert');
    if (file === 'services/dailyBookingReport.js') for (const _ of code.matchAll(/(?<!function )\balert\(/g)) add(file, 'alert');
  });
  return found;
}

describe('no kind of email is missing', () => {
  it('every place that sends an email stands in the catalogue', () => {
    const found = sitesIn(runningFiles().map((f) => [f, read(f)]));
    const { 'utils/securityNotifications.js openMail': alerts, ...sites } = found; // makes the sender, sends nothing
    expect(alerts).toBe(1);
    expect(sites).toEqual(Object.fromEntries(Object.entries(SITES).map(([k, [calls]]) => [k, calls])));
  });
  it('a new one is found', () => {
    expect(sitesIn([['services/new.js', "await require('../utils/emailService').sendEmail({ to });\n// x.sendEmail(\nwhatsapp.sendRescheduleNotification(1);"]]))
      .toEqual({ 'services/new.js sendEmail': 1 });
  });
  it('every kind is sent from a place, or says that nothing sends it', () => {
    const { NOBODY } = require('../scripts/emails/catalogue');
    const sent = new Set(Object.values(SITES).flatMap(([, kinds]) => kinds));
    expect([...sent].filter((k) => !KINDS[k])).toEqual([]);
    expect(Object.keys(KINDS).filter((k) => sent.has(k) === (KINDS[k].when === NOBODY))).toEqual([]);
  });
  it('every method of utils/emailService.js that sends is asked, by the catalogue or by another one of them', () => {
    const catalogue = read('scripts/emails/catalogue.js');
    expect(METHODS.length).toBeGreaterThan(20);
    expect(METHODS.filter((m) => !catalogue.includes(`mail().${m}(`) && !serviceSource.includes(`this.${m}(`))).toEqual([]);
  });
  it('every word to a client about a refund, every code, every link and every alert of the report has a kind', () => {
    const catalogue = read('scripts/emails/catalogue.js');
    const asked = (fn) => [...catalogue.matchAll(new RegExp(`\\b${fn}\\('([\\w-]+)'`, 'g'))].map((m) => m[1]).sort();
    expect(asked('refund')).toEqual(Object.keys(require('../controllers/refundsController').CLIENT_WORDS).sort());
    expect(asked('link')).toEqual(Object.keys(require('../services/accountPasswords').LINK_WORDS).sort());
    expect(asked('alert')).toEqual(Object.keys(require('../services/dailyBookingReport').ALERTS).sort());
    expect(asked('report')).toEqual(Object.keys(require('../services/assessmentReportService').COMPOSE).sort());
    expect(asked('code')).toEqual([...read('utils/emailVerificationService.js').match(/const subjects = \{([^}]+)\}/)[1].matchAll(/'(\w+)':/g)].map((m) => m[1]).sort());
  });
});

describe('the command', () => {
  let server; let folder;
  beforeAll(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-emails-')); });
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));
  const startServer = async (options = {}) => {
    server = await mailServer({ tls: authority().certificate({ name: 'localhost' }), ...options });
  };
  afterEach(async () => { if (server) await server.close(); server = null; });

  /** Runs node with a login for the stand-in; nothing else of this process's settings goes along. */
  const node = (args, env = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), ...args], { // the developer's .env counts for nothing here
      cwd: ROOT,
      env: {
        PATH: process.env.PATH, KOOTT_ENV: 'local', EMAIL_USER: 'mailer@koott.test', EMAIL_PASSWORD: 'test-only', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.port),
        SMTP_ALLOW_UNVERIFIED: 'on', COMPANY_ADMIN_EMAIL: 'someone.real@koott.test', ...env,
      },
    });
    let out = ''; let said = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { said += d; });
    child.on('close', (code) => resolve({ code, out, said }));
  });
  const command = (args, env) => node(['scripts/make-emails.js', ...args], env);
  const TO = 'the.user@koott.test';

  it('makes every kind on one page, and no mail server hears of it', async () => {
    await startServer();
    const { code, out, said } = await command([], { DATABASE_API_URL: `http://127.0.0.1:${server.port}`, DATABASE_API_KEY: 'made-up' });
    expect([code, said]).toEqual([0, `${ALL} emails of ${Object.keys(KINDS).length} kinds were made. None was sent.\n`]);
    expect(out.match(/<iframe /g)).toHaveLength(ALL);
    Object.entries(KINDS).forEach(([kind]) => expect(out).toContain(`>${kind}</a>`));
    expect(out).toMatch(/^<!DOCTYPE html>[\s\S]*<\/html>\n$/); // the page and no other line
    expect(out).not.toContain('someone.real@koott.test');
    expect(server.connections()).toBe(0);
  });

  it('the stand-in does count: koott-b itself connects as soon as it loads', async () => {
    await startServer();
    const made = JSON.stringify(require('../scripts/make-emails').MADE_UP);
    await node(['-e', `const m = ${made}; for (const k in m) process.env[k] ??= m[k]; require('./utils/emailService'); setTimeout(() => process.exit(0), 1500)`]);
    expect(server.connections()).toBeGreaterThan(0);
  });

  it('writes files into a new folder, and refuses one that is there', async () => {
    await startServer();
    const at = path.join(folder, 'emails');
    expect((await command([`--to-folder=${at}`])).code).toBe(0);
    const files = fs.readdirSync(at);
    expect(files.filter((f) => f.endsWith('.html'))).toHaveLength(ALL + 1);
    expect(files.filter((f) => f.endsWith('.pdf')).length).toBeGreaterThan(4);
    const again = await command([`--to-folder=${at}`]);
    expect([again.code, again.said]).toEqual([2, expect.stringContaining('It must be a new one')]);
    expect(server.connections()).toBe(0);
  });

  it.each([
    ['no address', ['send'], {}, 'needs --to='],
    ['an empty address', ['send', '--to='], {}, 'needs --to='],
    ['two addresses', ['send', `--to=${TO},b@koott.test`], {}, 'one address'],
    ['two addresses, one by one', ['send', `--to=${TO}`, '--to=b@koott.test'], {}, 'one address'],
    ['a name with the address', ['send', `--to=A <${TO}>`], {}, 'one address'],
    ['no address at all', ['send', '--to=somebody'], {}, 'not an email address'],
    ['another word', ['sned', `--to=${TO}`], {}, 'not understood: sned'],
    ['an address without the word', [`--to=${TO}`], {}, 'not understood: --to'],
    ['production', ['send', `--to=${TO}`], { KOOTT_ENV: 'production' }, 'add --allow-production'],
    ['an environment that is not named', ['send', `--to=${TO}`], { KOOTT_ENV: '' }, 'add --allow-production'],
    ['emails switched off', ['send', `--to=${TO}`], { EMAILS_OFF: 'on' }, 'EMAILS_OFF is on'],
    ['no login', ['send', `--to=${TO}`], { EMAIL_PASSWORD: '' }, 'are not set'],
    ['an address in brackets', ['send', `--to=<${TO}>`], {}, 'one address'],
    ['both words for whom', ['send', `--to=${TO}`, '--to-ourselves'], {}, 'either'],
    ['ourselves, without a mailbox', ['send', '--to-ourselves'], { EMAIL_USER: '' }, 'EMAIL_USER is not set'],
    ['ourselves, when the login is no address', ['send', '--to-ourselves'], { EMAIL_USER: 'apikey' }, 'EMAIL_USER is not an email address'],
    ['ourselves, in production', ['send', '--to-ourselves'], { KOOTT_ENV: 'production' }, 'add --allow-production'],
  ])('refuses %s, and connects to nothing', async (_, args, env, words) => {
    await startServer();
    const { code, out, said } = await command(args, env);
    expect([code, out, said]).toEqual([2, '', expect.stringMatching(/^Refused: /)]);
    expect(said).toContain(words);
    expect(said).not.toContain(TO);
    expect(server.connections()).toBe(0);
  });

  it.each([['on a Mac', [], 'local'], ['in production', ['--allow-production'], 'production']])('sends one of each to the one address, and says first how many: %s', async (_, more, KOOTT_ENV) => {
    await startServer();
    const { code, said } = await command(['send', `--to=${TO}`, ...more], { KOOTT_ENV });
    expect([code, said]).toEqual([0, `${ALL} emails with made-up people now go to the one address you gave.\n${ALL} of ${ALL} were sent.\n`]);
    expect(server.got.mails).toHaveLength(ALL);
    expect(new Set(server.got.mails.flatMap((m) => m.to))).toEqual(new Set([TO]));
    // Nobody else stands in a line of the head either.
    server.got.mails.forEach((m) => expect(m.text.split('\n\n')[0]).not.toMatch(/^(cc|bcc):|example\.com/im));
  });

  it('--to-ourselves sends to the mailbox of the settings only, and prints no address', async () => {
    await startServer();
    const { code, said } = await command(['send', '--to-ourselves'], { EMAIL_USER: 'mailbox@koott.test', COMPANY_ADMIN_EMAIL: 'staff.one@koott.test,staff.two@koott.test' });
    expect([code, said]).toEqual([0, `${ALL} emails with made-up people now go to the mailbox koott-b sends from.\n${ALL} of ${ALL} were sent.\n`]);
    expect(new Set(server.got.mails.flatMap((m) => m.to))).toEqual(new Set(['mailbox@koott.test']));
  });

  it('stops when the mail server does not take the login, and says that nothing went', async () => {
    await startServer({ at: { login: '535 no' } });
    const { code, said } = await command(['send', `--to=${TO}`]);
    expect([code, said]).toEqual([1, expect.stringMatching(new RegExp(`now go[^]*Not sent: session-booked: it refused the login[^]*Stopped here\\.\\n0 of ${ALL} were sent`))]);
    expect(server.connections()).toBe(1);
  });

  it('a kind that cannot be made is named, exit 1, and then nothing is sent', async () => {
    const kinds = `{ good: { when: 'x', mails: ['a'], make: () => require('./utils/emailService').sendEmail({ to: 'a@example.com', subject: 's', html: 'h' }) }, none: { when: 'x', mails: ['a'], make: async () => {} }, two: { when: 'x', mails: ['a'], make: async () => { throw new Error('broken') } } }`;
    const start = (argv) => node(['-e', `require('./scripts/make-emails').run({ argv: ${JSON.stringify(argv)}, out: () => {}, say: (l) => console.error(l), kinds: ${kinds} }).then((c) => process.exit(c))`]);
    await startServer();
    const shown = await start([]);
    expect([shown.code, shown.said]).toEqual([1, 'Not made: none: 0 emails were made, not 1\nNot made: two: broken\n1 emails of 1 kinds were made. None was sent.\n']);
    const sent = await start(['send', `--to=${TO}`]);
    expect([sent.code, sent.said]).toEqual([1, expect.stringMatching(/Nothing was sent\.\n$/)]);
    expect(server.connections()).toBe(0);
  });
});
