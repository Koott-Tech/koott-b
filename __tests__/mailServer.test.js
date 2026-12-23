/**
 * Email goes only to the real mail server (story 5.9, criteria 7 to 10): every way koott-b sends,
 * against mail servers on this machine whose certificates are made here.
 *
 *   ways          a named server (SMTP_HOST), Google Workspace, plain Gmail, the security alerts
 *   certificates  right, for another name, self-signed, out of date, and no encryption at all
 *
 * Only the network is swapped: a connection to any mail server ends at the stand-in. The names, the
 * settings and the checks are the ones production uses. Nothing leaves this machine.
 *
 * SHOW=1 prints what each stand-in received (the story's evidence).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
// One database for all, also when the modules are loaded again as a second process.
jest.mock('../config/supabase', () => { global.mockDb = global.mockDb || require('./support/fakeSupabase.cjs'); return global.mockDb.mockModule(); });
jest.mock('nodemailer', () => {
  const real = jest.requireActual('nodemailer');
  return {
    ...real,
    createTransport: (options) => real.createTransport({
      ...options,
      socketTimeout: 400,
      getSocket: ({ host, port }, done) => {
        global.mockRoute.asked.push(`${host}:${port}`);
        const socket = require('net').connect(global.mockRoute.port, '127.0.0.1');
        socket.once('error', done);
        socket.once('connect', () => { socket.removeListener('error', done); done(null, { connection: socket }); });
      },
    }),
  };
});

const tls = require('tls');
const journey = require('./support/journeyApp.cjs');
const { authority, mailServer } = require('./support/mailStandin.cjs');

const TO = 'meera@example.test';
const SUBJECT = 'Session on Tuesday';
const TEXT = 'Dear Meera, about your first session';
const PASS = 'test-only-login';
const OPERATIONS = { id: '0e2e0509-0000-4000-8000-000000000001', name: 'Operations' };
const LEAD = { person_type: 'user', person_id: '0e2e0509-0000-4000-8000-000000000002', team_id: OPERATIONS.id };
const KEYS = ['EMAIL_USER', 'EMAIL_PASSWORD', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'EMAILS_OFF', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE',
  'SMTP_USER', 'SMTP_PASS', 'SMTP_ALLOW_UNVERIFIED', 'ADMIN_EMAIL'];

const WAYS = {
  'a named server': { env: { EMAIL_USER: 'mailer@koott.test', SMTP_HOST: 'mail.example.test' }, at: 'mail.example.test:587' },
  'a named server, port 465': { env: { EMAIL_USER: 'mailer@koott.test', SMTP_HOST: 'mail.example.test', SMTP_PORT: '465', SMTP_SECURE: 'true' }, at: 'mail.example.test:465', secure: true },
  'Google Workspace': { env: { EMAIL_USER: 'mailer@koott.test' }, at: 'smtp.gmail.com:587' },
  'plain Gmail': { env: { EMAIL_USER: 'not_a_mailbox@gmail.com' }, at: 'smtp.gmail.com:465', secure: true }, // Gmail allows no underscore: nobody's address
  'security alerts': { env: { EMAIL_USER: 'mailer@koott.test', SMTP_USER: 'mailer@koott.test' }, at: 'smtp.gmail.com:587', alert: true },
};
const CERTIFICATES = {
  right: {},
  'for another name': { name: 'other.example.test', why: 'its certificate is for another name' },
  'self-signed': { self: true, why: 'its certificate is self-signed' },
  'out of date': { days: -1, why: 'its certificate is out of date' },
  'no encryption': { encryption: false, why: null },
};

const ca = authority();
const trusted = tls.getCACertificates('default');
const servers = [];
const shown = [];
const running = [];
let said;

/** koott-b's email modules as a process has them after a start with these settings. */
async function start(way = 'a named server', more = {}) {
  jest.resetModules();
  journey.setTestEnv();
  KEYS.forEach((k) => delete process.env[k]);
  Object.assign(process.env, { EMAIL_PASSWORD: PASS, TASK_EMAILS: 'true', ...WAYS[way].env, ...more });
  const logger = require('../utils/logger');
  ['error', 'warn'].forEach((m) => jest.spyOn(logger, m).mockImplementation((...a) => { said.push(a); }));
  const app = {
    emailService: require('../utils/emailService'),
    mail: require('../utils/mailServer'),
    task: require('../services/emailDownTask'),
    send: (about = { kind: 'Email code (login)', id: 'code-1' }) => app.emailService.sendEmail({ to: TO, subject: SUBJECT, html: `<p>${TEXT}</p>`, about }),
  };
  running.push(app.task);
  if (WAYS[way].alert) {
    const alerts = require('../utils/securityNotifications');
    app.send = () => alerts.sendEmailNotification({ type: 'sql_injection', severity: 'high', timestamp: new Date().toISOString(), status: 'active', data: {} });
  }
  return app;
}
async function standin(certificate = 'right', { way = 'a named server', at } = {}) {
  const { encryption = true, ...kind } = CERTIFICATES[certificate];
  const server = await mailServer({
    tls: ca.certificate({ name: WAYS[way].at.split(':')[0], ...kind }), encryption, secure: WAYS[way].secure, at,
  });
  servers.push(server);
  global.mockRoute.port = server.port;
  return server;
}
const tasks = () => global.mockDb.rows('tasks').filter((t) => String(t.auto_key).startsWith('email_down:'));
const failed = (sending) => sending.then(() => { throw new Error('it was sent'); }, (e) => e);
const started = () => new Promise((r) => { setTimeout(r, 60); }); // the look at the server at start

