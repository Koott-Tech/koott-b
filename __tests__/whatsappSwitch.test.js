/**
 * Story 7.1 (parallel AWS): the setting of each type of WhatsApp message, and one message for one
 * event. Interakt is a socket on this machine, AWS a stand-in for its library, the database the
 * in-memory one. Two real processes on a real Postgres: deploy/local-aws/whatsappProof.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('@aws-sdk/client-socialmessaging', () => require('./support/whatsappAws.cjs').library);
jest.setTimeout(40000);

const fs = require('fs');
const path = require('path');
const fake = require('./support/fakeSupabase.cjs');
const aws = require('./support/whatsappAws.cjs');
const { interaktWire, withoutIds, INDIA, DUBAI, LINK } = require('./support/interaktWire.cjs');
const { runtimeFiles, read, REQUIRED_OK } = require('./support/envTestKit.cjs');
const env = require('../config/env');
const whatsapp = require('../utils/whatsapp');
const { tidyRecord, tellStaff, NOT_RECORDED } = require('../utils/whatsapp/record');
const { supabaseAdmin } = require('../config/supabase');
const { redactText } = require('../utils/redact');
const TEXTS = require('../utils/whatsapp/templates.json');

const SESSION = { date: '2027-01-12', time: '16:00:00', meetLink: LINK };
const EVENT = { session: 501, therapist: 't1' };
const NAMES = { clientName: 'Meera Test', psychologistName: 'Dr Anil Test' };
const SEND = {
  BOOKING_CONFIRMATION: () => whatsapp.sendBookingConfirmation(DUBAI, { event: EVENT, ...NAMES, ...SESSION }),
  SESSION_NOTIFICATION: () => whatsapp.sendSessionNotificationPsychologist(INDIA, { event: EVENT, therapistName: 'Dr Anil Test', clientName: 'Meera Test', ...SESSION }),
  RESCHEDULED: () => whatsapp.sendRescheduleNotification(INDIA, { event: EVENT, recipientName: 'Meera Test', otherPartyName: 'Dr Anil Test', recipientRole: 'client', ...SESSION, date: '2027-01-13' }),
  SESSION_FOLLOW_UP: () => whatsapp.sendSessionFollowUp(INDIA, { event: EVENT, ...NAMES, completedAt: '2027-01-12', therapistNote: 'Rest well.' }),
  SESSION_REMINDER: () => whatsapp.sendSessionReminder(INDIA, { event: EVENT, ...NAMES, ...SESSION }),
  OTP: () => whatsapp.sendOtp(INDIA, '482913', 'v1'),
  SAFETY_ALERT: () => whatsapp.sendSafetyAlert(INDIA, { from: 'Sara Test', clientRef: 'K-1A2B3C', alertId: 'a1' }),
  URGENT_TASK: () => whatsapp.sendUrgentTask(INDIA, { title: 'Call back', due: '12 Jan 2027, 4:00 pm' }),
};
const TYPES = Object.keys(SEND);
const NUMBER = 'phone-number-id-0123456789abcdef';
let wire;
const lines = () => fake.rows('whatsapp_messages');
const set = (type, sender) => { process.env[`WHATSAPP_SEND_${type}`] = sender; };
const atInterakt = () => wire.requests.map((r) => JSON.parse(r.slice(r.indexOf('\r\n\r\n') + 4)).template);

beforeAll(async () => { wire = await interaktWire(); });
afterAll(() => wire.close());
beforeEach(() => {
  fake.reset({ sessions: [{ id: 501, whatsapp_error: null }], teams: [{ id: '0e2e0000-0000-4000-8000-000000000131', name: 'Operations' }], tasks: [] });
  aws.reset();
  wire.requests.length = 0;
  wire.answer = () => ({ status: 200, body: '{"result":true,"id":"m-1"}' });
  Object.keys(process.env).filter((k) => /^(WHATSAPP_|INTERAKT_)/.test(k)).forEach((k) => { delete process.env[k]; });
  Object.assign(process.env, { INTERAKT_API_KEY: 'made-up-key', INTERAKT_TPL_SAFETY_ALERT: 'safety_alert_v1', INTERAKT_TPL_URGENT_TASK: 'urgent_task_v1', WHATSAPP_AWS_PHONE_NUMBER_ID: NUMBER });
  TYPES.forEach((t) => { process.env[`WHATSAPP_AWS_TPL_${t}`] = `aws_${t.toLowerCase()}`; });
  ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

describe('each type goes where its setting says', () => {
  test.each(TYPES)('%s', async (type) => {
    set(type, 'interakt');
    expect((await SEND[type]()).success).toBe(true);
    const [there] = atInterakt();
    expect(aws.sent).toHaveLength(0);

    fake.reset({});
    set(type, 'aws');
    expect(await SEND[type]()).toMatchObject({ success: true, data: { result: true, id: expect.any(String) } });
    expect(wire.requests).toHaveLength(1);
    expect(aws.sent).toHaveLength(1);
    const [{ message, ...rest }] = aws.sent;
    expect(rest).toEqual({ originationPhoneNumberId: NUMBER, metaApiVersion: 'v20.0' });
    expect(message).toMatchObject({ messaging_product: 'whatsapp', to: type === 'BOOKING_CONFIRMATION' ? DUBAI : INDIA, type: 'template' });
    expect(message.template).toMatchObject({ name: `aws_${type.toLowerCase()}`, language: { code: 'en' } });
    const [body, button] = message.template.components;
    expect(body.parameters).toEqual(there.bodyValues.map((text) => ({ type: 'text', text })));
    expect(button).toEqual(type === 'OTP' ? { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '482913' }] } : undefined);
    expect(there.bodyValues).toHaveLength(TEXTS.templates[type].values.length);

    fake.reset({});
    set(type, 'off');
    expect(await SEND[type]()).toEqual({ success: false, skipped: true, reason: 'off' });
    expect([wire.requests.length, aws.sent.length]).toEqual([1, 1]);
    expect(lines()).toMatchObject([{ message_type: type, state: 'off', reason: 'off', sender: 'off', tries: 0 }]);
  });

  test('one on AWS, one off, the others on Interakt', async () => {
    set('RESCHEDULED', 'aws');
    set('SESSION_FOLLOW_UP', 'off');
    for (const type of TYPES) await SEND[type]();
    expect(aws.sent.map((s) => s.message.template.name)).toEqual(['aws_rescheduled']);
    expect(atInterakt().map((t) => t.name)).toEqual(['booking_confirmation_v1', 'therapistconfirmation', 'sessionreminderautomatic', 'booking_otp', 'safety_alert_v1', 'urgent_task_v1']);
    expect(lines().map((l) => l.sender)).toEqual(['interakt', 'interakt', 'aws', 'off', 'interakt', 'interakt', 'interakt', 'interakt']);
  });

  test('a failed message is not handed to the other sender', async () => {
    set('OTP', 'aws');
    aws.answer = async () => { throw aws.awsError(400); };
    expect((await SEND.OTP()).success).toBe(false);
    wire.answer = () => ({ status: 400, body: '{}' });
    await SEND.SAFETY_ALERT();
    expect([wire.requests.length, aws.sent.length]).toEqual([1, 1]);
  });

  test('the message after a workshop sign-up is off, whatever is set', async () => {
    expect(await whatsapp.sendWorkshopSignUp(INDIA)).toEqual({ success: false, skipped: true, reason: 'off' });
    expect([wire.requests.length, aws.sent.length]).toEqual([0, 0]);
  });
});

describe('staff are not held up: an urgent task is saved and a safety alert answers as usual (criteria 4 and 6)', () => {
  const id = (n) => `0e2e0701-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ME = { id: id(1), role: 'admin', email: 'staff@example.test' };
  const call = async (handler, body) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(b) { this.body = b; return this; } };
    await handler({ user: ME, body, query: {}, params: {}, headers: {} }, res);
    return [res.statusCode, res.body];
  };
  const DO = {
    URGENT_TASK: () => call(require('../controllers/tasksController').createTaskHandler, { title: 'Call back', priority: 'urgent', assignee_type: 'user', assignee_id: id(2) }),
    SAFETY_ALERT: () => call(require('../controllers/hrExtrasController').raiseAlert, { summary: 'Made up' }),
  };
  const SAVED = { URGENT_TASK: 'tasks', SAFETY_ALERT: 'safety_alerts' };
  beforeEach(() => {
    process.env.TASK_EMAILS = 'off';
    fake.reset({
      users: [{ ...ME, is_active: true }, { id: id(2), role: 'admin', email: 'other@example.test', phone_number: INDIA, is_active: true }],
      app_settings: [{ key: 'clinical_lead', value: { type: 'user', id: id(2), phone: INDIA } }],
    });
  });
  afterEach(() => { delete process.env.TASK_EMAILS; wire.reachable = true; });

  const off = (type) => set(type, 'off');
  const answers = (answer) => (type) => { set(type, 'interakt'); wire.answer = () => answer; };
  const CAUSES = [
    ['is off', off, 'off'],
    ['is sent', answers({ status: 200, body: '{"result":true,"id":"m-1"}' }), 'accepted'],
    ['is refused', answers({ status: 400, body: '{}' }), 'refused'],
    ['gets no clear answer', answers({ status: 500, body: '{}' }), 'not_known'],
    ['has a sender that never answers', answers('hang'), 'sending'],
    ['has a sender nobody can reach', (type) => { set(type, 'interakt'); wire.reachable = false; }, 'refused'],
    ['fails at AWS', (type) => { set(type, 'aws'); aws.answer = async () => { throw aws.awsError(400); }; }, 'refused'],
  ];
  test.each(Object.keys(DO).flatMap((type) => CAUSES.map((cause) => [type, ...cause])))('%s %s', async (type, _, cause, state) => {
    cause(type);
    const [status, body] = await DO[type]();
    expect([status, body.success]).toEqual([201, true]);
    expect(fake.rows(SAVED[type])).toHaveLength(1);
    if (type === 'URGENT_TASK') expect(body.data.task).toMatchObject({ id: fake.rows('tasks')[0].id, title: 'Call back', priority: 'urgent' });
    else expect(body.data).toMatchObject({ alert: { id: fake.rows('safety_alerts')[0].id, summary: 'Made up' }, leadSet: true, emailed: 0 });
    // The message is its own matter: it got as far as its cause lets it.
    for (let i = 0; i < 200 && lines()[0]?.state !== state; i += 1) await new Promise((r) => { setTimeout(r, 10); });
    expect(lines()).toMatchObject([{ message_type: type, state }]);
  });
});

describe('the settings', () => {
  const problems = (more) => env.check({ ...REQUIRED_OK, ...more }).map((p) => p.name);
  const ON_AWS = { WHATSAPP_SEND_OTP: 'aws', WHATSAPP_AWS_PHONE_NUMBER_ID: NUMBER, WHATSAPP_AWS_TPL_OTP: 'login_code' };
  test('nothing set, and a type complete on AWS, are fine', () => {
    expect(problems({})).toEqual([]);
    expect(problems(ON_AWS)).toEqual([]);
    expect(problems({ WHATSAPP_SEND_SAFETY_ALERT: 'off', WHATSAPP_SEND_OTP: 'off' })).toEqual([]);
  });
  test.each([
    ['an unknown sender', { WHATSAPP_SEND_OTP: 'gupshup' }, 'WHATSAPP_SEND_OTP'],
    ['AWS without its number', { ...ON_AWS, WHATSAPP_AWS_PHONE_NUMBER_ID: '' }, 'WHATSAPP_AWS_PHONE_NUMBER_ID'],
    ['a phone number for the id', { ...ON_AWS, WHATSAPP_AWS_PHONE_NUMBER_ID: INDIA }, 'WHATSAPP_AWS_PHONE_NUMBER_ID'],
    ['AWS without that type\'s template', { ...ON_AWS, WHATSAPP_SEND_RESCHEDULED: 'aws' }, 'WHATSAPP_AWS_TPL_RESCHEDULED'],
    ['a version AWS does not take', { ...ON_AWS, WHATSAPP_AWS_API_VERSION: 'v19.0' }, 'WHATSAPP_AWS_API_VERSION'],
    ['a stored AWS key', { ...ON_AWS, AWS_ACCESS_KEY_ID: 'made-up' }, 'AWS_ACCESS_KEY_ID'],
    ['a stored AWS secret on its own', { ...ON_AWS, AWS_SECRET_ACCESS_KEY: 'made-up' }, 'AWS_SECRET_ACCESS_KEY'],
    ['a type no message has', { WHATSAPP_SEND_OPT: 'aws' }, 'WHATSAPP_SEND_OPT'],
    ['a template of no message', { WHATSAPP_AWS_TPL_REMINDER: 'made-up' }, 'WHATSAPP_AWS_TPL_REMINDER'],
    ['another setting nobody reads', { WHATSAPP_AWS_NUMBER: 'made-up' }, 'WHATSAPP_AWS_NUMBER'],
    ['an odd template name', { ...ON_AWS, WHATSAPP_AWS_TPL_OTP: 'made-up Code' }, 'WHATSAPP_AWS_TPL_OTP'],
    ['an odd language', { ...ON_AWS, WHATSAPP_AWS_TPL_LANG: 'made-up' }, 'WHATSAPP_AWS_TPL_LANG'],
    ['a region that is none', { ...ON_AWS, WHATSAPP_AWS_REGION: 'mumbai' }, 'WHATSAPP_AWS_REGION'],
    ['Interakt without a template', { WHATSAPP_SEND_SAFETY_ALERT: 'interakt' }, 'INTERAKT_TPL_SAFETY_ALERT'],
  ])('%s stops the start and is named', (_, more, name) => {
    expect(problems(more)).toEqual([name]);
    const said = env.describe(env.check({ ...REQUIRED_OK, ...more }));
    expect(said).toContain(name);
    expect(said).not.toMatch(/\+91|gupshup|made-up|mumbai/);
  });
});

describe('AWS', () => {
  beforeEach(() => set('BOOKING_CONFIRMATION', 'aws'));
  test('its library makes one request, with a limit, and no key', async () => {
    await SEND.BOOKING_CONFIRMATION();
    expect(aws.settings[0]).toEqual({ region: 'ap-south-1', maxAttempts: 1, requestHandler: { connectionTimeout: 5000, requestTimeout: 10000, httpsAgent: expect.objectContaining({ keepAlive: false }) } });
  });
  const net = (code, more) => Object.assign(new Error('Meera Test'), { code, ...more });
  test.each([
    ['a refusal', () => aws.awsError(403), 'refused', 3],
    ['too busy', () => aws.awsError(429), 'refused', 3],
    ['not reachable', () => net('ECONNREFUSED'), 'refused', 3],
    ['no connection in time', () => net('ETIMEDOUT', { syscall: 'connect' }), 'refused', 3],
    ['no sign-in to AWS', () => Object.assign(new Error('x'), { name: 'CredentialsProviderError' }), 'refused', 3],
    ['a server error', () => aws.awsError(500), 'not_known', 1],
    ['a failing part behind it', () => aws.awsError(502), 'not_known', 1],
    ['a broken connection', () => net('ECONNRESET', { syscall: 'read' }), 'not_known', 1],
    ['an unreadable answer', () => Object.assign(new SyntaxError('Meera Test'), { $metadata: { httpStatusCode: 400 } }), 'not_known', 1],
    ['a limit inside the library', () => Object.assign(new Error('x'), { name: 'TimeoutError' }), 'not_known', 1],
  ])('%s', async (_, make, state, requests) => {
    aws.answer = async () => { throw make(); };
    const answer = await SEND.BOOKING_CONFIRMATION();
    expect(aws.sent).toHaveLength(requests);
    expect(lines()).toMatchObject([{ state, tries: requests, sender: 'aws' }]);
    expect(Boolean(answer.unknown)).toBe(state === 'not_known');
    expect(withoutIds([answer, lines()])).not.toMatch(/Meera|9000/);
  });
  test('a yes without an id is not known', async () => {
    aws.answer = async () => ({});
    expect((await SEND.BOOKING_CONFIRMATION()).unknown).toBe(true);
  });
  test('no answer in ten seconds is not known, and the request is ended', async () => {
    let ended = false;
    aws.answer = ({ abortSignal }) => new Promise(() => { abortSignal.addEventListener('abort', () => { ended = true; }); });
    const began = Date.now();
    expect((await SEND.BOOKING_CONFIRMATION()).unknown).toBe(true);
    expect(Date.now() - began).toBeLessThan(11500);
    expect([ended, aws.sent.length]).toEqual([true, 1]);
  });
});

describe('one message for one event', () => {
  test('twice at once, again after a restart, and after a change of sender', async () => {
    const both = await Promise.all([SEND.BOOKING_CONFIRMATION(), SEND.BOOKING_CONFIRMATION()]);
    expect(both.filter((r) => r.success && !r.repeated)).toHaveLength(1);
    set('BOOKING_CONFIRMATION', 'aws');
    expect(await SEND.BOOKING_CONFIRMATION()).toEqual({ success: true, repeated: true, data: { result: true, id: 'm-1' } });
    set('BOOKING_CONFIRMATION', 'off');
    expect((await SEND.BOOKING_CONFIRMATION()).success).toBe(true);
    expect([wire.requests.length, aws.sent.length, lines().length]).toEqual([1, 0, 1]);
  });

  test('a booking told before there was a record gets nothing again, but its moves do', async () => {
    fake.reset({ sessions: [{ id: 501, whatsapp_sent_at: '2026-12-01T10:00:00Z' }] });
    expect(await SEND.BOOKING_CONFIRMATION()).toMatchObject({ success: true, repeated: true });
    expect(await SEND.SESSION_NOTIFICATION()).toMatchObject({ success: true, repeated: true });
    expect(wire.requests).toHaveLength(0);
    await move('2027-01-13');
    expect(wire.requests).toHaveLength(1);
  });
  test('the mark the booking work sets right before it sends does not stop it', async () => {
    fake.reset({ sessions: [{ id: 501, whatsapp_sent_at: new Date().toISOString() }] });
    await SEND.BOOKING_CONFIRMATION();
    await SEND.SESSION_NOTIFICATION();
    expect(wire.requests).toHaveLength(2);
  });

  test('and it stays told once its reminder has a line', async () => {
    fake.reset({ sessions: [{ id: 501, whatsapp_sent_at: '2026-12-01T10:00:00Z' }] });
    await SEND.SESSION_REMINDER();
    await move('2027-01-13');
    expect(await SEND.BOOKING_CONFIRMATION()).toMatchObject({ success: true, repeated: true });
    expect(await SEND.SESSION_NOTIFICATION()).toMatchObject({ success: true, repeated: true });
    expect(wire.requests).toHaveLength(2);
  });
  test('a booking with a line of its own goes by that line, however old its mark is', async () => {
    fake.reset({ sessions: [{ id: 501, whatsapp_sent_at: '2026-12-01T10:00:00Z' }], whatsapp_messages: [{ id: 'l1', event: 'session:501/BOOKING_CONFIRMATION/client', subject: 'session:501', message_type: 'BOOKING_CONFIRMATION', recipient: 'client', state: 'refused', tries: 3 }] });
    expect(await SEND.BOOKING_CONFIRMATION()).not.toHaveProperty('repeated');
    await SEND.SESSION_NOTIFICATION();
    expect(wire.requests).toHaveLength(2);
  });

  test('client and therapist each get their own', async () => {
    await SEND.BOOKING_CONFIRMATION();
    await SEND.SESSION_NOTIFICATION();
    await SEND.SESSION_NOTIFICATION();
    expect(lines().map((l) => l.recipient)).toEqual(['client', 'therapist']);
  });

  const move = (date, event = {}) => whatsapp.sendRescheduleNotification(INDIA, { event: { ...EVENT, ...event }, recipientRole: 'client', ...SESSION, date });
  test('a move is told once; another time, and the way back, are new', async () => {
    await SEND.BOOKING_CONFIRMATION();
    for (const day of ['13', '13', '14', '14', '13', '13', '12', '12']) await move(`2027-01-${day}`);
    expect(wire.requests).toHaveLength(5); // the booking, 13, 14, 13, 12
  });

  test.each([['named by the session it was made from', '2026-12-20T10:00:00.000001+00:00'], ['without that', undefined]])('one move told twice, %s: once, also when a late booking message lies in between', async (_, from) => {
    await move('2027-01-13', { from });
    await SEND.BOOKING_CONFIRMATION();
    await move('2027-01-13', { from });
    expect(wire.requests).toHaveLength(2);
  });
  test('there, back and there again are three moves of three versions, each told once', async () => {
    for (const [from, day] of [['v1', '13'], ['v2', '12'], ['v3', '13'], ['v1', '13'], ['v2', '12'], ['v3', '13']]) await move(`2027-01-${day}`, { change: true, from });
    expect(wire.requests).toHaveLength(3);
  });

  test('another therapist at the same time is a change too, once', async () => {
    const to = (therapist) => whatsapp.sendBookingConfirmation(INDIA, { event: { session: 501, therapist, change: true }, ...NAMES, ...SESSION });
    await SEND.BOOKING_CONFIRMATION();
    for (const t of ['t2', 't2', 't1', 't1']) await to(t);
    expect(wire.requests).toHaveLength(3);
  });

  test('staff change time and therapist at once: both messages of today, each once', async () => {
    const event = { session: 501, therapist: 't2', change: true };
    const day = { ...SESSION, date: '2027-01-14' };
    await SEND.BOOKING_CONFIRMATION();
    for (let i = 0; i < 2; i += 1) {
      await whatsapp.sendBookingConfirmation(INDIA, { event, ...NAMES, ...day });
      await whatsapp.sendRescheduleNotification(INDIA, { event, recipientRole: 'client', ...day });
    }
    expect(wire.requests).toHaveLength(3);
  });

  test('a reminder goes once for one time, and again after a move', async () => {
    const remind = (time) => whatsapp.sendSessionReminder(INDIA, { event: EVENT, ...NAMES, ...SESSION, time });
    await remind('16:00:00');
    await remind('16:00');
    await move('2027-01-12', {});
    await remind('18:00:00');
    expect(lines().filter((l) => l.message_type === 'SESSION_REMINDER')).toHaveLength(2);
  });

  test('the follow-up of one session goes once: twice at once, later again, and with another note', async () => {
    const both = await Promise.all([SEND.SESSION_FOLLOW_UP(), SEND.SESSION_FOLLOW_UP()]);
    expect(both.filter((r) => r.success && !r.repeated)).toHaveLength(1);
    expect(await SEND.SESSION_FOLLOW_UP()).toMatchObject({ success: true, repeated: true });
    await whatsapp.sendSessionFollowUp(INDIA, { event: EVENT, ...NAMES, completedAt: '2027-01-13', therapistNote: 'Walk daily.' });
    expect([wire.requests.length, lines().length]).toEqual([1, 1]);
    await whatsapp.sendSessionFollowUp(INDIA, { event: { ...EVENT, session: 502 }, ...NAMES, completedAt: '2027-01-12' });
    expect(wire.requests).toHaveLength(2); // another session has its own
  });

  test('a sent line says when it was last tried and when it was finished', async () => {
    const began = Date.now();
    let during;
    wire.answer = (n) => {
      if (n === 1) return { status: 429, body: '{}' };
      [during] = lines();
      return { status: 200, body: '{"result":true,"id":"m-1"}' };
    };
    await SEND.BOOKING_CONFIRMATION();
    const [line] = lines();
    expect(during.finished_at ?? null).toBeNull();
    expect(line).toMatchObject({ state: 'accepted', tries: 2, last_try_at: during.last_try_at });
    const [tried, finished] = [line.last_try_at, line.finished_at].map(Date.parse);
    expect(tried).toBeGreaterThanOrEqual(began + 900); // the second try, a second after the first
    expect(finished).toBeGreaterThanOrEqual(tried);
    expect(finished).toBeLessThanOrEqual(Date.now());
  });

  test('"send again" by staff sends one more each time', async () => {
    await SEND.BOOKING_CONFIRMATION();
    const again = () => whatsapp.sendBookingConfirmation(INDIA, { event: { ...EVENT, again: true }, ...NAMES, ...SESSION });
    await again();
    await again();
    expect(wire.requests).toHaveLength(3);
  });

  test('what was refused, or off, can go with a later run', async () => {
    set('BOOKING_CONFIRMATION', 'off');
    await SEND.BOOKING_CONFIRMATION();
    set('BOOKING_CONFIRMATION', 'interakt');
    expect((await SEND.BOOKING_CONFIRMATION()).success).toBe(true);
    expect(lines()).toMatchObject([{ state: 'accepted', sender: 'interakt', tries: 1 }]);
  });

  test('the line is there before the request goes out, and nobody else sends meanwhile or after', async () => {
    let during;
    wire.answer = () => { during = lines().map((l) => l.state); return 'hang'; };
    const lost = SEND.BOOKING_CONFIRMATION();
    await new Promise((r) => { setTimeout(r, 300); });
    expect(during).toEqual(['sending']);
    expect((await SEND.BOOKING_CONFIRMATION()).unknown).toBe(true);
    expect((await tidyRecord()).notKnown).toBe(0); // too young: it may still be answered
    expect((await lost).unknown).toBe(true);
    expect((await SEND.BOOKING_CONFIRMATION()).unknown).toBe(true);
    expect(wire.requests).toHaveLength(1);
  });

  test('two that find the same refused line: one takes it', async () => {
    set('BOOKING_CONFIRMATION', 'off');
    await SEND.BOOKING_CONFIRMATION();
    set('BOOKING_CONFIRMATION', 'interakt');
    // Both have read the line before either changes it.
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    let waiting = [];
    jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      const query = from(table);
      const { update } = query;
      if (table === 'whatsapp_messages') {
        query.update = (fields) => {
          const asked = update.call(query, fields);
          if (fields.state !== 'sending') return asked;
          const then = asked.then.bind(asked);
          asked.then = (ok, no) => new Promise((go) => { waiting.push(go); if (waiting.length === 2) { waiting.forEach((g) => g()); waiting = []; } }).then(() => new Promise(then)).then(ok, no);
          return asked;
        };
      }
      return query;
    });
    const both = await Promise.all([SEND.BOOKING_CONFIRMATION(), SEND.BOOKING_CONFIRMATION()]);
    expect(both.filter((r) => r.success)).toHaveLength(1);
    expect(wire.requests).toHaveLength(1);
  });

  describe('the database did it, but its answer was lost', () => {
    /** The next `op` on the record is done, and answered with an error. */
    const lose = (op) => {
      const from = supabaseAdmin.from.bind(supabaseAdmin);
      let lost = false;
      jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
        const query = from(table);
        const run = query[op];
        if (table === 'whatsapp_messages' && !lost) {
          query[op] = (...args) => {
            const asked = run.apply(query, args);
            const then = asked.then.bind(asked);
            lost = true;
            asked.then = (ok, no) => new Promise(then).then(() => ({ data: null, error: { code: '57014', message: 'x' } })).then(ok, no);
            return asked;
          };
        }
        return query;
      });
    };
    test.each([...TYPES, 'a move'])('%s: its own line is known again, and the message goes, once', async (type) => {
      const go = type === 'a move' ? () => move('2027-01-14', { from: 'v1' }) : SEND[type];
      lose('insert');
      const answer = await go();
      expect(answer).toMatchObject({ success: true });
      expect(answer.repeated).toBeUndefined();
      expect(wire.requests).toHaveLength(1);
      expect(lines()).toMatchObject([{ state: 'accepted', tries: 1 }]);
    });
    test('a refused line taken again: the same', async () => {
      set('BOOKING_CONFIRMATION', 'off');
      await SEND.BOOKING_CONFIRMATION();
      set('BOOKING_CONFIRMATION', 'interakt');
      lose('update');
      expect((await SEND.BOOKING_CONFIRMATION()).success).toBe(true);
      expect(wire.requests).toHaveLength(1);
    });
  });

  const DOWN = { code: '57014', message: 'Meera Test' };
  const down = (times, table = 'whatsapp_messages', op = 'insert') => { for (let i = 0; i < times; i += 1) fake.failNext(table, op, DOWN); };
  test('the record away for a moment: a booking waits for it, and goes', async () => {
    down(3);
    expect((await SEND.BOOKING_CONFIRMATION()).success).toBe(true);
    expect(wire.requests).toHaveLength(1);
  });
  test.each(['BOOKING_CONFIRMATION', 'SESSION_NOTIFICATION', 'RESCHEDULED', 'SESSION_REMINDER'])('%s, the record away for longer: nothing goes, and the session says so', async (type) => {
    down(4);
    expect(await SEND[type]()).toEqual({ success: false, skipped: true, reason: 'no_record' });
    expect(wire.requests).toHaveLength(0);
    expect(fake.rows('sessions')[0].whatsapp_error).toBe(`${type === 'SESSION_NOTIFICATION' ? 'therapist' : 'client'}: not sent (no_record)`);
  });
  test('the sessions away too: the note is written when they are back', async () => {
    down(1, 'sessions', 'update');
    await tellStaff({ subject: 'session:501', recipient: 'client' }, NOT_RECORDED, [20]);
    expect(fake.rows('sessions')[0].whatsapp_error).toBe(null);
    await new Promise((r) => { setTimeout(r, 200); });
    expect(fake.rows('sessions')[0].whatsapp_error).toBe('client: not sent (no_record)');
  });

  test('when the record cannot be written nothing goes out but a login code or an alert', async () => {
    ['insert', 'insert', 'insert', 'insert'].forEach((op) => fake.failNext('whatsapp_messages', op, { code: '57014', message: 'Meera Test' }));
    expect(await SEND.BOOKING_CONFIRMATION()).toEqual({ success: false, skipped: true, reason: 'no_record' });
    ['insert', 'insert'].forEach((op) => fake.failNext('whatsapp_messages', op, { code: '57014', message: 'x' }));
    expect((await SEND.OTP()).success).toBe(true);
    expect(wire.requests).toHaveLength(1);
  });

  test('before migration 0073 messages go out as they did', async () => {
    fake.failNext('whatsapp_messages', 'insert', { code: 'PGRST205', message: 'Could not find the table' });
    expect((await SEND.BOOKING_CONFIRMATION()).success).toBe(true);
  });
});

