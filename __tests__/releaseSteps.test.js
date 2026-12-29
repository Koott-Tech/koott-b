/**
 * Story 9.2: the steps of a release against a made-up place with its own clock
 * (support/releaseWorld.cjs). What matters most is checked in every test's end: never two APIs or two
 * jobs processes, and never the API of one version beside the jobs of another, not even while one is still stopping.
 */
const { run, back, finish, ending } = require('../deploy/release/release');
const { openTarget, lookOnly, METHODS } = require('../deploy/release/targets');
const { FRESH_SAYS } = require('../scripts/migrate');
const { OPENED_SAYS, HOLDS_NO } = require('../scripts/release-task');
const { createWorld, OLD, NEW, LATER } = require('./support/releaseWorld.cjs');

const UNSAFE = { safe: false, why: 'It could refund twice.', decides: 'the founder' };
let w;
const world = (options) => { w = createWorld(options); return w; };
const runs = () => ['api', 'site', 'jobs'].map((app) => w.serving(app).join('+') || '-');
const PAIR = (p) => [p.api.id, p.site.id, p.api.id];
const swaps = () => w.log.filter((l) => /^(start|stop) /.test(l));
afterEach(() => { expect(w.broken).toEqual([]); });

describe('a good release', () => {
  it('goes in the order of the story, and all three are new', async () => {
    world();
    const r = await run(w.ctx(), w.plan(), 'Maya');
    expect(r).toMatchObject({ state: 'good', approvedBy: 'Maya', images: NEW, previous: { images: OLD } });
    expect(w.log).toEqual(['task scripts/migrate.js', 'task scripts/release-task.js knows x', 'stop jobs', 'stop api', 'start api api-new', 'stop site', 'start site site-new',
      'task scripts/release-task.js refresh', 'start jobs api-new']);
    expect(runs()).toEqual(PAIR(NEW));
    expect(r.pauseSeconds).toBeLessThan(60);
    expect(ending(r).code).toBe(0);
  });
  it('changes the site first when a note says so, and stops the API before the database change when one asks for that', async () => {
    world();
    await run(w.ctx(), w.plan({ order: 'site first' }), 'Maya');
    expect(swaps()).toEqual(['stop jobs', 'stop site', 'start site site-new', 'stop api', 'start api api-new', 'start jobs api-new']);
    expect(w.broken).toEqual([]);
    world();
    await run(w.ctx(), w.plan({ pause: true }), 'Maya');
    expect(w.log.slice(0, 3)).toEqual(['stop jobs', 'stop api', 'task scripts/migrate.js']);
  });
  it('the first one of all has nothing to stop', async () => {
    world({ first: true });
    expect((await run(w.ctx(), w.plan(), 'Maya')).state).toBe('good');
    expect(swaps()).toEqual(['start api api-new', 'start site site-new', 'start jobs api-new']);
  });
});

describe('a bad release goes back by itself', () => {
  it.each([
    ['a site that does not start', { 'sha256:site-new': { dies: 0 } }, /the site stopped by itself/],
    ['an API that answers unhealthy', { 'sha256:api-new': { unhealthy: true } }, /the API did not become healthy within 90 s/],
    ['an API that names another commit', { 'sha256:api-new': { says: 'fffffff' } }, /names the commit fffffff/],
    ['an API that falls over after a minute', { 'sha256:api-new': { dies: 60000 } }, /the API stopped by itself|the jobs process stopped by itself/],
    ['a home page without therapists', { 'sha256:site-new': { empty: true } }, /the home page lists no therapist/],
  ])('%s', async (_, behave, why) => {
    world({ behave });
    const r = await run(w.ctx(), w.plan(), 'Maya');
    expect(r.state).toBe('went back');
    expect(r.reason).toMatch(why);
    expect(runs()).toEqual(PAIR(OLD));
    expect(r.backSeconds).toBeLessThan(300);
    expect(ending(r)).toMatchObject({ code: 2, lines: [expect.stringMatching(/^Went back: /)] });
  });
  // A wrong stored setting does this: both versions read the same ones.
  it.each(['api', 'site'])('the old %s does not become healthy either: it never says that the previous three run', async (app) => {
    world({ behave: { [`sha256:${app}-new`]: { unhealthy: true }, [`sha256:${app}-old`]: { unhealthy: true } } });
    const plan = w.plan();
    const r = await run(w.ctx(), plan, 'Maya');
    expect([r.state, ending(r).code]).toEqual(['needs a person', 3]);
    expect(ending(r).lines.join(' ')).toMatch(/^KOOTT MAY BE CLOSED/);
    // The same again, as long as it is not healthy; and once it is, it ends well.
    expect((await finish(w.ctx(), { approvedBy: 'Ravi' })).state).toBe('needs a person');
    w.behave = {};
    expect((await finish(w.ctx(), { approvedBy: 'Ravi' })).state).toBe('went back');
    expect(runs()).toEqual(PAIR(OLD));
  });
  it('jobs that do not start', async () => {
    world();
    const { start } = w.target;
    w.target.start = async (app, i, r) => { await start(app, i, r); if (app === 'jobs' && i === NEW.api) w.present('jobs').at(-1).stopAt = w.time; };
    const r = await run(w.ctx(), w.plan(), 'Maya');
    expect(r.state).toBe('went back');
    expect(r.reason).toMatch(/the jobs process stopped by itself|gone/);
    expect(runs()).toEqual(PAIR(OLD));
  });
  it.each(['fails', 'not loaded'])('a database change that %s: the old version is never touched', async (database) => {
    world();
    w.database = database;
    const r = await run(w.ctx(), w.plan({ back: UNSAFE }), 'Maya');
    expect(r.state).toBe('not changed');
    expect(swaps()).toEqual([]);
    expect(runs()).toEqual(PAIR(OLD));
  });
  it('a failed database change is named, and its text stays out of what everybody can read', async () => {
    world();
    const text = 'waiting for 0099_x.sql\nFAILED 0099_x.sql: employee number 4711 of asha@example.invalid is there twice, Key (email)=("asha")\nIt was undone.';
    w.target.task = async () => ({ code: 1, out: text, where: 'CloudWatch, task 1' });
    const r = await run(w.ctx(), w.plan(), 'Maya');
    expect(r.reason).toBe('the database changes did not go in: 0099_x failed. The full text is in CloudWatch, task 1');
    expect(JSON.stringify([w.lines, [...w.files.values()], ending(r)])).not.toMatch(/4711|example\.invalid|email/);
  });
  it('an old API that never ends: no second one is started, and a person is called', async () => {
    world({ stopMs: 1e9 });
    const r = await run(w.ctx(), w.plan(), 'Maya');
    expect(r.state).toBe('needs a person');
    expect(w.log.filter((l) => l.startsWith('start'))).toEqual([]);
    expect(ending(r).code).toBe(3);
  });
  it('the first one of all: nothing is left running', async () => {
    world({ first: true, behave: { 'sha256:site-new': { dies: 0 } } });
    expect((await run(w.ctx(), w.plan(), 'Maya')).state).toBe('nothing runs');
    expect(runs()).toEqual(['-', '-', '-']);
  });
});

