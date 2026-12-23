/**
 * The emails of a website booking when the mail server fails (story 5.9, criterion 8): what certainly
 * never left goes out once it is repaired, without a restart and only once; what may have left, or was
 * refused, is not sent again; and a session is marked as emailed only when the client's email went.
 *
 * The queue and the sweeper are the real ones; Supabase, WhatsApp and the receipt are stand-ins, and
 * the mail library's place is taken by `post`, which answers as utils/mailServer.js deliver() does.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/interaktService', () => ({
  sendBookingConfirmation: jest.fn(async () => ({ success: true })),
  sendSessionNotificationPsychologist: jest.fn(async () => ({ success: true })),
}));
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/receiptService', () => ({ generateAndStoreReceipt: jest.fn(async () => null) }));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
Object.assign(process.env, { EMAILS_OFF: 'false', COMPANY_ADMIN_EMAIL: 'staff@example.test' });

const fake = require('./support/fakeSupabase.cjs');
const { sweepUnfinishedBookings } = require('../services/sessionCreationService');
const emailService = require('../utils/emailService');
const interakt = require('../utils/interaktService');

const id = (n) => `0e2e0509-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLIENT = 'meera@example.test';
const THERAPIST = 'anil@example.test';
const STAFF = 'staff@example.test';
const WHO = { client: CLIENT, therapist: THERAPIST, staff: STAFF };

const NOT_SENT = () => Object.assign(new Error('certificate'), { notSent: true, mayHaveLeft: false, refused: false });
const MAY_HAVE_LEFT = () => Object.assign(new Error('Connection closed'), { notSent: false, mayHaveLeft: true, refused: false });
const REFUSED = () => Object.assign(new Error('550'), { notSent: true, mayHaveLeft: false, refused: true });

let answers; // address → error maker, while it fails
let sent;
let tried;
let retries; // the queue's later tries, run by hand
const realSetTimeout = global.setTimeout;

beforeEach(() => {
  answers = {};
  sent = [];
  tried = [];
  retries = [];
  jest.clearAllMocks();
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => {
    if (String(fn).includes('this.queue.push(job)')) { retries.push(fn); return 0; }
    return realSetTimeout(fn, ms, ...a);
  });
  emailService.transporter = {}; // a login is set; `post` stands in for the rest
  jest.spyOn(emailService, 'post').mockImplementation(async (mail, about) => {
    tried.push({ to: mail.to, about });
    if (answers[mail.to]) throw answers[mail.to]();
    sent.push(mail.to);
    return { accepted: [mail.to] };
  });
  fake.reset({
    sessions: [{
      id: id(1), client_id: id(2), psychologist_id: id(3), payment_id: id(4), source: 'website', status: 'booked', notified_at: null,
      scheduled_date: journey.istDate(5), scheduled_time: '16:00:00', google_meet_link: 'https://meet.example.test/a', google_calendar_event_id: 'e1',
      email_sent_at: null, email_error: null, whatsapp_sent_at: null, created_at: new Date(Date.now() - 5 * 60e3).toISOString(),
    }],
    clients: [{ id: id(2), first_name: 'Meera', last_name: 'Test', phone_number: '+910000000001', user_id: id(5) }],
    users: [{ id: id(5), email: CLIENT, role: 'client' }],
    psychologists: [{ id: id(3), first_name: 'Anil', last_name: 'Test', email: THERAPIST, phone: '+910000000002' }],
    payments: [{ id: id(4), amount: 1500, razorpay_params: {} }],
  });
});
afterEach(() => jest.restoreAllMocks());

const session = () => fake.rows('sessions')[0];
const quiet = async () => { for (let i = 0; i < 60; i += 1) await new Promise((r) => { setImmediate(r); }); };
/** One pass of the sweeper, with the three later tries of its queue. */
async function pass() {
  await sweepUnfinishedBookings({ onlyIds: [id(1)] });
  await quiet();
  while (retries.length) { retries.shift()(); await quiet(); }
}

it('all goes well: three emails, marked, finished', async () => {
  await pass();
  expect(sent.sort()).toEqual(Object.values(WHO).sort());
  expect(session()).toMatchObject({ email_sent_at: expect.any(String), email_error: null, notified_at: expect.any(String) });
  await pass();
  expect(sent).toHaveLength(3);
});

