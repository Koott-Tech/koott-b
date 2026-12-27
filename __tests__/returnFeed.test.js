/**
 * The return feed (story 2.3, part B): what can be seen without a database. Everything a real Postgres must
 * show is in deploy/local-aws/proveBack.js.
 */
const rules = require('../scripts/database-copy/backRules');
const back = require('../scripts/database-copy/back');
const copy = require('../scripts/database-copy/copy');
const backRights = require('../scripts/database-copy/backRights');
const { open, wayBack } = require('../scripts/database-copy/writes');
const { takesWrites } = require('../scripts/database-copy/waiting');
const { transportFor } = require('../scripts/database-copy/backWay');
const { hosted, TABLES, PRODUCTION_COLUMNS } = require('../scripts/database-copy/sides');
const { loadProduction } = require('../scripts/production-upgrade/structure');
const { readTransactions, lsnNumber } = require('../scripts/database-copy/changes');
const { ROLE_KEPT } = require('../utils/staffRoles');
const { SHARED } = require('../scripts/wix-backup/new-load');

const { goes, between, meant, SENT, NOT_SENT, ROLES } = rules;
const ID = '3316dedc-26a1-576e-8f34-9dfde4df58c6';
/** A whole row of the new side, as text, with everything it has there. */
const whole = (table, values = {}) => ({ ...Object.fromEntries(PRODUCTION_COLUMNS[table].map((c) => [c, null])), id: ID, only_here: 'x', ...values });
const user = (role, more = {}) => whole('users', { role, password_hash: 'secret', ...more });

describe('what one change becomes on the old side', () => {
  it('a new row goes with every column the old side has, and none it does not have', () => {
    const got = goes({ does: 'added', table: 'payments', id: ID, row: whole('payments', { razorpay_payment_id: 'pay_1' }) });
    expect(got).toMatchObject({ does: 'add', key: ID });
    expect(Object.keys(got.values).sort()).toEqual([...PRODUCTION_COLUMNS.payments].sort());
  });

  it('amounts, days and times go as the text the database wrote, to the last digit', () => {
    const values = { price: '12345678901234.123456789', scheduled_date: '2026-12-26', scheduled_time: '10:30:00', created_at: '2026-12-26 01:00:00.123456+00' };
    expect(goes({ does: 'changed', table: 'sessions', id: ID, row: { id: ID, ...values } }).values).toEqual({ id: ID, ...values });
    for (const read of [1499.995, new Date(0), 5n, undefined]) {
      expect(() => goes({ does: 'changed', table: 'sessions', id: ID, row: { id: ID, price: read } })).toThrow('sessions.price must be read as text');
    }
  });

  it('no password is ever among the values, of a new row or a changed one', () => {
    for (const does of ['added', 'changed']) {
      expect(Object.keys(goes({ does, table: 'users', id: ID, row: user('client') }).values)).not.toContain('password_hash');
      const therapist = goes({ does, table: 'psychologists', id: ID, row: whole('psychologists', { password_hash: 'a', private_note_password_hash: 'b' }) });
      expect(Object.keys(therapist.values).filter((c) => /password/.test(c))).toEqual([]);
    }
    const all = TABLES.flatMap((t) => SENT[t].map((c) => `${t}.${c}`));
    expect(all.filter((c) => /password/i.test(c))).toEqual([]);
    expect(Object.entries(NOT_SENT).every(([t, cs]) => cs.every((c) => PRODUCTION_COLUMNS[t].includes(c)))).toBe(true);
  });

  const change = (from, to) => goes({ does: 'changed', table: 'users', id: ID, row: user(to), before: { id: ID, role: from } });
  it('an account with a role the old system does not know is held back, with the reason', () => {
    for (const role of ['operations', 'hr', 'marketing', 'staff', null]) {
      for (const does of ['added', 'changed', 'deleted']) expect(goes({ does, table: 'users', id: ID, row: user(role) })).toEqual({ does: 'nothing', why: `the old system does not know the role ${role}` });
    }
    expect(change('operations', 'hr').does).toBe('nothing');
  });
  it('one that gets a known role is a new account there, whole; the old account of one that loses it is never taken away', () => {
    expect(change('hr', 'finance')).toMatchObject({ does: 'add', key: ID });
    expect(() => goes({ does: 'changed', table: 'users', id: ID, row: { id: ID, role: 'finance' }, before: { id: ID, role: 'hr' } })).toThrow('must be whole');
    expect(change('admin', 'marketing').does).toBe('nothing');
    expect(change('client', 'admin').does).toBe('change');
    expect(goes({ does: 'deleted', table: 'users', id: ID, row: { id: ID, role: 'client' } })).toEqual({ does: 'delete', key: ID });
  });

  it('a time of day has its seconds, as the old code looks for it before a client books', () => {
    expect(rules.asOld('sessions', 'scheduled_time', '10:30:00')).toBe('10:30:00');
    expect(rules.asOld('sessions', 'scheduled_time', '10:30')).toBe('10:30:00');
    expect(rules.asOld('sessions', 'scheduled_time', null)).toBeNull();
    expect(rules.asOld('sessions', 'status', '10:30')).toBe('10:30');
    expect(goes({ does: 'changed', table: 'assessment_sessions', id: ID, row: { id: ID, scheduled_time: '09:05' } }).values.scheduled_time).toBe('09:05:00');
  });

  it('the Razorpay number stands where the old side has it, and a number of staff\'s own stays', () => {
    const number = (row, before) => goes({ does: 'changed', table: 'payments', id: ID, row: { id: ID, ...row }, before }).values.provider_payment_id;
    expect(number({ razorpay_payment_id: 'pay_1', provider_payment_id: null })).toBe('pay_1');
    expect(number({ razorpay_payment_id: 'pay_1', provider_payment_id: ' ' })).toBe('pay_1');
    expect(number({ razorpay_payment_id: 'pay_1', provider_payment_id: 'UPI-7' })).toBe('UPI-7');
    expect(number({ razorpay_payment_id: 'pay_2', provider_payment_id: 'pay_1' }, { razorpay_payment_id: 'pay_1' })).toBe('pay_2');
    expect(number({ razorpay_payment_id: 'by hand', provider_payment_id: null })).toBeNull();
    // From the slot the new side's own column does not come: its trigger has written the number already.
    expect(number({ provider_payment_id: 'pay_1' })).toBe('pay_1');
  });

  it('what came from the old side is not sent back to it, nor a table it does not have', () => {
    expect(goes({ does: 'changed', table: 'sessions', id: ID, row: { id: ID }, fromOld: true }).does).toBe('nothing');
    expect(goes({ does: 'added', table: 'coupons', id: ID, row: {} })).toEqual({ does: 'nothing', why: 'the old system has no such table' });
  });

  it('a row whose id changed is found by the earlier one, and a table emptied in one go stops the sender', () => {
    expect(goes({ does: 'changed', table: 'clients', id: 'new', was: 'old', row: { id: 'new' } })).toEqual({ does: 'change', key: 'old', values: { id: 'new' } });
    expect(() => goes({ does: 'emptied', table: 'sessions', id: '*' })).toThrow('emptied in one go');
  });
});

