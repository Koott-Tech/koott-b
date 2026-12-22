/**
 * Story 5.1, criterion 7: one long value cannot hold the API, and no text from the form reaches the
 * two redactors whose email patterns slow down with the square of the length: utils/redact.js (every
 * log line) and utils/auditLogger.js. Each is slow on its own input, so both kinds are sent: a long
 * run of letters, and `a@....@`.
 *
 * The real server.js, service, logger and console bridge on the fake Supabase; a stand-in mail server.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(60000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
/** Every string given to utils/redact.js, by itself or inside an object or an error. */
const mockRedacted = [];
jest.mock('../utils/redact', () => {
  const real = jest.requireActual('../utils/redact');
  const strings = (v, seen = new Set()) => {
    if (typeof v === 'string') mockRedacted.push(v);
    else if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !seen.has(v)) {
      seen.add(v);
      Reflect.ownKeys(v).forEach((k) => { mockRedacted.push(String(k)); strings(v[k], seen); });
    }
  };
  // A long one is noted and goes no further: the real pattern would hold this process for minutes.
  const watched = (fn) => (v, ...rest) => {
    const from = mockRedacted.length;
    strings(v);
    return mockRedacted.slice(from).some((s) => s.length > 5000) ? '[too long]' : fn(v, ...rest);
  };
  return { ...real, redactText: watched(real.redactText), redactValue: watched(real.redactValue) };
});

const { spawnSync } = require('child_process');
const path = require('path');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const KB = 1024;
const LIMIT = { 'big-five': 16 * KB, 'dass-21': 16 * KB, 'kalyana-raman': 512 * KB };
const MARK = 'quokkaberry';
const LONG = {
  letters: (n) => MARK + 'a'.repeat(Math.max(0, n - MARK.length)),
  'a@....@': (n) => `${MARK}@${'.'.repeat(Math.max(0, n - MARK.length - 2))}@`,
};
const scale = (n, v) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, v]));
let keys = 0;
const form = (slug, over = {}) => ({
  request_key: `00000000-0000-4000-8000-${String(keys += 1).padStart(12, '0')}`,
  name: 'Test Person', email: 'person@example.test', phone: '9876543210', dob: '1990-05-03', sex: 'Other',
  consent: { agreed: true, agreedAt: '2026-12-22T10:00:00.000Z' },
  answers: { 'big-five': scale(44, 3), 'dass-21': scale(21, 1), 'kalyana-raman': Array.from({ length: 10 }, () => ['a', 'b', 'c']) }[slug],
  ...(slug === 'kalyana-raman' ? { partner: 'A' } : {}),
  ...over,
});
/** The form with one value as long as the route's limit lets the whole body be. */
const filled = (slug, put, value) => {
  const room = LIMIT[slug] - Buffer.byteLength(JSON.stringify(put(form(slug), '')));
  return put(form(slug), value(room));
};
const area = (b, v) => ({ ...b, answers: Array.isArray(b.answers) ? [[v, 'b', 'c'], ...b.answers.slice(1)] : { ...b.answers, 1: v } });
const FIELDS = {
  request_key: (b, v) => ({ ...b, request_key: v }), name: (b, v) => ({ ...b, name: v }), email: (b, v) => ({ ...b, email: v }),
  phone: (b, v) => ({ ...b, phone: v }), dob: (b, v) => ({ ...b, dob: v }), sex: (b, v) => ({ ...b, sex: v }),
  consent: (b, v) => ({ ...b, consent: { agreed: true, agreedAt: v } }), 'an answer': area, 'an unknown field': (b, v) => ({ ...b, [v || 'x']: 1 }),
};

let quick = false;
it('checks the longest value each route lets in, in any field, without delay', () => {
  const fills = { ...LONG, digits: (n) => '9'.repeat(n), spaces: (n) => ' '.repeat(n), 'spaces inside': (n) => `9${' '.repeat(Math.max(0, n - 2))}x`, dots: (n) => `a@${'.a'.repeat(Math.max(0, (n - 3) >> 1))}@`, lines: (n) => '\\n'.repeat(n >> 1) };
  const cases = Object.keys(LIMIT).flatMap((slug) => Object.entries(FIELDS).flatMap(([field, put]) => Object.entries(fills).map(([fill, value]) => ({ slug, at: `${slug}, ${field}, ${fill}`, body: filled(slug, put, value) }))));
  const code = `
    const { readSubmission } = require(${JSON.stringify(path.join(__dirname, '..', 'utils', 'assessments', 'submission.js'))});
    const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    let worst = { ms: 0 };
    for (const c of cases) {
      const from = process.hrtime.bigint();
      if (readSubmission(c.slug, c.body).ok) throw new Error('accepted: ' + c.at);
      const ms = Number(process.hrtime.bigint() - from) / 1e6;
      if (ms > worst.ms) worst = { at: c.at, ms };
    }
    console.log(JSON.stringify({ worst, count: cases.length }));`;
  // A process of its own: a slow pattern cannot be interrupted, only killed.
  const r = spawnSync(process.execPath, ['-e', code], { input: JSON.stringify(cases), encoding: 'utf8', timeout: 15000, maxBuffer: 1e6 });
  expect({ signal: r.signal, stderr: r.stderr }).toEqual({ signal: null, stderr: '' });
  const { worst, count } = JSON.parse(r.stdout);
  expect(count).toBe(3 * 9 * 7);
  expect(worst.ms).toBeLessThan(500); // about 10 ms on a laptop; the pattern before took minutes
  quick = true;
});

