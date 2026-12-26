/**
 * Parallel AWS story 8.3, criteria 2 to 4: the rules of scripts/wix-backup/new-load.js that need no
 * database, and the addresses koott-b answers with for rows the old system wrote. The load itself, on a
 * real Postgres with production's shapes: deploy/local-aws/contentLoadFlow.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => ({ supabaseAdmin: null }));

const express = require('express');
const http = require('http');
const { run, copyState, leftovers, snapshot, differences, codeOf, ownCopies, inPlaceOf, sharedColumns, NOT_SHOWN } = require('../scripts/wix-backup/new-load');
const { plan } = require('../scripts/wix-backup/load');
const { PICTURES, stateOf, faultsOf, placesIn } = require('../scripts/wix-backup/library');
const { APPROVAL } = require('../scripts/wix-backup/target');
const { PRODUCTION_REFS } = require('../scripts/wix-backup/load');
const { matchProfiles } = require('../scripts/live-therapists/match');
const { withOwnAddresses, answersWithOwnAddresses } = require('../utils/imageUrlConverter');

const SUPA = 'https://abcdefghijklmnopqrst.supabase.co/storage/v1/object';

describe('tell: the API forgets first, then the site reads again', () => {
  const HOOK = { url: 'http://api.test/made-up-path', secret: 'made-up-word' };
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });
  const go = async ({ rows = [HOOK], api = async () => ({ ok: true, status: 202 }), site = async () => ({ status: 200 }), front = '' } = {}) => {
    process.env.API_FRONT = front;
    const order = []; const said = [];
    global.fetch = jest.fn(async (...a) => { order.push('api'); return api(...a); });
    class Client { on() {} async connect() {} async end() {} async query() { if (rows instanceof Error) throw rows; return { rows }; } }
    const code = await run({ argv: ['tell', '--target', 'local'], env: { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:55998/postgres' }, out: (l) => said.push(l), Client, storage: {}, refresh: () => { order.push('site'); return site(); } });
    delete process.env.API_FRONT;
    return { code, order, text: said.join('\n') };
  };
  it('both, in this order', async () => {
    const { code, order } = await go();
    expect([code, order]).toEqual([0, ['api', 'site']]);
    expect(fetch.mock.calls[0]).toEqual([HOOK.url, expect.objectContaining({ method: 'POST', redirect: 'manual', headers: expect.objectContaining({ 'x-webhook-secret': HOOK.secret }) })]);
  });
  it.each([
    ['no address in the database', { rows: [] }, [], /the API was not told .*run scripts\/setListingWebhook\.js/s],
    ['the database does not answer', { rows: new Error(HOOK.secret) }, [], /the API was not told/],
    ['the API refuses', { api: async () => ({ ok: false, status: 401 }) }, ['api'], /the API was not told \(status 401\).*run scripts\/setListingWebhook\.js/s],
    ['the API does not answer', { api: async () => { throw new Error(`${HOOK.url} ${HOOK.secret}`); } }, ['api'], /the API was not told \(unreachable\).*start the API again/s],
    ['nobody knows CloudFront\'s name of the API', { front: 'api.site.example' }, [], /the API was not told \(not sent, .*API_FRONT.*start this as a one-off task with the version that the last release made/s],
    ['the site refuses', { site: async () => ({ status: 401 }) }, ['api', 'site'], /the site was not told \(status 401\)/],
    ['the site is not set', { site: async () => ({ skipped: true, reason: 'unset' }) }, ['api', 'site'], /the site was not told \(unset\)/],
    ['nobody knows CloudFront\'s name', { site: async () => ({ skipped: true, reason: require('../utils/revalidate').NO_FRONT }) }, ['api', 'site'], /the site was not told \(not sent, .*SITE_FRONT.*start this as a one-off task with the version that the last release made/s],
    ['telling the site throws', { site: () => { throw new Error(HOOK.secret); } }, ['api', 'site'], /the site was not told \(no answer\)/],
  ])('%s: said, with exit code 2, and nothing given away', async (_, given, order, says) => {
    const done = await go(given);
    expect([done.code, done.order]).toEqual([2, order]);
    expect(done.text).toMatch(says);
    expect(done.text).not.toMatch(/made-up|nothing written/);
  });
});

it('a change that JavaScript would round away is a change', async () => {
  const client = (content) => ({ query: async () => ({ rows: [{ id: 'e1', row: `{"id": "e1", "title": "Same", "content": ${content}}` }] }) });
  const between = async (a, b) => differences(await snapshot(client(a), ['event_pages']), await snapshot(client(b), ['event_pages']));
  expect(await between('{"n": 12345678901234567890}', '{"n": 12345678901234567890}')).toEqual([]);
  expect(await between('{"n": 12345678901234567890}', '{"n": 12345678901234567891}')).toHaveLength(1);
  expect(await between('{"price": 1.50}', '{"price": 1.5}')).toHaveLength(1);
});

describe('before the first connection', () => {
  const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:55998/postgres' };
  const PRODUCTION = { KOOTT_ENV: 'production', NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@db.example.test/koott' };
  const Client = jest.fn(() => { throw new Error('connected'); });
  const go = async (argv, env) => { const said = []; Client.mockClear(); const code = await run({ argv, env, out: (l) => said.push(l), Client, storage: {} }).catch((e) => e.message); return { code, text: said.join('\n'), connected: Client.mock.calls.length }; };

  it.each([
    ['no word', [], LOCAL, /Say report, write, undo or tell/],
    ['no target', ['report'], LOCAL, /Name the target/],
    ['a target the settings do not name', ['write', '--target', 'staging', '--code', 'x'], LOCAL, /KOOTT_ENV is local/],
    ['local, but the database is elsewhere', ['report', '--target', 'local'], { ...LOCAL, DATABASE_URL: PRODUCTION.DATABASE_URL }, /not on this machine/],
    ['no database', ['report', '--target', 'local'], { KOOTT_ENV: 'local' }, /DATABASE_URL is not set/],
    ['the new production without its word', ['write', '--target', 'production', '--code', 'x'], PRODUCTION, /needs --approve/],
    ['undo there without it', ['undo', '--target', 'production'], PRODUCTION, /needs --approve/],
    ['write without a code', ['write', '--target', 'local'], LOCAL, /needs --code/],
    ['an argument nobody knows', ['write', '--target', 'local', '--yes', 'x'], LOCAL, /unknown argument --yes/],
    ...PRODUCTION_REFS.flatMap((ref) => [
      ['the old production in the address', ['write', '--target', 'production', '--approve', APPROVAL, '--code', 'x'], { ...PRODUCTION, DATABASE_URL: `postgresql://postgres.${ref}:p@pooler.example.test/postgres` }, /production Supabase project/],
      ['the old production in another setting', ['write', '--target', 'production', '--approve', APPROVAL, '--code', 'x'], { ...PRODUCTION, SUPABASE_URL: `https://${ref}.supabase.co` }, /production Supabase project/],
    ]),
  ])('%s: refused', async (_, argv, env, why) => {
    const r = await go(argv, env);
    expect(r).toMatchObject({ code: 1, connected: 0 });
    expect(r.text).toMatch(why);
  });
  it('and with all of it right it connects', async () => {
    expect((await go(['report', '--target', 'local'], LOCAL)).connected).toBe(1);
    expect((await go(['write', '--target', 'production', '--approve', APPROVAL, '--code', 'x'], PRODUCTION)).connected).toBe(1);
  });
});

it('the state of the copy is read from Postgres', async () => {
  const state = (rows) => copyState({ query: async () => ({ rows }) });
  expect(await state([])).toBe('none');
  expect(await state([{ on: false, working: false }])).toBe('stopped');
  expect(await state([{ on: true, working: false }])).toBe('running');
  expect(await state([{ on: false, working: true }])).toBe('running'); // told to stop, not done yet
});

describe('the rows of the plan with our own copies', () => {
  const src = (n) => `https://static.wixstatic.com/media/${n}~mv2.jpg/v1/fill/w_980/${n}~mv2.jpg`;
  const image = (n) => ({ type: 'image', uri: `${n}~mv2.jpg`, src: src(n), file: `${n}-w980.jpg`, width: 1, height: 1, alt: '' });
  const bundle = {
    members: [{ url: '/m', slug: 'm', name: 'Ann', avatar: image('avatar') }], categories: [{ url: '/c', slug: 'c', label: 'C', cover: image('cat') }],
    posts: [{ url: '/post/p', slug: 'p', title: 'P', cover: image('cover'), blocks: [image('one'), { type: 'list', items: [{ text: 'x', html: 'x', blocks: [image('two')] }] }] }, { url: '/post/q', slug: 'q', title: 'Q', blocks: [] }],
    events: [{ url: '/e', slug: 'e', title: 'E', image: image('event'), blocks: [image('three')] }],
    jobs: [{ url: '/j', slug: 'j', title: 'J', sections: [{ heading: 'H', blocks: [image('four')] }] }],
  };
  const all = ['avatar', 'cat', 'cover', 'one', 'two', 'event', 'three', 'four'];
  const list = Object.fromEntries(all.map((n) => [`${n}~mv2.jpg`, { path: `/own/${n}` }]));

  it('name our copy everywhere and Wix nowhere', () => {
    const copy = ownCopies(list);
    const text = JSON.stringify(plan(bundle, copy.of));
    expect(text).not.toMatch(/wixstatic|blog-images/);
    expect([...copy.used].sort()).toEqual(all.map((n) => `/own/${n}`).sort());
    expect(copy.missing.size).toBe(0);
    expect(plan(bundle, copy.of).posts[1].featured_image_url).toBeNull();
  });
  it('a picture the list lacks is named', () => {
    const copy = ownCopies({ ...list, 'two~mv2.jpg': undefined });
    plan(bundle, copy.of);
    expect([...copy.missing]).toEqual(['two~mv2.jpg']);
  });
  it('where a picture of Wix\'s library was, nothing or our own replacement, in the same place', () => {
    const name = '11062b_a~mv2.jpg';
    const theirs = { ...image('x'), uri: name, src: `https://static.wixstatic.com/media/${name}/v1/x.jpg`, file: '11062b_a-mv2-w980.jpg', alt: 'theirs' };
    const [p] = bundle.posts;
    const given = { ...bundle, posts: [{ ...p, cover: theirs, blocks: [image('one'), theirs, image('two')] }] };
    const post = (library, lists) => { const copy = ownCopies(lists, library); const [row] = plan(given, copy.of, inPlaceOf(lists, library)).posts; expect(JSON.stringify(row)).not.toMatch(/11062b|wixstatic/); return { row, missing: [...copy.missing] }; };
    for (const library of [{}, { [name]: { by: null } }, { [name]: { by: null, leaveOut: 'the user' } }]) {
      const { row, missing } = post(library, { ...list, [name]: { replace: true } });
      expect([row.featured_image_url, row.content_images, missing]).toEqual([null, ['/own/one', '/own/two'], []]);
    }
    const replaced = { [name]: { by: 'tea.jpg', alt: 'Tea' } };
    const { row } = post(replaced, { ...list, [name]: { path: '/own/tea', width: 7, height: 5 } });
    expect([row.featured_image_url, row.content_images]).toEqual(['/own/tea', ['/own/one', '/own/tea', '/own/two']]);
    expect(row.structured_content[1]).toEqual({ type: 'image', uri: 'tea.jpg', file: 'tea.jpg', src: '/own/tea', alt: 'Tea', width: 7, height: 5 });
    expect(post(replaced, { ...list, [name]: { replace: true } }).missing).toEqual([name]); // named, but not fetched into the list yet
  });
  it('the list in git names every one that the backup has, and has no fault', () => {
    expect(faultsOf()).toEqual([]);
    // and the list of our own files has each replacement; else a load stops
    const files = require('../data/wix-files.json');
    expect(Object.entries(PICTURES).filter(([name, { by }]) => by && !(files[by]?.path && files[name]?.path === files[by].path))).toEqual([]);
    const dir = require('path').join(__dirname, '..', 'data', 'wix-backup-2026-12-10');
    const places = placesIn(require('../scripts/wix-backup/load').readBundle(dir));
    expect([...places.keys()].sort()).toEqual(Object.keys(PICTURES).sort());
    expect(new Set([...places.values()].flat()).size).toBe(7);
    expect(stateOf('11062b_new~mv2.jpg')).toBe('open');
    expect(faultsOf({ x: { by: '../x.jpg', alt: '' }, y: { by: 'y.jpg' }, z: { by: 'z.jpg', alt: '', leaveOut: 'the user' }, w: { by: '11062b_1.jpg', alt: '' } })).toHaveLength(4);
  });
  it('the older loader keeps its own copies', () => {
    expect(plan(bundle).posts[0].structured_content[0]).toMatchObject({ src: '/api/images/blog-images/wix-backup/one-w980.jpg', source_url: src('one') });
  });
});

it('therapists of one name, or two names that begin the same, are listed and not guessed', () => {
  const row = (id, last_name) => ({ id, first_name: 'Made', last_name, email: `${id}@example.invalid` });
  expect(matchProfiles([{ slug: 'x', name: 'Made Up' }], [row('1', 'Up'), row('2', 'up')])[0]).toMatchObject({ row: null, several: [{ id: '1' }, { id: '2' }] });
  expect(matchProfiles([{ slug: 'x', name: 'Made Up' }], [row('1', 'Upper'), row('2', 'Upton')])[0]).toMatchObject({ row: null, several: [{ id: '1' }, { id: '2' }] });
  expect(matchProfiles([{ slug: 'x', name: 'Made Up' }], [row('1', 'Up'), row('2', 'Upton')])[0]).toMatchObject({ row: { id: '1' }, how: 'name' });
});

it('the code of a report changes with the work, and not with new ids and times', () => {
  const at = (id, row) => new Map([[id, { id, ...row }]]);
  const changes = (id, title, time) => differences({ t: new Map([['1', { id: '1', a: 1 }]]) }, { t: new Map([['1', { id: '1', a: 2 }], ...at(id, { title, updated_at: time })]) });
  const code = (...args) => codeOf(['local'], changes(...args));
  expect(code('8', 'x', 'now')).toBe(code('9', 'x', 'later'));
  expect(code('8', 'y', 'now')).not.toBe(code('8', 'x', 'now'));
  expect(codeOf(['staging'], changes('8', 'x', 'now'))).not.toBe(code('8', 'x', 'now'));
  expect(changes('8', 'x', 'now')).toEqual([
    { table: 't', id: '1', how: 'changed', was: { a: 1 }, is: { a: 2 } }, { table: 't', id: '8', how: 'added', was: null, is: { id: '8', title: 'x', updated_at: 'now' } },
  ]);
  expect(differences({ t: at('1', {}) }, { t: new Map() })).toMatchObject([{ how: 'removed', id: '1' }]);
});

it('what the load writes in the two tables the old system has too (for story 2.3)', () => {
  expect(sharedColumns()).toEqual({
    event_pages: ['content', 'is_published', 'slug', 'title', 'updated_at'],
    psychologists: ['area_of_expertise', 'cover_image_url', 'description', 'designation', 'email', 'experience_years', 'first_name', 'last_name', 'profile_picture_url', 'updated_at'],
  });
});

describe('rows that still name Wix or Supabase', () => {
  const look = async (cells) => {
    const tables = [...new Set(cells.map((c) => c.table))];
    const client = { query: async (sql) => (/information_schema/.test(sql) ? { rows: tables.map((table) => ({ table, columns: ['x'] })) } : { rows: cells.filter((c) => sql.includes(`"${c.table}"`)) }) };
    return leftovers(client);
  };
  it('turned by koott-b, a record no page shows, or an error that tells no file name', async () => {
    const found = await look([
      { table: 'a', column: 'x', row: '1', text: `${SUPA}/public/profile-pictures/a%20b.webp` },
      { table: 'b', column: 'x', row: '2', text: `{"photo": "${SUPA}/public/blog-images/a.webp", "other": "https://static.wixstatic.com/media/a~mv2.png"}` },
      { table: 'c', column: 'x', row: '3', text: `${SUPA}/sign/receipts/some-name.pdf?token=1` },
      { table: 'c', column: 'x', row: '4', text: `${SUPA}/public/manual-bookings/some-name.png` },
      { table: 'd', column: 'x', row: '6', text: '/api/images/blog-images/wix-backup/11062b_a-mv2-w980.jpg' },
      { table: 'sessions', column: 'wix_payload', row: '5', text: '{"image": "wix:image://v1/a~mv2.png/x.png"}' },
    ]);
    expect(found.map(({ at, how, count, rows, kinds }) => [at, how, count, rows, [...kinds]])).toEqual([
      ['a.x', 'turned', 1, ['1'], []], ['b.x', 'error', 1, ['2'], ['Wix']], ['c.x', 'error', 1, ['3'], ['sign receipts']], ['c.x', 'turned', 1, ['4'], []],
      ['d.x', 'error', 1, ['6'], ['a picture of Wix\'s own library']],
      ['sessions.wix_payload', 'not shown', 1, ['5'], ['Wix']],
    ]);
    expect(NOT_SHOWN).toContain('sessions.wix_payload');
  });
});

describe('koott-b answers with the site\'s own address', () => {
  it.each([
    ['a public picture', `${SUPA}/public/profile-pictures/a%20b.webp`, '/api/images/profile-pictures/a%20b.webp'],
    ['one within a text', `<img src="${SUPA}/public/blog-images/x y.png">`, '<img src="/api/images/blog-images/x y.png">'],
    ['a payment proof, behind the login', `${SUPA}/public/manual-bookings/a.png`, '/api/files/manual-bookings/a.png'],
    ['a signed link stays', `${SUPA}/sign/session-attachments/a.pdf?token=1`, `${SUPA}/sign/session-attachments/a.pdf?token=1`],
    ['another folder stays', `${SUPA}/public/staff-documents/a.pdf`, `${SUPA}/public/staff-documents/a.pdf`],
    ['another host stays', 'https://elsewhere.test/storage/v1/object/public/blog-images/a.png', 'https://elsewhere.test/storage/v1/object/public/blog-images/a.png'],
  ])('%s', (_, stored, answered) => expect(withOwnAddresses(stored)).toBe(answered));

  it('in every JSON answer, and leaves other answers alone', async () => {
    const app = express().use(answersWithOwnAddresses);
    app.get('/json', (req, res) => res.json({ rows: [{ cover_image_url: `${SUPA}/public/profile-pictures/a.webp` }, { cover_image_url: null }] }));
    app.get('/bytes', (req, res) => res.type('image/png').send(Buffer.from(`${SUPA}/public/blog-images/a.png`)));
    const server = http.createServer(app);
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const ask = (at) => fetch(`http://127.0.0.1:${server.address().port}${at}`, { signal: AbortSignal.timeout(5000) });
      expect(await (await ask('/json')).json()).toEqual({ rows: [{ cover_image_url: '/api/images/profile-pictures/a.webp' }, { cover_image_url: null }] });
      expect(await (await ask('/bytes')).text()).toBe(`${SUPA}/public/blog-images/a.png`);
    } finally { server.closeAllConnections(); await new Promise((r) => { server.close(r); }); }
  });
  it('the server has it before its routes', () => {
    const text = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    expect(text.indexOf('answersWithOwnAddresses')).toBeGreaterThan(0);
    expect(text.indexOf('answersWithOwnAddresses')).toBeLessThan(text.indexOf("app.use('/api/images'"));
  });
});
