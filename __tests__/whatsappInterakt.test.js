/**
 * Story 7.1 (parallel AWS): what goes to Interakt, and what its answers mean.
 *   - with the default settings each request is, byte for byte, the one recorded with the code before
 *     the change, and the caller gets the same back (criterion 2)
 *   - a clear no is tried again, what may have arrived is not (criterion 6)
 *   - nothing about the person is logged or recorded (criterion 8)
 * Interakt is a socket on this machine.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.setTimeout(40000);

const fake = require('./support/fakeSupabase.cjs');
const { interaktWire, withoutIds, CASES, INDIA, LINK } = require('./support/interaktWire.cjs');
const RECORDED = require('./fixtures/interaktRequests.json');
const whatsapp = require('../utils/whatsapp');

/**
 * The recording was made on a Mac, whose Node takes its words for dates and zones from a newer list
 * (CLDR 49). The Node of our containers and of GitHub has CLDR 48, which says two things in another
 * way, as the site did all along. Both are right, and nothing else may differ.
 */
const AT = new Date('2027-01-12T10:30:00Z');
const FORMS = [
  [['Tue, 12 Jan 2027', 'Tue, 12 Jan, 2027'], AT.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })],
  [['London time', 'Greenwich Mean Time'], new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/London', timeZoneName: 'long' }).formatToParts(AT).find((p) => p.type === 'timeZoneName').value.replace(/^GMT.*/, 'London time')], // a zone without a name: by its city
];
const asThisNodeWrites = (request) => {
  const said = FORMS.reduce((text, [[recorded], now]) => text.replaceAll(recorded, now), request);
  const more = Buffer.byteLength(said) - Buffer.byteLength(request);
  return said.replace(/(Content-Length: )(\d+)/, (_, name, n) => name + (Number(n) + more));
};

const KEY = 'made-up-key';
let wire;
let said;
const lines = () => fake.rows('whatsapp_messages');
const confirm = (over = {}) => whatsapp.sendBookingConfirmation(INDIA, {
  event: { session: 501, therapist: 't1' }, clientName: 'Meera Test', psychologistName: 'Dr Anil Test', date: '2027-01-12', time: '16:00:00', meetLink: LINK, ...over,
});

beforeAll(async () => { wire = await interaktWire(); });
afterAll(() => wire.close());
beforeEach(() => {
  fake.reset({ sessions: [{ id: 501, whatsapp_error: null }], teams: [{ id: '0e2e0000-0000-4000-8000-000000000131', name: 'Operations' }], tasks: [] });
  Object.keys(process.env).filter((k) => /^(WHATSAPP_|INTERAKT_)/.test(k)).forEach((k) => { delete process.env[k]; });
  process.env.INTERAKT_API_KEY = KEY;
  wire.requests.length = 0;
  wire.reachable = true;
  wire.answer = () => ({ status: 200, body: '{"result":true,"message":"Message created successfully","id":"m-1"}' });
  said = [];
  jest.spyOn(process.stdout, 'write').mockImplementation((t) => { said.push(String(t)); return true; });
  ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation((...a) => { said.push(a.map(String).join(' ')); }));
});
afterEach(() => {
  const text = withoutIds([said, lines()]);
  // Not the start of a number, a name, a link, the note, a code or the key.
  ['90000', '9000', '50000', 'Meera', 'Anil', 'Sara', 'meet.google.com/a', 'Rest well', 'Breathe', '482913', '048291', KEY, 'Call the client']
    .forEach((secret) => expect(text).not.toContain(secret));
  jest.restoreAllMocks();
});

describe('the default settings change nothing', () => {
  test.each(CASES.map((c, i) => [c[0], c, RECORDED[i]]))('%s', async (name, [, send, to, details], recorded) => {
    expect(recorded.name).toBe(name);
    Object.assign(process.env, { INTERAKT_TPL_SAFETY_ALERT: 'safety_alert_v1', INTERAKT_TPL_URGENT_TASK: 'urgent_task_v1' });
    const answer = await whatsapp[send](to, details);
    expect(wire.requests).toEqual(recorded.requests.map(asThisNodeWrites));
    expect(answer).toEqual(recorded.answer);
  });

  test('this Node writes the date and the zone in one of the two known forms', () => {
    FORMS.forEach(([known, now]) => expect(known).toContain(now));
  });

  test('without a key, or with a wrong number, the caller gets the reason as before', async () => {
    expect(await whatsapp.sendBookingConfirmation('12', { clientName: 'Meera Test' })).toEqual({ success: false, skipped: true, reason: 'invalid_phone' });
    delete process.env.INTERAKT_API_KEY;
    expect(await confirm()).toEqual({ success: false, skipped: true, reason: 'missing_env' });
    expect(wire.requests).toEqual([]);
    expect(lines().map((l) => [l.state, l.reason, l.tries])).toEqual([['refused', 'invalid_phone', 0], ['off', 'missing_env', 0]]);
  });

  test('without template names no safety alert and no urgent task goes out', async () => {
    expect((await whatsapp.sendSafetyAlert(INDIA, { from: 'Sara Test' })).reason).toBe('off');
    expect((await whatsapp.sendUrgentTask(INDIA, { title: 'Call the client back', due: 'now' })).reason).toBe('off');
    expect(wire.requests).toEqual([]);
  });
});

