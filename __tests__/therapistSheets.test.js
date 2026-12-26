/**
 * Story 5.2, criteria 6 to 10 and 12: each completed session is one row of its therapist's Google
 * Sheet, whatever Google does. Google is support/fakeGoogleSheets.cjs, with its rows in memory; what
 * two programs do at the same moment is proved on Postgres (deploy/local-aws/sheetsProof.js).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockGoogle = require('./support/fakeGoogleSheets.cjs').fakeGoogle();
jest.mock('googleapis', () => mockGoogle.module);
jest.mock('../utils/googleTokenStore', () => ({ load: async () => ({ refresh_token: 'made-up' }), save: async () => true }));
const mockTasks = [];
jest.mock('../controllers/tasksController', () => ({ createTask: async (t) => { mockTasks.push(t); return t; } }));
jest.mock('../utils/people', () => ({ teamByName: async () => ({ id: 'ops-team' }) }));

const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');
const { COLUMNS, writeSession, writeSoon, writeWaitingSessions } = require('../services/therapistSheets');
const { todayIst, addDaysYmd } = require('../utils/istDate');

const id = (n) => `52000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ANU, BIJU, MEERA, USER] = [1, 2, 3, 4].map(id);
const S = { first: id(11), next: id(12), other: id(13) };
const ANSWERS = {
  client_status: 'New', condition: '=1+1', concern_duration: '3-6 months', therapy_trigger: 'made-up trigger', therapy_awareness: 'Somewhat aware',
  tried_therapy_before: 'No', therapy_hesitation: '+91 made-up', therapist_session_sequence: 'first',
  report: 'for therapists\n\n--- Message to Operations ---\nfor operations\n\n--- Client Opening Statement ---\nopening words\n\n--- Operation Attachments ---\n- [a.pdf]: /files/a.pdf',
  summary: 'client summary', session_notes: 'SECRET note\n\n--- Report ---\nfor therapists', summary_notes: 'SECRET summary notes',
};
const session = (sid, extra = {}) => ({
  id: sid, client_id: MEERA, psychologist_id: ANU, status: 'completed', scheduled_date: '2027-01-30', scheduled_time: '10:30:00', completion_date: '2027-02-01',
  session_type: 'individual', price: 1500, sheet_synced_at: null, updated_at: '2027-02-01T00:00:00Z', ...ANSWERS, ...extra,
});
const row = (sid) => fake.table('sessions').find((s) => s.id === sid);
const mark = (sid) => fake.table('session_sheet_rows').find((r) => r.session_id === sid);
/** What the trigger of 0070 does when the status, the date or the therapist changes. */
function change(sid, patch) {
  const s = row(sid);
  const sheet = s.sheet_synced_at ? fake.table('therapist_sheets').find((t) => t.psychologist_id === s.psychologist_id)?.spreadsheet_id : null;
  const at = new Date().toISOString();
  if (mark(sid)) Object.assign(mark(sid), { waiting: true, changed_at: at, spreadsheet_id: mark(sid).spreadsheet_id || sheet });
  else fake.table('session_sheet_rows').push({ session_id: sid, spreadsheet_id: sheet, waiting: true, changed_at: at });
  Object.assign(s, patch, { sheet_synced_at: null, updated_at: at });
}
const sheetOf = (t) => fake.table('therapist_sheets').find((x) => x.psychologist_id === t)?.spreadsheet_id;
const idsIn = (sheet, tab) => mockGoogle.rowsOf(sheet, tab).slice(2).map((r) => r[0]);
const everywhere = (sid) => [...mockGoogle.files.values()].flatMap((f) => [...(f.tabs || new Map())].flatMap(([t, { rows }]) => rows.filter((r) => r[0] === sid).map(() => t)));

