// Closing the old database (story 2.3), without a server: what proveOldSide.js proves on Supabase's own image is not
// repeated here. No statement of this file reaches a database.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readState, linesOf, fileOf, readFile, stillOpen, lasting, changed, command, allowed, unusual } = require('../scripts/database-copy/oldSide');
const { run, parseArgs, FILE } = require('../scripts/switch/old-side');

const right = (name, to, word, more = {}) => ({ kind: 'table', name: `public.${name}`, col: null, owner: 'postgres', to, by: 'postgres', right: word, option: false, ...more });
const API = ['anon', 'authenticated', 'service_role'];
const usual = ['bookings', 'clients'].flatMap((t) => API.flatMap((r) => ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map((w) => right(t, r, w))));
const state = (more = {}) => ({ database: 'postgres', user: 'postgres', server: '7', at: '2027-01-10 19:30', files: false, readOnly: { database: null, postgres: null, authenticator: null }, mayActAs: ['postgres'], rights: usual, ...more });

/** What a block does, in short: [what, things, whom, as whom]. */
const steps = (text) => [...text.matchAll(/(?:foreach thing in array array\[([^\]]*)\] loop\n)?foreach whom in array array\[([^\]]*)\] loop begin\n  (?:set local role ("[^"]*"); )?execute '((?:[^']|'')*)'(?: \|\| thing \|\| ' (?:to|from) ')? \|\| whom(?: \|\| '([^']*)')?;/g)]
  .map(([, things, whom, as, what, option]) => [`${what.trim()}${option || ''}`, things && things.replace(/\s+/g, ' ').replace(/'/g, ''), whom.replace(/'/g, ''), ...(as ? [as] : [])]);
const THREE = '"anon", "authenticated", "service_role"';

describe('the two blocks', () => {
  it('take away and give back the same', () => {
    const { close, open, cannot } = linesOf(state());
    expect(steps(close)).toEqual([['revoke insert, update, delete, truncate on table', 'public.bookings, public.clients', THREE]]);
    expect(steps(open)).toEqual([['grant insert, update, delete, truncate on table', 'public.bookings, public.clients', THREE]]);
    expect(close).toContain('alter database "postgres" set default_transaction_read_only = \'on\';');
    expect(open).toContain('alter database "postgres" reset default_transaction_read_only;');
    expect(cannot).toEqual([]);
  });
  it('are one transaction and one statement each, so that a part of one is no whole statement; both ask for the login and the database', () => {
    for (const b of Object.values(linesOf(state())).slice(0, 2)) {
      expect(b).toMatch(/^-- .*"Success" in this window proves nothing: only (look|same) does\.\nbegin read write;\ndo \$koott\$\n/);
      expect(b).toMatch(/\nend \$koott\$;\ncommit;\nselect 'Nothing is proved yet\. /);
      expect(b.split('$koott$')).toHaveLength(3);
      expect(b).toContain("current_user <> 'postgres'");
      expect(b).toContain("<> '7' or current_database() <> 'postgres'");
      expect(b).toMatch(/exception when undefined_table or .* then gone := gone/); // what was dropped stops nothing else
    }
  });
  it('a name cannot end the statement early', () => {
    const { close } = linesOf(state({ rights: [right("a$koott$'b", 'anon', 'INSERT')] }));
    expect(close.split('$koottx$')).toHaveLength(3);
    expect(close).toContain("'public.a$koott$''b'");
  });
  it('come from what the database says: no table and no role of their own', () => {
    const { close, open } = linesOf(state({ rights: [right('made_up', 'made_up_shop', 'DELETE')] }));
    expect(steps(close)).toEqual([['revoke delete on table', 'public.made_up', '"made_up_shop"']]);
    expect(open).not.toMatch(/service_role|insert/);
  });
  it('keep columns, the grant option, functions and procedures, later tables and everybody', () => {
    const rights = [right('clients', 'shop', 'UPDATE', { kind: 'column', col: 'phone' }), right('clients', 'shop', 'UPDATE', { kind: 'column', col: 'name' }), right('blogs', 'shop', 'INSERT', { option: true }),
      right('book(who uuid)', 'PUBLIC', 'EXECUTE', { kind: 'function' }), right('', 'anon', 'INSERT', { kind: 'later tables', name: 'in schema public' })];
    const { close, open } = linesOf(state({ rights }));
    expect(steps(open)).toEqual(expect.arrayContaining([
      ['grant update ("phone") on table', 'public.clients', '"shop"'], ['grant update ("name") on table', 'public.clients', '"shop"'],
      ['grant insert on table with grant option', 'public.blogs', '"shop"'], ['grant execute on routine', 'public.book(who uuid)', 'public'],
      ['alter default privileges for role "postgres" in schema public grant insert on tables to', undefined, '"anon"']]));
    expect(steps(close)).toEqual(expect.arrayContaining([['alter default privileges for role "postgres" in schema public revoke insert on tables from', undefined, '"anon"']]));
  });
  it('a right that was given on goes first and comes back last, by the one who gave it', () => {
    const rights = [right('blogs', 'shop', 'INSERT', { option: true }), right('blogs', 'helper', 'INSERT', { by: 'shop' })];
    const { close, open } = linesOf(state({ rights, mayActAs: ['postgres', 'shop'] }));
    expect(steps(close)).toEqual([['revoke insert on table', 'public.blogs', '"helper"', '"shop"'], ['revoke insert on table', 'public.blogs', '"shop"']]);
    expect(steps(open)).toEqual([['grant insert on table with grant option', 'public.blogs', '"shop"'], ['grant insert on table', 'public.blogs', '"helper"', '"shop"']]);
  });
  it('also when a right in the whole table was given on for one column', () => {
    const rights = [right('blogs', 'helper', 'INSERT', { by: 'shop', kind: 'column', col: 'title' }), right('blogs', 'shop', 'INSERT', { option: true })];
    expect(steps(linesOf(state({ rights, mayActAs: ['shop'] })).close).map((x) => x[2])).toEqual(['"helper"', '"shop"']);
  });
  it('says what this login cannot take away, and leaves it out', () => {
    const { close, cannot, later } = linesOf(state({ rights: [right('x', 'anon', 'INSERT', { owner: 'supabase_admin', by: 'supabase_admin' }), right('', 'anon', 'INSERT', { kind: 'later tables', name: 'in schema public', by: 'supabase_admin', owner: 'supabase_admin' })] }));
    expect(cannot).toEqual(['supabase_admin gave insert on table public.x to "anon"']);
    expect(later).toHaveLength(1);
    expect(close).not.toContain('supabase_admin');
  });
  it('with files: the first lock is on the two logins, and an earlier setting comes back', () => {
    const { close, open } = linesOf(state({ files: true, readOnly: { database: null, postgres: 'off', authenticator: null } }));
    expect(close).not.toContain('alter database');
    expect(close).toContain('alter role "authenticator" set default_transaction_read_only = \'on\';');
    expect(open).toContain('alter role "postgres" set default_transaction_read_only = \'off\';');
    expect(open).toContain('alter role "authenticator" reset default_transaction_read_only;');
  });
});

describe('the file', () => {
  it('gives back the state and both blocks, holds only the one that opens, and is refused when it was cut off', () => {
    const text = fileOf(state());
    expect(readFile(text)).toEqual({ state: state(), close: linesOf(state()).close, open: linesOf(state()).open });
    expect(text).not.toMatch(/revoke|CLOSES/);
    expect(() => readFile(text.slice(0, -40))).toThrow(/not whole/);
    expect(() => readFile('select 1')).toThrow(/not whole/);
  });
  it('every difference between two states is named, both ways', () => {
    const now = state({ rights: [...usual.slice(1), right('late', 'anon', 'INSERT')], readOnly: { database: 'on', postgres: null, authenticator: null } });
    const { gone, more } = changed(state(), now);
    expect([gone.length, more.length]).toEqual([2, 2]);
    expect(gone).toContain('table public.bookings: INSERT for anon, given by postgres');
    expect(more).toContain('default_transaction_read_only of database: on');
    expect(changed(state(), state())).toEqual({ gone: [], more: [] });
  });
});

/** An old side that answers as told. `asked` gets every statement. */
const server = ({ closed = true, logins = false, still = [], api = API, writers = [], functions = [], writing = [], sender = null, tried = {}, blind = [], beside = [], stays = [], owners = [] } = {}, asked = []) => {
  let as = null;
  return { asked, query: async (sql) => {
    asked.push(sql);
    const rows = (list) => ({ rows: list, rowCount: list.length });
    if (/as closed/.test(sql)) return rows([{ closed, logins, still, api }]);
    if (/pg_relation_is_updatable/.test(sql)) return rows(beside);
    if (/as how from/.test(sql)) return rows(stays);
    if (/pg_shdepend/.test(sql.text)) return rows(sender ? [{ login: true, closed: [], ...sender }] : []);
    if (/usename = 'koott_sender' order by pid/.test(sql)) return rows((sender?.open || []).map((is) => ({ is })));
    if (/backend_start/.test(sql)) return rows(owners);
    if (/has_any_column_privilege/.test(sql)) return rows(writers);
    if (/has_function_privilege/.test(sql)) return rows(functions);
    if (/pg_locks/.test(sql)) return rows(writing);
    if (/^set local role/.test(sql)) { as = /"(.*)"/.exec(sql)[1]; if (blind.includes(as)) throw Object.assign(new Error('no'), { code: '42501' }); return rows([]); }
    if (/as tried/.test(sql)) return rows([{ tried: JSON.stringify({ open: '', odd: '', ...tried[as] }) }]);
    return rows([]);
  } };
};

describe('is it closed?', () => {
  it('only with both locks, and it says that it tried', async () => {
    const is = await stillOpen(server());
    expect(is.why).toBeNull();
    expect(is.how).toMatch(/^TRIED as anon, authenticated, service_role: /);
    expect((await stillOpen(server({ closed: false, logins: true }))).why).toBeNull(); // the form with which files go on
  });
  it.each([
    ['the default is not on', { closed: false }, /default_transaction_read_only is not on/],
    ['a login has the right', { closed: true, writers: [{ role: 'service_role', n: 41, such: 'sessions' }] }, /service_role has the right to write in 41 table\(s\), such as sessions/],
    ['a login may act as the owner', { writers: [{ role: 'made_up', n: 0, such: 'postgres' }] }, /made_up may act as postgres/],
    ['a write was let in although no right was found', { tried: { service_role: { open: '\npayments\nsessions' } } }, /tried as service_role: a write was let in, in 2 table\(s\), such as payments/],
    ['a try gave no answer', { tried: { anon: { odd: '\nclients:55P03\nclients:55P03' } } }, /it is not known for clients \(another session holds this table just now, code 55P03\)\)/],
    ['a view of another schema writes as its owner', { beside: [{ is: 'view api.clients_v', roles: ['service_role'] }] }, /1 thing\(s\) in another schema write in public .*view api\.clients_v \(service_role\)/],
    ['a function writes as its owner', { functions: [{ name: 'public.book()', roles: ['anon'] }] }, /1 function\(s\) write with their owner's rights .*public\.book\(\) \(anon\)/],
    ['a session wrote before and is not done', { writing: [{ is: 'session 12' }] }, /session 12 wrote before and is not done/],
    ['a login has an exception', { still: ['made_up_shop'] }, /the login\(s\) made_up_shop may write/],
    ['Storage has an exception and a right in public', { still: ['supabase_storage_admin'], writers: [{ role: 'supabase_storage_admin', n: 1, such: 'x' }] }, /the login\(s\) supabase_storage_admin/],
  ])('no, when %s', async (what, is, says) => { expect((await stillOpen(server(is))).why).toMatch(says); });
  it('an exception for Storage alone, or for our own three, is none', async () => {
    expect((await stillOpen(server({ still: ['supabase_storage_admin', 'koott_copy', 'koott_back', 'koott_sender'] }))).why).toBeNull();
  });
  it('the sender\'s login that nobody uses is named as left over, and does not make it open', async () => {
    const [none, idle, out] = await Promise.all([null, {}, { login: false }].map((sender) => stillOpen(server({ sender }))));
    expect([none, idle, out].map((i) => [i.why, i.sender])).toEqual([[null, false], [null, true], [null, true]]);
    expect(none.how).not.toMatch(/koott_sender/);
    expect(idle.how).toMatch(/LEFT OVER\? .*koott_sender.*senderLogin\.js --away/);
    expect(out.how).toMatch(/can no longer sign in/);
  });
  it('who is signed in with it is printed, and is right only while a way back runs', async () => {
    const sender = { open: ['session 7 (from 10.0.0.9, program psql, since 10 Jan 19:00 India)'] };
    const [yes, no, unknown, unasked] = await Promise.all([async () => true, async () => false, async () => null, undefined].map((runs) => stillOpen(server({ sender }), runs)));
    [yes, no, unknown, unasked].forEach((i) => expect(i.how).toMatch(/session 7 \(from 10\.0\.0\.9, program psql, since.*That is right only while a way back runs/));
    expect(yes.why).toBeNull();
    expect(no.why).toMatch(/koott_sender is signed in, and no way back runs/);
    [unknown, unasked].forEach((i) => expect(i.why).toMatch(/koott_sender is signed in, and whether a way back runs is not known/));
  });
  it('a sender\'s login that holds more than it needs is not closed, whoever is signed in', async () => {
    expect((await stillOpen(server({ sender: { groups: ['service_role'] } }), async () => true)).why).toMatch(/koott_sender holds more than the sender needs: it is a member of service_role/);
  });
  it('the closing does not take its rights: they are not read for the lines', async () => {
    const asked = [];
    await readState({ query: async (sql) => { asked.push(sql); return { rows: [{}] }; } });
    const lists = asked.filter((sql) => /aclexplode/.test(sql));
    expect(lists).toHaveLength(4);
    lists.forEach((sql) => expect(sql).toMatch(/a\.grantee is distinct from to_regrole\('koott_sender'\)/));
  });
  it('names the sessions of the owner\'s login, and does not call it open for them', async () => {
    const is = await stillOpen(server({ owners: [{ is: 'session 9 (psql, since 10 Jan 19:00 India)' }] }));
    expect(is.why).toBeNull();
    expect(is.how).toMatch(/Open now with the login that may still write: session 9 \(psql.*before the closing writes without being asked.*pg_terminate_backend/);
  });
  it('knows days before what the lines would not close', async () => {
    const ask = (is, more) => lasting(server(is), state(more));
    expect(await ask({ still: ['supabase_storage_admin', 'koott_back'] })).toEqual([]);
    expect(await ask({ stays: [{ role: 'cli_login_postgres', how: 'may act as postgres' }], beside: [{ is: 'routine api.book()', roles: ['anon'] }], still: ['shop'] })).toEqual([
      'the login cli_login_postgres may act as postgres', 'the login shop may write without being asked (default_transaction_read_only is off for it)', expect.stringMatching(/^in another schema, .*routine api\.book\(\) \(anon\)$/)]);
    // With --files-go-on the lines put these two right themselves.
    expect(await ask({ still: ['postgres', 'authenticator'] }, { files: true })).toEqual([]);
    expect(await ask({ still: ['postgres'] })).toHaveLength(1);
  });
  it('with neither lock on nothing is tried and no session is named: it only reads', async () => {
    const { asked, ...old } = server({ closed: false, writers: [{ role: 'service_role', n: 41, such: 'sessions' }], owners: [{ is: 'session 9' }], writing: [{ is: 'session 12' }] });
    const is = await stillOpen(old);
    expect([is.locks, /service_role has the right/.test(is.why), is.how]).toEqual([[false, false], true, 'Nothing was tried, only read: neither of the two locks is on.']);
    expect(asked.filter((q) => !/^\s*(select|with)\b/i.test(q.text || q))).toEqual([]);
    expect(is.why).not.toMatch(/session 12/);
  });
  it('says plainly for whom only the rights were read', async () => {
    expect((await stillOpen(server({ blind: ['service_role'] }))).how).toMatch(/TRIED as anon, authenticated: .*NOT TRIED, only the rights were read, for service_role/);
    expect((await stillOpen(server({ api: null }))).how).toMatch(/none of the API's roles/);
  });
  it('the try can change no row: it asks for writing as the API does, names no row, and is rolled back', async () => {
    const { asked, ...old } = server();
    await stillOpen({ ...old });
    const begins = asked.map((s, i) => [s, i]).filter(([s]) => s === 'begin read write');
    expect(begins).toHaveLength(3);
    expect(asked.filter((s) => s === 'rollback')).toHaveLength(3);
    expect(asked.some((s) => /commit/i.test(s))).toBe(false);
    const work = asked.find((s) => /insert into/.test(s));
    expect(work.match(/insert into|update %s|delete from/g)).toHaveLength(3);
    expect(work.match(/where false/g)).toHaveLength(3);
    expect(asked.some((s) => /set local row_security = on/.test(s))).toBe(true);
  });
});

describe('what the server lets us know days before', () => {
  const usualNow = state({ rights: [...usual, ...API.flatMap((to) => ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map((w) => right('', to, w, { kind: 'later tables', name: 'in schema public' })))] });
  const SAYS = { 'supautils.privileged_role': 'postgres', 'supautils.privileged_role_allowed_configs': 'auto_explain.*, session_replication_role', 'supautils.reserved_roles': 'anon', 'supautils.reserved_memberships': '' };
  /** `no`: a word in a query that is refused. */
  const asks = async ({ version = '17.12', settings = SAYS, me = { super: false, makes: true, past: true, may: false }, owners = [{ is: 'postgres', n: 2 }], logins = [], member = true, no = null, is = usualNow, code = '42501' } = {}) => {
    const asked = [];
    const lines = await allowed({ query: async (sql) => {
      asked.push(sql);
      if (no && no.test(sql)) throw Object.assign(new Error('no'), { code });
      const name = /current_setting\('(supautils[^']+)'/.exec(sql)?.[1];
      if (name) return { rows: [{ is: settings[name] ?? null }] };
      if (/server_version/.test(sql)) return { rows: [{ is: version }] };
      if (/rolbypassrls/.test(sql)) return { rows: [me] };
      if (/as is/.test(sql) && /pg_has_role\(current_user/.test(sql)) return { rows: [{ is: member && /'postgres'|'a_group'/.test(sql) }] };
      if (/pg_get_userbyid/.test(sql)) return { rows: owners };
      if (/l\.rolsuper as super/.test(sql)) return { rows: logins };
      return { rows: [] };
    } }, is);
    return { text: lines.join('\n'), lines, asked };
  };
  it('tells version, settings, owners and rights, and changes nothing', async () => {
    const { text, asked } = await asks();
    expect(text).toMatch(/^Postgres: 17\.12\. A hosted Supabase of the same main version/);
    expect(text).toContain('public belong to: postgres (2)');
    expect(text).toMatch(/\(bypassrls\): yes, by Postgres's rules/);
    expect(text).toMatch(/session_replication_role\): yes, by Supabase's settings/);
    expect(text).toMatch(/Logins that may write in public, .*: none/);
    expect(text).toMatch(/give back: the rights that are there now/);
    expect(asked.filter((q) => !/^(select|with|savepoint|rollback to savepoint)\b/i.test(q))).toEqual([]);
  });
  it('what cannot be read is UNKNOWN, line by line, and never good', async () => {
    const { lines } = await asks({ no: /^(select|with)/ });
    expect(lines).toHaveLength(10);
    for (const l of lines) expect(l).toMatch(/: UNKNOWN, it could not be read$/);
    const none = await asks({ settings: {}, me: { super: false, makes: true, past: false, may: false } });
    expect(none.text.match(/UNKNOWN/g)).toHaveLength(6); // four settings, and both questions about the login
    expect((await asks({ version: '18.1' })).text).toMatch(/Postgres: 18\.1\. UNKNOWN what it allows/);
    expect((await asks({ version: '15.8' })).text).toMatch(/bypassrls\): UNKNOWN/);
    expect((await asks({ me: { super: false, makes: false, past: true, may: false } })).text).toMatch(/bypassrls\): NO/);
    // On a hosted project it names a group, and postgres is in it.
    const group = { ...SAYS, 'supautils.privileged_role': 'a_group' };
    expect((await asks({ settings: group })).text).toMatch(/session_replication_role\): yes, by Supabase's settings/);
    expect((await asks({ settings: group, member: false })).text).toMatch(/session_replication_role\): UNKNOWN/);
    // Set for another login than this one, or for another setting: not a yes.
    expect((await asks({ settings: { ...SAYS, 'supautils.privileged_role': 'other' } })).text).toMatch(/session_replication_role\): UNKNOWN/);
    expect((await asks({ settings: { ...SAYS, 'supautils.privileged_role_allowed_configs': 'session_replication_role_x' } })).text).toMatch(/session_replication_role\): UNKNOWN/);
  });
  it('a lost connection is no answer', async () => { await expect(asks({ no: /server_version/, code: 'ECONNRESET' })).rejects.toThrow('no'); });
  it('names logins nobody knows, and a superuser as what no line closes', async () => {
    expect((await asks({ logins: [{ role: 'shop', super: false, n: 3 }, { role: 'chief', super: true, n: 41 }] })).text).toMatch(/shop \(3 table\(s\), NOT KNOWN: find out whose it is\), chief \(a SUPERUSER, which no line closes\)/);
    expect((await asks({ settings: { ...SAYS, 'supautils.reserved_roles': 'x, storage*' }, logins: [{ role: 'storage', super: false, n: 3 }] })).text).toMatch(/storage \(3 table\(s\), one of Supabase's own\)/);
  });
  it('says whether the lines for a lost file would give back what there is', () => {
    expect(unusual(usualNow, 2)).toEqual([]);
    expect(unusual(state(), 2)).toEqual(['tables made later do not get them']);
    expect(unusual({ ...usualNow, rights: usualNow.rights.slice(1) }, 2)).toEqual(['anon may write in 1 of 2']);
    expect(unusual({ ...usualNow, rights: [...usualNow.rights, right('clients', 'shop', 'INSERT')] }, 2)).toEqual([expect.stringMatching(/^1 right\(s\) more, such as table public\.clients: INSERT for shop/)]);
    expect(unusual({ ...usualNow, rights: [...usualNow.rights, right('book()', 'anon', 'EXECUTE', { kind: 'function' })] }, 2)).toHaveLength(1);
  });
});

describe('the command', () => {
  const HERE = { KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://postgres:made-up@127.0.0.1:5501/old' };
  let folder;
  beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'old-side-')); });
  const ran = async (argv, { is = state(), env = HERE, reach = true, stays = [], gone = [], locks = null, writers = [] } = {}) => {
    const [lines, asked] = [[], []];
    const Client = class { on() {} async connect() { if (!reach) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } async end() {} async query(sql) {
      const text = sql.text || sql; asked.push(text);
      if (/'(\w[\w ]*)' as kind/.test(text)) { const kind = /'([\w ]+)' as kind/.exec(text)[1]; return { rows: is.rights.filter((r) => r.kind === kind) }; }
      if (/pg_control_system/.test(text)) return { rows: [{ database: is.database, user: is.user, server: is.server, at: is.at }] };
      if (/ as of, null/.test(text)) return { rows: Object.entries(is.readOnly).map(([of, value]) => ({ of, value })) };
      if (/'SET'\)/.test(text)) return { rows: is.mayActAs.map((r) => ({ r })) };
      if (/count\(\*\)::int as n from pg_roles/.test(text)) return { rows: [{ n: 3 }] };
      if (/as closed/.test(text)) return { rows: [{ closed: false, logins: false, still: [], api: API, ...locks }] };
      if (/as how from/.test(text)) return { rows: stays };
      if (/to_regclass\(n\)/.test(text)) return { rows: gone.map((n) => ({ is: n })) };
      if (/^with t as .*relname from/.test(text)) return { rows: writers };
      if (/has_any_column_privilege\(m\.oid/.test(text)) return { rows: [] };
      if (/as tried/.test(text)) return { rows: [{ tried: '{"open":"","odd":""}' }] };
      return { rows: [] };
    } };
    const code = await run({ argv, env, out: (l) => lines.push(l), Client });
    return { code, text: lines.join('\n'), asked };
  };
  const at = () => path.join(folder, FILE);

  it('lines saves what opens again and prints what closes, last and alone; show gives one without the database; same compares', async () => {
    const made = await ran(['lines', `--keep=${folder}`]);
    expect(made.code).toBe(0);
    const kept = fs.readFileSync(at(), 'utf8');
    expect(kept).not.toMatch(/CLOSES|revoke/);
    expect(made.text.endsWith(`still says success.\n\n${readFile(kept).close}`)).toBe(true);
    expect(made.text).not.toMatch(/OPENS the old/);
    expect(made.asked.some((s) => /^\s*(revoke|grant|alter|create|drop|insert|update|delete)\b/i.test(s))).toBe(false);
    const shown = await ran(['show', 'open', `--keep=${folder}`], { env: { KOOTT_ENV: 'local' }, reach: false });
    expect([shown.code, shown.text]).toEqual([0, readFile(kept).open]);
    expect((await ran(['same', `--keep=${folder}`])).code).toBe(0);
    const not = await ran(['same', `--keep=${folder}`], { is: state({ rights: usual.slice(1) }) });
    expect([not.code, /MISSING 1: table public\.bookings: INSERT for anon/.test(not.text)]).toEqual([1, true]);
    // A table that was dropped since then is named, and is no right that is missing.
    const less = await ran(['same', `--keep=${folder}`], { is: state({ rights: usual.filter((x) => x.name !== 'public.bookings') }), gone: ['public.bookings'] });
    expect([less.code, /GONE since then.*public\.bookings/.test(less.text), /THE SAME: but for that/.test(less.text)]).toEqual([0, true, true]);
  });
  it('look says it calmly on a day before, and names what will stand in the way', async () => {
    const usualOne = { writers: [{ role: 'service_role', n: 41, such: 'sessions' }] };
    const day = await ran(['look'], usualOne);
    expect(day.code).toBe(1);
    expect(day.text).toMatch(/Nothing will stand in the way.*\nNOT CLOSED: neither of the two locks is on, as on every day before the closing\.$/);
    expect(day.asked).toContain('begin read only');
    expect(day.asked.filter((q) => !/^\s*(select|with|savepoint|rollback to savepoint|set|begin read only|discard all)\b/i.test(q))).toEqual([]);
    expect((await ran(['look'], { ...usualOne, stays: [{ role: 'cli_login_postgres', how: 'may act as postgres' }] })).text).toMatch(/WILL STAND IN THE WAY .*\(1\) the login cli_login_postgres may act as postgres/);
    const half = await ran(['look'], { ...usualOne, locks: { closed: true } });
    expect([half.code, /ONLY ONE OF THE TWO LOCKS IS ON: new sessions only read, .*paste it again, all of it, and run .*Still the same: call the builder\. A table that Supabase itself made/.test(half.text)]).toEqual([1, true]);
    expect(half.asked).not.toContain('begin read only'); // one lock is on, so it tries
  });
  it('lines never writes over a file, and saves nothing when a lock is on already', async () => {
    fs.writeFileSync(at(), 'earlier');
    const r = await ran(['lines', `--keep=${folder}`]);
    expect([r.code, /never written over/.test(r.text), fs.readFileSync(at(), 'utf8')]).toEqual([1, true, 'earlier']);
    fs.rmSync(at());
    for (const is of [state({ readOnly: { database: 'on', postgres: null } }), state({ readOnly: { database: null, postgres: 'on' } }), state({ rights: [] })]) {
      const no = await ran(['lines', `--keep=${folder}`], { is });
      expect([no.code, fs.existsSync(at())]).toEqual([1, false]);
    }
  });
  it('lines names everything that would keep it open, saves nothing and prints no line', async () => {
    const r = await ran(['lines', `--keep=${folder}`], { stays: [{ role: 'cli_login_postgres', how: 'may act as postgres' }], is: state({ rights: [...usual, right('x', 'anon', 'INSERT', { owner: 'supabase_admin', by: 'supabase_admin' })] }) });
    expect([r.code, fs.existsSync(at())]).toEqual([1, false]);
    expect(r.text).toMatch(/would not close it, because of \(1\) the login cli_login_postgres may act as postgres; \(2\) postgres may not take away what supabase_admin gave insert on table public\.x/);
    expect(r.text).not.toMatch(/begin read write/);
  });
  /** The commands in a text, as the words a shell would make of them. In a block they stand in SQL, where ' is written twice. */
  const typed = (text) => [...text.replace(/''/g, "'").matchAll(/node scripts\/switch\/old-side\.js ((?:look|lines|same|show \w+)(?: '--[^']*'| --[^\s`';]*[^\s`';.,])*)/g)]
    .map((m) => m[1].match(/'[^']*'|\S+/g).map((w) => w.replace(/^'|'$/g, '')));
  it('every command it prints runs as it stands: whole, with the place, and with the word for production when that was given', async () => {
    const place = path.join(folder, 'one night');
    const all = ['--allow-production', `--keep=${place}`];
    const said = [];
    for (const [argv, is] of [[['lines', ...all]], [['lines', ...all]], [['show', 'open', ...all]], [['show', 'close', ...all]], [['look', '--allow-production'], { locks: { closed: true }, writers: [{ role: 'anon', n: 1, such: 'x' }] }]]) said.push((await ran(argv, is)).text);
    const found = said.map(typed);
    expect(found.map((f) => f.map((w) => w.filter((x) => !x.startsWith('--')).join(' ')))).toEqual([['show open', 'show close', 'look'], ['show open'], ['same'], ['look'], ['look']]);
    for (const words of found.flat()) {
      const args = parseArgs(words);
      expect(args.allowProduction).toBe(true);
      if (args.mode !== 'look') expect(args.keep).toBe(place);
    }
    expect(said.join('\n').match(/old-side\.js/g)).toHaveLength(found.flat().length); // none is named short
    expect(command('look')).toBe('node scripts/switch/old-side.js look');
    expect(typed(command('same', { keep: folder }))).toEqual([['same', `--keep=${folder}`]]);
  });
  it('and so do those of answer 22', () => {
    const answer = /### 22\.[^]*?(?=\n## )/.exec(fs.readFileSync(path.join(__dirname, '../scripts/database-copy/ANSWERS.md'), 'utf8'))[0];
    const words = typed(answer.replace(/<name>/g, 'night'));
    expect(words).toHaveLength(8);
    for (const w of words) expect(parseArgs(w).allowProduction).toBe(true);
    expect(answer).not.toMatch(/old-side\.js (?!look|lines|show|same)|<the same place>/);
  });
  it('exit 2 when it could not look: no setting, no answer, no file, a wrong word, production without the flag', async () => {
    expect((await ran(['look'], { env: { KOOTT_ENV: 'local' } })).code).toBe(2);
    expect((await ran(['look'], { reach: false })).code).toBe(2);
    expect((await ran(['same', `--keep=${folder}`])).code).toBe(2);
    expect((await ran(['close'])).code).toBe(2);
    expect((await ran(['lines'])).code).toBe(2);
    expect((await ran(['look', '--keep=x'])).code).toBe(2);
    expect((await ran(['lines', '--keep=s3:somewhere/x'])).code).toBe(2);
    const live = await ran(['look'], { env: { KOOTT_ENV: 'production', OLD_DATABASE_URL: 'postgresql://postgres:made-up@db.madeupprodref.supabase.co:5432/postgres?sslmode=require' } });
    expect([live.code, live.asked.length, /Refusing: .*--allow-production/.test(live.text)]).toEqual([2, 0, true]);
  });
});