it('the mail server cannot be used: nothing is marked, WhatsApp goes, and after the repair each email goes once', async () => {
  Object.values(WHO).forEach((to) => { answers[to] = NOT_SENT; });
  await pass();
  await pass();
  expect(sent).toEqual([]);
  expect(session()).toMatchObject({ email_sent_at: null, notified_at: null, email_error: 'client: not sent yet; therapist: not sent yet; staff: not sent yet' });
  expect(interakt.sendBookingConfirmation).toHaveBeenCalledTimes(1);
  answers = {};
  await pass();
  await pass();
  expect(sent.sort()).toEqual(Object.values(WHO).sort());
  expect(session()).toMatchObject({ email_sent_at: expect.any(String), email_error: null, notified_at: expect.any(String) });
  expect(interakt.sendBookingConfirmation).toHaveBeenCalledTimes(1);
});

it('names the kind and the session of each email, and that it goes out by itself', async () => {
  await pass();
  expect(tried.map((t) => t.about)).toEqual([
    'Booking email to the client', 'Booking email to the therapist', 'Booking email to staff',
  ].map((kind) => ({ kind, id: id(1), own: expect.stringContaining('two days') })));
});

it.each(Object.keys(WHO))('only the email to the %s failed: only that one is sent again', async (who) => {
  answers[WHO[who]] = NOT_SENT;
  await pass();
  expect(sent).toHaveLength(2);
  expect(Boolean(session().email_sent_at)).toBe(who !== 'client');
  expect(session().notified_at).toBe(null);
  answers = {};
  await pass();
  expect(sent.sort()).toEqual(Object.values(WHO).sort());
  expect(session()).toMatchObject({ email_error: null, email_sent_at: expect.any(String), notified_at: expect.any(String) });
});

it.each([
  ['may have arrived', MAY_HAVE_LEFT],
  ['refused', REFUSED],
])('the client\'s email %s: not sent again, not marked as sent, and the booking is finished', async (state, answer) => {
  answers[CLIENT] = answer;
  await pass();
  expect(session()).toMatchObject({ email_sent_at: null, notified_at: expect.any(String), email_error: `client: ${state}; therapist: sent; staff: sent` });
  answers = {};
  await pass();
  expect(tried.filter((t) => t.to === CLIENT)).toHaveLength(1);
  expect(sent.sort()).toEqual([THERAPIST, STAFF].sort());
});

it('one may have arrived and one did not leave: only the second goes again', async () => {
  answers = { [CLIENT]: MAY_HAVE_LEFT, [THERAPIST]: NOT_SENT };
  await pass();
  answers = {};
  await pass();
  expect(tried.filter((t) => t.to === CLIENT)).toHaveLength(1);
  expect(sent.sort()).toEqual([STAFF, THERAPIST].sort());
  expect(session()).toMatchObject({ email_sent_at: null, notified_at: expect.any(String), email_error: 'client: may have arrived; therapist: sent; staff: sent' });
});

it('the mark could not be written: the next try of the same job does not send a second time', async () => {
  answers[THERAPIST] = NOT_SENT;
  fake.failNext('sessions', 'update', { code: '57P01', message: 'away' });
  await pass();
  expect(sent.filter((to) => to === CLIENT)).toHaveLength(1);
});

it('a booking emailed before this version is not emailed again', async () => {
  const { supabaseAdmin } = require('../config/supabase');
  await supabaseAdmin.from('sessions').update({ email_sent_at: '2026-12-22T10:00:00Z', email_error: 'connect ECONNREFUSED: x; y' }).eq('id', id(1));
  await pass();
  expect(tried).toEqual([]);
  expect(session().notified_at).toEqual(expect.any(String));
});

it('a reschedule and a cancellation tell the second person also when the first email fails', async () => {
  answers[CLIENT] = NOT_SENT;
  await emailService.sendRescheduleNotification({
    clientName: 'Meera', psychologistName: 'Anil', clientEmail: CLIENT, psychologistEmail: THERAPIST, scheduledDate: '2027-01-14', scheduledTime: '16:00:00', sessionId: id(1),
  }, '2027-01-13', '16:00:00');
  expect(sent).toEqual([THERAPIST]);
  await require('../utils/sessionCancel').cancelSessionCore(id(1), { notify: true });
  await quiet();
  expect(sent).toEqual([THERAPIST, THERAPIST]);
});
