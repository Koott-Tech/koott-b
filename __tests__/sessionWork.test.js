/**
 * A booking's Meet link and messages, whoever does them and wherever one stops (story 7.3, criteria 3,
 * 4 and 9). The queue, the sweeper and 7.1's record are the real ones; Supabase is in memory, and
 * Google, the mail server and Interakt are stand-ins that count. Real processes and a real Postgres:
 * deploy/local-aws/sessionWorkProof.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockGoogle = { make: null, removed: [] };
jest.mock('../utils/meetLinkService', () => ({
  generateSessionMeetLink: (...a) => mockGoogle.make(...a),
  deleteCalendarEvent: async (id) => { mockGoogle.removed.push(id); return { success: true }; },
}));
const mockInterakt = { got: [], answer: null };
jest.mock('../utils/whatsapp/senders/interakt', () => ({
  missing: () => null,
  send: async (m) => { mockInterakt.got.push(m.type); return mockInterakt.answer(m); },
}));
jest.mock('../utils/userInteractionLogger', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../services/receiptService', () => ({ generateAndStoreReceipt: jest.fn(async () => null) }));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
Object.assign(process.env, { EMAILS_OFF: 'false', COMPANY_ADMIN_EMAIL: 'staff@example.test' });

const fake = require('./support/fakeSupabase.cjs');
const { supabaseAdmin } = require('../config/supabase');
const { sweepUnfinishedBookings, createSessionFromSlotLock, enqueueMeetLinkCreation } = require('../services/sessionCreationService');
const { withWork, LEASE_S } = require('../services/sessionWork');
const emailService = require('../utils/emailService');
const shutdown = require('../utils/shutdown');

const id = (n) => `0e2e0703-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OTHER = id(99); // another program
const LINK = 'https://meet.example.test/a';
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const line = (more) => ({ id: id(7), session_id: id(1), kind: 'booked', name: `booked:${id(1)}`, steps: {}, tries: 0, created_at: ago(5 * 60e3), finished_at: null, ...more });

let sent;
let answers;
beforeEach(() => {
  sent = [];
  answers = {};
  mockInterakt.got = [];
  mockInterakt.answer = () => ({ outcome: 'accepted', id: 'm-1', answer: { result: true } });
  mockGoogle.removed = [];
  mockGoogle.make = jest.fn(async (data) => ({ success: true, meetLink: LINK, eventId: data.eventId }));
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => real(fn, ms > 100 ? 0 : ms, ...a));
  emailService.transporter = {};
  jest.spyOn(emailService, 'post').mockImplementation(async (mail) => {
    sent.push(mail.to);
    if (answers[mail.to]) await answers[mail.to]();
    return { accepted: [mail.to] };
  });
  fake.reset({
    sessions: [{
      id: id(1), client_id: id(2), psychologist_id: id(3), payment_id: id(4), source: 'website', status: 'booked', notified_at: null,
      scheduled_date: journey.istDate(5), scheduled_time: '16:00:00', google_meet_link: null, google_calendar_event_id: null,
      email_sent_at: null, email_error: null, whatsapp_sent_at: null, created_at: ago(5 * 60e3),
    }],
    clients: [{ id: id(2), first_name: 'Meera', last_name: 'Test', phone_number: '+919000000001', user_id: id(5) }],
    users: [{ id: id(5), email: 'meera@example.test', role: 'client' }],
    psychologists: [{ id: id(3), first_name: 'Anil', last_name: 'Test', email: 'anil@example.test', phone: '+919000000002' }],
    payments: [{ id: id(4), amount: 1500, razorpay_params: {}, razorpay_order_id: 'order_1', client_id: id(2), psychologist_id: id(3), status: 'success' }],
    session_work: [line()],
    teams: [{ id: id(9), name: 'Operations' }],
  });
});
afterEach(() => jest.restoreAllMocks());

const session = () => fake.rows('sessions')[0];
const work = () => fake.rows('session_work')[0];
const set = (fields) => Object.assign(fake.table('sessions')[0], fields);
const sweep = (more) => sweepUnfinishedBookings({ againMs: 1, ...more });
const counts = () => [mockGoogle.make.mock.calls.length, sent.length, mockInterakt.got.length];
const quiet = async () => { for (let i = 0; i < 80; i += 1) await new Promise((r) => { setImmediate(r); }); };
const ALL = [1, 3, 2]; // one event; client, therapist and staff; client and therapist
const DONE = { finished_at: expect.any(String), ended: 'done', work_by: null };

describe('one program at a time', () => {
  it('three sweepers and the queue at once: one event, one email and one WhatsApp each', async () => {
    const job = { slotLock: { client_id: id(2), psychologist_id: id(3) }, session: { id: id(1) }, paymentRecord: { id: id(4), amount: 1500 } };
    const runs = await Promise.all([enqueueMeetLinkCreation(job), sweep(), sweep(), sweep()]);
    expect(runs.slice(1).map((r) => r.success)).toEqual([true, true, true]);
    expect(counts()).toEqual(ALL);
    expect(session()).toMatchObject({ google_meet_link: LINK, email_sent_at: expect.any(String), whatsapp_sent_at: expect.any(String), notified_at: expect.any(String), email_error: null, whatsapp_error: null });
    expect(work()).toMatchObject(DONE);
    await sweep();
    expect(counts()).toEqual(ALL);
  });

  it('another program has it: left alone until that one is done, or lets go', async () => {
    Object.assign(fake.table('session_work')[0], { work_by: OTHER, work_until: new Date(Date.now() + 60).toISOString() });
    const out = await sweep();
    expect([out.success, ...counts()]).toEqual([true, ...ALL]);
  });

  it('what a stopped program holds is free within 5 minutes, also when the sweeper has just been there', () => {
    expect(LEASE_S + 2 * 60).toBeLessThan(5 * 60 - 60); // the sweeper runs every 2 minutes
  });

  it('it lost the booking to another one while it worked: it sends nothing more', async () => {
    mockGoogle.make = jest.fn(async (data) => {
      Object.assign(fake.table('session_work')[0], { work_by: OTHER, work_until: new Date(Date.now() + 1e6).toISOString() });
      return { success: true, meetLink: LINK, eventId: data.eventId };
    });
    const now = jest.spyOn(Date, 'now');
    const start = new Date().getTime();
    let calls = 0;
    now.mockImplementation(() => { calls += 1; return start + calls * 100; }); // its patience ends
    const out = await sweep();
    now.mockRestore();
    expect([out.success, sent.length, mockInterakt.got.length, work().work_by]).toEqual([false, 0, 0, OTHER]);
  });
});

describe('the work is saved with the booking', () => {
  const lock = () => ({ id: id(8), order_id: 'order_1', psychologist_id: id(3), client_id: id(2), scheduled_date: journey.istDate(5), scheduled_time: '16:00:00', status: 'PAYMENT_SUCCESS' });

  it('a booking has its line in the same step, and starts at once', async () => {
    fake.table('sessions').length = 0; fake.table('session_work').length = 0;
    const out = await createSessionFromSlotLock(lock());
    expect(fake.rows('session_work')).toMatchObject([{ session_id: out.session.id, kind: 'booked' }]);
    await quiet();
    expect([counts(), work()]).toMatchObject([ALL, DONE]);
    expect((await createSessionFromSlotLock(lock())).alreadyExists).toBe(true); // told again
    await quiet();
    expect([counts(), fake.rows('session_work').length]).toEqual([ALL, 1]);
  });

  it('a database without migration 0076: booked, linked and told as before', async () => {
    fake.table('sessions').length = 0; fake.table('session_work').length = 0;
    const missing = { code: 'PGRST202', message: 'Could not find the function public.x in the schema cache' };
    fake.failNext('rpc:claim_therapist_time', 'rpc', missing);
    fake.failNext('rpc:take_session_work', 'rpc', missing);
    expect((await createSessionFromSlotLock(lock())).success).toBe(true);
    await quiet();
    expect([counts(), fake.rows('session_work').length]).toEqual([ALL, 0]);
  });

  it('a booking from before, or copied from the old system, has no line: nothing is made or sent', async () => {
    fake.table('session_work').length = 0;
    expect(await sweep()).toMatchObject({ success: true, found: 0 });
    expect(counts()).toEqual([0, 0, 0]);
  });
});

describe('stopped in the middle', () => {
  it('while an email was going out: not known, not sent again, one task for staff; the others go', async () => {
    Object.assign(fake.table('session_work')[0], { steps: { 'email:client': 'begun:x' }, work_by: OTHER, work_until: ago(1000) });
    await sweep();
    expect(sent.sort()).toEqual(['anil@example.test', 'staff@example.test']);
    expect(session()).toMatchObject({ email_sent_at: null, email_error: 'client: may have arrived; therapist: sent; staff: sent', notified_at: expect.any(String) });
    expect(fake.rows('tasks')).toMatchObject([{ assignee_id: id(9), details: expect.stringContaining(`session ${id(1)} to the client`) }]);
  });

  it.each([
    ['the last one was going out', 'begun:x', 'client: sent; therapist: sent; staff: may have arrived'],
    ['all three had gone', 'sent', null],
  ])('%s: the session says so, and none goes again', async (_, staff, note) => {
    Object.assign(fake.table('session_work')[0], { steps: { 'email:client': 'sent', 'email:therapist': 'sent', 'email:staff': staff } });
    await sweep();
    expect([sent, session().email_sent_at === null, session().email_error, work().ended]).toEqual([[], false, note, 'done']);
  });

  it('staff could not be told: it is not noted as told, and the next run tells them', async () => {
    Object.assign(fake.table('session_work')[0], { steps: { 'email:client': 'begun:x' } });
    fake.failNext('tasks', 'upsert', { code: '57P01', message: 'away' });
    expect((await sweep()).success).toBe(false);
    expect([sent, work().steps]).toEqual([[], { 'email:client': 'begun:x' }]);
    await sweep();
    expect(fake.rows('tasks')).toHaveLength(1);
  });

  it('after the event was made, before its link was saved: the next one asks for the same event', async () => {
    fake.failNext('sessions', 'update', { code: '57P01', message: 'away' });
    await sweep();
    await sweep();
    const ids = mockGoogle.make.mock.calls.map(([data]) => data.eventId);
    expect(ids).toEqual([ids[0], ids[0]]);
    expect(ids[0]).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(sent).toHaveLength(3);
  });

  it('after the client\'s WhatsApp left: 7.1\'s record knows it, and only the therapist\'s goes', async () => {
    fake.table('whatsapp_messages').push({ id: id(20), event: `session:${id(1)}/BOOKING_CONFIRMATION/client`, state: 'accepted', tries: 1 });
    await sweep();
    expect(mockInterakt.got).toEqual(['SESSION_NOTIFICATION']);
  });

  it('the session is not marked as told before the messages went', async () => {
    let marked;
    mockInterakt.answer = () => { marked = session().whatsapp_sent_at; return { outcome: 'accepted', answer: {} }; };
    await sweep();
    expect([marked, session().whatsapp_sent_at]).toEqual([null, expect.any(String)]);
  });
});

describe('no message without a link that can still be made', () => {
  it('Google gives no answer: nobody is told, and all goes out once the link is there', async () => {
    const make = mockGoogle.make;
    mockGoogle.make = jest.fn(async () => ({ success: false, meetLink: null, unclear: true }));
    expect(await sweep()).toMatchObject({ success: false, notDone: 1 });
    expect([sent, mockInterakt.got]).toEqual([[], []]);
    expect(session()).toMatchObject({ whatsapp_error: 'waiting for the Meet link', email_error: 'client: not sent yet; therapist: not sent yet; staff: not sent yet', notified_at: null });
    mockGoogle.make = make;
    await sweep();
    expect([counts(), session().email_error, session().whatsapp_error]).toEqual([ALL, null, null]);
  });

  it('the event is there and its link is not ready: the same', async () => {
    mockGoogle.make = jest.fn(async (data) => ({ success: true, meetLink: null, eventId: data.eventId }));
    await sweep();
    expect([sent, mockInterakt.got]).toEqual([[], []]);
  });

  it('Google gives no answer for half an hour: the emails go without the link, WhatsApp waits for it', async () => {
    fake.table('session_work')[0].created_at = ago(31 * 60e3);
    const make = mockGoogle.make;
    mockGoogle.make = jest.fn(async () => ({ success: false, meetLink: null, unclear: true }));
    await sweep();
    await sweep();
    expect([sent.length, mockInterakt.got, session().notified_at]).toEqual([3, [], null]);
    mockGoogle.make = make;
    await sweep();
    expect([sent.length, mockInterakt.got.length, work().ended]).toEqual([3, 2, 'done']);
  });

  it('Google says no (no account connected): the emails go, WhatsApp waits, as before', async () => {
    mockGoogle.make = jest.fn(async () => ({ success: false, meetLink: null }));
    await sweep();
    await sweep();
    expect([sent.length, mockInterakt.got, session().notified_at]).toEqual([3, [], null]);
  });

  it('moved while Google made the event: that event goes, and the next one is for the new time', async () => {
    const make = mockGoogle.make;
    mockGoogle.make = jest.fn(async (data) => { set({ scheduled_time: '18:00:00' }); return make(data); });
    await sweep();
    mockGoogle.make = make;
    await sweep();
    const [[old], [now]] = make.mock.calls;
    expect([old.startTime, now.startTime, old.eventId === now.eventId]).toEqual(['16:00:00', '18:00:00', false]);
    expect([mockGoogle.removed, session().google_calendar_event_id, sent.length]).toEqual([[old.eventId], now.eventId, 3]);
  });
});

describe('a session that starts soon, and Google gives no clear answer', () => {
  const ahead = (min) => { const t = new Date(Date.now() + (min + 330) * 60e3).toISOString(); return { scheduled_date: t.slice(0, 10), scheduled_time: t.slice(11, 19) }; };
  const tasks = () => fake.rows('tasks');
  const noLink = () => { mockGoogle.make = jest.fn(async () => ({ success: false, meetLink: null, unclear: true })); };
  const job = () => ({ slotLock: { client_id: id(2), psychologist_id: id(3) }, session: fake.rows('sessions')[0], paymentRecord: fake.rows('payments')[0] });
  beforeEach(() => { noLink(); fake.table('session_work')[0].created_at = ago(2 * 60e3); });

  // Written before the run. An hour or less ahead the emails go at once; a minute more, and they wait.
  it.each([[15, 3], [20, 3], [59, 3], [61, 0]])('%s minutes ahead: %s emails at the first try, and all three before it begins', async (min, atOnce) => {
    set(ahead(min));
    await sweep();
    expect(sent).toHaveLength(atOnce);
    set(ahead(min - 5));
    await sweep();
    expect([sent.length, new Set(sent).size, mockInterakt.got.length, work().finished_at]).toEqual([3, 3, 0, null]);
    set(ahead(-1));
    await sweep();
    expect([sent.length, work().ended, tasks().length]).toEqual([3, 'past', 1]);
    expect(tasks()[0].details).toContain('It has no Google Meet link.');
    expect(tasks()[0].details).not.toContain('could not tell');
  });

  it.each([15, 20, 59])('%s minutes ahead, only the API running: it sends the emails itself', async (min) => {
    set(ahead(min));
    await enqueueMeetLinkCreation(job()).catch(() => {});
    expect([sent.length, new Set(sent).size]).toEqual([3, 3]);
  });

  it('61 minutes ahead, only the API running: it comes back by itself an hour before, and sends them', async () => {
    set(ahead(61));
    const waits = [];
    global.setTimeout.mockImplementation((fn, ms, ...more) => { if (ms > 20e3) { waits.push([fn, ms]); return { unref() {} }; } return setImmediate(fn, ...more); });
    await enqueueMeetLinkCreation(job()).catch(() => {});
    const own = waits.filter(([, ms]) => ms > 50e3 && ms < 65e3);
    expect([sent.length, own.length]).toEqual([0, 1]);
    set(ahead(59));
    own[0][0]();
    await quiet();
    expect([sent.length, new Set(sent).size]).toEqual([3, 3]);
  });

  it('it has begun and nobody was told: one task for staff, whoever comes by, and no message', async () => {
    answers = Object.fromEntries(['meera@example.test', 'anil@example.test', 'staff@example.test'].map((to) => [to, () => { throw Object.assign(new Error('busy'), { responseCode: 451, code: 'EENVELOPE' }); }]));
    set(ahead(20));
    await sweep();
    sent = []; answers = {};
    set(ahead(-1));
    await sweep();
    Object.assign(fake.table('session_work')[0], { finished_at: null, ended: null });
    await sweep();
    const about = tasks().filter((t) => String(t.auto_key).startsWith('booking_not_done:'));
    expect([sent, about.length, work().ended]).toEqual([[], 1, 'past']);
    expect(about[0].details).toContain('could not tell the client and the therapist');
    expect(JSON.stringify(about)).not.toMatch(/Meera|Anil|example\.test/);
  });

  it('the task cannot be written: the work stays open', async () => {
    set(ahead(-1));
    fake.failNext('tasks', 'upsert', { code: '57014', message: 'made up' });
    expect(await sweep()).toMatchObject({ success: false });
    expect(work().finished_at).toBeNull();
  });

  it('it has begun, everybody was told and it has its link: closed without a task', async () => {
    set({ ...ahead(-1), google_meet_link: LINK, email_sent_at: ago(1000), whatsapp_sent_at: ago(1000) });
    await sweep();
    expect([work().ended, tasks()]).toEqual(['past', []]);
  });

  it('stopped while an email went out, and it has begun since: that one is told as not known', async () => {
    set({ ...ahead(-1), google_meet_link: LINK, whatsapp_sent_at: ago(1000) });
    fake.table('session_work')[0].steps = { 'email:client': 'begun:x' };
    await sweep();
    expect(tasks().map((t) => t.auto_key)).toEqual([`booking_email_not_known:${id(1)}:client`]);
  });
});

describe('the API tries again after another program was at it', () => {
  const busy = () => { throw Object.assign(new Error('busy'), { responseCode: 451, code: 'EENVELOPE' }); };
  const apiThen = async (other) => {
    answers = { 'meera@example.test': busy };
    let met;
    global.setTimeout.mockImplementation((fn, ms, ...more) => {
      if (ms < 5000 || met) return setImmediate(fn, ...more);
      met = withWork(id(1), other).then(() => { answers = {}; sent = []; fn(...more); }); // the API waits for its second try
      return 0;
    });
    await enqueueMeetLinkCreation({ slotLock: { client_id: id(2), psychologist_id: id(3) }, session: fake.rows('sessions')[0], paymentRecord: fake.rows('payments')[0] }).catch(() => {});
    expect(met).toBeDefined();
  };

  it('that one sent the client\'s email: it is not sent a second time', async () => {
    await apiThen(async ([hold]) => { await hold.begin('email:client'); await hold.note('email:client', 'sent'); });
    expect([sent, work().ended]).toEqual([[], 'done']);
  });

  it('that one stopped while it was sending it: not known, and not sent again', async () => {
    await apiThen(async ([hold]) => { await hold.begin('email:client'); });
    expect([sent, work().steps['email:client']]).toEqual([[], 'may have arrived']);
    expect(fake.rows('tasks').map((t) => t.auto_key)).toContain(`booking_email_not_known:${id(1)}:client`);
  });
});

describe('a message that certainly never left is sent', () => {
  it.each([
    ['busy', { outcome: 'busy', reason: 'http_429' }],
    ['not reachable', { outcome: 'unreachable', reason: 'econnrefused' }],
  ])('WhatsApp is %s: the booking stays open, and each message goes once', async (_, no) => {
    const yes = mockInterakt.answer;
    mockInterakt.answer = (m) => (m.type === 'SESSION_NOTIFICATION' ? no : yes(m));
    expect((await sweep()).success).toBe(false);
    expect(session()).toMatchObject({ whatsapp_sent_at: null, notified_at: null, whatsapp_error: expect.stringContaining('therapist: not sent') });
    mockInterakt.answer = yes;
    mockInterakt.got = [];
    await sweep();
    expect([mockInterakt.got, sent.length, session().whatsapp_error]).toEqual([['SESSION_NOTIFICATION'], 3, null]);
  });

  it.each([
    ['refused', { outcome: 'refused', reason: 'http_400' }, 'client: not sent (WhatsApp message not taken (http_400))'],
    ['unclear', { outcome: 'unknown', reason: 'http_500' }, 'client: not known, it may have arrived'],
  ])('%s: noted, finished, and not sent again', async (_, no, note) => {
    mockInterakt.answer = (m) => (m.type === 'BOOKING_CONFIRMATION' ? no : { outcome: 'accepted', answer: {} });
    await sweep();
    const tries = mockInterakt.got.length;
    await sweep();
    expect([mockInterakt.got.length, session().whatsapp_error, work().ended]).toEqual([tries, note, 'done']);
  });

  it('both types are off: linked, emailed and finished, and WhatsApp is noted as not sent (parallel AWS story 7.1)', async () => {
    const types = ['WHATSAPP_SEND_BOOKING_CONFIRMATION', 'WHATSAPP_SEND_SESSION_NOTIFICATION'];
    types.forEach((t) => { process.env[t] = 'off'; });
    try {
      expect((await sweep()).success).toBe(true);
      await sweep();
      expect(counts()).toEqual([1, 3, 0]);
      expect(session()).toMatchObject({ google_meet_link: LINK, email_sent_at: expect.any(String), notified_at: expect.any(String), whatsapp_error: 'client: not sent (off); therapist: not sent (off)' });
      expect(work()).toMatchObject(DONE);
    } finally { types.forEach((t) => { delete process.env[t]; }); }
  });

  it('the answer to "this email begins" is lost: the email still goes, once', async () => {
    const real = supabaseAdmin.rpc;
    let first = true;
    jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (fn, args) => {
      const answer = await real(fn, args);
      if (fn === 'session_work_step' && first) { first = false; throw new TypeError('fetch failed'); }
      return answer;
    });
    await sweep();
    expect([counts(), work().ended]).toEqual([ALL, 'done']);
  });

  it('it cannot be noted that an email begins: it does not go, and goes with the next run', async () => {
    for (let i = 0; i < 4; i += 1) fake.failNext('rpc:session_work_step', 'rpc', { code: '57P01', message: 'away' });
    await sweep();
    const before = sent.length;
    await sweep();
    expect([before, sent.length]).toEqual([0, 3]);
  });
});

describe('when nothing is left to do', () => {
  it.each(['cancelled', 'refunded'])('%s: closed without an event or a message', async (status) => {
    set({ status });
    expect((await sweep()).success).toBe(true);
    expect([counts(), work().ended]).toEqual([[0, 0, 0], 'cancelled']);
  });

  it('its time has come: closed without a message', async () => {
    set({ scheduled_date: journey.istDate(-1) });
    await sweep();
    expect([counts(), work().ended]).toEqual([[0, 0, 0], 'past']);
  });

  it('three weeks old and still ahead: finished, not forgotten', async () => {
    fake.table('session_work')[0].created_at = ago(21 * 864e5);
    await sweep();
    expect(counts()).toEqual(ALL);
  });

  it('the session was deleted: closed', async () => {
    fake.table('sessions').length = 0;
    expect([(await sweep()).success, work().ended]).toEqual([true, 'gone']);
  });
});

describe('the job says when it failed', () => {
  it('the list of open work cannot be read: it throws', async () => {
    fake.failNext('session_work', 'select', { code: '57P01', message: 'away' });
    await expect(sweep()).rejects.toMatchObject({ code: '57P01' });
  });

  it('one booking fails: the others are done, and the run has failed', async () => {
    fake.table('sessions').push({ ...session(), id: id(30), payment_id: id(31) });
    fake.table('session_work').push(line({ id: id(32), session_id: id(30) }));
    expect(await sweep()).toEqual({ success: false, found: 2, notDone: 1, reason: '1 of 2 bookings not done' });
    expect(sent).toHaveLength(3);
  });

  it('the hold is given back when the work fails, so that the next try need not wait', async () => {
    await expect(withWork(id(1), async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(work()).toMatchObject({ work_by: null, finished_at: null });
  });

  // The last one: a program that was asked to stop stays so.
  it('asked to stop: it takes up no other booking, and says so', async () => {
    const more = Array.from({ length: 6 }, (_, i) => id(100 + i));
    more.forEach((s) => { fake.table('sessions').push({ ...session(), id: s }); fake.table('session_work').push(line({ id: s, session_id: s })); });
    mockGoogle.make = jest.fn(async (data) => { shutdown.askToStop(); return { success: true, meetLink: LINK, eventId: data.eventId }; });
    const out = await sweep();
    expect(out).toEqual({ success: false, found: 7, notDone: 4, reason: '4 of 7 bookings not done' });
  });
});
