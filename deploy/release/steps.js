/**
 * The steps of a release after its approval (story 9.2, steps 4 to 10), the same for this Mac and
 * for AWS. It knows no Docker and no AWS: only a target (targets/index.js), the record and a clock.
 *
 *   database, jobs stop, API, site, pages, jobs start, watch, done
 *
 * What it rests on:
 *   - halt() is the only place that stops something and launch() the only one that starts something.
 *     launch() first asks whether anything is left of the old one, and starts nothing until the answer
 *     is "nothing". So there are never two APIs and never two job processes.
 *   - Every step looks at what is there before it acts, and what runs carries the name of the release
 *     that started it. So a release that died is finished by doing all steps again.
 *   - The record says what is about to happen before it happens.
 *   - Every wait has a limit.
 *
 * How a release ends (state):
 *   good                      all is new
 *   not changed               it failed while the old version was still serving; that one goes on
 *   went back                 the previous three run again
 *   waiting for a decision    a note says going back is not safe: API and jobs stay stopped. The next
 *                             release begins with r.newStarted, so when it fails too this holds again
 *   nothing runs              it failed, and there was nothing before it
 *   needs a person            going back failed too. `finish` tries it again
 * While it runs: running, going back.
 */
const crypto = require('crypto');
const { Lost, mask } = require('./record');
const { FRESH_SAYS } = require('../../scripts/migrate');
const { OPENED_SAYS } = require('../../scripts/release-task');
const { LISTS, HOME, SITEMAP, BLOG, slugsIn, saysNone, pageLists } = require('../../utils/siteLists');

const SECOND = 1000;
const LIMITS = {
  database: 19 * 60 * SECOND, // more than scripts/migrate.js gives itself for koott_fresh too (ALL_MS)
  stop: 45 * SECOND, // it gets 30 to finish what it had begun
  healthy: 90 * SECOND,
  backHealthy: 60 * SECOND, // going back has 5 minutes for all of it: stop 45, API 60, site 45 + 60, jobs 60
  pages: 90 * SECOND,
  watch: 90 * SECOND, // longer than the minute after which a bad version may fall over
  poll: SECOND,
  watchPoll: 5 * SECOND,
};
const NAMES = { api: 'the API', site: 'the site', jobs: 'the jobs process' };
const FINISHED = ['good', 'not changed', 'went back', 'waiting for a decision', 'nothing runs'];

const sleepFor = (ms) => new Promise((r) => { setTimeout(r, ms); });
const imageOf = (images, app) => (app === 'site' ? images.site : images.api);

const saysLine = (out, words) => String(out).split('\n').some((line) => line.trim() === words);
const says = (out, what) => saysLine(out, FRESH_SAYS[what]);
/** scripts/release-task.js, openedSays: false only when it said "never". Anything else counts as opened. */
const openedIn = (out) => !saysLine(out, OPENED_SAYS.never);

/** For everybody who reads the run and its record. It names the command, and no address. */
const freshBehind = ({ environment, commit, where }) => `KOOTT_FRESH IS BEHIND. koott has every database change and the release went on, but koott_fresh (the parameter task/FRESH_DATABASE_URL) did not get them all, and until it has, the database copy cannot be started. This brings it up: node deploy/release/once.js migrate-fresh --target ${environment} --commit ${commit}${environment === 'production' ? ' --allow-production' : ''}.${where ? ` Why: ${where}` : ''}`;

/**
 * Which database change failed, and where its text is. Never the text itself: the run is public, and
 * Postgres and our own checks name rows in it: an employee number, an address, a name.
 */
function failedChange({ out, why, where }) {
  if (says(out, 'stopped')) return `koott_fresh did not get them, and koott was not touched. The address of koott_fresh is the parameter task/FRESH_DATABASE_URL. What to do: infra/README.md, "When koott_fresh is broken".${where ? ` The full text is in ${where}` : ''}`;
  const file = /^FAILED ([\w.-]+)\.sql:/m.exec(out)?.[1];
  return `${file ? `${file} failed` : why || 'none was begun, or it is not known which one failed'}.${where ? ` The full text is in ${where}` : ''}`;
}

