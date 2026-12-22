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
/** Wix's id of a made-up post, and one page of the blog's list, where live gives them. */
const idOf = (slug) => crypto.createHash('sha1').update(slug).digest('hex').slice(0, 24);
const blogList = (posts, cursor = '') => page('Blog', warm({
  '14bcded7-0066-7c35-14d7-466cb3f09103': {
    'feed-page-x': JSON.stringify({ feedResponse: { postFeedPage: { posts: { metaData: { cursor }, posts: posts.map(([slug, internalId]) => ({ id: `uuid-${slug}`, slug, internalId })) } } } }),
  },
}));
const event = (slug) => page(slug, warm({
  '140603ad-af8d-84a5-2c80-a0f60cb47351': { EventsPageInitialState: { event: { event: {
    id: `id-${slug}`, slug, title: slug, description: 'A talk.', scheduling: { config: { startDate: '2027-01-05T10:00:00Z' } }, mainImage: { id: `poster_${slug}~mv2.jpg`, width: 1000, height: 500 },
  } } } },
}));
const job = (slug) => page(slug, `<div id="SITE_PAGES"><h1>${slug}</h1><p>Job Type</p><p>Remote</p><p>Full-time</p><h2>About the Role</h2><p>Work with us.</p></div><div id="SITE_FOOTER"></div>`);
const therapist = (name, { text = 'I am a psychologist.', photo = 'photo_new~mv2.jpg' } = {}) => page(name, `<h1 data-hook="title-and-tagline-title">${name}</h1>`, {
  '@type': 'Service', name, description: text, image: [{ contentUrl: `${PICTURES}/${photo}/v1/fill/x.jpg`, width: 540, height: 625 }], offers: { lowPrice: 999, priceCurrency: 'INR' },
});

