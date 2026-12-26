/**
 * Every kind of email koott-b makes, with made-up people (scripts/make-emails.js). The texts are not here: each
 * kind asks the same function that the running program asks.
 *
 *   KINDS   { id: { when, mails: [to whom, …], make } }   `make` hands the emails to utils/emailService.js, in the
 *           order of `mails`. `when` says what sends it; NOBODY: the text exists, nothing sends it now
 *   SITES   every place in koott-b that sends an email, how many calls stand there, and the kinds they send
 *
 * A new email: add its kind here, and its place to SITES. __tests__/makeEmails.test.js looks for every place
 * in the code and is red until both are there.
 */
const NOBODY = 'Nothing sends it at present';

const DAY = '2027-01-12';
const LATER = '2027-01-14';
const TIME = '10:00:00';
const MEET = 'https://meet.google.com/abc-defg-hij';
const ORDER = 'order_madeup0001';
const PAYMENT = 'pay_madeup0001';
const idOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLIENT = 'asha.example@example.com';
const THERAPIST = 'ravi.example@example.com';
const STAFF = 'staff@example.com';
const PEOPLE = {
  clientName: 'Asha Example', psychologistName: 'Ravi Example', clientEmail: CLIENT, psychologistEmail: THERAPIST,
  sessionId: idOf(1), psychologistId: idOf(3),
};
const PDF = Buffer.from('%PDF-1.4\n% made up, not a real document\n%%EOF\n');
const NOTE = 'This is a made-up note from the team.';
const SESSION = { scheduled_date: DAY, scheduled_time: TIME };
const about = { kind: 'Made-up email' };

const mail = () => require('../../utils/emailService');
const send = (to, content) => mail().sendEmail({ to, ...content, about });
const sendCustom = (to, content) => mail().sendCustomEmail({ to, ...content, about });
const code = (type) => () => require('../../utils/emailVerificationService').sendOTPEmail(CLIENT, '123456', type, 'client', idOf(4));
const link = (why) => () => send(CLIENT, require('../../services/accountPasswords').linkMail(`${require('../../config/env').FRONTEND_URL}/login#reset=made-up`, why));
const refund = (word, values) => () => {
  const { clientMail, CLIENT_WORDS } = require('../../controllers/refundsController');
  return send(CLIENT, clientMail('Asha', ...CLIENT_WORDS[word]({ note: NOTE, amount: 1500, session: true, reference: 'rfnd_madeup0001', ...values })));
};
const TAKEN = {
  notes: { clientName: 'Asha Example', clientEmail: CLIENT }, amountInr: 1500, whenIst: `${DAY} 10:00 IST`, slotLock: { psychologist_id: idOf(3) },
  orderId: ORDER, paymentId: PAYMENT, clashes: [{ source: 'session', id: idOf(5) }],
};
const taken = (values) => async () => {
  const { takenSlotStaffMail, takenSlotClientMail } = require('../../controllers/razorpayWebhookController');
  await send(STAFF, takenSlotStaffMail({ ...TAKEN, ...values }));
  await send(CLIENT, takenSlotClientMail({ ...TAKEN, ...values }));
};
const scale = (n, v) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, v]));
const report = (assessment, over) => async () => sendCustom(STAFF, await require('../../services/assessmentReportService').compose({
  id: idOf(6), assessment, name: 'Asha Example', email: CLIENT, phone: '+91 90000 00000', address: '1 Example Street', sex: 'Female', dob: '1990-01-01',
  assessment_date: '12 January 2027', consent: { agreedAt: '2027-01-12T04:30:00.000Z', choiceSection: 6, anonymisedUse: 'decline' }, email_attempts: 1, ...over,
}));
const closed = (values) => () => {
  const { closedDayMessage, closedDayMail } = require('../../utils/closedDayWords');
  return sendCustom(THERAPIST, closedDayMail(closedDayMessage({ firstName: 'Ravi', firstDay: DAY, lastDay: LATER, ...values })));
};
const alert = (which, ...values) => () => {
  const { alertMail, ALERTS } = require('../../services/dailyBookingReport');
  return sendCustom(STAFF, alertMail(DAY, ALERTS[which](DAY, ...values)));
};
const receipt = (receiptLabel) => () => sendCustom(THERAPIST, {
  ...require('../../controllers/financeController').receiptMail({ receiptLabel, safeReceiptNo: 'EXAMPLE-001', safeRecipientName: 'Ravi Example', message: NOTE }),
  attachments: [{ filename: 'example.pdf', content: PDF, contentType: 'application/pdf' }],
});
const paymentMail = (name, values) => () => send(STAFF, require('../../controllers/paymentController')[name]({
  razorpay_order_id: ORDER, razorpay_payment_id: PAYMENT, clientId: idOf(2), actualPsychologistId: idOf(3), actualScheduledDate: DAY, actualScheduledTime: TIME,
  paymentRecord: { id: idOf(7), client_id: idOf(2), amount: 1500 }, ...values,
}));
const cancelled = (to, isPsychologist) => () => mail().sendCancellationNotification({ ...PEOPLE, to, sessionDate: DAY, sessionTime: TIME, isPsychologist });
const transferred = (to, isPsychologist) => () => mail().sendTransferNotification({
  ...PEOPLE, to, oldPsychologistName: 'Meera Example', newPsychologistName: 'Ravi Example', sessionDate: LATER, sessionTime: '11:30:00',
  oldSessionDate: DAY, oldSessionTime: TIME, meetLink: MEET, isPsychologist,
});
const booked = (values) => () => mail().sendSessionConfirmation({
  ...PEOPLE, scheduledDate: DAY, scheduledTime: TIME, googleMeetLink: MEET, price: 1500, status: 'booked', ...values,
});

