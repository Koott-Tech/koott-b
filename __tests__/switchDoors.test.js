/**
 * The bookings door (parallel AWS story 2.3, criterion 8; utils/switchDoors.js): what is refused and what
 * passes, how long an answer counts, and what is done when none can be had. The database's side, over
 * HTTP with two programs, is proved by deploy/local-aws/doorsProof.js.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createDoors, PASSES, JOBS_BY_HAND, ASK_EVERY_MS, GOOD_FOR_MS, AFTER_ANSWER_MS } = require('../utils/switchDoors');

const quiet = { info() {}, warn() {} };
const OPEN = { bookings: 'open', jobs: 'open', turn: 1 };
const SHUT = { bookings: 'shut', jobs: 'shut', turn: 2 };
let all = [];
afterEach(() => { all.forEach((d) => d.stop()); all = []; });

/** Doors with an answer and a clock of the test's own. */
function made(data, afterMs) {
  const w = { answer: { data, error: null }, at: 0, asked: [] };
  w.doors = createDoors({ log: quiet, ...(afterMs !== 'as it is' && { afterMs: 1 }), now: () => w.at, ask: async (args) => { w.asked.push(args); if (w.answer instanceof Error) throw w.answer; return w.answer; } });
  all.push(w.doors);
  w.app = express();
  w.app.use(w.doors.guard);
  w.did = [];
  w.app.use((req, res) => { w.did.push(`${req.method} ${req.path}`); if (w.hold) w.hold(req, res); else res.json({ success: true }); });
  w.tell = async (d) => { w.answer = d instanceof Error ? d : (d && 'error' in d ? d : { data: d, error: null }); await w.doors.look(); };
  return w;
}

describe('what a shut door refuses', () => {
  it('every change, with the one answer, before the route; reading and signing in go on', async () => {
    const w = made(SHUT);
    w.doors.start();
    for (const [method, at] of [['post', '/api/payment/create-order'], ['post', '/api/payment/webhook'], ['post', '/api/payment/success'], ['put', '/api/admin/sessions/1'], ['patch', '/api/tasks/1'],
      ['delete', '/api/finance/expenses/1'], ['post', '/api/psychologists/availability'], ['post', '/api/assessment-reports/couple'], ['post', '/api/auth/google-login'], ['post', '/api/auth/register/client'],
      ['post', '/api/phone-verification/verify'], ['get', '/api/oauth2/callback'], ['get', '/API/OAuth2/Callback/'], ['post', '/a/route/of/tomorrow']]) {
      const res = await request(w.app)[method](at);
      expect([at, res.status, res.body]).toEqual([at, 503, { success: false, message: 'Service temporarily unavailable. Please try again later.', code: 'NOT_SAVED' }]);
    }
    expect(w.did).toEqual([]);
    for (const at of ['/api/clients/sessions', '/api/payment/booking-status/order_1234567890']) expect((await request(w.app).get(at)).status).toBe(200);
    for (const at of [...PASSES, '/api/Auth/Login/']) expect((await request(w.app).post(at)).status).toBe(200);
    expect(w.did).toHaveLength(2 + PASSES.size + 1);
  });

  it('jobs by hand wait for the jobs door, other changes do not', async () => {
    const w = made({ ...OPEN, jobs: 'shut' });
    w.doors.start();
    for (const at of JOBS_BY_HAND) expect((await request(w.app).post(at)).status).toBe(503);
    expect((await request(w.app).post('/api/payment/create-order')).status).toBe(200);
    await w.tell(OPEN);
    for (const at of JOBS_BY_HAND) expect((await request(w.app).post(at)).status).toBe(200);
  });

  it('without the row, and without migration 0087, all is as before, however old the answer', async () => {
    for (const answer of [null, { data: null, error: { code: 'PGRST202' } }]) {
      const w = made(null);
      if (answer) w.answer = answer;
      w.doors.start();
      expect((await request(w.app).post('/api/payment/create-order')).status).toBe(200);
      w.answer = new Error('no database');
      w.at = 100 * GOOD_FOR_MS;
      await w.doors.look();
      expect((await request(w.app).post('/api/payment/create-order')).status).toBe(200);
    }
  });
});

