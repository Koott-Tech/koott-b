/**
 * Story 13.4c, requirement 1 (R4; CH-13; AD-16): one runner with a ledger. scripts/migrate.js
 * applies, in file-name order, every file not yet in public.schema_migrations, each in its own
 * transaction with its ledger row (name, SHA-256 checksum, time); a `concurrently` file runs
 * statement by statement outside a transaction; a failure names the file, records nothing for
 * it and exits 1; a second run applies nothing and exits 0; the ledger is created when missing,
 * with RLS on and no policies.
 *
 * `pg` is never loaded: a fake client plays the database (support/fakeMigrationDb.cjs).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { run, LEDGER_SQL, BROKEN_SQL, splitStatements } = require('../scripts/migrate');
const { createFakeDb, tempMigrations } = require('./support/fakeMigrationDb.cjs');

const URL_LOCAL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s)).digest('hex');

const FILES = {
  '0001_first.sql': 'create table if not exists a (id int);\nalter table a enable row level security;\n',
  '0003_beta.sql': 'alter table a add column if not exists b text;\n',
  '0002_second.sql': 'create table if not exists b (id int);\nalter table b enable row level security;\n',
  '0003_alpha.sql': 'alter table a add column if not exists c text;\n',
  'README.txt': 'not a migration',
  '_recover_query.sql': 'select 1;',
};

async function go(db, dir, argv = []) {
  const lines = [];
  const code = await run({ argv, connectionString: URL_LOCAL, dir, Client: db.Client, out: (l) => lines.push(l) });
  return { code, lines, text: lines.join('\n') };
}

describe('scripts/migrate.js applies from a ledger', () => {
  test('applies every unrecorded file in file-name order, each in its own transaction, recording name, checksum and time', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    const { code, text } = await go(fake, dir);

    expect(code).toBe(0);
    const names = fake.db.ledger.map((r) => r.file_name);
    expect(names).toEqual(['0001_first.sql', '0002_second.sql', '0003_alpha.sql', '0003_beta.sql']);
    fake.db.ledger.forEach((r) => {
      expect(r.checksum).toBe(sha(FILES[r.file_name]));
      expect(r.applied_at).toBeInstanceOf(Date);
      expect(r.baseline).toBe(false);
    });
    // Files run whole, inside a transaction, in order; nothing that is not NNNN_name.sql runs.
    expect(fake.db.executed.map((e) => e.sql)).toEqual(names.map((n) => FILES[n].trim()));
    expect(fake.db.executed.every((e) => e.inTx)).toBe(true);
    expect(text).toMatch(/Applied 4 migration\(s\)/);
  });

  test('a second run with nothing new applies nothing and exits 0', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir);
    const before = fake.db.executed.length;

    const second = await go(fake, dir);
    expect(second.code).toBe(0);
    expect(fake.db.executed.length).toBe(before);
    expect(fake.db.ledger).toHaveLength(4);
    expect(second.text).toMatch(/Nothing to apply/);
  });

  test('applies only the files added since the last run', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir);
    fs.writeFileSync(path.join(dir, '0004_new.sql'), 'alter table b add column if not exists d text;\n');
    fake.db.executed.length = 0;

    const { code } = await go(fake, dir);
    expect(code).toBe(0);
    expect(fake.db.executed.map((e) => e.sql)).toEqual(['alter table b add column if not exists d text;']);
    expect(fake.db.ledger.map((r) => r.file_name)).toContain('0004_new.sql');
  });

  test('a failure stops at that file, names it, records nothing for it, and exits 1', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations({
      '0001_ok.sql': 'select 1;',
      '0002_broken.sql': 'alter table a FAIL_HERE;',
      '0003_after.sql': 'select 3;',
    });
    const { code, text } = await go(fake, dir);

    expect(code).toBe(1);
    expect(text).toMatch(/FAILED 0002_broken\.sql/);
    expect(fake.db.ledger.map((r) => r.file_name)).toEqual(['0001_ok.sql']);
    expect(fake.db.executed.map((e) => e.sql)).not.toContain('select 3;');

    // Fixed, a re-run applies the broken file and what follows it.
    fs.writeFileSync(path.join(dir, '0002_broken.sql'), 'select 2;');
    const again = await go(fake, dir);
    expect(again.code).toBe(0);
    expect(fake.db.ledger.map((r) => r.file_name)).toEqual(['0001_ok.sql', '0002_broken.sql', '0003_after.sql']);
  });

  test('a file with a `concurrently` statement runs statement by statement outside a transaction (as db-apply.js did for 0024)', async () => {
    const sql = [
      '-- 0024-style: indexes built without locking the table',
      'create index concurrently if not exists a_b_idx',
      '  on public.a (b);',
      '',
      '-- second',
      'create index concurrently if not exists a_c_idx on public.a (c);',
      '',
    ].join('\n');
    const fake = createFakeDb();
    const dir = tempMigrations({ '0001_plain.sql': 'select 1;', '0002_speed_indexes.sql': sql });
    const { code } = await go(fake, dir);

    expect(code).toBe(0);
    const conc = fake.db.executed.filter((e) => /concurrently/.test(e.sql));
    expect(conc.map((e) => e.sql)).toEqual([
      'create index concurrently if not exists a_b_idx\n  on public.a (b)',
      'create index concurrently if not exists a_c_idx on public.a (c)',
    ]);
    expect(conc.every((e) => e.inTx === false)).toBe(true);
    expect(fake.db.ledger.map((r) => r.file_name)).toEqual(['0001_plain.sql', '0002_speed_indexes.sql']);
    expect(fake.db.ledger[1].checksum).toBe(sha(sql));
  });

  test('a `concurrently` file that fails part-way records nothing for it', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations({
      '0001_idx.sql': 'create index concurrently if not exists x on a (b);\ncreate index concurrently FAIL_HERE;\n',
    });
    const { code, text } = await go(fake, dir);
    expect(code).toBe(1);
    expect(text).toMatch(/FAILED 0001_idx\.sql/);
    expect(fake.db.ledger).toEqual([]);
  });

  test('creates the ledger when missing, with RLS on, no policies, and no access for anon / authenticated', async () => {
    const fake = createFakeDb();
    expect(fake.db.ledgerExists).toBe(false);
    await go(fake, tempMigrations({ '0001_x.sql': 'select 1;' }));
    expect(fake.db.ledgerExists).toBe(true);

    expect(LEDGER_SQL).toMatch(/create table if not exists public\.schema_migrations/);
    expect(LEDGER_SQL).toMatch(/file_name\s+text primary key/);
    expect(LEDGER_SQL).toMatch(/checksum\s+text not null/);
    expect(LEDGER_SQL).toMatch(/applied_at\s+timestamptz not null default now\(\)/);
    expect(LEDGER_SQL).toMatch(/alter table public\.schema_migrations enable row level security/);
    expect(LEDGER_SQL).toMatch(/revoke all on table public\.schema_migrations from anon, authenticated/);
    expect(LEDGER_SQL).not.toMatch(/create policy/i);
  });

  test('refuses to apply onto a database with tables and an empty ledger (baseline it first)', async () => {
    const fake = createFakeDb({ tables: 40 });
    const { code, text } = await go(fake, tempMigrations({ '0001_x.sql': 'select 1;' }));
    expect(code).toBe(1);
    expect(text).toMatch(/Baseline it first/);
    expect(fake.db.executed).toEqual([]);
    expect(fake.db.ledger).toEqual([]);
  });

  test('production\'s structure made ready by scripts/production-upgrade: every migration runs on it', async () => {
    const fake = createFakeDb({ tables: 41 });
    fake.db.upgraded = true;
    const { code } = await go(fake, tempMigrations({ '0001_x.sql': 'select 1;' }));
    expect(code).toBe(0);
    expect(fake.db.ledger.map((r) => r.file_name)).toEqual(['0001_x.sql']);
  });

  test('no DATABASE_URL: exits 1 without connecting', async () => {
    const fake = createFakeDb();
    const lines = [];
    const code = await run({ argv: [], connectionString: undefined, dir: tempMigrations({}), Client: fake.Client, out: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(fake.db.connections).toBe(0);
    expect(lines.join('\n')).toMatch(/DATABASE_URL is not set/);
  });

  test('splits a file into statements, dropping comment lines', () => {
    expect(splitStatements('-- c\nselect 1;\nselect 2;\n')).toEqual(['select 1', 'select 2']);
  });

  test('the real migrations folder: every file is read, the two 0003 files in name order', () => {
    const { readMigrations } = require('../scripts/migrate');
    const names = readMigrations().map((f) => f.name);
    expect(names[0]).toBe('0001_initial_schema.sql');
    expect(names.indexOf('0003_discount_coupons.sql')).toBeLessThan(names.indexOf('0003_psychologist_card_intro.sql'));
    expect(names.some((n) => n.startsWith('_'))).toBe(false);
  });
});

describe('beside other work (story 1.2)', () => {
  const LIMITS = { lockMs: 3000, lockPollMs: 1000, tableMs: 3000, tries: 3, pauseMs: 4000 };
  const beside = async (opts, files, argv = []) => {
    const fake = createFakeDb(opts);
    const slept = [];
    const lines = [];
    const code = await run({
      argv, connectionString: URL_LOCAL, dir: tempMigrations(files), Client: fake.Client, out: (l) => lines.push(l), limits: LIMITS, sleep: async (ms) => { slept.push(ms); },
    });
    return { code, text: lines.join('\n'), db: fake.db, slept, ledger: fake.db.ledger.map((r) => r.file_name) };
  };

  test('another runner at work: asks again and again, never waiting inside a query, then runs', async () => {
    const r = await beside({ lockBusy: 2 }, { '0001_a.sql': 'select 1;' });
    expect(r).toMatchObject({ code: 0, slept: [1000, 1000], ledger: ['0001_a.sql'] });
    expect(r.text.match(/Another migration run is at work/g)).toHaveLength(1);
    expect(r.db).toMatchObject({ lockAsks: 3, unlocks: 1 });
  });

  test.each([[[]], [['--status']]])('another runner that never ends: stops with a clear message, having done nothing (%j)', async (argv) => {
    const r = await beside({ lockBusy: Infinity }, { '0001_a.sql': 'select 1;' }, argv);
    expect(r).toMatchObject({ code: 1, ledger: [], slept: [1000, 1000, 1000] });
    expect(r.text).toMatch(/Stopped: another migration run has held the lock for .* This one did nothing\./);
    expect(r.text).toMatch(/pg_stat_activity/);
    expect([r.db.executed, r.db.ledgerExists, r.db.unlocks]).toEqual([[], false, undefined]);
  });

  test('a file in a transaction waits 3 s at most for a table, and tries again', async () => {
    const r = await beside({ held: 2, emptyLedger: true }, { '0001_a.sql': 'alter table a HELD_HERE;' });
    expect(r).toMatchObject({ code: 0, slept: [4000, 4000], ledger: ['0001_a.sql'] });
    expect(r.db.lockTimeouts).toEqual(Array(3).fill({ sql: "set local lock_timeout = '3000ms'", inTx: true }));
    expect(r.text).toMatch(/waiting 0001_a\.sql: .*try 2 of 3 in 4 s/);
  });

  test('a table that stays held: names the file, records nothing for it, exits 1', async () => {
    const r = await beside({ held: Infinity }, { '0001_a.sql': 'alter table a HELD_HERE;', '0002_b.sql': 'select 2;' });
    expect(r).toMatchObject({ code: 1, ledger: [], slept: [4000, 4000] });
    expect(r.text).toMatch(/FAILED 0001_a\.sql: other work held a table it needs, 3 tries of 3 s/);
    expect(r.db.executed.map((e) => e.sql)).not.toContain('select 2;');
  });

  test('another error is not tried again', async () => {
    const r = await beside({}, { '0001_a.sql': 'FAIL_HERE;' });
    expect(r).toMatchObject({ code: 1, slept: [] });
    expect(r.db.executed).toHaveLength(1);
  });

  const INDEX = { '0001_i.sql': 'create index concurrently if not exists a_idx on a (b);' };
  test('a `concurrently` file has no such limit', async () => {
    const r = await beside({}, INDEX);
    expect([r.code, r.db.executed.map((e) => e.inTx)]).toEqual([0, [false]]);
    expect(r.db.lockTimeouts.every((l) => l.inTx)).toBe(true); // the ledger's own, never the session's
  });

  test('a half-built index stops a run before anything and --status, and names its repair', async () => {
    for (const argv of [[], ['--status']]) {
      const r = await beside({ invalid: ['a_idx', 'b_idx_ccnew1'] }, INDEX, argv); // eslint-disable-line no-await-in-loop
      expect(r).toMatchObject({ code: 1, ledger: [] });
      expect(r.db.executed).toEqual([]);
      expect(r.text).toMatch(/Index a_idx on public\.a is half-built.*Repair it: reindex index concurrently public\.a_idx;/);
      expect(r.text).toMatch(/Repair it: drop index concurrently public\.b_idx_ccnew1;/); // left by a stopped reindex
    }
  });

  test('a file that leaves a half-built index is not recorded', async () => {
    const r = await beside({ breaks: { a_idx: 'a_idx' } }, INDEX);
    expect(r).toMatchObject({ code: 1, ledger: [] });
    expect(r.text).toMatch(/FAILED 0001_i\.sql: Index a_idx/);
  });

  test('tells PostgREST after it applied something, a failed run too, and not when there was nothing to do', async () => {
    const told = (r) => r.db.told;
    const files = { '0001_a.sql': 'select 1;' };
    expect(told(await beside({}, files))).toEqual([{ inTx: false }]);
    expect(told(await beside({}, { ...files, '0002_b.sql': 'FAIL_HERE;' }))).toEqual([{ inTx: false }]);
    expect(told(await beside({}, {}))).toBeUndefined();
  });

  test('a deadlock is tried again like a held table', async () => {
    const r = await beside({ held: 1, heldCode: '40P01' }, { '0001_a.sql': 'alter table a HELD_HERE;' });
    expect(r).toMatchObject({ code: 0, slept: [4000], ledger: ['0001_a.sql'] });
    expect(r.text).toMatch(/waiting 0001_a\.sql: it and other work waited for each other; try 2 of 3 in 4 s/);
  });

  test('an index another session is still building: says wait, never a repair', async () => {
    for (const argv of [[], ['--status']]) {
      const r = await beside({ invalid: ['a_idx'], building: true }, INDEX, argv); // eslint-disable-line no-await-in-loop
      expect(r).toMatchObject({ code: 1, ledger: [] });
      expect(r.text).toMatch(/Index a_idx on public\.a is not ready: another session is building an index there\. Wait/);
      expect(r.text).not.toMatch(/reindex|drop index|half-built/);
    }
    expect(BROKEN_SQL).toContain('p.relid = i.indrelid or p.relid is null');
  });

  describe('the ledger table', () => {
    const A = { '0001_a.sql': 'select 1;' };
    const row = [{ file_name: '0001_a.sql', checksum: sha('select 1;') }];

    test('is left alone when it is whole', async () => {
      const r = await beside({ ledger: row }, A);
      expect([r.code, r.db.ledgerMade]).toEqual([0, []]);
    });
    test.each([['missing', {}], ['an older one', { oldLedger: true, ledger: row }]])('%s: made in a transaction, with the 3 s limit', async (_, opts) => {
      const r = await beside(opts, A);
      expect([r.code, r.db.ledgerMade]).toEqual([0, [{ inTx: true }]]);
      expect(r.db.lockTimeouts[0]).toEqual({ sql: "set local lock_timeout = '3000ms'", inTx: true });
    });
    test.each([['missing', {}, /0 recorded, 1 pending/], ['an older one', { oldLedger: true, ledger: row }, /1 recorded, 0 pending/]])('%s: --status reads what is there and changes nothing', async (_, opts, said) => {
      const r = await beside(opts, A, ['--status']);
      expect([r.code, r.db.ledgerMade, r.db.executed]).toEqual([0, [], []]);
      expect(r.text).toMatch(said);
    });
  });

  describe('the connection drops', () => {
    const WHOLE = { emptyLedger: true }; // so the first commit is the file's own
    const TWO = { '0001_a.sql': 'select 1;', '0002_b.sql': 'select 2;' };

    test('while a file runs: nothing was recorded for it, and it says so', async () => {
      const r = await beside({ dropAt: /^select 2/ }, TWO);
      expect(r).toMatchObject({ code: 1, ledger: ['0001_a.sql'] });
      expect(r.text).toMatch(/FAILED 0002_b\.sql: the connection dropped \(Connection terminated unexpectedly\)\nNothing was recorded for 0002_b\.sql\. Run again\./);
    });
    test('during the commit: claims neither, and names what tells', async () => {
      const r = await beside({ ...WHOLE, dropAt: /^commit$/ }, TWO);
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/It is not known whether 0001_a\.sql was applied: the connection dropped during its commit\..*--status shows which/);
      expect(r.text).not.toMatch(/Nothing was recorded/);
    });
    test('in a `concurrently` file: says that some of it may have been done', async () => {
      const r = await beside({ dropAt: /concurrently/ }, INDEX);
      expect(r).toMatchObject({ code: 1, ledger: [] });
      expect(r.text).toMatch(/Nothing was recorded for 0001_i\.sql\. It runs without a transaction, so some of its statements may have been done/);
    });
    test('during a baseline\'s commit: does not claim that nothing was recorded', async () => {
      const r = await beside({ ...WHOLE, dropAt: /^commit$/ }, TWO, ['--baseline', '0002_b.sql']);
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/not known whether it was recorded/);
      expect(r.text).not.toMatch(/nothing recorded/i);
    });
  });
});
