/**
 * A made-up place to release into (story 9.2): processes that start, answer, fall over and take time
 * to stop, a clock that jumps, and a log of every call. `world.broken` collects each moment at which
 * two of one kind were there, or the API and the jobs of two versions. `world.killAt = n` ends the releasing program at its nth call, before or
 * after the call had its effect; world.revive() is the next program on the same place.
 * `world.answers[<path>]` is the API's answer to that question, and `world.opened` what the new database says of the opening.
 */
const { records } = require('../../deploy/release/record');

const A = 'a'.repeat(40); const B = 'b'.repeat(40); const C = 'c'.repeat(40);
const image = (name, commit) => ({ ref: `x/${name}`, id: `sha256:${name}`, commit });
/** Before, and what comes. Site and API have a commit each. */
const OLD = { api: image('api-old', A), site: image('site-old', A) };
const NEW = { api: image('api-new', B), site: image('site-new', B) };
const LATER = { api: image('api-later', C), site: image('site-later', C) };
const SETTINGS = { NODE_ENV: 'test', SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_ANON_KEY: 'x', SUPABASE_SERVICE_ROLE_KEY: 'x', JWT_SECRET: 'x', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000' };

function createWorld({ behave = {}, first = false, stopMs = 4000 } = {}) {
  const w = { time: Date.parse('2026-12-24T12:00:00Z'), log: [], broken: [], calls: 0, dead: false, killAt: null, killAfter: false, procs: [], files: new Map(), behave, database: 'ok', answers: {}, opened: '', stopMs, stored: Object.keys(SETTINGS).map((name) => ({ app: 'koott-b', name, version: '1' })) };
  const commits = Object.fromEntries([OLD, NEW, LATER].flatMap((p) => Object.values(p)).map((i) => [i.id, i]));
  const present = (app) => w.procs.filter((p) => p.app === app && !(p.stopAt !== null && w.time >= p.stopAt + w.stopMs));
  const does = (p) => w.behave[p.id] || {};
  const alive = (p) => p.stopAt === null && !(does(p).dies !== undefined && w.time >= p.from + does(p).dies);
  const serves = (p) => alive(p) && w.time >= p.from + 3000 && !does(p).unhealthy;
  w.present = present;
  w.serving = (app) => present(app).filter(serves).map((p) => p.id);
  w.put = (app, img, release) => w.procs.push({ app, id: img.id, release, from: w.time - 10000, stopAt: null });
  if (!first) { w.put('api', OLD.api, 'r0'); w.put('site', OLD.site, 'r0'); w.put('jobs', OLD.api, 'r0'); }

  const effect = (name, fn) => async (...args) => {
    if (w.dead) throw new Error('killed');
    w.calls += 1;
    const kill = w.calls === w.killAt;
    if (kill && !w.killAfter) { w.dead = true; throw new Error('killed'); }
    const v = await fn(...args);
    if (name) w.log.push(name(...args));
    if (kill) { w.dead = true; throw new Error('killed'); }
    return v;
  };
  const store = {
    get: effect(null, async (n) => (w.files.has(n) ? JSON.parse(w.files.get(n)) : null)),
    put: effect(null, async (n, v) => { w.files.set(n, JSON.stringify(v)); }),
    create: effect(null, async (n, v) => { if (w.files.has(n)) return false; w.files.set(n, JSON.stringify(v)); return true; }),
    list: effect(null, async (f) => [...w.files.keys()].filter((k) => k.startsWith(`${f}/`)).map((k) => k.slice(f.length + 1)).sort()),
  };
  w.target = {
    environment: 'local', branch: 'work', indexed: true, overlaps: false, store, limits: {},
    ready: async () => [], checks: async () => ({ ok: null, said: 'not asked' }), settings: async () => SETTINGS, settingVersions: async () => structuredClone(w.stored), runningSettings: async () => SETTINGS, copyRuns: async () => false,
    build: async (app) => NEW[app], imageId: async (ref) => Object.values(commits).find((i) => i.ref === ref)?.id || null,
    running: effect(null, async (app) => { const p = present(app).at(-1); return p ? { id: p.id, release: p.release, alive: alive(p), said: alive(p) ? '' : 'exit 1' } : null; }),
    start: effect((app, i) => `start ${app} ${i.id.slice(7)}`, async (app, i, release) => {
      if (present(app).length) w.broken.push(`two of ${app} at ${w.time}`);
      // The old jobs do not know work that the new API saves, and could send a message twice (7.3).
      const other = { api: 'jobs', jobs: 'api' }[app];
      if (other && present(other).some((p) => p.id !== i.id)) w.broken.push(`${app} ${i.id} started beside ${other} of another version`);
      if (app === 'site' && !w.serving('api').length) w.broken.push('a site started while no API answered');
      w.procs.push({ app, id: i.id, release, from: w.time, stopAt: null });
    }),
    stop: effect((app) => `stop ${app}`, async (app) => { present(app).forEach((p) => { if (p.stopAt === null) p.stopAt = w.time; }); }),
    healthy: effect(null, async (app) => w.serving(app).length > 0),
    ask: effect(null, async (app, path) => {
      if (!w.serving(app).length) return { status: 0, text: '' };
      const p = present(app).find(serves);
      if (path === '/health') return { status: 200, text: JSON.stringify({ commit: (does(p).says || commits[p.id].commit).slice(0, 7) }) };
      if (app === 'api' && w.answers[path]) return w.answers[path];
      if (path === '/api/public/psychologists') return { status: 200, text: JSON.stringify({ data: { psychologists: [{ slug: 'asha' }] } }) };
      if (path.startsWith('/api/blogs')) return { status: 200, text: JSON.stringify({ data: { blogs: [{ slug: 'sleep' }] } }) };
      if (does(p).fails?.includes(path)) return { status: 500, text: '' };
      return { status: 200, text: does(p).empty ? 'nothing' : '<a href="/service-page/asha"> /post/sleep' };
    }),
    task: effect((i, args) => `task ${args.slice(1).join(' ')}`, async (i, args) => {
      if (args[1] === 'scripts/migrate.js' && w.says) return { where: 'CloudWatch, the log of x', ...w.says(args) };
      if (args[1] === 'scripts/migrate.js') return w.database === 'fails' ? { code: 1, out: '0099_x failed' } : { code: 0, out: 'done' };
      if (args.includes('knows')) return w.database === 'not loaded' ? { code: 1, out: 'The database API does not know x' } : { code: 0, out: 'ok' };
      if (args.includes('refresh')) return { code: 0, out: `The site draws its pages again.\n${w.opened}` };
      if (args.includes('opened')) return { code: 0, out: w.opened };
      return { code: 0, out: 'ok' };
    }),
    logs: effect(null, async () => 'started'),
  };
  w.sleep = async (ms) => { w.time += ms; };
  w.revive = () => { w.dead = false; w.killAt = null; w.time += 5 * 60000; };
  w.lines = [];
  w.ctx = () => ({ target: w.target, records: records(store, { now: () => w.time, every: () => () => {} }), say: (l) => w.lines.push(l), now: () => w.time, sleep: w.sleep, siteRepo: '/none' });
  w.plan = (more = {}) => ({
    problems: [], environment: 'local', commits: { api: B, site: B }, images: NEW, previous: first ? null : { release: 'r0', images: OLD }, turn: 0, migrations: ['0099_x'], ask: 'x', order: 'api first', pause: false,
    back: { safe: true }, said: {}, notes: [], stored: structuredClone(w.stored), ...more,
  });
  return w;
}

module.exports = { createWorld, OLD, NEW, LATER };