describe('a place that says whether a container was made at all', () => {
  /** The made-up place knows no such thing, as the local target: here it says so for `ms` after each start of the API. */
  const slow = (ms) => {
    world();
    const { running, start } = w.target; let at;
    w.target.start = async (app, ...more) => { await start(app, ...more); if (app === 'api') at = w.time; };
    w.target.running = async (app) => { const is = await running(app); return is && app === 'api' && at !== undefined && w.time < at + ms ? { ...is, made: false } : is && { ...is, made: true }; };
    w.target.again = async (app) => { w.log.push(`again ${app}`); return true; };
  };
  it('the time to become healthy counts from the container, and it is asked for twice at most', async () => {
    slow(400000);
    expect((await run(w.ctx(), w.plan(), 'Maya')).state).toBe('good');
    expect(w.log.filter((l) => l.startsWith('again'))).toEqual(['again api', 'again api']);
  });
  it('an asking that is refused ends nothing: the container may still come', async () => {
    slow(100000);
    w.target.again = async () => { throw new Error('AWS refused ecs update-service (ThrottlingException)'); };
    expect((await run(w.ctx(), w.plan(), 'Maya')).state).toBe('good');
    expect(w.lines.join()).toMatch(/could not be asked again: AWS refused/);
  });
  it('none within 480 s: its own words', async () => {
    slow(1e9);
    expect((await run(w.ctx(), w.plan(), 'Maya')).reason).toBe('AWS created no container for the API within 480 s');
  });
});

describe('where going back is not safe', () => {
  it('bookings stay paused once the new API has started, and it says who decides', async () => {
    world({ behave: { 'sha256:api-new': { unhealthy: true } } });
    const r = await run(w.ctx(), w.plan({ back: UNSAFE }), 'Maya');
    expect(r.state).toBe('waiting for a decision');
    expect(w.log).not.toContain('start api api-old');
    expect(w.present('api')).toEqual([]);
    expect(w.present('jobs')).toEqual([]);
    expect(ending(r).code).toBe(3);
    expect(ending(r).lines.join(' ')).toMatch(/BOOKINGS ARE PAUSED.*It could refund twice.*the founder decides/);
  });
  it.each([
    ['a corrected release fails at its database change', async (plan) => { w.database = 'fails'; return run(w.ctx(), plan, 'Maya'); }],
    ['a corrected release is killed and undone', async (plan) => { w.killAt = w.calls + 25; await run(w.ctx(), plan, 'Maya').catch(() => {}); w.revive(); return finish(w.ctx(), { approvedBy: 'Ravi', undo: true }); }],
    ['going back, once decided, fails as well', async () => { w.behave[OLD.api.id] = { unhealthy: true }; return back(w.ctx(), { approvedBy: 'Maya', decidedBy: 'the founder' }); }],
  ])('the old API never starts by itself after a stop: %s', async (_, next) => {
    world({ behave: { 'sha256:api-new': { unhealthy: true } } });
    w.files.set('releases/20261201-000000-old', JSON.stringify({ id: '20261201-000000-old', kind: 'release', state: 'good', images: OLD, runningNow: OLD, back: { safe: true }, steps: [] }));
    await run(w.ctx(), w.plan({ back: UNSAFE }), 'Maya');
    w.time += 60000; w.log.length = 0;
    const r = await next(w.plan({ commits: { api: LATER.api.commit, site: LATER.site.commit }, images: LATER, back: UNSAFE, newStarted: true, turn: 1 }));
    expect(r.state).toBe('waiting for a decision');
    expect([w.present('api'), w.present('jobs')]).toEqual([[], []]);
    expect(ending(r)).toMatchObject({ code: 3, lines: [expect.stringMatching(/^Stopped: /), expect.stringMatching(/^BOOKINGS ARE PAUSED/), expect.stringMatching(/^The site was not changed and stays/), expect.stringMatching(/^the founder decides/)] });
    expect(ending(r).lines.join()).not.toMatch(/old version ran/);
    // And the next one still knows it.
    w.time += 60000;
    await expect(back(w.ctx(), { approvedBy: 'Maya' })).rejects.toThrow(/not safe/);
  });
  it('before the new API has started it still goes back', async () => {
    world({ behave: { 'sha256:site-new': { dies: 0 } } });
    const r = await run(w.ctx(), w.plan({ back: UNSAFE, order: 'site first' }), 'Maya');
    expect(r.state).toBe('went back');
    expect(runs()).toEqual(PAIR(OLD));
  });
});

