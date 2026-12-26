/**
 * scripts/release-task.js (story 9.2): `shown`, the strict look on the night of the switch, against two small
 * servers; and `opened`, whether a database says that the site was never opened, against made-up answers. A real
 * database is asked in deploy/local-aws/onceProof.js and firstReleaseProof.js.
 */
const http = require('http');
const mockEnv = { koottEnv: () => mockEnv.KOOTT_ENV };
jest.mock('../config/env', () => mockEnv);
jest.mock('../scripts/database-copy/writes', () => ({ gate: async () => ({ off: mockGate }) }));
let mockGate = [];
const { shown, openedIn, openedSays, main, OPENED_SAYS, HOLDS_NO } = require('../scripts/release-task');

const listen = (name, answer) => new Promise((resolve) => {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const [status, text] = answer(req.url) || [404, ''];
    res.writeHead(status, status === 308 ? { location: '/elsewhere' } : {}).end(text);
  }).listen(0, '127.0.0.1', () => resolve({ asked, at: `http://${name}.koott.localhost:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) }));
});
const HEALTH = [200, '{"status":"ok","commit":"abc1234"}'];
const list = (key, ...slugs) => [200, JSON.stringify({ data: { [key]: slugs.map((slug) => ({ slug })) } })];
const EMPTY_MAP = [200, '<?xml version="1.0"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>'];

describe('shown', () => {
  let site; let api; let pages; let lists;
  beforeEach(async () => {
    pages = { '/health': HEALTH, '/': [200, '<a href="/service-page/asha">'], '/sitemap.xml': [200, '<urlset><url><loc>https://x/post/sleep</loc></url></urlset>'], '/blog': [200, '<a href="/post/sleep">'] };
    lists = { '/health': HEALTH, '/api/public/psychologists': list('psychologists', 'asha'), '/api/blogs?limit=50': list('blogs', 'sleep') };
    site = await listen('www', (url) => pages[url]);
    api = await listen('api', (url) => lists[url]);
    mockEnv.SITE_ADDRESSES = `main ${site.at} ${api.at} koott.localhost, portal http://portal.localhost http://api.portal.localhost portal.localhost`;
  });
  afterEach(async () => { await site.close(); await api.close(); });
  const look = () => shown({ limitMs: 0 });
  // Names under .localhost lead nowhere on some machines.
  const real = global.fetch;
  beforeAll(() => { global.fetch = (url, options) => real(url.replace(/\/\/(www|api)\.koott\.localhost:/, '//127.0.0.1:'), options); });
  afterAll(() => { global.fetch = real; });

  it('both are there: 0, and it only reads', async () => {
    expect(await look()).toEqual({ code: 0, said: 'The site shows therapists and posts.' });
    expect([...site.asked, ...api.asked].filter((x) => !x.startsWith('GET '))).toEqual([]);
  });
  it('a site that search engines may not list yet: the blog page has to show the posts', async () => {
    pages['/sitemap.xml'] = EMPTY_MAP;
    expect((await look()).code).toBe(0);
    pages['/blog'] = [200, 'nothing'];
    expect(await look()).toEqual({ code: 1, said: 'MISSING: the blog page lists no post.' });
  });
  it.each([
    ['the home page', () => { pages['/'] = [200, 'nothing']; }, 'MISSING: the home page lists no therapist.'],
    ['a sitemap of a listed site', () => { pages['/sitemap.xml'] = [200, '<urlset><url><loc>https://x/</loc></url></urlset>']; }, 'MISSING: the sitemap lists no post.'],
    ['both lists of the API', () => { lists['/api/public/psychologists'] = list('psychologists'); lists['/api/blogs?limit=50'] = list('blogs'); }, 'MISSING: the API lists no therapist.\nMISSING: the API lists no post.'],
  ])('something is missing: 1, and it names it: %s', async (_, make, said) => { make(); expect(await look()).toEqual({ code: 1, said }); });
  it.each([
    ['the API answers an error', () => { lists['/api/public/psychologists'] = [500, '{}']; }, /the API's list of therapists could not be read \(it answered 500\)/],
    ['the list is none', () => { lists['/api/blogs?limit=50'] = [200, '{"data":{}}']; }, /the API's list of posts could not be read/],
    ['the page answers an error', () => { pages['/'] = [503, '/service-page/asha']; }, /the home page could not be read \(it answered 503\)/],
    ['the sitemap answers an error', () => { pages['/sitemap.xml'] = [500, '']; }, /the sitemap could not be read/],
    // Wix has the same links on its home page and in its sitemap.
    ['the old site still answers there', () => { pages['/health'] = [404, '<html>']; }, /the site: its address does not lead to the new one/],
    ['it leads somewhere else', () => { pages['/health'] = [308, '']; }, /the site: its address does not lead to the new one/],
    ['the API is down', async () => { await api.close(); }, /the API: its address does not lead to the new one, or that is not healthy/],
    ['no address is set', () => { mockEnv.SITE_ADDRESSES = undefined; }, /^COULD NOT LOOK: the settings do not say/],
    ['a wrong list of addresses', () => { mockEnv.SITE_ADDRESSES = 'main x'; }, /^COULD NOT LOOK: the settings do not say/],
  ])('it could not look: 2, never good: %s', async (_, make, said) => {
    await make();
    expect(await look()).toEqual({ code: 2, said: expect.stringMatching(said) });
  });
  it('it asks the main site and its API, not the portal', async () => {
    mockEnv.SITE_ADDRESSES = 'main https://www.site.example https://api.site.example site.example, portal https://portal.example https://api.portal.example portal.example';
    const before = global.fetch; const asked = [];
    global.fetch = async (url) => { asked.push(new URL(url).origin); throw new Error('away'); };
    try { expect((await look()).code).toBe(2); } finally { global.fetch = before; }
    expect(asked).toEqual(['https://www.site.example', 'https://api.site.example']);
  });
  it('asks again for a while: a page is drawn anew after somebody asked for it', async () => {
    pages['/'] = [200, 'old'];
    setTimeout(() => { pages['/'] = [200, '/service-page/asha']; }, 60);
    expect((await shown({ limitMs: 5000, pauseMs: 30 })).code).toBe(0);
  });
});

describe('opened', () => {
  const DAY = (d) => new Date(Date.UTC(2027, 0, d));
  const database = ({ handover = true, upgraded = true, row = null, notes = {}, used = false, empty = [] } = {}) => ({
    query: async (sql) => ({ rows: /as handover/.test(sql) ? [{ handover, upgraded }]
      : /to_regclass/.test(sql) ? [{ yes: true }]
        : /from public\.old_system_handover/.test(sql) ? (row ? [{ at: row }] : [])
          : /copy_notes/.test(sql) ? Object.entries(notes).map(([what, at]) => ({ what, at, details: {} }))
            : /as yes/.test(sql) ? [{ yes: !empty.some((t) => sql.includes(`public.${t} `)) }] : [{ used }] }),
  });
  it.each([
    ['before the copy: no row anywhere', {}, ['clients'], 'never'],
    ['the copy runs or was stopped: people are there, and nobody else may write', { used: true, notes: { stopped: DAY(1) } }, [], 'never'],
    ['copy.js open ran', { row: DAY(1) }, ['clients'], 'opened'],
    ['opened, and closed for a while', { row: DAY(1) }, [], 'opened'],
    ['the row went with a return, without a marked feed', { notes: { stopped: DAY(1), was_opened: DAY(2) } }, [], 'returned'],
    ['a return with a marked feed: the row stays', { row: DAY(1), notes: { returned: DAY(2) } }, [], 'returned'],
    ['Koott stays on the new system, and only the feed ended', { row: DAY(1), notes: { returned: DAY(2) } }, ['clients'], 'opened'],
    ['some tables take writes after a return', { notes: { was_opened: DAY(2) } }, ['clients'], 'opened'],
    ['opened again after a return', { row: DAY(3), notes: { was_opened: DAY(2) } }, ['clients'], 'opened'],
    ['opened again after a return, and closed for a while', { row: DAY(3), notes: { was_opened: DAY(2) } }, [], 'opened'],
    ['people are there, and the tables are open: opened in another way', { used: true }, ['clients'], 'unknown'],
    ['no table of the opening', { handover: false }, ['clients'], 'unknown'],
    ['not made from production\'s structure', { upgraded: false }, ['clients'], 'unknown'],
    ['the copy\'s notes were dropped after an opening', { upgraded: false, row: DAY(1) }, ['clients'], 'opened'],
  ])('%s', async (_, is, off, says) => { mockGate = off; expect(await openedIn(database(is))).toBe(says); });

  const client = (query) => { let asked = 0; class Client { on() {} async connect() { asked += 1; } async end() {} async query(...a) { return query(...a); } } return { Client, asked: () => asked }; };
  it.each([[[], []], [['psychologists'], ['therapists']], [['blogs'], ['posts']], [['psychologists', 'blogs'], ['therapists', 'posts']]])('without rows in %j it says so', async (empty, lists) => {
    Object.assign(mockEnv, { KOOTT_ENV: 'production', DATABASE_URL: 'postgresql://x' }); mockGate = ['clients'];
    expect(await openedSays(client(database({ empty }).query))).toEqual({ is: 'never', said: [OPENED_SAYS.never, ...lists.map((l) => HOLDS_NO[l])].join('\n') });
  });
  it('outside production, and when the database does not answer, it is not known', async () => {
    const away = client(async () => { throw new Error('away'); });
    const unknown = { is: 'unknown', said: OPENED_SAYS.unknown };
    Object.assign(mockEnv, { KOOTT_ENV: 'staging', DATABASE_URL: 'postgresql://x' });
    expect([await openedSays(away), away.asked()]).toEqual([unknown, 0]);
    mockEnv.KOOTT_ENV = 'production';
    expect([await openedSays(away), away.asked()]).toEqual([unknown, 1]);
  });
});

it.each([['shown', 2, /^COULD NOT LOOK: something unexpected happened \(TypeError\)\.$/], ['opened', 1, /^something unexpected happened/]])('%s that breaks ends with %s, and gives nothing away', async (what, code, said) => {
  const lines = []; const { log } = console; const before = [process.exitCode, Object.getOwnPropertyDescriptor(mockEnv, 'SITE_ADDRESSES'), mockEnv.koottEnv];
  console.log = (l) => lines.push(l);
  const breaks = () => { throw new TypeError('made-up-secret'); };
  mockEnv.SITE_ADDRESSES = 'main http://www.koott.localhost:1 http://api.koott.localhost:1 koott.localhost, portal http://portal.localhost http://api.portal.localhost portal.localhost';
  mockEnv.koottEnv = breaks;
  const now = jest.spyOn(Date, 'now').mockImplementation(breaks);
  try { await main([what]); expect([process.exitCode, lines]).toEqual([code, [expect.stringMatching(said)]]); } finally {
    now.mockRestore(); console.log = log; process.exitCode = before[0]; mockEnv.koottEnv = before[2];
    if (before[1]) Object.defineProperty(mockEnv, 'SITE_ADDRESSES', before[1]); else delete mockEnv.SITE_ADDRESSES;
  }
});
