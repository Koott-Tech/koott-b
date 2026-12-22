/**
 * Story 8.2, criterion 4 (parallel AWS): scripts/wix-backup/refresh.js brings the koott.in backup
 * up to date for a list of pages. The command itself is started, on a small made-up backup, with
 * the live site answered from this machine (support/liveSiteStandIn.cjs): nothing reaches koott.in.
 */
jest.setTimeout(60000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { targetsFrom, categoriesOfPost } = require('../scripts/wix-backup/refresh');

const ROOT = path.join(__dirname, '..');
const SITE = 'https://www.koott.in';
const PICTURES = 'https://static.wixstatic.com/media';

// ── pages as koott.in serves them, cut to what the parsers read ─────────────────────
const page = (title, inner, ld) => `<!DOCTYPE html><html><head><title>${title}</title><meta name="description" content="About ${title}"/>
${ld ? `<script type="application/ld+json">${JSON.stringify(ld)}</script>` : ''}</head><body>${inner}</body></html>\n`;
const warm = (apps) => `<script type="application/json" id="wix-warmup-data">${JSON.stringify({ appsWarmupData: apps })}</script>`;

const post = (slug, { title = `Post ${slug}`, text = 'Words.', cats = ['adhd'], author = 'asha1', cover = `cover_${slug}~mv2.jpg`, noise = '' } = {}) => page(title, `
${noise}<h1>${title}</h1><section data-hook="post-description"><div><p data-x="1">${text}</p></div></section>
<ul aria-label="Post categories">${cats.map((c) => `<li><a href="${SITE}/blog/categories/${c}">${c.toUpperCase()}</a></li>`).join('')}</ul>`, {
  '@type': 'BlogPosting', headline: title, datePublished: '2026-12-01T00:00:00Z', dateModified: '2026-12-02T00:00:00Z',
  author: { name: 'Asha', url: `${SITE}/members-area/${author}/profile` }, image: { url: `${PICTURES}/${cover}`, width: 800, height: 400 },
});
const member = (slug, name = 'Asha') => page(name, `<h1>${name}</h1>${warm({ '14ce28f7-7eb0-3745-22f8-074b0e2401fb': { initialData: { viewedMember: { uid: `id-${slug}`, name, picture: `${PICTURES}/face_${slug}~mv2.png` } } } })}`);
const category = (slug, posts, count = posts.length) => page(slug, warm({
  '14bcded7-0066-7c35-14d7-466cb3f09103': {
    'feed-page-x': JSON.stringify({ feedResponse: { postFeedPage: {
      categories: [{ id: `id-${slug}`, slug, label: slug.toUpperCase(), postCount: count, displayPosition: 1 }],
      posts: { posts: posts.map((s) => ({ slug: s, title: s, categoryIds: [`id-${slug}`] })) },
    } } }),
  },
}));
const event = (slug) => page(slug, warm({
  '140603ad-af8d-84a5-2c80-a0f60cb47351': { EventsPageInitialState: { event: { event: {
    id: `id-${slug}`, slug, title: slug, scheduling: { config: { startDate: '2027-01-05T10:00:00Z' } }, mainImage: { id: `poster_${slug}~mv2.jpg`, width: 1000, height: 500 },
  } } } },
}));
const job = (slug) => page(slug, `<div id="SITE_PAGES"><h1>${slug}</h1><h2>About the Role</h2><p>Work with us.</p></div><div id="SITE_FOOTER"></div>`);
const therapist = (name, { text = 'I am a psychologist.', photo = 'photo_new~mv2.jpg' } = {}) => page(name, `<h1 data-hook="title-and-tagline-title">${name}</h1>`, {
  '@type': 'Service', name, description: text, image: [{ contentUrl: `${PICTURES}/${photo}/v1/fill/x.jpg`, width: 540, height: 625 }], offers: { lowPrice: 999, priceCurrency: 'INR' },
});

const LISTED = ['/post/new', '/members-area/ravi2/profile', '/blog/categories/adhd', '/event-details/talk', '/jobs/writer', '/service-page/madhuri'];
const site = (more = {}) => {
  const pages = {
    '/post/new': post('new'), '/post/old': post('old'), '/members-area/asha1/profile': member('asha1'), '/members-area/ravi2/profile': member('ravi2', 'Ravi'),
    '/blog/categories/adhd': category('adhd', ['new', 'old', 'a'], 4), '/blog/categories/adhd/page/2': category('adhd', ['b'], 4),
    '/event-details/talk': event('talk'), '/jobs/writer': job('writer'), '/service-page/madhuri': therapist('Madhuri'), ...more,
  };
  return Object.fromEntries(Object.entries(pages).map(([p, a]) => [`${SITE}${p}`, typeof a === 'string' ? { body: a } : a]));
};

// ── the made-up backup, and the command ─────────────────────────────────────────────
let dir;
const file = (...p) => path.join(dir, ...p);
const readJson = (...p) => JSON.parse(fs.readFileSync(file(...p), 'utf8'));
const save = (name, data) => fs.writeFileSync(file(name), `${JSON.stringify(data, null, 2)}\n`);
const bundleFile = (kind, items) => ({ kind, captured_on: '2026-12-10', count: items.length, items });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-refresh-'));
  ['backup/images', 'site'].forEach((d) => fs.mkdirSync(file(d), { recursive: true }));
  save('backup/posts.json', bundleFile('post', []));
  save('backup/categories.json', bundleFile('category', []));
  save('backup/members.json', bundleFile('member', []));
  save('backup/events.json', bundleFile('event', []));
  save('backup/jobs.json', bundleFile('job', []));
  save('backup/images.json', { captured_on: '2026-12-10', count: 0, bytes: 0, items: [] });
  save('backup/summary.json', { captured_on: '2026-12-10' });
  save('therapists.json', { source: 'x', captured_on: '2026-12-09', skipped: ['koottukaari'], count: 0, therapists: [] });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(list, answers, { on = '2026-12-22', env = {} } = {}) {
  // Every picture the pages name is there, unless the test says otherwise.
  const all = { ...answers };
  const text = JSON.stringify(all);
  [...text.matchAll(/((?:cover|face|poster|photo)_[a-z0-9]+~mv2\.(?:jpg|png))/g)].forEach(([id]) => {
    [[800, 400], [300, 300], [1000, 500], [540, 625], [1080, 540]].forEach(([w, h]) => {
      const u = `${PICTURES}/${id}/v1/fill/w_${w},h_${h},al_c,q_85/${id}`;
      all[u] = all[u] || { type: 'image/jpeg', base64: Buffer.from(`picture ${id}`).toString('base64') };
    });
    all[`${PICTURES}/${id}`] = all[`${PICTURES}/${id}`] || { type: 'image/jpeg', base64: Buffer.from(`picture ${id}`).toString('base64') };
  });
  fs.writeFileSync(file('site/answers.json'), JSON.stringify(all));
  fs.rmSync(file('site/asked.log'), { force: true });
  fs.rmSync(file('result.json'), { force: true });
  fs.writeFileSync(file('list.txt'), Array.isArray(list) ? list.join('\n') : list);
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'liveSiteStandIn.cjs'), 'scripts/wix-backup/refresh.js',
    '--list', file('list.txt'), '--json', file('result.json'), '--out', file('backup'), '--therapists', file('therapists.json'), '--on', on],
  { cwd: ROOT, env: { PATH: process.env.PATH, LIVE_SITE: file('site'), ...env }, encoding: 'utf8' });
  const asked = fs.existsSync(file('site/asked.log')) ? fs.readFileSync(file('site/asked.log'), 'utf8').trim().split('\n').map((l) => l.split(' ')) : [];
  return {
    code: r.status, out: `${r.stdout}${r.stderr}`, asked: asked.map(([u]) => u), most: Math.max(0, ...asked.map(([, n]) => Number(n))),
    result: fs.existsSync(file('result.json')) ? readJson('result.json') : null,
  };
}

