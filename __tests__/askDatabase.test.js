/** @jest-environment node */
/**
 * The three questions to the new database (scripts/ask-database.js; stories 2.1, 5.10, 5.11), and the way of the old
 * staff list from git on a Mac into the words of a task (deploy/release/task.js staff-list). Made-up people in a
 * throwaway git repo, a made-up AWS and database: no call leaves this process.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { run, wordsFor, REPORTS } = require('../scripts/ask-database');
const { run: task, MOST_TOLD } = require('../deploy/release/task');
const { createAws } = require('./support/awsWorld.cjs');

jest.mock('../config/supabase', () => ({ supabaseAdmin: {} })); // the service of the reports is read here, not run

const PEOPLE = [['T-001', 'ASHA VARMA', 'asha.v@example.com'], ['T 002/ä,:', 'Biju N', 'biju@example.com'], ['T-003', 'Chitralekha', 'chitra@example.com']]
  .map(([employeeId, name, email]) => ({ employeeId, name, email, designation: 'TESTER', location: 'Kochi, India' }));
const HIDDEN = /asha|varma|biju|chitra|tester|kochi|@example/i;
const row = (i, over = {}) => { const { employeeId, ...rest } = PEOPLE[i]; return { employee_id: employeeId, ...rest, is_active: true, ...over }; };
const LOCAL = { DATABASE_URL: 'postgresql://some:pw@127.0.0.1:9/koott', KOOTT_ENV: 'local' };

/** A database that gives `answers`: [pattern, rows or an error]. */
function database(answers = []) {
  const db = { asked: [], ended: 0, made: 0 };
  db.Client = class {
    constructor() { db.made += 1; }
    on() {}
    async connect() {}
    async end() { db.ended += 1; }
    async query(sql, values) {
      db.asked.push([sql, values]);
      const [, rows = []] = answers.find(([pattern]) => pattern.test(sql)) || [];
      if (rows instanceof Error) throw rows;
      return { rows };
    }
  };
  return db;
}
async function ask(argv, answers, env = LOCAL) {
  const db = database(answers);
  const lines = [];
  const code = await run(argv, { env, print: (l) => lines.push(l), Client: db.Client });
  return { code, text: lines.join('\n'), db };
}
const SALARY = /finance_salary_employees/;
const staff = (rows, words = wordsFor(PEOPLE)) => ask(['staff-list', ...words], [[SALARY, rows]]);

describe('staff-list', () => {
  it('everybody is there: capital letters and spaces do not count', async () => {
    const r = await staff([row(0, { name: ' asha  varma', designation: 'Tester' }), row(1, { employee_id: 't 002/Ä,: ' }), row(2)]);
    expect([r.code, r.text]).toEqual([0, `Target: 127.0.0.1:9/koott
The old list: 3 people. The table: 3 rows, 3 active.
  present      3  T-001, T 002/ä,:, T-003
  not active   0
  different    0
  missing      0
Nothing was changed.`]);
  });
  it('a missing one, one who is not active, and a differing field are named by employee id', async () => {
    const missing = await staff([row(0), row(1, { is_active: false })]);
    expect([missing.code, missing.text]).toEqual([1, expect.stringMatching(/present {6}1 {2}T-001\n {2}not active {3}1 {2}T 002\/ä,:\n {2}different {4}0\n {2}missing {6}1 {2}T-003/)]);
    for (const [field, value] of [['name', 'Chitra Das'], ['email', null], ['designation', 'x'], ['location', 'Delhi']]) {
      const r = await staff([row(0), row(1), row(2, { [field]: value })]);
      expect([r.code, r.text]).toEqual([1, expect.stringContaining(`  different    1  T-003 (${field})\n`)]);
      expect(r.text).not.toMatch(HIDDEN);
    }
  });
  it('the words hold employee ids and nothing readable, are other ones each time, and two people in one place do not look alike', () => {
    const [salt, list] = wordsFor(PEOPLE);
    expect([salt, list].join(' ')).toMatch(/^[0-9a-f]{16} T-001:[0-9a-f]{16},T%20002%2F%C3%A4%2C%3A:[0-9a-f]{16},T-003:[0-9a-f]{16}$/);
    expect([salt, list].join(' ')).not.toMatch(HIDDEN);
    expect(wordsFor(PEOPLE)[1]).not.toBe(list);
    const places = list.split(',').map((p) => p.slice(-4));
    expect(new Set(places).size).toBeGreaterThan(1);
  });
  it.each([[[]], [['0'.repeat(16)]], [['x', wordsFor(PEOPLE)[1]]], [[...wordsFor(PEOPLE), 'x']], [['0'.repeat(16), 'T-001:12']], [['0'.repeat(16), `%zz:${'0'.repeat(16)}`]]])('words it cannot read are refused and not repeated: %j', async (words) => {
    const r = await staff([], words);
    expect([r.code, r.text, r.db.made]).toEqual([2, 'Refusing to run: staff-list was given words it does not take. Nothing done.', 0]);
  });
});

