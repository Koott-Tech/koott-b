/**
 * Story 9.2: what the plan refuses, what the page says, and the notes. Each test has two small
 * repositories of its own in a temporary folder.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const release = require('../deploy/release/release');
const { plan, page, run, back, main } = release;
const notes = require('../deploy/release/notes');
const { NEW_COLUMNS } = require('../scripts/production-upgrade/newColumns');
const { mask, masked, fileStore, records, Refused } = require('../deploy/release/record');
const { createWorld, OLD, NEW } = require('./support/releaseWorld.cjs');

const ROOT = path.join(__dirname, '..');
const GOOD = { story: 'A made-up story', why: 'Because.', swap: 'may run side by side', backIsSafe: true };
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-release-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function repo(name) {
  const at = path.join(dir, name);
  fs.mkdirSync(at);
  const git = (...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q', '-b', 'work');
  return {
    at, git,
    commit(files = {}, subject = 'a change') {
      for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true }); fs.writeFileSync(path.join(at, f), typeof text === 'string' ? text : JSON.stringify(text)); }
      git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', subject);
      return git('rev-parse', 'HEAD');
    },
  };
}
const NOTE = (n) => `deploy/release/notes/${n}.json`;
const SQL = (n) => `supabase/migrations/${n}.sql`;

/** A place where the first commit of each repository runs and 0001_first is applied. */
function setUp({ first = false } = {}, dirOf = '') {
  const api = repo(`${dirOf}api`); const site = repo(`${dirOf}site`);
  const from = { api: api.commit({ 'server.js': '1', [SQL('0001_first')]: 'create table a (id int);', [NOTE('first')]: { ...GOOD, migrations: ['0001_first'] } }), site: site.commit() };
  const w = createWorld({ first });
  w.target.task = async (_, args) => { w.log.push(args.join(' ')); return { code: 0, out: w.status || 'applied  0001_first.sql  (applied x)\n1 recorded, 0 pending.' }; };
  if (!first) {
    const images = { api: { ref: 'x/api-old', id: 'sha256:api-old', commit: from.api }, site: { ref: 'x/site-old', id: 'sha256:site-old', commit: from.site } };
    w.files.set('releases/r0', JSON.stringify({ id: 'r0', kind: 'release', state: 'good', images, runningNow: images, back: { safe: true } }));
  }
  const ask = (more = {}) => plan({ ...w.ctx(), apiRepo: api.at, siteRepo: site.at, api: api.git('rev-parse', 'work'), site: site.git('rev-parse', 'work'), ...more });
  return { api, site, w, ask, from };
}