describe('a run that is killed', () => {
  // Every call the program makes, before and after the call had its effect.
  const everywhere = async ({ behave = {}, plan = {}, undo }) => {
    world({ behave });
    await run(w.ctx(), w.plan(plan), 'Maya');
    const total = w.calls;
    const ends = {};
    let closed = 0;
    for (const killAfter of [false, true]) {
      for (let n = 1; n <= total; n += 1) {
        world({ behave });
        Object.assign(w, { killAt: n, killAfter });
        await run(w.ctx(), w.plan(plan), 'Maya').catch(() => {});
        w.revive();
        const where = `killed ${killAfter ? 'after' : 'before'} call ${n} of ${total}`;
        const written = JSON.parse([...w.files].find(([k]) => k.startsWith('releases/'))?.[1] || '{}').state;
        const had = w.files.size && !['running', 'going back', undefined].includes(written) && (await w.ctx().records.unfinished()) ? written : null;
        if (had) closed += 1;
        const before = w.log.length;
        const r = await finish(w.ctx(), { approvedBy: 'Ravi', undo });
        expect([where, w.broken]).toEqual([where, []]);
        // One that had ended already is only closed: nothing is started, stopped or written anew.
        if (had) expect([where, r.state, r.finishedBy, w.log.slice(before)]).toEqual([where, had, undefined, []]);
        else if (r) expect([where, r.finishedBy]).toEqual([where, ['Ravi']]);
        const state = r ? r.state : 'nothing to finish';
        ends[state] = (ends[state] || 0) + 1;
        const wanted = { good: NEW, 'went back': OLD, 'not changed': OLD }[state];
        if (wanted) expect([where, state, runs()]).toEqual([where, state, PAIR(wanted)]);
        if (state === 'waiting for a decision') expect([where, w.present('api').length, w.present('jobs').length]).toEqual([where, 0, 0]);
        // Killed before it began or after it ended: one whole version runs, or bookings are paused as the record says.
        if (!r) expect([where, [PAIR(OLD), PAIR(NEW), ...(plan.back ? [['-', OLD.site.id, '-']] : [])].map(String).includes(String(runs()))]).toEqual([where, true]);
        expect(await finish(w.ctx(), { approvedBy: 'Ravi' })).toBeNull();
      }
    }
    expect(closed).toBeGreaterThan(0);
    return ends;
  };
  it('at any point: finish ends it', async () => {
    const ends = await everywhere({});
    expect(Object.keys(ends).sort()).toEqual(['good', 'nothing to finish']);
    expect(ends.good).toBeGreaterThan(100);
  });
  it('at any point: finish --undo puts the old three back', async () => {
    const ends = await everywhere({ undo: true });
    expect(Object.keys(ends).sort()).toEqual(['good', 'not changed', 'nothing to finish', 'went back']);
    expect(ends.good).toBeLessThan(5); // it had ended: a good release is not undone by closing its turn
  });
  it('at any point of a bad release, also while it goes back', async () => {
    const ends = await everywhere({ behave: { 'sha256:site-new': { dies: 0 } } });
    expect(Object.keys(ends).sort()).toEqual(['nothing to finish', 'went back']);
  });
  it('at any point, where going back is not safe', async () => {
    const ends = await everywhere({ behave: { 'sha256:api-new': { unhealthy: true } }, plan: { back: UNSAFE } });
    expect(Object.keys(ends).sort()).toEqual(['nothing to finish', 'waiting for a decision']);
  });
  it('and wakes up again after another took over: it changes nothing more', async () => {
    world();
    const { sleep } = w;
    let other;
    const ctx = w.ctx();
    ctx.sleep = async (ms) => {
      if (!other && w.log.includes('stop api')) { w.time += 5 * 60000; other = await finish(w.ctx(), { approvedBy: 'Ravi' }); w.mark = w.log.length; }
      await sleep(ms);
    };
    await expect(run(ctx, w.plan(), 'Maya')).rejects.toThrow(/taken over/);
    expect(other.state).toBe('good');
    expect(w.log.length).toBe(w.mark);
    expect(runs()).toEqual(PAIR(NEW));
  });
  // A Mac that slept: the program goes on where it was, at any look it took, and another has finished meanwhile.
  it('and wakes up at any later look: it changes nothing more', async () => {
    let looks = 0; let woke = 0;
    for (let at = 0; at <= looks; at += 1) { // 0: nobody sleeps, which counts the looks
      world();
      let n = 0; let mark = null;
      const ctx = w.ctx();
      ctx.target = { ...w.target };
      for (const look of ['running', 'healthy', 'ask', 'logs']) {
        ctx.target[look] = async (...args) => {
          const seen = await w.target[look](...args);
          n += 1;
          if (n === at && (await ctx.records.unfinished())) { w.time += 5 * 60000; await finish(w.ctx(), { approvedBy: 'Ravi', undo: true }); mark = w.log.length; }
          return seen;
        };
      }
      const got = await run(ctx, w.plan(), 'Maya').catch((err) => err);
      looks = Math.max(looks, n);
      if (mark === null) continue;
      woke += 1;
      expect([at, got.message]).toEqual([at, expect.stringMatching(/taken over/)]);
      expect([at, w.log.slice(mark), w.broken, runs()]).toEqual([at, [], [], PAIR(OLD)]);
      expect([at, (await ctx.records.history())[0].state]).toEqual([at, expect.stringMatching(/went back|not changed/)]);
    }
    expect(woke).toBeGreaterThan(20);
  });
});

