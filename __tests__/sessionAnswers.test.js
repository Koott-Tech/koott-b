/**
 * Story 5.2, criteria 1 to 4: what a completion saves, by the therapist and by an admin, and what
 * both forms are filled with. The real server.js on the in-memory database; everybody is made up.
 * Two completions at the same moment are proved on Postgres (deploy/local-aws/sheetsProof.js).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

let srv;
let said = [];
beforeAll(async () => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation((...a) => { said.push(a); }));
  srv = await listen(loadServer(require));
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });
const { globalCache } = require('../utils/cache');
const { todayIst, addDaysYmd } = require('../utils/istDate');

const id = (n) => `52100000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ANU, BIJU, MEERA, USER, ADMIN, FINANCE, RAVI] = [1, 2, 3, 4, 5, 6, 7].map(id);
const S = { one: id(11), two: id(12), three: id(13), biju: id(14) };
const SEP = '\n\n--- Report ---\n';
const INTAKE = {
  condition: 'low mood', concern_duration: '3-6 months', therapy_trigger: 'a new job', therapy_awareness: 'Somewhat aware',
  tried_therapy_before: 'No', therapy_hesitation: 'the cost', client_opening_statement: 'I am tired',
};
const REPORT = 'for therapists\n\n--- Message to Operations ---\ncall her\n\n--- Client Opening Statement ---\nI am tired\n\n--- Operation Attachments ---\n- [plan.pdf]: /files/plan.pdf';
const TEAM = '--- Message to Operations ---\ncall her';
const FULL = { ...INTAKE, client_status: 'New', message_to_operations: 'call her', summary: 'we talked', report: REPORT, summary_notes: 'PRIV mine' };
const DETAILS = {
  client_sex: 'Female', client_pronouns: 'she/her', client_age: '31', client_age_group: '25-34', client_location: 'Kochi',
  partner_sex: 'Male', partner_age_group: '35-44', partner_location: 'Thrissur',
};
const booked = (sid, extra = {}) => ({
  id: sid, client_id: MEERA, psychologist_id: ANU, status: 'booked', session_type: 'individual', price: 1500,
  scheduled_date: '2026-12-01', scheduled_time: '10:00:00', updated_at: '2026-12-01T00:00:00+00:00', ...extra,
});
let hash;
beforeAll(async () => { hash = await bcrypt.hash('notes-pass-123', 4); });
function seed(sessions = [booked(S.one), booked(S.two, { scheduled_time: '12:00:00' })], client = {}) {
  said = [];
  globalCache.clear();
  fake.reset({
    users: [{ id: USER, email: 'meera@e2e.test', role: 'client', is_active: true }, { id: ADMIN, email: 'ad@e2e.test', role: 'admin', is_active: true }, { id: FINANCE, email: 'fi@e2e.test', role: 'finance', is_active: true }],
    clients: [{ id: MEERA, user_id: USER, first_name: 'Meera', last_name: 'M', ...client }, { id: RAVI, first_name: 'Ravi' }],
    psychologists: [ANU, BIJU].map((t, i) => ({ id: t, first_name: `T${i}`, last_name: 'X', email: `t${i}@e2e.test`, is_active: true, private_note_password_hash: hash })),
    sessions,
  });
}
beforeEach(() => seed());

const row = (sid) => fake.rows('sessions').find((s) => s.id === sid);
const client = () => fake.rows('clients').find((c) => c.id === MEERA);
const put = (sid, patch) => Object.assign(fake.table('sessions').find((s) => s.id === sid), patch);
let ip = 0;
const tokens = {}; // one login each: an unlock of the private notes belongs to it
const as = (role, userId) => (method, path, body) => {
  const token = tokens[role] ||= jwt.sign({ userId, role, iat_ms: Date.now(), jti: `${role}-answers` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '60d' });
  const r = request(srv)[method](path).set('Authorization', `Bearer ${token}`).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`);
  return body ? r.send(body) : r;
};
const anu = as('psychologist', ANU);
const admin = as('admin', ADMIN);
const finance = as('finance', FINANCE);
const ROUTES = [
  ['therapist', (sid, body) => anu('post', `/api/psychologists/sessions/${sid}/complete`, { report: 'for therapists', ...body })],
  ['admin', (sid, body) => admin('post', `/api/admin/sessions/${sid}/complete`, body)],
];

describe.each(ROUTES)('criterion 1, %s: every answer is saved', (who, complete) => {
  test('all fields', async () => {
    const res = await complete(S.one, { ...FULL, completion_date: '2026-12-02' });
    expect(res.status).toBe(200);
    expect(res.body.data.details_kept).toEqual([]);
    expect(row(S.one)).toMatchObject({
      ...INTAKE, status: 'completed', completion_date: '2026-12-02', client_status: 'New', therapist_session_sequence: 'first',
      to_operation: 'call her', summary: 'we talked', session_summary: 'we talked', report: REPORT,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
    expect(JSON.stringify(said)).not.toMatch(/PRIV|low mood|call her|we talked|for therapists|I am tired|new job/);
  });

  test.each([['New', 'first'], ['Follow up', 'followup'], ['Resumed after a pause', 'followup']])('"%s" is stored as %s', async (client_status, sequence) => {
    await complete(S.one, { client_status });
    expect(row(S.one)).toMatchObject({ client_status, therapist_session_sequence: sequence });
  });

  test.each([['missing', undefined], ['empty', ''], ['spaces only', '  \n ']])('an answer that is %s blanks nothing', async (_n, nothing) => {
    const stored = { ...INTAKE, client_status: 'Follow up', to_operation: 'call her', summary: 'we talked', report: REPORT, summary_notes: 'PRIV stored', therapist_session_sequence: 'followup' };
    put(S.one, stored);
    const body = Object.fromEntries([...Object.keys(FULL), 'session_summary'].map((k) => [k, nothing]));
    if (who === 'therapist') delete body.report; // required there
    expect((await complete(S.one, body)).status).toBe(200);
    expect(row(S.one)).toMatchObject({ ...stored, status: 'completed' });
  });

  test('the report is saved part by part', async () => {
    put(S.one, { report: 'old message\n\n— message to operation —\nold ops\n\n--- Client Opening Statement ---\nold opening\n\n--- Operation Attachments ---\n- [a.pdf]: /files/a.pdf\nask at the desk', session_notes: `PRIV kept${SEP}old message` });
    await complete(S.one, { report: '--- Message to Operations ---\nnew ops\n\n--- Operation Attachments ---\n- [again.pdf]: /files/a.pdf\n- [b.pdf]: /files/b.pdf' });
    const report = 'old message\n\n--- Message to Operations ---\nnew ops\n\n--- Client Opening Statement ---\nold opening\n\n--- Operation Attachments ---\n- [a.pdf]: /files/a.pdf\nask at the desk\n- [b.pdf]: /files/b.pdf';
    expect(row(S.one)).toMatchObject({ report, session_notes: `PRIV kept${SEP}${report}`, to_operation: 'new ops', client_opening_statement: 'old opening' });
  });

  test('a report part stored between the reading and the saving is joined, not overwritten', async () => {
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    let calls = 0;
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation((name, args) => {
      if (name === 'change_session' && (calls += 1) === 1) put(S.one, { report: '--- Message to Operations ---\ncorrected ops', updated_at: '2026-12-01T00:00:01+00:00' });
      return rpc(name, args);
    });
    const res = await complete(S.one, { report: 'for therapists' });
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(row(S.one).report).toBe('for therapists\n\n--- Message to Operations ---\ncorrected ops');
  });

  test('a completed session is refused with ALREADY_COMPLETED, and nothing is changed', async () => {
    put(S.one, { status: 'completed', ...INTAKE, completion_date: '2026-12-01' });
    const before = [row(S.one), client()];
    const res = await complete(S.one, { ...FULL, ...DETAILS });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'ALREADY_COMPLETED', message: 'Session is already completed' });
    expect([row(S.one), client()]).toEqual(before);
  });

  test('changed by somebody else between reading and saving: their text is kept', async () => {
    const guard = require('../config/supabase').supabaseAdmin;
    const real = guard.rpc;
    const spy = jest.spyOn(guard, 'rpc').mockImplementationOnce((...a) => { put(S.one, { condition: 'corrected', updated_at: '2026-12-01T09:00:00+00:00' }); return real.apply(guard, a); });
    expect((await complete(S.one, { therapy_trigger: 'a new job' })).status).toBe(200);
    spy.mockRestore();
    expect(row(S.one)).toMatchObject({ status: 'completed', condition: 'corrected', therapy_trigger: 'a new job' });
  });

  test('`unchanged`: a text an admin corrected meanwhile stays; one with nothing stored is taken', async () => {
    seed([booked(S.one, { condition: 'corrected', to_operation: 'corrected ops', report: 'corrected message\n\n--- Message to Operations ---\ncorrected ops', summary: 'corrected summary' })], { location: 'Kollam' });
    const res = await complete(S.one, {
      ...FULL, client_location: 'Kochi', prefilled: { client_location: 'Kollam' },
      unchanged: ['condition', 'message_to_therapists', 'message_to_operations', 'client_opening_statement', 'client_location', 'summary', 'no-such-name'],
    });
    expect(res.body.data.details_kept).toEqual([]);
    expect(row(S.one)).toMatchObject({ condition: 'corrected', to_operation: 'corrected ops', client_opening_statement: 'I am tired', therapy_trigger: 'a new job', summary: 'corrected summary' });
    expect(row(S.one).report).toMatch(/^corrected message\n\n--- Message to Operations ---\ncorrected ops\n\n--- Client Opening Statement ---\nI am tired/);
    expect(client().location).toBe('Kollam');
  });

  test.each([['a text', 'condition'], ['a number in it', ['condition', 4]], ['an object', {}]])('`unchanged` as %s: 400, nothing saved', async (_n, unchanged) => {
    expect((await complete(S.one, { ...FULL, unchanged })).status).toBe(400);
    expect(row(S.one).status).toBe('booked');
  });

  test.each([
    ['tomorrow in India', () => addDaysYmd(todayIst(), 1), 'COMPLETION_DATE_IN_FUTURE'],
    ['another form', () => '02-12-2026', 'COMPLETION_DATE_INVALID'],
    ['a moment', () => '2026-12-02T10:00:00Z', 'COMPLETION_DATE_INVALID'],
    ['no day of the calendar', () => '2026-02-30', 'COMPLETION_DATE_INVALID'],
  ])('a completion date that is %s: 400', async (_n, day, code) => {
    const res = await complete(S.one, { ...FULL, completion_date: day() });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code, errors: { completion_date: res.body.message } });
    expect(row(S.one).status).toBe('booked');
  });

  test('today, and no date at all: today in India', async () => {
    await complete(S.one, { completion_date: todayIst() });
    await complete(S.two, {});
    expect([row(S.one).completion_date, row(S.two).completion_date]).toEqual([todayIst(), todayIst()]);
  });
});

test.each(ROUTES)('%s: the database refuses the row and quotes it: 500, and the log has the code only', async (_who, complete) => {
  const cap = require('../utils/logger').capture();
  fake.failNext('rpc:change_session', 'rpc', { code: '23514', message: 'low mood', details: 'Failing row contains (low mood, PRIV mine)' });
  const res = await complete(S.one, FULL);
  cap.restore();
  expect(res.status).toBe(500);
  expect(cap.text()).toMatch(/23514/);
  expect(`${cap.text()}${JSON.stringify([said, res.body])}`).not.toMatch(/low mood|PRIV/);
});

test('no date just after midnight in India is that new day', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-31T19:30:00Z'), doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask', 'clearTimeout', 'clearInterval'] });
  try { await ROUTES[0][1](S.one, {}); await ROUTES[1][1](S.two, {}); } finally { jest.useRealTimers(); }
  expect([row(S.one).completion_date, row(S.two).completion_date]).toEqual(['2027-01-01', '2027-01-01']);
});

test('the assessments page: summary "" and report only', async () => {
  seed([booked(S.one, { session_type: 'free_assessment', summary: 'stored' })]);
  const res = await anu('post', `/api/psychologists/sessions/${S.one}/complete`, { summary: '', report: 'for operations' });
  expect(res.status).toBe(200);
  expect(row(S.one)).toMatchObject({ status: 'completed', completion_date: todayIst(), summary: 'stored', report: 'for operations', session_notes: 'for operations' });
});

describe('private notes', () => {
  async function unlocked(sid) {
    const v = await anu('post', '/api/psychologists/private-notes/verify', { password: 'notes-pass-123' });
    expect(v.body).toMatchObject({ success: true });
    const cookie = [].concat(v.headers['set-cookie']).find((c) => c.startsWith('koott_notes_unlock=')).split(';')[0];
    return (await anu('get', `/api/psychologists/sessions/${sid}/private-notes`).set('Cookie', cookie)).body.data.private_notes;
  }
  test.each([
    ['in summary_notes', { summary_notes: 'PRIV hers' }],
    ['in session_notes', { session_notes: `PRIV hers${SEP}for therapists`, report: 'for therapists' }],
    ['nowhere', {}],
  ])('stored %s: an admin\'s are added below, once, and the therapist sees both', async (_n, stored) => {
    put(S.one, stored);
    await admin('post', `/api/admin/sessions/${S.one}/complete`, { report: 'new message', summary_notes: 'PRIV staff' });
    const both = Object.keys(stored).length ? 'PRIV hers\n\nPRIV staff' : 'PRIV staff';
    expect(await unlocked(S.one)).toBe(both);
    put(S.one, { status: 'booked' });
    await admin('post', `/api/admin/sessions/${S.one}/complete`, { summary_notes: 'PRIV staff' });
    expect(await unlocked(S.one)).toBe(both);
    if (stored.session_notes) expect(row(S.one).session_notes).toBe(`${both}${SEP}new message`);
  });

  test.each([['in summary_notes', { summary_notes: 'PRIV hers' }], ['in session_notes', { session_notes: `PRIV hers${SEP}x`, report: 'x' }]])('stored %s: the therapist\'s own replace them', async (_n, stored) => {
    put(S.one, stored);
    await anu('post', `/api/psychologists/sessions/${S.one}/complete`, { report: 'r', summary_notes: 'PRIV new' });
    expect(await unlocked(S.one)).toBe('PRIV new');
    expect(JSON.stringify(row(S.one))).not.toMatch(/PRIV hers/);
  });

  test('a note from the booking is not lost at the completion', async () => {
    put(S.one, { session_notes: 'booking note' });
    await anu('post', `/api/psychologists/sessions/${S.one}/complete`, { report: 'r', summary_notes: 'PRIV new' });
    expect(row(S.one).session_notes).toBe(`booking note\n\nPRIV new${SEP}r`);
  });
});

describe.each(ROUTES)('criterion 2, %s: facts about the person', (_who, complete) => {
  test('nothing stored: all eight are added', async () => {
    const res = await complete(S.one, DETAILS);
    expect(res.body.data.details_kept).toEqual([]);
    expect(client()).toMatchObject({ sex: 'Female', pronouns: 'she/her', age: 31, age_group: '25-34', location: 'Kochi', partner_sex: 'Male', partner_age_group: '35-44', partner_location: 'Thrissur' });
  });

  test('a stored one stays and is named, a missing one is added', async () => {
    seed([booked(S.one)], { location: 'Kochi', partner_location: 'Kannur' });
    const res = await complete(S.one, { client_location: 'Thrissur', client_age_group: '25-34', partner_location: 'Idukki', partner_sex: ' ' });
    expect(client()).toMatchObject({ location: 'Kochi', age_group: '25-34', partner_location: 'Kannur' });
    expect(res.body.data.details_kept.sort()).toEqual(['client_location', 'partner_location']);
    expect(JSON.stringify(res.body.data.details_kept)).not.toMatch(/Kochi|Thrissur/);
  });

  test('corrected: `prefilled` is what is stored now, so the sent one replaces it', async () => {
    seed([booked(S.one), booked(S.two)], { location: 'Kochi', gender: 'female', age: 30 });
    const res = await complete(S.one, { client_location: 'Thrissur', client_sex: 'Other', client_age: 31, prefilled: { client_location: 'Kochi', client_sex: 'Female', client_age: 30 } });
    expect(res.body.data.details_kept).toEqual([]);
    expect(client()).toMatchObject({ location: 'Thrissur', sex: 'Other', age: 31 });
    // Changed by somebody else since the form was filled in.
    const later = await complete(S.two, { client_location: 'Idukki', prefilled: { client_location: 'Kochi' } });
    expect(later.body.data.details_kept).toEqual(['client_location']);
    expect(client().location).toBe('Thrissur');
  });

  test('they cannot be saved: the session is completed all the same', async () => {
    fake.failNext('clients', 'update', { code: '23514', message: 'Kochi is refused' });
    const res = await complete(S.one, { client_location: 'Kochi' });
    expect(res.status).toBe(200);
    expect(res.body.data.details_kept).toEqual(['client_location']);
    expect(row(S.one).status).toBe('completed');
    expect(JSON.stringify(said)).not.toMatch(/Kochi/);
  });
});

describe('criteria 3 and 4: the pre-fill', () => {
  const prefill = (sid, query = '') => anu('get', `/api/psychologists/sessions/${sid}/completion-prefill${query}`);
  const done = (sid, extra) => booked(sid, { status: 'completed', ...extra });

  test('her newest earlier session with answers; the client\'s details; nothing private and no text of that session', async () => {
    seed([
      booked(S.one),
      done(S.two, { completion_date: '2026-11-20', ...INTAKE, summary: 'SUM', report: REPORT, summary_notes: 'PRIV' }),
      done(S.three, { completion_date: '2026-11-25' }), // from before the questions
      done(S.biju, { completion_date: '2026-11-28', psychologist_id: BIJU, condition: 'BIJU heard this' }),
    ], { gender: 'female', age: 30, location: 'Kochi' });
    const res = await prefill(S.one, `?clientId=${MEERA}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: expect.any(String), data: {
      session_id: S.one,
      client: { sex: 'Female', pronouns: null, age: 30, age_group: null, location: 'Kochi', partner_sex: null, partner_age_group: null, partner_location: null },
      previous: { session_id: S.two, date: '2026-11-20', intake: INTAKE },
      own: null,
      has_private_notes: false,
    } });
  });

  test('a first session, and earlier ones without answers', async () => {
    expect((await prefill(S.one)).body.data.previous).toBeNull();
    put(S.two, { status: 'completed', completion_date: '2026-11-25' });
    expect((await prefill(S.one)).body.data.previous).toEqual({ session_id: S.two, date: '2026-11-25', intake: null });
  });

  test('completed before and undone: its own answers, and only that private notes exist', async () => {
    put(S.one, { ...INTAKE, client_status: 'Follow up', summary: 'we talked', to_operation: 'call her', report: `${REPORT}\nask at the desk`, session_notes: `PRIV hers${SEP}for therapists` });
    const { data } = (await prefill(S.one)).body;
    expect(data.own).toEqual({
      client_status: 'Follow up', summary: 'we talked', message_to_therapists: 'for therapists', message_to_operations: 'call her',
      attachments: [{ filename: 'plan.pdf', url: '/files/plan.pdf' }], intake: INTAKE, has_private_notes: true,
    });
    expect(JSON.stringify(data)).not.toMatch(/PRIV/);
  });

  test.each([
    ['another therapist\'s session', () => prefill(S.biju)],
    ['another client\'s id', () => prefill(S.one, `?clientId=${RAVI}`)],
    ['an empty client id', () => prefill(S.one, '?clientId=')],
    ['no such session', () => prefill(id(999))],
    ['no id at all', () => prefill('x')],
  ])('%s: 404 and nothing about the client', async (_n, ask) => {
    seed([booked(S.one), booked(S.biju, { psychologist_id: BIJU, condition: 'BIJU heard this' })], { location: 'Kochi' });
    const res = await ask();
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(/Kochi|BIJU|Meera/);
  });

  test('not for a client, finance or an admin', async () => {
    for (const who of [as('client', USER), finance, admin]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await who('get', `/api/psychologists/sessions/${S.one}/completion-prefill`)).status).toBe(403);
    }
  });
});

describe('the admin\'s form', () => {
  test('GET /admin/sessions/:id: the answers, the whole report, the client\'s details and has_private_notes', async () => {
    seed([booked(S.one, { ...INTAKE, client_status: 'New', to_operation: 'call her', report: REPORT, summary_notes: 'PRIV' }), booked(S.two)], { gender: 'other', location: 'Kochi' });
    const { session } = (await admin('get', `/api/admin/sessions/${S.one}`)).body.data;
    expect(session).toMatchObject({ ...INTAKE, client_status: 'New', to_operation: 'call her', report: REPORT, has_private_notes: true });
    expect(session.client).toMatchObject({ first_name: 'Meera', sex: 'Other', pronouns: null, age: null, age_group: null, location: 'Kochi', partner_sex: null, partner_age_group: null, partner_location: null });
    expect(JSON.stringify(session)).not.toMatch(/PRIV/);
    expect((await admin('get', `/api/admin/sessions/${S.two}`)).body.data.session.has_private_notes).toBe(false);
  });

  test('Edit booking: null blanks on purpose, and the columns follow the report', async () => {
    put(S.one, { report: REPORT, to_operation: 'call her', client_opening_statement: 'I am tired', summary: 'x', session_notes: `PRIV${SEP}${REPORT}` });
    const res = await admin('put', `/api/admin/sessions/${S.one}`, { report: REPORT.replace('call her', 'write to her') });
    expect(res.body).toMatchObject({ success: true });
    expect(row(S.one)).toMatchObject({ to_operation: 'write to her', client_opening_statement: 'I am tired' });
    await admin('put', `/api/admin/sessions/${S.one}`, { report: null, summary: null });
    expect(row(S.one)).toMatchObject({ report: null, summary: null, to_operation: null, client_opening_statement: null });
    expect(row(S.one).session_notes).toBe(`PRIV${SEP}`);
  });

  test('finance replaces only the part it sees', async () => {
    put(S.one, { status: 'completed', report: REPORT, to_operation: 'call her', session_notes: `PRIV${SEP}${REPORT}` });
    const shown = (await finance('get', '/api/finance/sessions/all?limit=50')).body.data.sessions.find((x) => x.id === S.one);
    expect(shown).toMatchObject({ report: 'for therapists', session_notes: 'for therapists' });
    await finance('put', `/api/finance/sessions/${S.one}`, { report: shown.report, session_notes: shown.session_notes });
    expect(row(S.one)).toMatchObject({ report: REPORT, session_notes: `PRIV${SEP}${REPORT}`, to_operation: 'call her' });
  });

  test('finance\'s address in capitals is the same address: its rules hold there too', async () => {
    for (const address of ['/api/Finance', '/API/FINANCE']) {
      put(S.one, { status: 'completed', report: REPORT, session_notes: `PRIV${SEP}${REPORT}`, summary: 'the sum' });
      const res = await finance('put', `${address}/sessions/${S.one}`, { report: 'put right', summary: 'x', status_was: 'completed' });
      expect([address, res.status, res.body.code]).toEqual([address, 409, 'TEXT_ALREADY_STORED']);
      expect(row(S.one)).toMatchObject({ report: REPORT, summary: 'the sum' });
    }
  });

  // Its page of one session leaves the texts out (GET /finance/sessions/:id).
  test.each([['completed', 'completed'], ['completed', undefined], ['booked', 'booked'], ['booked', undefined], ['no_show', 'no_show']])('finance changes no stored text, session %s, status_was %s', async (status, seen) => {
    const TEXT = { summary: 'the sum', session_summary: null, report: REPORT, session_notes: `PRIV${SEP}${REPORT}` };
    for (const body of [{ report: 'put right' }, { report: null }, { summary: 'x' }, { summary: '' }, { session_summary: 'x' }, { session_notes: 'x' }, { summary: 'x', status: 'cancelled' }]) {
      put(S.one, { status, ...TEXT });
      const res = await finance('put', `/api/finance/sessions/${S.one}`, { ...body, price: 1, status_was: seen });
      expect([body, res.status, res.body.code]).toEqual([body, 409, 'TEXT_ALREADY_STORED']);
      expect(res.body.message).toMatch(/already has this text/);
      expect(JSON.stringify(res.body)).not.toMatch(/call her|PRIV|the sum/);
      expect(row(S.one)).toMatchObject({ status, ...TEXT });
      expect(row(S.one).price).not.toBe(1);
    }
    put(S.one, { status, ...TEXT });
    expect((await finance('put', `/api/finance/sessions/${S.one}`, { summary: 'the sum', report: 'for therapists', session_notes: 'for therapists', price: 1300, status_was: seen })).status).toBe(200);
    expect(row(S.one)).toMatchObject({ ...TEXT, price: 1300 });
  });

  // The site shows a client `summary` first, and the box "Summary shared with the client" sends session_summary.
  test.each([['session_summary', 'put right'], ['summary', 'put right'], ['session_summary', null], ['summary', '']])('a completed session: %s edited to %j reaches the client, and the form after an undo', async (column, sent) => {
    expect((await ROUTES[0][1](S.one, FULL)).status).toBe(200);
    expect(row(S.one)).toMatchObject({ summary: 'we talked', session_summary: 'we talked' });
    expect((await admin('put', `/api/admin/sessions/${S.one}`, { [column]: sent, status_was: 'completed' })).status).toBe(200);
    expect(row(S.one)).toMatchObject({ summary: sent || null, session_summary: sent || null });
    const shown = await as('client', USER)('get', `/api/clients/sessions/${S.one}`);
    expect(shown.status).toBe(200);
    expect(JSON.stringify(shown.body)).not.toMatch(/we talked/);
    if (sent) expect(JSON.stringify(shown.body)).toMatch(/put right/);
    expect((await admin('put', `/api/admin/sessions/${S.one}`, { status: 'booked', status_was: 'completed' })).status).toBe(200);
    expect((await anu('get', `/api/psychologists/sessions/${S.one}/completion-prefill`)).body.data.own.summary).toBe(sent || null);
  });

  test('two different texts stay apart, both sent stay as sent, and an unchanged one that is sent along is no edit', async () => {
    put(S.one, { summary: 'a title', session_summary: 'for Meera' });
    await admin('put', `/api/admin/sessions/${S.one}`, { session_summary: 'put right' });
    expect(row(S.one)).toMatchObject({ summary: 'a title', session_summary: 'put right' });
    put(S.one, { summary: 'same', session_summary: ' same ' });
    await admin('put', `/api/admin/sessions/${S.one}`, { summary: 'a title', session_summary: 'for Meera' });
    expect(row(S.one)).toMatchObject({ summary: 'a title', session_summary: 'for Meera' });
    put(S.one, { summary: 'same', session_summary: 'same' });
    await admin('put', `/api/admin/sessions/${S.one}`, { summary: 'same', session_summary: 'put right' });
    expect(row(S.one)).toMatchObject({ summary: 'put right', session_summary: 'put right' });
    put(S.one, { summary: null, session_summary: null });
    await admin('put', `/api/admin/sessions/${S.one}`, { summary: 'a title' });
    expect(row(S.one)).toMatchObject({ summary: 'a title', session_summary: null });
  });

  test("the therapist's own edit of the summary reaches the client too", async () => {
    put(S.one, { status: 'completed', summary: 'we talked', session_summary: 'we talked' });
    expect((await anu('put', `/api/psychologists/sessions/${S.one}`, { session_summary: 'put right' })).status).toBe(200);
    expect(row(S.one)).toMatchObject({ summary: 'put right', session_summary: 'put right' });
  });

  test.each([['the report column', TEAM, null], ['the notes too', TEAM, `PRIV${SEP}${TEAM}`], ['the notes alone', null, `PRIV${SEP}${TEAM}`]])('finance fills a box that is empty for it, where only the parts for the team are stored: %s', async (_where, report, notes) => {
    put(S.one, { status: 'completed', report, session_notes: notes, to_operation: 'call her' });
    const shown = (await finance('get', '/api/finance/sessions/all?limit=50')).body.data.sessions.find((x) => x.id === S.one);
    expect(shown.report || '').toBe('');
    const res = await finance('put', `/api/finance/sessions/${S.one}`, { report: 'from finance' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/call her|PRIV/);
    expect(row(S.one)).toMatchObject({ report: `from finance\n\n${TEAM}`, to_operation: 'call her' });
    if (notes && report) expect(row(S.one).session_notes).toBe(`PRIV${SEP}from finance\n\n${TEAM}`);
    // Now it holds a text that finance sees: from here on it is not theirs to change.
    expect((await finance('put', `/api/finance/sessions/${S.one}`, { report: 'again' })).body.code).toBe('TEXT_ALREADY_STORED');
  });

  test('finance fills an empty text, also beside private notes; an admin still changes a stored one', async () => {
    put(S.one, { status: 'completed', summary: null, session_summary: null, report: null, session_notes: 'PRIV' });
    expect((await finance('put', `/api/finance/sessions/${S.one}`, { summary: 'added', session_notes: 'added note' })).status).toBe(200);
    expect(row(S.one)).toMatchObject({ summary: 'added', session_notes: `PRIV${SEP}added note` });
    expect((await admin('put', `/api/admin/sessions/${S.one}`, { summary: 'by an admin', status_was: 'completed' })).status).toBe(200);
    expect(row(S.one).summary).toBe('by an admin');
  });
});

describe('a staff edit never takes away what the therapist just saved', () => {
  const EDITS = [['admin', admin, '/api/admin', 'SESSION_CHANGED'], ['finance', finance, '/api/finance', 'TEXT_ALREADY_STORED']];
  /** Runs `change` once, just before the first write of the edit reaches the database. */
  const meanwhile = (change) => {
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    let calls = 0;
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation((name, args) => {
      if (name === 'change_session' && (calls += 1) === 1) change();
      return rpc(name, args);
    });
    return () => { spy.mockRestore(); return calls; };
  };
  const done = { status: 'completed', completion_date: '2026-12-01', summary: 'from Anu', session_summary: 'from Anu', report: REPORT, session_notes: `PRIV mine${SEP}${REPORT}`, to_operation: 'call her', updated_at: '2026-12-01T09:00:00+00:00' };
  const texts = () => { const { summary, session_summary, report, session_notes, to_operation } = row(S.one); return { summary, session_summary, report, session_notes, to_operation }; };
  const { status: _s, completion_date: _c, updated_at: _u, ...THEIRS } = done;

  test.each(EDITS)('%s: completed in the very moment of the save: refused, nothing is replaced', async (_who, as_, base, code) => {
    const calls = meanwhile(() => put(S.one, done));
    const res = await as_('put', `${base}/sessions/${S.one}`, { report: 'staff', summary: 'staff', session_notes: 'staff' });
    expect(calls()).toBe(1);
    expect([res.status, res.body.code]).toEqual([409, code]);
    expect(texts()).toEqual(THEIRS);
  });

  test.each(EDITS)('%s: completed in the minutes the form was open: refused with and without status_was', async (_who, as_, base, code) => {
    put(S.one, done);
    for (const body of [{ report: 'staff' }, { summary: null }, { session_notes: 'staff' }, { session_summary: '' }, { report: null, status_was: 'booked' }, { summary: 'staff', status: 'booked' }]) {
      const res = await as_('put', `${base}/sessions/${S.one}`, body);
      expect([body, res.status, res.body.code]).toEqual([body, 409, body.status_was ? 'SESSION_CHANGED' : code]);
    }
    expect(texts()).toEqual(THEIRS);
  });

  test('a form that sends its unchanged texts back, or fills an empty one, or another field, is saved', async () => {
    put(S.one, { ...done, session_summary: null });
    expect((await admin('put', `/api/admin/sessions/${S.one}`, { summary: 'from Anu', report: REPORT, session_summary: 'added', price: 1400 })).status).toBe(200);
    expect(row(S.one)).toMatchObject({ session_summary: 'added', price: 1400, report: REPORT });
  });

  test('another change in between: the edit is worked out again on the new row', async () => {
    put(S.one, { report: 'message', updated_at: '2026-12-01T00:00:00+00:00' });
    const calls = meanwhile(() => put(S.one, { report: 'message\n\n--- Message to Operations ---\nadded ops', updated_at: '2026-12-01T09:00:00+00:00' }));
    const res = await admin('put', `/api/admin/sessions/${S.one}`, { summary: 'put right' });
    expect(calls()).toBe(2);
    expect(res.status).toBe(200);
    expect(row(S.one)).toMatchObject({ summary: 'put right', report: 'message\n\n--- Message to Operations ---\nadded ops' });
  });

  test('old notes without a report stay private when staff undo the completion, and staff do not overwrite them', async () => {
    put(S.one, { status: 'completed', session_notes: 'PRIV old', report: null });
    await admin('put', `/api/admin/sessions/${S.one}`, { status: 'booked', status_was: 'completed' });
    expect(row(S.one).session_notes).toBe(`PRIV old${SEP}`);
    expect(JSON.stringify((await admin('get', `/api/admin/sessions/${S.one}`)).body)).not.toMatch(/PRIV/);
    await admin('put', `/api/admin/sessions/${S.one}`, { session_notes: 'staff note' });
    expect(row(S.one).session_notes).toBe(`PRIV old${SEP}staff note`);
  });
});