describe('the two structures, before the start', () => {
  const copy = () => JSON.parse(JSON.stringify(loadProduction()));
  const changed = (table, from, to) => { const s = copy(); const t = s.tables.find((x) => x.name === table); const i = t.columns.indexOf(from); if (i < 0) throw new Error(`no ${from}`); if (to) t.columns[i] = to; else t.columns.splice(i, 1); return s; };

  it('production against itself has nothing that could stop the feed', () => {
    expect(between(copy(), copy())).toEqual([]);
  });
  it('an amount of another type, and a value only the old side requires, are named', () => {
    expect(between(copy(), changed('payments', 'amount numeric', 'amount numeric(10,2)'))).toEqual([expect.stringMatching(/^type payments\.amount: numeric on the old side/)]);
    expect(between(changed('payments', 'amount numeric', 'amount numeric not null'), copy())).toEqual([expect.stringMatching(/^required payments\.amount/)]);
  });
  it('a password the old side requires, or a column it lacks, is named', () => {
    const has = loadProduction().tables.find((t) => t.name === 'users').columns.find((c) => c.startsWith('password_hash'));
    expect(between(changed('users', has, 'password_hash text not null'), copy())).toEqual(['the old side requires users.password_hash, and passwords are not sent']);
    expect(between(changed('clients', loadProduction().tables.find((t) => t.name === 'clients').columns.find((c) => c.startsWith('sex')), null), copy())).toContain('the old side has no column clients.sex');
  });
  it('the time columns may be a time here and text there, and no other column may', () => {
    expect(between(copy(), changed('sessions', 'scheduled_time text', 'scheduled_time time without time zone'))).toEqual([]);
    expect(between(copy(), changed('sessions', 'status text', 'status time without time zone')).length).toBe(1);
  });
  it('the roles sent are exactly those of the old side\'s own rule', () => {
    const s = copy();
    const rule = JSON.stringify(s.constraints).includes("'event_organizer'");
    expect(rule).toBe(true);
    const less = JSON.parse(JSON.stringify(s).replaceAll("'event_organizer'", "'organizer'"));
    expect(between(less, copy())).toContain('the roles the old side allows are not the six this feed sends');
  });
});

