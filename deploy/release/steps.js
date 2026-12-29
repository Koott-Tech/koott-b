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
 *   - What is said to be stopped was asked for and looked at: none is wanted any more, and none is left.
 *   - Every wait has a limit.
 *
 * How a release ends (state):
 *   good                      all is new
 *   not changed               it failed while the old version was still serving; that one goes on
 *   went back                 the previous three run again
 *   waiting for a decision    a note says going back is not safe: API and jobs stay stopped, and r.site says
 *                             what the site does (afterStop). The next
 *                             release begins with r.newStarted, so when it fails too this holds again
 *   nothing runs              it failed, and there was nothing before it
 *   needs a person            going back failed too. `finish` tries it again
 * While it runs: running, going back.
 */
const crypto = require('crypto');
const { Lost, mask } = require('./record');
const { FRESH_SAYS } = require('../../scripts/migrate');
const { OPENED_SAYS, HOLDS_NO } = require('../../scripts/release-task');
const { LISTS, HOME, SITEMAP, BLOG, slugsIn, saysNone, pageLists } = require('../../utils/siteLists');

const SECOND = 1000;
const LIMITS = {
  database: 19 * 60 * SECOND, // more than scripts/migrate.js gives itself for koott_fresh too (ALL_MS)
  stop: 45 * SECOND, // it gets 30 to finish what it had begun
  healthy: 90 * SECOND,
  backHealthy: 60 * SECOND, // going back has 5 minutes for all of it: stop 45, API 60, site 45 + 60, jobs 60
  pages: 90 * SECOND,
  logs: 2 * SECOND, // until a line that was just written can be read
  watch: 90 * SECOND, // longer than the minute after which a bad version may fall over
  made: 8 * 60 * SECOND, // AWS only: until it has created the container at all. `healthy` counts from there
  again: [60 * SECOND, 90 * SECOND], // so long without one, and it is asked once more; so long after that, for the last time
  poll: SECOND,
  watchPoll: 5 * SECOND,
  forward: Infinity, // all of it, before it goes back. On AWS the sign-in ends after an hour, and going back needs its part of that
  whole: Infinity, // forward and back together: after that nothing is started any more, and a person is called
};
const NAMES = { api: 'the API', site: 'the site', jobs: 'the jobs process' };
const FINISHED = ['good', 'not changed', 'went back', 'waiting for a decision', 'nothing runs'];

const sleepFor = (ms) => new Promise((r) => { setTimeout(r, ms); });
const imageOf = (images, app) => (app === 'site' ? images.site : images.api);

const saysLine = (out, words) => String(out).split('\n').some((line) => line.trim() === words);
const says = (out, what) => saysLine(out, FRESH_SAYS[what]);
/** scripts/release-task.js, opened: 'never', 'returned', 'opened', or 'unknown', also when it said nothing of it. */
const stateIn = (out) => Object.keys(OPENED_SAYS).find((is) => saysLine(out, OPENED_SAYS[is])) || 'unknown';
/** With these nobody is on the new site. */
const LED_BY_OLD = ['never', 'returned'];
/** The newest image there is asks, because an older one may not know the question: on a way back that is the one that runs. */
const askOpened = (target, r) => target.task((r.kind === 'back' && r.previous?.images.api) || r.images.api, ['node', 'scripts/release-task.js', 'opened'], { ms: 2 * 60 * SECOND, from: r.madeFrom?.task });
/** For --old-system-leads, before anything is changed: null, or why it does not count. */
async function wordRefused(target, r) {
  const { out } = await askOpened(target, r);
  return LED_BY_OLD.includes(stateIn(out)) ? null : `--old-system-leads does not count here: ${stateIn(out) === 'opened' ? 'the database says that the site was opened to clients and not closed for the old system' : 'the database does not say whether the site was ever opened to clients'}. Nothing was changed. Without the word the site has to show therapists and posts.`;
}
const THE_WORD = 'The database holds none either. Only while the old system leads this may pass: start it again with --old-system-leads (on GitHub: old_system_leads). It counts as long as the database says that the site was never opened, or that Koott went back';

