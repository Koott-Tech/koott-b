/**
 * Story 13.3, requirements 1 and 2: one logger (utils/logger.js, pino), one JSON line per
 * event on stdout, with personal data and secrets redacted at any depth.
 *
 *   - redaction: passwords, tokens, the authorization and cookie headers, OTP codes, phone
 *     numbers, email addresses and request bodies, nested anywhere, read '[redacted]' (the
 *     key stays); emails, phones, Bearer tokens and JWTs are cut out of message text.
 *   - the console bridge: an existing console.* call becomes the same redacted JSON line.
 *   - one HTTP request through server.js: every stdout line written while it runs parses as
 *     JSON and carries that request's X-Request-Id.
 *
 * Written before the logger existed (expected to fail until utils/logger.js landed).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const loadLogger = () => require('../utils/logger');

/** Run fn with the logger captured; returns the parsed lines and the raw text. */
function captured(fn) {
  const logger = loadLogger();
  const cap = logger.capture();
  try { fn(logger); } finally { cap.restore(); }
  return { lines: cap.lines, text: cap.text() };
}

// Known values: none of them may appear in any line.
const V = {
  password: 'Hunter2-Secret-Pass',
  token: 'tok_9f8e7d6c5b4a3210',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1LTEifQ.c2lnbmF0dXJlLXZhbHVl',
  cookie: 'koott_session=s%3AcookieValue123',
  otp: '482913',
  phone: '+91 98765 43210',
  phoneBare: '9876543210',
  email: 'zebulon.quill@example.test',
};

describe('redaction: the key stays, its value reads [redacted]', () => {
  it.each([
    ['password', { password: V.password }, V.password],
    ['token', { token: V.token }, V.token],
    ['access_token (snake case)', { access_token: V.token }, V.token],
    ['refreshToken (camel case)', { refreshToken: V.token }, V.token],
    ['authorization header', { headers: { authorization: `Bearer ${V.jwt}` } }, V.jwt],
    ['cookie header', { headers: { cookie: V.cookie } }, V.cookie],
    ['OTP code', { otp_code: V.otp }, V.otp],
    ['OTP as a number', { otp: Number(V.otp) }, V.otp],
    ['phone number', { phone: V.phone }, V.phone],
    ['clientPhone', { clientPhone: V.phoneBare }, V.phoneBare],
    ['email address', { email: V.email }, V.email],
    ['clientEmail', { clientEmail: V.email }, V.email],
    ['request body', { body: { anything: 'free text', count: 3 } }, 'free text'],
  ])('%s', (_label, fields, secret) => {
    const { lines, text } = captured((logger) => logger.info(fields, 'an event'));
    expect(lines).toHaveLength(1);
    expect(text).not.toContain(secret);
    expect(text).toContain('[redacted]');
  });

  it('at any depth, and inside arrays', () => {
    const deep = { a: { b: { c: { d: { e: { password: V.password, list: [{ email: V.email }, { phone: V.phone }] } } } } } };
    const { lines, text } = captured((logger) => logger.warn(deep, 'deep'));
    [V.password, V.email, V.phone].forEach((s) => expect(text).not.toContain(s));
    expect(lines[0].a.b.c.d.e).toEqual({ password: '[redacted]', list: [{ email: '[redacted]' }, { phone: '[redacted]' }] });
  });

  it('ids, statuses and booleans stay readable', () => {
    const { lines } = captured((logger) => logger.info({ sessionId: 's-1', status: 'paid', has_password: true, amount: 1500 }, 'ok'));
    expect(lines[0]).toMatchObject({ sessionId: 's-1', status: 'paid', has_password: true, amount: 1500, msg: 'ok' });
  });

  it.each([
    ['an email', `Login failed for ${V.email}`, V.email],
    ['a phone number', `Sent WhatsApp to ${V.phone} at 10:00`, V.phone],
    ['a bare phone number', `OTP for ${V.phoneBare}.`, V.phoneBare],
    ['a Bearer token', `Header was Bearer ${V.token}`, V.token],
    ['a JWT', `token ${V.jwt} rejected`, V.jwt],
  ])('message text containing %s', (_label, msg, secret) => {
    const { lines, text } = captured((logger) => logger.info(msg));
    expect(text).not.toContain(secret);
    expect(lines[0].msg).toContain('[redacted]');
  });

  it('dates, times, UUIDs and amounts in text are left alone', () => {
    const msg = 'session 0e2e0000-0000-4000-8000-0000000000b1 on 2026-12-11 10:00:00 for 150000 paise';
    const { lines } = captured((logger) => logger.info(msg));
    expect(lines[0].msg).toBe(msg);
  });

  it('an error keeps its name and stack; personal data in its message is cut', () => {
    const err = new TypeError(`No client for ${V.email}`);
    const { lines, text } = captured((logger) => logger.error({ err }, 'lookup failed'));
    expect(text).not.toContain(V.email);
    expect(lines[0].err).toMatchObject({ name: 'TypeError', message: 'No client for [redacted]' });
    expect(lines[0].err.stack).toContain('TypeError');
  });
});