describe('the rest of the rules', () => {
  it('a difference counts, unless it is a password or an account held back', () => {
    const users = new Set(['held']);
    expect(meant({ found: { table: 'users', id: 'held', only: 'new', columns: [] }, users })).toBeNull();
    expect(meant({ found: { table: 'users', id: 'a', only: null, columns: ['password_hash'] }, users })).toBeNull();
    expect(meant({ found: { table: 'users', id: 'a', only: null, columns: ['email', 'password_hash'] }, users }).columns).toEqual(['email']);
    expect(meant({ found: { table: 'users', id: 'b', only: 'new', columns: [] }, users })).not.toBeNull();
    expect(meant({ found: { table: 'clients', id: 'held', only: 'new', columns: [] }, users })).not.toBeNull();
  });
  it('the database and koott-b use one code for a role that is kept, and the kept tables are the load\'s', () => {
    expect(rules.ROLE_REFUSED).toBe(ROLE_KEPT);
    expect(rules.GUARD.join('\n')).toContain(`errcode = '${ROLE_KEPT}'`);
    expect([...rules.KEPT]).toEqual([...SHARED]);
  });
  it('everything the guard makes is taken away again', () => {
    const [made, gone] = [rules.GUARD.join('\n'), rules.UNGUARD.join('\n')];
    for (const [, kind, name] of made.matchAll(/create (?:or replace )?(function|trigger|unique index if not exists) (\S+?)(?:\(|\s)/g)) expect(gone).toContain(`drop ${kind.split(' ').find((w) => ['function', 'trigger', 'index'].includes(w))} if exists ${kind.includes('index') ? 'public.' : ''}${name}`);
    expect(gone.match(/koott_back_whole on/g)).toHaveLength(TABLES.length);
  });
  it('no rule reaches for a connection: another sender can use them as they are', () => {
    const source = require('fs').readFileSync(require.resolve('../scripts/database-copy/backRules'), 'utf8');
    expect(source).not.toMatch(/\basync\b|\bawait\b|\.query\(|subscription|publication|slot\b/);
  });
});

describe('where it may run', () => {
  const HERE = { KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'new-link', OLD_DATABASE_URL: 'postgresql://a:made-up@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:made-up@localhost:5502/koott', BACK_LOGIN_URL: 'postgresql://koott_back:made-up-made-up-1@new-link:5432/koott' };
  const NAMES = ['OLD_DATABASE_URL', 'DATABASE_URL', 'BACK_LOGIN_URL'];
  const AWS = 'postgresql://a:made-up@koott.abc.ap-south-1.rds.amazonaws.com:5432/koott?sslmode=require';

  it('hosted is what is not on this machine, and everything once KOOTT_ENV says something else', () => {
    expect(hosted(HERE, NAMES)).toEqual([]);
    expect(hosted({ ...HERE, DATABASE_URL: AWS }, NAMES)).toEqual(['DATABASE_URL']);
    expect(hosted({ ...HERE, LOCAL_SERVICE_HOSTS: '' }, NAMES)).toEqual(['BACK_LOGIN_URL']);
    for (const KOOTT_ENV of ['staging', 'production', 'demo']) expect(hosted({ ...HERE, KOOTT_ENV }, NAMES)).toEqual(NAMES); // 127.0.0.1 may be a tunnel
  });

  it('the transport is chosen in one place, and has every answer back.js asks for', () => {
    const way = transportFor(HERE, NAMES);
    expect(Object.keys(way).sort()).toEqual(['begin', 'called', 'goOn', 'hold', 'needs', 'pass', 'remove', 'state']);
    // Between hosted databases our own sender carries it (returnSender.test.js), and Postgres's own copy never does.
    for (const env of [{ ...HERE, DATABASE_URL: AWS }, { ...HERE, KOOTT_ENV: 'production' }]) {
      const sender = transportFor(env, NAMES);
      expect(sender).toBe(require('../scripts/database-copy/backSend'));
      expect(Object.keys(sender)).toEqual(expect.arrayContaining(Object.keys(way)));
    }
    const source = require('fs').readFileSync(require.resolve('../scripts/database-copy/back'), 'utf8');
    const more = ['words', 'onNewSide']; // what only the sender says: backWay.js
    expect(source.match(/ctx\.way\.\w+/g).map((w) => w.slice(8)).filter((w) => !(w in way) && !more.includes(w))).toEqual([]);
    expect(source).not.toMatch(/require\('\.\/backFeed'\)|alter subscription|pg_subscription/);
  });

  const never = class { constructor() { throw new Error('it connected'); } };
  it.each(Object.keys(back.COMMANDS))('%s refuses production without --allow-production, before anything connects', async (name) => {
    const lines = [];
    expect(await back.run({ argv: [name], env: { ...HERE, KOOTT_ENV: 'production', DATABASE_URL: AWS }, out: (l) => lines.push(l), Client: never })).toBe(2);
    expect(lines.join('\n')).toMatch(/^Refusing: .*--allow-production/);
    expect(lines.join('\n')).not.toMatch(/made-up/);
  });
  it.each([[true, 'login connection limit 10', true], [false, 'login replication connection limit 10', false]])('the feed\'s login on a server with rds_replication: %s', async (rds, made, given) => {
    const asked = [];
    const Client = class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); return { rows: [{ db: 'koott', there: false, slot: false, rds }] }; } };
    expect(await backRights.run({ argv: [], env: { ...HERE, ADMIN_DATABASE_URL: HERE.DATABASE_URL }, out: () => {}, Client })).toBe(0);
    expect(asked.find((s) => /^create role/.test(s))).toContain(`create role koott_back ${made} password`);
    expect(asked.includes('grant rds_replication to koott_back')).toBe(given);
    expect(asked.join()).not.toContain('made-up-made-up-1');
  });
  it('its login goes whole or stays whole: a drop that fails takes no right away', async () => {
    const asked = [];
    const Client = class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); if (/^drop/.test(sql)) throw Object.assign(new Error('it holds something elsewhere'), { code: '2BP01' }); return { rows: [{ db: 'koott', there: true, slot: false, rds: true }] }; } };
    expect(await backRights.run({ argv: ['--away'], env: { ...HERE, ADMIN_DATABASE_URL: HERE.DATABASE_URL }, out: () => {}, Client })).toBe(1);
    expect(asked.slice(1)).toEqual(['begin', expect.stringMatching(/^revoke/), 'drop role koott_back']);
  });
  it.each([[[]], [['--away']]])('its login is made in the database that --database names, and nowhere else: %j', async (more) => {
    let went;
    const Client = class { constructor(c) { went = c.connectionString; } on() {} async connect() {} async end() {} async query() { return { rows: [{ db: 'koott', there: true, slot: false, rds: true }] }; } };
    const admin = HERE.DATABASE_URL.replace(/\/[^/?]*(\?|$)/, '/postgres$1');
    const go = (...argv) => backRights.run({ argv: [...argv, ...more], env: { ...HERE, ADMIN_DATABASE_URL: admin }, out: () => {}, Client });
    expect([await go('--database=koott'), new URL(went).pathname]).toEqual([0, '/koott']);
    expect([await go(), new URL(went).pathname]).toEqual([0, '/postgres']);
    expect(await go('--database=a/b')).toBe(2);
  });
});