/** Every file of the backup, with its bytes and the moment it was written. */
const snapshot = () => Object.fromEntries(['therapists.json', ...fs.readdirSync(file('backup'), { recursive: true }).map((f) => path.join('backup', f))]
  .filter((f) => fs.statSync(file(f)).isFile())
  .map((f) => [f, `${crypto.createHash('sha256').update(fs.readFileSync(file(f))).digest('hex')} ${fs.statSync(file(f)).mtimeMs}`]));

const none = { added: [], changed: [], unchanged: [], failed: [] };

describe('the list', () => {
  test('one address a line, a path or a whole koott.in address; comments, blanks and repeats skipped', () => {
    expect(targetsFrom(`# new pages\n\n/post/a\r\n${SITE}/post/a\n https://koott.in/jobs/b/ \n/service-page/x`)).toEqual({
      targets: [{ url: '/post/a', kind: 'post' }, { url: '/jobs/b', kind: 'job' }, { url: '/service-page/x', kind: 'therapist' }], refused: [],
    });
  });

  test.each([
    '/about', 'https://evil.example/post/a', 'http://www.koott.in/post/a', 'https://www.koott.in.evil.example/post/a', '//evil.example/post/a',
    'https://www.koott.in:8443/post/a', '/post/a?x=1', '/post/..', '/post/a/b', 'file:///post/a',
  ])('%s stops the run before anything is read', (line) => {
    const before = snapshot();
    const r = run(['/post/new', line], site());
    expect([r.code, r.asked, r.result]).toEqual([2, [], null]);
    expect(r.out).toContain(line);
    expect(snapshot()).toEqual(before);
  });

  test('the shipped example is a list this command takes, and the backup holds every page on it', () => {
    const { targets, refused } = targetsFrom(fs.readFileSync(path.join(ROOT, 'scripts/wix-backup/refresh-urls.txt'), 'utf8'));
    expect([targets.length, refused]).toEqual([9, []]);
    const real = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8'));
    const [posts, members, therapists] = [real('wix-backup-2026-12-10/posts.json'), real('wix-backup-2026-12-10/members.json'), real('live-therapists-2026-12-09.json')];
    const have = new Set([...posts.items.map((p) => p.url), ...members.items.map((m) => m.url), ...therapists.therapists.map((t) => `/service-page/${t.slug}`)]);
    expect(targets.filter((t) => !have.has(t.url))).toEqual([]);
    expect([posts.count, members.count, therapists.count]).toEqual([posts.items.length, members.items.length, therapists.therapists.length]);
  });
});

