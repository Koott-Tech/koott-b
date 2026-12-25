/**
 * Story 5.9, criteria 1 and 6: one shared check of an email address (utils/emailAddress.js).
 *
 *   - every place gives each address of up to 320 characters the answer it gave before (the same
 *     status and message; fixtures/emailAnswers.json was written with the code before the change);
 *   - a longer one gets that place's own "not valid" message, at once;
 *   - no file has an email pattern of its own: a new one fails here, with its file and line. An
 *     exception needs an entry with its reason in NOT_A_CHECK.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(120000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

// Staff who make an account give it a password; hashing sixty of them is not what is tested.
jest.mock('../utils/passwordHash', () => ({ ...jest.requireActual('../utils/passwordHash'), hash: async () => 'hash' }));

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { PLACES, ADDRESSES, TOO_LONG, seed, answer } = require('./support/emailPlaces.cjs');
const { regexLiterals, hiddenPatterns } = require('./support/regexScan.cjs');
const { runningFiles, ROOT } = require('./support/slowPatterns.cjs');
const { EMAIL_MAX, isValidEmail } = require('../utils/emailAddress');
const before = require('./fixtures/emailAnswers.json');

let srv;
beforeAll(async () => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  srv = await listen(loadServer(require));
});
afterAll(async () => { await close(srv); jest.restoreAllMocks(); });
beforeEach(() => fake.reset(seed()));

describe.each(Object.keys(PLACES))('%s', (place) => {
  it('answers each address as before', async () => {
    expect(ADDRESSES.length).toBeGreaterThanOrEqual(40);
    const now = {};
    for (const email of ADDRESSES) {
      fake.reset(seed());
      now[email] = (await answer(request, srv, place, email)).join(' | ');
    }
    expect(now).toEqual(before[place]);
    // Both kinds are among them, so the table shows something.
    const refused = Object.values(now).filter((a) => a.includes(PLACES[place].notValid)).length;
    expect(refused).toBeGreaterThan(5);
    expect(ADDRESSES.length - refused).toBeGreaterThan(5);
  });

  it.each(Object.entries(TOO_LONG))('one of %s characters is not valid, at once', async (_, email) => {
    const from = performance.now();
    const [status, ...messages] = await answer(request, srv, place, email);
    expect([status, messages.filter((m) => m === PLACES[place].notValid)]).toEqual([400, [PLACES[place].notValid]]);
    expect(performance.now() - from).toBeLessThan(1000); // the old pattern alone took 2.6 s
  });
});

describe('the shared check', () => {
  it('up to 320 characters it answers as the pattern before it', () => {
    const old = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    expect(ADDRESSES.filter((a) => isValidEmail(a) !== old.test(a))).toEqual([]);
  });
  it('looks at the length first', () => {
    expect(EMAIL_MAX).toBe(320);
    const text = { read: 0 };
    const watched = new Proxy(new String('m@example.com'.padEnd(321, 'x')), {}); // eslint-disable-line no-new-wrappers
    expect([isValidEmail(TOO_LONG[321]), isValidEmail(watched), isValidEmail(null), isValidEmail({ length: 5 })]).toEqual([false, false, false, false]);
    const test = jest.spyOn(RegExp.prototype, 'test').mockImplementation(function counted(...a) { text.read += 1; return this.exec(...a) !== null; });
    try { isValidEmail(TOO_LONG[40000]); } finally { test.mockRestore(); }
    expect(text.read).toBe(0);
  });
});

/** Patterns that match an address and are not a check of one. */
const NOT_A_CHECK = {
  'utils/emailAddress.js': 'the shared check itself',
  'utils/auditLogger.js /^[^\\s@]+@[^\\s@][^\\s@.]*\\.[^\\s@]+$/': 'finds addresses to hide them in the audit log line',
  'utils/redact.js /[@%\\s]|\\d(?:-?\\d){9}|eyJ/': 'says whether a field\'s name is worth reading for an address',
  'config/env.js /@/': 'finds an @ out of its place in a database address',
  'utils/emailDomainCorrection.js /@([A-Za-z0-9.-]+)(?=[\\s,;>]|$)/g': 'finds the endings of the addresses an email goes to, to put mistyped ones right',
  'utils/leads.js /^[^@\\s,()]+@[^@\\s,()]+$/': 'keeps an address out of a database filter when a sign in it would change the filter',
  'services/assessmentReportService.js /^[\\w.+%-]+@[a-z0-9-]+(?:\\.[a-z0-9-]+)+$/': 'reads the staff addresses of a setting, stricter than the shared check',
  'scripts/check-production-commits.js /[^\\s@<>()]+@[^\\s@<>()]+/g': 'hides addresses in what the script prints',
  'scripts/beta/checkMadeUp.js /[\\w.!#$%&\'*+/=?^`{|}~-]+@[a-z0-9-]+(?:\\.[a-z0-9-]+)+/gi': 'counts the addresses inside texts of the beta, so that nobody real is in it',
};

describe('no other file checks an address with a pattern of its own', () => {
  const scripts = fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true }).map((f) => `scripts/${f}`).filter((f) => /\.c?js$/.test(f));
  /** A pattern that wants the @: it matches an address, and not the same text without one. */
  const wantsAt = ({ pattern, flags }) => {
    const re = new RegExp(pattern, flags.replace(/[gy]/g, ''));
    return pattern.includes('@') && ['meera@example.com', 'm@e.co'].some((a) => re.test(a) && !re.test(a.replace('@', 'x')));
  };
  const own = (file, src) => [
    ...regexLiterals(src).filter(wantsAt).map((p) => ({ at: `${file}:${p.line}`, key: `${file} /${p.pattern}/${p.flags}` })),
    ...src.split('\n').flatMap((line, i) => (/\.isEmail\(|\bRegExp\s*\(.*@/.test(line) ? [{ at: `${file}:${i + 1}`, key: `${file} ${line.trim()}` }] : [])),
  ].filter((p) => p.at.split(':')[0] !== 'utils/emailAddress.js');

  it('every one is in the list, with its reason', () => {
    const found = [...runningFiles(), ...scripts].flatMap((file) => own(file, fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^#!.*/, '')));
    expect(found.filter((p) => !NOT_A_CHECK[p.key]).map((p) => p.at)).toEqual([]);
    expect(Object.keys(NOT_A_CHECK).slice(1).filter((key) => !found.some((p) => p.key === key))).toEqual([]);
  });

  it('a new one is named by file and line', () => {
    const src = ["const a = 1;", "if (!/^\\S+@\\S+\\.\\S+$/.test(email)) refuse();", "body('email').isEmail()", "new RegExp('.+@.+');", '/^@/.test(handle);'].join('\n');
    expect(own('routes/new.js', src).map((p) => p.at)).toEqual(['routes/new.js:2', 'routes/new.js:3', 'routes/new.js:4']);
    expect(hiddenPatterns(src)).toHaveLength(1);
  });
});
