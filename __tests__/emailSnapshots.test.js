/**
 * Story 13.6, requirement 6: every email koott-b sends keeps its recipient, subject and body
 * across the nodemailer upgrade. Taken before the nodemailer commit; that commit must leave
 * __snapshots__/emailSnapshots.test.js.snap unchanged.
 *
 * nodemailer.createTransport is swapped for nodemailer's own JSON transport (no network):
 * each message goes through nodemailer's real sendMail and message normalisation, and the
 * test reads back what nodemailer would send: from, to, cc, bcc, reply-to, subject, text,
 * html, and attachment names and types. Message-ID and Date are left out (random / clock).
 *
 * Covered: every send* method of utils/emailService.js (the generic sendEmail and
 * sendCustomEmail carry the emails other modules compose) and the security alert in
 * utils/securityNotifications.js: the two places that create a transport.
 *
 * Fixed inputs: fake people, a fixed clock (2026-12-10 10:00 IST) and no email settings
 * from the environment; FRONTEND_URL (required since story 13.4a) is the local
 * http://localhost:3000 that journeyApp.setTestEnv() sets. The same snapshot must hold in UTC (CI) and Asia/Kolkata (laptop).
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

const fake = require('./support/fakeSupabase.cjs');

const EMAIL_ENV = ['EMAIL_USER', 'EMAIL_PASSWORD', 'EMAIL_SERVICE', 'EMAIL_FROM', 'EMAIL_FROM_NAME', 'EMAIL_REPLY_TO',
  'EMAIL_UNSUBSCRIBE_URL', 'EMAILS_OFF', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SITE_URL',
  'PUBLIC_APP_URL', 'CLIENT_SITE_URL', 'CLIENT_EMAIL_HEADER_URL', 'THERAPIST_EMAIL_HEADER_URL',
  'COMPANY_ADMIN_EMAIL', 'ADMIN_EMAIL'];

let emailService;
let securityNotifications;
let sent;

beforeAll(async () => {
  require('./support/journeyApp.cjs').setTestEnv(); // unrefs the modules' cleanup intervals
  EMAIL_ENV.forEach((k) => delete process.env[k]);
  Object.assign(process.env, { EMAIL_USER: 'mailer@koott.test', EMAIL_PASSWORD: 'test-only' });
  jest.useFakeTimers({
    now: new Date('2026-12-10T04:30:00.000Z'),
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  emailService = require('../utils/emailService');
  securityNotifications = require('../utils/securityNotifications');
  await new Promise((r) => setImmediate(r)); // initializeTransporter is async
  await new Promise((r) => setImmediate(r));
  expect(emailService.transporter).toBeTruthy();
});
afterAll(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

beforeAll(() => {
  const capture = (transporter) => {
    const real = transporter.sendMail.bind(transporter);
    transporter.sendMail = (opts, cb) => real(opts).then((info) => { sent.push(info); if (cb) cb(null, info); return info; });
  };
  capture(emailService.transporter);
  capture(securityNotifications.emailTransporter);
});
beforeEach(() => {
  sent = [];
  fake.reset({ users: [{ id: 'a1', email: 'admin@koott.test', role: 'admin' }, { id: 'a2', email: 'root@koott.test', role: 'superadmin' }] });
});

/** What a recipient gets, read back from nodemailer's JSON transport. */
const addr = (list) => (list ? [].concat(list).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)) : undefined);
const read = (info) => {
  const m = JSON.parse(info.message);
  const out = {
    envelope: info.envelope,
    from: addr(m.from),
    to: addr(m.to),
    cc: addr(m.cc),
    bcc: addr(m.bcc),
    replyTo: addr(m.replyTo),
    subject: m.subject,
    text: m.text,
    html: m.html,
    attachments: (m.attachments || []).map((a) => ({ filename: a.filename, contentType: a.contentType })),
    headers: Object.fromEntries(Object.entries(m.headers || {}).filter(([k]) => !/^(message-id|date)$/i.test(k))),
  };
  Object.keys(out).forEach((k) => out[k] === undefined && delete out[k]);
  return out;
};

const DATE = '2026-12-15';
const TIME = '10:00:00';
const MEET = 'https://meet.google.com/abc-defg-hij';
const people = {
  clientName: 'Asha Client', psychologistName: 'Dr. Ravi Therapist', clientEmail: 'asha@client.test',
  psychologistEmail: 'ravi@therapist.test', sessionId: 'sess-0001', clientId: 'client-0001', psychologistId: 'psy-0001',
};
const PDF = Buffer.from('%PDF-1.4 test');