const KINDS = {
  // ── bookings ──
  'session-booked': {
    when: 'A session is booked: on the site after the payment, or by staff', mails: ['client', 'therapist', 'staff'],
    make: booked({ receiptId: idOf(8), receiptPdfBuffer: PDF }),
  },
  'session-booked-package': {
    when: 'The same, for a session of a package', mails: ['client', 'therapist', 'staff'],
    make: booked({ packageInfo: { totalSessions: 4, completedSessions: 1, remainingSessions: 3, packageType: 'package_4' } }),
  },
  'session-moved': {
    when: 'A session is moved to another time', mails: ['client', 'therapist'],
    make: () => mail().sendRescheduleNotification({ ...PEOPLE, scheduledDate: LATER, scheduledTime: '11:30:00', meetLink: MEET }, DAY, TIME),
  },
  'move-asked': {
    when: 'A client asks for another time, and staff must decide', mails: ['staff'],
    make: () => mail().sendRescheduleRequestNotification({
      ...PEOPLE, to: STAFF, fromDate: DAY, fromTime: TIME, toDate: LATER, toTime: '11:30:00', reasonText: NOTE,
    }),
  },
  'move-declined': {
    when: 'Staff decline that request', mails: ['client'],
    make: () => send(CLIENT, require('../../controllers/rescheduleRequestsController')
      .declinedMail({ client: { first_name: 'Asha', last_name: 'Example' }, session: SESSION, reason: NOTE })),
  },
  'session-cancelled-client': { when: 'A session is cancelled', mails: ['client'], make: cancelled(CLIENT, false) },
  'session-cancelled-therapist': { when: 'A session is cancelled', mails: ['therapist'], make: cancelled(THERAPIST, true) },
  'session-transferred-client': { when: 'A session goes to another therapist', mails: ['client'], make: transferred(CLIENT, false) },
  'session-transferred-therapist': { when: 'A session goes to another therapist', mails: ['the new therapist'], make: transferred(THERAPIST, true) },
  // ── money ──
  'paid-too-late-refunded': { when: 'A payment came after its time was taken, and was sent back', mails: ['staff', 'client'], make: taken({ refunded: true, refundId: 'rfnd_madeup0001' }) },
  'paid-too-late-waiting': { when: 'The same, and Razorpay has not said yet whether it was sent back', mails: ['staff', 'client'], make: taken({ unknown: true }) },
  'paid-too-late-not-sent': { when: 'The same, and Razorpay could not be reached for half an hour, so nothing was sent back yet', mails: ['staff', 'client'], make: taken({ refundError: 'a made-up reason', automatic: true }) },
  'paid-too-late-failed': { when: 'The same, and it could not be sent back', mails: ['staff', 'client'], make: taken({ refundError: 'a made-up reason' }) },
  'refund-on-its-way': { when: 'Razorpay takes the refund of a cancelled session', mails: ['client'], make: refund('onItsWay') },
  'refund-by-hand': { when: 'Staff write down a refund they made by hand', mails: ['client'], make: refund('byHand') },
  'refund-refused': { when: 'Staff refuse a refund', mails: ['client'], make: refund('refused', { cancelled: true }) },
  'cancelled-without-refund': { when: 'Staff cancel a session as the client asked, without a refund', mails: ['client'], make: refund('cancelled') },
  'cancellation-refused': { when: 'Staff keep a session that the client asked to cancel', mails: ['client'], make: refund('kept') },
  'booking-failed': {
    when: 'A payment came in, and its session could not be saved', mails: ['staff'],
    make: paymentMail('bookingFailedMail', { sessionError: { code: 'MADE_UP', message: 'a made-up error' } }),
  },
  'payment-stopped': {
    when: 'The program stopped at an error while it took a payment in', mails: ['staff'],
    make: paymentMail('paymentStoppedMail', { error: Object.assign(new Error('a made-up error'), { stack: 'Error: a made-up error' }), body: { razorpay_order_id: ORDER } }),
  },
  'payment-risk': {
    when: "Razorpay's risk check declined a payment", mails: ['staff'],
    make: paymentMail('riskCheckMail', {
      error: { code: 'BAD_REQUEST_ERROR', description: 'a made-up error', reason: 'payment_risk_check_failed', step: 'payment_authorization', metadata: { payment_id: PAYMENT } },
      params: { razorpay_order_id: ORDER },
    }),
  },
  'payout-receipt': { when: "Finance sends a therapist's payout receipt", mails: ['therapist'], make: receipt('Payout Receipt') },
  'salary-certificate': { when: 'Finance sends a salary certificate', mails: ['employee'], make: receipt('Salary Certificate') },
  // ── accounts ──
  'code-sign-up': { when: 'Somebody signs up with an email address', mails: ['client'], make: code('registration') },
  'code-new-password': { when: '"Forgot password"', mails: ['whoever asked'], make: code('password_reset') },
  'code-new-email': { when: 'Somebody changes the email address of an account', mails: ['whoever asked'], make: code('email_change') },
  'link-new-password': { when: '"Forgot password", after too many codes', mails: ['whoever asked'], make: link('reset') },
  'link-password-closed': { when: 'A sign-in with a password that can be guessed', mails: ['owner of the account'], make: link('help') },
  'new-account': {
    when: 'A new account is made', mails: ['staff'],
    make: () => mail().sendNewUserRegistrationNotification({
      to: STAFF, email: CLIENT, role: 'client', firstName: 'Asha', lastName: 'Example', phone: '+91 90000 00000', userId: idOf(9), clientId: idOf(2), createdAt: '2027-01-10T04:30:00.000Z',
    }),
  },
  // ── events ──
  'event-registered': {
    when: 'Somebody registers for an event, or staff send it again', mails: ['whoever registered'],
    make: () => mail().sendEventRegistrationConfirmation({ to: CLIENT, fullName: 'Asha Example', eventTitle: 'An example workshop', sessionJoinUrl: MEET }),
  },
  'event-certificate': {
    when: 'Staff send the certificates of an event', mails: ['whoever took part'],
    make: () => mail().sendEventCertificate({
      to: CLIENT, fullName: 'Asha Example', eventTitle: 'An example workshop', pdfBuffer: PDF, materials: [{ title: 'Example slides', url: 'https://example.com/slides.pdf' }],
    }),
  },
  // ── assessments ──
  'assessment-big-five': { when: 'A Big Five assessment is sent in on the site', mails: ['staff'], make: report('big_five', { answers: scale(44, 3) }) },
  'assessment-dass21': { when: 'A DASS-21 assessment is sent in on the site', mails: ['staff'], make: report('dass21', { answers: scale(21, 1) }) },
  'assessment-kalyana-raman': {
    when: 'A Kalyana Raman assessment is sent in on the site', mails: ['staff'],
    make: report('kalyana_raman', { partner: 'A', answers: Array.from({ length: 10 }, () => ['A made-up answer', 'Another made-up answer', 'A third made-up answer']) }),
  },
  // ── the team ──
  'task': {
    when: 'A task is given to somebody, changes, or is due soon', mails: ['whoever has the task'],
    make: () => send(STAFF, require('../../controllers/tasksController').taskMail({ id: idOf(10), title: 'An example task', deadline: '2027-01-12T04:30:00.000Z', deadline_has_time: true }, 'You have a new task')),
  },
  'safety-alert': {
    when: 'A therapist raises a safety concern', mails: ['clinical lead'],
    make: () => send(STAFF, require('../../controllers/hrExtrasController').safetyMail({ from: 'Ravi Example', clientRef: 'K-000000', summary: NOTE, alert: { contact_now: 'by phone' } })),
  },
  'closed-days': { when: 'An event in the Google Calendar of a therapist closed days', mails: ['therapist'], make: closed({ kind: 'soon', sessions: [SESSION] }) },
  'closed-days-tomorrow': { when: 'The evening before such days', mails: ['therapist'], make: closed({ kind: 'evening' }) },
  // ── what the worker looks at ──
  'daily-report': {
    when: 'Every night: the bookings of the day and the sessions of the day before', mails: ['readers of the report'],
    make: () => {
      const slots = [{ ...SESSION, session_type: 'individual', status: 'booked', session_minutes: 50 }];
      const groups = [{ name: 'Ravi Example', slots }];
      return sendCustom(STAFF, { ...require('../../services/dailyBookingReport').toEmail({ date: DAY, yesterday: '2027-01-11', today: { total: 1, groups }, past: { total: 1, groups, held: 0, unmarked: 1 } }), to: STAFF });
    },
  },
  'daily-report-failed': { when: 'That report could not be sent', mails: ['staff'], make: alert('failed', 'a made-up reason', false) },
  'daily-report-unclear': { when: 'Nobody knows whether that report was sent', mails: ['staff'], make: alert('cutOff') },
  'daily-report-refused': { when: 'The mail server refused one of its readers', mails: ['staff'], make: alert('refused', 1) },
  'sessions-today': {
    when: 'Every night: sessions of the day without a link, an email or a WhatsApp', mails: ['staff'],
    make: () => send(STAFF, require('../../jobs/dailyCrawlerJob').checkMail({
      today: DAY, checked: 5,
      missingSessions: [{
        scheduled_time: TIME, clientName: 'Asha Example', clientEmail: CLIENT, clientPhone: '+91 90000 00000', psychName: 'Ravi Example',
        problems: ['Meet Link + Event ID', 'Email'], reasons: ['calendar: missing', 'email: never sent'], kinds: ['calendar', 'email'],
      }],
    })),
  },
  'double-booking': {
    when: 'Every day: two sessions of a therapist at the same time', mails: ['staff'],
    make: () => {
      const row = (n) => ({ id: idOf(n), client_id: idOf(2), psychologist_id: idOf(3), ...SESSION, status: 'booked', source: 'website' });
      const therapists = new Map([[idOf(3), { first_name: 'Ravi', last_name: 'Example', email: THERAPIST }]]);
      const clients = new Map([[idOf(2), { first_name: 'Asha', last_name: 'Example', phone_number: '+91 90000 00000', user: { email: CLIENT } }]]);
      return sendCustom(STAFF, require('../../services/overbookingCrawlerService').buildEmail([[row(11), row(12)]], therapists, clients, 2));
    },
  },
  'security-alert': {
    when: 'One address asks far too often (at most 5 emails an hour)', mails: ['admins'],
    make: () => require('../../utils/securityNotifications').sendEmailNotification({
      id: 1, type: 'rate_limit_exceeded', severity: 'high', timestamp: '2027-01-12T04:30:00.000Z', status: 'active',
      data: { ip: '198.51.100.7', userAgent: 'example', url: '/api/example', method: 'GET', limit: 500, windowMs: 900000, action: 'BLOCKED' },
    }),
  },
  // ── texts that nothing sends now ──
  'free-assessment-booked': {
    when: NOBODY, mails: ['client', 'therapist', 'staff'],
    make: () => mail().sendFreeAssessmentConfirmation({ ...PEOPLE, assessmentDate: DAY, assessmentTime: TIME, assessmentNumber: 1, googleMeetLink: MEET, assessmentId: idOf(13) }),
  },
  'no-show': { when: NOBODY, mails: ['client'], make: () => mail().sendNoShowNotification({ ...PEOPLE, to: CLIENT, sessionDate: DAY, sessionTime: TIME }) },
  'session-completed': { when: NOBODY, mails: ['client'], make: () => mail().sendSessionCompletionNotification({ ...PEOPLE, sessionDate: DAY, sessionTime: TIME }) },
  'welcome-client': { when: NOBODY, mails: ['client'], make: () => mail().sendWelcomeEmail({ to: CLIENT, clientName: 'Asha Example', tempPassword: 'made-up', loginUrl: 'https://example.com/login' }) },
  'welcome-therapist': { when: NOBODY, mails: ['therapist'], make: () => mail().sendWelcomePsychologistEmail({ to: THERAPIST, psychologistName: 'Ravi Example', tempPassword: 'made-up', loginUrl: 'https://example.com/login' }) },
};