describe('reports-waiting', () => {
  const waiting = (n, over = {}) => ({ id: `made-up-${n}`, due: '2026-12-25 10:00', later: false, known: true, partly: false, ...over });
  const reports = (all, rows) => ask(['reports-waiting'], [[/count\(\*\)/, [{ n: all }]], [/email_due_at/, rows]]);
  it('none waits', async () => {
    const r = await reports(7, []);
    expect([r.code, r.text]).toEqual([0, expect.stringContaining('Assessment reports: 7 in all, 0 with a due date.\n  would go out                 0\n  due, but would NOT go out    0\nNothing was changed.')]);
  });
  it('those that would go, later or in part, and one that would not', async () => {
    const r = await reports(9, [waiting(1), waiting(2, { later: true }), waiting(3, { partly: true }), waiting(4, { known: false })]);
    expect(r.code).toBe(1);
    expect(r.text).toContain(`Assessment reports: 9 in all, 4 with a due date.
  would go out                 3, 1 of them only when their time comes
  due, but would NOT go out    1: no report can be made of that kind of assessment
  made-up-1  due 2026-12-25 10:00 IST
  made-up-2  due 2026-12-25 10:00 IST
  made-up-3  due 2026-12-25 10:00 IST  goes only to addresses that do not have it yet
  made-up-4  due 2026-12-25 10:00 IST  would NOT go out
They go out once`);
  });
  it('names 100 at most and counts all', async () => {
    const r = await reports(200, Array.from({ length: 103 }, (_, i) => waiting(i)));
    expect(r.text.match(/made-up-/g)).toHaveLength(100);
    expect(r.text).toContain('would go out                 103\n');
    expect(r.text).toContain('  and 3 more\n');
  });
  it('knows the same kinds as the job, and asks for no name, email or answer', async () => {
    expect([...REPORTS].sort()).toEqual(Object.keys(require('../services/assessmentReportService').COMPOSE).sort());
    const { db } = await reports(1, []);
    expect(db.asked.find(([, values]) => values)).toEqual([expect.stringContaining('where email_due_at is not null order by'), [REPORTS]]);
    expect(db.asked.map(([q]) => q).join('\n').replace(/email_(due_at|sent_to)/g, '')).not.toMatch(/name|email|phone|answers|\*(?!\))/);
  });
});

it('tied-logins: the one file of SQL, by role, counts only', async () => {
  const sql = fs.readFileSync(path.join(__dirname, '../scripts/known-passwords/tied-logins.sql'), 'utf8');
  const r = await ask(['tied-logins'], [[/psychologists/, [{ role: 'admin', therapists: 1, with_another_email: 0 }, { role: 'finance', therapists: 2, with_another_email: 1 }]]]);
  expect(r.db.asked.map(([q]) => q)).toContain(sql);
  expect([r.code, r.text]).toEqual([0, expect.stringContaining('another role: 3\n  admin: 1, of them with another email there: 0\n  finance: 2, of them with another email there: 1\n')]);
  expect((await ask(['tied-logins'])).text).toContain('Therapists tied to a login of another role: 0\n');
});

const EACH = [['staff-list', ...wordsFor(PEOPLE)], ['reports-waiting'], ['tied-logins']];
describe.each(EACH.map((argv) => [argv[0], argv]))('%s', (word, argv) => {
  it('reads in one transaction that Postgres holds to reading, and ends it, also after an error whose text is not shown', async () => {
    for (const fails of [false, true]) {
      const err = Object.assign(new Error('Asha Varma'), { code: '42501' });
      const r = await ask(argv, fails ? [[/from public/, err]] : [[/count\(\*\)::int as n/, [{ n: 0 }]]]); // eslint-disable-line no-await-in-loop
      const asked = r.db.asked.map(([q]) => q);
      expect(asked.slice(0, 3)).toEqual(['begin transaction read only', "set local statement_timeout = '30s'", 'set local row_security = off']);
      expect([asked.at(-1), asked.filter((q) => /^(begin|commit|rollback)/.test(q)).length, r.db.ended]).toEqual(['rollback', 2, 1]);
      if (fails) expect([r.code, r.text]).toEqual([2, 'Target: 127.0.0.1:9/koott\nCANNOT TELL: the database could not be read (42501)']);
    }
  });
  const [REF] = require('../config/env').KNOWN_PRODUCTION_SUPABASE_REFS;
  const production = { DATABASE_URL: 'postgresql://u:pw@db.example.invalid/koott', KOOTT_ENV: 'production', NODE_ENV: 'production' };
  it.each([
    ['no address', {}, [], /DATABASE_URL is not set/],
    ['the live site\'s database', { ...production, DATABASE_URL: `postgresql://postgres:pw@db.${REF}.supabase.co/postgres` }, ['--allow-production'], /production Supabase project/],
    ['production without the flag', production, [], /--allow-production/],
    ['one word more', LOCAL, ['x'], /words it does not take/],
  ])('refuses %s before it connects', async (_, env, more, why) => {
    const r = await ask([...argv, ...more], [], env);
    expect([r.code, r.text, r.db.made]).toEqual([2, expect.stringMatching(why), 0]);
    expect(r.text).not.toMatch(/pw|example\.invalid/);
  });
  it('production with the flag is asked', async () => {
    expect((await ask([...argv, '--allow-production'], [[/count\(\*\)::int as n/, [{ n: 0 }]]], production)).db.made).toBe(1);
  });
});
it.each([[[]], [['dance']], [['constructor']]])('any other word is refused: %j', async (argv) => {
  const r = await ask(argv);
  expect([r.code, r.text, r.db.made]).toEqual([2, expect.stringContaining('one of staff-list, reports-waiting, tied-logins.'), 0]);
});

