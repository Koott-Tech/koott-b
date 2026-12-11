/**
 * Story 13.4c, requirements 4 and 5 (R4; CH-13; AD-14, AD-16): `npm run check:migrations`.
 * Each case runs the check on a temporary copy of the real migrations folder, changed in one
 * way: a duplicate number, a badly named file, a stray file, a new table without RLS (fail);
 * the same table with RLS (pass). The real folder passes.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { checkMigrations, createdTables, rlsEnabled } = require('../scripts/check-migrations');

const ROOT = path.join(__dirname, '..');
const REAL = path.join(ROOT, 'supabase', 'migrations');
const SCRIPT = path.join(ROOT, 'scripts', 'check-migrations.js');

function copyOfFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-check-migrations-'));
  fs.readdirSync(REAL).forEach((f) => fs.copyFileSync(path.join(REAL, f), path.join(dir, f)));
  return dir;
}

/** Runs the CLI as CI does; returns { code, out }. */
function cli(dir) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' }) };
  } catch (err) {
    return { code: err.status, out: String(err.stdout) };
  }
}

describe('check:migrations', () => {
  test('the real folder passes (only NNNN_snake_name.sql files; the 0003 pair allowed)', () => {
    expect(checkMigrations(REAL)).toEqual([]);
    expect(cli(REAL).code).toBe(0);
  });

  test('the recovery query lives in supabase/snippets/, not beside the migrations', () => {
    expect(fs.existsSync(path.join(REAL, '_recover_0011_0012_query.sql'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'supabase', 'snippets', '_recover_0011_0012_query.sql'))).toBe(true);
  });

  test('a duplicate number fails', () => {
    const dir = copyOfFolder();
    fs.writeFileSync(path.join(dir, '0042_another_change.sql'), 'select 1;\n');
    const { code, out } = cli(dir);
    expect(code).toBe(1);
    expect(out).toMatch(/number 0042 is used by 2 files: 0042_another_change\.sql, 0042_wix_content_backup\.sql/);
  });

  test('a third 0003 file fails too: only the existing pair is allowed', () => {
    const dir = copyOfFolder();
    fs.writeFileSync(path.join(dir, '0003_more.sql'), 'select 1;\n');
    expect(cli(dir).code).toBe(1);
  });

  test.each([
    ['0050-new-thing.sql'],
    ['0050_NewThing.sql'],
    ['50_new_thing.sql'],
    ['0050_new_thing.SQL'],
  ])('a badly named file fails (%s)', (name) => {
    const dir = copyOfFolder();
    fs.writeFileSync(path.join(dir, name), 'select 1;\n');
    const { code, out } = cli(dir);
    expect(code).toBe(1);
    expect(out).toContain(`FAIL ${name}: not a migration`);
  });

  test.each([['notes.md'], ['_recover_query.sql'], ['.DS_Store']])('a stray file fails (%s)', (name) => {
    const dir = copyOfFolder();
    fs.writeFileSync(path.join(dir, name), 'x');
    expect(cli(dir).code).toBe(1);
  });

  test('a folder inside fails', () => {
    const dir = copyOfFolder();
    fs.mkdirSync(path.join(dir, '0099_folder.sql'));
    expect(cli(dir).code).toBe(1);
  });

  test('a new file that creates a table without RLS fails; with RLS it passes', () => {
    const dir = copyOfFolder();
    const file = path.join(dir, '0099_new_table.sql');
    fs.writeFileSync(file, 'create table if not exists public.widgets (id uuid primary key);\n');
    const red = cli(dir);
    expect(red.code).toBe(1);
    expect(red.out).toMatch(/0099_new_table\.sql: creates public\.widgets without/);

    fs.writeFileSync(file, 'create table if not exists public.widgets (id uuid primary key);\nalter table public.widgets enable row level security;\n');
    expect(cli(dir).code).toBe(0);
  });

  test('RLS on another table, in a comment, or only in a later file does not count', () => {
    const dir = copyOfFolder();
    fs.writeFileSync(path.join(dir, '0099_a.sql'), [
      'create table widgets (id int);',
      '-- alter table widgets enable row level security;',
      'alter table gadgets enable row level security;',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, '0100_b.sql'), 'alter table widgets enable row level security;\n');
    const problems = checkMigrations(dir);
    expect(problems).toEqual([expect.stringMatching(/^0099_a\.sql: creates public\.widgets/)]);
  });

  test('files up to 0043 are not checked for RLS (11.2 turns it on for existing tables)', () => {
    const dir = copyOfFolder();
    // 0001 creates tables and enables RLS in a loop; it passes untouched.
    expect(createdTables(fs.readFileSync(path.join(dir, '0001_initial_schema.sql'), 'utf8')).length).toBeGreaterThan(10);
    expect(checkMigrations(dir)).toEqual([]);
  });

  test('table names: unqualified is public, quotes and case are ignored, temp tables are not tables', () => {
    expect(createdTables('CREATE TABLE IF NOT EXISTS "Widgets" (id int); create temp table t1 (x int); create unlogged table s.u (x int);'))
      .toEqual(['public.widgets', 's.u']);
    expect([...rlsEnabled('ALTER TABLE ONLY public."Widgets" ENABLE ROW LEVEL SECURITY;')]).toEqual(['public.widgets']);
    expect(createdTables("do $$ begin execute 'create table x (id int)'; end $$;")).toEqual([]);
  });
});

describe('koott-b hari-dev CI runs the check (requirement 6)', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'hari-dev-ci.yml'), 'utf8');

  test('npm run check:migrations is its own step, before the tests, and fails the run when it fails', () => {
    const step = yml.indexOf('- name: Migrations check (npm run check:migrations)');
    const tests = yml.indexOf('- name: Backend tests with coverage (npm test)');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(tests);
    const body = yml.slice(step, tests);
    expect(body).toMatch(/npm run -s check:migrations/);
    expect(body).not.toMatch(/continue-on-error|\|\| true/);
    // GitHub runs bash steps with -eo pipefail: the tee does not hide the check's exit code.
    expect(yml).toMatch(/defaults:\s*\n\s*run:\s*\n\s*shell: bash/);
  });
});