describe('the hourly reminder job', () => {
  const run = async (answer) => {
    const ist = new Date(Date.now() + 6.5 * 3600000).toISOString(); // India's time in an hour
    fake.reset({
      clients: [{ id: 'c1', first_name: 'Meera', last_name: 'Test', phone_number: INDIA, reminder_whatsapp: true }],
      psychologists: [{ id: 't1', first_name: 'Anil', last_name: 'Test' }],
      sessions: [{ id: 501, client_id: 'c1', psychologist_id: 't1', status: 'booked', session_type: 'individual', scheduled_date: ist.slice(0, 10), scheduled_time: ist.slice(11, 19), reminder_sent: false }],
    });
    wire.answer = answer;
    const reminders = require('../services/sessionReminderService');
    await reminders.checkAndSendReminders();
    await reminders.checkAndSendReminders();
    return [wire.requests.length, fake.rows('sessions')[0].reminder_sent];
  };
  test('one whose fate is not known is not sent by the next run', async () => {
    expect(await run(() => 'drop')).toEqual([1, true]);
  });
  test('one that was refused goes with the next run', async () => {
    expect(await run((n) => (n <= 3 ? { status: 400, body: '{}' } : { status: 200, body: '{"result":true,"id":"m"}' }))).toEqual([4, true]);
  });
});