describe('the opening', () => {
  const oldSide = (still, closed = true) => ({ query: async (sql) => ({ rows: /as closed/.test(sql) ? [{ closed, logins: false, still, api: null }] : [] }) }); // the rights: oldSide.test.js
  it('the feed\'s own login may write on the closed old side, and every other one is named', async () => {
    expect(await takesWrites(oldSide([]))).toBeNull();
    expect(await takesWrites(oldSide(['koott_back']))).toBeNull();
    expect(await takesWrites(oldSide(['koott_back', 'made_up_shop', 'made_up_two']))).toContain('the login(s) made_up_shop, made_up_two may write');
    expect(await takesWrites(oldSide(['koott_back_2']))).toContain('koott_back_2');
    expect(await takesWrites(oldSide(['koott_back'], false))).toContain('still takes writes');
  });

  const freshSide = (notes, active) => ({ query: async (sql) => {
    if (/to_regclass/.test(sql)) return { rows: [{ yes: true }] };
    if (/from production_upgrade\.copy_notes/.test(sql)) return { rows: notes.map((what) => ({ what, at: new Date(0), moment: '', details: {} })) };
    if (/pg_replication_slots/.test(sql)) return { rows: active === null ? [] : [{ active }] };
    throw new Error(sql);
  } });
  it('knows whether the way back is ready', async () => {
    expect(await wayBack(freshSide(['stopped'], null), 0)).toBe('none');
    expect(await wayBack(freshSide(['back_marked'], null), 0)).toBe('waiting');
    expect(await wayBack(freshSide(['back_marked', 'back_started'], false), 0)).toBe('waiting');
    expect(await wayBack(freshSide(['back_marked', 'back_started'], true), 0)).toBe('running');
  });
  it('open asks for it', () => {
    expect(open.toString()).toMatch(/wayBack\(fresh/); // what follows from it: proveBack.js, on real servers
  });
});

describe('after a real return', () => {
  const HERE = { KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://a:made-up@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:made-up@localhost:5502/koott', COPY_LOGIN_URL: 'postgresql://koott_copy:made-up-made-up-1@127.0.0.1:5501/old' };
  /** A new side with these notes. Any statement that is no question fails. */
  const client = (what, asked = []) => class {
    on() {} async connect() {} async end() {}
    async query(sql) {
      const text = sql.text || sql;
      asked.push(text);
      if (/from production_upgrade\.copy_notes/.test(text)) return { rows: what.map((w) => ({ what: w, at: new Date(0), moment: '2027-01-10 20:00:00+00', details: {} })) };
      if (/to_regclass/.test(text)) return { rows: [{ yes: /copy_notes|\$1/.test(text) }] };
      if (/^\s*(set|show|select)\b/i.test(text)) return { rows: [{}], rowCount: 0 };
      throw new Error(`it wrote: ${text}`);
    }
  };
  it.each(['start', 'resume', 'again'].flatMap((c) => [[c, []], [c, ['--old-system-leads-again', '--yes']]]))('copy.js %s %j refuses for good, and says what to do instead', async (name, flags) => {
    const [lines, asked] = [[], []];
    expect(await copy.run({ argv: [name, ...flags], env: HERE, out: (l) => lines.push(l), Client: client(['returned'], asked) })).toBe(1);
    expect(lines.at(-1)).toMatch(/kept as it is: neither emptied nor filled again.*a freshly made database, set as DATABASE_URL, and node scripts\/database-copy\/copy\.js start there/);
    expect(asked.join()).not.toMatch(/subscription|truncate/i);
  });
  it('without that note they do not say so', async () => {
    const lines = [];
    await copy.run({ argv: ['resume'], env: HERE, out: (l) => lines.push(l), Client: client([]) }).catch(() => {});
    expect(lines.join()).not.toMatch(/kept as it is/);
  });
});

it('before the opening the first copy does not go on over the content load, and does after its undo', async () => {
  const { resume } = require('../scripts/database-copy/start');
  const fresh = (loaded, opened) => ({ query: async (sql) => {
    if (/pg_publication/.test(sql)) return { rows: [], rowCount: 0 };
    if (/to_regclass\('public\.old_system_handover'\)/.test(sql)) return { rows: [{ yes: opened }] };
    if (/to_regclass\('content_load/.test(sql)) return { rows: [{ there: true }] };
    if (/from content_load\.kept/.test(sql)) return { rows: loaded.map((t) => ({ t })) };
    if (/old_system_handover/.test(sql)) return { rows: [{ moment: 'x' }] };
    throw new Error('it went on');
  } });
  await expect(resume({ fresh: fresh(['event_pages'], false) })).rejects.toThrow(/content load still stands in event_pages.*new-load\.js undo.*freshly made/);
  await expect(resume({ fresh: fresh([], false) })).rejects.toThrow('it went on');
  await expect(resume({ fresh: fresh(['event_pages'], true) })).rejects.toThrow('it went on');
});

describe('what refuses, and what is said, around a way back', () => {
  const HERE = { KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://a:made-up@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:made-up@localhost:5502/koott', BACK_LOGIN_URL: 'postgresql://koott_back:made-up-made-up-1@localhost:5502/koott' };
  const { gate } = require('../scripts/database-copy/writes');
  const { remove } = require('../scripts/database-copy/start');
  /** One database for both sides. is: { notes, opened, loaded, slot, closed, shut }; `did` gets what it was told to change. */
  const answer = ({ notes = [], opened = false, loaded = [], closed = true, shut = true, slot = null, only = {}, whole = '0:0', was, or, details = {} }, did, told = []) => async (sql, values) => {
    const text = sql.text || sql;
    const rows = (list) => ({ rows: list, rowCount: list.length });
    if (/^\s*(insert|update|delete|create|drop|alter|do)\b/i.test(text)) { did.push(text.replace(/\s+/g, ' ')); if (/copy_notes \(what/.test(text)) told.push(values[0]); if (/copy_notes \(what/.test(text)) told.values = { ...told.values, [values[0]]: JSON.stringify(values.slice(1)) }; return rows([]); }
    if (/from production_upgrade\.copy_notes/.test(text)) return rows(notes.map((what) => ({ what, at: new Date(0), moment: 'x', details: what === 'returned' && was ? { old_was: was, or } : details })));
    if (/to_regclass\('public\.old_system_handover'\)/.test(text)) return rows([{ yes: opened }]);
    if (/from public\.old_system_handover/.test(text)) return rows(opened ? [{ moment: 'x' }] : []);
    if (/to_regclass\('content_load/.test(text)) return rows([{ there: loaded.length > 0 }]);
    if (/from content_load\.kept/.test(text)) return rows(loaded.map((t) => ({ t })));
    if (/to_regclass\(\$1\)/.test(text)) return rows([{ yes: true }]);
    if (/pg_trigger t join pg_class/.test(text)) return rows(TABLES.map((t) => ({ t, on: closed })));
    if (/hashtextextended/.test(text)) return rows([{ is: typeof whole === 'function' ? whole() : whole }]);
    if (/as inserted/.test(text)) return rows([{ slot, publication: 0, keep: '-1', inserted: '0/1', written: '0/1' }]);
    if (/default_transaction_read_only/.test(text) && /as closed/.test(text)) return rows([{ closed: shut, logins: false, still: [], api: null }]);
    if (/pg_current_wal_lsn\(\)::text as now/.test(text)) return rows([{ now: '0/1' }]);
    const at = /from (?:only )?public\."?([a-z_]+)"?/.exec(text)?.[1];
    return rows(only[at] || []);
  };
  const ran = async (argv, is) => {
    const [lines, did, told] = [[], [], []];
    const Client = class { on() {} async connect() {} async end() {} constructor() { this.query = answer(is, did, told); } };
    return { code: await back.run({ argv, env: HERE, out: (l) => lines.push(l), Client, waitMs: 0 }), text: lines.join('\n'), did, told };
  };

  it('mark refuses while the content load stands here, and changes nothing', async () => {
    const r = await ran(['mark'], { notes: ['stopped', 'compared'], loaded: ['event_pages'] });
    expect([r.code, r.did]).toEqual([1, []]);
    expect(r.text).toMatch(/content load already stands in event_pages here.*new-load\.js undo/);
    expect((await ran(['mark'], { notes: [], loaded: [] })).text).not.toMatch(/content load/);
  });

  it('only the end of a feed that was marked keeps this database for good', async () => {
    const kept = (r) => r.did.some((t) => /^insert into production_upgrade\.copy_notes/.test(t));
    const none = await ran(['end'], { opened: true });
    expect([none.code, kept(none), /kept as it is/.test(none.text)]).toEqual([0, false, false]);
    const FED = { opened: true, notes: ['back_marked', 'back_started'] };
    const real = await ran(['end', '--leave', '--going-back'], FED);
    expect([real.code, kept(real), /kept as it is/.test(real.text)]).toEqual([0, true, true]);
    expect(real.told).toContain('returned');
    // Koott stays: no return, and it says so in its own words.
    for (const argv of [['end', '--never-going-back'], ['end', '--never-going-back', '--new-side-only']]) {
      const stays = await ran(argv, FED);
      expect(stays.told.values.old_side).toContain('"unseen\\":true'); // not everything had arrived, so the next opening asks
      expect([stays.code, stays.told.includes('returned'), stays.told.includes('way_back_given_up'), /The way back is given up: Koott stays with the new system/.test(stays.text)]).toEqual([0, false, true, true]);
    }
  });

  it('after the opening end must be told which end it is, and a return needs the old side', async () => {
    const FED = { opened: true, notes: ['back_marked', 'back_started'] };
    for (const argv of [['end'], ['end', '--leave'], ['end', '--new-side-only'], ['end', '--going-back', '--never-going-back']]) {
      const no = await ran(argv, FED);
      expect([no.code, no.did, /say which end this is.*--going-back the old system is the one in use again.*--never-going-back Koott stays/.test(no.text)]).toEqual([1, [], true]);
    }
    const blind = await ran(['end', '--going-back', '--new-side-only'], FED);
    expect([blind.code, blind.did, /going back needs the old database/.test(blind.text)]).toEqual([1, [], true]);
  });

  it('a return waits until the site cannot write here any more, also with --leave', async () => {
    const FED = { opened: true, closed: false, notes: ['back_marked', 'back_started'] };
    for (const argv of [['end', '--going-back'], ['end', '--going-back', '--leave']]) {
      for (const is of [FED, { opened: true, closed: false }]) {
        const no = await ran(argv, is);
        expect([no.code, no.did, /still take writes, so the site could go on here while the old system is in use.*First: .*copy\.js close/.test(no.text)]).toEqual([1, [], true]);
      }
    }
    expect((await ran(['end', '--never-going-back'], FED)).code).toBe(0); // the site may go on
  });
  it('says before it leaves a row behind that the database then never opens again, only when it is so', async () => {
    const FED = { opened: true, notes: ['back_marked', 'back_started'] };
    // answer() gives both sides the same rows, so the look itself is set here.
    const look = jest.spyOn(require('../scripts/database-copy/backSides'), 'notSame');
    try {
      look.mockResolvedValue([{ table: 'payments', id: 'p1', how: 'only on the old side' }]);
      const before = await ran(['end', '--going-back'], FED);
      expect([before.code, before.did, /never opens again after that\. For another try: a freshly made one/.test(before.text)]).toEqual([1, [], true]);
      const left = await ran(['end', '--going-back', '--leave'], FED);
      expect([left.code, /payments, only on the old side: p1\nRows are .*this database never opens again/.test(left.text)]).toEqual([0, true]);
      look.mockResolvedValue([{ table: 'payments', id: 'p1', how: 'missing on the old side' }]);
      expect((await ran(['end', '--going-back', '--leave'], FED)).text).not.toMatch(/never opens again/);
    } finally { look.mockRestore(); }
  });

  it('before the opening it needs no such word', async () => {
    const kept = (r) => r.did.some((t) => /^insert into production_upgrade\.copy_notes/.test(t));
    expect(kept(await ran(['end', '--leave'], { notes: ['back_marked'] }))).toBe(false);
  });

  it('end --leave compares every row also when the slot is lost', async () => {
    expect((await ran(['end', '--leave', '--going-back'], { opened: true, notes: ['back_marked', 'back_started'], slot: { wal_status: 'lost' } })).text).toMatch(/Both sides are the same in everything the feed sends/);
  });
  it('a cut end is run again plainly: with the tables closed, every row tells', async () => {
    expect((await ran(['end', '--going-back'], { opened: true, notes: ['back_marked', 'back_started'] })).code).toBe(0);
    const open2 = await ran(['end', '--going-back'], { opened: true, closed: false, notes: ['back_marked', 'back_started'] });
    expect([open2.code, open2.did]).toEqual([1, []]);
    expect(open2.text).toMatch(/still take writes/);
  });

  describe('after a way back', () => {
    const side = (is) => ({ query: answer(is, []) });
    const LEFT = { opened: true, notes: ['returned'] };
    let was;
    let on;
    beforeEach(() => { on = jest.spyOn(require('../scripts/production-upgrade/rules'), 'state').mockResolvedValue([]); });
    afterEach(() => on.mockRestore());
    beforeAll(async () => { was = await require('../scripts/database-copy/look').wholeOf(side({ whole: '3:1' })); });
    const opens = (old, is = {}, more = {}) => open({ old: old && side({ whole: '3:1', ...old }), fresh: side({ ...LEFT, was, ...is }), feedMs: 0, ...more }).then(() => '', (e) => e.message);

    it('the site opens again only while the old system is closed and took nothing', async () => {
      expect(await opens({})).not.toMatch(/way back to the old system ended here/);
      expect(await opens({ shut: false })).toMatch(/ended here, and this database is not opened: the old side still takes writes/);
      expect(await opens({ whole: '4:2' })).toMatch(/the old system took writes since\. So the old system is the one in use/);
      expect(await opens({ shut: false }, { notes: [] })).not.toMatch(/ended here/);
    });
    it('not without the old side, whatever word is given but its own', async () => {
      expect(await opens(null)).toMatch(/could not be reached, and only it can say .* Only when it was destroyed for good, and a person decided so: copy\.js open --old-side-destroyed --by=<initials> --seen=/);
      const gone = { word: 'destroyed', by: 'AB', seen: 'the page says deleted' };
      expect(await opens(null, {}, gone)).toBe('');
      expect(await opens({}, {}, gone)).toMatch(/the old database answers, so it is not destroyed/);
      expect(await opens(null, { notes: [] }, gone)).toMatch(/no way back ended here/);
    });
    it('once it opened, the question is answered: a later return asks anew', async () => {
      const [did, told] = [[], []];
      const r = await open({ old: side({ whole: '3:1' }), fresh: { query: answer({ ...LEFT, was }, did, told) }, feedMs: 0 });
      expect(told.values.old_side).toContain(was); // no feed: from here on nothing goes there
      expect([r.opened, r.noWayBack]).toEqual([TABLES.length, true]);
      expect(did.join()).toMatch(/delete from production_upgrade\.copy_notes/);
    });
    it('a site closed for a while opens again also when production_upgrade was dropped', async () => {
      const [did, usual] = [[], answer({ ...LEFT, notes: [] }, [])];
      const query = async (sql, values) => {
        const text = sql.text || sql;
        if (/^production_upgrade\./.test(values?.[0])) return { rows: [{ yes: false }] };
        if (/(from|into) production_upgrade\./.test(text)) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        did.push(text);
        return usual(sql, values);
      };
      expect((await open({ old: side({ whole: '3:1' }), fresh: { query }, feedMs: 0 })).opened).toBe(TABLES.length);
      expect(did).toContain('commit');
    });
    it('not when nobody noted what the old side held at the end', async () => {
      expect(await opens({}, { was: undefined })).toMatch(/nobody looked at the old side/);
    });
    it('the command itself: --old-side-gone is not enough; the other word needs a name and what was seen, and no server that answers', async () => {
      const copy = require('../scripts/database-copy/copy');
      const says = async (argv, fault = { code: 'ECONNREFUSED' }) => {
        const [lines, told] = [[], []];
        const Client = class { on() {} async end() {} constructor({ connectionString }) { this.old = /5501/.test(connectionString); this.query = answer({ ...LEFT, was }, [], told); } async connect() { if (this.old) throw Object.assign(new Error('x'), fault); } };
        const code = await copy.run({ argv: ['open', ...argv], env: HERE, out: (l) => lines.push(l), Client });
        return { code, text: lines.join('\n'), told };
      };
      const plain = await says(['--old-side-gone']);
      expect([plain.code, /way back to the old system ended here, and this database is not opened/.test(plain.text)]).toEqual([1, true]);
      const whole = ['--old-side-destroyed', '--by=AB', '--seen=The page of the project says it is deleted'];
      for (const less of [whole.slice(0, 1), whole.slice(0, 2), [whole[0], whole[2]], [...whole.slice(0, 2), '--seen= ']]) {
        const no = await says(less);
        expect([no.code, no.told.slice(), /needs --by=<initials>, and --seen=/.test(no.text)]).toEqual([1, [], true]);
      }
      const yes = await says(whole);
      expect([yes.code, yes.told.values.old_side_destroyed]).toEqual([0, expect.stringMatching(/AB.*says it is deleted/)]);
      expect(yes.text).toMatch(/NO WAY BACK/);
      // A wrong password, a wrong name, no room, a broken certificate: a server is there.
      for (const fault of [{ code: '28P01' }, { code: '3D000' }, { code: '53300' }, { code: 'XX000' }, { code: 'SELF_SIGNED_CERT_IN_CHAIN' }, { message: 'Connection terminated unexpectedly' }, {}]) {
        for (const argv of [whole, ['--old-side-gone']]) {
          const no = await says(argv, fault);
          expect([no.code, no.told.slice(), /server of the old database answered/.test(no.text)]).toEqual([1, [], true]);
        }
      }
    });
    it('the command itself: when it was open already it says that nobody looked at the old side, and what looks', async () => {
      const copy = require('../scripts/database-copy/copy');
      const lines = [];
      const Client = class { on() {} async connect() {} async end() {} constructor() { this.query = answer({ ...LEFT, was, closed: false }, []); } };
      const code = await copy.run({ argv: ['open'], env: HERE, out: (l) => lines.push(l), Client });
      expect([code, lines.join('\n')]).toEqual([0, expect.stringMatching(/It was open already\. Nothing was changed\. The old side was not looked at\. .*: node scripts\/database-copy\/back\.js compare$/m)]);
    });
    it('the opening asks for the sender\'s login too: only this side knows whether a way back runs', async () => {
      const looks = jest.spyOn(require('../scripts/database-copy/waiting'), 'takesWrites');
      const fresh = side({ ...LEFT, was });
      await open({ old: side({ whole: '3:1' }), fresh, feedMs: 0 });
      const asked = looks.mock.calls.map((c) => c[2] === fresh);
      looks.mockRestore();
      expect(asked).toEqual([true]);
    });
    it('end says what stays on the old side, and is not done with it', async () => {
      const way = require('../scripts/database-copy/backFeed');
      const stays = jest.spyOn(way, 'remove').mockImplementation(async (ctx) => { ctx.stays = 'the login koott_sender, made up'; });
      const r = await ran(['end', '--going-back'], { opened: true, notes: ['back_marked', 'back_started'], whole: '3:1' });
      stays.mockRestore();
      expect([r.code, r.told.includes('returned'), /One thing is left on the old side: the login koott_sender/.test(r.text), /the old side has nothing of the feed/.test(r.text)]).toEqual([1, true, true, false]);
    });
    it('put-back notes the old side anew, but not when somebody else wrote there', async () => {
      const mine = await ran(['put-back'], { ...LEFT, was, whole: '3:1' });
      expect([mine.code, mine.told.includes('returned')]).toEqual([0, true]);
      const other = await ran(['put-back'], { ...LEFT, was, whole: '4:2' });
      expect([other.told.includes('returned'), /stays refused here/.test(other.text)]).toEqual([false, true]);
    });
    it('put-back cut off at its commit on the old side: both states are its own, and nothing else is', async () => {
      const { wholeOf } = require('../scripts/database-copy/look');
      const backSides = require('../scripts/database-copy/backSides');
      let whole = '3:1';
      const cut = jest.spyOn(backSides, 'putBackLoad').mockImplementation(async ({ before }) => { whole = '3:7'; await before(); throw new Error('cut off here'); });
      const r = await ran(['put-back'], { ...LEFT, was, whole: () => whole });
      cut.mockRestore();
      expect([r.code, r.told.slice()]).toEqual([1, ['returned']]);
      const or = await wholeOf(side({ whole: '3:7' }));
      expect([was, or].map((x) => r.told.values.returned.includes(x))).toEqual([true, true]); // the first, when the commit never came
      for (const state of ['3:1', '3:7']) expect(await opens({ whole: state }, { or })).not.toMatch(/took writes since/);
      expect(await opens({ whole: '4:2' }, { or })).toMatch(/the old system took writes since/);
      const again = await ran(['put-back'], { ...LEFT, was, or, whole: '3:7' });
      expect([again.code, again.told.values.returned.includes(or), again.told.values.returned.includes(was)]).toEqual([0, true, false]);
      expect((await ran(['put-back'], { ...LEFT, was, or, whole: '4:2' })).told).not.toContain('returned');
    });
    it('mark begins a second way back from there, and only from there', async () => {
      const now = { ...LEFT, was, whole: '3:1' };
      expect((await ran(['mark'], now)).text).not.toMatch(/opened already|Missing:/);
      expect((await ran(['mark'], { ...now, whole: '4:2' })).text).toMatch(/Missing: \(1\) the old system took writes since/);
      expect((await ran(['mark'], { ...now, shut: false })).text).toMatch(/Missing: \(1\) the old side still takes writes/);
      const again = await ran(['mark'], now);
      expect(again.did.join()).not.toMatch(/delete from production_upgrade\.copy_notes/); // the first return still stands
      expect((await ran(['mark'], { ...now, closed: false })).text).toMatch(/are open to other writes/);
      expect((await ran(['mark'], { opened: true, notes: [] })).text).toMatch(/opened already/);
    });
    describe('with a second way back marked, and not opened yet', () => {
      const AGAIN = { ...LEFT, notes: ['returned', 'back_marked', 'back_started'] };
      it('a booking between the mark and the opening is seen', async () => {
        expect(await opens({ whole: '4:2' }, AGAIN)).toMatch(/the old system took writes since\. So the old system is the one in use.*Only if the content load ran here since the second mark/);
      });
      it('the feed must run and the old side be there and closed', async () => {
        expect(await opens({}, AGAIN)).toMatch(/Missing: \(1\) the return feed is marked and does not run/);
        expect(await opens({ shut: false }, AGAIN)).toMatch(/still takes writes/);
        expect(await opens(null, AGAIN)).toMatch(/could not be reached/);
      });
      it('ending it keeps what the old side was at the first return, whichever end it is', async () => {
        for (const argv of [['--going-back'], ['--going-back', '--leave'], ['--never-going-back'], ['--never-going-back', '--new-side-only']]) {
          const r = await ran(['end', ...argv], { ...AGAIN, was, whole: '4:2' });
          expect([r.code, r.told.slice()]).toEqual([0, []]); // neither noted anew nor given up
          expect(r.did.join()).not.toMatch(/returned/);
        }
        expect((await ran(['end', '--never-going-back'], { ...AGAIN, was })).text).toMatch(/still stands: .*copy\.js open asks for the old database/);
      });
    });
    it('what the old side was is noted before anything of the feed is taken away', async () => {
      const way = require('../scripts/database-copy/backFeed');
      const order = [];
      const cut = jest.spyOn(way, 'remove').mockImplementation(async () => { order.push('removed'); throw new Error('cut off here'); });
      const r = await ran(['end', '--going-back'], { opened: true, notes: ['back_marked', 'back_started'], whole: '3:1' });
      cut.mockRestore();
      expect([r.code, order, r.told.slice(), r.told.values.returned]).toEqual([1, ['removed'], ['returned'], expect.stringContaining(was)]);
    });
    it('rows of the old side that are left behind, or an old side that is open, let nothing open here again', async () => {
      const FED = { opened: true, notes: ['back_marked', 'back_started'] };
      expect((await ran(['end', '--going-back', '--leave'], { ...FED, shut: false })).told.values.returned).toContain('open');
      const theirs = jest.spyOn(require('../scripts/database-copy/backSides'), 'notSame').mockResolvedValue([{ table: 'payments', id: ID, how: 'only on the old side' }]);
      const left = await ran(['end', '--going-back', '--leave'], FED);
      theirs.mockResolvedValue([{ table: 'payments', id: ID, how: 'missing on the old side' }]);
      const ours = await ran(['end', '--going-back', '--leave'], { ...FED, whole: '3:1' });
      theirs.mockRestore();
      expect([left.told.values.returned, ours.told.values.returned]).toEqual([expect.stringContaining('unsure'), expect.stringContaining(was)]);
    });
    it('where no way back was marked, going back compares first, and is a return all the same', async () => {
      const OPEN = { opened: true, notes: [], whole: '3:1' };
      const theirs = jest.spyOn(require('../scripts/database-copy/backSides'), 'notSame').mockResolvedValue([{ table: 'payments', id: ID, how: 'missing on the old side' }]);
      const no = await ran(['end', '--going-back'], OPEN);
      expect([no.code, no.did, /no way back was marked here, and 1 row\(s\) are not the same.*payments/.test(no.text)]).toEqual([1, [], true]);
      theirs.mockResolvedValue([]);
      const yes = await ran(['end', '--going-back'], OPEN);
      const open3 = await ran(['end', '--going-back'], { ...OPEN, closed: false });
      theirs.mockRestore();
      expect([yes.code, yes.told.values.returned]).toEqual([0, expect.stringContaining(was)]);
      expect([open3.code, open3.did]).toEqual([1, []]);
    });
  });

  it('remove asks for a word while the way back is short, and only then', async () => {
    const asked = (is, argv = []) => remove({ old: { query: answer({}, []) }, fresh: { query: answer(is, []) }, argv, out: () => {} }).then(() => '', (e) => e.message);
    expect(await asked({ notes: ['back_marked'] }, ['--leave=all'])).toMatch(/Nothing was removed.*copy\.js remove --leave=all --end-short-way-back/);
    for (const [is, argv] of [[{ notes: ['back_marked'] }, ['--end-short-way-back']], [{ notes: [] }, ['--leave=all']], [{ notes: ['back_marked'], opened: true }, []]]) expect(await asked(is, argv)).not.toMatch(/--end-short-way-back/);
  });
});

describe('a change of the new side, read from its slot', () => {
  const n = (size, value) => { const b = Buffer.alloc(size); if (size === 8) b.writeBigUInt64BE(BigInt(value)); else b.writeUIntBE(value, 0, size); return b; };
  const text = (s) => Buffer.from(`${s}\0`);
  const tuple = (...values) => Buffer.concat([n(2, values.length), ...values.map((v) => (v === null ? Buffer.from('n') : Buffer.concat([Buffer.from('t'), n(4, Buffer.byteLength(v)), Buffer.from(v)])))]);
  it('a user is known by the id alone, although the role is part of what is sent', () => {
    const [t] = readTransactions([
      Buffer.concat([Buffer.from('B'), n(8, lsnNumber('0/10')), n(8, 0), n(4, 7)]),
      Buffer.concat([Buffer.from('R'), n(4, 9), text('public'), text('users'), Buffer.from('i'), n(2, 2), n(1, 1), text('id'), n(4, 25), n(4, 0xffffffff), n(1, 1), text('role'), n(4, 25), n(4, 0xffffffff)]),
      Buffer.concat([Buffer.from('U'), n(4, 9), Buffer.from('K'), tuple(ID, 'client'), Buffer.from('N'), tuple(ID, 'admin')]),
      Buffer.concat([Buffer.from('C'), n(1, 0), n(8, lsnNumber('0/10')), n(8, lsnNumber('0/20')), n(8, 0)]),
    ]);
    expect(t.changes.map((c) => [c.does, c.table, c.id, c.was])).toEqual([['changed', 'users', ID, undefined]]);
  });
});

describe('back.js', () => {
  it('says what to do, refuses an unknown word, and names whole commands', async () => {
    const lines = [];
    expect(await back.run({ argv: [], env: {}, out: (l) => lines.push(l) })).toBe(2);
    expect(await back.run({ argv: ['end', '--yes'], env: {}, out: (l) => lines.push(l) })).toBe(2);
    expect(lines).toEqual([expect.stringContaining('mark, start, status, stop, skip, repair, held, compare, put-back, end'), 'unknown argument --yes']);
    expect(back.pasted('First: copy.js stop, then back.js mark')).toBe('First: node scripts/database-copy/copy.js stop, then node scripts/database-copy/back.js mark');
  });
});

it('the six roles are none that koott-b alone gives out', () => {
  expect(ROLES.filter((r) => ['operations', 'hr', 'marketing', 'staff'].includes(r))).toEqual([]);
});