describe('one JSON line per event: time, level, message', () => {
  it('each call is one line with an ISO time, a level label and the message', () => {
    const { text, lines } = captured((logger) => { logger.info('first'); logger.error('second\nwith a newline'); });
    expect(text.split('\n').filter(Boolean)).toHaveLength(2);
    expect(lines[0]).toEqual({ level: 'info', time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), msg: 'first' });
    expect(lines[1]).toMatchObject({ level: 'error', msg: 'second\nwith a newline' });
  });

  it('the level comes from LOG_LEVEL, default info', () => {
    const before = process.env.LOG_LEVEL;
    try {
      delete process.env.LOG_LEVEL;
      jest.isolateModules(() => expect(require('../utils/logger').level).toBe('info'));
      process.env.LOG_LEVEL = 'warn';
      jest.isolateModules(() => {
        const logger = require('../utils/logger');
        const cap = logger.capture();
        logger.info('dropped');
        logger.warn('kept');
        cap.restore();
        expect(cap.lines.map((l) => l.msg)).toEqual(['kept']);
      });
      process.env.LOG_LEVEL = 'nonsense';
      jest.isolateModules(() => expect(require('../utils/logger').level).toBe('info'));
    } finally {
      if (before === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = before;
    }
  });

  it('why koott-b does not start is written at every level, and the level stays', () => {
    const logger = loadLogger();
    const before = logger.level;
    try {
      ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'].forEach((level) => {
        logger.level = level;
        const { lines } = captured((l) => { l.cannotStart({ settings: ['JWT_SECRET'] }, 'why'); if (level === 'silent') l.fatal('dropped'); });
        expect([level, lines.map((l) => [l.level, l.settings, l.msg])]).toEqual([level, [['fatal', ['JWT_SECRET'], 'why']]]);
        expect(logger.level).toBe(level);
      });
    } finally { logger.level = before; }
  });

  it('under Jest nothing reaches stdout unless a test captures the logger', () => {
    const write = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      loadLogger().info('not shown');
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });
});

describe('the console bridge: an existing console.* call becomes one redacted JSON line', () => {
  it('console.log / warn / error with objects and errors', () => {
    const logger = loadLogger();
    const cap = logger.capture();
    logger.installConsoleBridge();
    try {
      console.log('Request body:', { email: V.email, password: V.password, sessionId: 's-1' });
      console.warn(`Retrying for ${V.phone}`);
      console.error('❌ Failed:', new Error(`db said no for ${V.email}`));
    } finally {
      logger.removeConsoleBridge();
      cap.restore();
    }
    const { lines } = cap;
    expect(lines.map((l) => l.level)).toEqual(['info', 'warn', 'error']);
    [V.email, V.password, V.phone].forEach((s) => expect(cap.text()).not.toContain(s));
    expect(lines[0].msg).toContain("sessionId: 's-1'");
    expect(lines[2].err).toMatchObject({ name: 'Error', message: 'db said no for [redacted]' });
  });
});

describe('one HTTP request through server.js: every stdout line is JSON with its X-Request-Id', () => {
  const PSY = '0e2e0000-0000-4000-8000-0000000000d1';
  let srv;
  let serverApp;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    serverApp = require('./support/serverApp.cjs');
    const app = serverApp.loadServer(require);
    srv = await serverApp.listen(app);
  });
  afterAll(async () => { await serverApp.close(srv); jest.restoreAllMocks(); });

  it('GET a public route that logs: all lines JSON, all carrying the response X-Request-Id', async () => {
    fake.reset({
      psychologists: [{ id: PSY, first_name: 'Test', last_name: 'Person', is_active: true, shown_on_site: true }],
      packages: [{ id: 'p1', psychologist_id: PSY, session_count: 1, price: 1500 }],
    });
    const logger = loadLogger();
    const out = [];
    const write = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true; });
    const previous = logger.setSink(logger.toStdout);
    logger.installConsoleBridge();
    let res;
    try {
      res = await request(srv).get(`/api/public/psychologists/${PSY}/packages`).set('X-Forwarded-For', '198.51.100.7');
    } finally {
      logger.removeConsoleBridge();
      logger.setSink(previous);
      write.mockRestore();
    }
    expect(res.status).toBe(200);
    const requestId = res.headers['x-request-id'];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    const lines = out.join('').split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(2); // the handler logs before and after its query
    lines.forEach((line) => {
      const parsed = JSON.parse(line);
      expect(parsed).toMatchObject({ level: expect.any(String), time: expect.any(String), msg: expect.any(String), requestId });
    });
  });
});

describe('the logs bucket writer is retired', () => {
  it('userInteractionLogger writes one redacted line through the logger and touches no storage', async () => {
    const supabase = require('../config/supabase');
    const storageFrom = jest.spyOn(supabase.supabaseAdmin.storage, 'from');
    const uil = jest.requireActual('../utils/userInteractionLogger');
    const logger = loadLogger();
    const cap = logger.capture();
    try {
      await uil.logInteraction({ userId: 'u-1', action: 'payment_success_callback', status: 'received', details: { razorpayOrderId: 'order_1', clientEmail: V.email } });
      await uil.logBooking({ userId: 'u-1', psychologistId: 'p-1', status: 'failure', error: new Error('slot gone') });
    } finally {
      cap.restore();
    }
    expect(storageFrom).not.toHaveBeenCalled();
    expect(cap.text()).not.toContain(V.email);
    expect(cap.lines).toEqual([
      expect.objectContaining({ level: 'info', event: 'user-interaction', action: 'payment_success_callback', status: 'received', userId: 'u-1' }),
      expect.objectContaining({ level: 'warn', event: 'user-interaction', action: 'booking', status: 'failure', err: expect.objectContaining({ message: 'slot gone' }) }),
    ]);
  });
});
