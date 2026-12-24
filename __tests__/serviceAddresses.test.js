/**
 * Story 1.4 (parallel AWS), requirements 1 and 2 (R2; AD-15, AD-17, AD-11): the database, file
 * storage and sign-in are three addresses that default to the Supabase project.
 *
 *   1  With only the SUPABASE_* settings, config/supabase.js builds the same two clients as
 *      before the story: address, key and options.
 *   2  With an address of its own, each part gets only its own requests and only its own key;
 *      an address without its key stops koott-b, naming the key setting.
 *
 * Requirement 2 runs the real config/supabase.js, utils/storage.js and utils/googleIdentity.js
 * against real HTTP servers on this machine. Every key here is fake.
 */
const http = require('http');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');

const ORIGINAL_ENV = { ...process.env };
function setEnv(vars) {
  Object.keys(process.env).forEach((k) => { delete process.env[k]; });
  Object.assign(process.env, vars);
}
beforeEach(() => jest.resetModules());
afterEach(() => {
  jest.restoreAllMocks();
  jest.dontMock('@supabase/supabase-js');
  jest.dontMock('../utils/dbTiming');
  setEnv(ORIGINAL_ENV);
});

/** The settings of a fresh config/env.js, read from `vars`. */
const check = (vars) => require('../config/env').check(vars);

describe('requirement 1: only the SUPABASE_* settings', () => {
  function built(vars) {
    const calls = [];
    jest.doMock('@supabase/supabase-js', () => ({ createClient: (...args) => { calls.push(args); return { made: calls.length }; } }));
    setEnv(vars);
    const supabase = require('../config/supabase');
    return { calls, supabase };
  }

  it('builds exactly the two clients it built before: one address, the same keys and options', () => {
    const { calls, supabase } = built(REQUIRED_OK);
    expect(calls).toEqual([
      ['http://127.0.0.1:54321', 'anon-fake-value-1', { global: { fetch: expect.any(Function) } }],
      ['http://127.0.0.1:54321', 'service-fake-value-2', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { fetch: expect.any(Function) },
      }],
    ]);
    expect(calls[0][2].global.fetch).toBe(calls[1][2].global.fetch);
    expect(supabase.made).toBe(1);
    expect(supabase.supabaseAdmin).toEqual({ made: 2 });
  });

  it('NEXT_PUBLIC_SUPABASE_URL and its anon key still come first', () => {
    const { calls } = built({ ...REQUIRED_OK, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:5999', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'public-anon' });
    expect(calls.map((c) => c.slice(0, 2))).toEqual([['http://127.0.0.1:5999', 'public-anon'], ['http://127.0.0.1:5999', 'service-fake-value-2']]);
  });

  it('an empty new setting counts as unset', () => {
    const { calls } = built({ ...REQUIRED_OK, DATABASE_API_URL: '', STORAGE_URL: ' ', AUTH_URL: '' });
    expect(calls).toHaveLength(2);
  });

  it('its fetch passes every address on as it is; files get 2 minutes, the rest 20 seconds', async () => {
    const { calls } = built(REQUIRED_OK);
    const answer = new Response('[]');
    const sent = jest.spyOn(global, 'fetch').mockResolvedValue(answer);
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const { fetch: timed } = calls[0][2].global;
    for (const url of ['http://127.0.0.1:54321/rest/v1/clients?select=id', 'http://127.0.0.1:54321/storage/v1/object/b/k', 'http://127.0.0.1:54321/auth/v1/user']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await timed(url, { method: 'GET' })).toBe(answer);
      expect(sent.mock.calls.at(-1)).toEqual([url, { method: 'GET', signal: expect.any(AbortSignal), redirect: 'error' }]);
    }
    expect(timeout.mock.calls).toEqual([[20000], [120000], [20000]]);
  });

  it('the settings list has the new names; the keys are secret, nothing has a default', () => {
    const env = require('../config/env');
    const by = (name) => env.SETTINGS.find((s) => s.name === name);
    ['DATABASE_API_URL', 'STORAGE_URL', 'AUTH_URL'].forEach((n) => expect(by(n)).toMatchObject({ type: 'url' }));
    ['DATABASE_API_KEY', 'STORAGE_KEY', 'AUTH_KEY'].forEach((n) => expect(by(n)).toMatchObject({ type: 'string', secret: true }));
    expect(by('KOOTT_ENV')).toMatchObject({ type: 'enum', values: ['local', 'demo', 'staging', 'production'] });
    expect(by('LOCAL_SERVICE_HOSTS')).toMatchObject({ type: 'list' });
    ['DATABASE_API_URL', 'STORAGE_URL', 'AUTH_URL', 'DATABASE_API_KEY', 'STORAGE_KEY', 'AUTH_KEY', 'KOOTT_ENV', 'LOCAL_SERVICE_HOSTS']
      .forEach((n) => { expect(by(n).default).toBeUndefined(); expect(env.template()).toContain(`\n${n}=\n`); });
  });
});