test('a meeting link is hidden in what is logged', () => {
  expect(redactText(`joins at ${LINK}, or MEET.google.com/xyz-abcd-efg`)).not.toMatch(/abc-defg|xyz-abcd/);
});

test('the nightly check tells staff of a message whose fate is not known, or that did not go without a record', async () => {
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const session = (id, more) => ({ id, scheduled_date: today, scheduled_time: '10:00', status: 'booked', google_calendar_event_id: 'e', google_meet_link: 'l', email_sent_at: 'x', whatsapp_sent_at: 'x', whatsapp_error: null, ...more });
  fake.reset({ clients: [], psychologists: [], sessions: [session(1), session(2, { whatsapp_error: 'client: not known, it may have arrived' }), session(3, { whatsapp_error: 'therapist: not sent (off)' }), session(4, { whatsapp_error: 'client: not sent (no_record)' })] });
  process.env.CRAWLER_ALERT_RECIPIENTS = 'staff@example.invalid';
  const email = require('../utils/emailService');
  const mail = jest.spyOn(email, 'sendEmail').mockResolvedValue({ success: true });
  await require('../jobs/dailyCrawlerJob').runDailyCrawler();
  delete process.env.CRAWLER_ALERT_RECIPIENTS;
  expect(mail).toHaveBeenCalledTimes(1);
  expect(mail.mock.calls[0][0].subject).toContain('2 sessions need attention');
  expect(mail.mock.calls[0][0].html).toContain('whatsapp: client: not known, it may have arrived');
  expect(mail.mock.calls[0][0].html).toContain('whatsapp: client: not sent (no_record)');
});

