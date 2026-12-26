/**
 * Story 5.9, criterion 4: a password is hashed and checked off the main thread, two at a time and in
 * order (utils/passwordHash.js), and nowhere else. A full line answers 503 at every place that needs it.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(60000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/securityNotifications', () => stub());
const mockThreads = [];
const mockWork = []; // { starts: its password } when a thread gets work, { ends } when it answers
jest.mock('worker_threads', () => {
  const real = jest.requireActual('worker_threads');
  return { ...real, Worker: class extends real.Worker {
    constructor(...a) { super(...a); mockThreads.push(this); this.on('message', () => mockWork.push({ ends: true })); }

    postMessage(task) { mockWork.push({ starts: task.password }); super.postMessage(task); }
  } };
});

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { runningFiles, ROOT } = require('./support/slowPatterns.cjs');
const { PLACES, seed, ask } = require('./support/passwordPlaces.cjs');
const passwords = require('../utils/passwordHash');
const accounts = require('../services/accountPasswords');

let srv;
beforeAll(async () => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  srv = await listen(loadServer(require));
});
afterAll(() => close(srv));
const settled = (all) => Promise.all(all.map((p) => p.then((value) => ({ value }), (error) => ({ error }))));

describe('the same answers as the package gives itself', () => {
  const ODD = {
    usual: 'Made-up-Pass-509', empty: '', space: ' ', Malayalam: 'രഹസ്യവാക്ക്-1', emoji: '😀Pass-1', 'half an emoji': 'a\ud83d',
    '71 bytes': 'a'.repeat(71), '72 bytes': 'a'.repeat(72), '73 bytes': 'a'.repeat(73), 'a letter over byte 72': `${'a'.repeat(71)}ക`,
    'a zero byte': 'abc\u0000def', 'a zero byte first': '\u0000abc', long: 'x'.repeat(100000),
  };
  it.each(Object.entries(ODD))('%s', async (_, text) => {
    const stored = bcrypt.hashSync(text, 4);
    const others = [text.slice(0, -1), `${text}x`, text.slice(0, 72), text.split('\u0000')[0], `${text}\u0000`];
    const texts = [text, ...others];
    expect(await Promise.all(texts.map((t) => passwords.compare(t, stored)))).toEqual(texts.map((t) => bcrypt.compareSync(t, stored)));
    expect(bcrypt.compareSync(text, await passwords.hash(text))).toBe(true);
  });

  it.each(['$2a$', '$2b$', '$2y$'])('a hash that begins with %s still opens, and only with its password', async (kind) => {
    const stored = `${kind}${bcrypt.hashSync('Made-up-Pass-509', 5).slice(4)}`;
    expect(await Promise.all([passwords.compare('Made-up-Pass-509', stored), passwords.compare('Made-up-Pass-508', stored)])).toEqual([true, false]);
  });

  it('stores at cost 12', async () => { expect(await passwords.hash('Made-up-Pass-509')).toMatch(/^\$2b\$12\$.{53}$/); });

  it('what is no hash or no text is answered as before, and shows no password', async () => {
    expect(await passwords.compare('Made-up-Pass-509', '')).toBe(false);
    expect(await passwords.compare('Made-up-Pass-509', 'not a hash')).toBe(false);
    for (const wrong of [undefined, null, 5]) {
      const err = await passwords.compare('Made-up-Pass-509', wrong).catch((e) => e);
      expect(err.message).toBe(await bcrypt.compare('Made-up-Pass-509', wrong).catch((e) => e.message));
      expect(err.message).not.toContain('Made-up');
    }
  });
});

describe('the line', () => {
  it('two at a time, in order, and no more than thirty waiting', async () => {
    const texts = Array.from({ length: 40 }, (_, i) => `Made-up-${i}`);
    const stored = bcrypt.hashSync(texts[7], 8);
    mockWork.length = 0;
    const out = await settled(texts.map((t) => passwords.compare(t, stored)));
    // Each gets its own answer, and the ones over 32 are refused.
    expect(out.map((o) => o.error?.code ?? o.value)).toEqual(texts.map((_, i) => (i < 32 ? i === 7 : 'PASSWORDS_BUSY')));
    // What the line promises is the order of the starts. Which of two threads ends first is up to the computer.
    expect(mockWork.filter((w) => w.starts).map((w) => w.starts)).toEqual(texts.slice(0, 32));
    let now = 0;
    expect(Math.max(...mockWork.map((w) => { now += w.starts ? 1 : -1; return now; }))).toBe(2);
    expect(now).toBe(0);
    expect(passwords.AT_ONCE).toBe(2);
    expect(mockThreads.length).toBe(2);
    expect(await passwords.compare(texts[7], stored)).toBe(true); // every place was given back
  });

  it('a thread that ends fails its own work only, and another takes its place', async () => {
    const before = mockThreads.length;
    const all = Array.from({ length: 6 }, () => passwords.hash('Made-up-Pass-509'));
    await mockThreads.at(-1).terminate();
    const out = await settled(all);
    expect(out.filter((o) => o.error).map((o) => o.error.message)).toEqual(['The password thread ended']);
    expect(mockThreads.length).toBe(before + 1);
  });

  it('when both threads end, the waiting work is still done, by new ones', async () => {
    const all = Array.from({ length: 6 }, () => passwords.hash('Made-up-Pass-509'));
    await Promise.all(mockThreads.filter((t) => t.threadId !== -1).map((t) => t.terminate()));
    expect((await settled(all)).map((o) => (o.error ? o.error.message : 'done'))).toEqual(['The password thread ended', 'The password thread ended', 'done', 'done', 'done', 'done']);
  });

  it('a script ends when its work is done: neither a thread nor a place keeps it alive', async () => {
    const script = "const p = require('./utils/passwordHash'); const place = p.takePlace(); p.compare('a', '', place).then((ok) => { p.takePlace(); console.log('done', ok); });";
    const child = require('child_process').spawn(process.execPath, ['-e', script], { cwd: ROOT, timeout: 8000 });
    let said = '';
    child.stdout.on('data', (d) => { said += d; });
    expect(await new Promise((r) => { child.on('exit', (code, signal) => r([code, signal])); })).toEqual([0, null]);
    expect(said).toBe('done false\n');
  });

  it('a thread without work ends after a minute, and the next password starts one', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    await passwords.compare('a', '');
    const before = mockThreads.length;
    const ends = timers.mock.calls.filter(([, ms]) => ms === 60000);
    timers.mockRestore();
    expect(ends).toHaveLength(1);
    const ended = mockThreads.map((t) => jest.spyOn(t, 'terminate'));
    ends[0][0]();
    expect(ended.filter((t) => t.mock.calls.length)).toHaveLength(1);
    await Promise.all([passwords.compare('a', ''), passwords.compare('a', '')]);
    expect(mockThreads.length).toBe(before + 1);
  });
});

describe('a place', () => {
  const { EventEmitter } = require('events');
  const all = () => { const got = []; try { for (;;) got.push(passwords.takePlace()); } catch (e) { return { got, code: e.code }; } };
  const giveBack = ({ got }) => got.forEach((p) => p.give());
  const free = () => { const x = all(); giveBack(x); return x.got.length; };
  const stored = bcrypt.hashSync('a', 4);

  it('is really taken: the thirty-third finds none, and work without a place of its own neither', async () => {
    const x = all();
    expect([x.got.length, x.code]).toEqual([32, 'PASSWORDS_BUSY']);
    await expect(passwords.compare('a', stored)).rejects.toMatchObject({ code: 'PASSWORDS_BUSY' });
    expect(await passwords.compare('a', stored, x.got[31])).toBe(true); // who has one always gets the work done
    expect(await passwords.compare('b', stored, x.got[31])).toBe(false); // and again
    expect(() => passwords.takePlace()).toThrow('Too many passwords');
    giveBack(x);
    giveBack(x);
    expect(free()).toBe(32);
  });

  it('is given back when the request ends, however it ends', () => {
    const res = new EventEmitter();
    passwords.takePlace(res);
    expect(free()).toBe(31);
    res.emit('close');
    expect(free()).toBe(32);
  });

  it('is kept until its work is done, and a place that is over is not used again', async () => {
    const place = passwords.takePlace();
    const work = passwords.compare('a', stored, place);
    place.give();
    expect(free()).toBe(31);
    expect(await work).toBe(true);
    expect(free()).toBe(32);
    const x = all();
    await expect(passwords.compare('a', stored, place)).rejects.toMatchObject({ code: 'PASSWORDS_BUSY' });
    giveBack(x);
  });

  it('ends by itself after 15 seconds without work, and not while it works', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    const clears = jest.spyOn(global, 'clearTimeout');
    const waits = () => timers.mock.calls.map(([f, ms], i) => [f, ms, timers.mock.results[i].value]).filter(([, ms, t]) => ms === 15000 && !clears.mock.calls.some(([c]) => c === t));
    const place = passwords.takePlace();
    expect(waits()).toHaveLength(1);
    const work = passwords.compare('a', stored, place);
    expect(waits()).toHaveLength(0);
    await work;
    const [[end]] = waits();
    timers.mockRestore();
    clears.mockRestore();
    expect(free()).toBe(31);
    end();
    expect(free()).toBe(32);
  });

  it('120 sign-ins at once with the right password: a full line is no try, says the same about every address, and locks nobody', async () => {
    fake.reset(seed());
    const lockout = require('../utils/accountLockout');
    const counted = jest.spyOn(lockout, 'begin'); // every try, before its password is looked at (story 5.10)
    const place = PLACES['sign-in of a client'];
    const unknown = { ...place, body: () => ({ email: 'nobody@password.test', password: 'Not-the-1-password' }) };
    const out = await Promise.all(Array.from({ length: 120 }, (_, i) => ask(request, srv, i % 4 === 3 ? unknown : place, i % 30).then((r) => [i % 4 === 3, r.status, r.body.code])));
    const of = (who, status) => out.filter(([u, s]) => u === who && s === status).length;
    expect(of(false, 200) + of(false, 503)).toBe(90); // of 30 people: five passwords at once are the most for one account
    expect(of(true, 401) + of(true, 429) + of(true, 503)).toBe(30); // 429: five wrong tries lock an address, as before
    expect(of(false, 503)).toBeGreaterThan(0);
    expect(of(true, 503)).toBeGreaterThan(0);
    expect(counted.mock.calls.length).toBe(out.filter(([, s]) => s !== 503).length); // who found no place was not even counted
    counted.mockRestore();
    expect((await ask(request, srv, place)).status).toBe(200);
    expect(free()).toBe(32);
  });
});

describe('a full line', () => {
  let busy;
  beforeAll(async () => {
    const stored = bcrypt.hashSync('a', 4);
    [busy] = (await settled(Array.from({ length: 40 }, () => passwords.compare('a', stored)))).filter((o) => o.error).map((o) => o.error);
  });
  afterEach(() => ['hash', 'compare', 'check'].forEach((m) => passwords[m].mockRestore?.()));

  it.each(Object.entries(PLACES))('%s: 503, to try again, and nothing is stored', async (_, place) => {
    fake.reset(seed(place));
    const work = jest.spyOn(passwords, place.checks || 'hash').mockRejectedValue(busy);
    const before = fake.rows('users').concat(fake.rows('psychologists')).map((r) => [r.id, r.password_hash, r.private_note_password_hash]);
    const res = await ask(request, srv, place);
    expect(work).toHaveBeenCalled();
    expect([res.status, res.headers['retry-after']]).toEqual([503, '5']);
    expect(res.body).toEqual({ success: false, message: 'Many people are signing in right now. Please try again in a few seconds.', code: 'PASSWORDS_BUSY' });
    expect(fake.rows('users').concat(fake.rows('psychologists')).map((r) => [r.id, r.password_hash, r.private_note_password_hash])).toEqual(before);
  });

  /** Asks while the line is really full: each password that is done is followed by another. */
  async function whileFull(...places) {
    let full = true;
    const stored = bcrypt.hashSync('a', 9);
    const one = () => passwords.compare('a', stored).then(() => (full ? one() : null));
    const line = Array.from({ length: passwords.AT_ONCE + passwords.WAITING }, one);
    const all = [];
    for (const place of places) all.push(await ask(request, srv, place)); // eslint-disable-line no-await-in-loop
    full = false;
    await Promise.all(line);
    return places.length > 1 ? all : all[0];
  }

  it('the answer has the three fields that the pages of koott-f look for', () => {
    // Made here in full: the server adds `success` to an error that lacks it, and pages are not to depend on that.
    const res = { set: jest.fn(() => res), status: jest.fn(() => res), json: jest.fn() };
    expect(passwords.answeredBusy(busy, res)).toBe(true);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: expect.stringMatching(/./), code: 'PASSWORDS_BUSY' });
    expect(passwords.answeredBusy(new Error('x'), res)).toBe(false);
  });

  it('a reset does not use up the code that came by email', async () => {
    fake.reset(seed());
    expect((await whileFull(PLACES['password reset with a code'])).status).toBe(503);
    expect(fake.rows('email_verifications').map((r) => r.attempts || 0).filter(Boolean)).toEqual([]);
  });

  it.each(['sign-in of a client', 'sign-in with a wrong password', 'password change', 'notes password: reset'])('%s: is not counted as a try', async (name) => {
    fake.reset(seed());
    expect((await whileFull(PLACES[name])).status).toBe(503);
    expect(fake.rows('sign_in_limits')).toEqual([]);
  });

  it('a sign-in and a reset get the same 503 whether there is an account or not, and none gets another answer', async () => {
    fake.reset(seed());
    const as = (place, more) => ({ ...place, body: (i) => ({ ...place.body(i), ...more }) });
    const signIn = PLACES['sign-in of a client'];
    const reset = PLACES['password reset with a code'];
    const answers = await whileFull(signIn, PLACES['sign-in of a therapist'], as(signIn, { password: 'Not-the-1-password' }), as(signIn, { email: 'nobody@password.test' }),
      reset, as(reset, { otp: '000000' }), as(reset, { email: 'nobody@password.test' }));
    const seen = answers.map((r) => [r.status, r.headers['retry-after'], r.text]);
    expect(seen[0].slice(0, 2)).toEqual([503, '5']);
    seen.forEach((one) => expect(one).toEqual(seen[0]));
  });

  it.each(['password change', 'password reset with a code', 'notes password: change', 'notes password: reset', 'sign-in of a therapist'])('%s: once it has its place, a line that fills up does not stop it', async (name) => {
    fake.reset(seed(PLACES[name]));
    const others = [];
    const real = { takePlace: passwords.takePlace, compare: passwords.compare, check: passwords.check };
    const fill = () => { try { for (;;) others.push(real.takePlace()); } catch (_) { /* full */ } };
    const realCode = accounts.rightCode;
    const rightCode = jest.spyOn(accounts, 'rightCode').mockImplementation(async (...a) => { fill(); return realCode(...a); });
    for (const work of ['compare', 'check']) jest.spyOn(passwords, work).mockImplementation((...a) => { fill(); return real[work](...a); });
    const res = await ask(request, srv, PLACES[name]);
    rightCode.mockRestore();
    others.forEach((p) => p.give());
    expect([res.status, others.length]).toEqual([200, 31]);
  });
});