/**
 * Before anything is changed: null, or that this release needs --old-system-leads and was started without it. Before the
 * approval nobody can know, because only the database says it. Else the release would stop the old version, and then go back.
 */
async function wordMissing(target, records, r) {
  if (target.environment !== 'production' || r.said?.oldSystemLeads) return null;
  const { out } = await askOpened(target, r);
  const none = Object.keys(LISTS).filter((list) => saysLine(out, HOLDS_NO[list])).map((list) => `no ${LISTS[list].one}`);
  const state = stateIn(out);
  if (!none.length || !LED_BY_OLD.includes(state)) return null;
  if (state === 'never' && !(await records.history()).some((x) => x.wasOpened)) return null;
  return `The database holds ${none.join(' and ')} to list, though the site was opened to clients before. Nothing was changed. If the old system leads now, that has to be said: start the workflow Release for production with old_system_leads ticked (here: --old-system-leads). If it does not, the data is missing and somebody has to look.`;
}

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
const noneYet = ({ one }, word) => `NO ${one.toUpperCase()} IS ON THE SITE. The API answers, its list is empty, and the database holds none. That passes only because ${word ? 'the old system leads: whoever started this said so, and the database agrees' : 'this site was never opened to clients'}. Before it is opened, this has to end with 0: node scripts/release-task.js shown`;