/** An empty list went through, on a site nobody was let in to yet. */
const noneYet = ({ one }) => `NO ${one.toUpperCase()} IS ON THE SITE. The API answers, and its list is empty. That passes only because this site was never opened to clients. Before it is opened, this has to end with 0: node scripts/release-task.js shown`;

function createSteps({ target, records, turn, say, now = Date.now, sleep = sleepFor }) {
  const limits = { ...LIMITS, ...target.limits };
  const change = async (fn) => { await turn.check(); return fn(); };
  // The record too: a run that slept must not write "good" over what another did meanwhile.
  const save = (r) => change(() => records.save(r));
  const seconds = (from) => Math.round((now() - from) / SECOND);

  async function step(r, name, fn) {
    await turn.check();
    const at = now();
    const entry = { step: name, at: new Date(at).toISOString() };
    r.steps.push(entry);
    r.step = name;
    await save(r);
    say(`${name} ...`);
    await fn();
    entry.seconds = seconds(at);
    say(`${name}: done after ${entry.seconds} s`);
  }

  /** Asks until fn gives something. fn may throw to end it early. */
  async function until(fn, ms, why) {
    const end = now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (now() >= end) throw new Error(`${why} within ${ms / SECOND} s`);
      await sleep(limits.poll);
    }
  }

  async function halt(app) {
    if (!(await target.running(app))) return;
    await change(() => target.stop(app));
    await until(async () => !(await target.running(app)), limits.stop, `${NAMES[app]} did not end`);
  }

  /** With which definition it runs in the end: who goes back to this release one day takes the same again. */
  const runsAs = (r, app, found) => { if (found.definition) r.definitions = { ...r.definitions, [app]: found.definition }; };
  const isFrom = (found, label) => Boolean(found && found.alive && found.release === label);

  /** `from`: { api, jobs, site }, the definitions they are made of. On AWS only. */
  async function launch(r, app, images, label, from, healthyMs = limits.healthy) {
    if (!isFrom(await target.running(app), label)) {
      await halt(app); // also what is left of a start that was cut off
      // A site that starts while no API answers shows errors on its price and therapist pages.
      if (app === 'site') await until(() => target.healthy('api'), healthyMs, 'the site was not started: the API did not answer');
      await change(() => target.start(app, imageOf(images, app), label, from?.[app]));
    }
    runsAs(r, app, await until(() => isUp(app, images, label), healthyMs, `${NAMES[app]} did not become healthy`));
  }

  /** What runs, when it is healthy, the image that was built, and names its commit; else false. A process that ended is not waited for. */
  async function isUp(app, images, label) {
    const found = await target.running(app);
    const image = imageOf(images, app);
    if (!found) throw new Error(`${NAMES[app]} is gone`);
    if (!found.alive) throw new Error(`${NAMES[app]} stopped by itself${found.said ? ` (${found.said})` : ''}`);
    if (found.id !== image.id || found.release !== label) throw new Error(`${NAMES[app]} is not the image of this release`);
    if (!(await target.healthy(app))) return false;
    if (app === 'jobs') return found;
    const { status, text } = await target.ask(app, '/health');
    if (status !== 200) return false;
    let commit;
    try { commit = JSON.parse(text).commit; } catch (_) { /* said below */ }
    if (commit !== image.commit.slice(0, 7)) throw new Error(`${NAMES[app]} names the commit ${String(commit).slice(0, 12)} and not ${image.commit.slice(0, 7)}`);
    return found;
  }

  async function database(r) {
    const done = await change(() => target.task(r.images.api, ['node', 'scripts/migrate.js', ...(r.said?.freshMayWait ? ['--fresh-may-wait'] : []), ...(target.environment === 'production' ? ['--allow-production'] : [])], { ms: limits.database, from: r.madeFrom?.task }));
    if (done.code !== 0) throw new Error(`the database changes did not go in: ${failedChange(done)}`);
    delete r.warnings; // of an earlier try, when this is `finish`
    if (says(done.out, 'behind')) {
      r.warnings = [freshBehind({ environment: target.environment, commit: r.images.api.commit, where: done.where })];
      await save(r);
      r.warnings.forEach((l) => say(l));
    }
    if (!r.ask) return;
    const loaded = await change(() => target.task(r.images.api, ['node', 'scripts/release-task.js', 'knows', r.ask], { ms: 2 * 60 * SECOND, from: r.madeFrom?.task }));
    if (loaded.code !== 0) throw new Error(loaded.why || loaded.out.trim().split('\n').at(-1));
  }

  /**
   * Before the first opening the database can be empty: the first release in production comes before the copy, and
   * posts come on the night of the switch. Only there, only when the database says so itself, and when no release
   * ever found the site opened: after a return another database may be used, which knows nothing of that.
   */
  let opened; // a release is told by its `refresh`; going back does not do that, and asks
  async function neverOpened(r) {
    if (target.environment !== 'production') return false;
    if (opened === undefined) opened = openedIn((await change(() => target.task(r.images.api, ['node', 'scripts/release-task.js', 'opened'], { ms: 2 * 60 * SECOND, from: r.madeFrom?.task }))).out);
    return !opened && !(await records.history()).some((x) => x.id !== r.id && x.wasOpened);
  }

  async function listed(r, list, page, others = []) {
    const answer = await target.ask('api', list.api);
    if (saysNone(answer, list.key) && await neverOpened(r)) {
      for (const p of [page, ...others]) await until(async () => (await target.ask('site', p.path)).status === 200, limits.pages, `${p.name} did not answer`);
      r.warnings = [...new Set([...(r.warnings || []), noneYet(list)])];
      await save(r);
      say(noneYet(list));
      return;
    }
    const slugs = slugsIn(answer.text, list.key);
    await until(async () => pageLists(await target.ask('site', page.path), slugs, list.link), limits.pages, `${page.name} lists no ${list.one}`);
  }

  /** The home page lists therapists, the posts are listed, and no log keeps Google's one-time code. */
  async function pages(r) {
    if (r.kind === 'release') {
      const told = await change(() => target.task(r.images.api, ['node', 'scripts/release-task.js', 'refresh'], { ms: 60 * SECOND, from: r.madeFrom?.task }));
      if (told.code !== 0) throw new Error(told.why || told.out.trim().split('\n').at(-1));
      opened = openedIn(told.out);
      if (saysLine(told.out, OPENED_SAYS.opened)) r.wasOpened = true; // for later releases: neverOpened()
    }
    await listed(r, LISTS.therapists, HOME);
    // A site that search engines may not list has an empty sitemap, on purpose.
    await listed(r, LISTS.posts, ...(target.indexed ? [SITEMAP, [BLOG]] : [BLOG]));

    const code = `made-up-${crypto.randomBytes(8).toString('hex')}`;
    await target.ask('site', `/auth/callback?code=${code}`);
    await sleep(2 * SECOND);
    for (const app of ['site', 'api']) if ((await target.logs(app)).includes(code)) throw new Error(`the log of ${NAMES[app]} keeps the one-time code of a Google sign-in`);
  }

  async function watch(r) {
    const end = now() + limits.watch;
    const bad = { api: 0, site: 0, jobs: 0 };
    while (now() < end) {
      for (const app of Object.keys(bad)) {
        bad[app] = (await isUp(app, r.images, r.id)) ? 0 : bad[app] + 1;
        if (bad[app] === 3) throw new Error(`${NAMES[app]} stopped being healthy`);
      }
      await sleep(limits.watchPoll);
    }
  }

  /** All steps. Done again after a stop half way, each finds what is already done. */
  async function forward(r) {
    const isMine = async (app) => isFrom(await target.running(app), r.id);
    const release = r.kind === 'release';
    const stopJobs = () => step(r, 'The old jobs stop', async () => { if (!(await isMine('jobs'))) await halt('jobs'); });
    const stopApi = async () => {
      if (await isMine('api')) return;
      r.pausedAt = r.pausedAt || now();
      await save(r);
      await halt('api');
    };
    if (release && !r.pause) await step(r, 'The database changes', () => database(r));
    await stopJobs();
    if (release && r.pause) {
      await step(r, 'The old API stops, because the database change would break it', stopApi);
      await step(r, 'The database changes', () => database(r));
    }
    const site = () => step(r, 'The site changes', () => launch(r, 'site', r.images, r.id, r.madeFrom));
    if (r.order === 'site first') await site();
    await step(r, 'The old API stops and the new one starts', async () => {
      await stopApi();
      r.newStarted = true; // from here on the new code may have written something
      await save(r);
      await launch(r, 'api', r.images, r.id, r.madeFrom);
      if (r.pauseSeconds === undefined && r.pausedAt) r.pauseSeconds = seconds(r.pausedAt);
    });
    if (r.order !== 'site first') await site();
    await step(r, 'The pages are drawn again and looked at', () => pages(r));
    await step(r, 'The new jobs start', () => launch(r, 'jobs', r.images, r.id, r.madeFrom));
    await step(r, `All three are watched for ${limits.watch / SECOND} s`, () => watch(r));
    await end(r, 'good', r.images);
  }

  async function end(r, state, runningNow) {
    r.state = state;
    r.runningNow = runningNow;
    r.endedAt = new Date(now()).toISOString();
    await save(r);
    await turn.end();
  }

  async function back(r) {
    const failedAt = now();
    const label = `${r.id}-back`;
    const old = async (app) => {
      const found = await target.running(app);
      // Never touched by this release: it goes on as it is. One that an earlier try to go back started is
      // not that: it still has to become healthy.
      const untouched = found && found.alive && found.release !== r.id && found.release !== label;
      if (untouched) runsAs(r, app, found);
      // With the definition that ran, not with the set-up's newest: that one may be what is wrong.
      else await launch(r, app, r.previous.images, label, r.previous.definitions, limits.backHealthy);
    };
    const stopNew = (apps) => Promise.all(apps.map(async (app) => { if (!isFrom(await target.running(app), label) && ((await target.running(app)) || {}).release === r.id) await halt(app); }));

    if (r.newStarted && !r.back.safe) {
      await step(r, 'The new API and jobs stop. Bookings are paused', () => stopNew(['jobs', 'api']));
      return end(r, 'waiting for a decision', null);
    }
    if (!r.previous) {
      await step(r, 'The new version stops. There was none before it', () => stopNew(['jobs', 'api', 'site']));
      return end(r, 'nothing runs', null);
    }
    await step(r, 'The new version stops', () => stopNew(['jobs', 'api']));
    await step(r, 'The previous API', () => old('api'));
    await step(r, 'The previous site', () => old('site'));
    await step(r, 'The previous jobs', () => old('jobs'));
    r.backSeconds = seconds(failedAt);
    return end(r, r.touched ? 'went back' : 'not changed', r.previous.images);
  }

  async function goBack(r, reason) {
    if (r.state !== 'going back') {
      r.touched = r.steps.some((s) => s.step === 'The old jobs stop');
      Object.assign(r, { state: 'going back', reason: mask(reason) });
      await save(r);
    }
    say(`Not good: ${r.reason}. ${r.newStarted && !r.back.safe ? 'Going back is not safe.' : 'Going back.'}`);
    // Once more, because a hiccup must not leave Koott closed.
    for (let i = 1; ; i += 1) {
      try { await back(r); return r; } catch (err) {
        if (err instanceof Lost) throw err;
        say(`Going back did not work: ${err.message}.`);
        if (i < 2) continue;
        r.state = 'needs a person';
        r.backFailed = mask(err.message);
        await save(r);
        await turn.leave();
        return r;
      }
    }
  }

  /** A new release, or one that stopped half way. Resolves with the record once it has ended. */
  async function run(r, { undo } = {}) {
    if (r.state === 'needs a person') r.state = 'going back';
    if (r.state === 'going back') return goBack(r);
    if (undo) return goBack(r, undo);
    try { await forward(r); return r; } catch (err) {
      if (err instanceof Lost) throw err;
      return goBack(r, err.message);
    }
  }
  return { run };
}

module.exports = { createSteps, LIMITS, FINISHED, slugsIn };