const LISTED = ['/post/new', '/members-area/ravi2/profile', '/blog/categories/adhd', '/event-details/talk', '/jobs/writer', '/service-page/madhuri'];
/** A page as served at an address: its canonical names it. */
const at = (p, body) => (/rel="canonical"/.test(body) ? body : body.replace('</head>', `<link rel="canonical" href="${SITE}${p}"/></head>`));
const site = (more = {}) => {
  const pages = {
    '/post/new': post('new'), '/post/old': post('old'), '/members-area/asha1/profile': member('asha1'), '/members-area/ravi2/profile': member('ravi2', 'Ravi'),
    '/blog/categories/adhd': category('adhd', ['new', 'old', 'a'], 4), '/blog/categories/adhd/page/2': category('adhd', ['b'], 4),
    '/event-details/talk': event('talk'), '/jobs/writer': job('writer'), '/service-page/madhuri': therapist('Madhuri'), ...more,
  };
  const slugs = Object.keys(pages).filter((p) => p.startsWith('/post/')).map((p) => decodeURIComponent(p.slice(6)));
  pages['/blog'] = pages['/blog'] || blogList(slugs.map((s) => [s, idOf(s)]));
  return Object.fromEntries(Object.entries(pages).map(([p, a]) => [`${SITE}${p}`, typeof a === 'string' ? { body: at(p, a) } : (a.body && !a.asIs ? { ...a, body: at(p, a.body) } : a)]));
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

function run(list, answers, { on = '2026-12-22', env = {}, args = [] } = {}) {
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
    '--list', file('list.txt'), '--json', file('result.json'), '--out', file('backup'), '--therapists', file('therapists.json'), '--on', on, ...args],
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
    expect([targets.length, refused]).toEqual([10, []]);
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
      skipped: [], unavailable: [], let_go: [], sizes: [],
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
    ['a block page that says 200', { body: '<html><title>Please wait</title><body></body></html>' }, /does not hold its canonical/],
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
    const r = run(['/post/new'], site({ '/post/new': [{ status: 429, retryAfter: '5' }, BLOCKED, { networkError: true }, { body: at('/post/new', post('new')) }] }));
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
    const r = run([...LISTED, '/post/old'], site({ '/post/old': { status: 404 }, '/blog/categories/adhd': category('adhd', ['new', 'a', 'b']), '/blog/categories/adhd/page/2': { status: 404 } }));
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
  const pid = fs.readFileSync(file('backup/refresh.lock'), 'utf8').trim();
  fs.writeFileSync(file(`backup/posts.json.${pid}.tmp`), '{"half":'); // what a stop inside a write leaves
  // The killed run's locks are still there: the next run stops, and says what to delete.
  const locks = [file('backup/refresh.lock'), file('therapists.json.lock')];
  const says = (which) => `process ${pid}, which is not running any more. Delete ${which.join(' and ')} and run again`;
  const stopped = run(LISTED, site());
  expect([stopped.code, stopped.asked, stopped.out]).toEqual([2, [], expect.stringContaining(says(locks))]);
  fs.rmSync(locks[0]);
  const again = run(LISTED, site());
  expect([again.code, again.asked, again.out]).toEqual([2, [], expect.stringContaining(says([locks[1]]))]);
  expect(fs.existsSync(locks[0])).toBe(false); // it gave back the one it had taken
  fs.rmSync(locks[1]);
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

// ── faults the review of 22 Dec reproduced ──────────────────────────────────────────

describe('a page that answers 200 with the wrong content does not replace a good copy', () => {
  const KIND_OF = {
    '/post/new': 'post', '/members-area/ravi2/profile': 'member', '/blog/categories/adhd': 'category',
    '/event-details/talk': 'event', '/jobs/writer': 'job', '/service-page/madhuri': 'therapist',
  };
  const MAINTENANCE = page('Koott', '<h1>We will be right back</h1><h2>Maintenance</h2><p>Please come back in an hour.</p>');
  const BLOCK = page('Please wait', '<p>One moment.</p>');

  test.each(LISTED.flatMap((url) => [
    ['a block page', url, BLOCK], ['a maintenance page', url, MAINTENANCE],
    ['a block page with status 403', url, { status: 403, body: BLOCK }],
  ]))('%s at %s', (_, url, answer) => {
    run(LISTED, site());
    const before = snapshot();
    const r = run([url], site({ [url]: answer }));
    expect([r.code, r.result.pages[KIND_OF[url]].failed]).toEqual([1, [{ url, reason: expect.any(String) }]]);
    expect(snapshot()).toEqual(before);
  });

  test.each([
    ['a post whose author, categories and cover are no longer found', '/post/new',
      post('new').replace('"BlogPosting"', '"Article"').replace('Post categories', 'Categories')
        .replace('</head>', '<meta property="article:published_time" content="2026-12-01T00:00:00Z"/></head>'), /does not hold its author/],
    ['another post, by its canonical', '/post/new', post('other').replace('</head>', `<link rel="canonical" href="${SITE}/post/other"/></head>`),
      /says it is another one: its canonical address is https:\/\/www\.koott\.in\/post\/other/],
    ['a canonical on another site', '/post/new', post('new').replace('</head>', '<link rel="canonical" href="https://evil.example/post/new"/></head>'), /evil\.example/],
    ['no canonical', '/post/new', { asIs: true, body: post('new') }, /does not hold its canonical/],
    ['a category whose posts are no longer found', '/blog/categories/adhd', category('adhd', [], 4), /feed_posts/],
    ['a therapist page without its Service data', '/service-page/madhuri',
      page('x', '<h1 data-hook="title-and-tagline-title">Services</h1><p data-hook="description">Loading</p>').replace('</head>', `<meta property="og:image" content="${PICTURES}/photo_logo~mv2.png"></head>`),
      /does not hold the price/],
    ['a job without its text', '/jobs/writer', job('writer').replace('<p>Work with us.</p>', ''), /does not hold its text/],
  ])('%s', (_, url, answer, reason) => {
    run(LISTED, site());
    const before = snapshot();
    const r = run([url], site({ [url]: answer, '/blog/categories/adhd/page/2': category('adhd', url.includes('adhd') ? [] : ['b'], 4) }));
    expect([r.code, r.result.pages[KIND_OF[url]].failed]).toEqual([1, [{ url, reason: expect.stringMatching(reason) }]]);
    expect(r.out).toContain(`saved copy kept: ${url}`);
    expect(snapshot()).toEqual(before);
  });

  test('a new category that shows fewer posts than it says it has is not taken', () => {
    const r = run(['/blog/categories/adhd'], site({ '/blog/categories/adhd/page/2': category('adhd', [], 4) }));
    expect([r.code, r.result.pages.category.failed]).toEqual([1, [{ url: '/blog/categories/adhd', reason: 'it says it has 4 posts and shows 3' }]]);
    expect(readJson('backup/categories.json').items).toEqual([]);
  });

  test('something the saved copy has and the page has not: refused, until --let-go names it', () => {
    run(LISTED, site());
    const before = snapshot();
    const bare = site({ '/post/new': post('new', { cats: [] }).replace('<meta name="description" content="About Post new"/>', '') });
    const refused = run(['/post/new'], bare);
    const fields = 'categories,seo_description,seo.description';
    const failure = refused.result.pages.post.failed[0];
    expect([refused.code, failure.url]).toEqual([1, '/post/new']);
    fields.split(',').forEach((f) => expect(failure.reason).toContain(f));
    expect(snapshot()).toEqual(before);

    const part = run(['/post/new'], bare, { args: ['--let-go', '/post/new=categories'] });
    expect([part.code, part.result.let_go]).toEqual([1, []]);
    expect(snapshot()).toEqual(before);

    const r = run(['/post/new'], bare, { args: ['--let-go', failure.reason.match(/--let-go (\S+)\)/)[1]] });
    expect([r.code, r.result.pages.post.changed]).toEqual([0, ['/post/new']]);
    expect(r.result.let_go).toEqual([{ url: '/post/new', fields: expect.arrayContaining(fields.split(',')) }]);
    expect(r.out).toContain('let go: /post/new is taken without, or with less of: ');
    expect(readJson('backup/posts.json').items[0]).toMatchObject({ categories: [], seo_description: null, title: 'Post new' });
  });

  test.each([['/post/new'], ['/post/old=cover'], ['=cover']])('--let-go %s is not usable: nothing is read', (value) => {
    const r = run(['/post/new'], site(), { args: ['--let-go', value] });
    expect([r.code, r.asked]).toEqual([2, []]);
  });

  test('every page in the real backup has what a page must hold, so none is refused for how koott.in is made', () => {
    const { MISSING, SIZES, doubtsOf } = require('../scripts/wix-backup/refresh');
    const real = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8'));
    const all = Object.entries({ post: 'posts', category: 'categories', member: 'members', event: 'events', job: 'jobs' })
      .flatMap(([kind, f]) => real(`wix-backup-2026-12-10/${f}.json`).items.map((r) => [kind, r]))
      .concat(real('live-therapists-2026-12-09.json').therapists.map((r) => ['therapist', r]));
    expect(all.length).toBeGreaterThan(300);
    expect(all.map(([kind, r]) => MISSING[kind](r)).filter(Boolean)).toEqual([]);
    expect(all.flatMap(([kind, r]) => doubtsOf(kind, r, r).fields)).toEqual([]);
    // Half of any real text is refused; losing a tenth of it never is.
    const withText = all.filter(([kind]) => ['post', 'event', 'job', 'therapist'].includes(kind));
    const cut = (kind, r, left) => {
      const text = 'x'.repeat(Math.floor(SIZES[kind](r).text * left));
      const blocks = [{ type: 'paragraph', text }];
      return { ...r, blocks: r.blocks && blocks, description: kind === 'event' ? 'x' : r.description, sections: kind === 'job' ? [{ heading: '', blocks }] : r.sections, description_full: r.description_full && text };
    };
    const refused = (left) => withText.filter(([kind, r]) => doubtsOf(kind, r, cut(kind, r, left)).fields.includes('text')).length;
    expect([refused(0.5), refused(0.9)]).toEqual([withText.length, 0]);
    expect(all.filter(([kind, r]) => kind === 'category' && new Set(r.feed_posts.map((p) => p.slug)).size !== r.post_count)).toEqual([]);
  });
});