describe('a session keeps its therapist while it holds what they wrote', () => {
  const MOVES = [
    ['edit', (to = BIJU) => admin('put', `/api/admin/sessions/${S.one}`, { psychologist_id: to })],
    ['finance edit', (to = BIJU) => finance('put', `/api/finance/sessions/${S.one}`, { psychologist_id: to })],
    ['transfer', (to = BIJU) => admin('post', `/api/admin/sessions/${S.one}/transfer`, { new_psychologist_id: to })],
  ];
  const HOLDS = [
    ['private notes', { summary_notes: 'PRIV' }], ['private notes of an undone completion', { session_notes: `PRIV${SEP}` }],
    ['private notes of an old completed session', { status: 'completed', session_notes: 'PRIV' }], ['an answer', { condition: 'low mood' }],
    ['a report', { report: 'x' }], ['a summary', { summary: 'x' }], ['the note to operations', { to_operation: 'x' }],
  ];
  test.each(MOVES.flatMap(([way, move]) => HOLDS.map(([what, patch]) => [way, what, move, patch])))('%s: a session with %s stays', async (_w, _h, move, patch) => {
    put(S.one, patch);
    const res = await move();
    expect([res.status, res.body.code]).toEqual([409, 'SESSION_HOLDS_THERAPIST_NOTES']);
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV|low mood/);
    expect(row(S.one).psychologist_id).toBe(ANU);
  });
  test.each(MOVES)('%s: an open session that holds none, with its booking note, moves', async (_w, move) => {
    put(S.one, { session_notes: 'a booking note', notes: 'x' });
    expect((await move()).status).toBe(200);
    expect(row(S.one).psychologist_id).toBe(BIJU);
  });
  test.each(MOVES)('%s: completed between the look and the save: it does not move', async (_w, move) => {
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    let first = true;
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation((name, args) => {
      if (first && /change_session|claim_therapist_time/.test(name)) { first = false; put(S.one, { summary_notes: 'PRIV', updated_at: '2026-12-01T09:00:00+00:00' }); }
      return rpc(name, args);
    });
    const res = await move();
    spy.mockRestore();
    expect(res.status).toBe(409);
    expect(row(S.one).psychologist_id).toBe(ANU);
  });
});