const CASES = {
  sendSessionConfirmation: () => emailService.sendSessionConfirmation({
    ...people, scheduledDate: DATE, scheduledTime: TIME, googleMeetLink: MEET, price: 1500, status: 'booked',
    packageInfo: { totalSessions: 4, completedSessions: 1, remainingSessions: 3, packageType: 'package_4' },
    receiptId: 'rcpt-0001', receiptPdfBuffer: PDF,
  }),
  sendClientConfirmation: () => emailService.sendClientConfirmation({
    to: people.clientEmail, clientName: people.clientName, psychologistName: people.psychologistName, scheduledDate: DATE,
    scheduledTime: TIME, googleMeetLink: MEET, googleCalendarLink: 'https://calendar.google.com/x', outlookCalendarLink: 'https://outlook.live.com/x',
    price: 1500, receiptPdfBuffer: PDF, receiptFileName: 'receipt.pdf',
  }),
  sendPsychologistConfirmation: () => emailService.sendPsychologistConfirmation({
    to: people.psychologistEmail, clientName: people.clientName, psychologistName: people.psychologistName, scheduledDate: DATE,
    scheduledTime: TIME, googleMeetLink: MEET, sessionId: people.sessionId,
  }),
  sendAdminNotification: () => emailService.sendAdminNotification({
    to: 'ops@koott.test', clientName: people.clientName, psychologistName: people.psychologistName, scheduledDate: DATE,
    scheduledTime: TIME, sessionId: people.sessionId, clientId: people.clientId, packageId: 'individual', price: 1500,
  }),
  sendRescheduleRequestNotification: () => emailService.sendRescheduleRequestNotification({
    to: 'ops@koott.test', clientName: people.clientName, psychologistName: people.psychologistName, fromDate: DATE, fromTime: TIME,
    toDate: '2026-12-16', toTime: '11:30:00', sessionId: people.sessionId, clientId: people.clientId, psychologistId: people.psychologistId,
    reasonText: 'Travelling',
  }),
  sendNewUserRegistrationNotification: () => emailService.sendNewUserRegistrationNotification({
    to: 'ops@koott.test', email: people.clientEmail, role: 'client', firstName: 'Asha', lastName: 'Client', phone: '+919999999999',
    childName: 'Kid', childAge: 9, userId: 'user-0001', clientId: people.clientId, createdAt: '2026-12-10T04:30:00.000Z',
  }),
  sendRescheduleNotification: () => emailService.sendRescheduleNotification({
    ...people, scheduledDate: '2026-12-16', scheduledTime: '11:30:00', meetLink: MEET,
  }, DATE, TIME),
  sendRescheduleEmail: () => emailService.sendRescheduleEmail({
    to: people.clientEmail, name: people.clientName, oldDate: DATE, oldTime: TIME, newDate: '2026-12-16', newTime: '11:30:00',
    sessionId: people.sessionId, meetLink: MEET, type: 'client', psychologistName: people.psychologistName,
    googleCalendarLink: 'https://calendar.google.com/x', outlookCalendarLink: 'https://outlook.live.com/x',
  }),
  sendFreeAssessmentConfirmation: () => emailService.sendFreeAssessmentConfirmation({
    clientName: people.clientName, psychologistName: people.psychologistName, assessmentDate: DATE, assessmentTime: TIME,
    assessmentNumber: 1, clientEmail: people.clientEmail, psychologistEmail: people.psychologistEmail, googleMeetLink: MEET,
    assessmentId: 'asmt-0001', clientId: people.clientId,
  }),
  sendClientFreeAssessmentConfirmation: () => emailService.sendClientFreeAssessmentConfirmation({
    to: people.clientEmail, clientName: people.clientName, psychologistName: people.psychologistName, assessmentDate: DATE,
    assessmentTime: TIME, assessmentNumber: 1, googleMeetLink: MEET,
  }),
  sendPsychologistFreeAssessmentNotification: () => emailService.sendPsychologistFreeAssessmentNotification({
    to: people.psychologistEmail, clientName: people.clientName, psychologistName: people.psychologistName, assessmentDate: DATE,
    assessmentTime: TIME, assessmentNumber: 1, googleMeetLink: MEET,
  }),
  sendEmail: () => emailService.sendEmail({ to: people.clientEmail, subject: 'A plain message', html: '<p>Hello <b>Asha</b></p>', text: 'Hello Asha' }),
  'sendCancellationNotification (client)': () => emailService.sendCancellationNotification({
    to: people.clientEmail, clientName: people.clientName, psychologistName: people.psychologistName, sessionDate: DATE, sessionTime: TIME,
    sessionId: people.sessionId,
  }),
  'sendCancellationNotification (therapist)': () => emailService.sendCancellationNotification({
    to: people.psychologistEmail, clientName: people.clientName, psychologistName: people.psychologistName, sessionDate: DATE,
    sessionTime: TIME, sessionId: people.sessionId, isPsychologist: true,
  }),
  sendTransferNotification: () => emailService.sendTransferNotification({
    to: people.clientEmail, clientName: people.clientName, oldPsychologistName: 'Dr. Old', newPsychologistName: people.psychologistName,
    sessionDate: '2026-12-16', sessionTime: '11:30:00', oldSessionDate: DATE, oldSessionTime: TIME, meetLink: MEET,
  }),
  sendNoShowNotification: () => emailService.sendNoShowNotification({
    to: people.clientEmail, clientName: people.clientName, psychologistName: people.psychologistName, sessionDate: DATE, sessionTime: TIME,
    sessionId: people.sessionId,
  }),
  sendSessionCompletionNotification: () => emailService.sendSessionCompletionNotification({
    clientName: people.clientName, childName: 'Kid', psychologistName: people.psychologistName, sessionDate: DATE, sessionTime: TIME,
    clientEmail: people.clientEmail,
  }),
  sendEventRegistrationConfirmation: () => emailService.sendEventRegistrationConfirmation({
    to: people.clientEmail, fullName: people.clientName, eventTitle: 'Parenting workshop', sessionJoinUrl: MEET,
  }),
  sendWelcomeEmail: () => emailService.sendWelcomeEmail({ to: people.clientEmail, clientName: people.clientName, tempPassword: 'Temp-Only-1', loginUrl: 'https://www.koott.in/login' }),
  sendWelcomePsychologistEmail: () => emailService.sendWelcomePsychologistEmail({ to: people.psychologistEmail, psychologistName: people.psychologistName, tempPassword: 'Temp-Only-2', loginUrl: 'https://www.koott.in/login' }),
  sendCustomEmail: () => emailService.sendCustomEmail({
    to: people.clientEmail, subject: 'Your report', html: '<p>Attached.</p>', text: 'Attached.',
    attachments: [{ filename: 'report.pdf', content: PDF, contentType: 'application/pdf' }],
  }),
  sendEventCertificate: () => emailService.sendEventCertificate({
    to: people.clientEmail, fullName: people.clientName, eventTitle: 'Parenting workshop', pdfBuffer: PDF,
    materials: [{ title: 'Slides', url: 'https://www.koott.in/slides.pdf' }],
  }),
  'securityNotifications: high-severity alert': async () => {
    await securityNotifications.sendEmailNotification({
      id: 1, type: 'rate_limit_exceeded', severity: 'high', timestamp: '2026-12-10T04:30:00.000Z', status: 'active',
      data: { ip: '198.51.100.7', userAgent: 'test', url: '/api/x', method: 'GET', limit: 500, windowMs: 900000, action: 'BLOCKED' },
    });
  },
};

