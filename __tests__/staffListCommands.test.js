/**
 * Story 5.11, requirements 5 and 7: the two commands that read the old staff list out of git.
 * Each case runs on throwaway git repos in a temp folder, whose "old list" is made up. No network,
 * no database, no real repo.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');
const saved = require('../scripts/check-staff-list-saved');

jest.setTimeout(60000);

const ROOT = path.join(__dirname, '..');
const B_FILE = 'controllers/financeController.js';
const F_FILE = 'src/lib/salaryCertificate.js';
const PEOPLE = [['T-001', 'ASHA VARMA', 'asha.v@example.com'], ['T-002', 'Biju N', 'biju@example.com'], ['T-003', 'Chitralekha', 'chitra@example.com']];
const HIDDEN = /asha|varma|biju|chitralekha|dummy person|@example/i;

const B_LIST = `const DEFAULT_SALARY_EMPLOYEES = [\n${PEOPLE.map(([id, name, email]) => `  { employee_id: '${id}', name: '${name}', email: '${email}', designation: 'TESTER', location: 'Kochi, India' },`).join('\n')}\n];\n`;
const F_LIST = `export const DEFAULT_SALARY_EMPLOYEES = [\n${PEOPLE.map(([id, name, email]) => `  { employeeId: '${id}', name: '${name}', designation: 'Tester', email: '${email}' },`).join('\n')}\n].map((e) => ({ ...e }));
export const createDefaultSalaryCertificateData = () => ({\n  employeeName: 'Dummy Person',\n  employeeId: 'T-999',\n  employeeContact: 'dummy@example.com',\n  recipientEmail: 'dummy@example.com',\n});\n`;

let root;
let oldB;
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (repo, file, content) => {
  fs.mkdirSync(path.dirname(path.join(root, repo, file)), { recursive: true });
  fs.writeFileSync(path.join(root, repo, file), content);
};
const commit = (repo) => { git(path.join(root, repo), 'add', '-A'); git(path.join(root, repo), 'commit', '-qm', 'x'); return git(path.join(root, repo), 'rev-parse', 'HEAD'); };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-staff-list-'));
  [['b', B_FILE, B_LIST], ['f', F_FILE, F_LIST]].forEach(([repo, file, list]) => {
    put(repo, file, list);
    git(path.join(root, repo), 'init', '-q');
    const hash = commit(repo);
    if (repo === 'b') oldB = hash;
    put(repo, file, '// no list\n');
    commit(repo);
  });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const cli = (script, args, env = {}) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { encoding: 'utf8', cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
};
const gone = (...args) => cli('check-staff-list-gone.js', [...args, '--koott-b', path.join(root, 'b'), '--koott-f', path.join(root, 'f')]);

describe('check-staff-list-gone', () => {
  it('finds nothing where nothing is left', () => {
    const r = gone('--files', path.join(root, 'b'), '--files', path.join(root, 'f'));
    expect([r.code, r.out]).toEqual([0, expect.stringContaining('Looking for 4 emails, 4 names, 1 sample values.')]);
    expect(r.out).toMatch(/Nothing is left\.\n$/);
  });

  it('finds the whole list at the commit that held it, and prints counts only', () => {
    const r = gone('--files', path.join(root, 'b'), '--at', oldB);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`LEFT    ${B_FILE}: emails 3, names 3\n`);
    expect(r.out).toContain('Different ones met: emails 3 of 4, names 3 of 4, sample values 0 of 1.');
    expect(r.out).not.toMatch(HIDDEN);
  });

  const cases = {
    'a new file git does not know yet': ['b', 'new.js', 'ASHA.V@EXAMPLE.COM', 'emails 1'],
    'an address in a web address': ['b', 'x.html', 'mailto:asha.v%40example.com', 'emails 1'],
    'an address as a script escapes it': ['b', 'x.js', 'asha.v\\u0040example.com', 'emails 1'],
    'a name with other signs between': ['b', 'x.csv', 'Asha-Varma, asha  varma', 'names 2'],
    'a name written together': ['b', 'x.txt', '/profile/ashavarma12', 'names 1'],
    'the last name first': ['b', 'x.csv', 'Varma, Asha', 'names 1'],
    'an initial first, and not a letter of another word': ['b', 'x.txt', 'N. Biju, nbiju, sunbiju, bijunair', 'names 2'],
    'a last and a first name apart': ['b', 'x.json', '{"last_name":"Varma","first_name":"Asha"}', 'names 1'],
    'an address in base64': ['b', 'x.txt', ['', 'x', 'xy'].map((s) => Buffer.from(`${s}asha.v@example.com,`).toString('base64')).join(' '), 'emails 3'],
    'a name in base64, in the address of a web page': ['b', 'x.txt', Buffer.from('{"n":"Asha Varma"}').toString('base64url'), 'names 1'],
    'a first and a last name apart': ['b', 'x.json', '{"first_name":"Asha","last_name":"Varma"}', 'names 1'],
    'a name of one word': ['b', 'x.txt', 'to chitralekha', 'names 1'],
    'the sample person': ['b', 'x.txt', 't-999', 'sample values 1'],
    'a packed file': ['b', 'x.js.gz', zlib.gzipSync('asha.v@example.com'), 'emails 1'],
    // So short a text stays readable when packed: once as it is, once unpacked.
    'a brotli file': ['b', 'x.js.br', zlib.brotliCompressSync(Buffer.from('asha.v@example.com')), 'emails 2'],
    'the text of a PDF': ['b', 'x.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj <<>>\nstream\n'), zlib.deflateSync('(Asha Varma) Tj'), Buffer.from('\nendstream\nendobj\n')]), 'names 1'],
    'a file that is not text': ['b', 'x.png', Buffer.concat([Buffer.from([0x89, 0, 255, 1]), Buffer.from('Asha Varma'), Buffer.from([0, 200])]), 'names 1'],
  };
  it.each(Object.entries(cases))('finds %s', (_, [repo, file, content, counts]) => {
    put(repo, file, content);
    const r = gone('--files', path.join(root, repo));
    expect([r.code, r.out]).toEqual([1, expect.stringContaining(`LEFT    ${file}: ${counts}\n`)]);
    expect(r.out).not.toMatch(HIDDEN);
  });

  it('looks into every file of a built folder, in git or not, and hides a name in a file name', () => {
    put('f', '.gitignore', 'dist\n');
    put('f', 'dist/static/a.js.map', '"asha.v@example.com"');
    put('f', 'dist/asha-varma.webp', 'x');
    expect(gone('--files', path.join(root, 'f')).code).toBe(0);
    const r = gone('--built', path.join(root, 'f', 'dist'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('LEFT    (hidden).webp: names 1\n');
    expect(r.out).toContain('LEFT    static/a.js.map: emails 1\n');
    expect(r.out).not.toMatch(HIDDEN);
  });

  describe('files where a name may stay', () => {
    const allow = (list) => { put('.', 'allowed.json', JSON.stringify(list)); return ['--allowed', path.join(root, 'allowed.json')]; };
    const inData = () => put('b', 'data/therapists.json', '["Asha Varma"]');

    it('one with a reason passes; one more person there, or an address, does not', () => {
      inData();
      const args = ['--files', path.join(root, 'b'), ...allow([{ file: 'data/*.json', people: 1, reason: 'shown on the site' }])];
      expect(gone(...args)).toEqual({ code: 0, out: expect.stringContaining('allowed data/therapists.json: names 1 (shown on the site)') });
      put('b', 'data/therapists.json', '["Asha Varma", "Chitralekha"]');
      expect(gone(...args).code).toBe(1);
      put('b', 'data/therapists.json', '["asha.v@example.com"]');
      expect(gone(...args).code).toBe(1);
    });

    it.each([
      ['no reason', { file: 'data/therapists.json', people: 1 }],
      ['a name in the reason', { file: 'data/therapists.json', people: 1, reason: 'Asha Varma is a therapist' }],
    ])('%s: it does not run', (_, entry) => {
      inData();
      const r = gone('--files', path.join(root, 'b'), ...allow([entry]));
      expect([r.code, r.out]).toEqual([2, expect.stringMatching(/^CANNOT TELL: /m)]);
      expect(r.out).not.toMatch(HIDDEN);
    });

    it('without a list it says so, and every name counts as left', () => {
      inData();
      const r = gone('--files', path.join(root, 'b'));
      expect(r.code).toBe(1);
      expect(r.out).toContain('No list of allowed files was given (--allowed)');
      expect(r.out).toContain('LEFT    data/therapists.json: names 1\n');
    });

    it('no such list stands in this repo: it would tell who was on the old one', () => {
      expect(fs.readdirSync(path.join(ROOT, 'scripts', 'staff-list'))).toEqual(['oldList.js']);
    });
  });

  it.each([
    ['no commit holds the list', () => { fs.rmSync(path.join(root, 'b'), { recursive: true }); put('b', 'a.js', ''); git(path.join(root, 'b'), 'init', '-q'); commit('b'); return ['--files', path.join(root, 'f')]; }],
    ['the folder is empty', () => { fs.mkdirSync(path.join(root, 'empty')); return ['--built', path.join(root, 'empty')]; }],
    ['nothing was named', () => []],
  ])('%s: it cannot tell, and does not say "nothing is left"', (_, args) => {
    const r = gone(...args());
    expect([r.code, r.out]).toEqual([2, expect.stringMatching(/CANNOT TELL: /)]);
    expect(r.out).not.toMatch(HIDDEN);
  });
});

describe('check-staff-list-saved', () => {
  const people = PEOPLE.map(([employeeId, name, email]) => ({ employeeId, name, email, designation: 'TESTER', location: 'Kochi, India' }));
  const row = (i, over = {}) => ({ employee_id: people[i].employeeId, ...people[i], employeeId: undefined, is_active: true, ...over });

  it('sorts everyone into present, not active, different and missing, by employee id', () => {
    expect(saved.compare(people, [row(0, { name: ' asha  varma', designation: 'Tester' }), row(1, { is_active: false, name: 'Chitra Das' })]))
      .toEqual({ present: ['T-001'], notActive: ['T-002'], different: [], missing: ['T-003'] });
    expect(saved.compare(people, [row(0, { email: null, location: 'Delhi' }), row(1), row(1), row(2, { is_active: false }), row(2)]))
      .toEqual({ present: ['T-003'], notActive: [], different: ['T-001 (email, location)', 'T-002 (saved 2 times)'], missing: [] });
  });

  const REF = require('../config/env').KNOWN_PRODUCTION_SUPABASE_REFS[0];
  const elsewhere = 'postgresql://u:pw@db.example.invalid/koott';
  it.each([
    ['no address', {}, /DATABASE_URL is not set/],
    ['the live site\'s database', { DATABASE_URL: `postgresql://postgres:pw@db.${REF}.supabase.co/postgres`, KOOTT_ENV: 'production', NODE_ENV: 'production' }, /production Supabase project/],
    ['a database elsewhere that nobody named', { DATABASE_URL: elsewhere }, /DATABASE_URL is remote|remote database/],
    ['production without the flag', { DATABASE_URL: elsewhere, KOOTT_ENV: 'production', NODE_ENV: 'production' }, /--allow-production/],
  ])('%s: refused before it connects', (_, env, why) => {
    const r = cli('check-staff-list-saved.js', _.startsWith('the live') ? ['--allow-production'] : [], env);
    expect([r.code, r.out]).toEqual([2, expect.stringMatching(why)]);
    expect(r.out).not.toMatch(/pw|example\.invalid/);
  });

  it('reads in a transaction that Postgres holds to reading, and ends it, also after an error', async () => {
    const asked = [];
    const client = (fails) => ({ query: async (sql) => { asked.push(sql.split(' ').slice(0, 4).join(' ')); if (fails && sql.startsWith('select')) throw new Error('x'); return { rows: [1] }; } });
    expect(await saved.readRows(client(false))).toEqual([1]);
    const whole = ['begin transaction read only', 'set local statement_timeout =', 'set local row_security =', 'select employee_id, name, email,', 'rollback'];
    expect(asked.splice(0)).toEqual(whole);
    await expect(saved.readRows(client(true))).rejects.toThrow('x');
    expect(asked).toEqual(whole);
  });

  it('a database that does not answer: it says where it looked, never the login', () => {
    const r = cli('check-staff-list-saved.js', ['--koott-b', path.join(root, 'b')], { DATABASE_URL: 'postgresql://some:pw@127.0.0.1:9/koott', KOOTT_ENV: 'local' });
    expect([r.code, r.out]).toEqual([2, 'Target: 127.0.0.1:9/koott\nCANNOT TELL: could not read the table (ECONNREFUSED)\n']);
  });
});
