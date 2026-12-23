/**
 * Story 5.3, criteria 3 and 4: the daily booking report. What is in the Excel file is read back from
 * the file itself. Made-up therapists; the mail server is a stand-in. That two programs send one report
 * between them is proved on Postgres too (deploy/local-aws/dailyToolsProof.js).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockEnv = { DAILY_REPORT_RECIPIENTS: ['ops@e2e.test'], DAILY_REPORT_ALERT_RECIPIENTS: ['alert@e2e.test'] };
jest.mock('../config/env', () => new Proxy(jest.requireActual('../config/env'), { get: (t, k) => (k in mockEnv ? mockEnv[k] : t[k]) }));
const mockSend = jest.fn();
jest.mock('../utils/emailService', () => ({ sendCustomEmail: (...a) => mockSend(...a) }));
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../utils/logger', () => mockLog);

const zlib = require('zlib');
const fake = require('./support/fakeSupabase.cjs');
const { sendDailyBookingReport, checkDailyBookingReport, gather, toExcel } = require('../services/dailyBookingReport');

const [TODAY, YESTERDAY] = ['2026-12-23', '2026-12-22'];
const names = [['Anu', 'Test'], ['Bina', 'Test'], ['Cyril', 'Test'], ['Dev', 'Test']];
const therapist = (n) => ({ id: `t${n}`, first_name: names[n][0], last_name: names[n][1] });
let n = 0;
const slot = (over) => { n += 1; return { id: `s${String(n).padStart(5, '0')}`, psychologist_id: `t${n % 4}`, client_id: 'c1', session_type: 'individual', status: 'booked', scheduled_date: TODAY, scheduled_time: `${String(9 + (n % 10)).padStart(2, '0')}:00:00`, package_id: null, duration_minutes: null, ...over }; };
const usual = () => [
  ...Array.from({ length: 14 }, (_, i) => slot({ status: ['booked', 'rescheduled'][i % 2] })),
  ...Array.from({ length: 8 }, () => slot({ scheduled_date: YESTERDAY, status: 'completed' })),
  slot({ scheduled_date: YESTERDAY, status: 'no_show' }), slot({ scheduled_date: YESTERDAY, status: 'cancelled' }),
  slot({ scheduled_date: YESTERDAY }), slot({ scheduled_date: YESTERDAY }),
];
const seed = (sessions = usual(), more = {}) => {
  fake.reset({ sessions, psychologists: [0, 1, 2, 3].map(therapist), packages: [], clients: [{ id: 'c1', first_name: 'Secretname', last_name: 'Client' }], daily_report_sends: [], ...more });
};

/** The rows of both tabs, read from the zip's own directory. */
function read(buffer) {
  const files = {};
  const end = buffer.lastIndexOf(Buffer.from('PK\u0005\u0006', 'latin1'));
  let at = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i += 1) {
    const [size, nameLength, local] = [buffer.readUInt32LE(at + 20), buffer.readUInt16LE(at + 28), buffer.readUInt32LE(at + 42)];
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    const from = local + 30 + buffer.readUInt16LE(local + 26);
    const raw = zlib.inflateRawSync(buffer.subarray(from, from + size));
    expect(zlib.crc32(raw)).toBe(buffer.readUInt32LE(at + 16));
    files[name] = raw.toString('utf8');
    at += 46 + nameLength;
  }
  const plain = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const tabs = [...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]+)"/g)].map((m, i) => ({
    name: plain(m[1]),
    rows: [...files[`xl/worksheets/sheet${i + 1}.xml`].matchAll(/<row r="(\d+)"[^>]*>(.*?)<\/row>/g)]
      .map((r) => [Number(r[1]), ...[...r[2].matchAll(/<t [^>]*>([^<]*)<\/t>/g)].map((c) => plain(c[1]))]),
  }));
  return { files, tabs };
}
const slotsOf = (tab) => tab.rows.filter((r) => /^\d\d:\d\d$|^Not recorded$/.test(r[1]));
const mails = () => mockSend.mock.calls.map(([m]) => [m.to[0], m.subject]);
const record = () => fake.rows('daily_report_sends')[0];
const REPORT = ['ops@e2e.test', `Koott daily report — ${TODAY} (IST)`];
const ALERT = ['alert@e2e.test', `Koott daily report FAILED — ${TODAY} (IST)`];

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-22T18:30:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'] }); // 00:00 in India
  jest.clearAllMocks();
  mockSend.mockReset().mockResolvedValue({ accepted: ['ops@e2e.test'], rejected: [] });
  Object.assign(mockEnv, { DAILY_REPORT_RECIPIENTS: ['ops@e2e.test'], DAILY_REPORT_ALERT_RECIPIENTS: ['alert@e2e.test'] });
  n = 0;
  seed();
});
afterEach(() => jest.useRealTimers());