test('bookingGuard: a change of therapist is saved only on the session as it was looked at', async () => {
  const { supabaseAdmin } = require('../config/supabase');
  const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
  const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation((name, args) => { put(S.one, { summary_notes: 'PRIV', updated_at: '2026-12-01T09:00:00+00:00' }); return rpc(name, args); });
  const { changeSession } = require('../utils/bookingGuard');
  expect(await changeSession({ ...row(S.one) }, { psychologist_id: BIJU })).toMatchObject({ ok: false, reason: 'session_changed' });
  spy.mockRestore();
  expect(row(S.one).psychologist_id).toBe(ANU);
});

describe('the line between private notes and report', () => {
  test.each([['a completion', (text) => ROUTES[0][1](S.one, { summary_notes: text })],
    ['a therapist\'s edit', async (text) => { await ROUTES[0][1](S.one, {}); return anu('put', `/api/psychologists/sessions/${S.one}`, { session_notes: text }); }],
  ])('typed into private notes by %s, it does not hand them on as the report', async (_n, save) => {
    expect((await save(`PRIV a${SEP}PRIV b`)).status).toBe(200);
    expect(row(S.one).session_notes).toBe(`PRIV a\n\n- Report -\nPRIV b${SEP}for therapists`);
    put(S.one, { report: null }); // then the report comes from session_notes
    for (const answer of [await admin('get', `/api/admin/sessions/${S.one}`), await finance('get', '/api/finance/sessions/all?limit=50')]) expect(JSON.stringify(answer.body)).not.toMatch(/PRIV/);
  });
});

