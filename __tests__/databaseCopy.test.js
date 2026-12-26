/**
 * The database copy (story 2.1): what can be seen without a database. Everything a real Postgres
 * must show is in deploy/local-aws/proveCopy.js.
 */
const fs = require('fs');
const path = require('path');
const { readTransactions, lsnNumber, lsnText } = require('../scripts/database-copy/changes');
const { troubles, rowOf } = require('../scripts/database-copy/clash');
const { words, exitCode } = require('../scripts/database-copy/words');
const { standsAt, findOut } = require('../scripts/database-copy/stuck');
const rights = require('../scripts/database-copy/rights');
const { warning, behind } = require('../scripts/database-copy/waiting');
const { problems, connectionText, oldAsCopy, leave, safeError, TABLES, PRODUCTION_COLUMNS } = require('../scripts/database-copy/sides');
const { PAIRS, owned, steps } = require('../scripts/database-copy/fillIn');
const { NEW_COLUMNS, newColumnProblems } = require('../scripts/production-upgrade/newColumns');
const { loadProduction } = require('../scripts/production-upgrade/structure');
const { run, pasted, COMMANDS } = require('../scripts/database-copy/copy');
const { QUIET, ELSEWHERE, kindOf } = require('../deploy/local-aws/quietTriggers');

const MIGRATIONS = path.join(__dirname, '..', 'supabase', 'migrations');
const EMAIL = 'someone@example.invalid';
const ID = '3316dedc-26a1-576e-8f34-9dfde4df58c6';

// ── pgoutput, version 1, as the server sends it ──────────────────────────────────────────────
const n = (size, value) => { const b = Buffer.alloc(size); if (size === 8) b.writeBigUInt64BE(BigInt(value)); else b.writeUIntBE(value, 0, size); return b; };
const text = (s) => Buffer.from(`${s}\0`);
const tuple = (...values) => Buffer.concat([n(2, values.length), ...values.map((v) => (v === null ? Buffer.from('n') : v === undefined ? Buffer.from('u') : Buffer.concat([Buffer.from('t'), n(4, Buffer.byteLength(v)), Buffer.from(v)])))]);
const begin = (lsn) => Buffer.concat([Buffer.from('B'), n(8, lsnNumber(lsn)), n(8, 0), n(4, 7)]);
const commit = (lsn, end) => Buffer.concat([Buffer.from('C'), n(1, 0), n(8, lsnNumber(lsn)), n(8, lsnNumber(end)), n(8, 0)]);
const relation = (id, table, columns) => Buffer.concat([Buffer.from('R'), n(4, id), text('public'), text(table), Buffer.from('d'), n(2, columns.length), ...columns.flatMap((c, i) => [n(1, i === 0 ? 1 : 0), text(c), n(4, 25), n(4, 0xffffffff)])]);
const row = (what, id, ...parts) => Buffer.concat([Buffer.from(what), n(4, id), ...parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : p))]);

describe('what waits in the slot', () => {
  const read = readTransactions([
    begin('0/1A2B3C'), relation(9, 'users', ['id', 'email']),
    row('I', 9, 'N', tuple(ID, EMAIL)), row('U', 9, 'N', tuple(ID, undefined)), row('U', 9, 'K', tuple('old-id', null), 'N', tuple('new-id', null)),
    row('D', 9, 'K', tuple(ID, null)), Buffer.concat([Buffer.from('T'), n(4, 1), n(1, 0), n(4, 9)]), commit('0/1A2B3C', '0/1A2B70'),
    begin('1/0'), row('I', 9, 'N', tuple('b', 'x')),
  ]);

  it('is read transaction by transaction, with each row\'s table and id', () => {
    expect(read.map((t) => [t.lsn, t.changes.map((c) => `${c.does} ${c.table} ${c.id}`)])).toEqual([
      ['0/1A2B3C', [`added users ${ID}`, `changed users ${ID}`, 'deleted users old-id', 'changed users new-id', `deleted users ${ID}`, 'emptied users *']],
      ['1/0', ['added users b']],
    ]);
  });

  it('is known by where its commit begins and where it ends, and a changed id by both ids', () => {
    expect([read[0].lsn, read[0].end]).toEqual(['0/1A2B3C', '0/1A2B70']);
    expect(read[0].changes.filter((c) => c.moved || c.was).map((c) => [c.does, c.id, c.was, c.moved])).toEqual([['deleted', 'old-id', undefined, true], ['changed', 'new-id', 'old-id', undefined]]);
    expect([read[0].changes[0].columns, read[0].changes.at(-1).together]).toEqual([['id', 'email'], ['users']]);
  });

  it('a value Postgres left out as unchanged is not taken for empty', () => {
    expect(read[0].changes[1].row).toEqual({ id: ID });
  });

  it('positions in the log keep their value both ways', () => {
    for (const lsn of ['0/0', '0/1A2B3C', '1F/FFFFFFFF']) expect(lsnText(lsnNumber(lsn))).toBe(lsn);
  });
});

// ── The new server's log ─────────────────────────────────────────────────────────────────────
const LOCAL = '2026-12-23 10:00:00.123 UTC [77] ';
const RDS = '2026-12-23 10:00:00 UTC::@:[77]:';
const log = (prefix, ...lines) => lines.map((l) => (l.startsWith('\t') ? l : prefix + l)).join('\n');
const CONTEXT = 'CONTEXT:  processing remote data for replication origin "pg_16400" during message type "INSERT" for replication target relation "public.users" in transaction 801, finished at 0/1A2B3C';