describe('what is in it', () => {
  it('one email with two tabs, grouped by therapist, laid out as production\'s', async () => {
    expect(await sendDailyBookingReport()).toMatchObject({ success: true, sent: true });
    expect(mails()).toEqual([REPORT]);
    const [mail] = mockSend.mock.calls[0];
    expect(mail.attachments.map((a) => a.filename)).toEqual([`koott-daily-report-${TODAY}.xlsx`]);
    expect(mail.text).toContain(`Booked for ${TODAY}: 14 slots across 4 therapists.`);
    expect(mail.text).toContain(`Scheduled on ${YESTERDAY}: 12 slots across 4 therapists — 8 marked completed.`);
    const { tabs } = read(mail.attachments[0].content);
    expect(tabs.map((t) => t.name)).toEqual(['Daily bookings', "Yesterday's sessions"]);
    expect(tabs[0].rows.slice(0, 5)).toEqual([
      [2, 'Daily booked slots'], [3, `${TODAY} · All times IST`], [4, '14 bookings across 4 therapists'],
      [6, 'Anu Test', '3 booked slots'], [7, 'Time (IST)', 'Duration', 'Session type'],
    ]);
    expect(tabs[1].rows[2]).toEqual([4, '12 slots across 4 therapists — 8 marked completed, 2 not marked']);
    expect(tabs[1].rows[4]).toEqual([7, 'Time (IST)', 'Duration', 'Session type', 'Status']);
    expect(slotsOf(tabs[0])).toHaveLength(14);
    expect(slotsOf(tabs[1]).map((r) => r[4]).sort()).toEqual(['Cancelled', ...Array(8).fill('Completed'), 'No show', 'Not marked (booked)', 'Not marked (booked)']);
    expect(tabs[0].rows.filter((r) => r[2]?.includes('booked slot')).map((r) => r[1])).toEqual(['Anu Test', 'Bina Test', 'Cyril Test', 'Dev Test']);
  });

  it('no client name, and cancelled ones and free assessments are not among today\'s', async () => {
    seed([slot({}), slot({ status: 'cancelled' }), slot({ session_type: 'free_assessment' })]);
    const { files, tabs } = read(toExcel(await gather(TODAY)));
    expect(slotsOf(tabs[0])).toHaveLength(1);
    expect(tabs[1].rows.map((r) => r[1])).toContain('No slots were scheduled on this date.');
    expect(Object.values(files).join()).not.toMatch(/Secretname|c1/);
    expect(fake.log.map((q) => q.table)).not.toContain('clients');
  });

  it('lengths come from the booking, a therapist who is not matched is listed, a missing time says so', async () => {
    seed([
      slot({ psychologist_id: 't0', duration_minutes: 80, scheduled_time: '10:00:00' }), slot({ psychologist_id: 't0', session_type: 'couple', scheduled_time: '12:00:00' }),
      slot({ psychologist_id: 't0', package_id: 'p', scheduled_time: '14:00:00' }), slot({ psychologist_id: null, scheduled_time: null }), slot({ psychologist_id: 'gone', scheduled_time: '09:00:00' }),
    ], { packages: [{ id: 'p', package_type: 'psychiatry_15' }] });
    const { tabs } = read(toExcel(await gather(TODAY)));
    expect(tabs[0].rows.slice(3)).toEqual([
      [6, 'Anu Test', '3 booked slots'], [7, 'Time (IST)', 'Duration', 'Session type'],
      [8, '10:00', '1 hr 20 min', 'Individual'], [9, '12:00', '1 hr 20 min', 'Couple'], [10, '14:00', '15 min', 'Individual'],
      [12, 'Unassigned (therapist not matched)', '2 booked slots'], [13, 'Time (IST)', 'Duration', 'Session type'],
      [14, 'Not recorded', '50 min', 'Individual'], [15, '09:00', '50 min', 'Individual'],
      [17, 'Source: Koott live booking records'],
    ]);
  });

  it('2,300 sessions in a day are all there', async () => {
    seed(Array.from({ length: 2300 }, () => slot({})));
    const { tabs } = read(toExcel(await gather(TODAY)));
    expect(slotsOf(tabs[0])).toHaveLength(2300);
  });

  it('a name cannot break the file or act as a formula', async () => {
    seed([slot({ psychologist_id: 't0' })]);
    fake.table('psychologists')[0].first_name = '=1+1 <b>&"\u0007';
    const { files, tabs } = read(toExcel(await gather(TODAY)));
    expect(tabs[0].rows[3][1]).toBe('=1+1 <b>&" Test');
    expect(files['xl/worksheets/sheet1.xml']).not.toMatch(/<f>|\u0007/);
  });
});

