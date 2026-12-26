/**
 * The return feed's own sender (story 2.3), the form for hosted databases: what can be seen without a database.
 * Everything a real Postgres must show is in deploy/local-aws/proveSend.js and proveBack.js sender.
 */
const back = require('../scripts/database-copy/back');
const way = require('../scripts/database-copy/backSend');
const sender = require('../scripts/database-copy/sender');
const { goes, SENT } = require('../scripts/database-copy/backRules');
const { readTransactions, waitingUpTo, lsnNumber } = require('../scripts/database-copy/changes');
const { PRODUCTION_COLUMNS, problems } = require('../scripts/database-copy/sides');

const ID = '3316dedc-26a1-576e-8f34-9dfde4df58c6';
const HERE = { KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://a:made-up@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:made-up@localhost:5502/koott', BACK_LOGIN_URL: 'postgresql://koott_back:made-up-made-up-1@localhost:5502/koott', SENDER_LOGIN_URL: 'postgresql://koott_sender:made-up-made-up-2@127.0.0.1:5501/old' };
const AWAY = { ...HERE, KOOTT_ENV: 'staging', DATABASE_URL: 'postgresql://a:made-up@koott.abc.ap-south-1.rds.amazonaws.com:5432/koott?sslmode=require' };
const never = class { constructor() { throw new Error('it connected'); } };
const run = async (o) => { const lines = []; const code = await sender.run({ argv: [], out: (l) => lines.push(l), Client: never, ...o }); return { code, text: lines.join('\n') }; };

describe('where it may run', () => {
  it('not for databases on this Mac, where Postgres carries the feed', async () => {
    const r = await run({ env: HERE });
    expect(r).toEqual({ code: 2, text: expect.stringMatching(/^Refusing: these databases are on this Mac/) });
  });
  it('the way a proof starts it never reaches a hosted database', async () => {
    expect(await run({ env: AWAY, forProof: true })).toEqual({ code: 2, text: 'Refusing: a proof never touches a hosted database' });
  });
  it('no argument and no setting starts it as a proof does, or gives back.js another transport', async () => {
    expect((await run({ env: { ...HERE, forProof: '1', PROOF: '1' }, argv: ['--for-proof'] })).code).toBe(2);
    const fs = require('fs');
    for (const f of ['sender', 'back', 'backSend', 'backWay']) expect(fs.readFileSync(require.resolve(`../scripts/database-copy/${f}`), 'utf8')).not.toMatch(/process\.env\.|env\.[A-Z_]*PROOF/);
    const main = (f) => fs.readFileSync(require.resolve(`../scripts/database-copy/${f}`), 'utf8').split('require.main === module')[1];
    expect(main('sender')).not.toMatch(/forProof|\bat\b|slot|origin|times/);
    expect(main('back')).not.toMatch(/\bway\b/);
  });
  it('production only when it is said, and no password is printed', async () => {
    const r = await run({ env: { ...AWAY, KOOTT_ENV: 'production' } });
    expect(r.code).toBe(2);
    expect(r.text).toMatch(/--allow-production/);
    expect(r.text).not.toMatch(/made-up/);
  });
});

describe('the login of its own (senderLogin.js)', () => {
  const senderLogin = require('../scripts/database-copy/senderLogin');
  const HOST = `x.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=${require('path').join(__dirname, '..', 'certs', 'supabase-root-2021.crt')}`;
  const wrong = (url) => problems({ env: { ...AWAY, SENDER_LOGIN_URL: url }, needs: ['SENDER_LOGIN_URL', 'DATABASE_URL', 'BACK_LOGIN_URL'] }).join('\n');
  it('the sender takes no other login, and never the one that owns the tables', () => {
    expect(wrong(`postgresql://koott_sender.madeupref:made-up-made-up-2@${HOST}`)).not.toMatch(/SENDER_LOGIN_URL/);
    expect(wrong(`postgresql://postgres.madeupref:made-up-made-up-2@${HOST}`)).toMatch(/must use the login koott_sender/);
    expect(wrong(`postgresql://koott_sender.madeupref:short@${HOST}`)).toMatch(/16 or more/);
    expect(wrong(`postgresql://koott_sender.madeupref:made-up-made-up-2@${HOST.replace('5432', '6543')}`)).toMatch(/transaction pooler/);
    expect(wrong(`postgresql://koott_sender.madeupref:made-up-made-up-2@${HOST.split('?')[0]}`)).toMatch(/SENDER_LOGIN_URL is a remote address without TLS/);
    expect(wrong(AWAY.DATABASE_URL)).toMatch(/SENDER_LOGIN_URL and DATABASE_URL are the same database/);
    const source = require('fs').readFileSync(require.resolve('../scripts/database-copy/sender'), 'utf8');
    expect(source).not.toMatch(/OLD_DATABASE_URL/);
  });
  it('gets only what it needs, in one transaction, and its password is sent as a verifier', async () => {
    const [sent, lines] = [[], []];
    const Client = class {
      constructor(o) { this.own = /koott_sender/.test(o.connectionString); }
      on() {} async connect() {} async end() {}
      async query(q) {
        const sql = q.text || q; if (!this.own) sent.push(sql);
        return { rows: /pg_db_role_setting/.test(sql) ? (sent.includes('commit') ? [{ login: true, sees: true, enters: true, role: 'replica', closed: [] }] : []) : [{ is: 'replica' }] };
      }
    };
    const code = await senderLogin.run({ argv: [], env: HERE, out: (l) => lines.push(l), Client });
    expect([code, lines.at(-1)]).toEqual([0, expect.stringMatching(/links and triggers are off/)]);
    const work = sent.slice(sent.indexOf('begin read write'), sent.indexOf('commit') + 1);
    expect(work).toHaveLength(6);
    expect(work[1]).toMatch(/^create role koott_sender login bypassrls connection limit 5 password 'SCRAM-SHA-256\$/);
    expect(work[2]).toBe("alter role koott_sender set session_replication_role=replica");
    expect(work[4]).toMatch(/^grant select, insert, update, delete on table public\./);
    expect([...sent, ...lines].join('\n')).not.toMatch(/made-up-made-up/);
  });
  it.each([
    ['an attribute', { attributes: ['createrole'] }, 'it has the attribute createrole'],
    ['a membership', { groups: ['service_role'] }, 'it is a member of service_role'],
    ['a member', { members: ['made_up_shop'] }, 'made_up_shop is a member of it'],
    ['a right elsewhere', { things: ['it has a right on table made_up'] }, 'it has a right on table made_up'],
    ['a wider right', { rights: ['it has the right truncate on clients'] }, 'it has the right truncate on clients'],
    ['a setting', { settings: ['default_transaction_read_only=off'] }, 'it has the setting default_transaction_read_only=off'],
    ['more connections', { connections: -1 }, 'it may have any number of connections'],
  ])('a login of that name with %s more is refused by name, and nothing is changed', async (_, more, says) => {
    const [sent, lines] = [[], []];
    const Client = class { on() {} async connect() {} async end() {} async query(q) { sent.push(q.text || q); return { rows: [{ login: true, sees: true, enters: true, role: 'replica', closed: [], ...more }] }; } };
    expect(await senderLogin.run({ argv: [], env: HERE, out: (l) => lines.push(l), Client })).toBe(1);
    expect(lines.at(-1)).toContain(`Nothing was changed: there is a login koott_sender already. koott_sender holds more than the sender needs: ${says}. Find out who gave it that`);
    expect(sent.join()).not.toMatch(/create role|alter role|grant /);
    const old = { query: async () => ({ rows: [{ login: true, sees: true, enters: true, role: 'replica', closed: [], ...more }] }) };
    expect((await senderLogin.wrongWith(old)).join()).toContain(says); // and back.js start
  });
  it('knows only its own arguments', async () => {
    for (const argv of [['--also-open'], ['--yes'], ['--away', 'x']]) expect(await senderLogin.run({ argv, env: HERE, out: () => {}, Client: never })).toBe(2);
  });
});

describe('what is written on the old side', () => {
  const row = (table, more) => ({ ...Object.fromEntries(PRODUCTION_COLUMNS[table].map((c) => [c, null])), id: ID, ...more });
  it('a value goes as the text it came as, beside the statement and without a cast, which could cut it short', () => {
    const exact = '12345678901234.123456789';
    const [text, values] = sender.statement('payments', goes({ does: 'added', table: 'payments', id: ID, row: row('payments', { amount: exact }) }));
    expect(text).toMatch(/^insert into public\."payments" \(/);
    expect(text).not.toMatch(/::|1234/);
    expect(values).toContain(exact);
    expect(values).toHaveLength(SENT.payments.length);
  });
  it('a changed row is found by the id it had, a deleted one by its own', () => {
    expect(sender.statement('clients', goes({ does: 'changed', table: 'clients', id: 'new', was: 'old', row: { id: 'new', location: 'x' } }))).toEqual(['update public."clients" set "id" = $1, "location" = $2 where "id" = $3', ['new', 'x', 'old']]);
    expect(sender.statement('therapist_sheets', { does: 'delete', key: ID })).toEqual(['delete from public."therapist_sheets" where "psychologist_id" = $1', [ID]]);
  });
  it('a new account whose long value did not come along is not written in part', () => {
    const { profile_picture_url: _, ...rest } = row('users', { role: 'finance', email: 'x' });
    const change = { does: 'changed', table: 'users', id: ID, before: { id: ID, role: 'hr' } };
    expect(sender.notWhole({ ...change, row: rest })).toBe(true);
    expect(sender.notWhole({ ...change, row: { ...rest, profile_picture_url: null } })).toBe(false);
    expect(sender.notWhole({ ...change, before: { id: ID, role: 'admin' }, row: rest })).toBe(false); // the old side has it already
    expect(sender.notWhole({ ...change, does: 'added', table: 'coupons', row: {} })).toBe(false);
  });
  it('a refusal is one of the change itself, not a server that is away, busy or only reads', () => {
    const err = (code) => Object.assign(new Error('x'), { code, severity: 'ERROR' });
    for (const c of ['23505', '22001', '42501', '42703']) expect(sender.isRefusal(err(c))).toBe(true);
    for (const c of ['25006', '40P01', '53100', '55P03', '57P01', '08006']) expect(sender.isRefusal(err(c))).toBe(false);
    expect(sender.isRefusal(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(false);
  });
});

describe('what the sender wrote is told from the old system\'s own rows', () => {
  const n = (size, value) => { const b = Buffer.alloc(size); if (size === 8) b.writeBigUInt64BE(BigInt(value)); else b.writeUIntBE(value, 0, size); return b; };
  const B = (lsn) => Buffer.concat([Buffer.from('B'), n(8, lsnNumber(lsn)), n(8, 0), n(4, 7)]);
  const C = (lsn, end) => Buffer.concat([Buffer.from('C'), n(1, 0), n(8, lsnNumber(lsn)), n(8, lsnNumber(end)), n(8, 0)]);
  const M = (inside, prefix) => Buffer.concat([Buffer.from('M'), n(1, inside), n(8, 1), Buffer.from(`${prefix}\0`), n(4, 0)]);
  const feed = [B('0/10'), M(1, 'koott_back'), C('0/10', '0/20')];
  const theirs = [B('0/30'), M(1, 'another'), C('0/30', '0/40')];
  it('by its word inside the transaction, and only by that one', () => {
    // The one outside a transaction only puts the number on the disk.
    expect(readTransactions([M(0, 'koott_back'), ...feed, M(0, 'koott_back'), ...theirs]).map((t) => t.byFeed)).toEqual([true, undefined]);
  });
  it('so copy.js does not count it as late, however many stand in front', async () => {
    const asked = [];
    const old = { query: async (sql, [, most]) => { asked.push(most); return { rows: [...feed, ...(most === 1 ? [] : theirs)].map((data) => ({ data })) }; } };
    expect((await waitingUpTo(old, null, { most: 1 })).map((t) => t.lsn)).toEqual(['0/30']);
    expect(asked).toEqual([1, 100]);
    expect((await waitingUpTo(old, null, { byFeed: true })).map((t) => t.lsn)).toEqual(['0/10', '0/30']);
  });

  const both = (messages) => {
    const did = [];
    const answer = (sql) => {
      if (/peek_binary/.test(sql)) return messages.map((data) => ({ data }));
      if (/slot_advance/.test(sql)) return [];
      return null;
    };
    const old = { query: async (sql, values) => { if (/advance/.test(sql)) did.push(values); const rows = answer(sql) || [{ slot: { active: false, wal_status: 'reserved' }, publication: 1, login: 1 }]; return { rows, rowCount: rows.length }; } };
    return { old, did };
  };
  it('and copy.js resume passes over it, and refuses when somebody else wrote in between', async () => {
    const start = require('fs').readFileSync(require.resolve('../scripts/database-copy/start'), 'utf8'); // the file: measured for coverage, a function's own text is another
    expect(start.slice(start.indexOf('async function resume('))).toMatch(/back_sent\) await passFeed\(old\)/);
    const { passFeed } = require('../scripts/database-copy/start');
    const first = both([...feed, ...theirs]);
    await passFeed(first.old);
    expect(first.did).toEqual([['koott_copy', '0/20']]);
    const mixed = both([...theirs, B('0/50'), M(1, 'koott_back'), C('0/50', '0/60')]);
    await expect(passFeed(mixed.old)).rejects.toThrow(/so did others in between.*Nothing was changed/);
    expect(mixed.did).toEqual([]);
    const none = both(theirs);
    await passFeed(none.old);
    expect(none.did).toEqual([]);
  });
});

describe('back.js with the sender', () => {
  /** A new side whose row of the sender is this. */
  const fresh = (row) => ({ query: async (sql) => ({ rows: /to_regclass/.test(sql) ? [{ yes: row !== null }] : [row] }) });
  const row = (more) => ({ wanted: true, ended: false, errors: 0, says: null, moment: '2026-12-26 01:00:00', ago: 3, reading: false, ...more });
  it('state knows whether one runs: by who reads the slot, or by its last word between two tries', async () => {
    expect(await way.state({ fresh: fresh(null) })).toBeNull();
    expect(await way.state({ fresh: fresh(row({ reading: true, ago: 9999, says: 'old words' })) })).toEqual({ on: true, errors: 0, running: true, says: null });
    expect(await way.state({ fresh: fresh(row({ says: 'The old side: away.' })) })).toMatchObject({ running: true, says: expect.stringMatching(/^The sender runs, and tries again every few seconds\. The old side: away\. The new side keeps/) });
    expect(await way.state({ fresh: fresh(row({ ago: 60, says: 'Its words.' })) })).toMatchObject({ running: false, says: expect.stringMatching(/^NO SENDER RUNS\. The last one was heard of at 2026-12-26 01:00:00 \(UTC\)\. Its words\. Start its task again/) });
    // One that stopped because nobody can know must not look as if it tried again, nor be simply started.
    expect(await way.state({ fresh: fresh(row({ ended: true, says: 'Nobody can say. Call the builder.' })) })).toMatchObject({ running: false, says: expect.stringMatching(/^NO SENDER RUNS\. The last one stopped by itself at 2026-12-26 01:00:00 \(UTC\)\. Nobody can say\. Call the builder\. (?!.*Start its task)/) });
    expect(await way.state({ fresh: fresh(row({ ended: true })) })).toMatchObject({ running: false, says: expect.stringMatching(/^NO SENDER RUNS\. The last one was heard of/) });
    expect(await way.state({ fresh: fresh(row({ ago: null, moment: null })) })).toMatchObject({ on: true, running: false, says: expect.stringMatching(/^NO SENDER RUNS, and none ever did/) });
    expect(await way.state({ fresh: fresh(row({ wanted: false })) })).toMatchObject({ on: false });
  });
  it('says for how many hours the new side still keeps the changes, and never that nothing can be lost', async () => {
    const GB = 1024 ** 3;
    const says = async (more) => (await way.state({ fresh: fresh(row({ ago: 60, ...more })) })).says;
    expect(await says({ room: 45 * GB, waits: 5 * GB })).toMatch(/for about 60 hour\(s\) more\. After that the way back is LOST/); // as an idle server writes
    expect(await says({ room: 45 * GB, waits: 5 * GB, ago: 3600 })).toMatch(/for about 9 hour/); // more is written
    expect(await says({ room: 45 * GB, waits: 1, ago: 36000 })).toMatch(/for about 60 hour/);
    expect(await says({ room: 0.5 * GB, waits: 49 * GB })).toMatch(/for less than an hour more/);
    expect(await says({ room: null })).toMatch(/without a limit: its disk fills up/);
    expect(await says({ room: 45 * GB })).not.toMatch(/Nothing is lost/);
  });
  it('an outcome is only what the old side says; a number it does not know is no answer', async () => {
    const old = (answer) => ({ query: async () => { if (answer instanceof Error) throw answer; return { rows: [{ is: answer }] }; } });
    expect(await way.outcome(old('committed'), '9')).toBe('committed');
    expect(await way.outcome(old(null), '9')).toBeNull();
    expect(await way.outcome(old(Object.assign(new Error('in the future'), { code: '22023' })), '9')).toBeNull();
    await expect(way.outcome(old(Object.assign(new Error('gone'), { code: '57P01' })), '9')).rejects.toThrow('gone');
  });
  /** The old side's answer about the login koott_sender. */
  const GOOD = { login: true, sees: true, enters: true, role: 'replica', closed: [] };
  const asked = (is, sql = []) => ({ sql, query: async (q) => { sql.push(q.text || q); return { rows: /pg_db_role_setting/.test(q.text || '') && is ? [is] : /pg_control_system/.test(q) ? [{ is: 'x' }] : [] }; } });
  it.each([
    ['no login', null, /there is no login koott_sender/],
    ['no setting', { ...GOOD, role: null }, /does not have the setting that keeps links and triggers off/],
    ['another value', { ...GOOD, role: 'origin' }, /does not have the setting/],
    ['row security', { ...GOOD, sees: false }, /row security holds/],
    ['a table it may not write in', { ...GOOD, closed: ['payments'] }, /may not read and write in payments/],
    ['no sign-in', { ...GOOD, login: false }, /may not sign in/],
  ])('begin refuses before anything is made, and says what to run: %s', async (_, is, why) => {
    const none = { query: async () => { throw new Error('it wrote on the new side'); } };
    const old = asked(is);
    await expect(way.begin({ old, fresh: none })).rejects.toThrow(why);
    await expect(way.begin({ old, fresh: none })).rejects.toThrow(/Nothing was started\. First: node scripts\/database-copy\/senderLogin\.js/);
    expect(old.sql.join()).not.toMatch(/emit_message/);
    await expect(way.begin({ old: asked(GOOD), fresh: none })).rejects.toThrow('it wrote on the new side');
  });
  it('a session is only looked at: the login may not set it, and one without the setting is not written in', async () => {
    const session = (now) => { const sql = []; return { sql, query: async (q) => { sql.push(q); return { rows: [{ is: now }] }; } }; };
    const good = session('replica');
    await way.ready(good);
    expect(good.sql.join()).not.toMatch(/set session_replication_role/);
    for (const now of ['origin', 'local', undefined]) await expect(way.ready(session(now))).rejects.toThrow(/began before the login got its setting, or the login has not got it\. Nothing is written in it.*senderLogin\.js/);
  });
  /** An old side with the login on it. `fails`: { a piece of a statement: the code it is refused with }. */
  const withLogin = (fails, more = {}) => {
    const did = [];
    let there = true;
    return { did, query: async (q) => {
      const sql = q.text || q;
      did.push(sql);
      const no = Object.keys(fails).find((piece) => sql.startsWith(piece));
      if (no) throw Object.assign(new Error('no'), { code: fails[no], severity: 'ERROR' });
      if (/^drop role/.test(sql)) there = false;
      return { rows: /pg_shdepend/.test(sql) && there ? [{ login: false, closed: [], ...more }] : [] };
    } };
  };
  const newSide = (did) => ({ query: async (q) => { did.push(q); return { rows: /to_regclass/.test(q) ? [{ yes: true }] : [row({ wanted: false })] }; } });
  it('remove shuts the login out first, for good, and only then drops it', async () => {
    const old = withLogin({});
    const ctx = { old, fresh: newSide(old.did) };
    expect(await way.remove(ctx)).toBe(true);
    const at = (piece) => old.did.findIndex((q) => q.startsWith(piece));
    expect([at('alter role koott_sender nologin'), at('revoke all on table'), at('commit'), at('drop role'), at('drop table')].every((n, i, all) => n > (i ? all[i - 1] : 0))).toBe(true);
    expect(ctx.stays).toBeNull();
    expect(await way.remove({ old: null, fresh: newSide([]) })).toBe(true); // the old side is away
  });
  it('a login that owns something is shut out all the same: it is said in plain words, and the feed is still taken away', async () => {
    const old = withLogin({ 'drop role': '2BP01' }, { things: ['it owns large object 7'] });
    const ctx = { old, fresh: newSide(old.did) };
    expect(await way.remove(ctx)).toBe(true);
    expect(old.did).toEqual(expect.arrayContaining(['commit', expect.stringMatching(/^drop table/)]));
    expect(old.did).not.toContain('rollback');
    expect(ctx.stays).toMatch(/^the login koott_sender can no longer sign in or write; it stands there because it owns large object 7\. .*To finish.*drop owned by koott_sender; drop role koott_sender;$/);
  });
  it('one that could not be shut out stops the end, before the feed\'s row goes', async () => {
    const old = withLogin({ 'alter role': '42501' });
    await expect(way.remove({ old, fresh: newSide(old.did) })).rejects.toThrow(/could not be shut out.*may still write there/);
    expect(old.did.join()).not.toMatch(/drop table/);
  });
  it('hold waits while a transaction noted before is still under way on the old side', async () => {
    const statuses = ['in progress', 'in progress', 'committed'];
    const old = { query: async () => ({ rows: [{ is: statuses.shift() }] }) };
    await way.hold({ old, fresh: fresh(row({ xid: '9' })) });
    expect(statuses).toEqual([]);
  });
  it('its words name no subscription, and every sentence of back.js that names one can be replaced', () => {
    expect(Object.values(way.words).join()).not.toMatch(/subscription/);
    const source = require('fs').readFileSync(require.resolve('../scripts/database-copy/back'), 'utf8');
    const [, list] = /const WORDS = \{([\s\S]*?)\n\};/.exec(source);
    expect([...list.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]).sort()).toEqual(Object.keys(way.words).sort());
    expect(back.pasted(way.words.stopped)).toMatch(/node scripts\/database-copy\/back\.js start$/);
  });
});

it('a message is kept as it came, although pg uses its memory again for the next', () => {
  expect(require('fs').readFileSync(require.resolve('../scripts/database-copy/sender'), 'utf8')).toMatch(/const data = Buffer\.from\(chunk\)/);
});

describe('the program\'s loop, with databases that answer as told', () => {
  /** `old` and `slot`: what connecting there does; the new side has a row of the feed. */
  const world = ({ old, slot, lost = false }) => class {
    constructor(config) { this.config = config; this.connection = { stream: { destroy() {}, pause() {}, resume() {} }, on() {}, once() {}, sendCopyFromChunk() {}, endCopyFrom() {} }; this.connectionParameters = {}; }
    on() {} once() {}
    async connect() { if (/\/old$/.test(this.config.connectionString)) old(); }
    async query(sql) {
      const text = String(sql.text || sql);
      if (/^START_REPLICATION/.test(text)) return slot();
      if (/current_setting/.test(text)) return { rows: [{ is: 'replica' }] };
      if (/pg_backend_pid/.test(text)) return { rows: [{ pid: 1 }] };
      if (/to_regclass/.test(text)) return { rows: [{ yes: true }] };
      if (/slot_name = \$1 and/.test(text)) return { rowCount: lost && /wal_status = 'lost'/.test(text) ? 1 : 0, rows: [] };
      return { rowCount: 1, rows: [{ wanted: true }] };
    }
    async end() {}
  };
  const away = () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); };
  const busy = async () => { await new Promise((r) => { setTimeout(r, 1); }); throw Object.assign(new Error('x'), { code: '55006', severity: 'ERROR' }); };
  const go = async ({ times, ms, ...how }) => {
    const lines = [];
    let alive = 0;
    let stop;
    const over = sender.run({ argv: [], env: HERE, out: (l) => lines.push(l), Client: world(how), forProof: true, times: { again: 5, ...times }, onStop: (s) => { stop = s; }, alive: () => { alive += 1; } });
    let timer;
    const code = await Promise.race([over, new Promise((r) => { timer = setTimeout(() => r('alive'), ms); })]);
    clearTimeout(timer);
    if (code === 'alive') stop();
    await over;
    return { code, lines, alive };
  };
  it('two looks at the slot with another trouble in between do not end the only sender; a slot that stays taken does', async () => {
    let n = 0;
    const mixed = await go({ old: () => { n += 1; if (n % 3 === 0) away(); }, slot: busy, times: { other: 60 }, ms: 500 });
    expect(n).toBeGreaterThan(20);
    expect(mixed.code).toBe('alive');
    const taken = await go({ old: () => {}, slot: busy, times: { other: 60 }, ms: 3000 });
    expect(taken.code).toBe(1);
    expect(taken.lines.at(-1)).toMatch(/Another sender reads the feed/);
  });
  it('the same trouble is one line until some minutes are over, and then one says that it lives', async () => {
    const r = await go({ old: away, slot: busy, times: { quiet: 200, tick: 20 }, ms: 500 });
    const said = r.lines.filter((l) => /^The old side: .*could not be reached/.test(l));
    expect(said.length).toBeGreaterThanOrEqual(2);
    expect(said.length).toBeLessThanOrEqual(5);
    expect(r.lines.filter((l) => l === 'Sending.')).toHaveLength(1);
  });
  it('gives no sign of life for the alarm while it runs and cannot send', async () => {
    for (const how of [{ old: away, slot: busy }, { old: () => {}, slot: busy, times: { other: 60000, tick: 20 } }]) expect((await go({ times: { tick: 20 }, ms: 300, ...how })).alive).toBe(0);
  });
  it('after a trouble only what was completed is a sign of life, or that nothing waits; not a minute without a word', () => {
    const says = (x) => { const r = sender.minuteOf({ transactions: 0, taken: 0, troubled: false, nothingToDo: false, ...x }); return [r.alive, r.calm]; };
    expect(says({ troubled: true, taken: 3 })).toEqual([false, false]); // each try writes a little, and stops at the same locked row
    expect(says({ troubled: true })).toEqual([false, false]);
    expect(says({ troubled: true, transactions: 1 })).toEqual([true, true]);
    expect(says({ troubled: true, nothingToDo: true })).toEqual([true, true]);
    expect(says({ taken: 3 })).toEqual([true, false]); // one big transaction, minutes long
    expect(says({})).toEqual([false, false]);
  });
  it('a feed the new side has let go of is over: it says LOST and ends with 1', async () => {
    const slot = async () => { throw Object.assign(new Error('x'), { code: '55000', severity: 'ERROR' }); };
    const r = await go({ old: () => {}, slot, lost: true, ms: 2000 });
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toMatch(/^LOST\./);
  });
});

describe('a session from before the login got its setting', () => {
  const { EventEmitter } = require('events');
  const senderLogin = require('../scripts/database-copy/senderLogin');
  const old = (roles) => {
    const sessions = [];
    const Client = class extends EventEmitter {
      constructor(o) { super(); this.connection = new EventEmitter(); this.connection.stream = Object.assign(new EventEmitter(), { destroy() {}, setNoDelay() {} }); this.own = /koott_sender/.test(o.connectionString); if (this.own) { this.n = sessions.length; sessions.push([]); } }
      async connect() {} async end() {}
      async query(q) {
        const sql = q.text || q; if (this.own) sessions[this.n].push(sql);
        if (/current_setting\('session_replication_role'\)/.test(sql)) return { rows: [{ is: roles[this.n] || 'replica' }] };
        if (/pg_db_role_setting/.test(sql)) return { rows: [{ login: true, sees: true, enters: true, role: 'replica', closed: [] }] };
        if (/to_regclass/.test(sql)) return { rows: [{ yes: true }] };
        if (/back_sender/.test(sql)) return { rows: [{ wanted: true, sender: null, xid: null, old_is: 'x', is: 'x' }], rowCount: 1 };
        return { rows: [{ is: 'x' }], rowCount: 1 };
      }
    };
    return { sessions, Client };
  };
  it('senderLogin.js ends an old session and takes another', async () => {
    const o = old(['origin']);
    expect(await senderLogin.run({ argv: [], env: HERE, out: () => {}, Client: o.Client })).toBe(0);
    expect(o.sessions).toHaveLength(2);
    expect(o.sessions[0].join()).toMatch(/pg_terminate_backend\(pg_backend_pid/);
  });
  it('the sender writes nothing in an old session, ends it, and takes another by itself', async () => {
    const o = old(['origin', 'origin']); const lines = []; let stop;
    const done = sender.run({ argv: [], env: HERE, out: (l) => lines.push(l), Client: o.Client, forProof: true, times: { again: 5 }, onStop: (s) => { stop = s; } });
    for (let i = 0; i < 100 && o.sessions.length < 2; i += 1) await new Promise((r) => { setTimeout(r, 10); });
    stop(); await done;
    expect(o.sessions.length).toBeGreaterThan(1);
    for (const s of o.sessions.slice(0, 2)) { expect(s.join()).toMatch(/pg_terminate_backend\(pg_backend_pid/); expect(s.join()).not.toMatch(/insert|update|begin/i); }
    expect(lines.join('\n')).toMatch(/links and triggers on/);
  });
});