describe('two runs at once', () => {
  const pids = [];
  afterEach(() => pids.splice(0).forEach((c) => c.kill('SIGKILL')));
  const cli = (list, answers, slow) => {
    const { spawn } = require('child_process');
    fs.writeFileSync(file(`${list.length}${slow}.txt`), list.join('\n'));
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'liveSiteStandIn.cjs'), 'scripts/wix-backup/refresh.js',
      '--list', file(`${list.length}${slow}.txt`), '--out', file('backup'), '--therapists', file('therapists.json')],
    { cwd: ROOT, env: { PATH: process.env.PATH, LIVE_SITE: file('site'), LIVE_SITE_WAIT_MS: String(slow) } });
    pids.push(child);
    let out = '';
    [child.stdout, child.stderr].forEach((s) => s.on('data', (c) => { out += c; }));
    return { child, done: new Promise((r) => { child.on('close', (code) => r({ code, out })); }) };
  };

  test('the second stops with 2 and names the first, which loses nothing; its lock goes with it', async () => {
    run([], site({ '/post/one': post('one'), '/post/two': post('two') })); // writes the answers
    const first = cli(['/post/one'], null, 700);
    for (let i = 0; i < 200 && !fs.existsSync(file('site/asked.log')); i += 1) await new Promise((r) => { setTimeout(r, 25); });
    const second = await cli(['/post/two'], null, 1).done;
    expect([second.code, second.out]).toEqual([2, expect.stringMatching(new RegExp(`^Stopped: another refresh holds this backup: process ${first.child.pid}\\. If no refresh is running, delete .*refresh\\.lock`))]);
    expect((await first.done).code).toBe(0);
    expect(fs.existsSync(file('backup/refresh.lock')) || fs.existsSync(file('therapists.json.lock'))).toBe(false);
    expect((await cli(['/post/two'], null, 1).done).code).toBe(0);
    expect(readJson('backup/posts.json').items.map((p) => p.slug)).toEqual(['one', 'two']);
  });

  test('a run stopped from the keyboard takes its lock away', async () => {
    run([], site({ '/post/one': post('one') }));
    const r = cli(['/post/one'], null, 5000);
    for (let i = 0; i < 200 && !fs.existsSync(file('site/asked.log')); i += 1) await new Promise((x) => { setTimeout(x, 25); });
    r.child.kill('SIGINT');
    expect((await r.done).code).toBe(130);
    expect(fs.readdirSync(file('backup')).filter((f) => /lock|tmp/.test(f))).toEqual([]);
  });
});