describe('sent once, or someone is told', () => {
  it('run again, or by a second program at the same moment: one report', async () => {
    const both = await Promise.all([sendDailyBookingReport(), sendDailyBookingReport()]);
    expect(both.filter((r) => r.sent)).toHaveLength(1);
    expect(await sendDailyBookingReport()).toMatchObject({ success: true, sent: false, reason: 'already-sent' });
    expect(mails()).toEqual([REPORT]);
    expect(record()).toMatchObject({ report_date: TODAY, sent_at: expect.any(String) });
  });

  it('the mail server refuses: an alert, and the next start sends it', async () => {
    mockSend.mockRejectedValueOnce(Object.assign(new Error('550 no such user someone@e2e.test'), { notSent: true }));
    expect(await sendDailyBookingReport()).toMatchObject({ success: false, reason: 'not-sent' });
    expect(mails()).toEqual([REPORT, ALERT]);
    expect(mockSend.mock.calls[1][0].text).toContain('--run daily-booking-report');
    expect(mockSend.mock.calls[1][0].text).not.toContain('someone@');
    expect(await sendDailyBookingReport()).toMatchObject({ sent: true });
    expect(mails()).toEqual([REPORT, ALERT, REPORT]);
  });

  it('no clear answer: an alert once, and never a second report', async () => {
    mockSend.mockRejectedValueOnce(Object.assign(new Error('connection lost'), { notSent: false }));
    expect(await sendDailyBookingReport()).toMatchObject({ success: false, reason: 'unclear' });
    jest.setSystemTime(Date.now() + 3600000);
    expect(await sendDailyBookingReport()).toMatchObject({ sent: false, reason: 'unclear' });
    expect(mails()).toEqual([REPORT, ALERT]);
    expect(mockSend.mock.calls[1][0].text).toContain('may have arrived');
  });

  it('a program that stopped while making it: taken over after 10 minutes; while sending: told once', async () => {
    const claimed = (over) => seed(usual(), { daily_report_sends: [{ report_date: TODAY, claimed_by: 'other', claimed_at: new Date().toISOString(), sending_at: null, sent_at: null, failed_at: null, ...over }] });
    claimed();
    expect(await sendDailyBookingReport()).toMatchObject({ sent: false, reason: 'in-progress' });
    jest.setSystemTime(Date.now() + 11 * 60000);
    expect(await sendDailyBookingReport()).toMatchObject({ sent: true });
    expect(mails()).toEqual([REPORT]);
    mockSend.mockClear();
    claimed({ sending_at: new Date().toISOString() });
    jest.setSystemTime(Date.now() + 11 * 60000);
    await sendDailyBookingReport();
    await sendDailyBookingReport();
    expect(mails()).toEqual([ALERT]);
  });

  it('looked after every 10 minutes: cut off or never begun is sent or told; sent, failed or still running is left alone', async () => {
    const at = (over) => { mockSend.mockClear(); seed(usual(), { daily_report_sends: over ? [{ report_date: TODAY, claimed_by: 'other', claimed_at: new Date().toISOString(), sending_at: null, sent_at: null, failed_at: null, ...over }] : [] }); };
    const now = () => new Date().toISOString();
    at({}); // stopped a second ago, and the worker is back
    expect(await sendDailyBookingReport()).toMatchObject({ reason: 'in-progress' });
    expect(await checkDailyBookingReport()).toMatchObject({ reason: 'nothing-to-do' });
    jest.setSystemTime(Date.now() + 11 * 60000);
    expect(await checkDailyBookingReport()).toMatchObject({ sent: true });
    expect(await checkDailyBookingReport()).toMatchObject({ reason: 'nothing-to-do' });
    expect(mails()).toEqual([REPORT]);
    at({ sending_at: now() });
    jest.setSystemTime(Date.now() + 11 * 60000);
    await checkDailyBookingReport();
    await checkDailyBookingReport();
    expect(mails()).toEqual([ALERT]);
    at(null);
    expect(await checkDailyBookingReport()).toMatchObject({ sent: true });
    at({ failed_at: now() });
    jest.setSystemTime(Date.now() + 11 * 60000);
    expect(await checkDailyBookingReport()).toMatchObject({ reason: 'nothing-to-do' });
    expect(mails()).toEqual([]);
    mockEnv.DAILY_REPORT_RECIPIENTS = [];
    expect(await checkDailyBookingReport()).toMatchObject({ reason: 'no-recipients' });
  });

  it('the bookings cannot be read: no half report, an alert', async () => {
    fake.failNext('packages', 'select', { code: '57014', message: 'timeout' });
    fake.table('sessions')[0].package_id = 'p';
    expect(await sendDailyBookingReport()).toMatchObject({ success: false });
    expect(mails()).toEqual([ALERT]);
  });

  it('one address of several refused: sent, and someone is told', async () => {
    mockSend.mockResolvedValueOnce({ accepted: ['ops@e2e.test'], rejected: ['x@e2e.test'] });
    expect(await sendDailyBookingReport()).toMatchObject({ success: true, sent: true, refused: 1 });
    expect(mails()).toEqual([REPORT, ALERT]);
  });

  it.each([undefined, []])('no address set (%p): the job says so and does not fail', async (none) => {
    mockEnv.DAILY_REPORT_RECIPIENTS = none;
    expect(await sendDailyBookingReport()).toEqual({ success: true, sent: false, reason: 'no-recipients' });
    expect(mockSend).not.toHaveBeenCalled();
    expect(fake.rows('daily_report_sends')).toEqual([]);
    expect(mockLog.info.mock.calls[0][1]).toContain('DAILY_REPORT_RECIPIENTS is empty');
  });

  it('no alert address, or an alert that fails too: the log says it, nothing is thrown', async () => {
    mockEnv.DAILY_REPORT_ALERT_RECIPIENTS = undefined;
    mockSend.mockRejectedValue(Object.assign(new Error('down'), { notSent: true }));
    expect((await sendDailyBookingReport()).success).toBe(false);
    mockEnv.DAILY_REPORT_ALERT_RECIPIENTS = ['alert@e2e.test'];
    expect((await sendDailyBookingReport()).success).toBe(false);
    expect(mockLog.error.mock.calls.map(([f]) => f.event)).toEqual(['daily-report.failed', 'daily-report.nobody-told', 'daily-report.failed', 'daily-report.alert-not-sent']);
  });

  it('no address is written in the code', () => {
    const src = require('fs').readFileSync(require.resolve('../services/dailyBookingReport'), 'utf8');
    expect(src).not.toMatch(/[\w.]+@[\w-]+\.\w/);
  });
});
