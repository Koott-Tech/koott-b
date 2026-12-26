/**
 * scripts/copy-trial/old-side.js (story 10.1): each guard alone. Here somebody pastes a wrong address, or stands in a
 * wrong database. What it does on Supabase's own server: deploy/local-aws/copyTrialProof.js.
 */
const fs = require('fs');
const path = require('path');
const { run, check, lookUp } = require('../scripts/copy-trial/old-side');
const { where, theAddress } = require('../scripts/copy-trial/address');
const { parentsFirst } = require('../scripts/copy-trial/rows');
const { KNOWN_PRODUCTION_SUPABASE_REFS } = require('../config/env');
const { DEMO } = require('../scripts/wix-backup/load');
const { loadProduction } = require('../scripts/production-upgrade/structure');

const REF = 'madeuptrialproject01';
const WORD = 'hiddenword9';
const pooler = (ref = REF, more = '') => `postgresql://postgres.${ref}:${WORD}@aws-1-ap-south-1.pooler.supabase.com:5432/postgres${more}`;
const direct = (ref = REF) => `postgresql://postgres:${WORD}@db.${ref}.supabase.co:5432/postgres`;
const never = class { constructor() { throw new Error('IT CONNECTED'); } };
const tried = async (address, { argv = ['fill'], env = {}, Client = never, ask } = {}) => {
  const lines = [];
  const code = await run({ argv, env: { KOOTT_ENV: 'demo', ...(address && { TRIAL_DATABASE_URL: address }), ...env }, out: (l) => lines.push(l), Client, ask });
  return { code, text: lines.join('\n') };
};
const refusedWithoutConnecting = (r, why) => {
  expect(r).toEqual({ code: 2, text: expect.stringMatching(why) });
  expect(r.text).not.toMatch(/CONNECTED|hiddenword|madeuptrial/);
};