it('isValidEmail gives the answers of the pattern it replaces', () => {
  const { isValidEmail } = require('../utils/helpers');
  const old = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const parts = ['', 'a', '.', '@', ' ', 'b.c', '\n', '..', 'é'];
  let values = [''];
  for (let i = 0; i < 5; i += 1) values = [...new Set(values.flatMap((v) => parts.map((p) => v + p)))];
  expect(values.length).toBeGreaterThan(10000);
  expect(values.filter((v) => isValidEmail(v) !== old.test(v))).toEqual([]);
  expect([`${'a'.repeat(248)}@b.co`, `${'a'.repeat(250)}@b.co`, null, { length: 5 }].map((v) => isValidEmail(v))).toEqual([true, false, false, false]);
});

describe('nothing of the form reaches a redactor', () => {
  let srv; let service; let reports; let auditLogger; let emailService; let logger; let lines; let mail;
  beforeAll(async () => {
    if (!quick) throw new Error('not run: a long value would hold this process for minutes');
    ['log', 'info', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    logger = require('../utils/logger');
    lines = logger.capture();
    srv = await listen(loadServer(require, { ASSESSMENT_REPORT_EMAIL: 'staff.one@example.test', ERROR_TRACKING: 'on', LIVE_JOBS: 'on' }));
    logger.installConsoleBridge(); // as server.js and worker.js do outside Jest
    service = require('../services/assessmentReportService');
    reports = require('../utils/assessments/reports');
    emailService = require('../utils/emailService');
    auditLogger = require('../utils/auditLogger');
    jest.spyOn(auditLogger, 'logAction');
  });
  afterAll(async () => { logger.removeConsoleBridge(); lines.restore(); await close(srv); });
  beforeEach(() => {
    fake.reset({});
    mockRedacted.length = 0;
    mail = null;
    emailService.transporter = { sendMail: async (m) => { if (mail) throw mail(m); return { accepted: m.to.split(', '), rejected: [] }; } };
  });
  afterEach(() => {
    expect(mockRedacted.filter((s) => s.includes(MARK)).map((s) => s.slice(0, 80))).toEqual([]);
    expect(Math.max(0, ...mockRedacted.map((s) => s.length))).toBeLessThan(2500); // a short stack is the longest
    expect(auditLogger.logAction).not.toHaveBeenCalled();
    expect(['audit_logs', 'security_logs'].flatMap((t) => fake.rows(t))).toEqual([]);
    expect(lines.text()).not.toContain(MARK);
  });

  let visitors = 0;
  const post = (slug, body) => request(srv).post(`/api/assessment-reports/${slug}`).set('X-Forwarded-For', `203.0.113.${visitors += 1}`).set('Content-Type', 'application/json').send(body);
  /** The longest form that is accepted, with the visitor's own fields as long as they may be. */
  const longest = (value) => form('kalyana-raman', {
    name: value(120), email: `${MARK}${'a'.repeat(99 - MARK.length)}@${'b.'.repeat(8)}test`, answers: Array.from({ length: 10 }, () => [value(5000), value(5000), value(5000)]),
  });

  it.each(Object.entries(LONG))('the largest accepted form, %s: stored, then reported', async (_, value) => {
    const from = Date.now();
    const body = longest(value);
    expect((await post('kalyana-raman', body)).status).toBe(200);
    expect((await post('kalyana-raman', { ...body, partner: 'B' })).status).toBe(409);
    expect(Date.now() - from).toBeLessThan(5000);
    expect(await service.sendWaitingReports()).toMatchObject({ sent: 1 });
  });

  it.each(Object.entries(LONG))('the largest refused bodies, %s', async (_, value) => {
    const from = Date.now();
    for (const slug of Object.keys(LIMIT)) {
      for (const field of ['name', 'email', 'an answer', 'an unknown field']) {
        expect((await post(slug, filled(slug, FIELDS[field], value))).status).toBe(400);
      }
      expect((await post(slug, form(slug, { name: value(LIMIT[slug]) }))).status).toBe(413);
      expect((await post(slug, `{"name":"${value(LIMIT[slug] - 60)}", ${MARK}`)).body.code).toBe('BAD_REQUEST'); // the unreadable body
      expect((await post(slug, value(LIMIT[slug] - 60))).body.code).toBe('BAD_REQUEST');
    }
    expect(Date.now() - from).toBeLessThan(10000);
  });

  it('an answer shaped like the lines of a stack is not logged, whatever quotes it', async () => {
    const real = `    at ${require.resolve('../services/assessmentReportService')}:7:7`;
    const lies = [`   at home, ${MARK}, very low since 10:30:15`, `    at ${MARK} (/app/mail.js:1:2)`, `    at /srv/${MARK}.js:1:2`, `    at ${MARK} (${__filename}:3:4)`, `    at (${MARK}) (${MARK}:3:4)`].join('\n');
    const errors = [
      new Error(`${lies}\n${real.replace(':7:7', ':1030:15')}`), // even with a true path: the message goes first
      new Error(lies),                                                     // in the message, so at the top of the stack
      Object.assign(new Error('x'), { stack: `Error: x\n${lies}\n${real}` }), // in the stack only, as when a library rewrites it
      Object.assign(new Error(lies), { message: 'changed later' }),
      Object.assign(new Error('x'), { code: MARK }), Object.assign(new Error('x'), { name: MARK }), Object.assign(new Error('x'), { code: '9123456780' }),
    ];
    expect((await post('dass-21', form('dass-21'))).status).toBe(200);
    const supabase = require('../config/supabase').supabaseAdmin;
    for (const err of errors) {
      mail = () => err;
      expect(await service.sendWaitingReports()).toMatchObject({ missed: 1 });
      await supabase.from('assessment_submissions').update({ email_due_at: '2020-01-01T00:00:00.000Z' }).not('email_due_at', 'is', null);
    }
    expect(lines.text()).not.toMatch(/at home|very low|9123456780|1030:15/);
    expect(lines.text()).toContain('assessmentReportService.js:7:7'); // a real place still shows
  });

  it.each(Object.entries(LONG))('errors that quote the form at length, %s: the database, the PDF, the mail server, the route', async (_, value) => {
    const quote = value(200 * KB);
    const quoting = Object.assign(new Error(quote), { code: quote, details: quote, hint: quote, response: quote, name: quote });
    quoting.stack = `Error: ${quote}\n    at ${quote}\n    at ${MARK} for (${MARK})\n    at sendMail (/app/mail.js:1:2)`; // its stack too

    fake.failNext('assessment_submissions', 'insert', { code: '23514', message: quote, details: `Failing row contains (${quote})`, hint: quote });
    expect((await post('kalyana-raman', longest(value))).status).toBe(503);
    fake.failNext('assessment_submissions', 'insert', { message: quote, details: quote });
    expect((await post('kalyana-raman', longest(value))).status).toBe(503);

    expect((await post('kalyana-raman', longest(value))).status).toBe(200);
    mail = () => quoting;
    await service.sendWaitingReports();
    mail = null;
    const supabase = require('../config/supabase').supabaseAdmin;
    await supabase.from('assessment_submissions').update({ email_due_at: '2020-01-01T00:00:00.000Z' }).not('email_due_at', 'is', null);
    const broken = jest.spyOn(reports, 'buildKalyanaResponsesReport').mockRejectedValue(quoting);
    await service.sendWaitingReports();
    broken.mockRestore();
    expect(fake.rows('assessment_submissions')[0]).toMatchObject({ email_attempts: 2, email_error: 'pdf-failed' });
    fake.failNext('assessment_submissions', 'select', { code: quote, message: quote });
    await expect(service.sendWaitingReports()).rejects.toThrow('waiting reports could not be read');
    await service.sendWaitingReports().catch((err) => logger.error({ err }, 'as the job runner logs it'));

    // An error nobody expected, through the route's last handler and the app's own.
    const insert = jest.spyOn(supabase, 'from').mockImplementation(() => { throw quoting; });
    expect((await post('kalyana-raman', longest(value))).status).toBe(503);
    await service.sendWaitingReports().catch((err) => logger.error({ err }, 'as the job runner logs it'));
    insert.mockRestore();
    const events = lines.lines.map((l) => l.event);
    expect(events).toEqual(expect.arrayContaining(['assessment-reports.not-saved', 'assessment-reports.email-failed', 'assessment-reports.pdf-failed', 'exception']));
  });
});