describe('requirement 2: each part at its own address', () => {
  const servers = {};
  const KEYS = { supabase: 'service-fake-value-2', database: 'database-key-fake', storage: 'storage-key-fake', auth: 'auth-key-fake' };
  const claims = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const TOKEN = `${claims({ alg: 'none' })}.${claims({ iss: 'http://sign-in.invalid/auth/v1', amr: [{ method: 'oauth' }] })}.sig`;
  const GOOGLE_USER = {
    id: '11111111-1111-4111-8111-111111111111', email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: {},
    identities: [{ provider: 'google', id: 'g-1', identity_data: { sub: 'google-subject-1', email: 'person@example.invalid', email_verified: true } }],
  };

  /** Answers like PostgREST, Storage or the sign-in service, by path, and keeps each request. */
  function answer(req, res, body) {
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (/\/user$/.test(req.url)) return json(GOOGLE_USER);
    if (/\/object\/sign\//.test(req.url)) return json({ signedURL: '/object/sign/task-files/a/b.txt?token=t' });
    if (/\/object\//.test(req.url)) return json({ Id: '1', Key: 'task-files/a/b.txt' });
    if (/\/rpc\//.test(req.url)) return json({ rpc: JSON.parse(body) });
    return json([{ id: 7 }]);
  }

  beforeAll(async () => {
    for (const name of ['supabase', 'database', 'storage', 'auth']) {
      const seen = [];
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { seen.push({ line: `${req.method} ${req.url}`, headers: req.headers }); answer(req, res, body); });
      });
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
      servers[name] = { server, seen, url: `http://127.0.0.1:${server.address().port}` };
    }
  });
  beforeEach(() => Object.values(servers).forEach((s) => { s.seen.length = 0; }));
  afterAll(() => Promise.all(Object.values(servers).map(({ server }) => new Promise((r) => { server.closeAllConnections(); server.close(r); }))));

  const own = {
    database: () => ({ DATABASE_API_URL: servers.database.url, DATABASE_API_KEY: KEYS.database }),
    storage: () => ({ STORAGE_URL: servers.storage.url, STORAGE_KEY: KEYS.storage }),
    auth: () => ({ AUTH_URL: servers.auth.url, AUTH_KEY: KEYS.auth }),
  };
  const withSupabase = () => ({ ...REQUIRED_OK, SUPABASE_URL: servers.supabase.url });
  const { SUPABASE_URL: _u, SUPABASE_ANON_KEY: _a, SUPABASE_SERVICE_ROLE_KEY: _s, ...NO_SUPABASE } = REQUIRED_OK;
  const allOwn = () => ({ ...NO_SUPABASE, ...own.database(), ...own.storage(), ...own.auth() });
  const lines = (name) => servers[name].seen.map((r) => r.line);

  /** A table read, an rpc, an upload, a signed link and a Google sign-in check, as callers do them. */
  async function useEverything() {
    const { supabaseAdmin } = require('../config/supabase');
    const storage = require('../utils/storage');
    const { verifyGoogleIdentity } = require('../utils/googleIdentity');
    const read = await supabaseAdmin.from('psychologists').select('id').eq('slug', 'x');
    const rpc = await supabaseAdmin.rpc('lock_slot', { p: 1 });
    const put = await storage.put('task-files', 'a/b.txt', Buffer.from('hi'), { contentType: 'text/plain' });
    const link = await storage.signedUrl('task-files', 'a/b.txt', 60);
    const identity = await verifyGoogleIdentity(TOKEN);
    expect(read).toMatchObject({ data: [{ id: 7 }], error: null });
    expect(rpc).toMatchObject({ data: { rpc: { p: 1 } }, error: null });
    expect(put.error).toBeNull();
    expect(identity).toMatchObject({ provider: 'google', subject: 'google-subject-1' });
    return { link };
  }

  const TABLES = ['GET /psychologists?select=id&slug=eq.x', 'POST /rpc/lock_slot'];
  const FILES = ['POST /storage/v1/object/task-files/a/b.txt', 'POST /storage/v1/object/sign/task-files/a/b.txt'];
  const SIGN_IN = ['GET /auth/v1/user'];
  const underRest = (list) => list.map((l) => l.replace(' /', ' /rest/v1/'));

  /** Every request at `name` carries that part's key, and no other key anywhere. */
  function onlyKey(name, key) {
    servers[name].seen.forEach(({ line, headers }) => {
      expect(headers.apikey).toBe(key);
      expect(headers.authorization).toBe(`Bearer ${/\/user$/.test(line) ? TOKEN : key}`);
      const text = JSON.stringify(headers);
      [...Object.values(KEYS), 'anon-fake-value-1'].filter((k) => k !== key).forEach((k) => expect(text).not.toContain(k));
    });
  }

  it('three addresses and no Supabase setting: each server sees only its own requests and key', async () => {
    expect(check(allOwn())).toEqual([]);
    setEnv(allOwn());
    const { link } = await useEverything();
    expect(lines('database')).toEqual(TABLES); // PostgREST answers at /, not /rest/v1
    expect(lines('storage')).toEqual(FILES);
    expect(lines('auth')).toEqual(SIGN_IN);
    expect(lines('supabase')).toEqual([]);
    ['database', 'storage', 'auth'].forEach((n) => onlyKey(n, KEYS[n]));
    expect(link).toEqual({ url: `${servers.storage.url}/storage/v1/object/sign/task-files/a/b.txt?token=t`, error: null });
  });

  it.each(['database', 'storage', 'auth'])('only %s has its own address: the other two stay on Supabase', async (part) => {
    setEnv({ ...withSupabase(), ...own[part]() });
    await useEverything();
    const here = { database: underRest(TABLES), storage: FILES, auth: SIGN_IN };
    expect(lines(part)).toEqual(part === 'database' ? TABLES : here[part]);
    onlyKey(part, KEYS[part]);
    expect(lines('supabase')).toEqual(['database', 'storage', 'auth'].filter((p) => p !== part).flatMap((p) => here[p]));
    servers.supabase.seen.forEach(({ headers }) => expect(JSON.stringify(headers)).not.toContain(KEYS[part]));
  });

  it.each([
    ['a trailing slash', '/', ''],
    ['a path', '/pg', '/pg'],
    ['a path and trailing slashes', '/pg//', '/pg'],
    ["Supabase's own /rest/v1", '/rest/v1', '/rest/v1'],
    ['/rest/v1/', '/rest/v1/', '/rest/v1'],
  ])('DATABASE_API_URL with %s', async (_, end, base) => {
    setEnv({ ...allOwn(), DATABASE_API_URL: `${servers.database.url}${end}` });
    await useEverything();
    expect(lines('database')).toEqual(TABLES.map((l) => l.replace(' /', ` ${base}/`)));
  });

  it.each([['/files', '/files'], ['/files/', '/files']])('STORAGE_URL and AUTH_URL with a path (%s)', async (end, base) => {
    setEnv({ ...allOwn(), STORAGE_URL: servers.storage.url + end, AUTH_URL: servers.auth.url + end });
    const { link } = await useEverything();
    expect(lines('storage')).toEqual(FILES.map((l) => l.replace(' /', ` ${base}/`)));
    expect(lines('auth')).toEqual([`GET ${base}/auth/v1/user`]);
    expect(link.url).toMatch(`${servers.storage.url}${base}/storage/v1/object/sign/`);
  });

  it('a client asked for another part refuses before any request', async () => {
    setEnv({ ...withSupabase(), ...allOwn() });
    const supabase = require('../config/supabase');
    const { supabaseAdmin } = supabase;
    const asked = {
      signInClientTable: await supabase.from('clients').insert({ a: 1 }),
      signInClientRpc: await supabase.rpc('f', {}),
      signInClientFiles: await supabase['storage'].from('task-files').createSignedUrl('k', 5),
      adminSignIn: await supabaseAdmin.auth.getUser(TOKEN),
      adminFunctions: await supabaseAdmin.functions.invoke('f'),
    };
    Object.entries(asked).forEach(([name, { data, error }]) => {
      expect([name, Boolean(error)]).toEqual([name, true]);
      expect(data === null || data.user === null).toBe(true);
    });
    expect(asked.signInClientTable.error.message).toMatch(/only calls the auth API/);
    Object.keys(servers).forEach((n) => expect([n, lines(n)]).toEqual([n, []]));
  });

  it('timeouts and the timing labels are the same as on one address', async () => {
    const measure = async (vars) => {
      jest.resetModules();
      const labels = [];
      jest.doMock('../utils/dbTiming', () => ({ ENABLED: true, record: (s, e, what) => labels.push(what) }));
      const timeout = jest.spyOn(AbortSignal, 'timeout');
      timeout.mockClear();
      setEnv(vars);
      await useEverything();
      return { labels, timeouts: timeout.mock.calls.map(([ms]) => ms) };
    };
    const one = await measure(withSupabase());
    expect(one).toEqual({
      labels: ['GET rest:psychologists?select=id&slug=eq.x', 'POST rest:rpc/lock_slot', 'POST storage:object/task-files/a/b.txt', 'POST storage:object/sign/task-files/a/b.txt', 'GET auth:user'],
      timeouts: [20000, 20000, 120000, 120000, 20000],
    });
    expect(await measure({ ...allOwn(), DATABASE_API_URL: `${servers.database.url}/pg`, STORAGE_URL: `${servers.storage.url}/files/` })).toEqual(one);
  });

  it('the public voice-intro link and its check use the storage address', () => {
    setEnv(allOwn());
    const { url } = require('../utils/storage').publicUrl('therapist-voice', 'a.mp3');
    expect(url).toBe(`${servers.storage.url}/storage/v1/object/public/therapist-voice/a.mp3`);
    const { voiceIntroUrlInput } = require('../utils/voiceIntro');
    expect(voiceIntroUrlInput(url)).toEqual({ value: '/api/images/therapist-voice/a.mp3' });
    expect(voiceIntroUrlInput(url.replace(servers.storage.url, servers.database.url)).error).toBeTruthy();
  });

  describe('a missing key or a wrong address', () => {
    it.each([['database', 'DATABASE_API_KEY'], ['storage', 'STORAGE_KEY'], ['auth', 'AUTH_KEY']])('%s: names %s, and never sends the Supabase key there', (part, key) => {
      const vars = { ...withSupabase(), ...own[part](), [key]: ' ' };
      expect(check(vars)).toEqual([{ name: key, problem: expect.stringMatching(/^required with [A-Z_]+_URL, not set$/) }]);
      const named = { database: 'database', storage: 'files', auth: 'auth' }[part];
      expect(require('../config/env').serviceAddresses(vars)[named]).toEqual({ own: true, url: servers[part].url, key: undefined });
      setEnv(vars);
      expect(() => require('../config/supabase')).toThrow(new RegExp(`${key} \\(required with`));
      Object.keys(servers).forEach((n) => expect(lines(n)).toEqual([]));
    });

    it('the SUPABASE_* settings are required unless all three have their own address', () => {
      expect(check({ ...NO_SUPABASE, ...own.database(), ...own.storage() }).map((p) => p.name))
        .toEqual(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']);
      expect(check(allOwn())).toEqual([]);
    });

    it.each([
      ['DATABASE_API_URL', 'postgrest:3000', /must start with http/],
      ['DATABASE_API_URL', 'nonsense', /not a URL/],
      ['DATABASE_API_URL', 'http://user:hidden-word@127.0.0.1:3000', /no user, password/],
      ['DATABASE_API_URL', 'http://127.0.0.1:3000/?hidden-word=1', /no user, password/],
      ['STORAGE_URL', 'http://127.0.0.1:3000/storage/v1/', /leave \/storage\/v1 off/],
      ['AUTH_URL', 'http://127.0.0.1:3000/auth/v1', /leave \/auth\/v1 off/],
    ])('%s = %s is refused, without its value', (name, value, problem) => {
      const vars = { ...allOwn(), [name]: value };
      const found = check(vars);
      expect(found).toEqual([{ name, problem: expect.stringMatching(problem) }]);
      expect(JSON.stringify(found)).not.toMatch(/hidden-word|nonsense|postgrest/);
      setEnv(vars);
      expect(() => require('../config/supabase')).toThrow(problem);
    });
  });
});