describe('before it connects', () => {
  it.each(KNOWN_PRODUCTION_SUPABASE_REFS.flatMap((ref) => [
    ['pooler', pooler(ref)], ['direct', direct(ref)], ['in capitals', direct(ref.toUpperCase())], ['with %', pooler(`%${ref.charCodeAt(0).toString(16)}${ref.slice(1)}`)],
    ['behind the name of another', `${direct()}?options=reference%3D${ref}`], ['the address of the site', `https://${ref}.supabase.co`], ['with a mistake', `postgresql:/postgres.${ref}:x`],
  ].map(([how, address]) => [`${ref.slice(0, 4)}, ${how}`, address])))('production, %s, is refused by every command', async (_, address) => {
    for (const argv of [['status'], ['fill'], ['write'], ['empty', '--yes']]) refusedWithoutConnecting(await tried(address, { argv }), /PRODUCTION project\. Nothing was connected/);
  });
  it('also a project that the settings name as production', async () => {
    refusedWithoutConnecting(await tried(pooler(), { env: { PRODUCTION_SUPABASE_REFS: REF } }), /PRODUCTION/);
  });
  it('Koott\'s demo', async () => { refusedWithoutConnecting(await tried(pooler(DEMO.ref)), /Koott's demo/); });
  it.each(['production', 'staging', undefined, 'live', ''])('KOOTT_ENV %s, before the address is asked for', async (KOOTT_ENV) => {
    const ask = jest.fn();
    refusedWithoutConnecting(await tried(null, { env: { KOOTT_ENV }, ask }), /KOOTT_ENV has to be demo/);
    expect(ask).not.toHaveBeenCalled();
  });
  it.each([
    ['a name of its own', `postgresql://postgres:${WORD}@db.example.invalid:5432/postgres`], ['a number', `postgresql://postgres:${WORD}@203.0.113.9:5432/postgres`],
    ['a tunnel', `postgresql://postgres:${WORD}@127.0.0.1:5432/postgres`], ['Amazon', `postgresql://koott_owner:${WORD}@x.ap-south-1.rds.amazonaws.com:5432/koott`],
    ['a name that only ends like it', `postgresql://postgres:${WORD}@db.${REF}.supabase.co.example.invalid:5432/postgres`], ['the pooler without a project', `postgresql://postgres:${WORD}@aws-1-ap-south-1.pooler.supabase.com:5432/postgres`],
  ])('an address that does not show a project: %s', async (_, address) => { refusedWithoutConnecting(await tried(address), /not the address of a Supabase project/); });
  it('a server named behind the ?, the transaction pooler, another login, another database, no password, PGOPTIONS', async () => {
    refusedWithoutConnecting(await tried(pooler(REF, '?host=db.example.invalid')), /does not know/);
    refusedWithoutConnecting(await tried(pooler().replace(':5432', ':6543')), /TRIAL_DATABASE_URL is a transaction pooler/);
    refusedWithoutConnecting(await tried(direct().replace('postgres:', 'koott_owner:').replace('koott_owner://', 'postgresql://')), /login has to be postgres|not the address of a database/);
    refusedWithoutConnecting(await tried(pooler().replace(/postgres$/, 'koott')), /database has to be postgres/);
    refusedWithoutConnecting(await tried(pooler().replace(`:${WORD}`, '')), /no password/);
    refusedWithoutConnecting(await tried(pooler(), { env: { PGOPTIONS: '-c reference=x' } }), /unset PGOPTIONS/);
  });
  it('a window in which nobody checks certificates', async () => { refusedWithoutConnecting(await tried(pooler(), { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }), /nobody checks which server answers/); });
  it('another setting of the window that names production', async () => { refusedWithoutConnecting(await tried(pooler(), { env: { DATABASE_URL: direct(KNOWN_PRODUCTION_SUPABASE_REFS[0]) } }), /REFUSED/); });
  it('KOOTT_ENV local reaches this machine only', () => {
    const env = { KOOTT_ENV: 'local' };
    expect(where({ env, address: pooler() }).refusal).toMatch(/not this machine/);
    expect(where({ env, address: `postgresql://postgres:${WORD}@127.0.0.1:5432/postgres` }).refusal).toBeUndefined();
  });
  it.each([[['fill', pooler()]], [['fill', '--allow-production']], [['fill', '--yes']], [['empty', '--cascade']], [['write', '--minutes=0']], [['write', '--minutes=600']], [[]], [['toString']], [[pooler()]]])('unknown words %#: refused, and not repeated', async (argv) => {
    refusedWithoutConnecting(await tried(pooler(), { argv }), /^Say: status/);
  });
  it('OLD_DATABASE_URL and DATABASE_URL are never taken: it asks', async () => {
    const ask = jest.fn(async () => '');
    refusedWithoutConnecting(await tried(null, { ask, env: { OLD_DATABASE_URL: pooler(), DATABASE_URL: pooler() } }), /REFUSED/);
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it('no .env is read', () => { ['old-side', 'address', 'look', 'rows'].forEach((f) => expect(fs.readFileSync(path.join(__dirname, `../scripts/copy-trial/${f}.js`), 'utf8')).not.toMatch(/dotenv/)); });
});

it('the trial project is let through, encrypted and with Supabase\'s certificate; the password may hold any sign', async () => {
  for (const address of [pooler(), direct(), pooler(REF, '?sslmode=disable')]) {
    const r = where({ env: { KOOTT_ENV: 'demo' }, address });
    expect(r.refusal).toBeUndefined();
    const u = new URL(r.url);
    expect([u.searchParams.get('sslmode'), fs.existsSync(u.searchParams.get('sslrootcert'))]).toEqual(['verify-full', true]);
    expect(r.place).toEqual({ name: expect.not.stringContaining(REF), direct: `db.${REF}.supabase.co` });
  }
  const ask = jest.fn().mockResolvedValueOnce(pooler().replace(WORD, '[YOUR-PASSWORD]')).mockResolvedValueOnce('a@b/c#$&');
  expect(decodeURIComponent(new URL(await theAddress({ env: {}, ask })).password)).toBe('a@b/c#$&');
});

describe('once connected, it reads and refuses', () => {
  const made = { tables: { clients: '1' } };
  const clean = { mark: null, made: null, things: [], people: 0, elsewhere: [] };
  const why = (is, needs) => { try { check({ ...clean, ...is }, needs); return null; } catch (err) { return err.message; } };
  it('fill wants an empty database', () => {
    expect(why({}, 'empty')).toBeNull();
    expect(why({ mark: 'demo' }, 'empty')).toBeNull();
    expect(why({ things: ['table clients'] }, 'empty')).toMatch(/fill did not make: table clients/);
    expect(why({ made }, 'empty')).toMatch(/filled already/);
    expect(why({ elsewhere: ['somebody'] }, 'empty')).toMatch(/somebody uses this project/);
  });
  it('write and empty want its own mark', () => {
    expect(why({ made }, 'made')).toBeNull();
    expect(why({}, 'made')).toMatch(/does not have the mark/);
    expect(why({ made, things: ['table other'] }, 'made')).toMatch(/fill did not make/);
  });
  it.each(['empty', 'made'])('a word of another database, and an address that could receive mail (%s)', (needs) => {
    const is = needs === 'made' ? { made } : {};
    for (const mark of ['production', 'staging', 'local']) expect(why({ ...is, mark }, needs)).toMatch(`says that it is ${mark}`);
    expect(why({ ...is, people: 1 }, needs)).toMatch(/1 address\(es\)/);
  });
  it.each([['fill', 'small'], ['write'], ['empty', '--yes']])('the live database behind an address that did not show it: %s only reads', async (...argv) => {
    const asked = [];
    const Client = class {
      on() {} async connect() {} async end() {}
      async query(sql) { // a database with tables and no mark
        asked.push(sql);
        return { rows: /pg_trigger/.test(sql) ? [{ oid: '1', name: 'table clients' }] : /as yes/.test(sql) ? [{ yes: false }] : /as said/.test(sql) ? [{ said: null }] : [] };
      }
    };
    expect(await tried(pooler(), { argv, Client })).toEqual({ code: 2, text: expect.stringMatching(/REFUSED: .*Nothing was changed\.$/) });
    expect(asked).toContain('begin read only');
    expect(asked.filter((sql) => !/^\s*(select|begin read only|rollback|discard all)/i.test(sql))).toEqual([]);
  });
});

/**
 * A project that answers. `filled`: with fill's mark. `later`: a table of somebody's that is there only once a
 * transaction that writes has begun. `left`: [the catalogue that holds it, what is left of a copy].
 */
function project({ filled = false, later = false, left = null, wal = 'logical', slot = null } = {}) {
  const asked = [];
  let writes = false;
  const answer = (sql) => {
    if (/^begin/.test(sql)) writes = !/read only/.test(sql);
    if (/as said/.test(sql)) return { said: null };
    if (/obj_description/.test(sql)) return filled && { ours: true };
    if (/^select says/.test(sql)) return { says: { tables: { clients: '1' }, size: 'small' } };
    if (/'the publication '/.test(sql)) return left && sql.includes(left[0]) && { what: left[1] };
    if (/pg_trigger t/.test(sql) && !/jsonb_build_object/.test(sql) && !/as key/.test(sql)) return [filled && { oid: '1', name: 'table clients' }, later && writes && { oid: '9', name: 'table somebodys' }].filter(Boolean);
    if (/as path$/.test(sql)) return { path: 'public' };
    if (/as structure/.test(sql)) return { structure: { ...loadProduction(), tables: [] } };
    if (/as wal/.test(sql)) return { version: '17', wal, slots: 5, used: 0, senders: 5, sending: 0, keeps: '-1', size: '8 MB', login: 'postgres', super: false, may: true };
    if (/as yes/.test(sql)) return { yes: /advisory/.test(sql) || filled };
    if (/ as n/.test(sql)) return { n: 0 };
    if (/pg_create_logical/.test(sql) && slot) throw Object.assign(new Error('x'), { code: slot, severity: 'ERROR' });
    return null;
  };
  const Client = class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); return { rows: [answer(sql) || []].flat() }; } };
  return { Client, changed: () => asked.filter((sql) => /^\s*(create|drop|insert|update|delete|grant|alter|comment)/i.test(sql)) };
}
const names = async () => ({ four: false, six: true });
const at = async (is, argv) => { const p = project(is); const lines = []; const code = await run({ argv, env: { KOOTT_ENV: 'demo', TRIAL_DATABASE_URL: pooler() }, out: (l) => lines.push(l), Client: p.Client, names }); return { code, text: lines.join('\n'), changed: p.changed() }; };

describe('empty and fill look once more', () => {
  it.each([['from pg_publication', 'the publication koott_copy'], ['from pg_replication_slots', 'the slot koott_copy'], ['from pg_subscription', 'the subscription koott_back'], ['from pg_roles', 'the login koott_sender']])('empty refuses while something of a copy stands, found in %s', async (...left) => {
    expect(await at({ filled: true, left }, ['empty', '--yes'])).toEqual({ code: 2, text: expect.stringContaining(`something of a copy still stands here: ${left[1]}`), changed: [] });
  });
  it.each([[false, ['fill']], [true, ['empty', '--yes']]])('what came between the look and the change stops it (filled: %s)', async (filled, argv) => {
    expect(await at({ filled, later: true }, argv)).toEqual({ code: 2, text: expect.stringContaining('fill did not make: table somebodys'), changed: [] });
  });
  it('without any of that, empty takes away its own tables by name', async () => {
    const { changed } = await at({ filled: true }, ['empty', '--yes']);
    expect(changed).toEqual(['drop table public."clients" restrict', 'drop table koott_copy_trial.made restrict', 'drop schema koott_copy_trial restrict']);
  });
});

it('status ends with 1, and its last line says why, when no copy can start there', async () => {
  const last = (r) => [r.code, r.text.split('\n').at(-1)];
  expect(last(await at({ filled: true }, ['status']))).toEqual([0, expect.stringMatching(/^What nobody can see/)]);
  expect(last(await at({ wal: 'replica' }, ['status']))).toEqual([1, 'NO COPY CAN START HERE: wal_level is replica, not logical.']);
  expect(last(await at({ filled: true, slot: '42501' }, ['status']))).toEqual([1, 'NO COPY CAN START HERE: it refuses to stream changes.']);
  expect(last(await at({ filled: true, slot: '57014' }, ['status']))[0]).toBe(0); // not told is no refusal
});

it('an error of the server shows neither the address nor a value', async () => {
  const Client = class { on() {} async end() {} async query() {} async connect() { throw Object.assign(new Error(`password ${WORD} for ${REF}`), { code: '28P01', severity: 'FATAL' }); } };
  const r = await tried(pooler(), { Client });
  expect(r).toEqual({ code: 1, text: expect.stringMatching(/28P01.*the password is wrong/) });
  expect(r.text).not.toMatch(/hiddenword|madeuptrial/);
});

it('parents come before children, for each of production\'s links; and a ring is named', () => {
  const production = loadProduction();
  const order = parentsFirst(production);
  expect([...order].sort()).toEqual(production.tables.map((t) => t.name).sort());
  const links = production.constraints.map((c) => /^(\S+): .* REFERENCES (\S+)\(/.exec(c)).filter((m) => m && m[1] !== m[2]);
  expect(links).toHaveLength(11);
  links.forEach(([, child, parent]) => expect(order.indexOf(parent)).toBeLessThan(order.indexOf(child)));
  expect(() => parentsFirst({ tables: [{ name: 'a' }, { name: 'b' }], constraints: ['a: x FOREIGN KEY (b) REFERENCES b(id)', 'b: y FOREIGN KEY (a) REFERENCES a(id)'] })).toThrow(/ring: a, b/);
});

it('which kinds of address the direct name has; an error of the network is not a no', async () => {
  const fail = (code) => Promise.reject(Object.assign(new Error('x'), { code }));
  expect(await lookUp('x', { resolve4: () => fail('ENODATA'), resolve6: async () => ['::1'] })).toEqual({ four: false, six: true });
  expect(await lookUp('x', { resolve4: () => fail('ETIMEOUT'), resolve6: () => fail('ENOTFOUND') })).toEqual({ four: null, six: false });
});
