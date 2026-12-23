/**
 * Story 5.1, criteria 1, 4, 6 and 7: a finished assessment is checked, stored once, and reported to
 * staff only by the worker job; nothing written anywhere holds the client's details or answers.
 *
 * The real server.js, service, PDFs and emailService on the in-memory fake Supabase, with a stand-in
 * mail transport. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(60000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const written = [];
const realWrites = {};
const STAFF = 'staff.one@example.test';
const STAFF2 = 'staff.two@example.test';
const RELAY = 'relay-secret-for-tests-only-51';
let srv; let service; let reports; let emailService; let sent; let mailError; let refuses; let saidAtStart;

beforeAll(async () => {
  ['stdout', 'stderr'].forEach((s) => {
    realWrites[s] = process[s].write;
    process[s].write = (chunk, ...rest) => { written.push(String(chunk)); return realWrites[s].call(process[s], chunk, ...rest); };
  });
  ['log', 'info', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(console, m).mockImplementation((...a) => written.push(require('util').inspect(a, { depth: 9 }))));
  const logger = require('../utils/logger');
  ['info', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(logger, m).mockImplementation((...a) => written.push(require('util').inspect(a, { depth: 9 }))));
  srv = await listen(loadServer(require, { ASSESSMENT_REPORT_EMAIL: `${STAFF}, ${STAFF2}`, CONTACT_RELAY_SECRET: RELAY, ERROR_TRACKING: 'on' }, { runListenCallback: true }));
  saidAtStart = written.join('\n');
  service = require('../services/assessmentReportService');
  reports = require('../utils/assessments/reports');
  emailService = require('../utils/emailService');
});
afterAll(async () => { await close(srv); ['stdout', 'stderr'].forEach((s) => { process[s].write = realWrites[s]; }); });
beforeEach(() => {
  fake.reset({});
  sent = [];
  mailError = null;
  refuses = [];
  Object.assign(process.env, { ASSESSMENT_REPORT_EMAIL: `${STAFF}, ${STAFF2}`, LIVE_JOBS: 'on', EMAILS_OFF: 'false' });
  emailService.transporter = transport();
});
afterEach(() => { codes.push(...seenCodes()); });

/** As nodemailer: an error when every address is refused, else who was accepted and who was not. */
const transport = () => ({
  sendMail: async (m) => {
    if (mailError) throw mailError;
    const to = m.to.split(', ');
    const accepted = to.filter((a) => !refuses.includes(a));
    if (!accepted.length) throw Object.assign(new Error(`all refused: ${to}`), { code: 'EENVELOPE', rejected: to });
    sent.push(m);
    return { accepted, rejected: to.filter((a) => refuses.includes(a)) };
  },
});
const codes = [];
const seenCodes = () => fake.rows('assessment_submissions').map((r) => r.couple_code).filter(Boolean);

const CLIENT = { name: 'Zephyrine <b>O\'Quillmark</b>', email: 'zephyrine.q@example.test', phone: '+91 91234 56780' };
const WORD = 'quokkaberry';
const scale = (n, v) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, v]));
const written30 = () => Array.from({ length: 10 }, (_, d) => [0, 1, 2].map((q) => `${WORD} ${d}.${q}`));
let keys = 0;
const newKey = () => `00000000-0000-4000-8000-${String(keys += 1).padStart(12, '0')}`;
const ANSWERS = { 'big-five': () => scale(44, 5), 'dass-21': () => scale(21, 3), 'kalyana-raman': written30 };
const form = (slug = 'dass-21', over = {}) => ({
  request_key: newKey(), ...CLIENT, dob: '1987-02-11', sex: 'Female', consent: { agreed: true, agreedAt: '2026-12-22T10:00:00.000Z' },
  answers: ANSWERS[slug](), ...(slug === 'kalyana-raman' ? { partner: 'A' } : {}), ...over,
});
let visitors = 0;
const post = (slug, body, visitor = `203.0.113.${visitors += 1}`) => request(srv).post(`/api/assessment-reports/${slug}`)
  .set('X-Forwarded-For', visitor).set('Content-Type', 'application/json').send(body);
const stored = () => fake.rows('assessment_submissions');
const table = () => require('../config/supabase').supabaseAdmin.from('assessment_submissions');
const makeDue = () => table().update({ email_due_at: '2020-01-01T00:00:00.000Z' }).not('email_due_at', 'is', null);