describe('only one at a time', () => {
  it('two started together: one runs, the other is refused', async () => {
    world();
    const [one, two] = await Promise.allSettled([run(w.ctx(), w.plan(), 'Maya'), run(w.ctx(), w.plan(), 'Ravi')]);
    expect([one.status, two.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(w.log.filter((l) => l.startsWith('start api'))).toHaveLength(1);
  });
  it('one that lives is not finished by another, and a plan from before another release is refused', async () => {
    world();
    Object.assign(w, { killAt: 40 });
    await run(w.ctx(), w.plan(), 'Maya').catch(() => {});
    w.dead = false; w.killAt = null;
    await expect(finish(w.ctx(), { approvedBy: 'Ravi' })).rejects.toThrow(/may still be running/);
    await expect(run(w.ctx(), w.plan(), 'Ravi')).rejects.toThrow(/Only one runs at a time/);
    w.revive();
    await expect(run(w.ctx(), w.plan(), 'Ravi')).rejects.toThrow(/stopped half way/);
    await finish(w.ctx(), { approvedBy: 'Ravi' });
    await expect(run(w.ctx(), w.plan(), 'Ravi')).rejects.toThrow(/another release after this plan/);
  });
  it('refuses when a setting was added, removed or changed after the page, and names them', async () => {
    world();
    const p = w.plan();
    w.stored = w.stored.filter((s) => s.name !== 'NODE_ENV').map((s) => (s.name === 'JWT_SECRET' ? { ...s, version: '2' } : s)).concat({ app: 'the site', name: 'CONTACT_TO', version: '1' });
    await expect(run(w.ctx(), p, 'Maya')).rejects.toThrow(/- Setting CONTACT_TO of the site was added.*\n- Setting JWT_SECRET of koott-b was changed.*\n- Setting NODE_ENV of koott-b was removed/);
    await expect(run(w.ctx(), w.plan({ stored: undefined }), 'Maya')).rejects.toThrow(/was added after the page/);
    expect(w.log).toEqual([]);
  });
  it('refuses other images, and a plan with problems', async () => {
    world();
    await expect(run(w.ctx(), w.plan({ images: { ...NEW, api: { ...NEW.api, id: 'sha256:other' } } }), 'Maya')).rejects.toThrow(/not there any more/);
    await expect(run(w.ctx(), w.plan({ problems: ['x'] }), 'Maya')).rejects.toThrow(/not ready/);
    expect(w.log).toEqual([]);
  });
});

describe('going back by choice', () => {
  const two = async (more) => {
    world();
    const ids = [(await run(w.ctx(), w.plan(), 'Maya')).id];
    w.time += 60000;
    const previous = { release: ids[0], images: NEW };
    ids.push((await run(w.ctx(), w.plan({ commits: { api: LATER.api.commit, site: LATER.site.commit }, images: LATER, previous, turn: 1, ...more }), 'Maya')).id);
    w.time += 60000;
    w.log.length = 0;
    return ids;
  };
  it('runs the pair before it, without the database and without building', async () => {
    const [first] = await two();
    expect(await back(w.ctx(), {})).toBeNull();
    expect(w.log).toEqual([]);
    const r = await back(w.ctx(), { approvedBy: 'Maya' });
    expect(r).toMatchObject({ kind: 'back', state: 'good', images: NEW });
    expect(w.log.filter((l) => l.startsWith('task'))).toEqual([]);
    expect(runs()).toEqual(PAIR(NEW));
    await expect(back(w.ctx(), { to: first, approvedBy: 'Maya' })).rejects.toThrow(/is what runs now/);
    await expect(back(w.ctx(), { to: 'made-up', approvedBy: 'Maya' })).rejects.toThrow(/no such release/);
  });
  it('a pair that went out twice stays unsafe to go back over, when only its first release said so', async () => {
    const [, second] = await two({ back: UNSAFE });
    await run(w.ctx(), w.plan({ commits: { api: LATER.api.commit, site: LATER.site.commit }, images: LATER, previous: { release: second, images: LATER }, turn: 2 }), 'Maya');
    w.time += 60000; w.log.length = 0;
    await expect(back(w.ctx(), { approvedBy: 'Maya' })).rejects.toThrow(/not safe.*the founder decides/);
    expect(w.log).toEqual([]);
  });
  it('from paused bookings: to the pair that ran before the stop, not to a newer one that was left on purpose', async () => {
    await two();
    await back(w.ctx(), { approvedBy: 'Maya' }); // LATER was not wanted: NEW runs again
    w.time += 60000;
    const bad = { api: { ref: 'x/api-later', id: LATER.api.id, commit: LATER.api.commit }, site: OLD.site };
    w.behave[LATER.api.id] = { unhealthy: true };
    const r = await run(w.ctx(), w.plan({ commits: { api: bad.api.commit, site: bad.site.commit }, images: bad, previous: { release: 'x', images: NEW }, turn: 3, back: UNSAFE }), 'Maya');
    expect(r.state).toBe('waiting for a decision');
    w.behave = {}; w.time += 60000;
    expect(await back(w.ctx(), { approvedBy: 'Maya', decidedBy: 'the founder' })).toMatchObject({ state: 'good', images: NEW });
    expect(runs()).toEqual(PAIR(NEW));
  });
  it('over a release that is not safe to go back over: only with the name of who decided', async () => {
    await two({ back: UNSAFE });
    await expect(back(w.ctx(), { approvedBy: 'Maya' })).rejects.toThrow(/not safe.*the founder decides/);
    expect(w.log).toEqual([]);
    const r = await back(w.ctx(), { approvedBy: 'Maya', decidedBy: 'the founder' });
    expect(r).toMatchObject({ state: 'good', said: { decidedBy: 'the founder' } });
  });
});

describe('a target', () => {
  it('has every method, on this Mac too, and changes nothing without an approval', async () => {
    world();
    expect(METHODS.filter((m) => typeof w.target[m] !== 'function')).toEqual([]);
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-target-'));
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ name: 'x', network: 'x', folder: dir, ports: {}, env: { api: {}, site: {}, jobs: {} } }));
    const local = openTarget('local', { stack: path.join(dir, 's.json') });
    // Its marks: the same for the same value, another for another one, and nothing that tells the value.
    const marks = async (LIVE_JOBS) => { fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ name: 'x', network: 'x', folder: dir, ports: {}, env: { api: { LIVE_JOBS }, site: {}, jobs: {} } })); return local.settingVersions(); };
    const [on, again, off] = [await marks('on'), await marks('on'), await marks('off')];
    expect(on).toEqual([{ app: 'koott-b', name: 'LIVE_JOBS', version: expect.stringMatching(/^[0-9a-f]{16}$/) }]);
    expect([again, off[0].version === on[0].version]).toEqual([on, false]);
    fs.rmSync(dir, { recursive: true });
    expect(METHODS.filter((m) => typeof local[m] !== 'function')).toEqual([]);
    const looks = lookOnly(w.target);
    await expect(looks.start('api')).rejects.toThrow(/Nobody has approved/);
    await expect(looks.stop('api')).rejects.toThrow(/Nobody has approved/);
    await expect(looks.task(OLD.api, ['node', 'scripts/migrate.js'])).rejects.toThrow(/Nobody has approved/);
    await looks.task(OLD.api, ['node', 'scripts/migrate.js', '--status']);
  });
  it('is only the one that the call names', () => {
    world();
    expect(() => openTarget(undefined)).toThrow(/Say which environment/);
    expect(() => openTarget('demo')).toThrow(/Say which environment/);
  });
});