describe('new pages', () => {
  test('each kind is added with its pictures, an author the backup lacks too, at most 4 requests at a time', () => {
    const r = run(LISTED, site());
    expect([r.code, r.result.ok]).toEqual([0, true]);
    expect(r.result).toEqual({
      version: 1, ok: true, backup: path.relative(ROOT, file('backup')), therapists_file: path.relative(ROOT, file('therapists.json')),
      totals: { added: 7, changed: 0, unchanged: 0, failed: 0 },
      pages: {
        post: { ...none, added: ['/post/new'] }, category: { ...none, added: ['/blog/categories/adhd'] },
        member: { ...none, added: ['/members-area/asha1/profile', '/members-area/ravi2/profile'] },
        event: { ...none, added: ['/event-details/talk'] }, job: { ...none, added: ['/jobs/writer'] }, therapist: { ...none, added: ['/service-page/madhuri'] },
      },
      pictures: { ...none, added: ['cover_new-mv2-w800.jpg', 'face_asha1-mv2-w300.png', 'face_ravi2-mv2-w300.png', 'photo_new-mv2-w540.jpg', 'poster_talk-mv2-w1000.jpg'] },
      skipped: [], unavailable: [],
    });
    expect(r.most).toBeGreaterThan(1);
    expect(r.most).toBeLessThanOrEqual(4);

    const p = readJson('backup/posts.json');
    expect([p.count, p.items[0].title, p.items[0].cover.file, p.items[0].in_baseline, p.items[0].found_by, p.items[0].recaptured_on])
      .toEqual([1, 'Post new', 'cover_new-mv2-w800.jpg', false, 'refresh', '2026-12-22']);
    expect(readJson('backup/categories.json').items[0].posts).toEqual(['new', 'old', 'a', 'b']);
    expect(readJson('backup/members.json').items.map((m) => [m.slug, m.all_posts])).toEqual([['asha1', ['new']], ['ravi2', []]]);
    expect(readJson('therapists.json')).toMatchObject({ captured_on: '2026-12-09', count: 1, therapists: [{ slug: 'madhuri', name: 'Madhuri', found_by: 'refresh' }] });
    readJson('backup/images.json').items.forEach((m) => {
      expect(crypto.createHash('sha256').update(fs.readFileSync(file('backup/images', m.file))).digest('hex')).toBe(m.sha256);
    });
  });

  test('a therapist new on the live site is loaded as Neeraja and Renima were: not listed, not bookable', () => {
    run(['/service-page/madhuri'], site());
    const { addIfMissing } = require('../scripts/live-therapists/match');
    const { newRowFor, isOwnRow } = require('../scripts/live-therapists/load');
    const [profile] = readJson('therapists.json').therapists;
    expect(addIfMissing(profile)).toBe(true);
    const row = newRowFor(profile);
    expect(row).toMatchObject({ slug: 'madhuri', is_active: false });
    expect(isOwnRow(row, profile)).toBe(true);
    expect(addIfMissing({ slug: 'akash-mohan' })).toBe(false);
  });
});

