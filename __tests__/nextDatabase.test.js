/** @jest-environment node */
/**
 * Story 2.3: the database of another try after a return (scripts/database-copy/nextDatabase.js). Two made-up databases
 * behind a made-up `pg`; the scripts it calls are given. The whole way on a real server: deploy/local-aws/onceProof.js next.
 */
const http = require('http');
const { run, STEPS } = require('../scripts/database-copy/nextDatabase');
const { TABLES } = require('../scripts/database-copy/sides');

const ENV = { KOOTT_ENV: 'production', NODE_ENV: 'production', ADMIN_DATABASE_URL: 'postgresql://admin:made-up-1@db.example:5432/postgres?sslmode=require', DATABASE_URL: 'postgresql://koott_owner:made-up-2@db.example:5432/koott?sslmode=require' };

/** `is`: { db, made, copy, feed, notes, opened, rows, upgraded, tables, leads }. → { code, text, steps, asked } */
async function go(is = {}, { env = ENV, argv = ['--allow-production'], fails } = {}) {
  const s = { db: 'koott', made: false, copy: false, feed: false, notes: [], opened: false, rows: [], closed: true, upgraded: false, tables: [], leads: null, ...is };
  const [lines, steps, wrote] = [[], [], []];
  class Client {
    constructor({ connectionString }) { this.name = new URL(connectionString).pathname.slice(1); }
    on() {} async connect() {} async end() {}
    async query(sql) {
      const one = (row) => ({ rows: [row], rowCount: 1 });
      if (/as made/.test(sql)) return one({ db: s.db, made: s.made, copy: s.copy, feed: s.feed });
      if (/copy_notes'?\)|\$1\) is not null/.test(sql)) return one({ yes: true });
      if (/from production_upgrade\.copy_notes/.test(sql)) return { rows: s.notes.map((what) => ({ what, at: new Date(0), moment: 'x', details: {} })) };
      if (/to_regclass\('public\.old_system_handover'\)/.test(sql)) return one({ yes: s.opened });
      if (/from public\.old_system_handover/.test(sql)) return one({ moment: 'x' });
      if (/from pg_trigger/.test(sql)) return { rows: TABLES.map((t) => ({ t, on: s.closed || t !== 'sessions' })) };
      if (/current_database\(\) as db/.test(sql)) return one({ db: s.leads || this.name });
      if (/to_regclass\('production_upgrade\.state'\)/.test(sql)) return one({ yes: s.upgraded });
      if (/from pg_class/.test(sql)) return { rows: s.tables.map((t) => ({ t })) };
      const table = /^select 1 from public\."(\w+)"/.exec(sql)?.[1];
      if (table) return { rows: [], rowCount: s.rows.some((r) => r === table || (r === 'Razorpay fees' && table === 'expense_categories' && !sql.includes("where name is distinct from 'Razorpay fees'"))) ? 1 : 0 };
      if (/^\s*(select set_config|discard all)/.test(sql)) return one({});
      wrote.push(`${this.name}: ${sql}`);
      throw new Error('a statement of its own');
    }
  }
  const given = Object.fromEntries(Object.keys(STEPS).map((name) => [name, async (o) => {
    steps.push([name, o.argv.filter((a) => a !== '--allow-production').join(' '), new URL(o.env.DATABASE_URL).pathname, o.env.DB_NAME || o.env.FRESH_DATABASE_URL?.replace(/.*\/(\w+)\?.*/, '$1') || ''].join('|'));
    expect(o.argv).toContain('--allow-production');
    return name === fails ? 1 : 0;
  }]));
  const code = await run({ argv, env, out: (l) => lines.push(l), Client, steps: given });
  expect(wrote).toEqual([]);
  expect(lines.join('\n')).not.toMatch(/made-up|postgresql:/);
  return { code, text: lines.join('\n'), steps };
}
const ALL = ['bootstrap||/koott_next|koott_next', 'rebuild||/koott_next|', 'upgrade||/koott_next|', 'rights|--database=koott_next|/koott_next|',
  'migrate|--after-upgrade --only koott_next|/koott_next|', 'doors|jobs shut|/koott_next|', 'doors|bookings shut|/koott_next|', 'check||/koott_next|koott_fresh'];

it.each([
  ['after a way back that followed the opening', { opened: true, notes: ['returned'] }],
  ['after a try that ended before the opening', {}],
])('every step names koott_next and no other, in this order: %s', async (_, is) => {
  const r = await go(is);
  expect([r.code, r.steps]).toEqual([0, ALL]);
  expect(r.text).toMatch(/koott_next is ready: production's structure, no row, both doors shut\. koott is still the database in use\./);
});

it.each([
  ['cut off after the structure', { made: true, tables: ['clients'] }, ALL.filter((s) => !/^rebuild/.test(s))],
  ['cut off between migrations 0027 and 0067', { made: true, tables: ['clients', 'expense_categories'], upgraded: true, rows: ['Razorpay fees'] }, ALL.filter((s) => !/^(rebuild|upgrade)/.test(s))],
  ['cut off after the upgrade, or run again', { made: true, tables: ['clients'], upgraded: true }, ALL.filter((s) => !/^(rebuild|upgrade)/.test(s))],
])('goes on where it stood: %s', async (_, is, steps) => {
  expect(await go(is)).toMatchObject({ code: 0, steps });
});

it.each([
  ['koott_next is in use: no third try', { db: 'koott_next', made: true }, /koott_next is the database in use.*third name.*Call the builder/],
  ['koott_fresh is stored as the one in use', { db: 'koott_fresh' }, /says that it is koott_fresh, not koott/],
  ['the site is open on koott', { opened: true }, /the site was opened on koott, and no way back to the old system ended there since .*back\.js end --going-back/],
  ['a way back ended, and the site takes writes here all the same', { opened: true, notes: ['returned'], closed: false }, /the site is open on koott: its tables take writes.*copy\.js close/],
  ['Koott gave the way back up and stays here', { opened: true, notes: ['way_back_given_up', 'old_side'] }, /no way back to the old system ended there since/],
  ['the way back still has its slot', { opened: true, notes: ['returned'], feed: true }, /First: .*back\.js end --going-back\./],
  ['a point is still marked for it', { notes: ['back_marked'] }, /First: .*back\.js end\./],
  ['the earlier copy still stands', { opened: true, notes: ['returned'], copy: true }, /copy\.js remove/],
  ['koott_next holds rows', { made: true, upgraded: true, tables: ['clients', 'sessions'], rows: ['sessions'] }, /already holds rows, such as in sessions\. It is left as it is/],
  ['koott_next holds a kind of expense that is not the migration\'s', { made: true, upgraded: true, tables: ['expense_categories'], rows: ['expense_categories'] }, /already holds rows, such as in expense_categories/],
  ['the address leads to another one', { made: true, leads: 'koott' }, /leads to koott/],
])('refused, and nothing is begun: %s', async (_, is, why) => {
  const r = await go(is);
  expect([r.code, r.steps]).toEqual([1, []]);
  expect(r.text).toMatch(why);
  expect(r.text).not.toMatch(/is ready/);
});

it('a step that fails ends it, and it says that koott was not touched', async () => {
  const r = await go({}, { fails: 'migrate' });
  expect([r.code, r.steps]).toEqual([1, ALL.slice(0, 5)]);
  expect(r.text).toMatch(/NOT ready: migrate did not end well\. koott was not touched\./);
});

it('with rows there, it names the way for a new migration on the beta', async () => {
  const r = await go({ made: true, upgraded: true, tables: ['sessions'], rows: ['sessions'] });
  expect(r.text).toMatch(/copy migrate --next --target staging\. Else call the builder/);
});

it.each([
  ['a word it does not know', { argv: ['--database=x', '--allow-production'] }, /unknown argument/],
  ['production without the word of the user', { argv: [] }, /Refusing: /],
  ['no address of the admin', { env: { ...ENV, ADMIN_DATABASE_URL: '' } }, /ADMIN_DATABASE_URL is not set/],
])('refused before anything connects: %s', async (_, how, why) => {
  const r = await go({}, how);
  expect([r.code, r.steps]).toEqual([1, []]);
  expect(r.text).toMatch(why);
});

describe('copy.js start asks the database API which database it reads', () => {
  const { sameForTheSite, newSideReady } = require('../scripts/database-copy/start');
  let server; let answer;
  beforeAll((done) => { server = http.createServer((req, res) => { answer(req, res); }).listen(0, '127.0.0.1', done); });
  afterAll((done) => { server.close(done); });
  const env = () => ({ DATABASE_API_URL: `http://127.0.0.1:${server.address().port}`, DATABASE_API_KEY: 'made-up-key' });
  const fresh = (rowCount) => ({ query: jest.fn(async () => ({ rowCount })) });
  const row = { file_name: '0001_x.sql', applied_at: '2026-12-26T10:00:00.123456+00:00' };

  it('goes on when it is the same one, asked by the moment of its last migration', async () => {
    const asked = [];
    answer = (req, res) => { asked.push(`${req.url} ${req.headers.authorization}`); res.end(JSON.stringify([row])); };
    const side = fresh(1);
    await expect(sameForTheSite(side, env())).resolves.toBeUndefined();
    expect(asked).toEqual(['/schema_migrations?select=file_name,applied_at&order=applied_at.desc&limit=1 Bearer made-up-key']);
    expect(side.query.mock.calls[0][1]).toEqual([row.file_name, row.applied_at]);
  });
  it('refuses another one, and one that does not answer', async () => {
    answer = (req, res) => res.end(JSON.stringify([row]));
    await expect(sameForTheSite(fresh(0), env())).rejects.toThrow(/reads another database than DATABASE_URL names.*PGRST_DB_URI/);
    answer = (req, res) => { res.statusCode = 503; res.end('{}'); };
    await expect(sameForTheSite(fresh(1), env())).rejects.toThrow(/did not say which database it reads/);
  });
  it('is not asked where no address of it is given, as before the first release', async () => {
    const side = fresh(0);
    await sameForTheSite(side, {});
    expect(side.query).not.toHaveBeenCalled();
    expect(newSideReady.toString()).toMatch(/sameForTheSite\(fresh, env\)/); // what follows from it: onceProof.js next
  });
});
