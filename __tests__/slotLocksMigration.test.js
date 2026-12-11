/**
 * Story 13.4c, requirement 7 (R4; production fixes 5637cd9, d68e663; AD-15, AD-16): migration
 * 0044 gives slot_locks every column koott-b's slot locks and recovery job use, each only where
 * missing, nullable, with 0001's two indexes and RLS, and no database function.
 *
 * The file is read always. The database part runs only against the LOCAL Supabase, and only
 * when asked (KOOTT_DB_TESTS=local), never in CI: inside a transaction that is rolled back,
 *   1. a scratch table shaped like production's slot_locks (no client_id, scheduled_date,
 *      scheduled_time, recovery_attempts; with rows) takes the migration, twice;
 *   2. the real local slot_locks takes it with no change to its columns, constraints, indexes
 *      or RLS.
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'supabase', 'migrations', '0044_slot_locks_columns.sql');
const SQL = fs.readFileSync(FILE, 'utf8');
const COLUMNS = {
  client_id: 'uuid',
  psychologist_id: 'uuid',
  scheduled_date: 'date',
  scheduled_time: 'time without time zone',
  order_id: 'text',
  status: 'text',
  slot_expires_at: 'timestamp with time zone',
  recovery_attempts: 'integer',
  payment_id: 'text',
  signature: 'text',
  created_at: 'timestamp with time zone',
  updated_at: 'timestamp with time zone',
};

describe('0044_slot_locks_columns.sql (the file)', () => {
  test('adds each column koott-b uses only if missing, nullable', () => {
    Object.keys(COLUMNS).forEach((col) => {
      const line = SQL.split('\n').find((l) => new RegExp(`add column if not exists ${col}\\b`).test(l));
      expect(line).toBeDefined();
      expect(line).not.toMatch(/not null/i);
    });
    expect(SQL).toMatch(/client_id\s+uuid references clients\(id\) on delete cascade/);
    expect(SQL).toMatch(/psychologist_id\s+uuid references psychologists\(id\) on delete cascade/);
  });

  test('adds 0001\'s two indexes if missing and enables RLS', () => {
    expect(SQL).toMatch(/create index if not exists slot_locks_order_idx on slot_locks \(order_id\)/);
    expect(SQL).toMatch(/create index if not exists slot_locks_slot_idx\s+on slot_locks \(psychologist_id, scheduled_date, scheduled_time\)/);
    expect(SQL).toMatch(/alter table slot_locks enable row level security/);
  });

  test('creates no function, policy or trigger, and drops nothing', () => {
    const code = SQL.replace(/--[^\n]*/g, '');
    expect(code).not.toMatch(/create (or replace )?function|create policy|create trigger|\bdrop\b|\bdelete from\b|\bupdate \w+ set\b|\btruncate\b|\balter column\b/i);
  });

  test('every column the slot-lock service and the recovery job name is one 0044 guarantees', () => {
    const root = path.join(__dirname, '..');
    const src = ['services/slotLockService.js', 'jobs/recoveryJob.js']
      .map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
    // The recovery job's select names its columns; each is in 0044 (or is the id).
    const recoverySelect = /from\('slot_locks'\)\s*\.select\('([^']+)'\)/.exec(src)[1];
    recoverySelect.split(',').map((c) => c.trim()).forEach((c) => {
      expect(c === 'id' || c in COLUMNS).toBe(true);
    });
  });
});

const DB = process.env.KOOTT_DB_TESTS === 'local';
const LOCAL_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

(DB ? describe : describe.skip)('0044 on the local Supabase (rolled back)', () => {
  jest.setTimeout(30000);
  const { Client } = jest.requireActual('pg');
  let c;

  const snapshot = async (schema) => {
    const cols = await c.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
       where table_schema = $1 and table_name = 'slot_locks' order by column_name`, [schema]);
    const cons = await c.query(
      `select conname, pg_get_constraintdef(oid) as def from pg_constraint
       where conrelid = ($1 || '.slot_locks')::regclass order by conname`, [schema]);
    const idx = await c.query(`select indexname, indexdef from pg_indexes where schemaname = $1 and tablename = 'slot_locks' order by indexname`, [schema]);
    const rls = await c.query(`select relrowsecurity from pg_class where oid = ($1 || '.slot_locks')::regclass`, [schema]);
    const fns = await c.query('select count(*)::int as n from pg_proc');
    return { cols: cols.rows, cons: cons.rows, idx: idx.rows, rls: rls.rows[0].relrowsecurity, fns: fns.rows[0].n };
  };

  beforeAll(async () => {
    c = new Client({ connectionString: LOCAL_URL });
    await c.connect();
    await c.query('begin');
  });

  afterAll(async () => {
    if (c) {
      await c.query('rollback');
      await c.end();
    }
  });

  test('a production-shaped slot_locks with rows takes it; a second run changes nothing', async () => {
    await c.query('savepoint scratch');
    await c.query('create schema scratch_13_4c');
    await c.query(`create table scratch_13_4c.slot_locks (
      id uuid primary key default gen_random_uuid(),
      psychologist_id uuid,
      order_id text,
      status text,
      slot_expires_at timestamptz,
      payment_id text,
      created_at timestamptz default now()
    )`);
    await c.query("insert into scratch_13_4c.slot_locks (order_id, status) values ('order_mock_1', 'SLOT_HELD'), ('order_mock_2', 'EXPIRED')");
    await c.query('set local search_path = scratch_13_4c, public');
    const before = await snapshot('scratch_13_4c');
    expect(before.cols.map((r) => r.column_name)).not.toContain('client_id');

    await c.query(SQL);
    const once = await snapshot('scratch_13_4c');
    const types = Object.fromEntries(once.cols.map((r) => [r.column_name, r.data_type]));
    Object.entries(COLUMNS).forEach(([col, type]) => expect(types[col]).toBe(type));
    once.cols.filter((r) => r.column_name !== 'id').forEach((r) => expect(r.is_nullable).toBe('YES'));
    expect(once.idx.map((r) => r.indexname)).toEqual(expect.arrayContaining(['slot_locks_order_idx', 'slot_locks_slot_idx']));
    expect(once.cons.map((r) => r.def)).toEqual(expect.arrayContaining([
      expect.stringMatching(/FOREIGN KEY \(client_id\) REFERENCES (public\.)?clients\(id\) ON DELETE CASCADE/),
    ]));
    expect(once.rls).toBe(true);
    expect(once.fns).toBe(before.fns);
    const rows = await c.query('select order_id, status, recovery_attempts from scratch_13_4c.slot_locks order by order_id');
    expect(rows.rows).toEqual([
      { order_id: 'order_mock_1', status: 'SLOT_HELD', recovery_attempts: 0 },
      { order_id: 'order_mock_2', status: 'EXPIRED', recovery_attempts: 0 },
    ]);

    await c.query(SQL);
    expect(await snapshot('scratch_13_4c')).toEqual(once);
    await c.query('rollback to savepoint scratch');
  });

  test('the real local slot_locks takes it with no change', async () => {
    await c.query('set local search_path = public');
    const before = await snapshot('public');
    const rowsBefore = await c.query('select count(*)::int as n from public.slot_locks');
    await c.query(SQL);
    expect(await snapshot('public')).toEqual(before);
    const rowsAfter = await c.query('select count(*)::int as n from public.slot_locks');
    expect(rowsAfter.rows).toEqual(rowsBefore.rows);
  });
});