describe('a second run', () => {
  test('changes no file, on a later day and with the parts of a page that differ on each load', () => {
    run(LISTED, site());
    const before = snapshot();
    const r = run(LISTED, site({ '/post/new': post('new', { noise: '<script nonce="other">var t=123</script><i data-session="9f"></i>' }) }), { on: '2027-01-15' });
    expect([r.code, r.result.totals]).toEqual([0, { added: 0, changed: 0, unchanged: 6, failed: 0 }]);
    expect(snapshot()).toEqual(before);
  });

  test('a changed page is replaced, its marks kept; the rest is left alone', () => {
    run([...LISTED, '/post/old'], site());
    const old = readJson('backup/posts.json').items.find((p) => p.slug === 'old');
    const r = run([...LISTED, '/post/old'], site({ '/post/new': post('new', { title: 'A better title' }) }), { on: '2027-01-15' });
    expect([r.code, r.result.pages.post]).toEqual([0, { ...none, changed: ['/post/new'], unchanged: ['/post/old'] }]);
    const items = readJson('backup/posts.json').items;
    expect(items.find((p) => p.slug === 'new')).toMatchObject({ title: 'A better title', in_baseline: false, found_by: 'refresh', recaptured_on: '2027-01-15' });
    expect(items.find((p) => p.slug === 'old')).toEqual(old);
  });
});

describe('a page that cannot be read', () => {
  const BLOCKED = { status: 403, body: '<html><title>Checking Your Request</title></html>' };
  test.each([
    ['gone', { status: 404, body: '<html>no</html>' }, /HTTP 404/],
    ['a block page', BLOCKED, /HTTP 403 \(check page\)/],
    ['a block page that says 200', { body: '<html><title>Please wait</title><body></body></html>' }, /does not hold its title/],
    ['a post without its text', { body: post('new').replace('post-description', 'x') }, /does not hold its text/],
    ['cut off half-way', { body: post('new').replace('</html>', '') }, /not complete/],
    ['empty', { body: '' }, /not complete/],
    ['a server error every time', { status: 500 }, /HTTP 500/],
    ['moved to another page', { status: 301, location: `${SITE}/post/old` }, /redirects to \/post\/old/],
    ['moved to another site', { status: 302, location: 'https://evil.example/post/new' }, /redirects to https:\/\/evil\.example, which is not www\.koott\.in or koott\.in/],
    ['moved to this machine', { status: 302, location: 'http://127.0.0.1/post/new' }, /redirects to http:\/\/127\.0\.0\.1/],
  ])('%s: it is named, its saved copy kept, the others done, exit 1', (_, answer, reason) => {
    run(LISTED, site());
    const saved = readJson('backup/posts.json');
    const r = run([...LISTED, '/post/old'], site({ '/post/new': answer }));
    expect(r.code).toBe(1);
    expect(r.result.ok).toBe(false);
    expect(r.result.pages.post).toEqual({ ...none, added: ['/post/old'], failed: [{ url: '/post/new', reason: expect.stringMatching(reason) }] });
    expect(r.out).toMatch(/COULD NOT BE READ, saved copy kept: \/post\/new/);
    expect(readJson('backup/posts.json').items.find((p) => p.slug === 'new')).toEqual(saved.items[0]);
    expect(r.asked.filter((u) => !u.startsWith(SITE) && !u.startsWith(PICTURES))).toEqual([]);
  });

  test('refused twice, then answered: it waits and tries again', () => {
    const r = run(['/post/new'], site({ '/post/new': [{ status: 429, retryAfter: '5' }, BLOCKED, { networkError: true }, { body: post('new') }] }));
    expect([r.code, r.result.pages.post.added]).toEqual([0, ['/post/new']]);
    expect(r.asked.filter((u) => u === `${SITE}/post/new`)).toHaveLength(4);
  });

  test('a category is not taken with one of its further pages missing', () => {
    const r = run(['/blog/categories/adhd'], site({ '/blog/categories/adhd/page/2': { status: 404 } }));
    expect([r.code, r.result.pages.category]).toEqual([1, { ...none, failed: [{ url: '/blog/categories/adhd', reason: 'page 2: HTTP 404' }] }]);
    expect(readJson('backup/categories.json').items).toEqual([]);
  });

  test('a picture that cannot be read, or is on another host: its page keeps the saved copy', () => {
    run(['/post/new'], site());
    const before = snapshot();
    const url = `${PICTURES}/cover_two~mv2.jpg/v1/fill/w_800,h_400,al_c,q_85/cover_two~mv2.jpg`;
    const changed = { '/post/new': post('new', { title: 'Changed', cover: 'cover_two~mv2.jpg' }) };
    [
      [{ status: 404 }, /HTTP 404/], [{ body: '<html>wait</html>' }, /not a picture/],
      [{ status: 302, location: 'https://evil.example/x.jpg' }, /evil\.example, which is not static\.wixstatic\.com/],
    ].forEach(([answer, reason]) => {
      const r = run(['/post/new'], { ...site(changed), [url]: answer });
      expect([r.code, r.result.pages.post.failed]).toEqual([1, [{ url: '/post/new', reason: expect.stringMatching(reason) }]]);
      expect(r.result.pictures.failed).toEqual([{ url, used_by: ['/post/new'], reason: expect.stringMatching(reason) }]);
      expect(r.asked.some((u) => u.includes('evil.example'))).toBe(false);
      expect(snapshot()).toEqual(before);
    });
  });
});