test('stopped after a page was written and before summary.json: the next run writes its row', () => {
  run(['/jobs/writer', '/service-page/madhuri'], site(), { on: '2026-12-20' });
  const whole = readJson('backup/summary.json');
  expect(whole.recaptures.map((r) => r.url)).toEqual(['/jobs/writer', '/service-page/madhuri']);
  save('backup/summary.json', { captured_on: '2026-12-10' });
  const r = run(['/jobs/writer'], site());
  expect([r.code, r.result.totals.unchanged]).toEqual([0, 1]);
  expect(readJson('backup/summary.json')).toEqual(whole);
});

describe('a page cut short does not replace the full copy', () => {
  const paragraphs = (n) => Array.from({ length: n }, (_, i) => `Paragraph ${i} with some words in it.`).join('</p><p>');
  const LONG = Array.from({ length: 30 }, (_, i) => `Line ${i} of a long profile.`).join('\n');

  test('a post from 40 paragraphs to 1: named with both sizes, kept, and taken only with --let-go', () => {
    run(['/post/new'], site({ '/post/new': post('new', { text: paragraphs(40) }) }));
    const before = snapshot();
    const short = site({ '/post/new': post('new', { text: 'Read more' }) });
    const r = run(['/post/new'], short);
    const [{ url, reason }] = r.result.pages.post.failed;
    expect([r.code, url]).toEqual([1, '/post/new']);
    expect(reason).toMatch(/^its text falls from \d{4} to 9 characters; its number of blocks falls from 40 to 1 \(if that is right: --let-go \/post\/new=text,blocks\)$/);
    expect(snapshot()).toEqual(before);

    const taken = run(['/post/new'], short, { args: ['--let-go', '/post/new=text,blocks'] });
    expect([taken.code, taken.result.let_go]).toEqual([0, [{ url: '/post/new', fields: ['text', 'blocks'] }]]);
    expect(taken.result.sizes).toEqual([{ url: '/post/new', before: { text: expect.any(Number), blocks: 40 }, after: { text: 9, blocks: 1 } }]);
  });

  test.each([
    ['a therapist profile', '/service-page/madhuri', therapist('Madhuri', { text: LONG }), therapist('Madhuri', { text: 'Loading...' }), /text falls from \d+ to 10 characters/],
    ['a job', '/jobs/writer', job('writer').replace('Work with us.', LONG), job('writer'), /text falls from/],
    ['an event', '/event-details/talk', event('talk').replace('A talk.', LONG.replace(/\n/g, ' ')), event('talk'), /text falls from/],
    ['a category', '/blog/categories/adhd', category('adhd', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 8), category('adhd', ['a', 'b'], 2), /number of posts falls from 8 to 2/],
  ])('%s', (_, url, full, short, reason) => {
    const further = Object.fromEntries([2, 3].map((n) => [`/blog/categories/adhd/page/${n}`, category('adhd', [], 8)]));
    expect(run([url], site({ ...further, [url]: full })).code).toBe(0);
    const before = snapshot();
    const r = run([url], site({ ...further, [url]: short }));
    expect([r.code, Object.values(r.result.pages).flatMap((k) => k.failed)]).toEqual([1, [{ url, reason: expect.stringMatching(reason) }]]);
    expect(snapshot()).toEqual(before);
  });

  test('a smaller loss is taken, with both sizes beside the page; a short page may change freely', () => {
    run(['/post/new', '/post/old'], site({ '/post/new': post('new', { text: paragraphs(40) }), '/post/old': post('old', { text: 'A short post with a few words.' }) }));
    const r = run(['/post/new', '/post/old'], site({ '/post/new': post('new', { text: paragraphs(30) }), '/post/old': post('old', { text: 'Short.' }) }));
    expect([r.code, r.result.pages.post.changed]).toEqual([0, ['/post/new', '/post/old']]);
    expect(r.out).toMatch(/^changed: \/post\/new \(\d+ -> \d+ characters, 40 -> 30 blocks\)$/m);
    expect(r.out).toMatch(/^changed: \/post\/old \(30 -> 6 characters, 1 -> 1 blocks\)$/m);
  });
});

