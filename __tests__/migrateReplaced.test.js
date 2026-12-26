/**
 * Story 1.2, requirement 1 (R2; AD-16): files that cannot run on every database. scripts/migrate.js
 * REPLACED names each with the later file that does its work there and a condition asked of the
 * database. Condition true: recorded as replaced, not run. False: it runs as any other file. Later
 * file missing: refused. On a real database: deploy/local-aws/prove.js.
 */
const fs = require('fs');
const path = require('path');
const { run, runWithFresh, FRESH_SAYS, readMigrations, REPLACED, LEDGER_SQL, CLOSED_SQL } = require('../scripts/migrate');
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
  const HANDOVER = "select to_regclass('public.old_system_handover') is not null as there";
  const ROW = 'select 1 from public.old_system_handover limit 1';
  /** What koott says about the opening. `no table`, `no row` and the unreadable ones all mean: not opened. */
  const SAYS = {
    'no table': { [HANDOVER]: [{ there: false }] }, 'no row': { [HANDOVER]: [{ there: true }], [ROW]: [] }, opened: { [HANDOVER]: [{ there: true }], [ROW]: [{}] },
  };
  const both = async ({ argv = [], source = {}, fresh = createFakeDb(), says = 'no row', refuse, freshSql, freshHangs, own, dir = tempMigrations(FILE), ...more } = {}) => {
    const lines = []; const seen = [];
    own ||= createFakeDb({ answers: SAYS[says] });
    function Client(options) {
      const name = options.connectionString.split('/').at(-1);
      const c = new (name === 'koott' ? own : fresh).Client(options);
      const query = c.query.bind(c);
      if (name !== 'koott') {
        if (freshSql) c.query = async (sql, ...p) => { if (/try_advisory/.test(sql)) throw new Error(freshSql); return query(sql, ...p); };
        if (freshHangs) c.query = () => new Promise(() => {});
      } else if (refuse) c.query = async (sql, ...p) => { if (sql === ROW) throw Object.assign(new Error(refuse), { code: 'x' }); return query(sql, ...p); };
      const connect = c.connect.bind(c);
      c.connect = async () => { if (options.connectionString.includes('gone')) throw new Error('ECONNREFUSED'); if (options.statement_timeout !== 5000) seen.push(name); return connect(); };
      return c;
    }
    const code = await runWithFresh({ argv, connectionString: 'postgresql://u:p@127.0.0.1:1/koott', dir, Client, replaced: [], out: (l) => lines.push(l), source: { KOOTT_ENV: 'local', FRESH_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/koott_fresh', ...source }, ...more });
    return { code, seen, text: lines.join('\n'), last: lines.at(-1), lines, ran: [ran(fresh), ran(own)] };
  };
  const NOT_OPENED = [['no table', { says: 'no table' }], ['no row', { says: 'no row' }], ['42501', { says: 'opened', refuse: 'permission denied for table old_system_handover' }], ['a timeout', { says: 'opened', refuse: 'canceling statement due to statement timeout' }]];
  const FAULTS = [
    ['not reachable', { source: { FRESH_DATABASE_URL: 'postgresql://gone:p@127.0.0.1:1/koott_fresh' } }, /ECONNREFUSED/],
    ['the wrong name', { source: { FRESH_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/other' } }, /does not name the database koott_fresh/],
    ['no address at all', { source: { FRESH_DATABASE_URL: 'made-up-secret' } }, /DATABASE_URL/],
    ['a failing file', { freshSql: 'made-up fault' }, /made-up fault/],
  ];

  it.each(NOT_OPENED)('not opened (%s): koott_fresh first, and a fault there leaves the database itself untouched', async (_, how) => {
    expect(await both(how)).toMatchObject({ code: 0, seen: ['koott_fresh', 'koott'], ran: [['select 1;'], ['select 1;']] });
    for (const [, fault, why] of FAULTS) {
      const r = await both({ ...how, ...fault });
      expect(r).toMatchObject({ code: 1, last: FRESH_SAYS.stopped, text: expect.stringMatching(why), ran: [[], []] });
      expect(r.seen).not.toContain('koott');
      expect(r.text).not.toContain('made-up-secret');
    }
  });
  it.each([['opened', { says: 'opened' }, []], ...NOT_OPENED.map(([name, how]) => [`${name}, with the word`, how, ['--fresh-may-wait']])])('%s: the database itself first, and a fault at koott_fresh is only said', async (_, how, argv) => {
    const good = await both({ ...how, argv });
    expect(good).toMatchObject({ code: 0, seen: ['koott', 'koott_fresh'], ran: [['select 1;'], ['select 1;']] });
    expect(good.lines).not.toContain(FRESH_SAYS.behind);
    for (const [, fault, why] of FAULTS) expect(await both({ ...how, argv, ...fault })).toMatchObject({ code: 0, last: FRESH_SAYS.behind, text: expect.stringMatching(why), ran: [[], ['select 1;']] });
  });
  it('opened: a koott_fresh that hangs is left after its time, and one is not begun when no time is left', async () => {
    expect(await both({ says: 'opened', freshHangs: true, freshMs: 30 })).toMatchObject({ code: 0, last: FRESH_SAYS.behind, text: expect.stringMatching(/not done within/) });
    const times = [0, 17 * 60000];
    expect(await both({ says: 'opened', now: () => times.shift() })).toMatchObject({ code: 0, seen: ['koott'], last: FRESH_SAYS.behind });
  });
  it('opened: when the database itself fails the run fails, and koott_fresh is not begun', async () => {
    const r = await both({ says: 'opened', dir: tempMigrations({ '0001_a.sql': 'FAIL_HERE;' }) });
    expect(r).toMatchObject({ code: 1, seen: ['koott'], text: expect.stringMatching(/^FAILED 0001_a\.sql/m) });
    expect(r.lines).not.toContain(FRESH_SAYS.behind);
  });
  it('production needs its word before anything is asked', async () => {
    const own = { db: { executed: [] }, Client: class { constructor() { throw new Error('connected'); } } };
    expect(await both({ own, source: { KOOTT_ENV: 'production' } })).toMatchObject({ code: 1, seen: [], text: expect.stringMatching(/Refusing/) });
  });
  it.each([['no address', [], ''], ['no address, with the word', ['--fresh-may-wait'], ''], ['--status', ['--status'], undefined], ['--only', ['--only', 'koott'], undefined], ['--baseline', ['--baseline', '0001_a.sql'], undefined]])('%s: the database itself alone, exactly as before', async (_, argv, address) => {
    const r = await both({ argv, source: address === undefined ? {} : { FRESH_DATABASE_URL: address } });
    expect(r).toMatchObject({ code: 0, seen: ['koott'] });
    expect(r.text).not.toMatch(/fresh/i);
  });
});

it('production: an empty database that upgrade did not make ready is refused, koott_fresh is not, nor any other environment', async () => {
  const at = async (KOOTT_ENV, name, upgraded, ledger = []) => {
    const fake = createFakeDb({ ledger }); fake.db.upgraded = upgraded;
    const code = await run({ argv: [...(name === 'koott_fresh' ? ['--only', name] : []), '--allow-production'], connectionString: `postgresql://u:p@127.0.0.1:1/${name}`, dir: tempMigrations({ '0001_a.sql': 'select 1;', '0002_b.sql': 'select 2;' }), Client: fake.Client, replaced: [], out: () => {}, source: { KOOTT_ENV } });
    return [code, ran(fake).length];
  };
  expect(await at('production', 'koott', false)).toEqual([1, 0]);
  expect(await at('production', 'koott', true)).toEqual([0, 2]);
  expect(await at('production', 'koott_fresh', false)).toEqual([0, 2]);
  expect(await at('local', 'koott', false)).toEqual([0, 2]);
  const { createHash } = require('crypto');
  // Long after the switch the schema production_upgrade is gone; the ledger says that this is no empty database.
  expect(await at('production', 'koott', false, [{ file_name: '0001_a.sql', checksum: createHash('sha256').update('select 1;').digest('hex') }])).toEqual([0, 1]);
});