describe('the job', () => {
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  test('a stopped message becomes not known and is noted; lines over 90 days go', async () => {
    const line = (id, more) => ({ id, event: id, message_type: 'BOOKING_CONFIRMATION', subject: 'session:501', recipient: 'client', state: 'accepted', created_at: ago(1000), last_try_at: ago(1000), ...more });
    fake.reset({
      teams: [{ id: '0e2e0000-0000-4000-8000-000000000131', name: 'Operations' }], tasks: [],
      sessions: [{ id: 501, whatsapp_sent_at: 'x', whatsapp_error: 'therapist: not sent (x)' }],
      whatsapp_messages: [
        line('stopped', { state: 'sending', last_try_at: ago(6 * 60000) }), line('busy', { state: 'sending' }),
        line('old', { created_at: ago(91 * 864e5) }), line('kept', { created_at: ago(89 * 864e5) }),
      ],
    });
    expect(await tidyRecord()).toEqual({ success: true, notKnown: 1 });
    expect(lines().map((l) => [l.id, l.state])).toEqual([['stopped', 'not_known'], ['busy', 'sending'], ['kept', 'accepted']]);
    expect(fake.rows('sessions')[0]).toEqual({ id: 501, whatsapp_sent_at: 'x', whatsapp_error: 'therapist: not sent (x); client: not known, it may have arrived' });
  });
  test('staff cannot be told: the line waits, the run says it failed, and the next one does it', async () => {
    fake.table('whatsapp_messages').push({ id: 'stopped', event: 'e', message_type: 'RESCHEDULED', subject: 'session:501', recipient: 'client', state: 'sending', created_at: ago(1000), last_try_at: ago(6 * 60000) });
    fake.failNext('tasks', 'upsert', { message: 'away' });
    expect(await tidyRecord()).toEqual({ success: false, reason: 'staff could not be told of 1 WhatsApp messages', notKnown: 0 });
    expect([lines()[0].state, fake.rows('tasks').length]).toEqual(['sending', 0]);
    expect(await tidyRecord()).toEqual({ success: true, notKnown: 1 });
    expect([lines()[0].state, fake.rows('tasks').length]).toEqual(['not_known', 1]);
  });
  test('no answer, and staff cannot be told: the line stays open for the job', async () => {
    wire.answer = () => 'drop';
    fake.failNext('tasks', 'upsert', { message: 'away' });
    expect((await SEND.BOOKING_CONFIRMATION()).unknown).toBe(true);
    expect(lines()[0].state).toBe('sending');
    expect((await SEND.BOOKING_CONFIRMATION()).unknown).toBe(true);
    expect(wire.requests).toHaveLength(1);
  });
  test('one that did not go as its record was away: one task, and none where the caller tries again by itself', async () => {
    await tellStaff({ subject: 'session:501', recipient: 'client', retried: true }, NOT_RECORDED);
    expect(fake.rows('tasks')).toEqual([]);
    for (const recipient of ['client', 'therapist']) await tellStaff({ subject: 'session:501', recipient, type: 'RESCHEDULED', starts_at: '2027-01-12T16:00' }, NOT_RECORDED);
    expect(fake.rows('tasks')).toMatchObject([{ auto_key: 'whatsapp_not_sent:501:new-time:2027-01-12T16:00', title: 'Please check: a WhatsApp message was not sent' }]);
  });
  test('a lost message about a new time is a new task, also when the one before is closed', async () => {
    const told = (type, starts_at, recipient = 'client') => tellStaff({ subject: 'session:501', recipient, type, starts_at });
    await told('BOOKING_CONFIRMATION', '2027-01-12T16:00');
    fake.table('tasks')[0].status = 'done';
    await told('RESCHEDULED', '2027-01-13T10:00');
    fake.table('whatsapp_messages').push({ id: 'stopped', event: 'e', message_type: 'RESCHEDULED', starts_at: '2027-01-14T10:00', subject: 'session:501', recipient: 'client', state: 'sending', created_at: ago(1000), last_try_at: ago(6 * 60000) });
    await tidyRecord();
    await told('RESCHEDULED', '2027-01-14T10:00', 'therapist');
    expect(fake.rows('tasks').map((t) => t.auto_key)).toEqual(['booking:2027-01-12T16:00', 'new-time:2027-01-13T10:00', 'new-time:2027-01-14T10:00'].map((k) => `whatsapp_not_known:501:${k}`));
    expect(fake.rows('tasks')[1].details).toContain('about the new time (2027-01-13 10:00 IST) to the client');
  });
  test('moved to 15:00, to 16:00 and back to 15:00: a task for each change, also when the message was cut off', async () => {
    const [V1, V2, V3] = ['01', '02', '03'].map((d) => `2027-01-${d}T10:00:00.000001+00:00`);
    const told = (starts_at, from, recipient = 'client') => tellStaff({ subject: 'session:501', recipient, type: 'RESCHEDULED', starts_at, from, change: true });
    await told('2027-01-12T15:00', V1);
    await told('2027-01-12T15:00', V1, 'therapist');
    fake.table('tasks')[0].status = 'done';
    await told('2027-01-12T16:00', V2);
    fake.table('whatsapp_messages').push({ id: 'stopped', event: `session:501/RESCHEDULED/client/from/${V3}/2027-01-12T15:00/t1`, message_type: 'RESCHEDULED', starts_at: '2027-01-12T15:00', subject: 'session:501', recipient: 'client', state: 'sending', created_at: ago(1000), last_try_at: ago(6 * 60000) });
    await tidyRecord();
    await told('2027-01-12T15:00', V3, 'therapist');
    expect(fake.rows('tasks').map((t) => t.auto_key)).toEqual([`15:00:${V1}`, `16:00:${V2}`, `15:00:${V3}`].map((k) => `whatsapp_not_known:501:new-time:2027-01-12T${k}`));
  });
  test('Operations get one task for a booking, whichever of its two messages may be missing', async () => {
    for (const recipient of ['client', 'therapist', 'client']) await tellStaff({ subject: 'session:501', recipient, type: recipient === 'client' ? 'BOOKING_CONFIRMATION' : 'SESSION_NOTIFICATION', starts_at: '2027-01-12T16:00' });
    expect(fake.rows('tasks')).toMatchObject([{
      auto_key: 'whatsapp_not_known:501:booking:2027-01-12T16:00', assignee_id: '0e2e0000-0000-4000-8000-000000000131', title: 'Please check: did this WhatsApp message arrive?',
      details: expect.stringMatching(/session 501 about the booking \(2027-01-12 16:00 IST\) to the client arrived[^]*does not send it again by itself/),
    }]);
  });
  test('a task that could not be written is tried again', async () => {
    fake.failNext('tasks', 'upsert', { message: 'away' });
    await tellStaff({ subject: 'session:501', recipient: 'client' }, undefined, [20]);
    expect(fake.rows('tasks')).toEqual([]);
    await new Promise((r) => { setTimeout(r, 200); });
    expect(fake.rows('tasks')).toHaveLength(1);
  });
  test.each(['select', 'update', 'delete'])('it fails aloud when the database does: %s', async (op) => {
    fake.reset({ whatsapp_messages: [{ id: 'stopped', state: 'sending', last_try_at: ago(6 * 60000), created_at: ago(1000) }] });
    fake.failNext('whatsapp_messages', op, { message: 'down' });
    await expect(tidyRecord()).rejects.toMatchObject({ message: 'down' });
  });
});