describe('a page the backup does not have yet', () => {
  const MAINTENANCE = page('Koott', '<h1>We will be right back</h1><h2>Maintenance</h2><p>Please come back in an hour.</p>');
  test.each(LISTED)('a maintenance page at %s is not added', (url) => {
    const before = snapshot();
    const r = run([url], site({ [url]: MAINTENANCE }));
    const failed = Object.values(r.result.pages).flatMap((k) => k.failed);
    expect([r.code, failed]).toEqual([1, [{ url, reason: expect.stringMatching(/does not hold/) }]]);
    expect(r.out).toContain(`COULD NOT BE READ, not added: ${url}`);
    expect(r.out).not.toContain('saved copy kept');
    expect(snapshot()).toEqual(before);
  });

  const twoSections = job('writer').replace('<p>Work with us.</p>', '<p>Work with us.</p><h2>Benefits</h2>');
  test.each([
    ['a therapist with no price', '/service-page/madhuri', therapist('Madhuri').replace('"lowPrice":999,', ''), 'price_low'],
    ['a therapist with no photo', '/service-page/madhuri', therapist('Madhuri').replace(/"image":\[[^\]]*\],/, ''), 'photo_url'],
    ['a post with no author', '/post/new', post('new').replace(/"author":\{[^}]*\},/, ''), 'author'],
    ['a job with no Job Type', '/jobs/writer', job('writer').replace('<p>Job Type</p><p>Remote</p><p>Full-time</p>', ''), 'labels'],
    ['a job with one empty section', '/jobs/writer', twoSections, 'sections'],
  ])('%s is added when --let-go names it, and only then', (_, url, body, field) => {
    const refused = run([url], site({ [url]: body }));
    const [failure] = Object.values(refused.result.pages).flatMap((k) => k.failed);
    expect([refused.code, failure.reason]).toEqual([1, expect.stringContaining(`(if that is right: --let-go ${url}=${field})`)]);
    const r = run([url], site({ [url]: body }), { args: ['--let-go', `${url}=${field}`] });
    expect([r.code, Object.values(r.result.pages).flatMap((k) => k.added), r.result.let_go]).toEqual([0, expect.arrayContaining([url]), [{ url, fields: [field] }]]);
  });

  test.each([
    ['its canonical', { asIs: true, body: job('writer') }, 'canonical'],
    ['its title', job('writer').replace('<h1>writer</h1>', ''), 'title'],
    ['any text', job('writer').replace('<p>Work with us.</p>', ''), 'sections'],
  ])('a page without %s is never accepted', (_, answer, field) => {
    const r = run(['/jobs/writer'], site({ '/jobs/writer': answer }), { args: ['--let-go', `/jobs/writer=${field}`] });
    expect([r.code, r.result.pages.job.failed]).toEqual([1, [{ url: '/jobs/writer', reason: expect.stringMatching(/does not hold/) }]]);
    expect(r.result.pages.job.failed[0].reason).not.toContain('--let-go');
  });

  test.each([['covr'], ['cover']])('--let-go naming %s, which the page does not need, is an error', (field) => {
    const r = run(['/post/new'], site(), { args: ['--let-go', `/post/new=${field}`] });
    expect([r.code, r.result.pages.post.failed]).toEqual([1, [{ url: '/post/new', reason: `--let-go names ${field}, which this page does not need: misspelt, or the page has it` }]]);
    expect(readJson('backup/posts.json').items).toEqual([]);
  });

  test('--let-go for a page that is skipped is an error too', () => {
    expect(run(['/service-page/koottukaari'], site(), { args: ['--let-go', '/service-page/koottukaari=price_low'] }).code).toBe(2);
  });
});