describe('why the copy stopped, from the log', () => {
  it.each([['a container', LOCAL], ['RDS', RDS]])('a unique rule, with the prefix of %s', (_, prefix) => {
    const [t] = troubles(log(prefix, 'ERROR:  duplicate key value violates unique constraint "users_email_key"', `DETAIL:  Key (email)=(${EMAIL}) already exists.`, CONTEXT));
    expect(t).toMatchObject({ kind: 'rule', rule: 'users_email_key', table: 'users', lsn: '0/1A2B3C', does: 'INSERT', first: false });
  });

  it('a value that does not fit names its column, also when the value has two lines', () => {
    const [t] = troubles(log(LOCAL, 'ERROR:  invalid input syntax for type time: "half', '\tpast nine"', CONTEXT.replace('" in transaction', '" column "email" in transaction')));
    expect(t).toMatchObject({ kind: 'value', table: 'users', column: 'email', key: { columns: ['email'], text: 'half\npast nine' } });
  });

  it('a new column of the old side is named', () => {
    const [t] = troubles(log(LOCAL, 'ERROR:  logical replication target relation "public.users" is missing replicated columns: "nickname", "visits"', CONTEXT));
    expect(t).toMatchObject({ kind: 'column', table: 'users', columns: ['nickname', 'visits'] });
  });

  it('a clash in the first load is known by its table', () => {
    const [t] = troubles(log(LOCAL, 'ERROR:  invalid input syntax for type time: "evening"', 'CONTEXT:  COPY sessions, line 12, column scheduled_time: "evening"'));
    expect(t).toMatchObject({ kind: 'value', table: 'sessions', column: 'scheduled_time', first: true, lsn: null });
  });

  it('a table that is emptied in one go, a lost slot and a cut line are told apart', () => {
    const kind = (...lines) => troubles(log(LOCAL, ...lines)).map((t) => t.kind);
    expect(kind('ERROR:  cannot truncate a table referenced in a foreign key constraint', CONTEXT.replace('INSERT', 'TRUNCATE'))).toEqual(['emptied']);
    expect(kind('ERROR:  could not start WAL streaming: ERROR:  can no longer get changes from replication slot "koott_copy"')).toEqual(['lost']);
    expect(kind('ERROR:  could not receive data from WAL stream: server closed the connection unexpectedly')).toEqual(['away']);
  });

  it('an app\'s own mistake in the same log is not the copy\'s', () => {
    expect(troubles(log(LOCAL, 'ERROR:  duplicate key value violates unique constraint "users_email_key"', `DETAIL:  Key (email)=(${EMAIL}) already exists.`, 'STATEMENT:  insert into users (email) values ($1)'))).toEqual([]);
    expect(troubles(log(LOCAL, 'FATAL:  password authentication failed for user "koott_owner"'))).toEqual([]);
  });

  it('the row is found by the value, among several of one transaction, and not guessed without it', async () => {
    const transaction = { changes: [{ does: 'added', table: 'users', id: 'a', row: { email: 'other' } }, { does: 'added', table: 'users', id: 'b', row: { email: EMAIL } }, { does: 'added', table: 'clients', id: 'c', row: {} }] };
    const trouble = { kind: 'rule', table: 'users', does: 'INSERT', key: { columns: ['email'], text: EMAIL } };
    expect(await rowOf(trouble, transaction, null)).toBe('b');
    expect(await rowOf({ ...trouble, key: undefined }, transaction, null)).toBeNull();
  });
});