function seed(sessions = [session(S.first)], more = {}) {
  fake.reset({
    users: [{ id: USER, email: 'meera@e2e.test' }],
    clients: [{ id: MEERA, user_id: USER, first_name: 'Meera', last_name: 'M', gender: 'female', age: 30, age_group: null, location: 'Kochi', partner_location: null }],
    psychologists: [{ id: ANU, first_name: 'Anu', last_name: 'A' }, { id: BIJU, first_name: 'Biju', last_name: 'B' }],
    doctor_commissions: [{ id: id(90), psychologist_id: ANU, is_active: true, doctor_commission_first_session: 900, doctor_commission_followup: 800, doctor_commission_individual: 900 }],
    sessions,
    ...more,
  });
}
let logs;
beforeEach(() => {
  process.env.SHEET_WRITING = 'on';
  mockGoogle.files.clear();
  mockGoogle.calls.length = 0;
  mockGoogle.calm();
  mockTasks.length = 0;
  logs = logger.capture();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  seed();
});
afterEach(() => { logs.restore(); console.log.mockRestore(); delete process.env.SHEET_WRITING; });
/** The turn of a writer that got no answer has run out. */
const turnOver = () => { fake.table('sheet_writer').forEach((w) => { w.until = new Date(0).toISOString(); }); };

describe('criterion 6: the row', () => {
  test('29 columns in production\'s order, the total row, and the payout koott-b calculates', async () => {
    expect(await writeSession(S.first)).toEqual({ ok: true, action: 'added', asked: true });
    const [header, total, line, ...more] = mockGoogle.rowsOf(sheetOf(ANU), '2027-02');
    expect(COLUMNS).toHaveLength(29);
    expect(header).toEqual(COLUMNS);
    expect(total).toEqual(['TOTAL', ...Array(24).fill(''), 'FORMULA:=SUM(Z3:Z)', 'FORMULA:=SUM(AA3:AA)', 'FORMULA:=SUM(AB3:AB)', '']);
    const payout = (await require('../services/financeMoney').loadSessionMoney([{ ...row(S.first) }])).therapist(row(S.first));
    expect(payout).toBe(900);
    expect(line).toEqual([
      S.first, '2027-01-30', '10:30', 'Meera M', 'meera@e2e.test', '30', 'Female', 'Kochi', '', '', '', 'individual', 'New', '=1+1',
      '3-6 months', 'made-up trigger', 'Somewhat aware', 'No', '+91 made-up', 'opening words', 'client summary', 'for therapists', 'for operations',
      'completed', '2027-02-01', 1500, 900, 600, 'First',
    ]);
    expect(more).toEqual([]);
    expect(mockGoogle.sheet(sheetOf(ANU)).tabs.get('2027-02').frozen).toBe(2);
    expect(mockGoogle.sheet(sheetOf(ANU)).name).toBe('Anu A — Sessions');
    expect(row(S.first).sheet_synced_at).toBeTruthy();
  });

  test('no rate is entered, nor Koott\'s part: both amounts stay empty (story 5.8)', async () => {
    fake.table('doctor_commissions').length = 0;
    await writeSession(S.first);
    expect(mockGoogle.rowsOf(sheetOf(ANU), '2027-02')[2].slice(25, 28)).toEqual([1500, '', '']);
  });

  test('private notes are in no cell', async () => {
    await writeSession(S.first);
    expect(JSON.stringify(mockGoogle.rowsOf(sheetOf(ANU), '2027-02'))).not.toMatch(/SECRET/);
  });

  test.each([
    ['a stored day', '2027-02-01', '2027-02'],
    ['1 am in India on 1 February, stored as a moment', '2027-01-31T19:30:00+00:00', '2027-02'],
    ['11:59 pm in India on 31 January', '2027-01-31T18:29:00+00:00', '2027-01'],
  ])('%s is in the tab of the day in India', async (_n, completion_date, tab) => {
    seed([session(S.first, { completion_date })]);
    await writeSession(S.first);
    expect(everywhere(S.first)).toEqual([tab]);
  });

  test('a text longer than a cell takes is cut, not refused for ever', async () => {
    seed([session(S.first, { summary: 'x'.repeat(60000) })]);
    expect((await writeSession(S.first)).ok).toBe(true);
    expect(mockGoogle.rowsOf(sheetOf(ANU), '2027-02')[2][20]).toHaveLength(50000);
  });
});