function createSteps({ target, records, turn, say, now = Date.now, sleep = sleepFor }) {
  const limits = { ...LIMITS, ...target.limits };
  const change = async (fn) => { await turn.check(); return fn(); };
  // The record too: a run that slept must not write "good" over what another did meanwhile.
  const save = (r) => change(() => records.save(r));
  const seconds = (from) => Math.round((now() - from) / SECOND);

  const NO_END = { at: Infinity };
  let last = NO_END; // while it goes forward: the moment after which it goes back. On the way back: after which a person is called
  const inTime = () => { if (now() >= last.at) throw new Error(last.why); };
  const born = now();
  /** `spare`: what still has to fit in after it. */
  const lastForBack = (spare = 0) => ({ at: born + limits.whole - spare, why: `no time was left to go back: this run began ${limits.whole / SECOND / 60} minutes ago or nearly so. Start it again with finish` });

  async function step(r, name, fn) {
    await turn.check();
    inTime();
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
      inTime();
      if (now() >= end) throw new Error(`${why} within ${ms / SECOND} s`);
      await sleep(limits.poll);
    }
  }

  /** What is there. One question that gets no answer is asked again: a release is not taken back because of that. */
  async function look(app) {
    for (let i = 1; ; i += 1) {
      try { return await target.running(app); } catch (err) { if (i === 3) throw err; await sleep(limits.poll); }
    }
  }

  async function halt(app) {
    if (!(await look(app))) return;
    await change(() => target.stop(app));
    await until(async () => !(await look(app)), limits.stop, `${NAMES[app]} did not end`);
  }

  /**
   * For the sentences "bookings are paused" and "nothing runs". Each is told to stop whatever is seen there: something can
   * be on its way that nobody sees yet. Then all are looked at once more, together.
   */
  async function haltForSure(apps) {
    await Promise.all(apps.map((app) => change(() => target.stop(app))));
    await Promise.all(apps.map((app) => until(async () => !(await look(app)), limits.stop, `${NAMES[app]} did not end`)));
    for (const app of apps) if (await look(app)) throw new Error(`${NAMES[app]} is there again after it had ended`);
    say(`Looked at again: ${apps.map((app) => NAMES[app]).join(', ')}: none is wanted any more, and none is left.`);
  }

  /** Something that must not go on is told to stop before anything else, also when no record can be written just now. */
  const mustStop = (r) => (r.newStarted && !r.back.safe ? ['jobs', 'api'] : !r.previous ? ['jobs', 'api', 'site'] : []);
  async function stopFirst(r) {
    const apps = mustStop(r);
    if (!apps.length) return;
    // Only another run that took over holds this back; a record that cannot be read does not.
    await turn.check().catch((err) => { if (err instanceof Lost) throw err; });
    await Promise.all(apps.map((app) => target.stop(app).catch((err) => say(`${NAMES[app]} was not told to stop yet: ${err.message}.`))));
  }

  /** How often one of the version that runs now has ended by itself, up to the moment it was up. */
  const fallen = {};
  /** With which definition it runs in the end: who goes back to this release one day takes the same again. */
  const runsAs = (r, app, found) => { if (found.definition) r.definitions = { ...r.definitions, [app]: found.definition }; };
  const isFrom = (found, label) => Boolean(found && found.alive && found.release === label);

  /**
   * On AWS it can take minutes until a container is created at all (352 s on 28 December, without a word why). That is no
   * fault of the program, so it has its own limit and its own words. While none was ever seen, AWS is asked again, at most twice.
   */
  const askedAgain = {};
  async function made(app, images, label) {
    const which = `${label} ${app}`;
    const began = now();
    let since = began;
    await until(async () => {
      if ((await itsOwn(app, images, label)).made !== false) return true;
      const times = askedAgain[which] || 0;
      if (times >= limits.again.length || now() - since < limits.again[times]) return false;
      try {
        if (!(await change(() => target.again(app)))) return false; // something is there after all: the next look sees it
        say(`AWS has created no container for ${NAMES[app]} after ${seconds(began)} s. It was asked again (${times + 1} of ${limits.again.length}).`);
      } catch (err) {
        if (err instanceof Lost) throw err;
        say(`AWS has created no container for ${NAMES[app]} after ${seconds(began)} s, and could not be asked again: ${err.message}.`);
      }
      askedAgain[which] = times + 1;
      since = now();
      return false;
    }, limits.made, `AWS created no container for ${NAMES[app]}`);
  }

  /** `from`: { api, jobs, site }, the definitions they are made of. On AWS only. */
  async function launch(r, app, images, label, from, healthyMs = limits.healthy, goingBack = false) {
    if (!isFrom(await look(app), label)) {
      await halt(app); // also what is left of a start that was cut off
      // A site that starts while no API answers shows errors on its price and therapist pages.
      if (app === 'site' && goingBack !== 'alone') await until(() => target.healthy('api'), goingBack ? limits.pages : healthyMs, 'the site was not started: the API did not answer')
        // The site that was put in is broken: the old one is better also beside an API that is ill.
        .catch((err) => { if (!goingBack) throw err; say('The API does not answer. The previous site starts all the same.'); });
      inTime();
      await change(() => target.start(app, imageOf(images, app), label, from?.[app]));
    }
    await made(app, images, label);
    const found = await until(() => isUp(app, images, label), healthyMs, `${NAMES[app]} did not become healthy`);
    fallen[app] = found.falls;
    runsAs(r, app, found);
  }

  /** What is there of this image and this release. Anything else is an error, also a process that ended: that is not waited for. */
  async function itsOwn(app, images, label) {
    const found = await look(app);
    const image = imageOf(images, app);
    if (!found) throw new Error(`${NAMES[app]} is gone`);
    if (!found.alive) throw new Error(`${NAMES[app]} stopped by itself${found.said ? ` (${found.said})` : ''}`);
    if (found.id !== image.id || found.release !== label) throw new Error(`${NAMES[app]} is not the image of this release`);
    return found;
  }

  /** What runs, when it is healthy, the image that was built, and names its commit; else false. */
  async function isUp(app, images, label) {
    const found = await itsOwn(app, images, label);
    const image = imageOf(images, app);
    if (found.others || !(await target.healthy(app))) return false;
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
    r.changesWentIn = true; // once.js goes by it, also when the release goes back after this
    await save(r);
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
   * Whether an empty list may pass: only in production, only when the database itself holds nothing to list, and either
   *   - it was never opened to clients, and no release ever found it opened. The first release comes before the copy, and
   *     posts come on the night of the switch. After a return another database may be used, which knows of no opening. Or
   *   - the old system leads: the person who started this said so (--old-system-leads), and the database agrees.
   * → { yes } or { word: true } when only that word is missing.
   */
  let told; // a release is told by its `refresh`; going back does not do that, and asks
  async function mayBeEmpty(r, list) {
    if (target.environment !== 'production') return {};
    if (told === undefined) told = (await change(() => askOpened(target, r))).out;
    if (!saysLine(told, HOLDS_NO[list])) return {};
    const state = stateIn(told);
    if (!LED_BY_OLD.includes(state)) return {};
    if (r.said?.oldSystemLeads) return { yes: true };
    return state === 'never' && !(await records.history()).some((x) => x.id !== r.id && x.wasOpened) ? { yes: true } : { word: true };
  }

  async function listed(r, name, page, others = []) {
    const list = LISTS[name];
    const answer = await target.ask('api', list.api);
    const empty = saysNone(answer, list.key) ? await mayBeEmpty(r, name) : {};
    if (empty.yes) {
      for (const p of [page, ...others]) await until(async () => (await target.ask('site', p.path)).status === 200, limits.pages, `${p.name} did not answer`);
      const line = noneYet(list, r.said?.oldSystemLeads);
      r.warnings = [...new Set([...(r.warnings || []), line])];
      await save(r);
      say(line);
      return;
    }
    const slugs = slugsIn(answer.text, list.key);
    await until(async () => pageLists(await target.ask('site', page.path), slugs, list.link), limits.pages, `${page.name} lists no ${list.one}`)
      .catch((err) => { throw empty.word ? new Error(`${err.message}. ${THE_WORD}`) : err; });
  }

  /** The home page lists therapists, the posts are listed, and no log keeps Google's one-time code. */
  async function pages(r) {
    if (r.kind === 'release') {
      const done = await change(() => target.task(r.images.api, ['node', 'scripts/release-task.js', 'refresh'], { ms: 2 * 60 * SECOND, from: r.madeFrom?.task }));
      if (done.code !== 0) throw new Error(done.why || done.out.trim().split('\n').at(-1));
      told = done.out;
      if (['opened', 'returned'].includes(stateIn(told))) r.wasOpened = true; // for later releases: mayBeEmpty()
    }
    await listed(r, 'therapists', HOME);
    // A site that search engines may not list has an empty sitemap, on purpose.
    await listed(r, 'posts', ...(target.indexed ? [SITEMAP, [BLOG]] : [BLOG]));

    const code = `made-up-${crypto.randomBytes(8).toString('hex')}`;
    await target.ask('site', `/auth/callback?code=${code}`);
    await sleep(limits.logs);
    const unread = [];
    for (const app of ['site', 'api']) {
      const log = await target.logs(app);
      if (log.includes(code)) throw new Error(`the log of ${NAMES[app]} keeps the one-time code of a Google sign-in`);
      if (!log) unread.push(NAMES[app]);
    }
    if (!unread.length) return;
    r.warnings = [...new Set([...(r.warnings || []), `NOT LOOKED AT: the log of ${unread.join(' and of ')} was empty, so nobody knows whether it keeps the one-time code of a Google sign-in`])];
    await save(r);
    say(r.warnings.at(-1));
  }

  async function watch(r) {
    const end = now() + limits.watch;
    const bad = { api: 0, site: 0, jobs: 0 };
    while (now() < end) {
      for (const app of Object.keys(bad)) {
        const found = await isUp(app, r.images, r.id);
        // AWS starts another one by itself, which can be healthy before anybody looks.
        if (found && found.falls > fallen[app]) throw new Error(`${NAMES[app]} stopped by itself and was started again`);
        bad[app] = found ? 0 : bad[app] + 1;
        if (bad[app] === 3) throw new Error(`${NAMES[app]} stopped being healthy`);
      }
      await sleep(limits.watchPoll);
    }
  }

  /** All steps. Done again after a stop half way, each finds what is already done. */
  async function forward(r) {
    const isMine = async (app) => isFrom(await look(app), r.id);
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
    const goesOn = [];
    const label = `${r.id}-back`;
    const old = async (app) => {
      const found = await look(app);
      // Never touched by this release: it goes on as it is. One that an earlier try to go back started is
      // not that: it still has to become healthy.
      const untouched = found && found.alive && found.release !== r.id && found.release !== label;
      if (untouched) { goesOn.push([app, found.release]); return; }
      r.touched = true;
      // With the definition that ran, not with the set-up's newest: that one may be what is wrong.
      await launch(r, app, r.previous.images, label, r.previous.definitions, limits.backHealthy, true);
    };
    const stopNew = (apps) => Promise.all(apps.map(async (app) => { if ((await look(app))?.release === r.id) await halt(app); }));

    if (r.newStarted && !r.back.safe) {
      await step(r, 'The API and the jobs stop, so that nobody can book', () => haltForSure(['jobs', 'api']));
      await step(r, 'The site, while bookings are paused', () => afterStop(r));
      return end(r, 'waiting for a decision', null);
    }
    if (!r.previous) {
      await step(r, 'Everything stops: there was no version before this one', () => haltForSure(['jobs', 'api', 'site']));
      return end(r, 'nothing runs', null);
    }
    last = lastForBack();
    await step(r, 'The new version stops', () => stopNew(['jobs', 'api']));
    await step(r, 'The previous API', () => old('api'));
    await step(r, 'The previous site', () => old('site'));
    await step(r, 'The previous jobs', () => old('jobs'));
    // The end says that these run, so they are asked. Last: one that is ill must not hold up what has to be put back.
    for (const [app, itsOwn] of goesOn) runsAs(r, app, await until(() => isUp(app, r.previous.images, itsOwn), limits.backHealthy, `${NAMES[app]}, which this release did not touch, is not healthy`));
    r.backSeconds = seconds(failedAt);
    return end(r, r.touched ? 'went back' : 'not changed', r.previous.images);
  }

  async function goBack(r, reason) {
    last = NO_END;
    await stopFirst(r);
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

  /**
   * Bookings are paused, and the API stays away until somebody has decided. What the site does meanwhile, for reading:
   * one that is healthy stays, because its pages are drawn already. One that is ill makes room for the previous
   * one; without that, or when that is ill too, it is stopped, or AWS would start it again and again.
   * Nothing here can undo that bookings are paused, so a fault is written down and calls nobody back.
   */
  async function afterStop(r) {
    const label = `${r.id}-back`;
    const well = (is) => until(is, 30 * SECOND, 'the site is not healthy').then(() => true, (err) => { if (err instanceof Lost) throw err; return false; });
    const siteNow = async () => {
      const found = await look('site');
      if (!found) return 'stopped';
      if (found.release === r.id) { if (await well(() => isUp('site', r.images, r.id))) return 'new'; }
      else if (found.release !== label && await well(() => target.healthy('site'))) return 'as before'; // also one of an earlier release
      if (r.previous) {
        last = lastForBack(limits.stop); // stopping it again comes after this, and must always be possible
        try { await launch(r, 'site', r.previous.images, label, r.previous.definitions, limits.backHealthy, 'alone'); return 'previous'; } catch (err) {
          if (err instanceof Lost) throw err;
          say(`The previous site did not come back: ${err.message}.`);
        } finally { last = NO_END; }
      }
      await haltForSure(['site']);
      return 'stopped';
    };
    try { r.site = await siteNow(); } catch (err) {
      if (err instanceof Lost) throw err;
      say(`What the site does is not known: ${err.message}.`);
      r.site = 'unknown';
    }
  }

  /** A new release, or one that stopped half way. Resolves with the record once it has ended. */
  async function run(r, { undo } = {}) {
    if (r.state === 'needs a person') r.state = 'going back';
    if (r.state === 'going back') return goBack(r);
    if (undo) return goBack(r, undo);
    last = { at: now() + limits.forward, why: `the release took longer than ${limits.forward / SECOND / 60} minutes in all` };
    try { await forward(r); return r; } catch (err) {
      if (err instanceof Lost) throw err;
      // Everything passed; only the record of it, or the end of its turn, could not be written. No reason to stop what is good.
      if (r.state === 'good') throw Object.assign(err, { isGood: true });
      return goBack(r, err.message);
    }
  }
  return { run };
}

module.exports = { createSteps, wordRefused, wordMissing, LIMITS, FINISHED, slugsIn };