describe('one way out', () => {
  const HOME = 'utils/whatsapp/';
  const files = runtimeFiles().map((f) => f.split(path.sep).join('/'));
  test('only the module and its senders know a WhatsApp service, and callers use the module', () => {
    const SERVICE = /api\.interakt\.ai|interakt[S]ervice|gupshup|whatsappTemplateService|client-socialmessaging|social-messaging|graph\.facebook\.com\/[^`'"]*messages|messaging_product|sendTemplateMessage/i;
    const known = files.filter((f) => !f.startsWith(HOME) && SERVICE.test(read(f)));
    expect(known).toEqual([]);
    // Meta's address is known to one other file: the ad conversions.
    expect(files.filter((f) => /graph\.facebook/.test(read(f)))).toEqual(['analytics/providers/meta.js']);
    expect(files.filter((f) => /whatsapp\/(senders|deliver)/.test(read(f)) && !f.startsWith(HOME))).toEqual([]);
    expect(files.filter((f) => f.startsWith(`${HOME}senders/`))).toEqual([`${HOME}senders/aws.js`, `${HOME}senders/interakt.js`]);
  });
  test('no file names the old module: a stand-in for it would let the real sender load', () => {
    const OLD = ['interakt', 'Service'].join('');
    const SKIP = ['node_modules', 'coverage', '.git'];
    const all = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !SKIP.includes(e.name))
      .flatMap((e) => (e.isDirectory() ? all(path.join(dir, e.name)) : /\.([cm]?js|json|sh|ya?ml|md)$|Dockerfile/.test(e.name) ? [path.join(dir, e.name)] : []));
    const found = all(path.join(__dirname, '..'));
    expect(found.length).toBeGreaterThan(files.length);
    expect(found.filter((f) => fs.readFileSync(f, 'utf8').includes(OLD))).toEqual([]);
  });
  test('the unused senders are gone', () => {
    ['utils/interakt' + 'Service.js', 'utils/gupshupService.js', 'utils/whatsappTemplateService.js'].forEach((f) => expect(fs.existsSync(path.join(__dirname, '..', f))).toBe(false));
  });
});

describe('the wording', () => {
  test.each(TYPES)('%s follows the rules', (type) => {
    const t = TEXTS.templates[type];
    expect(t.name).toMatch(/^[a-z0-9_]{1,512}$/);
    expect(t.category).toBe(type === 'OTP' ? 'AUTHENTICATION' : 'UTILITY');
    expect(t.language).toBe('en');
    expect(['word for word', 'to be checked against Interakt']).toContain(t.checked);
    expect(t.body.length).toBeLessThanOrEqual(1024);
    expect(t.body.match(/\{\{\d+\}\}/g)).toEqual(t.values.map((_, i) => `{{${i + 1}}}`));
    if (type !== 'OTP') expect(t.body).not.toMatch(/^\s*\{\{|\}\}\s*$|\}\}\s*\{\{/);
    t.values.forEach((v) => { expect(v.means).toBeTruthy(); expect(v.example).toBeTruthy(); expect(v.example).not.toMatch(/[\n\t]| {4}/); });
    if (!['SAFETY_ALERT', 'URGENT_TASK'].includes(type)) expect(t.name).toBe(env[`INTERAKT_TPL_${type}`]);
  });
  test('the texts known from the code are word for word', () => {
    expect(TEXTS.templates.SESSION_NOTIFICATION.body).toBe('Hi {{1}},\nA new session has been booked with you.\nClient: {{2}}\nWhen: {{3}} at {{4}}\nJoin here: {{5}}\nThank you,\nKoott Care');
    expect(TEXTS.templates.SESSION_FOLLOW_UP.body).toBe('Hi {{1}},\nYour Koott session with {{2}} was completed on {{3}}\nTherapist note: {{4}}\nFeedback: https://www.koott.in/feedback\nIf you require any assistance or follow-up, please reply to this message.\nKoott Care');
    expect(TEXTS.templates.OTP.body).toBe('{{1}} is your verification code.');
    expect(Object.entries(TEXTS.templates).filter(([, t]) => t.checked === 'word for word').map(([k]) => k)).toEqual(['SESSION_NOTIFICATION', 'SESSION_FOLLOW_UP', 'OTP']);
  });
});