describe('criterion 7: one row', () => {
  test('written again, and with its answer lost: still one', async () => {
    await writeSession(S.first);
    change(S.first, {});
    await writeSession(S.first);
    expect(everywhere(S.first)).toEqual(['2027-02']);

    seed();
    mockGoogle.files.clear();
    mockGoogle.next('spreadsheets.batchUpdate', 'lost');
    expect(await writeSession(S.first)).toMatchObject({ ok: false, reason: 'google-no-answer' });
    expect(row(S.first).sheet_synced_at).toBeNull();
    // Google may still be writing: nobody writes until that turn is over.
    expect(await writeSession(S.first)).toMatchObject({ ok: false, reason: 'writer-busy' });
    turnOver();
    expect(await writeSession(S.first)).toMatchObject({ ok: true, action: 'updated' });
    expect(everywhere(S.first)).toEqual(['2027-02']);
  });

  test('a new spreadsheet whose answer was lost is found by its mark, not made twice', async () => {
    mockGoogle.next('files.create', 'lost', 2); // the folder, then the spreadsheet
    for (let i = 0; i < 3; i += 1) { await writeSession(S.first); turnOver(); }
    expect([...mockGoogle.files.values()].filter((f) => f.tabs)).toHaveLength(1);
    expect(everywhere(S.first)).toEqual(['2027-02']);
  });

  test('undone: the same row shows the present status; completed in another month: it moves', async () => {
    seed([session(S.first), session(S.next)]);
    await writeSession(S.first);
    await writeSession(S.next);
    change(S.first, { status: 'booked', completion_date: null });
    expect(await writeSession(S.first)).toMatchObject({ ok: true, action: 'updated' });
    const line = mockGoogle.rowsOf(sheetOf(ANU), '2027-02')[2];
    expect([line[0], line[23], line[24]]).toEqual([S.first, 'booked', '']);
    change(S.first, { status: 'completed', completion_date: '2027-03-02' });
    expect(await writeSession(S.first)).toMatchObject({ action: 'moved' });
    expect(idsIn(sheetOf(ANU), '2027-02')).toEqual([S.next]);
    expect(idsIn(sheetOf(ANU), '2027-03')).toEqual([S.first]);
  });

  test('undone before it was ever written: no row is made', async () => {
    seed([session(S.first, { status: 'booked', completion_date: null })], { session_sheet_rows: [{ session_id: S.first, spreadsheet_id: null, waiting: true, changed_at: '2027-02-01T00:00:00Z' }] });
    expect(await writeSession(S.first)).toEqual({ ok: true, action: 'nothing', asked: false });
    expect(mockGoogle.calls).toEqual([]);
    expect(mark(S.first).waiting).toBe(false);
  });

  test('a session that went to another therapist leaves the old sheet', async () => {
    await writeSession(S.first);
    const old = sheetOf(ANU);
    change(S.first, { psychologist_id: BIJU });
    await writeSession(S.first);
    expect(idsIn(old, '2027-02')).toEqual([]);
    expect(idsIn(sheetOf(BIJU), '2027-02')).toEqual([S.first]);
  });

  test('changed while it was being written: written again with what it holds now', async () => {
    const real = mockGoogle.module.google.sheets().spreadsheets.batchUpdate;
    const spy = jest.spyOn(mockGoogle.module.google.sheets().spreadsheets, 'batchUpdate').mockImplementationOnce(async (...a) => {
      const out = await real(...a);
      change(S.first, { status: 'booked', completion_date: null });
      return out;
    });
    await writeSession(S.first);
    spy.mockRestore();
    expect(mockGoogle.rowsOf(sheetOf(ANU), '2027-02')[2][23]).toBe('booked');
    expect(mark(S.first).waiting).toBe(false);
  });
});