describe('koott_fresh and the page of a release', () => {
  const secret = 'postgresql://koott_owner:made-up-word@10.0.3.4:5432/koott_fresh';
  const command = `node deploy/release/once.js migrate-fresh --target local --commit ${NEW.api.commit}`;
  const record = (r) => JSON.parse(w.files.get(`releases/${r.id}`));
  it.each([[false], [true]])('behind: the release is good, and says so in the run, at its end and in the record (pause: %s)', async (pause) => {
    world();
    w.says = () => ({ code: 0, out: `applied 0099_x.sql\nFAILED 0099_x.sql: ${secret}\n${FRESH_SAYS.behind}` });
    const r = await run(w.ctx(), w.plan({ pause }), 'Maya');
    expect(r.state).toBe('good');
    expect(runs()).toEqual(PAIR(NEW));
    const loud = [expect.stringContaining(command)];
    expect([w.lines.filter((l) => l.startsWith('KOOTT_FRESH IS BEHIND')), record(r).warnings]).toEqual([loud, loud]);
    expect(ending(r)).toEqual({ code: 0, lines: [expect.stringMatching(/^Good\./), ...loud] });
    expect(JSON.stringify([w.lines, record(r)])).not.toMatch(/made-up-word|10\.0\.3|koott_owner/);
  });
  it('stopped: the release fails with a fixed sentence that names koott_fresh and its parameter', async () => {
    world();
    w.says = () => ({ code: 1, out: `FAILED 0099_x.sql: ${secret}\n${FRESH_SAYS.stopped}` });
    const r = await run(w.ctx(), w.plan(), 'Maya');
    expect([r.state, r.reason]).toEqual(['not changed', expect.stringMatching(/koott_fresh did not get them, and koott was not touched\. .*task\/FRESH_DATABASE_URL.*CloudWatch/)]);
    expect(r.reason).not.toMatch(/0099|made-up-word|none was begun/);
    expect(runs()).toEqual(PAIR(OLD));
  });
  it('a line that only holds those words is not that line', async () => {
    world();
    w.says = () => ({ code: 0, out: `NOTICE: ${FRESH_SAYS.behind}` });
    expect((await run(w.ctx(), w.plan(), 'Maya')).warnings).toBeUndefined();
  });
  it('the word of a person reaches migrate.js, also when `finish` does it, and an earlier warning goes when all is well', async () => {
    const said = { freshMayWait: 'x. Decided by: the founder' };
    world();
    let out = FRESH_SAYS.behind;
    w.says = () => ({ code: 0, out });
    w.killAt = null;
    const at = w.target.task; let dead = false;
    w.target.task = async (...a) => { const got = await at(...a); if (!dead && a[1].includes('knows')) { dead = true; w.dead = true; throw new Error('killed'); } return got; };
    await expect(run(w.ctx(), w.plan({ said }), 'Maya')).rejects.toThrow();
    w.revive();
    out = 'Nothing to apply';
    const r = await finish(w.ctx(), { approvedBy: 'Maya' });
    expect(w.log.filter((l) => l.includes('migrate.js'))).toEqual(Array(2).fill('task scripts/migrate.js --fresh-may-wait'));
    expect([r.state, r.warnings, record(r).warnings]).toEqual(['good', undefined, undefined]);
  });
});