test('completed again: a part that stands only in the old text of session_notes stays', async () => {
  put(S.one, { report: 'corrected', session_notes: `PRIV${SEP}${REPORT}`, to_operation: null });
  expect((await ROUTES[0][1](S.one, { report: 'new message' })).status).toBe(200);
  const report = REPORT.replace('for therapists', 'new message');
  expect(row(S.one)).toMatchObject({ report, session_notes: `PRIV${SEP}${report}`, to_operation: 'call her', client_opening_statement: 'I am tired' });
});

describe('the sheet is written at once', () => {
  let soon;
  beforeEach(() => { soon = jest.spyOn(require('../services/therapistSheets'), 'writeSoon').mockImplementation(() => {}); });
  afterEach(() => soon.mockRestore());
  test.each(ROUTES)('after a completion by the %s, and after its undo', async (_who, complete) => {
    expect((await complete(S.one, FULL)).status).toBe(200);
    expect(soon.mock.calls).toEqual([[S.one]]);
    fake.table('audit_logs').push({ id: id(80), user_id: ADMIN, action: 'RECORD_CHANGED', resource: 'session', resource_id: S.one, timestamp: new Date().toISOString(), details: { field: 'status', from: 'booked', to: 'completed', undoable: true, via: 'complete', prev_completion_date: null } });
    expect((await admin('post', `/api/admin/sessions/${S.one}/revert`, { field: 'status', to: 'booked' })).body).toMatchObject({ success: true });
    expect(soon.mock.calls).toEqual([[S.one], [S.one]]);
  });
  test('not after a refused completion', async () => {
    put(S.one, { status: 'completed' });
    await ROUTES[0][1](S.one, FULL);
    expect(soon).not.toHaveBeenCalled();
  });
});

test('a session dated into a month that was paid out is still due', async () => {
  const paid = booked(S.two, { status: 'completed', completion_date: '2026-11-20', scheduled_date: '2026-11-20' });
  seed([booked(S.one, { scheduled_date: '2026-11-28' }), paid]);
  fake.table('doctor_commissions').push({ id: id(90), psychologist_id: ANU, is_active: true, doctor_commission_individual: 900, doctor_commission_first_session: 900, doctor_commission_followup: 900 });
  fake.table('payouts').push({ id: id(91), psychologist_id: ANU, status: 'completed', created_at: '2026-12-01T00:00:00Z' });
  fake.table('commission_history').push({ id: id(92), session_id: S.two, psychologist_id: ANU, payment_status: 'paid', payment_id: id(91), commission_amount: 900 });
  expect((await ROUTES[0][1](S.one, { completion_date: '2026-11-30' })).status).toBe(200);
  const { listPending } = require('../services/payouts');
  const due = await listPending({ from: '2026-11-01', to: '2026-11-30' });
  expect(JSON.stringify(due)).toContain(S.one);
  expect(JSON.stringify(due)).not.toContain(S.two);
});