describe('task.js staff-list, on the Mac', () => {
  let repo;
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))) }).trim();
  const file = 'controllers/financeController.js';
  const commit = (text) => { fs.writeFileSync(path.join(repo, file), text); git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', '--short=7', 'HEAD'); };
  const listOf = (people) => `const DEFAULT_SALARY_EMPLOYEES = [\n${people.map((p) => `  { employee_id: '${p.employeeId}', name: '${p.name}', email: '${p.email}', designation: '${p.designation}', location: '${p.location}' },`).join('\n')}\n];\n`;
  beforeEach(() => { repo = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-ask-')); fs.mkdirSync(path.join(repo, 'controllers')); git('init', '-q'); });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  async function start(target = 'production') {
    const w = createAws(target);
    w.define(w.n.task, 'task', 'x@sha256:good', { dockerLabels: { 'koott.release': 'one-off' }, secrets: [{ name: 'DATABASE_URL', valueFrom: 'x' }] });
    w.files.set(`${w.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: 'koott-b:x', id: 'sha256:good', commit: 'c'.repeat(40) } } }));
    w.param('running', 'api', `koott-${target}-api:7`);
    w.scheduler = () => {};
    const lines = []; const inputs = [];
    const real = w.callAs('a-person');
    const call = (service, op, input, more) => { inputs.push([op, input]); return real(service, op, input, more); };
    const code = await task({ argv: ['staff-list', '--target', target, ...(target === 'production' ? ['--allow-production'] : [])], call, say: (l) => lines.push(l), sleep: w.sleep, now: () => w.time, repo });
    const command = inputs.find(([op]) => op === 'run-task')?.[1].overrides.containerOverrides[0].command;
    return { code, text: lines.join('\n'), inputs, command, records: [...w.files].filter(([k]) => k.includes('/tasks/')).map(([, v]) => String(v)).join('\n') };
  }

  it('gives the task what the command in the image understands; what is shown and noted holds no digest and no name', async () => {
    const at = commit(listOf(PEOPLE));
    commit('// no list\n');
    const r = await start();
    expect(r.code).toBe(0);
    expect(r.command.slice(0, 3)).toEqual(['node', 'scripts/ask-database.js', 'staff-list']);
    expect(r.command).toContain('--allow-production');
    expect(JSON.stringify(r.inputs)).not.toMatch(HIDDEN);
    expect(r.text).toContain(`The old staff list, from git at ${at}: 3 people.`);
    const list = r.command.at(-1);
    expect(list).toMatch(/^T-001:/);
    expect(r.records).toContain('"word": "staff-list"');
    for (const told of [r.text, r.records]) {
      expect(told).not.toMatch(HIDDEN);
      list.split(',').forEach((p) => expect(told).not.toContain(p.split(':')[1]));
      expect(told).not.toContain(r.command.at(-2)); // the salt
    }
    const answered = await ask(r.command.slice(2), [[SALARY, [row(0), row(1), row(2, { location: 'Delhi' })]]]);
    expect([answered.code, answered.text]).toEqual([1, expect.stringContaining('T-003 (location)')]);
  });
  it('a list that does not fit is refused before AWS is asked', async () => {
    commit(listOf(Array.from({ length: 400 }, (_, i) => ({ ...PEOPLE[0], employeeId: `T-${i}` }))));
    const r = await start();
    expect([r.code, r.inputs, r.text]).toEqual([8, [], expect.stringMatching(new RegExp(`Refused: What the task has to be told is \\d+ characters long, and AWS takes about ${MOST_TOLD}\\. Nothing was started\\.$`))]);
  });
  it('no list in this history: refused, not "everybody is there"', async () => {
    commit('// no list\n');
    const r = await start('staging');
    expect([r.code, r.inputs, r.text]).toEqual([8, [], expect.stringMatching(/^Refused: The old staff list could not be read on this Mac: .*whole git history\. Nothing was started\.$/)]);
  });
});