describe('one place', () => {
  const FILES = [...new Set([...runningFiles(), ...fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true }).map((f) => `scripts/${f}`).filter((f) => /\.[cm]?js$/.test(f))])];
  const linesOf = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const direct = (file, lines) => lines.flatMap((l, i) => (/(?:require|import)\b.*['"]bcrypt(?:js)?['"]/.test(l) && file !== 'utils/passwordWorker.js' ? [`${file}:${i + 1}`] : []));
  /** Calls in a request's handler whose own catch does not answer a full line. */
  const unanswered = (file, lines) => lines.flatMap((l, i) => {
    if (!/\b(?:hashPassword|comparePassword|passwordHash\.(?:hash|compare)|passwords\.(?:checkPassword|setPassword)|await setByStaff)\(/.test(l) || !/^(?:controllers|routes)\//.test(file)) return [];
    const end = lines.findIndex((x, at) => at > i && /^ {2}\} catch \(/.test(x));
    return end !== -1 && /answeredBusy\(/.test(lines[end + 1]) ? [] : [`${file}:${i + 1}`];
  });

  it('no other file uses the package, which would work on the main thread', () => {
    expect(FILES.length).toBeGreaterThan(200);
    expect(FILES.flatMap((f) => direct(f, linesOf(f)))).toEqual([]);
    expect(direct('utils/new.js', ['// a file', "const b = require('bcryptjs');"])).toEqual(['utils/new.js:2']);
  });

  it('every handler that hashes or checks a password answers a full line first', () => {
    const calls = FILES.flatMap((f) => linesOf(f).filter((l) => /\bawait (?:hashPassword|comparePassword|passwordHash\.\w+)\(/.test(l)));
    expect(calls.length).toBeGreaterThan(15);
    expect(FILES.flatMap((f) => unanswered(f, linesOf(f)))).toEqual([]);
    expect(unanswered('controllers/new.js', ['  try {', '    await hashPassword(p);', '  } catch (e) {', '    console.error(e);'])).toEqual(['controllers/new.js:2']);
  });
});