const BOOKED = ['session-booked', 'session-booked-package'];
const CANCELLED = ['session-cancelled-client', 'session-cancelled-therapist'];
const LATE = ['paid-too-late-refunded', 'paid-too-late-waiting', 'paid-too-late-not-sent', 'paid-too-late-failed'];
/** 'file function': [calls there, kinds they send]. */
const SITES = {
  'controllers/adminController.js sendEventCertificate': [1, ['event-certificate']],
  'controllers/adminController.js sendEventRegistrationConfirmation': [1, ['event-registered']],
  'controllers/adminController.js sendRescheduleNotification': [1, ['session-moved']],
  'controllers/adminController.js sendSessionConfirmation': [1, BOOKED],
  'controllers/authController.js sendNewUserRegistrationNotification': [1, ['new-account']],
  'controllers/clientController.js sendRescheduleNotification': [1, ['session-moved']],
  'controllers/clientController.js sendRescheduleRequestNotification': [1, ['move-asked']],
  'controllers/clientController.js sendSessionConfirmation': [2, BOOKED],
  'controllers/eventRegistrationController.js sendEventRegistrationConfirmation': [1, ['event-registered']],
  'controllers/financeController.js sendCustomEmail': [1, ['payout-receipt', 'salary-certificate']],
  'controllers/hrExtrasController.js sendEmail': [1, ['safety-alert']],
  'controllers/paymentController.js sendEmail': [3, ['booking-failed', 'payment-stopped', 'payment-risk']],
  'controllers/refundsController.js sendEmail': [1, ['refund-refused', 'cancelled-without-refund', 'cancellation-refused', 'refund-by-hand', 'refund-on-its-way']],
  'controllers/refundsController.js tellClient': [4, ['refund-refused', 'cancelled-without-refund', 'cancellation-refused', 'refund-by-hand']],
  'controllers/rescheduleRequestsController.js sendEmail': [1, ['move-declined']],
  'controllers/sessionController.js sendCancellationNotification': [2, CANCELLED],
  'controllers/sessionController.js sendRescheduleNotification': [1, ['session-moved']],
  'controllers/tasksController.js sendEmail': [1, ['task']],
  'jobs/dailyCrawlerJob.js sendEmail': [1, ['sessions-today']],
  'middleware/security.js createAlert': [1, ['security-alert']],
  'routes/events.js sendEventRegistrationConfirmation': [1, ['event-registered']],
  'services/accountPasswords.js sendEmail': [1, ['link-password-closed', 'link-new-password']],
  'services/accountPasswords.js sendLink': [2, ['link-password-closed', 'link-new-password']],
  'services/accountPasswords.js sendOTPEmail': [1, ['code-new-password']],
  'services/assessmentReportService.js sendCustomEmail': [1, ['assessment-big-five', 'assessment-dass21', 'assessment-kalyana-raman']],
  'services/assessmentSessionService.js sendSessionConfirmation': [1, BOOKED],
  'services/closedDayNotices.js sendCustomEmail': [1, ['closed-days', 'closed-days-tomorrow']],
  'services/dailyBookingReport.js alert': [3, ['daily-report-failed', 'daily-report-unclear', 'daily-report-refused']],
  'services/dailyBookingReport.js sendCustomEmail': [2, ['daily-report', 'daily-report-failed']],
  'services/overbookingCrawlerService.js sendCustomEmail': [1, ['double-booking']],
  'services/sessionCreationService.js sendSessionConfirmation': [1, BOOKED],
  'services/sessionMoveWork.js sendRescheduleNotification': [1, ['session-moved']],
  'services/staffBookingWork.js sendSessionConfirmation': [1, BOOKED],
  'services/takenSlotEmails.js sendEmail': [1, LATE],
  'utils/bookingAccounts.js sendNewUserRegistrationNotification': [1, ['new-account']],
  'utils/emailVerificationService.js sendEmail': [1, ['code-sign-up', 'code-new-password', 'code-new-email']],
  'utils/emailVerificationService.js sendOTPEmail': [1, ['code-sign-up', 'code-new-password', 'code-new-email']],
  'utils/razorpayRefunds.js tellClient': [1, ['refund-on-its-way']],
  'utils/securityNotifications.js deliver': [1, ['security-alert']],
  'utils/sessionCancel.js sendCancellationNotification': [2, CANCELLED],
  'utils/sessionTransferNotifier.js sendTransferNotification': [2, ['session-transferred-client', 'session-transferred-therapist']],
};

module.exports = { KINDS, SITES, NOBODY };
