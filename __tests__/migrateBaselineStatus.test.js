/**
 * Story 13.4c, requirement 2 (R4; CH-13; AD-16, AD-22): baseline and status.
 *   --baseline <file>  records every file up to and including <file> as applied without running
 *                      any; refuses when the ledger already has rows
 *   --status           lists applied and pending files; exits 1 when an applied file changed
 *   every run prints host:port/database, never the password, and refuses a production project
 *   ref unless --allow-production is passed
 *
 * The production refusal is tested with a made-up ref: nothing here can reach a real project.
 */
const fs = require('fs');
const path = require('path');
const { run, describeTarget, productionRefIn } = require('../scripts/migrate');
const { createFakeDb, tempMigrations } = require('./support/fakeMigrationDb.cjs');

const URL_LOCAL = 'postgresql://postgres:s3cret-pw@127.0.0.1:54322/postgres';
const FAKE_PROD_REF = 'zzfakeprodref000test';
const URL_FAKE_PROD = `postgresql://postgres.${FAKE_PROD_REF}:s3cret-pw@aws-0-ap-south-1.pooler.example.invalid:5432/postgres`;

const FILES = {
  '0001_a.sql': 'select 1;',
  '0002_b.sql': 'select 2;',
  '0003_c.sql': 'select 3;',
  '0004_d.sql': 'select 4;',
};

async function go(fake, dir, argv, connectionString = URL_LOCAL, productionRefs = []) {
  const lines = [];
  const code = await run({ argv, connectionString, dir, Client: fake.Client, productionRefs, out: (l) => lines.push(l) });
  return { code, lines, text: lines.join('\n') };
}

describe('--baseline', () => {
  test('records every file up to and including the named one as applied, without running any', async () => {
    const fake = createFakeDb({ tables: 40 });
    const dir = tempMigrations(FILES);
    const { code, text } = await go(fake, dir, ['--baseline', '0002_b.sql']);

    expect(code).toBe(0);
    expect(fake.db.executed).toEqual([]);
    expect(fake.db.ledger.map((r) => [r.file_name, r.baseline])).toEqual([['0001_a.sql', true], ['0002_b.sql', true]]);
    expect(text).toMatch(/Baselined 2 file\(s\), up to 0002_b\.sql/);

    // Then a run applies only what came after the baseline file.
    const after = await go(fake, dir, []);
    expect(after.code).toBe(0);
    expect(fake.db.executed.map((e) => e.sql)).toEqual(['select 3;', 'select 4;']);
  });

  test('takes the name without .sql too', async () => {
    const fake = createFakeDb();
    const { code } = await go(fake, tempMigrations(FILES), ['--baseline', '0003_c']);
    expect(code).toBe(0);
    expect(fake.db.ledger).toHaveLength(3);
  });

  test('refuses a second baseline: the ledger already has rows', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir, ['--baseline', '0002_b.sql']);
    const second = await go(fake, dir, ['--baseline', '0004_d.sql']);
    expect(second.code).toBe(1);
    expect(second.text).toMatch(/Refusing to baseline: the ledger already has 2 row/);
    expect(fake.db.ledger).toHaveLength(2);
  });

  test('refuses a file that is not in the folder', async () => {
    const fake = createFakeDb();
    const { code, text } = await go(fake, tempMigrations(FILES), ['--baseline', '0009_nope.sql']);
    expect(code).toBe(1);
    expect(text).toMatch(/no migration file named 0009_nope\.sql/);
    expect(fake.db.ledger).toEqual([]);
  });

  test('--baseline with no file name is a usage error', async () => {
    const fake = createFakeDb();
    const { code } = await go(fake, tempMigrations(FILES), ['--baseline']);
    expect(code).toBe(1);
    expect(fake.db.connections).toBe(0);
  });
});