describe('nothing is taken out', () => {
  test('a page gone from the live site stays, in its category and its author\'s list too', () => {
    run([...LISTED, '/post/old'], site());
    const r = run([...LISTED, '/post/old'], site({ '/post/old': { status: 404 }, '/blog/categories/adhd': category('adhd', ['new', 'a', 'b']) }));
    expect([r.code, r.result.pages.post.failed.map((f) => f.url)]).toEqual([1, ['/post/old']]);
    expect(readJson('backup/posts.json').items.map((p) => p.slug)).toEqual(['new', 'old']);
    expect(readJson('backup/categories.json').items[0].posts).toEqual(['new', 'a', 'b', 'old']);
    expect(readJson('backup/members.json').items[0].all_posts).toEqual(['new', 'old']);
  });

  test('a post keeps the categories its page has no room to name', () => {
    const cat = (slug) => ({ slug, label: slug });
    const shown = ['a', 'b', 'c'].map(cat);
    const p = (n) => ({ slug: 'p', categories_on_page: shown.slice(0, n) });
    expect(categoriesOfPost(p(3), { categories: [...shown, cat('d')] }, [])).toEqual([...shown, cat('d')]);
    expect(categoriesOfPost(p(3), null, [{ slug: 'e', label: 'e', slugs: new Set(['p']) }])).toEqual([...shown, cat('e')]);
    expect(categoriesOfPost(p(2), { categories: [...shown, cat('d')] }, [])).toEqual(shown.slice(0, 2)); // fewer than three: that is all
  });

  test('an author whose page is gone does not fail the post; a peer-listener plan is skipped', () => {
    const r = run(['/post/new', '/service-page/koottukaari'], site({ '/members-area/asha1/profile': { status: 404 } }));
    expect(r.code).toBe(0);
    expect(r.result.unavailable).toEqual([{ url: '/members-area/asha1/profile', reason: 'HTTP 404 (author of /post/new)' }]);
    expect(r.result.skipped).toEqual([{ url: '/service-page/koottukaari', reason: 'a plan, not a person' }]);
  });
});

test('killed half-way: every file is whole, and the next run finishes the work', () => {
  run(['/post/old'], site());
  const before = readJson('backup/posts.json');
  const kill = `${PICTURES}/poster_talk~mv2.jpg/v1/fill/w_1000,h_500,al_c,q_85/poster_talk~mv2.jpg`;
  expect(run(LISTED, site(), { env: { LIVE_SITE_KILL_AT: kill } }).code).toBeNull();
  expect(readJson('backup/posts.json')).toEqual(before);
  fs.writeFileSync(file('backup/posts.json.tmp'), '{"half":'); // what a stop inside a write leaves
  const r = run(LISTED, site());
  expect([r.code, r.result.totals]).toEqual([0, { added: 5, changed: 0, unchanged: 1, failed: 0 }]); // the category came with /post/old
  expect(fs.readdirSync(file('backup'), { recursive: true }).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  expect(run(LISTED, site()).result.totals).toEqual({ added: 0, changed: 0, unchanged: 6, failed: 0 });
});

test('capture.js does not start over on a folder that holds a backup', () => {
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'liveSiteStandIn.cjs'), 'scripts/wix-backup/capture.js', '--out', file('backup')],
    { cwd: ROOT, env: { PATH: process.env.PATH, LIVE_SITE: (fs.writeFileSync(file('site/answers.json'), '{}'), file('site')) }, encoding: 'utf8' });
  expect([r.status, r.stderr]).toEqual([1, expect.stringMatching(/already holds a backup: use refresh\.js/)]);
  expect(fs.existsSync(file('site/asked.log'))).toBe(false);
});
