/**
 * Story 1.2, requirement 1 (R2; AD-16): files that cannot run on every database. scripts/migrate.js
 * REPLACED names each with the later file that does its work there and a condition asked of the
 * database. Condition true: recorded as replaced, not run. False: it runs as any other file. Later
 * file missing: refused. On a real database: deploy/local-aws/prove.js.
 */
const fs = require('fs');
const path = require('path');
const { run, runWithFresh, readMigrations, REPLACED, LEDGER_SQL, CLOSED_SQL } = require('../scripts/migrate');
const { createFakeDb, tempMigrations } = require('./support/fakeMigrationDb.cjs');

const CONDITION = 'select old_cannot_run as holds';
const ENTRY = { file: '0002_old.sql', by: '0004_new.sql', when: 'its extension is not available', condition: CONDITION };
const FILES = { '0001_a.sql': 'select 1;', '0002_old.sql': 'select 2;', '0003_c.sql': 'select 3;', '0004_new.sql': 'select 4;' };

const dbWhere = (rows) => createFakeDb({ answers: { [CONDITION]: rows } });
async function go(fake, dir, argv = [], replaced = [ENTRY]) {
  const lines = [];
  const code = await run({ argv, connectionString: 'postgresql://u:p@127.0.0.1:1/x', dir, Client: fake.Client, replaced, out: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}
const ran = (fake) => fake.db.executed.map((e) => e.sql);

describe('the condition holds', () => {
  it('records the file as replaced, with its checksum, and runs everything else', async () => {
    const fake = dbWhere([{ holds: true }]);
    const dir = tempMigrations(FILES);
    const { code, text } = await go(fake, dir);
    expect(code).toBe(0);
    expect(ran(fake)).toEqual(['select 1;', 'select 3;', 'select 4;']);
    const row = fake.db.ledger.find((r) => r.file_name === '0002_old.sql');
    expect(row).toMatchObject({ replaced_by: '0004_new.sql', baseline: false, checksum: readMigrations(dir)[1].checksum });
    expect(fake.db.ledger.filter((r) => r.replaced_by)).toHaveLength(1);
    expect(text).toMatch(/^replaced 0002_old\.sql by 0004_new\.sql: its extension is not available$/m);
    expect(text).toMatch(/Applied 3 migration\(s\), recorded 1 as replaced\./);
  });

  it('--status shows it, with none pending; a second run does nothing', async () => {
    const fake = dbWhere([{ holds: true }]);
    const dir = tempMigrations(FILES);
    await go(fake, dir);
    const status = await go(fake, dir, ['--status']);
    expect(status.code).toBe(0);
    expect(status.text).toMatch(/^replaced 0002_old\.sql {2}\(replaced by 0004_new\.sql 2026/m);
    expect(status.text).toMatch(/4 recorded, 0 pending, 1 replaced\./);
    const before = ran(fake).length;
    expect((await go(fake, dir)).text).toMatch(/Nothing to apply/);
    expect(ran(fake)).toHaveLength(before);
  });

  it('a replaced file that changed is still caught by its checksum', async () => {
    const fake = dbWhere([{ holds: true }]);
    const dir = tempMigrations(FILES);
    await go(fake, dir);
    fs.writeFileSync(path.join(dir, '0002_old.sql'), 'select 22;');
    const status = await go(fake, dir, ['--status']);
    expect(status.code).toBe(1);
    expect(status.text).toMatch(/^CHANGED {2}0002_old\.sql/m);
    expect((await go(fake, dir)).code).toBe(1);
  });

  it('refuses when the later file is not in the folder, and records nothing for it', async () => {
    const fake = dbWhere([{ holds: true }]);
    const { '0004_new.sql': _gone, ...rest } = FILES;
    const { code, text } = await go(fake, tempMigrations(rest));
    expect(code).toBe(1);
    expect(text).toMatch(/FAILED 0002_old\.sql: .*0004_new\.sql, is not in the folder/);
    expect(fake.db.ledger.map((r) => r.file_name)).toEqual(['0001_a.sql']);
  });

  it('refuses a "later" file that is not later', async () => {
    const fake = dbWhere([{ holds: true }]);
    expect((await go(fake, tempMigrations(FILES), [], [{ ...ENTRY, by: '0001_a.sql' }])).code).toBe(1);
    expect(fake.db.ledger.some((r) => r.replaced_by)).toBe(false);
  });

  it('refuses, and --status exits 1, when the later file is taken away afterwards', async () => {
    const fake = dbWhere([{ holds: true }]);
    const dir = tempMigrations(FILES);
    await go(fake, dir);
    fs.rmSync(path.join(dir, '0004_new.sql'));
    expect(await go(fake, dir)).toMatchObject({ code: 1, text: expect.stringMatching(/0002_old\.sql \(replaced by 0004_new\.sql\)/) });
    expect((await go(fake, dir, ['--status'])).code).toBe(1);
  });
});

it('the condition does not hold: the file runs, and the row says applied', async () => {
  const fake = dbWhere([{ holds: false }]);
  const { code, text } = await go(fake, tempMigrations(FILES));
  expect(code).toBe(0);
  expect(ran(fake)).toEqual(['select 1;', 'select 2;', 'select 3;', 'select 4;']);
  expect(fake.db.ledger.some((r) => r.replaced_by)).toBe(false);
  expect(text).toMatch(/Applied 4 migration\(s\)\.$/m);
});

it.each([[[]], [[{ holds: null }]], [[{ holds: 'true' }]]])('a condition that does not answer true or false stops the run: %j', async (rows) => {
  const fake = dbWhere(rows);
  const { code, text } = await go(fake, tempMigrations(FILES));
  expect(code).toBe(1);
  expect(text).toMatch(/did not answer true or false/);
  expect(ran(fake)).toEqual(['select 1;']);
});

describe('service_role without BYPASSRLS', () => {
  it('gets one policy per table that has none; --status exits 1 until it does', async () => {
    const fake = createFakeDb({ closed: ['clients', 'sessions'] });
    const dir = tempMigrations({ '0001_a.sql': 'select 1;' });
    const before = await go(fake, dir, ['--status']);
    expect(before).toMatchObject({ code: 1, text: expect.stringMatching(/service_role sees no rows in: clients, sessions/) });
    expect((await go(fake, dir)).text).toMatch(/Gave service_role a policy on 2 table\(s\)/);
    expect(fake.db.policies).toEqual(['clients', 'sessions'].map((t) => `create policy service_role_all on public."${t}" for all to service_role using (true) with check (true)`));
    expect((await go(fake, dir, ['--status'])).code).toBe(0);
    await go(fake, dir);
    expect(fake.db.policies).toHaveLength(2);
  });

  it('asks for a policy of service_role itself, on every command and row, and only without BYPASSRLS', () => {
    ['not r.rolbypassrls', 'r.oid = any(p.polroles)', "p.polcmd = '*'", 'p.polpermissive', "pg_get_expr(p.polqual, p.polrelid) = 'true'"].forEach((part) => expect(CLOSED_SQL).toContain(part));
    expect(CLOSED_SQL).not.toContain('polname');
  });

  it('with it (Supabase), nothing is added', async () => {
    const fake = createFakeDb();
    await go(fake, tempMigrations(FILES), [], []);
    expect(fake.db.policies).toBeUndefined();
  });
});

describe('the real list', () => {
  const names = readMigrations().map((f) => f.name);

  it('is short: 0017 by 0060 on production\'s table, 0037 by 0059 where pg_net is not available', () => {
    expect(REPLACED.map((e) => [e.file, e.by])).toEqual([
      ['0017_screenings.sql', '0060_assessment_submissions_one_shape.sql'], ['0037_listing_changed_webhook.sql', '0059_listing_changes_outbox.sql'],
    ]);
    expect(REPLACED[1].condition).toMatch(/pg_available_extensions where name = 'pg_net'/);
  });

  it('names files that exist, each replaced by a later one that is not replaced itself', () => {
    REPLACED.forEach((e) => {
      expect(names).toEqual(expect.arrayContaining([e.file, e.by]));
      expect(e.by > e.file).toBe(true);
      expect(REPLACED.some((other) => other.file === e.by)).toBe(false);
      expect(e.when).toBeTruthy();
    });
  });

  it('adds its column to a ledger that is already there', () => {
    expect(LEDGER_SQL).toMatch(/alter table public\.schema_migrations add column if not exists replaced_by text;/);
  });
});

describe('where the files alone would make the wrong database', () => {
  const upgraded = (yes) => { const fake = createFakeDb(); fake.db.upgraded = yes; return fake; };
  it('--after-upgrade: nothing runs, and no ledger is made, before scripts/production-upgrade', async () => {
    const fake = upgraded(false);
    const { code, text } = await go(fake, tempMigrations({ '0001_a.sql': 'select 1;' }), ['--after-upgrade'], []);
    expect([code, ran(fake)]).toEqual([1, []]);
    expect(text).toMatch(/not production's structure, upgraded\. First: scripts\/production-upgrade\/rebuild\.js/);
    expect((await go(upgraded(true), tempMigrations({ '0001_a.sql': 'select 1;' }), ['--after-upgrade'], [])).code).toBe(0);
  });
  it('--only: another database is refused before it connects', async () => {
    const never = { Client: class { constructor() { throw new Error('connected'); } } };
    expect(await go(never, tempMigrations({}), ['--only', 'koott_fresh'])).toMatchObject({ code: 1, text: expect.stringMatching(/does not name the database koott_fresh/) });
    expect((await go(never, tempMigrations({}), ['--only'])).code).toBe(1);
    expect((await go(upgraded(false), tempMigrations({ '0001_a.sql': 'select 1;' }), ['--only', 'x'], [])).code).toBe(0);
  });
});

describe('koott_fresh goes along with every run while its address is stored', () => {
  const FILE = { '0001_a.sql': 'select 1;' };
  const both = async ({ argv = [], source = {}, fresh = createFakeDb(), own = createFakeDb(), dir = tempMigrations(FILE) } = {}) => {
    const lines = []; const seen = [];
    function Client(options) { const name = options.connectionString.split('/').at(-1); seen.push(name); return new (name === 'koott' ? own : fresh).Client(options); }
    const code = await runWithFresh({ argv, connectionString: 'postgresql://u:p@127.0.0.1:1/koott', dir, Client, replaced: [], out: (l) => lines.push(l), source: { KOOTT_ENV: 'local', FRESH_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/koott_fresh', ...source } });
    return { code, seen, text: lines.join('\n'), ran: [ran(fresh), ran(own)] };
  };
  it('first there, then the database itself; and only there what only it lacks', async () => {
    expect(await both()).toMatchObject({ code: 0, seen: ['koott_fresh', 'koott'], ran: [['select 1;'], ['select 1;']] });
    const own = createFakeDb(); const dir = tempMigrations(FILE);
    await go(own, dir, [], []);
    const later = await both({ own, dir });
    expect(later).toMatchObject({ code: 0, ran: [['select 1;'], ['select 1;']] });
    expect(later.text).toMatch(/Applied 1 migration[^]*Nothing to apply/);
  });
  it('what fails there leaves the database itself untouched', async () => {
    const r = await both({ dir: tempMigrations({ '0001_a.sql': 'FAIL_HERE;' }) });
    expect(r).toMatchObject({ code: 1, seen: ['koott_fresh'], ran: [expect.anything(), []] });
    expect(r.text).toMatch(/FAILED 0001_a\.sql[^]*the database itself was not touched/);
  });
  it('an address that names another database is refused, before anything connects', async () => {
    expect(await both({ source: { FRESH_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/other' } })).toMatchObject({ code: 1, seen: [], text: expect.stringMatching(/does not name the database koott_fresh/) });
  });
  it('production needs its word for both', async () => {
    expect(await both({ source: { KOOTT_ENV: 'production' } })).toMatchObject({ code: 1, seen: [] });
    expect(await both({ source: { KOOTT_ENV: 'production' }, argv: ['--allow-production'] })).toMatchObject({ code: 0, seen: ['koott_fresh', 'koott'] });
  });
  it.each([['no address', [], ''], ['--status', ['--status'], undefined], ['--only', ['--only', 'koott'], undefined], ['--baseline', ['--baseline', '0001_a.sql'], undefined]])('%s: the database itself alone', async (_, argv, address) => {
    expect(await both({ argv, source: address === undefined ? {} : { FRESH_DATABASE_URL: address } })).toMatchObject({ code: 0, seen: ['koott'] });
  });
});