describe('criterion 8: Google being down', () => {
  test.each([
    ['refuses', { status: 400 }, 'google-refused'],
    ['has no such login', { status: 401 }, 'google-login'],
    ['says too many requests', { status: 429 }, 'google-busy'],
    ['says a quota is used up', { status: 403, message: 'Quota exceeded for quota metric' }, 'google-busy'],
    ['breaks', { status: 503 }, 'google-no-answer'],
    ['does not answer', 'silent', 'google-no-answer'],
  ])('it %s: the session stays marked as not written, and staff are told how many and why', async (_n, how, reason) => {
    mockGoogle.next('spreadsheets.batchUpdate', how, 5);
    row(S.first).completion_date = todayIst();
    const out = await writeWaitingSessions({ pauseMs: 0 });
    expect(out).toMatchObject({ success: false, written: 0, waiting: 1, reasons: { [reason]: 1 } });
    expect(row(S.first).sheet_synced_at).toBeNull();
    expect(mockTasks).toHaveLength(1);
    expect(mockTasks[0].title).toBe('1 completed session is not in the therapists\' Google Sheets yet');
    expect(`${JSON.stringify(mockTasks)}${logs.text()}`).not.toMatch(/Meera|meera|made-up|Kochi|opening|client summary|SECRET|Anu/);
    mockGoogle.calm();
    turnOver();
    expect(await writeWaitingSessions({ pauseMs: 0 })).toMatchObject({ success: true, written: 1, waiting: 0 });
  });

  test('writeSoon answers at once and never throws', async () => {
    mockGoogle.next('files.list', { status: 500 });
    expect(writeSoon(S.first)).toBeUndefined();
    await new Promise((r) => { setTimeout(r, 50); });
    expect(row(S.first).sheet_synced_at).toBeNull();
  });

  test('the job: oldest first, 40 a run, 45 days back, only what is not written', async () => {
    const day = (n) => addDaysYmd(todayIst(), -n);
    const many = Array.from({ length: 43 }, (_, i) => session(id(100 + i), { completion_date: day(i) }));
    seed([...many, session(id(500), { completion_date: day(46) }), session(id(501), { completion_date: day(1), sheet_synced_at: '2026-01-01T00:00:00Z' })]);
    const out = await writeWaitingSessions({ pauseMs: 0 });
    expect(out).toMatchObject({ success: true, written: 40, waiting: 3 });
    expect(fake.rows('sessions').filter((s) => !s.sheet_synced_at).map((s) => s.id)).toEqual([id(100), id(101), id(102), id(500)]);
    expect(mockTasks).toEqual([]);
    expect(await writeWaitingSessions({ pauseMs: 0 })).toMatchObject({ written: 3, waiting: 0 });
    expect(await writeWaitingSessions({ pauseMs: 0 })).toEqual({ idle: true });
  });

  test('a pause between two sessions', async () => {
    seed([session(S.first, { completion_date: todayIst() }), session(S.next, { completion_date: todayIst() })]);
    const from = Date.now();
    await writeWaitingSessions({ pauseMs: 200 });
    expect(Date.now() - from).toBeGreaterThanOrEqual(199);
  });
});

describe('criterion 9: existing sheets', () => {
  test('the stored spreadsheet is used, its rows stay as they are, and missing columns go at its end', async () => {
    const old = [COLUMNS.slice(0, 28), ['TOTAL'], ['old-session', 'kept', 'as', 'it', 'is']];
    mockGoogle.addSpreadsheet({ id: 'stored', tabs: { Notes: [['my own notes']], '2027-02': old } });
    mockGoogle.sheet('stored').tabs.get('2027-02').columns = 28;
    fake.table('therapist_sheets').push({ psychologist_id: ANU, spreadsheet_id: 'stored' });
    fake.table('sessions').push(session(S.other, { psychologist_id: BIJU }));
    await writeSession(S.first);
    await writeSession(S.other);
    const rows = mockGoogle.rowsOf('stored', '2027-02');
    expect(rows[0]).toEqual(COLUMNS);
    expect(rows.slice(1, 3)).toEqual(old.slice(1));
    expect(rows[3][0]).toBe(S.first);
    expect(mockGoogle.rowsOf('stored', 'Notes')).toEqual([['my own notes']]);
    // The therapist without one gets one, and its id is stored.
    expect(sheetOf(BIJU)).toMatch(/^sheet-/);
    expect(idsIn(sheetOf(BIJU), '2027-02')).toEqual([S.other]);
    expect(fake.rows('therapist_sheets')).toHaveLength(2);
  });

  test('the last therapist\'s sheet cannot be opened: the new therapist\'s other sessions are written', async () => {
    seed([session(S.first, { psychologist_id: BIJU, completion_date: '2027-01-30' }), session(S.next, { psychologist_id: BIJU })], { session_sheet_rows: [{ session_id: S.first, spreadsheet_id: 'gone', waiting: true, changed_at: new Date().toISOString() }] });
    const out = await writeWaitingSessions({ pauseMs: 0 });
    expect(out).toMatchObject({ written: 1, waiting: 1, reasons: { 'last-sheet-not-opened': 1 } });
    expect(everywhere(S.next)).toHaveLength(1);
    expect(mockTasks[0].details).toMatch(/therapist who had the session before/);
  });

  test('forty rows that can never be written do not use up the next run', async () => {
    const never = Array.from({ length: 40 }, (_, i) => session(id(200 + i), { psychologist_id: null, completion_date: '2027-01-28' }));
    seed([...never, session(S.first)]);
    expect(await writeWaitingSessions({ pauseMs: 0 })).toMatchObject({ written: 0 });
    expect(await writeWaitingSessions({ pauseMs: 0 })).toMatchObject({ written: 1 });
    expect(everywhere(S.first)).toHaveLength(1);
  });

  test.each([404, 403])('a stored spreadsheet that cannot be opened (%s) is reported; no second one is made', async (status) => {
    fake.table('therapist_sheets').push({ psychologist_id: ANU, spreadsheet_id: 'gone' });
    seed([session(S.first, { completion_date: todayIst() }), session(S.next, { completion_date: todayIst() })], { therapist_sheets: [{ psychologist_id: ANU, spreadsheet_id: 'gone' }] });
    mockGoogle.next('spreadsheets.get', { status }, 9);
    expect(await writeWaitingSessions({ pauseMs: 0 })).toMatchObject({ success: false, waiting: 2, reasons: { 'sheet-not-opened': 2 } });
    expect(mockGoogle.calls).toEqual(['spreadsheets.get']); // the therapist's second session is not tried
    expect(mockGoogle.files.size).toBe(0);
    expect(mockTasks[0].details).toMatch(/spreadsheet cannot be opened .* \(2\)/);
    expect(sheetOf(ANU)).toBe('gone');
  });
});