describe('what is accepted', () => {
  it.each(Object.keys(ANSWERS))('%s: stored as production stores it, and the answer promises the client no copy', async (slug) => {
    const res = await post(slug, form(slug));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ success: true, message: 'Your responses have been received. Your psychologist will go through them with you.', data: { received: true } });
    const [row] = stored();
    expect(row).toMatchObject({
      assessment: { 'big-five': 'big_five', 'dass-21': 'dass21', 'kalyana-raman': 'kalyana_raman' }[slug],
      name: CLIENT.name, email: CLIENT.email, dob: '11 February 1987', emailed_at: null,
      consent: { agreed: true, choiceSection: { 'big-five': 6, 'dass-21': 7, 'kalyana-raman': 8 }[slug], agreedAt: '2026-12-22T10:00:00.000Z', anonymisedUse: 'decline' },
    });
    if (slug === 'kalyana-raman') expect(row).toMatchObject({ partner: 'A', scores: null, couple_code: expect.stringMatching(/^[A-HJ-NP-Z2-9]{6}$/) });
    else expect(row.scores.length).toBe(slug === 'big-five' ? 5 : 3);
    expect(sent).toEqual([]); // the job sends, not the request
  });

  it.each([
    ['no name', { name: ' ' }, 'name'], ['a name over 120', { name: 'x'.repeat(121) }, 'name'], ['a name of two lines', { name: 'a\nBcc: b' }, 'name'],
    ['a name that is not text', { name: { a: 1 } }, 'name'], ['half a letter', { name: 'a\ud800' }, 'name'],
    ['a bad email', { email: 'a@b' }, 'email'], ['nine digits', { phone: '123456789' }, 'phone'], ['a phone over 40', { phone: '9'.repeat(41) }, 'phone'], ['an email over 120', { email: `${'a'.repeat(110)}@example.test` }, 'email'],
    ['the hidden character U+0085', { name: 'a\u0085b' }, 'name'], ['the hidden character U+009F', { name: 'a\u009fb' }, 'name'], ['words as a phone', { phone: 'call 9876543210' }, 'phone'],
    ['31 February', { dob: '1990-02-31' }, 'dob'], ['tomorrow', { dob: '2999-01-01' }, 'dob'], ['1899', { dob: '1899-12-31' }, 'dob'],
    ['another sex', { sex: 'female' }, 'sex'], ['no consent', { consent: undefined }, 'consent'], ['consent as text', { consent: { agreed: 'true', agreedAt: '2026-12-22T10:00:00Z' } }, 'consent'],
    ['no key', { request_key: undefined }, 'request_key'], ['words in the key', { request_key: 'zephyrine-quillmark' }, 'request_key'],
    ['an unknown field', { coupleCode: 'ABCDEF' }, 'form'], ['a partner here', { partner: 'A' }, 'form'],
    ['no answers', { answers: null }, 'answers'], ['a question that is not there', { answers: { ...scale(21, 1), 22: 1 } }, 'answers'],
    ...[null, '', '2', 2.5, -1, 4, true, undefined, [1]].map((v) => [`the answer ${JSON.stringify(v)}`, { answers: { ...scale(21, 1), 7: v } }, 'answers.7']),
  ])('refuses %s', async (_, over, field) => {
    const res = await post('dass-21', JSON.stringify(form('dass-21', over)));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'VALIDATION_FAILED', message: 'Please check your details and answers.' });
    expect(Object.keys(res.body.errors)).toEqual([field]);
    expect(stored()).toEqual([]);
  });

  it.each([
    ['nine areas', (a) => a.slice(1), 'answers'], ['two answers in an area', (a) => [a[0].slice(1), ...a.slice(1)], 'answers'],
    ['a blank answer', (a) => [[' ', 'b', 'c'], ...a.slice(1)], 'answers.0.0'], ['a number', (a) => [['a', 5, 'c'], ...a.slice(1)], 'answers.0.1'],
    ['5,001 characters', (a) => [['a', 'b', 'x'.repeat(5001)], ...a.slice(1)], 'answers.0.2'],
    ['101 lines', (a) => [['a', 'b', 'x\n'.repeat(100)], ...a.slice(1)], 'answers.0.2'],
    ['a NUL', (a) => [['a', 'b', 'x\u0000'], ...a.slice(1)], 'answers.0.2'], ['U+0080', (a) => [['a', 'b', 'x\u0080'], ...a.slice(1)], 'answers.0.2'],
  ])('Kalyana Raman refuses %s', async (_, change, field) => {
    const res = await post('kalyana-raman', form('kalyana-raman', { answers: change(written30()) }));
    expect([res.status, Object.keys(res.body.errors)]).toEqual([400, [field]]);
  });

  it('Kalyana Raman needs a partner, and keeps line breaks and Malayalam as typed', async () => {
    expect((await post('kalyana-raman', form('kalyana-raman', { partner: 'C' }))).body.errors).toEqual({ partner: 'Please choose Partner A or Partner B.' });
    const answers = written30();
    answers[3][1] = ' വിവാഹം\nand a second line ';
    expect((await post('kalyana-raman', form('kalyana-raman', { answers }))).status).toBe(200);
    expect(stored()[0].answers).toEqual(answers);
  });

  it('refuses a large body, broken JSON and another type, saying nothing of what was sent', async () => {
    const big = await post('dass-21', form('dass-21', { name: WORD.repeat(3000) }));
    expect([big.status, big.body.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    const kr = await post('kalyana-raman', form('kalyana-raman', { name: 'x'.repeat(600 * 1024) }));
    expect([kr.status, kr.body.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    const broken = await post('dass-21', `{"name":"${WORD}", ${WORD}`);
    expect([broken.status, broken.body.code]).toEqual([400, 'BAD_REQUEST']);
    const text = await post('dass-21', 'x').set('Content-Type', 'text/plain');
    expect([text.status, text.body.code]).toEqual([415, 'UNSUPPORTED_MEDIA_TYPE']);
    expect(JSON.stringify([big.body, kr.body, broken.body, text.body])).not.toContain(WORD);
  });

  it('counts the visitor, not koott-f\'s server, when koott-f passes a request on with its secret', async () => {
    const relayed = (visitor) => request(srv).post('/api/assessment-reports/dass-21').send({})
      .set({ 'X-Forwarded-For': `${visitor}, 10.20.0.5`, 'x-koott-relay': RELAY });
    for (let i = 0; i < 20; i += 1) expect((await relayed('198.51.100.21')).status).toBe(400);
    expect((await relayed('198.51.100.21')).status).toBe(429);
    expect((await relayed('198.51.100.22')).status).toBe(400);
  });

  it('counts a request before reading its body: past the limit, a body it cannot read is 429 too', async () => {
    const from = '198.51.100.23';
    for (let i = 0; i < 20; i += 1) expect((await post('dass-21', '{', from)).body.code).toBe('BAD_REQUEST');
    expect((await post('dass-21', '{', from)).status).toBe(429);
    expect((await post('dass-21', form('dass-21', { name: 'x'.repeat(20000) }), from)).status).toBe(429);
  });

  it('20 requests an hour from one visitor over the three pages, then 429', async () => {
    const from = '198.51.100.7';
    for (let i = 0; i < 20; i += 1) expect((await post(Object.keys(ANSWERS)[i % 3], {}, from)).status).toBe(400);
    const res = await post('big-five', form('big-five'), from);
    expect([res.status, res.body.code]).toEqual([429, 'RATE_LIMITED']);
    expect((await post('big-five', form('big-five'))).status).toBe(200);
  });
});

it('the route\'s last error handler passes on an error without its text', () => {
  const last = require('../routes/assessmentReports').stack.at(-1).handle;
  const next = jest.fn();
  last(Object.assign(new TypeError(`cannot read ${WORD} of ${CLIENT.name}`), { body: WORD, cause: new Error(WORD) }), {}, { headersSent: false }, next);
  const [passed] = next.mock.calls[0];
  expect([passed.name, passed.message]).toEqual(['TypeError', 'assessment submission failed']);
  expect(require('util').inspect(passed, { showHidden: true, depth: 5 })).not.toContain(WORD);
});

describe('one submission per attempt', () => {
  it('a second tap or a retry gets the same answer and adds nothing', async () => {
    const body = form('kalyana-raman');
    const all = await Promise.all([1, 2, 3].map(() => post('kalyana-raman', body)));
    // The page stamps its consent anew on a retry.
    const later = await post('kalyana-raman', { ...body, consent: { agreed: true, agreedAt: '2026-12-22T10:05:00.000Z' } });
    expect([...all, later].map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(later.body).toEqual(all[0].body);
    expect(stored()).toHaveLength(1);
  });

  it('the same key with other answers is 409, and the first answers stay', async () => {
    const body = form();
    await post('dass-21', body);
    const res = await post('dass-21', { ...body, answers: scale(21, 0) });
    expect([res.status, res.body.code]).toEqual([409, 'ALREADY_SUBMITTED']);
    expect(stored().map((r) => r.answers)).toEqual([scale(21, 3)]);
  });

  it('503 when it could not be stored, and the same key works after that', async () => {
    const body = form();
    fake.failNext('assessment_submissions', 'insert', { code: '23514', message: 'refused', details: `Failing row contains (${CLIENT.name}, ${WORD})` });
    const res = await post('dass-21', body);
    expect([res.status, res.body.code]).toEqual([503, 'NOT_SAVED']);
    expect(stored()).toEqual([]);
    expect((await post('dass-21', body)).status).toBe(200);
  });
});

describe('the report to staff', () => {
  it('goes once, to ASSESSMENT_REPORT_EMAIL only, with production\'s subjects and files', async () => {
    await post('big-five', form('big-five'));
    await post('dass-21', form('dass-21'));
    await post('kalyana-raman', form('kalyana-raman', { name: 'Test Person' }));
    expect(await service.sendWaitingReports()).toEqual({ success: true, sent: 3, missed: 0 });
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
    expect(sent.map((m) => m.subject)).toEqual([
      `Big Five (BFI-44) report - ${CLIENT.name}`, `DASS-21 report - ${CLIENT.name}`, 'Kalyana Raman - Partner A responses - Test Person',
    ]);
    expect(sent[2].attachments.map((a) => a.filename)).toEqual([
      'Kalyana-Raman-Partner-A-Test-Person.pdf', 'Kalyana-Raman-Partner-A-themes-worksheet.pdf', 'Kalyana-Raman-couple-comparison-Partner-A.pdf',
    ]);
    sent.forEach((m, i) => {
      expect(m.to).toBe(`${STAFF}, staff.two@example.test`);
      expect([m.cc, m.bcc]).toEqual([undefined, undefined]);
      expect(JSON.stringify([m.to, m.replyTo, m.headers, m.html])).not.toContain(CLIENT.email);
      expect(m.headers['Message-ID']).toBe(`<assessment-${stored()[i].id}@koott.com>`);
      m.attachments.forEach((a) => expect(a.content.subarray(0, 5).toString()).toBe('%PDF-'));
    });
    expect(sent[0].html).toContain('Zephyrine &lt;b&gt;O');
    expect(sent[0].html).not.toContain('<b>O');
    stored().forEach((r) => expect(r).toMatchObject({ emailed_at: expect.any(String), email_due_at: null, email_error: null }));
  });

  it('a mail or PDF that fails is tried again, later each time, until it goes', async () => {
    await post('dass-21', form());
    mailError = Object.assign(new Error(`550 ${CLIENT.email} ${WORD}`), { code: 'EENVELOPE', response: CLIENT.name });
    expect(await service.sendWaitingReports()).toEqual({ success: false, sent: 0, missed: 1 });
    expect(stored()[0]).toMatchObject({ email_attempts: 1, email_error: 'email-failed', emailed_at: null });
    expect(await service.sendWaitingReports()).toEqual({ idle: true }); // not before its time
    mailError = null;
    await makeDue();
    const build = jest.spyOn(reports, 'buildDass21Report').mockImplementation(async ({ participant }) => { throw new Error(`cannot draw ${participant.name}`); });
    await service.sendWaitingReports();
    build.mockRestore();
    expect(stored()[0]).toMatchObject({ email_attempts: 2, email_error: 'pdf-failed' });
    await makeDue();
    await service.sendWaitingReports();
    expect(sent).toHaveLength(1);
    expect([1, 2, 5, 8, 9, 500].map((n) => service.waitAfter(n) / 60000)).toEqual([2, 4, 32, 256, 360, 360]);
  });

  it('a worksheet that never works holds the report back for three tries, not for ever', async () => {
    await post('kalyana-raman', form('kalyana-raman'));
    const broken = jest.spyOn(reports, 'buildKalyanaComparisonSheet').mockRejectedValue(new Error(WORD));
    for (let i = 0; i < 3; i += 1) { await service.sendWaitingReports(); await makeDue(); }
    expect(sent).toEqual([]);
    await service.sendWaitingReports();
    broken.mockRestore();
    expect(sent.map((m) => m.attachments.length)).toEqual([1]);
    expect(sent[0].html).toContain('The report is attached as a PDF.');
  });

  it('a crash after sending: not sent again at once, then one more copy with the same Message-ID', async () => {
    await post('dass-21', form());
    const { sendMail } = emailService.transporter;
    let died;
    const crashed = new Promise((r) => { died = r; });
    emailService.transporter.sendMail = async (m) => { await sendMail(m); died(); return new Promise(() => {}); };
    service.sendWaitingReports(); // never comes back
    await crashed;
    emailService.transporter.sendMail = sendMail;
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
    await makeDue();
    await service.sendWaitingReports();
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
    expect(sent).toHaveLength(2);
    expect(sent[0].headers['Message-ID']).toBe(sent[1].headers['Message-ID']);
  });

  it('one address refused: only that one is written to again, and the row is done when it has it', async () => {
    await post('dass-21', form());
    refuses = [STAFF2];
    expect(await service.sendWaitingReports()).toEqual({ success: false, sent: 0, missed: 1 });
    expect(sent.map((m) => m.to)).toEqual([`${STAFF}, ${STAFF2}`]);
    expect(stored()[0]).toMatchObject({ emailed_at: null, email_due_at: expect.any(String), email_error: 'recipient-refused' });
    expect(stored()[0].email_sent_to).toHaveLength(1);
    expect(JSON.stringify(stored()[0].email_sent_to)).not.toContain('@');
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
    expect(written.join('\n')).toMatch(/assessment-reports\.recipient-refused[\s\S]*1-of-2/);

    await makeDue(); // still refused: the only address left, so nobody is written to twice
    expect(await service.sendWaitingReports()).toEqual({ success: false, sent: 0, missed: 1 });
    expect(sent).toHaveLength(1);
    expect(stored()[0].email_error).toBe('recipient-refused'); // the reason that names the setting stays

    refuses = [];
    await makeDue();
    expect(await service.sendWaitingReports()).toEqual({ success: true, sent: 1, missed: 0 });
    expect(sent.map((m) => m.to)).toEqual([`${STAFF}, ${STAFF2}`, STAFF2]);
    expect(stored()[0]).toMatchObject({ emailed_at: expect.any(String), email_due_at: null, email_error: null });
    await makeDue();
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
  });

  it('addresses in mixed case in the setting get the report, once, however the mail server writes them', async () => {
    process.env.ASSESSMENT_REPORT_EMAIL = 'Staff.One@Example.TEST, STAFF.TWO@example.test';
    expect(service.reportSetup()).toBeNull();
    emailService.transporter = { sendMail: async (m) => { sent.push(m); return { accepted: m.to.split(', ').map((a) => a.toUpperCase()), rejected: [] }; } };
    await post('dass-21', form());
    expect(await service.sendWaitingReports()).toEqual({ success: true, sent: 1, missed: 0 });
    expect(sent.map((m) => m.to)).toEqual([`${STAFF}, ${STAFF2}`]);
    expect(stored()[0]).toMatchObject({ emailed_at: expect.any(String), email_due_at: null, email_error: null });
  });

  it('every address refused at the first try is a refusal too, and a mail server that is away is not', async () => {
    await post('dass-21', form());
    refuses = [STAFF, STAFF2];
    await service.sendWaitingReports();
    expect(stored()[0]).toMatchObject({ email_error: 'recipient-refused', email_sent_to: [] });
    mailError = Object.assign(new Error('away'), { code: 'ECONNECTION' });
    await makeDue();
    await service.sendWaitingReports();
    expect(stored()[0].email_error).toBe('email-failed');
  });

  it.each([
    ['no list', () => undefined], ['no accepted', () => ({ messageId: 'x' })], ['an empty one', () => ({ accepted: [], rejected: [] })], ['objects', (to) => ({ accepted: to.map((address) => ({ address })) })],
  ])('a sender that names nobody as accepted (%s): one copy, never another, and it is reported', async (_, answer) => {
    emailService.transporter = { sendMail: async (m) => { sent.push(m); return answer(m.to.split(', ')); } };
    const from = written.length;
    await post('dass-21', form());
    expect(await service.sendWaitingReports()).toEqual({ success: false, sent: 0, missed: 1 });
    for (let i = 0; i < 3; i += 1) { await makeDue(); expect(await service.sendWaitingReports()).toEqual({ idle: true }); }
    expect(sent).toHaveLength(1);
    expect(stored()[0]).toMatchObject({ emailed_at: null, email_due_at: null, email_error: 'not-confirmed' });
    expect(written.slice(from).join('\n')).toMatch(/assessment-reports\.not-confirmed[\s\S]*2-of-2/);
  });

  it('a refused address taken out of the setting: nobody is owed, and nothing more is sent', async () => {
    await post('dass-21', form());
    refuses = [STAFF2];
    await service.sendWaitingReports();
    process.env.ASSESSMENT_REPORT_EMAIL = STAFF;
    await makeDue();
    expect(await service.sendWaitingReports()).toEqual({ success: true, sent: 1, missed: 0 });
    expect(sent).toHaveLength(1);
    expect(stored()[0].emailed_at).toEqual(expect.any(String));
  });

  // The mail server away at start, then back: mailServer.test.js (story 5.9).
  it('the line drops after the whole email was given: it may have arrived, so it is never sent again', async () => {
    await post('dass-21', form());
    const real = emailService.transporter;
    emailService.transporter = { koottServer: 'mail.koott-standin', sendMail: async (m) => { sent.push(m); m.onAllSent(); throw Object.assign(new Error('Connection closed'), { code: 'ECONNECTION', command: 'CONN' }); } };
    await service.sendWaitingReports();
    expect(stored()[0]).toMatchObject({ email_due_at: null, emailed_at: null, email_error: 'not-confirmed' });
    emailService.transporter = real;
    await service.sendWaitingReports();
    expect(sent).toHaveLength(1);
  });

  it('EMAILS_OFF: nothing goes out and no report is marked as sent', async () => {
    await post('dass-21', form());
    process.env.EMAILS_OFF = 'true';
    expect(service.reportSetup()).toBe('EMAILS_OFF is on');
    await service.sendWaitingReports();
    expect(sent).toEqual([]);
    expect(stored()[0]).toMatchObject({ emailed_at: null, email_due_at: expect.any(String), email_attempts: 0 });
  });

  it('sent, but the database is away: recording it is tried four times before the report counts as unrecorded', async () => {
    const now = jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => { setImmediate(fn, ...a); return ms; });
    const busy = (times) => {
      const real = transport();
      emailService.transporter = { sendMail: async (m) => { for (let i = 0; i < times; i += 1) fake.failNext('assessment_submissions', 'update', { code: '57014', message: CLIENT.name }); return real.sendMail(m); } };
    };
    try {
      await post('dass-21', form());
      busy(3);
      expect(await service.sendWaitingReports()).toEqual({ success: true, sent: 1, missed: 0 });
      expect(stored()[0].emailed_at).toEqual(expect.any(String));
      await post('dass-21', form());
      busy(4);
      expect(await service.sendWaitingReports()).toEqual({ success: false, sent: 0, missed: 1 });
      expect(written.join('\n')).toMatch(/assessment-reports\.sent-not-recorded/);
      expect(await service.sendWaitingReports()).toEqual({ idle: true }); // held until the lease ends
    } finally { now.mockRestore(); }
  });

  it('one run sends the ten that have waited longest, oldest first', async () => {
    const order = [7, 3, 11, 0, 9, 5, 1, 10, 2, 8, 4, 6];
    await table().insert(order.map((n) => ({
      assessment: 'dass21', name: `Test ${n}`, assessment_date: '22 December 2026', answers: scale(21, 1), email_due_at: `2026-01-01T00:${String(n).padStart(2, '0')}:00.000Z`,
    })));
    expect(await service.sendWaitingReports()).toEqual({ success: true, sent: 10, missed: 0 });
    expect(sent.map((m) => m.subject)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `DASS-21 report - Test ${n}`));
  });

  describe('a report that has waited more than a day', () => {
    const hours = (n) => new Date(Date.now() + n * 3600e3).toISOString();
    const late = (over) => table().insert([{ assessment: 'dass21', ...CLIENT, assessment_date: '22 December 2026', answers: scale(21, 1), created_at: hours(-25), ...over }]);
    const tasks = () => fake.rows('tasks');
    let clock;
    beforeEach(() => { clock = jest.spyOn(Date, 'now'); });
    afterEach(() => clock.mockRestore());
    let passed = 10 * 3600e3;
    /** It looks once an hour, so each look here is two hours after the last. */
    const look = async () => { passed += 2 * 3600e3; const at = new Date().getTime() + passed; clock.mockReturnValue(at); await service.sendWaitingReports(); };

    it('becomes one task for Operations, with a count and a reason and nothing of the client', async () => {
      await late({ email_attempts: 9, email_error: 'recipient-refused', email_due_at: '2999-01-01T00:00:00.000Z' });
      await late({ email_attempts: 2, email_error: 'pdf-failed', email_due_at: '2999-01-01T00:00:00.000Z', created_at: hours(-20 * 24) });
      await look();
      await look();
      expect(tasks()).toHaveLength(1);
      const [team] = fake.rows('teams');
      expect(team.name).toBe('Operations');
      expect(tasks()[0]).toMatchObject({
        title: 'Assessment reports are not reaching staff: 2 waiting for more than a day', assignee_type: 'team', assignee_id: team.id, creator_type: 'system', priority: 'high',
      });
      expect(tasks()[0].details).toContain('Why: the PDF could not be made.');
      expect(JSON.stringify(fake.rows('tasks'))).not.toMatch(/Zephyrine|example\.test|91234/);
    });

    it('one outage is one task a week, whichever report is the oldest, and it names no submission', async () => {
      passed = Math.max(passed, 100 * 24 * 3600e3); // later than the looks above
      const start = new Date().getTime() + passed + 2 * 3600e3;
      const monday = start + (8 - (new Date(start + 5.5 * 3600e3).getUTCDay() || 7)) * 24 * 3600e3;
      passed += monday - start;
      for (let i = 0; i < 8; i += 1) await late({ email_attempts: 2, email_error: 'recipient-refused', email_due_at: '2999-01-01T00:00:00.000Z', created_at: hours(-40 + i) });
      const ids = stored().map((x) => x.id);
      for (let i = 0; i < 6; i += 1) {
        await look();
        await table().update({ email_due_at: null }).eq('id', ids[i]); // the oldest went out
      }
      expect(tasks()).toHaveLength(1);
      expect(tasks()[0].details).toContain('ASSESSMENT_REPORT_EMAIL');
      expect(tasks()[0].auto_key).toMatch(/^assessment_reports_late:\d{4}-\d\d-\d\d$/);
      expect(ids.filter((id) => JSON.stringify(tasks()).includes(id))).toEqual([]);
      passed += 7 * 24 * 3600e3;
      await look();
      expect(tasks()).toHaveLength(2);
    });

    it('also when nothing can be sent at all; not before a day, and not for a queue that is only waiting its turn', async () => {
      await late({ email_due_at: '2999-01-01T00:00:00.000Z', email_attempts: 0 });
      await look();
      expect(tasks()).toEqual([]);
      process.env.ASSESSMENT_REPORT_EMAIL = '';
      await look();
      expect(tasks()[0].details).toContain('Why: ASSESSMENT_REPORT_EMAIL is not set.');
      fake.reset({});
      await late({ email_due_at: '2999-01-01T00:00:00.000Z', email_attempts: 3, created_at: hours(20) });
      await look();
      expect(tasks()).toEqual([]);
    });

    it('a task that cannot be made does not stop the reports', async () => {
      await late({ email_attempts: 1, email_due_at: '2020-01-01T00:00:00.000Z' });
      await late({ email_attempts: 1, email_error: 'email-failed', email_due_at: '2999-01-01T00:00:00.000Z' });
      fake.failNext('tasks', 'upsert', { code: '42P01', message: CLIENT.name });
      await look();
      expect(sent).toHaveLength(1);
      expect(written.join('\n')).toMatch(/assessment-reports\.task-not-made/);
    });
  });

  it('two runs at once send one', async () => {
    await post('dass-21', form());
    await Promise.all([service.sendWaitingReports(), service.sendWaitingReports()]);
    expect(sent).toHaveLength(1);
  });

  it('rows copied from production are never sent', async () => {
    await table().insert([{ assessment: 'dass21', name: 'Old', answers: scale(21, 1), email_due_at: null }]);
    expect(stored()).toHaveLength(1);
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
    expect(sent).toEqual([]);
  });

  it.each([['', 'ASSESSMENT_REPORT_EMAIL is not set'], ['nobody', 'ASSESSMENT_REPORT_EMAIL holds no email address']])('with the address %j: stored, said at start and by the job, sent once it is set', async (value, problem) => {
    process.env.ASSESSMENT_REPORT_EMAIL = value;
    expect((await post('dass-21', form())).status).toBe(200);
    expect(service.reportSetup()).toBe(problem);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600e3 * (value ? 8000 : 6000)); // it says so once an hour
    expect(await service.sendWaitingReports()).toEqual({ success: false, waiting: 1 });
    expect(await service.sendWaitingReports()).toEqual({ idle: true });
    Date.now.mockRestore();
    process.env.ASSESSMENT_REPORT_EMAIL = STAFF;
    expect(service.reportSetup()).toBeNull();
    await service.sendWaitingReports();
    expect(sent.map((m) => m.to)).toEqual([STAFF]);
  });

  it('an entry that is not an address is counted at start, not shown, and the others get the report', async () => {
    process.env.ASSESSMENT_REPORT_EMAIL = `${STAFF}, Dr Nobody, ${STAFF.toUpperCase()}`;
    const from = written.length;
    expect(service.reportSetup()).toBeNull();
    const said = written.slice(from).join('\n');
    expect(said).toMatch(/assessment-reports\.recipient-unreadable[\s\S]*ASSESSMENT_REPORT_EMAIL: 1 of its entries/);
    expect(said).not.toContain('Nobody');
    await post('dass-21', form());
    await service.sendWaitingReports();
    expect(sent.map((m) => m.to)).toEqual([STAFF]);
  });

  it('LIVE_JOBS off: said at start, with what happens when it is turned on; the job does not run', () => {
    process.env.LIVE_JOBS = 'off';
    const from = written.length;
    expect(service.reportSetup()).toBe("LIVE_JOBS is off in this process's settings");
    expect(written.slice(from).join('\n')).toMatch(/stored and their reports wait\. Once reports can go, every waiting one goes to staff, test submissions included/);
    const { byName } = require('../jobs/registry');
    expect(byName('assessment-reports').schedule).toBe('* * * * *');
    expect(require('../jobs/runner').offReason(byName('assessment-reports'))).toBe('live-jobs-off');
    expect(saidAtStart).toMatch(/assessment-reports\.not-sending[\s\S]*LIVE_JOBS is off/); // server.js, as it starts
  });

  it('`node worker.js` says it at start too', async () => {
    const { REQUIRED_OK } = require('./support/envTestKit.cjs');
    const support = (f) => path.join(__dirname, 'support', f);
    const child = require('child_process').spawn(process.execPath, ['-r', support('noDotenv.cjs'), '-r', support('fakePg.cjs'), 'worker.js'], {
      cwd: path.join(__dirname, '..'), env: { ...REQUIRED_OK, PATH: process.env.PATH, DATABASE_URL: 'postgresql://fake:fake@127.0.0.1:9/fake' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const started = new Promise((resolve) => {
      const read = (c) => { out += c; if (out.includes('Worker started')) resolve(); };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('close', resolve);
      setTimeout(resolve, 20000).unref();
    });
    await started;
    child.kill('SIGKILL');
    expect(out).toContain('"event":"assessment-reports.not-sending"');
    expect(out).toContain('ASSESSMENT_REPORT_EMAIL is not set');
  });
});

describe('nobody can read a submission through koott-b', () => {
  const uid = (n) => `0e2e5100-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ROLES = ['client', 'psychologist', 'superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'];

  it.each(['signed out', ...ROLES])('%s', async (role) => {
    const user = { id: uid(1), email: 'r@example.test', role, is_active: true, name: 'R' };
    fake.reset(role === 'psychologist' ? { psychologists: [user] } : { users: [user] });
    const headers = role === 'signed out' ? {} : { Authorization: `Bearer ${jwt.sign({ userId: uid(1), role }, process.env.JWT_SECRET)}` };
    const key = newKey();
    await post('kalyana-raman', form('kalyana-raman', { request_key: key })).set(headers);
    const { id, couple_code: code } = stored()[0];
    for (const url of ['', '/kalyana-raman', `/${id}`, `/${key}`, `/kalyana-raman/${id}`, `?couple_code=${code}`]) {
      for (const method of ['get', 'put', 'patch', 'delete']) {
        const res = await request(srv)[method](`/api/assessment-reports${url}`).set(headers);
        expect([method, url, res.status]).toEqual([method, url, 404]);
        expect(res.text || '').not.toContain(WORD);
      }
    }
    expect(stored()).toHaveLength(1);
  });

  it('one file uses the table', () => {
    const { runtimeFiles } = require('./support/envTestKit.cjs');
    const users = runtimeFiles().filter((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').includes('assessment_submissions'));
    expect(users).toEqual(['services/assessmentReportService.js']);
  });
});

it('nothing written in all of the above holds an answer, a score, a name, a phone, an email or a couple code', () => {
  const all = written.join('\n');
  expect(all).toMatch(/assessment-reports\.email-failed/); // the capture works
  expect(all).toMatch(/assessment-reports\.pdf-failed/);
  expect(all).toMatch(/assessment-reports\.not-saved/);
  expect(all).toMatch(/event: 'exception'[\s\S]*email-failed/); // reported as an exception, with ERROR_TRACKING on
  expect(codes.length).toBeGreaterThan(5);
  expect(codes.filter((c) => all.includes(c))).toEqual([]);
  ['Zephyrine', 'Quillmark', CLIENT.email, '91234', '1987', WORD, 'Extremely Severe', 'Extraversion', 'example.test'].forEach((s) => expect(all).not.toContain(s));
});