describe('a post tied to its author by a person', () => {
  const linked = { on: '2026-12-23', reason: 'Linked by a person: her page lists it.' };
  /** The post's page names the author and links to no author page. */
  const named = (over = {}, name = 'Asha') => post('new', over).replace(/"author":\{[^}]*\}/, `"author":{"name":"${name}"}`);
  const link = () => {
    run(['/post/new', '/members-area/asha1/profile'], site({ '/post/new': named() }));
    const posts = readJson('backup/posts.json');
    expect(posts.items[0].author).toEqual({ name: 'Asha', slug: null });
    Object.assign(posts.items[0], { author: { name: 'Asha', slug: 'asha1' }, author_linked: linked });
    save('backup/posts.json', posts);
    run([], site()); // her own list of posts follows
    expect(readJson('backup/members.json').items[0].all_posts).toEqual(['new']);
  };

  test('a refresh keeps the link and calls the post unchanged; no file changes', () => {
    link();
    const before = snapshot();
    const r = run(['/post/new', '/members-area/asha1/profile'], site({ '/post/new': named() }), { on: '2027-01-15' });
    expect([r.code, r.result.totals, r.result.sizes]).toEqual([0, { added: 0, changed: 0, unchanged: 2, failed: 0 }, []]);
    expect(snapshot()).toEqual(before);
  });

  test('a post whose words changed is replaced, and keeps the link', () => {
    link();
    const r = run(['/post/new'], site({ '/post/new': named({ text: 'Other words.' }) }));
    expect([r.code, r.result.pages.post.changed]).toEqual([0, ['/post/new']]);
    expect(readJson('backup/posts.json').items[0]).toMatchObject({ author: { name: 'Asha', slug: 'asha1' }, author_linked: linked });
    expect(readJson('backup/members.json').items[0].all_posts).toEqual(['new']);
  });

  test('the page names another author: refused, and only --let-go drops the link', () => {
    link();
    const before = snapshot();
    const other = site({ '/post/new': named({}, 'Ravi') });
    const r = run(['/post/new'], other);
    expect([r.code, r.result.pages.post.failed[0].reason]).toEqual([1, expect.stringContaining('--let-go /post/new=author.slug)')]);
    expect(snapshot()).toEqual(before);
    expect(run(['/post/new'], other, { args: ['--let-go', '/post/new=author.slug'] }).code).toBe(0);
    const [saved] = readJson('backup/posts.json').items;
    expect([saved.author, 'author_linked' in saved]).toEqual([{ name: 'Ravi', slug: null }, false]);
  });

  test('a link the page gives itself takes its place', () => {
    link();
    const r = run(['/post/new'], site({ '/post/new': post('new', { author: 'ravi2' }) }));
    expect(r.code).toBe(0);
    const [saved] = readJson('backup/posts.json').items;
    expect([saved.author.slug, 'author_linked' in saved]).toEqual(['ravi2', false]);
  });
});