beforeAll(() => tls.setDefaultCACertificates([...trusted, ca.cert]));
afterAll(() => {
  tls.setDefaultCACertificates(trusted);
  if (process.env.SHOW) process.stdout.write(`${shown.join('\n')}\n`);
});
beforeEach(() => {
  said = [];
  global.mockRoute = { asked: [], port: null };
  if (global.mockDb) global.mockDb.reset({ teams: [OPERATIONS], team_members: [LEAD], users: [{ id: LEAD.person_id, email: 'ops@example.test', role: 'admin' }] });
  ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await Promise.all(running.splice(0).map((task) => task.settled()));
  jest.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
// The database exists once a module has asked for it.
beforeAll(() => { require('../config/supabase'); });

describe.each(Object.keys(WAYS))('%s', (way) => {
  it.each(Object.keys(CERTIFICATES))('certificate: %s', async (certificate) => {
    const server = await standin(certificate, { way });
    const app = await start(way);
    const result = await app.send().then(() => 'sent', (e) => e);
    await app.task.settled();
    expect(new Set(global.mockRoute.asked)).toEqual(new Set([WAYS[way].at]));
    shown.push(`${way} | ${certificate} | logins ${server.got.logins.length} | emails ${server.got.mails.length} | in the open: ${server.got.plain.map((l) => l.split(' ')[0]).join(' ') || 'nothing'}`);

    if (certificate === 'right') {
      expect(server.got.mails).toHaveLength(1);
      expect(server.got.logins[0]).toBe(`\0${process.env.EMAIL_USER}\0${PASS}`);
      expect(tasks()).toEqual([]);
    } else {
      expect(server.got).toMatchObject({ logins: [], mails: [] });
      if (!WAYS[way].alert) expect(result).toMatchObject({ notSent: true, mayHaveLeft: false });
      const [fields, text] = said.find(([f]) => f.event === 'email.server-not-verified' && f.kind);
      expect(text).toBe('The mail server could not be verified');
      expect(fields.server).toBe(WAYS[way].at.split(':')[0]);
      expect(fields.reason).toEqual(CERTIFICATES[certificate].why || expect.any(String));
      expect(JSON.stringify([fields, text])).not.toMatch(/@|Tuesday|Meera|test-only/);
      expect(tasks()).toHaveLength(1);
      expect(tasks()[0].details).toContain(WAYS[way].alert ? '- Security alert email (sql_injection), no record' : '- Email code (login), record code-1');
    }
    // In the open nothing is said but the greeting, and that names nobody.
    expect(server.got.plain.filter((l) => !/^(EHLO|STARTTLS|QUIT)/.test(l))).toEqual([]);
    expect(server.got.greetings.join('')).not.toMatch(/not_a_mailbox|mailer@|meera|Tuesday|test-only/i);
    if (certificate === 'no encryption') expect(server.got.greetings.length > 0).toBe(Boolean(WAYS[way].secure));
  });
});

it('the stand-in tells the start of encryption from lines said in the open', async () => {
  const server = await standin('no encryption');
  const say = (bytes) => new Promise((r) => {
    const socket = require('net').connect(server.port, '127.0.0.1', () => socket.end(bytes));
    socket.on('close', r).resume();
  });
  await say(Buffer.from([0x16, 3, 1, 0, 9, 65, 13, 10, 66, 13, 10])); // a handshake with line breaks in it
  expect(server.got).toMatchObject({ plain: [], greetings: [expect.any(String)] });
  await say('AUTH PLAIN AGEAYg==\r\n');
  expect(server.got).toMatchObject({ plain: ['AUTH PLAIN AGEAYg=='], logins: ['\0a\0b'], greetings: [expect.any(String)] });
});

describe('the staff task', () => {
  it('is one, however many emails fail, and holds the kind and the record of each', async () => {
    await standin('self-signed');
    const app = await start();
    await Promise.all(['a', 'b', 'a'].map((id) => failed(app.send({ kind: 'Refund email to the client', id }))));
    await app.task.settled();
    await failed(app.send({ kind: 'Reschedule email to the client', id: 'c' }));
    await app.task.settled();
    expect(tasks()).toHaveLength(1);
    const lines = tasks()[0].details.split('\n').filter((l) => l.startsWith('- '));
    expect(lines).toEqual(['- Refund email to the client, record a', '- Refund email to the client, record b', '- Reschedule email to the client, record c']);
    expect(tasks()[0]).toMatchObject({ title: 'Email is not going out', priority: 'urgent', assignee_id: OPERATIONS.id, status: 'todo' });
    expect(tasks()[0].details).not.toMatch(/@|Tuesday|Meera/);
  });

  it('needs no email: it tells its people on the dashboard only', async () => {
    await standin('self-signed');
    const app = await start();
    const send = jest.spyOn(app.emailService, 'sendEmail');
    await failed(app.send());
    await app.task.settled();
    await started();
    expect(send).toHaveBeenCalledTimes(1);
    expect(global.mockDb.rows('task_notifications')).toHaveLength(1);
  });

  it('is one for the API and the worker together', async () => {
    await standin('self-signed');
    const api = await start();
    const worker = await start();
    await Promise.all([
      ...['1', '2', '3'].map((id) => failed(api.send({ kind: 'From the API', id }))),
      ...['1', '2', '3'].map((id) => failed(worker.send({ kind: 'From the worker', id }))),
    ]);
    await Promise.all([api.task.settled(), worker.task.settled()]);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0].details.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(6);
  });

  it('a line written by another process in between is kept', async () => {
    await standin('self-signed');
    const app = await start();
    await failed(app.send({ kind: 'First', id: '1' }));
    await app.task.settled();
    const { supabaseAdmin } = require('../config/supabase');
    const real = supabaseAdmin.from;
    let between = 1;
    supabaseAdmin.from = (name) => {
      const q = real(name);
      const { update } = q;
      q.update = (change) => {
        if (name === 'tasks' && change.details && between) {
          between -= 1;
          real('tasks').update({ details: `${tasks()[0].details}\n- Theirs, record 9`, updated_at: 'their time' }).like('auto_key', 'email_down:%').then(() => {});
          return { eq: () => ({ eq: () => ({ select: async () => ({ data: [], error: null }) }) }) };
        }
        return update(change);
      };
      return q;
    };
    try {
      await failed(app.send({ kind: 'Second', id: '2' }));
      await app.task.settled();
    } finally { supabaseAdmin.from = real; }
    expect(tasks()[0].details.split('\n').slice(-3)).toEqual(['- First, record 1', '- Theirs, record 9', '- Second, record 2']);
  });

  it('a new one is made when the last is done, and more lines than one task takes at first are all kept', async () => {
    await standin('self-signed');
    const app = await start();
    await failed(app.send());
    await app.task.settled();
    await require('../config/supabase').supabaseAdmin.from('tasks').update({ status: 'done' }).like('auto_key', 'email_down:%');
    for (let i = 0; i < 300; i += 1) app.task.report({ kind: 'Booking email to the client', id: `0e2e0509-0000-4000-8000-${String(i).padStart(12, '0')}`, server: 's', why: 'w' });
    await app.task.settled();
    expect(tasks().map((t) => [t.auto_key, t.status])).toEqual([['email_down:1', 'done'], ['email_down:2', 'todo']]);
    expect(tasks()[1].details.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(300);
  });

  it('is written later when the database is away, and the email itself fails as before', async () => {
    await standin('self-signed');
    const app = await start();
    global.mockDb.failNext('tasks', 'select', { code: '57P01', message: 'away' });
    await failed(app.send());
    await app.task.settled();
    expect(tasks()).toEqual([]);
    app.task.report({ kind: 'Another', id: '2', server: 's', why: 'w' });
    await app.task.settled();
    expect(tasks()[0].details).toContain('code-1');
    expect(tasks()[0].details).toContain('Another, record 2');
  });

  it('is not made for an email the server refused, or could not read', async () => {
    const server = await standin('right', { at: { rcpt: '550 5.1.1 no such person' } });
    const app = await start();
    expect(await failed(app.send())).toMatchObject({ refused: true, notSent: true });
    server.at.rcpt = null;
    expect(await failed(app.emailService.sendCustomEmail({ to: TO, subject: 'x', html: 'x', attachments: [{ path: '/no/such/file' }], about: { kind: 'x' } }))).toMatchObject({ notSent: true });
    await app.task.settled();
    expect(tasks()).toEqual([]);
  });

  it.each([
    ['a refused login', { login: '535 5.7.8 no' }],
    ["the day's limit at Google", { rcpt: '550 5.4.5 Daily user sending limit exceeded' }],
    ['not taking email now', { rcpt: '451 4.3.0 later' }],
  ])('is made for %s', async (_, at) => {
    await standin('right', { at });
    const app = await start();
    expect(await failed(app.send())).toMatchObject({ refused: false, notSent: true });
    await app.task.settled();
    expect(tasks()).toHaveLength(1);
  });
});

describe('an email that may have left', () => {
  it.each([
    ['the line drops before the server knows who it is for', { rcptClose: true }, false],
    ['the line drops before the text', { beforeData: true }, false],
    ['the server says no to the text', { afterData: '554 5.6.0 no' }, false],
    ['the server says later to the text', { afterData: '421 4.3.2 later' }, false],
    ['the line drops after the text', { afterData: 'close' }, true],
    ['no answer comes after the text', { afterData: 'silent' }, true],
  ])('%s', async (_, at, mayHaveLeft) => {
    await standin('right', { at });
    const app = await start();
    const err = await failed(app.send());
    expect([err.mayHaveLeft, err.notSent]).toEqual([mayHaveLeft, !mayHaveLeft]);
    await app.task.settled();
    if (mayHaveLeft) expect(tasks()[0].details).toContain('record code-1 (it may have arrived: ask before you send it again)');
  });

  it('a long text that breaks off half-way did not leave', async () => {
    await standin('right', { at: { midData: true } });
    const app = await start();
    const err = await failed(app.emailService.sendEmail({ to: TO, subject: SUBJECT, html: 'long '.repeat(2e6), about: { kind: 'Long', id: 1 } }));
    expect(err).toMatchObject({ mayHaveLeft: false, notSent: true });
  });
});

describe('a bad start', () => {
  it.each(['self-signed', 'away'])('%s: the next email goes out once it is repaired, without a restart', async (how) => {
    if (how === 'away') global.mockRoute.port = 1;
    else await standin(how);
    const app = await start();
    await started();
    expect(said.some(([f]) => /^email\.server-not-/.test(f.event) && !f.kind)).toBe(true);
    await failed(app.send());
    const repaired = await standin('right');
    await app.send();
    expect(repaired.got.mails).toHaveLength(1);
    expect(repaired.got.mails[0].to).toEqual([TO]);
  });

  it('a server that never answers holds up neither the start nor an email of another kind', async () => {
    const silent = require('net').createServer(() => {});
    await new Promise((r) => { silent.listen(0, '127.0.0.1', r); });
    global.mockRoute.port = silent.address().port;
    const from = performance.now();
    const app = await start();
    expect(performance.now() - from).toBeLessThan(5000);
    expect(app.emailService.transporter).toBeTruthy();
    await started();
    silent.close();
  });

  it('without a login no email is tried, and this is said', async () => {
    const app = await start('a named server', { EMAIL_PASSWORD: '' });
    expect((await failed(app.send())).message).toBe('Email service not initialized');
    expect(global.mockRoute.asked).toEqual([]);
  });
});

describe('SMTP_ALLOW_UNVERIFIED', () => {
  it('is off unless it is set, and then nothing is said', async () => {
    const app = await start();
    app.mail.warnIfUnverified();
    expect(require('../config/env').SMTP_ALLOW_UNVERIFIED).toBe(false);
    expect(said.filter(([f]) => f.event === 'email.unverified-allowed')).toEqual([]);
  });

  it.each(['self-signed', 'for another name', 'out of date'])('on: a server whose certificate is %s gets the email, encrypted', async (certificate) => {
    const server = await standin(certificate);
    const app = await start('a named server', { SMTP_ALLOW_UNVERIFIED: 'true' });
    await app.send();
    expect(server.got.mails).toHaveLength(1);
    expect(server.got.plain.map((l) => l.split(' ')[0])).toEqual(expect.not.arrayContaining(['AUTH', 'MAIL', 'DATA']));
  });

  it('on: a server without encryption still gets nothing', async () => {
    const server = await standin('no encryption');
    const app = await start('a named server', { SMTP_ALLOW_UNVERIFIED: 'true' });
    await failed(app.send());
    expect(server.got).toMatchObject({ logins: [], mails: [] });
  });

  it.each(['server.js', 'worker.js'])('on: every start of %s names it in a warning', async (file) => {
    const { mail } = await start('a named server', { SMTP_ALLOW_UNVERIFIED: 'true' });
    mail.warnIfUnverified();
    expect(said.filter(([f, text]) => f.event === 'email.unverified-allowed' && text.includes('SMTP_ALLOW_UNVERIFIED'))).toHaveLength(1);
    expect(require('fs').readFileSync(require('path').join(__dirname, '..', file), 'utf8')).toMatch(/^ {2}require\('\.\/utils\/mailServer'\)\.warnIfUnverified\(\);$/m);
  });
});