describe('what an answer means', () => {
  const personal = '{"result":false,"message":"Meera Test +919000000001 is not on WhatsApp"}';
  const NO = [
    ['a refusal', () => ({ status: 400, body: personal }), 'http_400', {}],
    ['a 2xx that says no', () => ({ status: 200, body: personal }), 'http_200_result_false', {}],
    ['too busy', () => ({ status: 429, body: '<html>slow down</html>' }), 'http_429', { later: true }], // it may go in a moment
  ];
  test.each(NO)('%s: tried three times, then refused', async (_, answer, reason, more) => {
    wire.answer = answer;
    expect(await confirm()).toEqual({ success: false, ...more, error: { result: false, message: `WhatsApp message not taken (${reason})` } });
    expect(wire.requests).toHaveLength(3);
    expect(lines()).toMatchObject([{ state: 'refused', reason, tries: 3, sender: 'interakt', subject: 'session:501' }]);
  });

  test('not reachable: tried three times', async () => {
    wire.reachable = false;
    expect(await confirm()).toMatchObject({ success: false, error: { message: expect.stringContaining('econnrefused') } });
    expect(lines()).toMatchObject([{ state: 'refused', tries: 3 }]);
  });

  test('a yes after two refusals is one line with three tries', async () => {
    wire.answer = (n) => (n < 3 ? { status: 400, body: personal } : { status: 200, body: '{"result":true,"id":"m-3"}' });
    expect((await confirm()).success).toBe(true);
    expect(lines()).toMatchObject([{ state: 'accepted', tries: 3, message_id: 'm-3' }]);
  });

  const UNKNOWN = [
    ['a server error', () => ({ status: 500, body: personal }), 'http_500'],
    ['its own time limit', () => ({ status: 408, body: personal }), 'http_408'],
    ['an answer that cannot be read', () => ({ status: 200, body: 'Meera Test' }), 'http_200_unreadable'],
    ['a yes without a result', () => ({ status: 200, body: '{}' }), 'http_200_no_result'],
    ['a connection that breaks', () => 'drop', 'econnreset'],
    ['an answer cut off', () => ({ status: 200, body: '{"result"', cut: true }), 'answer_cut_off'],
    ['no answer in ten seconds', () => 'hang', 'no_answer_in_time'],
  ];
  test.each(UNKNOWN)('%s: sent once, not known, and staff can see it', async (_, answer, reason) => {
    wire.answer = answer;
    const began = Date.now();
    expect(await confirm()).toEqual({ success: false, unknown: true, reason: 'not known, it may have arrived' });
    expect(Date.now() - began).toBeLessThan(11500);
    expect(await confirm()).toMatchObject({ success: false, unknown: true, repeated: true });
    expect(wire.requests).toHaveLength(1);
    expect(lines()).toMatchObject([{ state: 'not_known', reason, tries: 1 }]);
    expect(fake.rows('sessions')[0].whatsapp_error).toBe('client: not known, it may have arrived');
    expect(fake.rows('tasks').map((t) => t.auto_key)).toEqual([expect.stringMatching(/^whatsapp_not_known:501:booking:/)]);
  });

  test('a login code, a safety alert and an urgent task are tried once', async () => {
    Object.assign(process.env, { INTERAKT_TPL_SAFETY_ALERT: 'safety_alert_v1', INTERAKT_TPL_URGENT_TASK: 'urgent_task_v1' });
    wire.answer = () => ({ status: 400, body: personal });
    await whatsapp.sendOtp(INDIA, '482913', 'v1');
    await whatsapp.sendSafetyAlert(INDIA, { from: 'Sara Test', alertId: 'a1' });
    await whatsapp.sendUrgentTask(INDIA, { title: 'Call the client back', due: 'now' });
    expect(wire.requests).toHaveLength(3);
    expect(lines().map((l) => l.tries)).toEqual([1, 1, 1]);
  });

  test.each([
    ['wamid.HBgMOTE5MDAwMDAwMDAx', null], ['wamidHBgMOTE5MDAwMDAwMDAx', null], ['msg-919000000001', null],
    ['0e2e0701-0000-4000-8000-000000000001', '0e2e0701-0000-4000-8000-000000000001'], // a UUID says nothing
  ])('the id %s is recorded as %s: one that holds a phone number is not kept', async (id, kept) => {
    wire.answer = () => ({ status: 200, body: JSON.stringify({ result: true, id }) });
    await confirm();
    expect(lines()[0].message_id).toBe(kept);
  });
});