describe('every email keeps its recipient, subject and body (nodemailer upgrade guard)', () => {
  it('covers every send method of utils/emailService.js', () => {
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(emailService)).filter((m) => /^send/.test(m));
    const covered = new Set(Object.keys(CASES).map((k) => k.split(' ')[0]));
    expect(methods.filter((m) => !covered.has(m))).toEqual([]);
  });

  it.each(Object.keys(CASES))('%s', async (name) => {
    await CASES[name]();
    expect(sent.length).toBeGreaterThan(0);
    // The security alert prints its time in the server's own zone (toLocaleString), so the
    // snapshot holds a placeholder for that one string; everything else is zone-free.
    const serverLocal = new Date('2026-12-10T04:30:00.000Z').toLocaleString();
    const mails = sent.map(read).map((m) => (m.html ? { ...m, html: m.html.split(serverLocal).join('<server-local time>') } : m));
    // en-IN dates come from Intl, and the ICU/CLDR data differs between Node builds:
    // official builds (CI, Docker) on ICU 78 print "15 Dec, 2026" and "10:00 am", Homebrew's
    // on ICU 79 prints "15 Dec 2026" and "10:00 AM". Fold both into the ICU 79 form so the
    // snapshot checks the email, not the ICU version of the machine running the test.
    const icuFree = JSON.parse(
      JSON.stringify(mails)
        .replace(/(\b\d{1,2} [A-Z][a-z]{2}), (\d{4})\b/g, '$1 $2')
        .replace(/(\b\d{1,2}:\d{2}) (am|pm)\b/g, (_, t, p) => `${t} ${p.toUpperCase()}`)
    );
    expect(icuFree).toMatchSnapshot();
  });
});