describe('--status', () => {
  test('lists applied and pending files and exits 0 when nothing changed', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir, ['--baseline', '0002_b.sql']);
    const { code, lines } = await go(fake, dir, ['--status']);
    expect(code).toBe(0);
    expect(lines.find((l) => /0001_a\.sql/.test(l))).toMatch(/^applied +0001_a\.sql +\(baseline /);
    expect(lines.find((l) => /0003_c\.sql/.test(l))).toMatch(/^pending +0003_c\.sql/);
    expect(lines.join('\n')).toMatch(/2 recorded, 2 pending\./);
    expect(fake.db.executed).toEqual([]);
  });

  test('shows nothing pending once every file is applied', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir, []);
    const { code, text } = await go(fake, dir, ['--status']);
    expect(code).toBe(0);
    expect(text).toMatch(/4 recorded, 0 pending\./);
    expect(text).not.toMatch(/^pending/m);
  });

  test('exits 1 and names the file when an applied file no longer matches its checksum', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir, []);
    fs.writeFileSync(path.join(dir, '0002_b.sql'), 'select 2; -- edited after it ran\n');

    const { code, lines } = await go(fake, dir, ['--status']);
    expect(code).toBe(1);
    expect(lines.find((l) => /0002_b\.sql/.test(l))).toMatch(/^CHANGED/);
    expect(lines.join('\n')).toMatch(/Changed applied file\(s\): 0002_b\.sql/);
  });

  test('a run also refuses to apply anything while an applied file is changed', async () => {
    const fake = createFakeDb();
    const dir = tempMigrations(FILES);
    await go(fake, dir, ['--baseline', '0002_b.sql']);
    fs.writeFileSync(path.join(dir, '0001_a.sql'), 'select 100;');
    const { code, text } = await go(fake, dir, []);
    expect(code).toBe(1);
    expect(text).toMatch(/Refusing to apply: applied file\(s\) changed since they ran: 0001_a\.sql/);
    expect(fake.db.executed).toEqual([]);
  });
});

describe('the target and production', () => {
  test('prints host, port and database, never the user or password', async () => {
    const fake = createFakeDb();
    const { text } = await go(fake, tempMigrations(FILES), ['--status']);
    expect(text).toMatch(/^Target: 127\.0\.0\.1:54322\/postgres$/m);
    expect(text).not.toMatch(/s3cret-pw/);
    expect(describeTarget(URL_FAKE_PROD)).toBe('aws-0-ap-south-1.pooler.example.invalid:5432/postgres');
  });

  test.each([[[]], [['--status']], [['--baseline', '0001_a.sql']]])(
    'refuses a production project ref without --allow-production (%j), before connecting',
    async (argv) => {
      const fake = createFakeDb();
      const { code, text } = await go(fake, tempMigrations(FILES), argv, URL_FAKE_PROD, [FAKE_PROD_REF]);
      expect(code).toBe(1);
      expect(text).toMatch(/Refusing: DATABASE_URL names a production Supabase project/);
      expect(text).not.toMatch(/s3cret-pw/);
      expect(fake.db.clients).toHaveLength(0);
      expect(fake.db.connections).toBe(0);
    },
  );

  test('the ref is found in a direct host too', () => {
    expect(productionRefIn(`postgresql://postgres:x@db.${FAKE_PROD_REF}.supabase.co:5432/postgres`, [FAKE_PROD_REF])).toBe(FAKE_PROD_REF);
    expect(productionRefIn(URL_LOCAL, [FAKE_PROD_REF])).toBeNull();
  });

  test('--allow-production is the user\'s explicit act: with it, the (fake) production target is used', async () => {
    const fake = createFakeDb();
    const { code } = await go(fake, tempMigrations(FILES), ['--status', '--allow-production'], URL_FAKE_PROD, [FAKE_PROD_REF]);
    expect(code).toBe(0);
    expect(fake.db.connections).toBe(1);
  });

  test('the CLI uses config/env.js production refs', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'migrate.js'), 'utf8');
    expect(src).toMatch(/productionRefs: env\.productionSupabaseRefs\(\)/);
    expect(src).toMatch(/connectionString: env\.DATABASE_URL/);
  });

  test('an unknown argument is refused', async () => {
    const fake = createFakeDb();
    const { code } = await go(fake, tempMigrations(FILES), ['--force']);
    expect(code).toBe(1);
    expect(fake.db.connections).toBe(0);
  });
});