describe('criterion 10: only one system writes', () => {
  test.each([undefined, '', 'off'])('SHEET_WRITING=%s: no call leaves, whoever asks', async (value) => {
    if (value === undefined) delete process.env.SHEET_WRITING; else process.env.SHEET_WRITING = value;
    row(S.first).completion_date = todayIst();
    writeSoon(S.first);
    expect(await writeSession(S.first)).toMatchObject({ ok: false, reason: 'off' });
    expect(await writeWaitingSessions()).toEqual({ idle: true });
    const door = require('../services/googleSheets');
    await expect(door.change('x', [])).rejects.toMatchObject({ reason: 'off' });
    await expect(door.makeSpreadsheet(ANU, 'x')).rejects.toMatchObject({ reason: 'off' });
    expect(mockGoogle.calls).toEqual([]);
  });

  test('the job needs LIVE_JOBS as well', () => {
    const { offReason } = require('../jobs/runner');
    const job = require('../jobs/registry').byName('therapist-sheets');
    process.env.LIVE_JOBS = 'off';
    expect(offReason(job)).toBe('live-jobs-off');
    process.env.LIVE_JOBS = 'on';
    expect(offReason(job)).toBeNull();
    process.env.SHEET_WRITING = 'off';
    expect(offReason(job)).toBe('switched-off');
    delete process.env.LIVE_JOBS;
  });

  test('a session production wrote already is not written again', async () => {
    seed([session(S.first, { sheet_synced_at: '2026-12-01T00:00:00Z' })]);
    expect(await writeSession(S.first)).toEqual({ ok: true, action: 'nothing', asked: false });
    expect(mockGoogle.calls).toEqual([]);
  });

  test('Google\'s libraries for files are used behind the one door only', () => {
    const { runtimeFiles, read } = require('./support/envTestKit.cjs');
    const users = runtimeFiles().filter((f) => /google\.(sheets|drive)\(/.test(read(f)));
    expect(users).toEqual(['services/googleSheets.js']);
  });
});

describe('criterion 12: connecting the company account', () => {
  test.each(['', 'https://www.googleapis.com/auth/calendar', 'openid  email'])('GOOGLE_SCOPES="%s": calendar and drive.file are always asked for', (scopes) => {
    process.env.GOOGLE_SCOPES = scopes;
    process.env.JWT_SECRET ||= 'made-up-secret-of-the-tests-0123456789';
    const url = new URL(require('../utils/googleOAuthClient').authUrl({ state: 'signed' }));
    delete process.env.GOOGLE_SCOPES;
    const asked = url.searchParams.get('scope').split(' ');
    expect(asked).toEqual(expect.arrayContaining(['calendar', 'calendar.events', 'drive.file'].map((s) => `https://www.googleapis.com/auth/${s}`)));
    expect(asked).toEqual(expect.arrayContaining(scopes.split(/\s+/).filter(Boolean)));
    expect(new Set(asked).size).toBe(asked.length);
  });
});