describe('where the copy stands, without a log', () => {
  const one = (k, id) => [begin(`0/${k}00`), relation(9, 'users', ['id', 'email']), row('I', 9, 'N', tuple(id, EMAIL)), commit(`0/${k}00`, `0/${k}30`)];
  /** A slot that holds the transactions 0/100, 0/200 and 0/300, and a new side that applied up to `applied`, which may move on. */
  const sides = (...applied) => {
    const asked = [];
    return { asked,
      old: { query: async (_, [, most]) => { asked.push(most); const all = [...one(1, 'a'), ...one(2, 'b'), ...one(3, 'c')]; return { rows: all.slice(0, most === null ? all.length : Math.ceil(most / 4) * 4).map((data) => ({ data })) }; } },
      fresh: { query: async (sql) => {
        if (/copy_applied_to/.test(sql)) return { rows: [{ at: applied.length > 1 ? applied.shift() : applied[0] }] };
        return { rows: [], rowCount: 0 };
      } } };
  };

  it.each([['0/0', '0/100'], ['0/130', '0/200'], ['0/200', '0/200'], ['0/230', '0/300']])('applied up to %s: the first one that ends after it is %s', async (applied, lsn) => {
    const { transaction } = await standsAt(sides(applied));
    expect(transaction.lsn).toBe(lsn);
  });

  it('none that ends after it: then none is named, and only as much is read as is needed', async () => {
    expect((await standsAt(sides('0/330'))).transaction).toBeNull();
    const near = sides('0/0');
    await standsAt(near);
    expect(near.asked).toEqual([1]);
  });

  it('a large transaction that is passed over does not hide the one behind it, though both reads end after it', async () => {
    const all = [begin('0/100'), relation(9, 'users', ['id', 'email']), ...Array.from({ length: 150 }, (_, i) => row('U', 9, 'N', tuple(`gone${i}`, 'short'))), commit('0/100', '0/130'), ...one(2, 'b')];
    const old = { query: async (_, [, most]) => ({ rows: (most === null || most > 153 ? all : all.slice(0, 153)).map((data) => ({ data })) }) }; // a limit is kept only between transactions
    const fresh = { query: async (sql) => {
      if (/copy_applied_to/.test(sql)) return { rows: [{ at: '0/0' }] };
      if (/has_table_privilege/.test(sql)) return { rows: [{ state: 'r', keyed: true, may: true, columns: ['id', 'email'] }] };
      return { rows: [], rowCount: 0 };
    } };
    const s = await standsAt({ old, fresh });
    expect([s.transaction?.lsn, s.passed.length]).toEqual(['0/200', 1]);
  });

  it('status says the place also when the reason is not known, and not more than position, number and tables', () => {
    expect(words(report({ state: 'stopped', trouble: null, at: { lsn: '0/200', tables: ['users', 'clients'], changes: 3 } }))).toContain('It stands at the transaction 0/200 of the old side: 3 change(s), in users, clients.');
  });

  it('when it went on while it was looked at, nothing is named', async () => {
    expect(await findOut(sides('0/130', '0/230'))).toEqual({ at: null, trouble: null });
    expect((await findOut(sides('0/130'))).at).toEqual({ lsn: '0/200', tables: ['users'], changes: 1, passed: 0 });
  });

  describe('a transaction that changes nothing on the new side is passed over, and leaves no trace', () => {
    const HERE = { state: 'r', keyed: true, may: true, columns: ['id', 'email'] };
    const relationOf = relation(9, 'users', ['id', 'email']);
    const change = (id) => row('U', 9, 'N', tuple(id, 'short'));
    const gone = (id) => row('D', 9, 'K', tuple(id, null));
    /** Transactions 0/100, 0/200, … of these changes; the new side has the row 'here', and refuses the value 'long'. */
    const pair = (transactions, here = HERE) => ({
      old: { query: async () => ({ rows: transactions.flatMap((changes, i) => [begin(`0/${i + 1}00`), relationOf, ...changes, commit(`0/${i + 1}00`, `0/${i + 1}30`)]).map((data) => ({ data })) }) },
      fresh: { query: async (sql, params) => {
        if (/copy_applied_to/.test(sql)) return { rows: [{ at: '0/0' }] };
        if (/has_table_privilege/.test(sql)) return { rows: here ? [here] : [] };
        if (/= any\(\$1::text\[\]\)/.test(sql)) return { rowCount: params[0].includes('here') ? 1 : 0 };
        if (/insert into pg_temp\."values of/.test(sql) && params.includes('long')) throw Object.assign(new Error('x'), { code: '22001' });
        return { rows: [], rowCount: 0 };
      } },
    });
    const place = async (transactions, here) => { const s = await standsAt(pair(transactions, here)); return [s.transaction?.lsn ?? null, s.passed.map((t) => t.lsn)]; };
    const REFUSED = [row('I', 9, 'N', tuple('new', 'long'))];

    it('changes and deletes of rows that are not there, and no changes at all', async () => {
      expect(await place([[change('a')], [gone('a'), change('b')], [], [row('U', 9, 'K', tuple('a', null), 'N', tuple('b', 'long'))], REFUSED])).toEqual(['0/500', ['0/100', '0/200', '0/300', '0/400']]);
    });

    it.each([
      ['a change to a row that is there', [change('here')]],
      ['a delete of a row that is there', [gone('here')]],
      ['one row that is there among others that are not', [change('a'), change('here'), change('b')]],
      ['a row that gets a new id and is there', [row('U', 9, 'K', tuple('here', null), 'N', tuple('b', 'x'))]],
      ['an added row', [row('I', 9, 'N', tuple('new', 'x'))]],
      ['an added row after a change of it', [change('new'), row('I', 9, 'N', tuple('new', 'x'))]],
      ['an emptied table', [Buffer.concat([Buffer.from('T'), n(4, 1), n(1, 0), n(4, 9)])]],
      ['a value that does not fit, for Postgres reads it before it looks for the row', [row('U', 9, 'N', tuple('a', 'long'))]],
    ])('never %s', async (_, changes) => {
      expect(await place([[change('a')], changes, REFUSED])).toEqual(['0/200', ['0/100']]);
    });

    it.each([
      ['the table is not there', null], ['a column is not there', { ...HERE, columns: ['id'] }], ['its first load goes on', { ...HERE, state: 's' }],
      ['the row cannot be looked for by its key', { ...HERE, keyed: false }], ['its owner may not write', { ...HERE, may: false }],
    ])('and nothing when %s', async (_, here) => {
      expect(await place([[change('a')], REFUSED], here)).toEqual(['0/100', []]);
    });

    it('a table the subscription does not have: whatever it is', async () => {
      expect(await place([REFUSED, [change('here')]], { ...HERE, state: null })).toEqual([null, ['0/100', '0/200']]);
    });

    it('when only such wait and it stands all the same, the first is the place and the reason is not known', async () => {
      expect(await findOut(pair([[change('a')], [change('b')]]))).toEqual({ at: { lsn: '0/100', tables: ['users'], changes: 1, passed: 0 }, trouble: null });
    });

    it('status says how many wait in front of the place', () => {
      expect(words(report({ state: 'stopped', trouble: null, at: { lsn: '0/200', tables: ['users'], changes: 1, passed: 2 } })).join()).toMatch(/In front of it wait 2 transaction/);
    });
  });

  it.each(['42883', '3F000', '42501'])('without the right to ask (%s) it guesses nothing and names the command', async (code) => {
    const { old } = sides('0/0');
    await expect(standsAt({ old, fresh: { query: async () => { throw Object.assign(new Error('x'), { code }); } } })).rejects.toThrow(/rights\.js/);
  });

  it('the admin\'s command takes the address of the server, and the database from --database', async () => {
    const seen = [];
    const go = (...argv) => rights.run({ argv, env: { KOOTT_ENV: 'local', ADMIN_DATABASE_URL: 'postgresql://a:p%40w@127.0.0.1:5/postgres?sslmode=disable' }, out: () => {}, Client: class { constructor({ connectionString }) { seen.push(connectionString); } on() {} async connect() { throw new Error('x'); } async end() {} } });
    expect([await go(), await go('--database=koott'), await go('--database=a/b')]).toEqual([1, 1, 2]);
    expect(seen).toEqual(['postgresql://a:p%40w@127.0.0.1:5/postgres?sslmode=disable', 'postgresql://a:p%40w@127.0.0.1:5/koott?sslmode=disable']);
  });

  it('the admin\'s command refuses a wrong address or a strange word before it connects, and gives nothing wide', async () => {
    const lines = [];
    const refused = (argv, more) => rights.run({ argv, env: { KOOTT_ENV: 'local', ...more }, out: (l) => lines.push(l), Client: class { constructor() { throw new Error('connected'); } } });
    expect([await refused([]), await refused(['--all'], { ADMIN_DATABASE_URL: 'postgresql://a:made-up-word@127.0.0.1/koott' }), await refused([], { ADMIN_DATABASE_URL: 'postgresql://a:made-up-word@db.example.com/koott' })]).toEqual([2, 2, 2]);
    expect(lines.join('\n')).not.toMatch(/made-up-word/);
    expect(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'database-copy', 'rights.js'), 'utf8')).not.toMatch(/grant (rds_superuser|pg_read_all|all )/);
  });
});