describe('a post\'s Wix id, the guid of the live feed', () => {
  const saved = (slug) => readJson('backup/posts.json').items.find((p) => p.slug === slug);
  const other = 'f'.repeat(24);

  test('is read from the blog\'s list, page after page until each post is found, and is not a change the next time', () => {
    const pages = site({
      '/blog': blogList([['newest', other]], 'more'), '/blog/page/2': blogList([['new', idOf('new')]], 'more'),
      '/blog/page/3': blogList([['old', idOf('old')]], 'more'), '/blog/page/4': blogList([['a', idOf('a')]]),
    });
    const r = run(['/post/new', '/post/old'], pages);
    expect([r.code, saved('new').wix_post_id, saved('old').wix_post_id]).toEqual([0, idOf('new'), idOf('old')]);
    expect(r.asked.filter((u) => /\/blog(\/page\/\d+)?$/.test(u))).toEqual(['', '/page/2', '/page/3'].map((p) => `${SITE}/blog${p}`));
    const before = snapshot();
    expect(run(['/post/new', '/post/old'], pages, { on: '2027-01-15' }).result.totals.unchanged).toBe(2);
    expect(snapshot()).toEqual(before);
  });

  test('another id for a saved post is refused, its new words too, and --let-go does not change that', () => {
    run(['/post/new'], site());
    const before = snapshot();
    const pages = site({ '/post/new': post('new', { title: 'Better' }), '/blog': blogList([['new', other]]) });
    const r = run(['/post/new'], pages);
    expect([r.code, r.result.pages.post.failed]).toEqual([1, [{ url: '/post/new', reason: expect.stringMatching(new RegExp(`another Wix id: ${other}.*${idOf('new')}`)) }]]);
    expect(r.out).toContain('saved copy kept: /post/new');
    expect(run(['/post/new'], pages, { args: ['--let-go', '/post/new=wix_post_id'] }).code).toBe(1);
    expect(snapshot()).toEqual(before);
  });

  test('a saved post keeps its id when the whole list no longer names it, and is refused when the list cannot be read', () => {
    run(['/post/new'], site());
    const better = { '/post/new': post('new', { title: 'Better' }) };
    const unread = run(['/post/new'], site({ ...better, '/blog': { status: 404, body: 'no' } }));
    expect([unread.code, saved('new').title, unread.result.pages.post.failed[0].reason]).toEqual([1, 'Post new', expect.stringContaining('its Wix id could not be read: ')]);
    expect(run(['/post/new'], site({ ...better, '/blog': blogList([['old', idOf('old')]]) })).code).toBe(0);
    expect([saved('new').title, saved('new').wix_post_id]).toEqual(['Better', idOf('new')]);
  });

  test.each([
    ['none', [['old', idOf('old')]], /not in the blog's list/],
    ['one that is not a Wix id', [['new', 'uuid-new']], /not in the blog's list/],
    ['that of a saved post', [['new', idOf('old')]], /is that of \/post\/old/],
    ['two', [['new', other], ['new', idOf('new')]], /two ids for \/post\/new/],
  ])('a new post with %s is not taken', (_, list, reason) => {
    run(['/post/old'], site());
    const r = run(['/post/new'], site({ '/blog': blogList(list) }));
    expect([r.code, r.result.pages.post.failed]).toEqual([1, [{ url: '/post/new', reason: expect.stringMatching(reason) }]]);
    expect(saved('new')).toBeUndefined();
  });

  test('the first capture reads them too, and names a post that has none', () => {
    fs.writeFileSync(file('urls.json'), JSON.stringify({ urls: ['new', 'old'].map((s) => ({ url: `/post/${s}`, kind: 'post' })) }));
    fs.writeFileSync(file('site/answers.json'), JSON.stringify(site({ '/blog': blogList([['new', idOf('new')]]) })));
    spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'liveSiteStandIn.cjs'), 'scripts/wix-backup/capture.js',
      '--urls', file('urls.json'), '--out', file('first'), '--no-sitemap', '--no-images'], { cwd: ROOT, env: { PATH: process.env.PATH, LIVE_SITE: file('site') }, encoding: 'utf8' });
    expect(readJson('first/posts.json').items.map((p) => [p.slug, p.wix_post_id])).toEqual([['new', idOf('new')], ['old', null]]);
    expect(JSON.stringify(readJson('first/summary.json'))).toContain('its Wix id is not in the blog\'s list');
  });

  test('the real backup has one for each post, all different', () => {
    const { items } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/wix-backup-2026-12-10/posts.json'), 'utf8'));
    items.forEach((p) => expect(p.wix_post_id).toMatch(/^[0-9a-f]{24}$/));
    expect(new Set(items.map((p) => p.wix_post_id)).size).toBe(items.length);
  });
});