it.each([['fails', undefined], ['not loaded', true]])('the record says whether the database changes went in, also when their step did not end: %s', async (database, went) => {
  world();
  w.database = database;
  const r = await run(w.ctx(), w.plan(), 'Maya');
  expect([r.state, r.steps.find((s) => s.step === 'The database changes').seconds, JSON.parse(w.files.get(`releases/${r.id}`)).changesWentIn]).toEqual(['not changed', undefined, went]);
});

describe('no therapist and no post yet: the releases in production before the opening', () => {
  const THERAPISTS = '/api/public/psychologists'; const POSTS = '/api/blogs?limit=50';
  const none = (key) => ({ status: 200, text: JSON.stringify({ data: { [key]: [] } }) });
  /** An empty database in production, as the first release finds it. */
  const NOTHING = Object.values(HOLDS_NO);
  const empty = ({ opened = OPENED_SAYS.never, holdsNo = NOTHING, environment = 'production', ...options } = {}) => {
    world({ first: true, ...options });
    // The settings are looked at as on a Mac: here only the steps matter, and they begin with the first line of the log.
    Object.defineProperty(w.target, 'environment', { get: () => (w.log.length ? environment : 'local') });
    Object.assign(w, { opened: [opened, ...holdsNo].join('\n'), answers: { [THERAPISTS]: none('psychologists'), [POSTS]: none('blogs') } });
    return w.plan();
  };
  const warned = [expect.stringMatching(/^NO THERAPIST IS ON THE SITE\. .*never opened.*release-task\.js shown$/), expect.stringMatching(/^NO POST IS ON THE SITE\. /)];
  const failed = (r, why) => { expect([r.state, ending(r).code]).toEqual(['nothing runs', 3]); expect(r.reason).toMatch(why); expect(r.warnings).toBeUndefined(); };

  it('empty and never opened: it is good, and says so in the run, at its end and in the record', async () => {
    const plan = empty();
    const r = await run(w.ctx(), plan, 'Maya');
    expect(r.state).toBe('good');
    expect(runs()).toEqual(PAIR(NEW));
    expect(JSON.parse(w.files.get(`releases/${r.id}`)).warnings).toEqual(warned);
    expect(w.lines.filter((l) => l.startsWith('NO '))).toEqual(warned);
    expect(ending(r)).toEqual({ code: 0, lines: [expect.stringMatching(/^Good\./), ...warned] });
  });
  it('after the copy only the posts are missing: only they are passed over', async () => {
    const plan = empty();
    delete w.answers[THERAPISTS];
    expect(await run(w.ctx(), plan, 'Maya')).toMatchObject({ state: 'good', warnings: [warned[1]] });
  });
  it.each([
    ['the site was opened', { opened: OPENED_SAYS.opened }],
    ['nobody knows whether it was opened', { opened: OPENED_SAYS.unknown }],
    ['the task says nothing of it, as an older image', { opened: '' }],
    ['a line only holds those words', { opened: `NOTICE: ${OPENED_SAYS.never}` }],
    ['Koott went back to the old system, and nobody says so', { opened: OPENED_SAYS.returned }],
    ['the database holds therapists that this version does not list', { holdsNo: [HOLDS_NO.posts] }],
    ['staging', { environment: 'staging' }],
    ['a Mac', { environment: 'local' }],
  ])('as strict as ever: %s', async (_, how) => { const plan = empty(how); failed(await run(w.ctx(), plan, 'Maya'), /^the home page lists no therapist within/); });
  it.each([
    ['the API answers an error', { status: 500, text: '{"success":false}' }],
    ['an error with an empty list', { ...none('psychologists'), status: 503 }],
    ['the API does not answer', { status: 0, text: '' }],
    ['no JSON', { status: 200, text: '<html>' }],
    ['another answer', { status: 200, text: '{"data":{}}' }],
    ['a therapist without an address', { status: 200, text: '{"data":{"psychologists":[{"slug":null}]}}' }],
    ['a therapist whom the page does not show', { status: 200, text: '{"data":{"psychologists":[{"slug":"ravi"}]}}' }],
  ])('a list that is not simply empty fails on the first release too: %s', async (_, answer) => {
    const plan = empty();
    w.answers[THERAPISTS] = answer;
    failed(await run(w.ctx(), plan, 'Maya'), /^the home page lists no therapist within/);
  });
  it.each([['/', /^the home page did not answer/], ['/sitemap.xml', /^the sitemap did not answer/], ['/blog', /^the blog page did not answer/]])('the new site still has to answer %s', async (path, why) => {
    const plan = empty({ behave: { 'sha256:site-new': { fails: [path] } } });
    const r = await run(w.ctx(), plan, 'Maya');
    expect([r.state, r.reason]).toEqual(['nothing runs', expect.stringMatching(why)]);
  });
  it('an earlier release found the site opened: a database that says never is another one, after a return or by mistake', async () => {
    const plan = empty({ first: false, opened: OPENED_SAYS.opened });
    w.answers = {};
    const before = await run(w.ctx(), plan, 'Maya');
    expect(before).toMatchObject({ state: 'good', wasOpened: true });
    Object.assign(w, { opened: [OPENED_SAYS.never, ...NOTHING].join('\n'), answers: { [THERAPISTS]: none('psychologists') }, time: w.time + 60000 });
    w.log.length = 0;
    const r = await run(w.ctx(), w.plan({ turn: 1, commits: { api: LATER.api.commit, site: LATER.site.commit }, images: LATER, previous: { release: before.id, images: NEW } }), 'Maya');
    expect([r.state, r.reason]).toEqual(['went back', expect.stringMatching(/lists no therapist/)]);
  });
  it.each([[OPENED_SAYS.never, 'good'], [OPENED_SAYS.opened, 'went back']])('going back by choice asks for itself: %s', async (opened, state) => {
    empty({ first: false, opened });
    const good = (id, images) => w.files.set(`releases/${id}`, JSON.stringify({ id, kind: 'release', state: 'good', images, runningNow: images, back: { safe: true }, steps: [] }));
    good('20261201-000000-later', LATER); good('20261202-000000-old', OLD);
    const r = await back(w.ctx(), { approvedBy: 'Maya' });
    expect([r.state, w.log.filter((l) => l.endsWith('opened')).length]).toEqual([state, 1]);
  });
  it('the database holds posts that this version does not list: strict for them alone', async () => {
    const plan = empty({ holdsNo: [HOLDS_NO.therapists] });
    const r = await run(w.ctx(), plan, 'Maya');
    expect([r.state, r.reason, r.warnings]).toEqual(['nothing runs', expect.stringMatching(/^the sitemap lists no post within/), [warned[0]]]);
  });

  describe('the word that is missing is asked for before anything changes', () => {
    /** As on AWS: production from the moment the settings were looked at. */
    const go = async ({ opened, holdsNo = NOTHING, wasOpened = true, said = {} }) => {
      world();
      let is = 'local';
      Object.defineProperty(w.target, 'environment', { get: () => is });
      w.target.setUp = async () => { is = 'production'; return null; };
      Object.assign(w, { opened: [opened, ...holdsNo].join('\n'), answers: { [THERAPISTS]: none('psychologists'), [POSTS]: none('blogs') } });
      w.files.set('releases/20261202-000000-old', JSON.stringify({ id: '20261202-000000-old', kind: 'release', state: 'good', wasOpened, images: OLD, runningNow: OLD, back: { safe: true }, steps: [] }));
      return run(w.ctx(), w.plan({ said }), 'Maya');
    };
    it.each([['Koott went back', { opened: OPENED_SAYS.returned }, 'no therapist and no post'], ['a new database after an opening', { opened: OPENED_SAYS.never, holdsNo: [HOLDS_NO.posts] }, 'no post']])('%s: refused, with what to do', async (_, how, what) => {
      await expect(go(how)).rejects.toThrow(`The database holds ${what} to list, though the site was opened to clients before. Nothing was changed. If the old system leads now, that has to be said: start the workflow Release for production with old_system_leads ticked`);
      expect([w.log, w.files.size, runs()]).toEqual([['task scripts/release-task.js opened'], 1, PAIR(OLD)]);
    });
    it.each([
      ['never opened', { opened: OPENED_SAYS.never, wasOpened: false }, 'good'],
      ['the word was said', { opened: OPENED_SAYS.returned, said: { oldSystemLeads: true } }, 'good'],
      // Not the word is missing there: as strict as before, and it goes back.
      ['the site is open', { opened: OPENED_SAYS.opened }, 'went back'],
      ['an image that does not know the question', { opened: '', holdsNo: [] }, 'went back'],
    ])('not when %s', async (_, how, state) => { expect((await go(how)).state).toBe(state); });
  });

  describe('--old-system-leads', () => {
    const word = { oldSystemLeads: true };
    const passed = [expect.stringMatching(/^NO THERAPIST .*the database holds none\. That passes only because the old system leads: whoever started this said so/), expect.stringMatching(/^NO POST /)];
    /** One that found the site opened, and then LATER, OLD. The site is empty now. */
    const after = (opened, options = {}) => {
      const plan = empty({ first: false, opened, ...options });
      const good = (id, images) => w.files.set(`releases/${id}`, JSON.stringify({ id, kind: 'release', state: 'good', wasOpened: true, images, runningNow: images, back: { safe: true }, steps: [] }));
      good('20261201-000000-later', LATER); good('20261202-000000-old', OLD);
      return plan;
    };
    it.each([['Koott went back', OPENED_SAYS.returned], ['another try in a new database', OPENED_SAYS.never]])('%s: with the word it is good, says so, and the record keeps it', async (_, opened) => {
      after(opened);
      const r = await run(w.ctx(), w.plan(), 'Maya', word);
      expect(r).toMatchObject({ state: 'good', said: word, warnings: passed });
      expect(JSON.parse(w.files.get(`releases/${r.id}`))).toMatchObject({ said: word, warnings: passed });
    });
    it('a return that a release found stays in its record, as an opening does', async () => {
      after(OPENED_SAYS.returned);
      expect((await run(w.ctx(), w.plan(), 'Maya', word)).wasOpened).toBe(true);
      after(OPENED_SAYS.never);
      expect((await run(w.ctx(), w.plan(), 'Maya', word)).wasOpened).toBeUndefined();
    });
    it('said to `plan`, it need not be said again', async () => {
      after(OPENED_SAYS.returned);
      expect(await run(w.ctx(), w.plan({ said: word }), 'Maya')).toMatchObject({ state: 'good', warnings: passed });
    });
    it('back takes it too, and asks with the image that runs: the older one may not know the question', async () => {
      after(OPENED_SAYS.returned);
      const asked = []; const { task } = w.target;
      w.target.task = (i, args, o) => { if (args.includes('opened')) asked.push(i.id); return task(i, args, o); };
      expect(await back(w.ctx(), { approvedBy: 'Maya', ...word })).toMatchObject({ state: 'good', kind: 'back', said: word, warnings: passed });
      expect(asked).toEqual([OLD.api.id, OLD.api.id]);
    });
    it.each([
      ['the site is open', OPENED_SAYS.opened, /the database says that the site was opened to clients and not closed for the old system/],
      ['nobody knows', OPENED_SAYS.unknown, /the database does not say whether/], ['an older image', '', /the database does not say whether/],
    ])('refused before anything changes: %s', async (_, opened, why) => {
      for (const go of [() => run(w.ctx(), w.plan(), 'Maya', word), () => back(w.ctx(), { approvedBy: 'Maya', ...word })]) {
        after(opened);
        await expect(go()).rejects.toThrow(why);
        expect([w.log, w.files.size, runs()]).toEqual([['task scripts/release-task.js opened'], 2, PAIR(OLD)]);
      }
    });
    it('it passes no list that the database could fill', async () => {
      after(OPENED_SAYS.returned, { holdsNo: [HOLDS_NO.posts] });
      const r = await run(w.ctx(), w.plan(), 'Maya', word);
      expect([r.state, r.reason]).toEqual(['went back', expect.stringMatching(/^the home page lists no therapist within 90 s$/)]);
    });
    it('opened while the release went on: strict again', async () => {
      after(OPENED_SAYS.returned);
      const { task } = w.target;
      w.target.task = (i, args, o) => { if (args.includes('refresh')) w.opened = [OPENED_SAYS.opened, ...NOTHING].join('\n'); return task(i, args, o); };
      expect((await run(w.ctx(), w.plan(), 'Maya', word)).state).toBe('went back');
    });
    it.each([[OPENED_SAYS.returned, true], [OPENED_SAYS.never, true], [OPENED_SAYS.opened, false], [OPENED_SAYS.unknown, false]])('without it the release that fails names it only where it would count: %s', async (opened, names) => {
      after(opened);
      const r = await run(w.ctx(), w.plan(), 'Maya');
      expect(r.state).toBe('went back');
      expect(/start it again with --old-system-leads \(on GitHub: old_system_leads\)/.test(ending(r).lines[0])).toBe(names);
    });
  });
});