// ── What is said ─────────────────────────────────────────────────────────────────────────────
const report = (more) => ({ state: 'healthy', held: 2048, keep: 64 * 1048576, loading: [], news: { tables: [], gone: [], goneColumns: [], columns: [] }, gate: { off: [] }, unrepaired: [], ...more });

describe('status', () => {
  const answers = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'database-copy', 'ANSWERS.md'), 'utf8');
  const numbered = [...answers.matchAll(/^### (\d+)\. /gm)].map((m) => m[1]);
  const CASES = {
    healthy: [report(), 0], loading: [report({ state: 'loading', loading: ['users'] }), 3], behind: [report({ state: 'behind' }), 3],
    'the same id': [report({ state: 'clash', trouble: { kind: 'rule', sameId: true, table: 'users', id: ID } }), 1],
    ...Object.fromEntries(['rule', 'value', 'size', 'empty', 'check', 'column', 'table', 'emptied', 'other'].map((kind) => [`clash: ${kind}`, [report({ state: 'clash', trouble: { kind, table: 'users', id: ID } }), 1]])),
    'by hand': [report({ state: 'stopped', byHand: true }), 1], 'a place without a reason': [report({ state: 'stopped', trouble: null, at: { lsn: '0/200', tables: ['users'], changes: 1 } }), 1], 'cut or not let in': [report({ state: 'apart', trouble: { kind: 'away', unsure: true } }), 1], 'no reason': [report({ state: 'stopped', trouble: null }), 1], apart: [report({ state: 'apart', missing: 'new' }), 1],
    lost: [report({ state: 'lost' }), 1], partly: [report({ state: 'partly' }), 1],
    'rows not repaired': [report({ unrepaired: [{ table: 'users', id: ID, does: 'added' }] }), 1],
    'a new table': [report({ news: { tables: ['gift_cards'], gone: [], goneColumns: [], columns: [] } }), 1], 'a new column': [report({ news: { tables: [], gone: [], goneColumns: [], columns: ['users.nickname'] } }), 1],
    'a column that is gone': [report({ news: { tables: [], gone: [], goneColumns: ['clients.location'], columns: [] } }), 1],
    open: [report({ gate: { off: ['users'] } }), 1],
  };

  it.each(Object.entries(CASES))('%s: always how much the old side holds, and an answer that ANSWERS.md has', (name, [s, code]) => {
    const said = words(s).join('\n');
    expect(exitCode(s)).toBe(code);
    expect(said).toMatch(/The old side holds 2 KB of changes for the copy/);
    const named = [...said.matchAll(/Answer: (\d+) /g)].map((m) => m[1]);
    expect(named.every((a) => numbered.includes(a))).toBe(true);
    if (!['healthy', 'loading'].includes(name)) expect(named.length).toBeGreaterThan(0);
  });

  // A scheduled check goes by the code; the sentence names the one command that frees the disk.
  it('has a code of its own when too much waits or for too long, whatever else is wrong', async () => {
    const old = (at) => ({ query: async (sql) => ({ rows: /peek/.test(sql) ? [{ data: begin(at) }] : [{ now: Date.UTC(2027, 0, 10, 12) }] }) });
    const begin = (at) => { const b = Buffer.alloc(21); b.write('B'); b.writeBigInt64BE(BigInt(at - Date.UTC(2000, 0, 1)) * 1000n, 9); return b; };
    const at = (minutesAgo) => Date.UTC(2027, 0, 10, 12) - minutesAgo * 60000;
    const told = async (s, minutesAgo = 5) => { const r = report({ state: 'stopped', byHand: true, keep: 4 * 1024 ** 3, ...s }); r.warning = await warning({ old: old(at(minutesAgo)), s: r }); return [exitCode(r), words(r).join(' ')]; };
    expect((await told({}))[0]).toBe(1);
    expect((await told({ held: 1024 ** 3 - 1 }))[0]).toBe(1);
    expect(await told({ held: 1024 ** 3 })).toEqual([4, expect.stringMatching(/ACT NOW\. The live database's own disk holds 1\.0 GB .* copy\.js remove --leave=all While .* Answer: 16 /)]);
    expect((await told({ held: 16 * 1048576, keep: 64 * 1048576 }))[0]).toBe(4);
    expect((await told({}, 59))[0]).toBe(1);
    expect(await told({}, 61)).toEqual([4, expect.stringMatching(/The oldest change has waited 61 minutes/)]);
    expect(await told({ state: 'apart', missing: 'new' }, 61)).toEqual([4, expect.stringMatching(/copy\.js remove --old-side-only --leave=all/)]);
    expect((await told({ state: 'behind' }, 61))[0]).toBe(4);
    expect((await told({ state: 'healthy', held: 1024 ** 3 }))[0]).toBe(0);
  });

  // Nobody may be sent to a command that undoes the site's bookings.
  it.each(['stopped', 'lost', 'partly', 'behind', 'none', 'clash'])('once the site was opened (%s): says so, and never to resume, repair or start again', (state) => {
    const s = report({ state, byHand: true, trouble: { kind: 'value', table: 'users', id: ID }, gate: { off: ['users'] }, unrepaired: [{ table: 'users', id: ID }], opening: { moment: '2027-01-10 23:30' } });
    s.warning = { held: 2 * 1024 ** 3, most: 1024 ** 3 };
    const said = words(s).join('\n');
    expect(said).toMatch(/OPENED\. The site was opened on 2027-01-10 23:30 \(India\).*Do not resume/);
    expect([...said.matchAll(/copy\.js ([a-z-]+)/g)].map((m) => m[1]).filter((c) => !['remove', 'stop'].includes(c))).toEqual([]);
    expect([...said.matchAll(/Answer: (\d+) /g)].map((m) => m[1])).toEqual(state === 'none' ? [] : ['15']);
    expect(exitCode({ ...s, warning: null })).toBe(state === 'none' ? 0 : 1);
    expect(words({ ...s, keptAside: 'PERSONAL DATA' })).toContain('PERSONAL DATA');
    expect(exitCode({ ...s, warning: null, keptAside: 'PERSONAL DATA' })).toBe(1);
    if (state !== 'none') expect(exitCode(s)).toBe(4);
  });

  // A small number while nothing arrives would be worse than none.
  it('for how long the new side is behind: from the oldest change that waits, and nothing when it is not known', async () => {
    const begin = (at) => { const b = Buffer.alloc(21); b.write('B'); b.writeBigInt64BE(BigInt(at - Date.UTC(2000, 0, 1)) * 1000n, 9); return b; };
    const now = Date.UTC(2027, 0, 10, 12);
    const old = (waited) => ({ query: async (sql) => {
      if (!/peek/.test(sql)) return { rows: [{ now }] };
      if (waited === 'no publication') throw Object.assign(new Error('x'), { code: '42704' });
      if (waited === 'too slow') throw Object.assign(new Error('x'), { code: '57014' });
      return { rows: waited === null ? [] : [{ data: begin(now - waited * 1000) }] };
    } });
    const after = async (more, waited) => { const s = report(more); s.held = 2 * 1024 ** 3; s.warning = await warning({ old: old(null), s }); return behind({ old: old(waited), s }); };
    expect(await after({}, 5000)).toBe(0);
    for (const state of ['behind', 'stopped', 'clash', 'apart']) {
      expect([state, await after({ state }, 7265)]).toEqual([state, 7265]);
      expect([state, await after({ state }, 0.2)]).toEqual([state, 1]);
      expect([state, await after({ state }, null)]).toEqual([state, 0]); // a quiet night
      expect([state, await after({ state }, 'no publication'), await after({ state }, 'too slow')]).toEqual([state, null, null]);
    }
    for (const more of [{ state: 'lost' }, { state: 'none' }, { state: 'partly' }, { state: 'loading' }, { state: 'stopped', loading: ['users'] }, { state: 'clash', loading: ['users'] }, { state: 'apart', missing: 'new' }, { state: 'stopped', opening: { moment: 'x' } }]) expect([more, await after(more, null)]).toEqual([more, null]);
    expect(await behind({ old: null, s: report({ state: 'apart', missing: 'old' }) })).toBeNull();
    // What warning() has read already is not read again.
    const s = report({ state: 'stopped' });
    s.warning = await warning({ old: old(120), s });
    expect(await behind({ old: { query: async () => { throw new Error('asked again'); } }, s })).toBe(120);
  });

  it('every command the answers name is one that is there', () => {
    const named = [...answers.matchAll(/copy\.js ([a-z-]+)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(20);
    expect(named.filter((c) => !COMMANDS[c])).toEqual([]);
  });

  it('an error of Postgres is told without what the row says', () => {
    const err = Object.assign(new Error(`duplicate key: ${EMAIL}`), { code: '23505', severity: 'ERROR', detail: `Key (email)=(${EMAIL})`, table: 'users', constraint: 'users_email_key' });
    expect(safeError(err)).toBe('Postgres refused it (code 23505, table users, rule users_email_key)');
    expect(safeError(new Error(`something about ${EMAIL}`))).not.toContain(EMAIL);
  });
});

// ── Where it may run ─────────────────────────────────────────────────────────────────────────
const env = (more) => ({
  KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'old-link', OLD_DATABASE_URL: 'postgresql://a:b@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:b@127.0.0.1:5502/koott',
  COPY_LOGIN_URL: 'postgresql://koott_copy:made-up-password-1@old-link:5432/old', ...more,
});
const ALL = ['OLD_DATABASE_URL', 'DATABASE_URL', 'COPY_LOGIN_URL'];

describe('where a command may run', () => {
  it('two databases on this machine are taken', () => expect(problems({ env: env(), needs: ALL })).toEqual([]));

  it.each([
    ['production without the approval', { KOOTT_ENV: 'production' }, /--allow-production/],
    ['the same database twice', { DATABASE_URL: 'postgresql://a:b@127.0.0.1:5501/old' }, /same database/],
    ['another login than the copy\'s', { COPY_LOGIN_URL: 'postgresql://postgres:made-up-password-1@old-link:5432/old' }, /must use the login koott_copy/],
    ['a short password', { COPY_LOGIN_URL: 'postgresql://koott_copy:short@old-link:5432/old' }, /16 or more/],
    ['no address', { OLD_DATABASE_URL: '' }, /OLD_DATABASE_URL is not set/],
  ])('refused: %s', (_, change, why) => {
    const said = problems({ env: env(change), needs: ALL }).join('\n');
    expect(said).toMatch(why);
    expect(said).not.toMatch(/made-up-password-1/);
  });

  const POOLER = 'postgresql://postgres.abcdefghijklmnopqrst:p%40ss@aws-0-made-up.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=/made-up.crt';
  it('through the session pooler the copy\'s login keeps the project\'s ending', () => {
    const as = new URL(oldAsCopy({ OLD_DATABASE_URL: POOLER, COPY_LOGIN_URL: env().COPY_LOGIN_URL }));
    expect([as.username, as.password, as.host, as.search]).toEqual(['koott_copy.abcdefghijklmnopqrst', 'made-up-password-1', 'aws-0-made-up.pooler.supabase.com:5432', '?sslmode=verify-full&sslrootcert=/made-up.crt']);
    expect(new URL(oldAsCopy(env())).username).toBe('koott_copy');
  });

  it('no transaction pooler, no pooler for the copy itself, and no old side without TLS', () => {
    const remote = (change) => problems({ env: env({ KOOTT_ENV: 'staging', ...change }), needs: ALL }).join('\n');
    expect(remote({ OLD_DATABASE_URL: 'postgresql://postgres.abcdefghijklmnopqrst:b@x.pooler.supabase.com:6543/postgres?sslmode=require' })).toMatch(/OLD_DATABASE_URL is a transaction pooler \(port 6543\)/);
    expect(remote({ COPY_LOGIN_URL: 'postgresql://koott_copy:made-up-password-1@db.made-up.example.com:6543/postgres?sslmode=require' })).toMatch(/COPY_LOGIN_URL is a transaction pooler/);
    expect(remote({ COPY_LOGIN_URL: 'postgresql://koott_copy:made-up-password-1@x.pooler.supabase.com:5432/postgres?sslmode=require' })).toMatch(/COPY_LOGIN_URL is a pooler\. Postgres copies only from the direct address/);
    expect(remote({ OLD_DATABASE_URL: 'postgresql://postgres.abcdefghijklmnopqrst:b@x.pooler.supabase.com:5432/postgres' })).toMatch(/OLD_DATABASE_URL is a remote address without TLS/);
    expect(remote({ OLD_DATABASE_URL: POOLER.replace('verify-full&sslrootcert=/made-up.crt', 'require') })).not.toMatch(/pooler|TLS/);
  });

  it('a certificate nobody here knows is said with what the address must end in', () => {
    for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID']) expect(safeError(Object.assign(new Error('x'), { code }))).toMatch(/certificate was not accepted .*sslmode=verify-full&sslrootcert=/);
  });

  it('a session is left with nothing set in it, for a pooler gives it to the next one', async () => {
    const asked = [];
    await leave({ query: async (sql) => { asked.push(sql); }, end: async () => { asked.push('end'); } });
    expect(asked).toEqual(['discard all', 'end']);
    await leave({ query: async () => { throw new Error('gone'); }, end: async () => { asked.push('end'); } });
    expect(asked.at(-1)).toBe('end');
  });

  it('without the aws command status can say why it does not know the reason', () => {
    // A stand-in, so that no test ever runs the real command.
    const asked = [];
    jest.isolateModules(() => {
      jest.doMock('child_process', () => ({ spawnSync: (name) => { asked.push(name); return { error: Object.assign(new Error('x'), { code: 'ENOENT' }) }; } }));
      const { readLog } = require('../scripts/database-copy/clash');
      let said;
      try { readLog('rds:made-up'); } catch (err) { said = err.message; }
      expect(said).toMatch(/does not have the aws command\. ANSWERS\.md, 10/);
    });
    jest.dontMock('child_process');
    expect(asked).toEqual(['aws']);
  });

  it('what is printed and what the page says runs when it is pasted', async () => {
    const printed = async (...more) => { const lines = []; await run({ argv: ['status', ...more], env: env(), out: (l) => lines.push(l), Client: class { on() {} connect() { return Promise.reject(new Error('timeout')); } query() { return Promise.resolve({ rows: [] }); } end() { return Promise.resolve(); } } }); return lines.join('\n'); };
    expect(await printed()).not.toMatch(/(?<!scripts\/database-copy\/)copy\.js [a-z]/);
    const lines = words(report({ state: 'healthy' }));
    expect(lines).toContain('This does not compare rows: copy.js compare');
    expect(pasted(lines[1], false)).toBe('This does not compare rows: node scripts/database-copy/copy.js compare');
    expect(pasted("  copy.js repair users '*' --yes --by=AB", true)).toBe("  node scripts/database-copy/copy.js repair --allow-production users '*' --yes --by=AB");
    expect(pasted('See scripts/database-copy/copy.js status', true)).toBe('See scripts/database-copy/copy.js status');
    const page = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'database-copy', 'ANSWERS.md'), 'utf8');
    expect(page.match(new RegExp(`(?<!node scripts/database-copy/)copy\\.js (?:${Object.keys(COMMANDS).join('|')})\\b.*`, 'g'))).toBeNull();
  });

  it('the copy itself never reads past row security in silence', () => {
    expect(connectionText(env().COPY_LOGIN_URL)).toContain("options='-c row_security=off'");
    expect(connectionText("postgresql://koott_copy:it's%5Cmade-up-pass@old-link:5432/old")).toContain("password='it\\'s\\\\made-up-pass'");
  });

  it('an unknown command, argument or name does nothing', async () => {
    class Never { constructor() { throw new Error('connected'); } }
    for (const argv of [[], ['toString'], ['stop', '--yes'], ['stop', 'users'], ['repair', 'a', 'b', 'c']]) {
      expect(await run({ argv, env: env(), out: () => {}, Client: Never })).toBe(2);
    }
  });
});

// ── What must be kept up when somebody adds to the structure ─────────────────────────────────
describe('later changes', () => {
  const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
  const sql = files.map((f) => fs.readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/--.*$/gm, '')).join('\n');

  it('every trigger the migrations make is proven quiet, by name (deploy/local-aws/quietTriggers.js)', () => {
    const made = [...sql.matchAll(/create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+"?([a-z0-9_%$]+)"?/gi)].map((m) => m[1]).filter(Boolean);
    expect(made.length).toBeGreaterThan(5);
    // A name that is only %I would hide what is made; trg_%1$s_updated_at says it well enough.
    expect(made).not.toContain('%I');
    expect([...new Set(made)].filter((name) => !QUIET[kindOf(name)] && !ELSEWHERE.includes(name))).toEqual([]);
  });

  it('no trigger is made to run for copied rows too', () => {
    expect(sql).not.toMatch(/enable\s+(always|replica)\s+trigger/i);
  });

  it('every pair of columns that hold one value is filled in, or production owns both', () => {
    expect(PAIRS.length).toBeGreaterThan(8);
    expect(PAIRS.filter(owned).map((p) => `${p.table}.${p.to}`).sort()).toEqual(['audit_logs.ip_address', 'expenses.date', 'expenses.description', 'payments.razorpay_order_id']);
    expect(PAIRS.every((p) => TABLES.includes(p.table) && PRODUCTION_COLUMNS[p.table].includes(p.from))).toBe(true);
    expect(PAIRS.some((p) => p.table === 'payments' && p.to === 'razorpay_payment_id' && !owned(p))).toBe(true);
  });

  // Every column the migrations give a copied table and production lacks: { 'clients.gender': default }.
  const added = {};
  const sqlBare = sql.replace(/\n\s*check \([^\n]*\)/g, '');
  const note = (table, column, rest) => {
    if (!PRODUCTION_COLUMNS[table] || !TABLES.includes(table) || PRODUCTION_COLUMNS[table].includes(column)) return;
    const [, value] = /\bdefault\s+('[^']*'(?:::[a-z[\]]+)?|[a-z_]+\(\)|[\w.]+)/i.exec(rest) || [];
    added[`${table}.${column}`] ??= value === "'{}'" ? "'{}'::text[]" : value;
  };
  for (const m of sqlBare.matchAll(/create table (?:if not exists )?(?:public\.)?"?([a-z_]+)"?\s*\(([\s\S]*?)\n\s*\);/gi)) {
    m[2].split('\n').forEach((line) => { const c = /^\s*"?([a-z_0-9]+)"?\s+([a-z].*)$/i.exec(line); if (c && !/^(primary|unique|constraint|foreign|check|references|on)$/i.test(c[1])) note(m[1], c[1], c[2]); });
  }
  for (const m of sqlBare.matchAll(/alter table (?:only )?(?:if exists )?(?:public\.)?"?([a-z_]+)"?([^;]*);/gi)) {
    for (const c of m[2].matchAll(/add column (?:if not exists )?"?([a-z_0-9]+)"?([^\n]*)/gi)) note(m[1], c[1], c[2]);
    for (const c of m[2].matchAll(/alter column "?([a-z_0-9]+)"? set default ([^\n;]*)/gi)) if (`${m[1]}.${c[1]}` in added) added[`${m[1]}.${c[1]}`] = c[2];
  }
  const names = Object.keys(added);
  const defaults = Object.fromEntries(Object.entries(added).filter(([, v]) => v !== undefined));

  it('every column only the new structure has says what an old row has there (newColumns.js)', () => {
    expect(names.length).toBeGreaterThan(150);
    expect(newColumnProblems(names, defaults)).toEqual([]);
  });

  it('a new column without an answer, and a default nobody thought of, are named', () => {
    expect(newColumnProblems([...names, 'clients.nickname'], defaults).join()).toMatch(/clients\.nickname is only in the new structure and has no answer/);
    expect(newColumnProblems(names, { ...defaults, 'monthly_finance_dashboard.refund_total': '0' }).join()).toMatch(/refund_total is said to stay empty, and every copied row would get 0/);
    expect(newColumnProblems(names, { ...defaults, 'client_packages.purchased_at': 'now()' }).join()).toMatch(/purchased_at would hold the moment of the copy/);
    expect(newColumnProblems(names, { ...defaults, 'clients.time_zone': "'Asia/Kolkata'::text" }).join()).toMatch(/time_zone is said to stay empty/);
    expect(newColumnProblems(names, { ...defaults, 'payments.payment_channel': "'direct'::text" }).join()).toMatch(/payment_channel is to be filled, but every copied row gets/);
    expect(newColumnProblems(names.filter((n) => n !== 'users.name'), defaults).join()).toMatch(/answers for users\.name/);
  });

  it('every column of both structures reaches the old side by the return feed, or back.js held names it', () => {
    const { namedAs, BY_ID } = require('../scripts/database-copy/backRules');
    const theirs = Object.entries(PRODUCTION_COLUMNS).flatMap(([t, columns]) => columns.map((c) => `${t}.${c}`));
    const nobody = (list) => list.filter((n) => namedAs(...n.split('.')) === null);
    expect(nobody([...theirs, ...names])).toEqual([]);
    expect(nobody([...names, 'clients.nickname'])).toEqual(['clients.nickname']);
    // Only what production has is sent, and only what it lacks is named as ours.
    expect(theirs.filter((n) => !['sent', 'password', 'table'].includes(namedAs(...n.split('.'))))).toEqual([]);
    expect(names.filter((n) => ['sent', 'password', 'table'].includes(namedAs(...n.split('.'))))).toEqual([]);
    expect(Object.keys(BY_ID).filter((n) => !names.includes(n))).toEqual([]);
    // What the old system goes on doing although Koott stopped it here is named row by row.
    expect(['psychologists.is_active', 'clients.reminder_whatsapp', 'clients.reminder_email'].map((n) => namedAs(...n.split('.')))).toEqual(['by id', 'by id', 'by id']);
    expect(namedAs('payments', 'discount_amount')).toBe('not the default');
  });

  it('fill-in fills exactly the columns that say so', () => {
    // These come from the saved live pages or from 0054's statement, not from one of the steps.
    const elsewhere = ['qualifications', 'slug', 'seo_title', 'seo_description', 'shown_on_site'].map((c) => `psychologists.${c}`);
    const written = steps({ last: true }).flatMap((s) => [...s.set.matchAll(/(?:^|, )"?([a-z_]+)"? = /g)].map((m) => `${s.table}.${m[1]}`));
    const filled = Object.keys(NEW_COLUMNS).filter((c) => NEW_COLUMNS[c].answer === 'filled');
    expect([...new Set([...written, ...elsewhere])].sort()).toEqual(filled.sort());
  });

  it('a purchase\'s day can come from created_at, because production never leaves that empty', () => {
    const { tables } = loadProduction();
    expect(tables.find((t) => t.name === 'client_packages').columns).toContain('created_at timestamp with time zone not null');
  });

  it('no step writes a column production owns, or where a value is', () => {
    for (const s of steps({ last: true })) {
      for (const [, column] of s.set.matchAll(/(?:^|, )"?([a-z_]+)"? = /g)) {
        expect(PRODUCTION_COLUMNS[s.table]).not.toContain(column);
        if (column !== 'gateway_fee') expect(s.where).toMatch(new RegExp(`"?${column}"? is null`));
      }
    }
  });
});
