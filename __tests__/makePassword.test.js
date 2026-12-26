/**
 * Story 5.9, criterion 11: a password koott-b makes is one it accepts (utils/makePassword.js), and
 * nowhere else in koott-b makes one. A new place fails here with its file and line.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { makePassword } = require('../utils/makePassword');
const { validatePassword } = require('../utils/passwordPolicy');
const { runningFiles, ROOT } = require('./support/slowPatterns.cjs');

afterEach(() => jest.restoreAllMocks());

it('100,000 passwords: each passes koott-b\'s own check, and no two are the same', () => {
  const made = Array.from({ length: 100000 }, () => makePassword());
  expect(made.filter((p) => !validatePassword(p).valid)).toEqual([]);
  expect(new Set(made).size).toBe(made.length);
  expect(made.filter((p) => !/^(?:[A-HJ-NP-Za-km-z2-9]{5}-){3}[A-HJ-NP-Za-km-z2-9]{5}$/.test(p))).toEqual([]);
});

it('no character stays the same from one password to the next, but the dashes: no fixed word', () => {
  const made = Array.from({ length: 2000 }, () => makePassword());
  const kinds = Array.from({ length: made[0].length }, (_, i) => new Set(made.map((p) => p[i])).size);
  expect(kinds.map((n) => (n === 1 ? '-' : 'x')).join('')).toBe('xxxxx-xxxxx-xxxxx-xxxxx');
  expect(Math.min(...kinds.filter((n) => n > 1))).toBe(57); // every letter, at every place
});

it('its chance comes from node\'s crypto', () => {
  jest.spyOn(Math, 'random').mockImplementation(() => { throw new Error('not for a password'); });
  expect(validatePassword(makePassword()).valid).toBe(true);
  // From the file: with --coverage the function's own text is the counted one.
  expect(sourceOf('utils/makePassword.js')).toContain('function makePassword(pick = crypto.randomInt)');
});

describe('a poor source of chance', () => {
  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const GOOD = 'H7kTqm4RxWc9PvN2hYsd';
  const reads = (...texts) => { const all = [...texts.join('')]; return jest.fn(() => LETTERS.indexOf(all.shift())); };

  it.each([
    ['a run of one character', 'HaaaaR7xWcm4PvN2hYsd'],
    ['digits in order', 'H7kTq34567WxKc9PvNhY'],
    ['no digit', 'HakTqmbRxWcdPvNehYsd'],
    ['no capital', 'h7ktqm4rxwc9pvn2hysd'],
    ['no small letter', 'H7KTQM4RXWC9PVN2HYSD'],
  ])('%s is thrown away, and the next one is given', (_, bad) => {
    const pick = reads(bad, GOOD);
    expect(makePassword(pick)).toBe('H7kTq-m4RxW-c9PvN-2hYsd');
    expect(pick).toHaveBeenCalledTimes(40);
  });

  it('one that never changes is an error that shows no password, not a weak password', () => {
    const pick = jest.fn(() => 5);
    expect(() => makePassword(pick)).toThrow(new Error('No password could be made: the source of random numbers is not working'));
    expect(pick.mock.calls.length).toBeLessThanOrEqual(2000);
  });
});

// ── one place ────────────────────────────────────────────────────────────────

const CHANCE = /\b(?:randomBytes|randomInt|randomUUID|getRandomValues|generateRandomString|Math\.random)\b/;
const NAMED = /passw(?:or)?d|\bpw\b|\bpwd\b/i;
// Every file that turns a password into what the database keeps, and whose password it is.
const HASHES = {
  'controllers/adminController.js': 'made here for a new therapist; typed by the admin elsewhere',
  'controllers/authController.js': 'typed by the person',
  'controllers/leadsController.js': 'made here',
  'controllers/peopleController.js': 'made here',
  'controllers/psychologistController.js': 'typed by the therapist, for private notes',
  'controllers/superadminController.js': 'typed by the superadmin',
  'controllers/staffPasswordController.js': 'made here for staff to pass on',
  'services/accountPasswords.js': 'typed by the person, or made by the caller',
  'utils/bookingAccounts.js': 'made here',
  'utils/helpers.js': 'hashPassword itself',
  'scripts/createMarketingUser.js': 'made here, or from the environment',
  'scripts/closeKnownPasswords.js': 'nobody\'s: how long one takes',
  'scripts/beta/therapistLogins.js': 'from the environment',
  'scripts/seed-initial-data.js': 'from the environment',
  'scripts/seedDemoUsers.js': 'from the environment',
};
const NOT_A_PERSONS = {
  'scripts/bootstrap-database.js': 'the salt of a database role\'s password; the password comes from the environment',
  'scripts/image-check/check.js': 'the address of a throw-away database, with a made-up value',
};
const isComment = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line);
/** Lines that give a password from chance, or from a text with a fixed part, in one file. */
const makes = (file, src) => src.split('\n').flatMap((line, i, all) => {
  if (isComment(line) || file === 'utils/makePassword.js') return [];
  const near = [all[i - 1], line, all[i + 1]].filter((l) => l !== undefined && !isComment(l)).join('\n');
  const chance = CHANCE.test(line) && NAMED.test(near);
  const text = /(?:passw(?:or)?d|\bpwd?)\w*\s*[:=]\s*`[^`]*\$\{/i.test(line);
  return chance || text ? [`${file}:${i + 1}`] : [];
});

const FILES = [...new Set([
  ...runningFiles(),
  ...fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true }).map((f) => `scripts/${f}`).filter((f) => /\.[cm]?js$/.test(f)),
])];
const sourceOf = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

it('no other place makes a password', () => {
  expect(FILES.length).toBeGreaterThan(200);
  const found = FILES.flatMap((file) => makes(file, sourceOf(file)));
  expect(found.filter((at) => !NOT_A_PERSONS[at.split(':')[0]])).toEqual([]);
  expect(Object.keys(NOT_A_PERSONS).filter((file) => !found.some((at) => at.startsWith(`${file}:`)))).toEqual([]);
});

it('every file that stores a password is in the list above, and the ones that make it use makePassword', () => {
  const hashing = FILES.filter((file) => /\bhashPassword\s*\(|\bpasswordHash\.hash\(|\bawait hash\(|\bsetByStaff\(/.test(sourceOf(file)) || file === 'utils/helpers.js');
  expect(hashing.sort()).toEqual(Object.keys(HASHES).sort());
  const using = FILES.filter((file) => /\bmakePassword\(\)/.test(sourceOf(file)) && file !== 'utils/makePassword.js').sort();
  expect(using).toEqual(Object.keys(HASHES).filter((file) => HASHES[file].startsWith('made here')).sort());
});

it.each([
  "const password = `${crypto.randomBytes(18).toString('base64url')}Aa1!`;",
  'const tempPassword = `Koott-${id}`;',
  'password = `Koott-${c.randomInt(10, 99)}!`;',
  "const randomPassword = () => crypto.randomBytes(12).toString('base64url');",
  'const password = helpers.generateRandomString(12);',
])('is found, with its file and line: %s', (line) => {
  expect(makes('utils/new.js', `// a file\n\n${line}\n`)).toEqual(['utils/new.js:3']);
});