describe('the plan', () => {
  it('shows commits, database changes, order and notes in plain words, and changes nothing', async () => {
    const s = setUp();
    s.api.commit({ 'server.js': '2', [SQL('0002_more')]: 'alter table a add column b int;', [NOTE('second')]: { ...GOOD, migrations: ['0002_more'], swap: 'stop old first', backIsSafe: false, backWhy: 'It could refund twice.', decides: 'the founder', before: ['Tell finance.'] } }, 'feat: more');
    s.site.commit({}, 'site: more');
    const p = await s.ask();
    expect(p.problems).toEqual([]);
    expect(p).toMatchObject({ migrations: ['0002_more'], ask: 'a.b', order: 'api first', stopOldFirst: true, back: { safe: false, decides: 'the founder' }, previous: { release: 'r0' } });
    const text = page(p);
    for (const words of ['# Release to local', 'feat: more', '0002_more', 'Tell finance.', 'No refunds by hand', 'stop completely before the new ones start', 'does NOT go back by itself', 'the founder decides', 'It could refund twice.', 'Nothing more is asked', 'The release program itself is from koott-b ']) expect(text).toContain(words);
    expect(s.w.log).toEqual(['node scripts/migrate.js --status']);
  });

  it('names every commit of both repositories that is new, and lets nobody write a link into the page', async () => {
    const s = setUp();
    const one = s.site.commit({}, 'first of three'); s.site.commit({}, '[click me](https://bad.example) <img src=x> | `x` _y_'); s.site.commit({}, 'third');
    const p = await s.ask();
    expect(p.brings.api).toEqual([]);
    expect(p.brings.site.map((c) => c.slice(8))).toEqual(['third', '[click me](https://bad.example) <img src=x> | `x` _y_', 'first of three']);
    const text = page(p);
    expect(text).toContain('## Every commit this brings\n\n- koott-b: nothing new, the same commit as now.\n- koott-f, 3 new:\n');
    expect(text).toContain(`  - ${one.slice(0, 7)} first of three\n`);
    expect(text).toContain('\\[click me\\](https://bad.example) \\<img src=x\\> \\| \\`x\\` \\_y\\_');
    expect(text).not.toContain('[click me]');
    const many = page({ ...p, brings: { ...p.brings, site: Array.from({ length: 203 }, (_, i) => `abcdef0 change ${i}`) } });
    expect(many).toContain('koott-f, 203 new:'); expect(many).toContain('change 199\n  - and 3 older ones'); expect(many).not.toContain('change 200');
    expect(page(await setUp({ first: true }, 'first-').ask())).toContain('- koott-f: the first release here, so everything up to this commit.');
  });

  it('names everything that is missing at once', async () => {
    const s = setUp();
    s.api.commit({ 'server.js': '2', [SQL('0002_more')]: 'alter table a drop column id;' });
    s.api.git('checkout', '-q', '-b', 'elsewhere');
    const stray = s.api.commit({}, 'not on the branch');
    s.w.target.checks = async (app) => ({ ok: app !== 'api', said: '2 failed' });
    s.w.target.settings = async () => ({ NODE_ENV: 'test' });
    const { problems } = await s.ask({ api: stray, site: 'abc' });
    const text = problems.join('\n');
    for (const words of ['no commit abc in koott-f', 'is not on the release branch work', 'are not green: 2 failed', 'Setting JWT_SECRET of koott-b']) expect(text).toContain(words);
    const p = await s.ask({ api: stray });
    for (const words of ['koott-b changed and nobody wrote a note', 'No note names the database change 0002_more', '0002_more takes something away']) expect(p.problems.join('\n')).toContain(words);
    expect(page(p)).toMatch(/^# This release cannot go out\n\nNothing was changed/);
  });

  it('names the settings that differ, and says both words only where people notice the change', async () => {
    const s = setUp();
    const p = await s.ask();
    const text = page({ ...p, differ: [{ name: 'GOOGLE_SIGN_IN', app: 'api', change: 'changed', from: 'supabase', to: 'direct' }, { name: 'JWT_SECRET', app: 'site', change: 'changed' }] });
    expect(text).toContain('- GOOGLE_SIGN_IN (koott-b): changed, from "supabase" to "direct"\n- JWT_SECRET (site): changed\n');
  });

  it('needs no note when only tests and papers changed; an old note that was corrected does not count for a new change', async () => {
    const s = setUp();
    s.api.commit({ '__tests__/x.test.js': '', 'README.md': 'x' });
    expect((await s.ask()).problems).toEqual([]);
    s.api.commit({ 'server.js': '2', [NOTE('first')]: { ...GOOD, why: 'Better said.', migrations: ['0001_first'] } });
    expect((await s.ask()).problems.join()).toMatch(/nobody wrote a note/);
  });

  it('holds the site to the commit a note needs', async () => {
    const s = setUp();
    s.site.git('checkout', '-q', '-b', 'later');
    const needed = s.site.commit();
    s.api.commit({ 'server.js': '2', [NOTE('second')]: { ...GOOD, site: { needs: needed, order: 'site first' }, settings: ['NEW_ONE', 'site:OTHER'] } });
    let p = await s.ask();
    expect(p.problems).toEqual([expect.stringMatching(/does not hold .* which this koott-b needs/), 'Setting NEW_ONE of koott-b must be set first (A made-up story).', 'Setting OTHER of the site must be set first (A made-up story).']);
    s.w.target.settings = async (app) => ({ ...(await createWorld().target.settings()), [app === 'api' ? 'NEW_ONE' : 'OTHER']: 'x' });
    s.site.git('checkout', '-q', 'work'); s.site.git('merge', '-q', 'later');
    p = await s.ask();
    expect(p.problems).toEqual([]);
    expect(p.order).toBe('site first');
    s.api.commit({ [NOTE('third')]: { ...GOOD, site: { needs: null, needsWhy: 'The card is not there yet.', order: 'together' } } });
    expect((await s.ask()).problems).toEqual([expect.stringContaining('The card is not there yet.')]);
  });

  it('is refused by a way of releasing that lets old and new overlap, when a note says stop old first', async () => {
    const s = setUp();
    s.api.commit({ 'server.js': '2', [NOTE('second')]: { ...GOOD, swap: 'stop old first' } });
    s.w.target.overlaps = true;
    expect((await s.ask()).problems).toEqual([expect.stringMatching(/lets old and new run together/)]);
  });

  it('refuses a change to a copied table while the copy runs, unless the list of story 2.4 has an answer', async () => {
    const s = setUp();
    s.api.commit({ [SQL('0002_more')]: 'alter table public.sessions add column brand_new int;', [NOTE('second')]: { ...GOOD, migrations: ['0002_more'] } });
    expect((await s.ask()).problems).toEqual([]);
    s.w.target.copyRuns = async () => true;
    s.api.commit({ [NOTE('second')]: { ...GOOD, migrations: ['0002_more'], wayBack: 'It writes no new word.' } });
    expect((await s.ask()).problems).toEqual([expect.stringMatching(/copy is running, and 0002_more changes sessions.brand_new/)]);
    // A column koott-b's newColumns.js has an answer for is none of its problems.
    expect(notes.unansweredForTheCopy([{ name: 'x', sql: 'alter table public.clients add column time_zone text;' }], { copied: ['clients'], answers: [{ differences: Object.keys(NEW_COLUMNS) }] })).toEqual([]);
  });

  it('while the copy runs in either direction, a note must say what the old system does with what the change writes', async () => {
    const s = setUp();
    s.api.commit({ 'server.js': '2', [NOTE('second')]: GOOD });
    expect((await s.ask()).problems).toEqual([]);
    s.w.target.copyRuns = async () => true;
    expect((await s.ask()).problems).toEqual([expect.stringMatching(/the note second\.json does not say whether .* old system does not know \(wayBack\)/)]);
    s.api.commit({ [NOTE('second')]: { ...GOOD, wayBack: ' ' } });
    expect((await s.ask()).problems.join()).toMatch(/wayBack must say/);
    s.api.commit({ [NOTE('second')]: { ...GOOD, wayBack: 'It writes no new word.' } });
    expect((await s.ask()).problems).toEqual([]);
  });

  it('while the copy runs, nothing the old side has is taken away, renamed or widened, whatever the lists answer', async () => {
    const s = setUp();
    const note = { ...GOOD, migrations: ['0002_more'], oldWorks: 'Nobody reads it.', wayBack: 'It writes no new word.' };
    const said = async (sql) => { s.api.commit({ [SQL('0002_more')]: sql, [NOTE('second')]: note }); return (await s.ask()).problems.filter((p) => p.includes('which the old side has')).join(); };
    const bad = [
      ['alter table payments alter column amount type numeric(10,2);', /changes the type of payments\.amount/],
      ['ALTER TABLE "public"."payments" ALTER "amount" SET DATA TYPE int;', /changes the type of payments\.amount/],
      ['alter table public.clients add column if not exists x int, drop column sex;', /takes clients\.sex away/],
      ['alter table clients rename sex to gender_old;', /gives clients\.sex another name/],
      ['alter table only sessions rename to sittings;', /gives the table sessions another name/],
      ['alter table sessions alter column client_id drop not null;', /lets sessions\.client_id be empty/],
      ['alter table users drop constraint if exists users_role_check;', /takes the rule users_role_check of users away/],
      ['drop index if exists public.idx_sessions_wix_booking_id_unique;', /takes the rule idx_sessions_wix_booking_id_unique away/],
      ['drop table if exists a, public.payouts cascade;', /takes the table payouts away/],
      ["alter table sessions add column x text default 'a;b', drop column status;", /takes sessions\.status away/],
      ["alter table sessions add column x text default 'a--b', drop column status;", /takes sessions\.status away/],
      ["alter table sessions add column x text default 'it''s; so', drop column status;", /takes sessions\.status away/],
      ["alter table sessions add column x text default E'it\\'s; so', drop column status;", /takes sessions\.status away/],
      ['alter table sessions add column "a;--b" text, drop column "status";', /takes sessions\.status away/],
      ['alter table sessions add column x text default $t$a;b$t$, drop column status;', /takes sessions\.status away/],
      ['alter table sessions /* one /* in */ another; */ drop column status;', /takes sessions\.status away/],
      ['do $$ begin alter table sessions drop column status; end $$;', /takes sessions\.status away/],
      ["do $x$ begin execute 'alter table sessions drop column status'; end $x$;", /takes sessions\.status away/],
      ['alter table public.sessions set schema old;', /moves the table sessions to another schema/],
      ['alter table users replica identity full;', /finds a row of users/],
    ];
    expect(await said(bad[0][0])).toBe(''); // no copy, no refusal
    s.w.target.copyRuns = async () => true;
    for (const [sql, why] of bad) expect(await said(sql)).toMatch(why);
    for (const sql of [
      '-- alter table payments drop column amount;\nselect 1;', '/* /* */ alter table payments drop column amount; */ select 1;', "comment on table sessions is 'never: alter table sessions drop column status';", 'alter table email_send_log drop column x;', 'alter table sessions drop constraint sessions_booked_by_check;',
      'alter table sessions alter column status set default \'booked\';', 'alter table sessions alter column status set not null;', 'drop index idx_only_for_speed;', 'alter table clients drop column brand_new;',
    ]) expect([sql, await said(sql)]).toEqual([sql, '']);
  });

  it('production takes the image that staging made, but only one of a release that ended good there', async () => {
    const s = setUp();
    s.api.commit({ 'README.md': 'x' });
    const p = await s.ask();
    s.w.target.build = async (app) => ({ ref: `koott-b:${app}`, id: `sha256:${app}-1`, made: false });
    const images = { api: { ref: 'koott-b:api', id: 'sha256:api-1' }, site: { ref: 'koott-b:site', id: 'sha256:site-1' } };
    const staging = new Map();
    s.w.target.stagingStore = { list: async (folder) => [...staging.keys()].filter((k) => k.startsWith(`${folder}/`)).map((k) => k.slice(folder.length + 1)), get: async (n) => staging.get(n) ?? null };
    const build = () => release.build({ ...s.w.ctx(), plan: p });
    // What staging's plan wrote down before anybody approved proves nothing here.
    staging.set('images/sha256-api-1-koott-b-api', { ref: 'koott-b:api' });
    await expect(build()).rejects.toThrow(/no plan or release of ours/);
    staging.set('releases/1', { kind: 'release', state: 'went back', images });
    await expect(build()).rejects.toThrow(/no plan or release of ours/);
    staging.set('releases/2', { kind: 'release', state: 'good', images: { ...images, api: { ...images.api, id: 'sha256:another' } } });
    await expect(build()).rejects.toThrow(/koott-b:api is stored already/);
    staging.set('releases/3', { kind: 'release', state: 'good', images });
    expect((await build()).images.api.id).toBe('sha256:api-1');
  });

  it('what a plan wrote down about an image is never written over', async () => {
    const { w } = setUp();
    const { records } = w.ctx();
    await records.madeImage({ ref: 'koott-b:a', id: 'sha256:1', commit: 'a' });
    await records.madeImage({ ref: 'koott-b:a', id: 'sha256:1', commit: 'b' });
    await records.madeImage({ ref: 'koott-b:c', id: 'sha256:1', commit: 'c' }); // the same content under two names
    expect((await records.knowsImage('koott-b:a', 'sha256:1')) && (await records.knowsImage('koott-b:c', 'sha256:1'))).toBe(true);
    expect(JSON.parse(w.files.get('images/sha256-1-koott-b-a')).commit).toBe('a');
  });

  it('production takes only a pair that passed on staging, or a reason', async () => {
    const s = setUp();
    s.w.target.environment = 'production';
    s.from.site = s.site.commit({ 'deploy/release/settings.mjs': 'export const SETTINGS = [];\nexport const problems = () => [];\n' });
    const staging = new Map();
    s.w.target.stagingStore = { list: async () => [...staging.keys()], get: async (n) => staging.get(n.slice('releases/'.length)) };
    const about = async (more) => { const p = await s.ask(more); return p.problems.filter((x) => /staging/.test(x)).length; };
    expect(await about()).toBe(1);
    staging.set('s1', { kind: 'release', state: 'went back', images: { api: { commit: s.from.api }, site: { commit: s.from.site } } });
    expect(await about()).toBe(1);
    expect(await about({ notOnStaging: 'tech lead' })).toBe(0);
    expect((await s.ask({ notOnStaging: 'tech lead' })).said.staging).toBe('NOT tried on staging. Decided by: the tech lead');
    staging.set('s2', { kind: 'release', state: 'good', images: { api: { commit: s.from.api }, site: { commit: s.from.site } } });
    expect(await about()).toBe(0);
  });

  describe('without commits', () => {
    const none = { api: '', site: '' };
    const LIST = { 'deploy/release/settings.mjs': 'export const SETTINGS = [];\nexport const problems = () => [];\n' };
    const pairOf = (api, site) => ({ api: { commit: api, ref: 'x', id: `sha256:${api}` }, site: { commit: site, ref: 'y', id: `sha256:${site}` } });
    /** Production, with one more commit in each repository on the beta, and a still newer one on the branch only. */
    const production = () => {
      const s = setUp();
      s.w.target.environment = 'production';
      const beta = [s.api.commit({ 'README.md': 'beta' }), s.site.commit(LIST)];
      s.api.commit({ 'README.md': 'newer' }); s.site.commit({ x: 'newer' });
      const staging = new Map();
      s.w.target.stagingStore = { list: async (f) => [...staging.keys()].filter((k) => k.startsWith(`${f}/`)).map((k) => k.slice(f.length + 1)).sort(), get: async (n) => staging.get(n) ?? null };
      const put = (id, more) => staging.set(`releases/${id}`, { id, kind: 'release', state: 'good', images: pairOf(...beta), runningNow: pairOf(...beta), back: { safe: true }, ...more });
      return { ...s, beta, staging, put, of: (p) => [p.commits.api, p.commits.site] };
    };
    const ours = (p) => p.problems.filter((x) => /beta|staging/.test(x));

    it('production takes the pair that runs on the beta and passed there, not the newest one, and says so', async () => {
      const s = production(); s.put('s1');
      const p = await s.ask(none);
      expect([s.of(p), ours(p), p.said.staging, p.said.pair]).toEqual([s.beta, [], 'both passed together on staging', 'The pair: what runs on the beta now, since s1']);
      expect(page({ ...p, problems: [] })).toContain('- The pair: what runs on the beta now, since s1\n');
    });
    it('after a newer one failed on the beta, it is the one that went on running', async () => {
      const s = production(); s.put('s1');
      s.put('s2', { state: 'went back', images: pairOf('c'.repeat(40), 'd'.repeat(40)) });
      expect(s.of(await s.ask(none))).toEqual(s.beta);
    });
    it.each([
      ['no release ever', () => {}, /^No good pair runs on the beta now/],
      ['it is stopped there', (s) => { s.put('s1'); s.put('s2', { state: 'waiting for a decision', runningNow: null }); }, /^No good pair runs on the beta now/],
      ['a release runs there', (s) => { s.put('s1'); s.staging.set('turns/000002', { release: 's2', seen: s.w.time, over: false }); }, /release s2 is still running/],
      ['one stopped half way there', (s) => { s.put('s1'); s.staging.set('turns/000002', { release: 's2', seen: 0, over: false }); }, /release s2 stopped half way\. End that one first/],
    ])('production stops when %s', async (_, spoil, words) => {
      const s = production(); spoil(s);
      expect((await s.ask(none)).problems).toEqual([expect.stringMatching(words)]);
    });
    it('production stops when that pair runs there already, or never passed on the beta', async () => {
      const s = production();
      s.put('s1', { images: pairOf('c'.repeat(40), 'd'.repeat(40)) });
      expect(ours(await s.ask(none))).toEqual([expect.stringMatching(/never passed together on staging/)]);
      const t = setUp({}, 'second-'); t.w.target.environment = 'production';
      const now = pairOf(t.from.api, t.from.site);
      t.w.target.stagingStore = { list: async (f) => (f === 'releases' ? ['s1'] : []), get: async () => ({ id: 's1', kind: 'release', state: 'good', images: now, runningNow: now }) };
      // The made-up site has no list of settings: that commit is not read here.
      t.w.target.branch = 'nowhere';
      expect((await t.ask(none)).problems.join('\n')).toContain('The pair of the beta runs in production already');
    });
    it('one commit alone is no pair', async () => {
      const s = production(); s.put('s1');
      expect((await s.ask({ api: '' })).problems.join()).toContain('There is no commit (none given) in koott-b');
    });
    it('staging takes the newest of the release branch in both', async () => {
      const s = production();
      s.w.target.environment = 'staging'; s.w.target.branch = 'origin/staging';
      s.api.git('update-ref', 'refs/remotes/origin/staging', s.beta[0]); s.site.git('update-ref', 'refs/remotes/origin/staging', s.beta[1]);
      const p = await s.ask(none);
      expect([s.of(p), p.said.pair]).toEqual([s.beta, 'The pair: the newest commits of origin/staging']);
    });
    it('a Mac chooses nothing by itself', async () => {
      expect((await setUp().ask(none)).problems.join()).toContain('There is no commit (none given)');
    });
    it('a production that was opened and lists nothing now: the page says it before the approval', async () => {
      const s = production(); s.put('s1');
      const r0 = JSON.parse(s.w.files.get('releases/r0'));
      s.w.files.set('releases/r0', JSON.stringify({ ...r0, wasOpened: true }));
      expect((await s.ask(none)).notices.join()).not.toContain('old_system_leads');
      s.w.answers['/api/blogs?limit=50'] = { status: 200, text: '{"data":{"blogs":[]}}' };
      expect((await s.ask(none)).notices[0]).toMatch(/lists no post now.*it would be refused.*old_system_leads ticked/);
      expect((await s.ask({ ...none, oldSystemLeads: true })).notices.join()).not.toContain('ATTENTION: the site lists');
    });
    it('`pair` says the two commits of a plan, as the name of the job wants them', async () => {
      const lines = []; const file = path.join(dir, 'plan.json');
      fs.writeFileSync(file, JSON.stringify({ commits: { api: 'a'.repeat(40), site: 'b'.repeat(40) } }));
      expect([await main(['pair', '--plan', file], { say: (l) => lines.push(l) }), lines]).toEqual([0, [`koott-b ${'a'.repeat(40)}, koott-f ${'b'.repeat(40)}`]]);
    });
  });

  it('that koott_fresh may stay behind stands on the page with the role that decided it, and else nowhere', async () => {
    const s = setUp();
    expect([(await s.ask()).said.freshMayWait, page(await s.ask())]).toEqual([undefined, expect.not.stringContaining('koott_fresh')]);
    const p = await s.ask({ freshMayWait: 'founder' });
    expect([p.problems, page(p)]).toEqual([[], expect.stringMatching(/## Before you approve\n[^#]*- koott_fresh may stay behind in this release: [^\n]*Decided by: the founder\.\n/)]);
  });

  it('an image that is stored already counts only when a plan or a release of ours made it', async () => {
    const s = setUp();
    s.api.commit({ 'README.md': 'x' });
    const p = await s.ask();
    let made = false;
    s.w.target.build = async (app) => ({ ref: `x/${app}`, id: `sha256:${app}-1`, made });
    const build = () => release.build({ ...s.w.ctx(), plan: p });
    await expect(build()).rejects.toThrow(/An image named x\/api is stored already, and no plan or release of ours made it/);
    made = true;
    expect((await build()).images.api).toEqual({ ref: 'x/api', id: 'sha256:api-1', commit: p.commits.api });
    made = false; // the next plan of the same commits
    expect((await build()).images.site.id).toBe('sha256:site-1');
    s.w.target.build = async (app) => ({ ref: `x/${app}-other`, id: `sha256:${app}-1`, made }); // that fingerprint under another name
    await expect(build()).rejects.toThrow(/no plan or release of ours/);
    // The images of a release from before there were such notes.
    s.w.target.build = async (app) => ({ ref: `x/${app}-old`, id: `sha256:${app}-old`, made });
    expect((await build()).images.api.id).toBe('sha256:api-old');
  });

  it.each([['api', 'koott-b'], ['site', 'koott-f']])('an older commit is going back, not a release (%s)', async (app, name) => {
    const s = setUp();
    const newer = s[app].commit();
    const last = JSON.parse(s.w.files.get('releases/r0'));
    const older = s.from[app];
    const nowRuns = (commit) => { const images = { ...last.images, [app]: { ...last.images[app], commit } }; s.w.files.set('releases/r0', JSON.stringify({ ...last, images, runningNow: images })); };
    nowRuns(newer);
    expect((await s.ask({ [app]: older })).problems).toEqual([expect.stringMatching(new RegExp(`${older.slice(0, 7)} of ${name} does not hold ${newer.slice(0, 7)}, which runs now.*use \`back\``))]);
    expect((await s.ask()).problems).toEqual([]); // the same again, for a setting, may go out
    nowRuns('f'.repeat(40));
    expect((await s.ask()).problems).toEqual([expect.stringMatching(new RegExp(`of ${name} that runs now \\(fffffff\\) is not in this copy.*Fetch the whole history`))]);
  });

  it('after a stop the old version cannot come back as a release', async () => {
    const s = setUp();
    const last = JSON.parse(s.w.files.get('releases/r0'));
    const bad = s.api.commit();
    s.w.files.set('releases/r1', JSON.stringify({ ...last, id: 'r1', state: 'waiting for a decision', images: { ...last.images, api: { ref: 'x/bad', id: 'sha256:bad', commit: bad } }, previous: { release: 'r0', images: last.images }, runningNow: null, back: { safe: false, why: 'It could refund twice.', decides: 'the founder' } }));
    s.w.procs.length = 0;
    expect((await s.ask({ api: s.from.api })).problems).toEqual([expect.stringMatching(/does not hold .*which the stopped release brought.*use `back`/)]);
    s.api.commit();
    expect((await s.ask()).problems).toEqual([]);
  });

  it('is refused when somebody changed by hand what runs', async () => {
    const s = setUp();
    s.w.procs.find((p) => p.app === 'api').id = 'sha256:other';
    expect((await s.ask()).problems.join()).toMatch(/changed it by hand/);
    s.w.procs.length = 0;
    expect((await s.ask()).problems.join()).toMatch(/nothing runs as api/);
  });

  it('after a stop with paused bookings, a corrected release may go out and going back stays unsafe', async () => {
    const s = setUp();
    const last = JSON.parse(s.w.files.get('releases/r0'));
    s.w.files.set('releases/r1', JSON.stringify({ ...last, id: 'r1', state: 'waiting for a decision', previous: { release: 'r0', images: last.images }, runningNow: null, back: { safe: false, why: 'It could refund twice.', decides: 'the founder' } }));
    s.w.procs.length = 0;
    const p = await s.ask();
    expect(p.problems).toEqual([]);
    expect(p).toMatchObject({ newStarted: true, back: { safe: false, decides: 'the founder' } });
    expect(page(p)).toMatch(/nothing, bookings are paused.*\n[^]*Bookings are paused already[^]*If something is wrong, it does NOT go back by itself/);
    await expect(back(s.w.ctx(), { approvedBy: 'Maya' })).rejects.toThrow(/the founder decides/);
  });

  it('the very first one takes all changes and says that nothing is known of the database', async () => {
    const s = setUp({ first: true });
    const p = await s.ask();
    expect(p).toMatchObject({ problems: [], previous: null, migrations: ['0001_first'], unknownDatabase: true, order: 'api first' });
    expect(page(p)).toMatch(/There is no version before this one/);
  });
});

describe('the command', () => {
  const say = [];
  const call = (...args) => { say.length = 0; return main(args, { say: (l) => say.push(l), open: () => createWorld().target }); };
  it('runs nothing without the name of who approves, and says what is wrong in one line', async () => {
    expect(await call('run', '--target', 'local', '--plan', 'x')).toBe(1);
    expect(say).toEqual(['Say who approved it: --approved-by <name>.']);
    expect(await call('go')).toBe(1);
    expect(await call('plan', '--made-up')).toBe(1);
    expect(say[0]).not.toMatch(/\n\s+at /);
  });
  it.each(['decided-by', 'not-on-staging', 'fresh-may-wait'])('--%s takes a role and never a name; the workflow\'s "nobody" counts as empty', async (field) => {
    expect(await call('back', '--target', 'local', `--${field}`, 'Asha')).toBe(1);
    expect(say.join()).toMatch(/is a role, not a name or a reason, because everybody can read the run: founder, tech lead/);
    for (const ok of ['founder', 'nobody', '']) { await call('back', '--target', 'local', `--${field}`, ok); expect(say.join()).not.toMatch(/is a role/); }
  });
  it('--old-system-leads reaches plan, run and back, stands on the page, and belongs to no other word', async () => {
    const s = setUp(); const lines = [];
    const go = (...args) => { lines.length = 0; return main([...args, '--target', 'local', '--old-system-leads'], { say: (l) => lines.push(l), open: () => s.w.target, now: () => s.w.time, sleep: s.w.sleep }); };
    const out = path.join(dir, 'out');
    expect(await go('plan', '--out', out, '--api', s.from.api, '--site', s.from.site, '--api-repo', s.api.at, '--site-repo', s.site.at)).toBe(0);
    expect(fs.readFileSync(path.join(out, 'page.md'), 'utf8')).toMatch(/## Before you approve\n[^#]*- This release was started with --old-system-leads: the site may be without therapists and posts/);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'plan.json'), 'utf8')).said.oldSystemLeads).toBe(true);
    expect(page(await s.ask())).not.toContain('old-system-leads');

    // The made-up database says nothing, so the word is refused: that shows it arrived.
    s.w = createWorld();
    const file = path.join(dir, 'plan.json'); fs.writeFileSync(file, JSON.stringify(s.w.plan()));
    const nothing = [1, [expect.stringMatching(/^--old-system-leads does not count here: the database does not say/)]];
    expect([await go('run', '--plan', file, '--approved-by', 'asha'), lines]).toEqual(nothing);
    const good = (id, images) => s.w.files.set(`releases/${id}`, JSON.stringify({ id, kind: 'release', state: 'good', images, runningNow: images, back: { safe: true } }));
    good('r1', NEW); good('r2', OLD);
    expect([await go('back', '--approved-by', 'asha'), lines.slice(-1)]).toEqual(nothing);
    expect([await go('finish'), lines]).toEqual([1, [expect.stringMatching(/belongs to plan, run or back/)]]);
  });
  it('refuses a plan of another environment', async () => {
    const w = createWorld();
    await expect(run(w.ctx(), w.plan({ environment: 'staging' }), 'Maya')).rejects.toThrow(Refused);
  });
});

describe('the notes of this repository', () => {
  const at = path.join(ROOT, notes.FOLDER);
  const all = fs.readdirSync(at).map((file) => ({ file, note: JSON.parse(fs.readFileSync(path.join(at, file), 'utf8')) }));
  const migrations = fs.readdirSync(path.join(ROOT, 'supabase/migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => ({ name: f.slice(0, -4), sql: fs.readFileSync(path.join(ROOT, 'supabase/migrations', f), 'utf8') }));
  const named = new Set(all.flatMap((n) => n.note.migrations || []));

  it('are written right, and name every database change there is, and no other', () => {
    expect(all.flatMap(({ file, note }) => notes.wrongWith(note).map((x) => `${file}: ${x}`))).toEqual([]);
    expect(migrations.map((m) => m.name).filter((n) => !named.has(n))).toEqual([]);
    expect([...named].filter((n) => !migrations.some((m) => m.name === n))).toEqual([]);
    all.forEach(({ file }) => expect(file).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.json$/));
  });
  it('together: the old version stops first, the site goes first, going back is not safe, and only the refunds card is missing', () => {
    const t = notes.together(all, { waiting: migrations, named });
    expect(t).toMatchObject({ stopOldFirst: true, order: 'site first', pause: false, back: { safe: false, decides: 'the founder' } });
    expect(t.problems.filter((p) => !/being checked/.test(p))).toEqual([]);
  });
});

describe('reading a note and a database change', () => {
  it.each([
    [{ ...GOOD, swap: 'rolling' }, /swap must be one of/], [{ ...GOOD, backIsSafe: undefined }, /true or false/], [{ ...GOOD, backIsSafe: false }, /needs backWhy and decides/],
    [{ ...GOOD, site: { needs: null, order: 'together' } }, /needsWhy/], [{ ...GOOD, site: { needs: 'abcdef1' } }, /site.order/], [{ ...GOOD, sawp: 1 }, /not a field of a note: sawp/],
  ])('refuses %j', (note, why) => { expect(notes.wrongWith(note).join()).toMatch(why); });
  it('sees what can break the running version, and not what only a comment says', () => {
    expect(notes.risksOf('alter table a rename to b;')).toEqual(['renames something']);
    expect(notes.risksOf('-- alter table a drop column b;\n/* drop table c */ alter table a alter column b drop not null;')).toEqual([]);
  });
  it('finds one new thing to ask PostgREST for, never a trigger function', () => {
    expect(notes.newThing([{ sql: 'create or replace function public.f(a numeric(10,2)) returns jsonb' }])).toBe('f()');
    expect(notes.newThing([{ sql: 'create table if not exists public.t (id int);' }, { sql: 'create function g() returns trigger' }])).toBe('t');
    expect(notes.newThing([{ sql: "update a set b = 1;" }])).toBeNull();
  });
  it('one wants the site first and one the API: refused', () => {
    const of = (order) => ({ file: 'x', note: { ...GOOD, site: { needs: 'abcdef1', order } } });
    expect(notes.together([of('site first'), of('api first')]).problems).toHaveLength(1);
    expect(notes.together([of('site first'), of('together')])).toMatchObject({ problems: [], order: 'site first' });
  });
});

describe('the record', () => {
  it('hides the account, the image store, private addresses and sign-ins', () => {
    const text = mask(`123456789012.dkr.ecr.ap-south-1.amazonaws.com/koott-b arn:aws:x:123456789012: 10.0.3.4 172.20.1.1 192.168.1.9 db.abc.ap-south-1.rds.amazonaws.com ip-10-0-0-1.ec2.internal postgresql://me:secret@h/d`);
    expect(text).not.toMatch(/123456789012|10\.0\.3|172\.20|192\.168|rds\.amazonaws|ip-10|secret/);
    expect(mask('sha256:0123456789012abc 20261224-153012 127.0.0.1')).toBe('sha256:0123456789012abc 20261224-153012 127.0.0.1');
    expect(masked({ a: ['10.1.1.1'], n: 3, no: null })).toEqual({ a: ['<private address>'], n: 3, no: null });
  });
  it('gives a turn to one only, also between programs', async () => {
    const book = () => records(fileStore(dir), { every: () => () => {} });
    const got = await Promise.allSettled([1, 2, 3, 4].map((n) => book().take(`r${n}`, 0)));
    expect(got.filter((g) => g.status === 'fulfilled')).toHaveLength(1);
    expect((await book().unfinished()).alive).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'turns'))).toEqual(['000001.json']);
  });
});

describe('scripts/release-task.js', () => {
  const { has } = require('../scripts/release-task');
  it('reads PostgREST\'s own description', () => {
    const d = { definitions: { a: { properties: { b: {} } } }, paths: { '/rpc/f': {} } };
    expect(['a', 'a.b', 'f()'].map((x) => has(d, x))).toEqual([true, true, true]);
    expect(['c', 'a.c', 'g()', 'f'].map((x) => has(d, x))).toEqual([false, false, false, false]);
  });
});
