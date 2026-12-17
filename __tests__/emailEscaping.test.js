/**
 * Story 12.2, requirement 5 (R12; SB-18): emails escape what people type.
 *
 *   - Every send method of utils/emailService.js, given a hostile name, title, message or
 *     address in every value a person supplies, sends HTML with no live tag from it: no
 *     <script>, no <img onerror>, no <a> it did not write itself. The text shows as typed.
 *   - A URL placed in an href is https: or Koott's own; javascript:, data: and http: elsewhere
 *     are left out.
 *   - An ordinary name renders exactly as before: emailSnapshots.test.js (unchanged snapshot).
 *   - The local copies (rescheduleRequestsController, financeController, tasksController,
 *     refundsController, hrExtrasController and utils/sessionCalendar's calendar-text escape)
 *     use the shared utils/escapeHtml.js, and the inline alert emails (payment, webhook,
 *     overbooking and daily crawler) escape names too.
 *
 * Written first: on the code before the fix (922bd9c) the templates put names, titles, reasons
 * and links into the HTML as they came, so the hostile values arrived as live tags and
 * javascript: links (21 templates, the 6 local copies, the 4 alert senders and the overbooking
 * alert failed).
 * nodemailer's JSON transport (no network), as emailSnapshots.test.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('nodemailer', () => {
  const real = jest.requireActual('nodemailer');
  return {
    ...real,
    createTransport: () => {
      const transport = real.createTransport({ jsonTransport: true });
      transport.verify = async () => true;
      return transport;
    },
  };
});

const fs = require('fs');
const path = require('path');
const fake = require('./support/fakeSupabase.cjs');

let emailService;
let sent;

beforeAll(async () => {
  require('./support/journeyApp.cjs').setTestEnv();
  ['EMAIL_FROM', 'EMAIL_REPLY_TO', 'EMAILS_OFF', 'SITE_URL', 'PUBLIC_APP_URL', 'COMPANY_ADMIN_EMAIL', 'ADMIN_EMAIL']
    .forEach((k) => delete process.env[k]);
  Object.assign(process.env, { EMAIL_USER: 'mailer@koott.test', EMAIL_PASSWORD: 'test-only', COMPANY_ADMIN_EMAIL: 'ops@koott.test' });
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  emailService = require('../utils/emailService');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  expect(emailService.transporter).toBeTruthy();
  const real = emailService.transporter.sendMail.bind(emailService.transporter);
  emailService.transporter.sendMail = (opts, cb) => real(opts).then((info) => { sent.push(info); if (cb) cb(null, info); return info; });
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => {
  sent = [];
  fake.reset({ users: [{ id: 'a1', email: 'admin@koott.test', role: 'admin' }] });
});

// A name that would be live HTML if put in as it came.
const H = 'Eve<script>alert(1)</script><img src=x onerror=alert(1)><a href="https://evil.test/x">click</a>"\'&';
const BAD_URL = 'javascript:alert(document.cookie)';
const DATE = '2026-12-15';
const TIME = '10:00:00';
const PDF = Buffer.from('%PDF-1.4 test');
const p = { clientName: H, psychologistName: H, clientEmail: 'asha@client.test', psychologistEmail: 'ravi@therapist.test', sessionId: 'sess-0001', clientId: 'client-0001', psychologistId: 'psy-0001' };

const CASES = {
  sendSessionConfirmation: () => emailService.sendSessionConfirmation({
    ...p, scheduledDate: DATE, scheduledTime: TIME, googleMeetLink: BAD_URL, price: 1500, status: 'booked',
    packageInfo: { totalSessions: 4, completedSessions: 1, remainingSessions: 3, packageType: 'package_4' }, tempPassword: H,
  }),
  sendClientConfirmation: () => emailService.sendClientConfirmation({
    to: p.clientEmail, clientName: H, psychologistName: H, scheduledDate: DATE, scheduledTime: TIME, googleMeetLink: BAD_URL,
    googleCalendarLink: BAD_URL, outlookCalendarLink: BAD_URL, price: 1500, tempPassword: H,
    packageInfo: { totalSessions: 4, completedSessions: 1 },
  }),
  sendPsychologistConfirmation: () => emailService.sendPsychologistConfirmation({
    to: p.psychologistEmail, clientName: H, psychologistName: H, scheduledDate: DATE, scheduledTime: TIME, googleMeetLink: BAD_URL,
    googleCalendarLink: BAD_URL, outlookCalendarLink: BAD_URL, sessionId: H,
  }),
  sendAdminNotification: () => emailService.sendAdminNotification({
    to: 'ops@koott.test', clientName: H, psychologistName: H, scheduledDate: H, scheduledTime: H, sessionId: H, clientId: H, packageId: H, price: 1500,
  }),
  sendRescheduleRequestNotification: () => emailService.sendRescheduleRequestNotification({
    to: 'ops@koott.test', clientName: H, psychologistName: H, fromDate: DATE, fromTime: TIME, toDate: '2026-12-16', toTime: '11:30:00',
    sessionId: H, clientId: H, psychologistId: H, reasonText: H,
  }),
  sendNewUserRegistrationNotification: () => emailService.sendNewUserRegistrationNotification({
    to: 'ops@koott.test', email: H, role: H, firstName: H, lastName: H, phone: H, childName: H, childAge: H, userId: H, clientId: H,
    createdAt: '2026-12-10T04:30:00.000Z',
  }),
  sendRescheduleNotification: () => emailService.sendRescheduleNotification({
    ...p, scheduledDate: '2026-12-16', scheduledTime: '11:30:00', meetLink: BAD_URL,
  }, DATE, TIME),
  sendRescheduleEmail: () => emailService.sendRescheduleEmail({
    to: p.clientEmail, name: H, oldDate: DATE, oldTime: TIME, newDate: '2026-12-16', newTime: '11:30:00', sessionId: H, meetLink: BAD_URL,
    type: 'client', psychologistName: H, googleCalendarLink: BAD_URL, outlookCalendarLink: BAD_URL,
  }),
  sendFreeAssessmentConfirmation: () => emailService.sendFreeAssessmentConfirmation({
    clientName: H, psychologistName: H, assessmentDate: DATE, assessmentTime: TIME, assessmentNumber: 1, clientEmail: p.clientEmail,
    psychologistEmail: p.psychologistEmail, googleMeetLink: BAD_URL, assessmentId: H, clientId: H,
  }),
  sendClientFreeAssessmentConfirmation: () => emailService.sendClientFreeAssessmentConfirmation({
    to: p.clientEmail, clientName: H, psychologistName: H, assessmentDate: DATE, assessmentTime: TIME, assessmentNumber: 1, googleMeetLink: BAD_URL,
  }),
  sendPsychologistFreeAssessmentNotification: () => emailService.sendPsychologistFreeAssessmentNotification({
    to: p.psychologistEmail, clientName: H, psychologistName: H, assessmentDate: DATE, assessmentTime: TIME, assessmentNumber: 1, googleMeetLink: BAD_URL,
  }),
  'sendCancellationNotification (client)': () => emailService.sendCancellationNotification({
    to: p.clientEmail, clientName: H, psychologistName: H, sessionDate: DATE, sessionTime: TIME, sessionId: H,
  }),
  'sendCancellationNotification (therapist)': () => emailService.sendCancellationNotification({
    to: p.psychologistEmail, clientName: H, psychologistName: H, sessionDate: DATE, sessionTime: TIME, sessionId: H, isPsychologist: true,
  }),
  'sendTransferNotification (client)': () => emailService.sendTransferNotification({
    to: p.clientEmail, clientName: H, oldPsychologistName: H, newPsychologistName: H, sessionDate: '2026-12-16', sessionTime: '11:30:00',
    oldSessionDate: DATE, oldSessionTime: TIME, meetLink: BAD_URL,
  }),
  'sendTransferNotification (therapist)': () => emailService.sendTransferNotification({
    to: p.psychologistEmail, clientName: H, oldPsychologistName: H, newPsychologistName: H, sessionDate: '2026-12-16', sessionTime: '11:30:00',
    oldSessionDate: DATE, oldSessionTime: TIME, meetLink: BAD_URL, isPsychologist: true,
  }),
  sendNoShowNotification: () => emailService.sendNoShowNotification({
    to: p.clientEmail, clientName: H, psychologistName: H, sessionDate: DATE, sessionTime: TIME, sessionId: H,
  }),
  sendSessionCompletionNotification: () => emailService.sendSessionCompletionNotification({
    clientName: H, childName: H, psychologistName: H, sessionDate: DATE, sessionTime: TIME, clientEmail: p.clientEmail,
  }),
  sendEventRegistrationConfirmation: () => emailService.sendEventRegistrationConfirmation({
    to: p.clientEmail, fullName: H, eventTitle: H, sessionJoinUrl: BAD_URL,
  }),
  sendWelcomeEmail: () => emailService.sendWelcomeEmail({ to: p.clientEmail, clientName: H, tempPassword: H, loginUrl: BAD_URL }),
  sendWelcomePsychologistEmail: () => emailService.sendWelcomePsychologistEmail({ to: p.psychologistEmail, psychologistName: H, tempPassword: H, loginUrl: BAD_URL }),
  sendEventCertificate: () => emailService.sendEventCertificate({
    to: p.clientEmail, fullName: H, eventTitle: H, pdfBuffer: PDF, materials: [{ title: H, url: BAD_URL }],
  }),
};
// sendEmail and sendCustomEmail send HTML their callers wrote (the callers escape): below.
const PASS_THROUGH = ['sendEmail', 'sendCustomEmail'];

const htmlOf = (info) => JSON.parse(info.message).html || '';

/** Live markup that came from the hostile value, or a link that is neither https nor Koott's. */
function problems(html) {
  const out = [];
  if (/<script/i.test(html)) out.push('a live <script>');
  if (/<img[^>]*onerror/i.test(html)) out.push('a live <img onerror>');
  if (/<a href="https:\/\/evil\.test/i.test(html)) out.push('a live <a> to evil.test');
  if (/javascript:/i.test(html)) out.push('a javascript: URL');
  const hrefs = [...html.matchAll(/\bhref\s*=\s*"([^"]*)"/gi)].map((m) => m[1]);
  hrefs.filter((h) => h && !/^(https:\/\/|http:\/\/localhost:3000\/|http:\/\/localhost:3000$|mailto:|tel:|#|\/)/i.test(h))
    .forEach((h) => out.push(`an href that is not https or Koott's: ${h.slice(0, 60)}`));
  return out;
}

describe('every template escapes what people type', () => {
  it('covers every send method that writes its own HTML', () => {
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(emailService)).filter((m) => /^send/.test(m));
    const covered = new Set([...Object.keys(CASES).map((k) => k.split(' ')[0]), ...PASS_THROUGH]);
    expect(methods.filter((m) => !covered.has(m))).toEqual([]);
  });

  it.each(Object.keys(CASES))('%s: no live tag, no unsafe link; the name shows as typed', async (name) => {
    await CASES[name]();
    expect(sent.length).toBeGreaterThan(0);
    sent.forEach((info) => {
      const html = htmlOf(info);
      expect(problems(html)).toEqual([]);
      expect(html).toContain('Eve&lt;script&gt;alert(1)&lt;/script&gt;');
    });
  });
});

describe('utils/escapeHtml', () => {
  const { escapeHtml, safeHref, escapeIcsText } = require('../utils/escapeHtml');

  it('escapes the five characters and leaves an ordinary name as it is', () => {
    expect(escapeHtml(`<a href="x">O'Neil & co</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;O&#39;Neil &amp; co&lt;/a&gt;');
    expect(escapeHtml('Asha Client')).toBe('Asha Client');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });

  it.each([
    ['https://meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-defg-hij'],
    ['https://calendar.google.com/x?a=1&b=2', 'https://calendar.google.com/x?a=1&b=2'],
    ['/profile/receipts', '/profile/receipts'],
    ['http://localhost:3000/login', 'http://localhost:3000/login'],
    ['javascript:alert(1)', ''],
    [' JavaScript:alert(1)', ''],
    ['data:text/html,<script>alert(1)</script>', ''],
    ['http://evil.test/', ''],
    ['//evil.test/x', ''],
    ['https://x.test/"><script>', 'https://x.test/&quot;&gt;&lt;script&gt;'],
    ['', ''],
    [null, ''],
  ])('safeHref(%j) → %j', (url, out) => {
    expect(safeHref(url)).toBe(out);
  });

  it('escapes calendar text as RFC 5545 asks', () => {
    expect(escapeIcsText('a;b,c\\d\ne')).toBe('a\\;b\\,c\\\\d\\ne');
  });
});

describe('the local copies use the shared helper', () => {
  const ROOT = path.join(__dirname, '..');
  it.each([
    'controllers/rescheduleRequestsController.js', 'controllers/financeController.js', 'controllers/tasksController.js',
    'controllers/refundsController.js', 'controllers/hrExtrasController.js', 'utils/sessionCalendar.js',
  ])('%s requires utils/escapeHtml and defines no escaper of its own', (file) => {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    expect(src).toMatch(/require\('\.\.\/utils\/escapeHtml'\)|require\('\.\/escapeHtml'\)/);
    expect(src).not.toMatch(/replace\(\/\[&<>"'\]\/g/);
    expect(src).not.toMatch(/function escapeHtml\s*\(|const escapeHtml\s*=\s*\(|const esc\s*=\s*\(/);
  });

  it.each([
    'controllers/paymentController.js', 'controllers/razorpayWebhookController.js',
    'services/overbookingCrawlerService.js', 'jobs/dailyCrawlerJob.js',
  ])('%s (inline alert emails) requires utils/escapeHtml', (file) => {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    expect(src).toMatch(/require\('\.\.\/utils\/escapeHtml'\)/);
  });
});

describe('inline alert emails', () => {
  it('the overbooking alert shows a hostile client and therapist name as text', () => {
    const crawler = require('../services/overbookingCrawlerService');
    const sessions = [
      { id: 's1', client_id: 'c1', psychologist_id: 'p1', scheduled_date: DATE, scheduled_time: TIME, status: 'booked', source: H },
      { id: 's2', client_id: 'c1', psychologist_id: 'p1', scheduled_date: DATE, scheduled_time: TIME, status: 'booked' },
    ];
    const pMap = new Map([['p1', { id: 'p1', first_name: H, last_name: '', email: 'ravi@therapist.test' }]]);
    const cMap = new Map([['c1', { id: 'c1', first_name: H, last_name: '', phone_number: H, user: { email: 'asha@client.test' } }]]);
    const html = crawler.buildEmailHtml([sessions], pMap, cMap, 2);
    expect(problems(html)).toEqual([]);
    expect(html).toContain('Eve&lt;script&gt;');
  });
});