describe('how a program knows', () => {
  it('an open door counts for 10 seconds from the question, not from the answer', async () => {
    expect(GOOD_FOR_MS).toBe(10000);
    expect(ASK_EVERY_MS).toBeLessThanOrEqual(2000);
    const w = made(OPEN);
    w.doors.start();
    await w.doors.look();
    w.answer = new Error('no database');
    w.at = GOOD_FOR_MS - 1;
    await w.doors.look();
    expect(w.doors.bookingsOpen()).toBe(true);
    w.at = GOOD_FOR_MS;
    expect(w.doors.bookingsOpen()).toBe(false);
    expect((await request(w.app).post('/api/payment/create-order')).status).toBe(503);
    await w.tell(OPEN);
    expect(w.doors.bookingsOpen()).toBe(true);
  });

  it('a slow "open" does not take the place of a newer "shut"', async () => {
    const answers = [];
    let at = 0;
    const doors = createDoors({ log: quiet, now: () => at, ask: () => new Promise((r) => { answers.push(r); }) });
    all.push(doors);
    doors.start();
    at = 2000;
    const second = doors.look();
    answers[1]({ data: SHUT, error: null });
    await second;
    answers[0]({ data: OPEN, error: null });
    await new Promise((r) => { setImmediate(r); });
    expect(doors.bookingsOpen()).toBe(false);
  });

  it('refuses when the first answer cannot be had, when it is no answer, and when the function is gone after a row', async () => {
    for (const bad of [new Error('no database'), { data: [], error: null }, { data: null, error: { code: '57014' } }]) {
      const w = made(null);
      w.answer = bad;
      w.doors.start();
      expect((await request(w.app).post('/api/payment/create-order')).status).toBe(503);
      expect((await request(w.app).get('/api/plans')).status).toBe(200);
    }
    const w = made(SHUT);
    w.doors.start();
    await w.tell({ data: null, error: { code: 'PGRST202' } });
    expect(w.doors.bookingsOpen()).toBe(false);
  });

  it('a change that was let in ends, is counted until it is answered, and the count goes with the turn', async () => {
    const w = made(OPEN);
    let answer;
    w.hold = (req, res) => { answer = () => res.json({ success: true }); };
    w.doors.start();
    const booking = request(w.app).post('/api/payment/create-order').then((r) => r.status);
    while (!answer) await new Promise((r) => { setTimeout(r, 5); });
    await w.tell(SHUT);
    await w.tell(SHUT);
    expect(w.asked.at(-1)).toMatchObject({ p_turn: 2, p_busy: 1 });
    expect((await request(w.app).post('/api/payment/create-order')).status).toBe(503);
    answer();
    expect(await booking).toBe(200);
    await new Promise((r) => { setTimeout(r, 30); });
    await w.tell(SHUT);
    expect(w.asked.at(-1)).toMatchObject({ p_turn: 2, p_busy: 0 });
  });

  it('a change is counted for 10 seconds after its answer: some handlers go on then', async () => {
    expect(AFTER_ANSWER_MS).toBe(10000);
    const w = made(OPEN, 'as it is');
    w.doors.start();
    expect((await request(w.app).post('/api/events/workshop-register')).status).toBe(200);
    await new Promise((r) => { setTimeout(r, 100); });
    expect(w.doors.busy()).toBe(1);
  });

  it('a browser that goes away does not end the count: the handler goes on', async () => {
    const w = made(OPEN);
    let end;
    w.hold = (req, res) => { end = () => res.json({}); };
    w.doors.start();
    const server = await new Promise((r) => { const s = w.app.listen(0, '127.0.0.1', () => r(s)); });
    const cut = new AbortController();
    const gone = fetch(`http://127.0.0.1:${server.address().port}/api/payment/create-order`, { method: 'POST', signal: cut.signal }).catch(() => 'gone');
    while (!end) await new Promise((r) => { setTimeout(r, 5); });
    cut.abort();
    expect(await gone).toBe('gone');
    await new Promise((r) => { setTimeout(r, 50); });
    expect(w.doors.busy()).toBe(1);
    end();
    await new Promise((r) => { setTimeout(r, 30); });
    expect(w.doors.busy()).toBe(0);
    server.closeAllConnections();
    await new Promise((r) => { server.close(r); });
  });
});

it('server.js asks from its start on, and the door stands before every route that takes a body', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const door = server.indexOf('app.use(doors.guard)');
  expect(server).toContain('if (!underJest) doors.start();');
  expect(door).toBeGreaterThan(0);
  for (const later of ["app.use('/api/assessment-reports'", 'app.use(readBody)', "app.use('/api/auth'", "app.use('/api/payment'"]) expect(server.indexOf(later)).toBeGreaterThan(door);
  expect(server.slice(0, door)).not.toMatch(/app\.(post|put|patch|delete)\(/);
});

it('an answer counts also when the program could not be written down; the log says so once', async () => {
  const warn = jest.fn();
  const doors = createDoors({ log: { info() {}, warn }, now: () => 0, ask: async () => ({ data: { ...OPEN, unwritten: true }, error: null }) });
  await doors.look();
  await doors.look();
  expect([doors.bookingsOpen(), warn.mock.calls.length]).toEqual([true, 1]);
});

describe('the end of a program', () => {
  const ended = async (data, forget) => {
    const doors = createDoors({ log: quiet, now: () => 0, ask: async () => ({ data, error: null }), forget });
    all.push(doors);
    await doors.look();
    await doors.gone();
  };
  it('takes its own line away, never fails, and does nothing without a row', async () => {
    const forget = jest.fn(async () => ({ error: null }));
    await ended(OPEN, forget);
    expect(forget).toHaveBeenCalledWith({ p_program: expect.stringMatching(/^[0-9a-f-]{36}$/), p_jobs: [] });
    await ended(null, forget);
    expect(forget).toHaveBeenCalledTimes(1);
    await ended(OPEN, async () => { throw new Error('away'); });
  });
});
