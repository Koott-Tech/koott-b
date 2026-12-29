#!/usr/bin/env node
/**
 * One release of koott-b and koott-f together (story 9.2; README.md says it at length).
 *
 *   node deploy/release/release.js plan   --target local|staging|production --api <commit> --site <commit>
 *                                         [--not-on-staging <role>] [--fresh-may-wait <role>] [--old-system-leads]
 *                                         Without --api and --site: for staging the newest commits of the release
 *                                         branch, for production the pair that runs on the beta now
 *   node deploy/release/release.js pair   --plan <file>   only names the two commits of a plan
 *   node deploy/release/release.js build  --target … --plan <file>
 *   node deploy/release/release.js run    --target … --plan <file> --approved-by <name> [--old-system-leads]
 *   node deploy/release/release.js back   --target … [--to <release>] --approved-by <name> [--decided-by <role>]
 *                                         [--old-system-leads]
 *   node deploy/release/release.js finish --target … --approved-by <name> [--undo]
 *
 *   --api-repo, --site-repo   the two checkouts, with their history (this folder; ../koott-f)
 *   --out <folder>            where plan writes plan.json and page.md (deploy/release/.out)
 *   --stack <file>            local only: the containers to release into (targets/local.js)
 *
 * --fresh-may-wait: a koott_fresh that cannot be brought up does not stop this release. Without it, it does as
 * long as the database does not say that the site was opened on the new system (scripts/migrate.js).
 *
 * --old-system-leads: the site may be without therapists and posts, because nobody is on it: Koott went back to the old
 * system, or another try begins in a new database. The database is asked first, and has to agree (scripts/release-task.js,
 * opened). Said to `plan` it stands on the page and in the plan, so `run` need not hear it again.
 *
 * <role> is one of names.js, never a person: on GitHub everybody can read the run.
 *
 * plan and build change nothing in the environment. run, back and finish ask nothing: the approval is
 * the name in that call, and nothing waits for an answer after it.
 *
 * Exit 0: good. 1: refused, nothing was changed. 2: the previous version runs. 3: somebody has to
 * decide or act, and the last lines say who.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseArgs } = require('util');
const names = require('./names');
const notesOf = require('./notes');
const settingsOf = require('./settings');
const env = require('../../config/env');
const { records: openRecords, mask, Refused, Lost } = require('./record');
const { createSteps, wordRefused, wordMissing, FINISHED } = require('./steps');
const { openTarget } = require('./targets');
const { askSite } = require('./siteCode');

const { LISTS, saysNone } = require('../../utils/siteLists');

const ROOT = path.resolve(__dirname, '../..');
const KEEP = 5;
/** So many commits of one repository stand on the page by name. GitHub shows no page above 1 MB. */
const LISTED = 200;
const MIGRATIONS = 'supabase/migrations/';

// ── The two repositories ─────────────────────────────────────────────────────────
function gitOf(repo) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = (...args) => git(...args).split('\n').filter(Boolean);
  const holds = (older, newer) => { try { git('merge-base', '--is-ancestor', older, newer); return true; } catch (_) { return false; } };
  return {
    /** The whole name, or null. Never a branch or a tag: those can move between the plan and the build. */
    commit(name) { if (!/^[0-9a-f]{7,40}$/.test(name || '')) return null; try { return git('rev-parse', '--verify', '--quiet', `${name}^{commit}`).trim(); } catch (_) { return null; } },
    /** The newest commit of the release branch. */
    newest(branch) { try { return git('rev-parse', '--verify', '--quiet', `refs/remotes/${branch}^{commit}`).trim(); } catch (_) { return null; } },
    subject: (commit) => git('log', '-1', '--format=%s', commit).trim(),
    /** Every commit that `newer` has and `older` has not, the newest first: ['abc1234 its first line']. */
    between: (older, newer) => lines('log', '--format=%H %s', `${older}..${newer}`).map((l) => `${l.slice(0, 7)} ${l.slice(41)}`),
    holds,
    files: (commit, folder) => lines('ls-tree', '-r', '--name-only', commit, folder),
    read: (commit, file) => git('show', `${commit}:${file}`),
    changed: (a, b, ...more) => lines('diff', '--name-only', a, b, ...more),
  };
}

/** The commit of koott-b that this very program is from: it does the release, whatever pair goes out. */
function programCommit() {
  const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { return `${git('rev-parse', '--short=7', 'HEAD')}${git('status', '--porcelain', '--', 'deploy/release', 'config') ? ', with changes that are in no commit' : ''}`; } catch (_) { return 'unknown'; }
}

// ── What is there now ────────────────────────────────────────────────────────────
/** What the last release left: { release, images } | null, and why the pair is stopped when it is. */
async function whatRuns(target, records) {
  const history = (await records.history()).filter((r) => FINISHED.includes(r.state));
  const last = history[0];
  if (!last || ['nothing runs', 'waiting for a decision'].includes(last.state)) {
    // The record says what was true at its end. Somebody can have started one since.
    const runs = [];
    for (const app of ['api', 'jobs', 'site']) if (await target.running(app)) runs.push(app);
    const siteIll = runs.includes('site') && !(await target.healthy('site'));
    const ill = siteIll ? ['ATTENTION: the site that is there now is NOT HEALTHY, so visitors may see an error page'] : [];
    return { ...(last?.state === 'waiting for a decision' ? { previous: last.previous, stopped: last } : { previous: null }), history, runs, siteIll, ill };
  }
  const ill = [];
  const problems = [];
  const definitions = {};
  for (const app of ['api', 'site', 'jobs']) {
    const found = await target.running(app);
    if (found?.definition) definitions[app] = found.definition;
    const wanted = app === 'site' ? last.runningNow.site : last.runningNow.api;
    if (!found || !found.alive || found.none) problems.push(`Now, before the release, nothing runs as ${app}. Going back would not lead to a working version. Somebody has to look first.`);
    else if (found.id !== wanted.id) problems.push(`What runs as ${app} is not what the last release started. Somebody changed it by hand.`);
    // No reason to refuse: what goes out can be the repair.
    else if (!(await target.healthy(app))) ill.push(`ATTENTION: ${SET_UP_OF[app]} that runs now is NOT HEALTHY. If this release fails, going back leads to that again`);
  }
  return { previous: { release: last.id, images: last.runningNow, definitions }, history, problems, ill };
}

/** Something runs, though the records say that nothing does. */
const unknownRuns = (runs) => (runs?.length ? `ATTENTION: ${runs.map((a) => SET_UP_OF[a]).join(', ')} ${runs.length > 1 ? 'run' : 'runs'} now, and no release says so. Somebody started that by hand. This release stops it` : null);
/** After a stop: whether the API or the jobs are there all the same. In words, or null. */
const openAgain = (runs) => { const on = (runs || []).filter((a) => a !== 'site'); return on.length ? `ATTENTION: BOOKINGS MAY BE OPEN. The last release ended with bookings paused, but ${on.map((a) => SET_UP_OF[a]).join(' and ')} ${on.length > 1 ? 'are' : 'is'} there now. This release stops ${on.length > 1 ? 'them' : 'it'} first. To pause bookings at once: set the service to 0 tasks` : null; };

/** What the plan and a release ask for, and `back` and `finish` do not: those also stop things, for which no database is needed. */
const withDatabase = async (target) => { const missing = await target.ready(); const why = missing.length ? null : await target.databaseApi?.(); return why ? [why] : missing; };
const sayDatabase = async ({ target, say }) => { const why = await target.databaseApi?.(); if (why) say(`ATTENTION: ${why}`); };

async function nobodyElse(records) {
  const open = await records.unfinished();
  if (!open) return;
  throw new Refused(open.alive
    ? `The release ${open.id} is running. Only one runs at a time.`
    : `The release ${open.id} stopped half way. First end it: release.js finish, or finish --undo.`);
}

/** The settings whose stored version is another than on the page, in words. */
function changedSince(then, now) {
  const key = (s) => `${s.name} of ${s.app}`;
  const [a, b] = [then, now].map((list) => new Map(list.map((s) => [key(s), s.version])));
  return [...new Set([...a.keys(), ...b.keys()])].sort().filter((k) => a.get(k) !== b.get(k))
    .map((k) => `Setting ${k} was ${!a.has(k) ? 'added' : !b.has(k) ? 'removed' : 'changed'} after the page was made.`);
}

/** The set-up's version that each of the four is made of next: { api: 'family:number', … } | null where there is none. */
const nextOf = (setUp) => (setUp ? Object.fromEntries(Object.entries(setUp).map(([app, v]) => [app, v.next])) : null);
const SET_UP_OF = { api: 'the API', jobs: 'the jobs process', site: 'the site', task: 'one-off tasks' };
const versionOf = (name) => name.split(':').at(-1);
const setUpChanged = (then, now) => Object.keys({ ...then, ...now }).filter((app) => then?.[app] !== now?.[app])
  .map((app) => `The set-up of ${SET_UP_OF[app]} on AWS changed after the page was made.`);

/** Names that are missing or wrong, in words, for both apps. Never a value. The site's list is the one of siteCommit. */
async function settingProblems(target, siteRepo, siteCommit) {
  // Before the values: one that changes in between is then seen as changed later, never as approved.
  const versions = await target.settingVersions();
  const stored = versions.map(({ app, name, version }) => ({ app, name, version }));
  const [api, site] = [await target.settings('api'), await target.settings('site')];
  const say = (app, found) => found.map((p) => `Setting ${p.name} of ${app}: ${p.problem}.`);
  if (target.environment === 'local') return { api, site, stored, problems: say('koott-b', env.check(api)), notices: [] };
  // A secret that may not be read yet counts as there. Its value is checked after the approval, before any change.
  const read = (values) => (p) => !target.hides?.(values[p.name]);
  const hidden = [api, site].some((values) => Object.values(values).some((v) => target.hides?.(v)));
  // A commit that is not on the release branch is refused already, and none of its code runs.
  const theirs = siteCommit ? askSite({ repo: siteRepo, commit: siteCommit, environment: target.environment, run: site, build: target.buildSettings?.() }) : { settings: [], built: null, problems: { run: [], build: [] } };
  const known = theirs.built;
  // Whoever may look at the settings could read it, also before an approval. So its value is no secret any more.
  const open = (app, list) => versions.filter((s) => s.app === app && s.sealed === false && list.some((x) => x.secret && x.name === s.name))
    .map((s) => `Setting ${s.name} of ${app} is a secret and stored as plain text. Make a new value and store that as SecureString.`);
  const unknown = Object.keys(known || {}).filter((k) => !names.siteBuild.includes(k));
  return {
    api, site, stored, siteBuild: known || null,
    notices: [
      ...settingsOf.notices(target.environment, api).map((n) => `${n.name}: ${n.notice}`),
      ...(hidden ? ['Before the approval nobody can read the secrets, also not this page. It only knows that they are there. After the approval their values are checked first, and if one is wrong, nothing is changed.'] : []),
    ],
    problems: [
      ...open('koott-b', env.SETTINGS), ...open('the site', theirs.settings),
      // Only secrets belong there, and koott-b's list does not have to know them.
      ...open('one-off tasks', versions.map(({ name }) => ({ name, secret: true }))),
      ...say('koott-b', settingsOf.problems(target.environment, api).filter(read(api))), ...say('the site', theirs.problems.run.filter(read(site))),
      ...say('the site', settingsOf.pairProblems(api, theirs.settings.filter((s) => s.when === 'run'), site).filter(read(site))),
      ...(known ? say("the site's build", [...unknown.map((name) => ({ name, problem: 'is not handed on by the workflow yet (names.js, siteBuild, and release.yml)' })), ...theirs.problems.build, ...settingsOf.pairProblems(api, theirs.settings.filter((s) => s.when === 'build'), known).filter(read(api))]) : []),
    ],
  };
}

// ── What the database has ────────────────────────────────────────────────────────
/** The changes the database itself names, or null when it did not answer. Asked with the image that runs. */
async function appliedNow(target, image, from) {
  const { out } = await target.task(image, ['node', 'scripts/migrate.js', '--status', ...(target.environment === 'production' ? ['--allow-production'] : [])], { from });
  return /^\d+ recorded, \d+ pending/m.test(out) ? new Set([...out.matchAll(/^(?:applied|replaced|CHANGED|MISSING)\s+(\S+\.sql)/gm)].map((m) => m[1])) : null;
}
/** The same from the records: a release whose database step was done took all changes of its commit. */
function appliedByRecords(history, git) {
  return new Set(history.filter((r) => (r.steps || []).some((s) => s.step === 'The database changes' && s.seconds !== undefined))
    .flatMap((r) => (git.commit(r.images.api.commit) ? git.files(r.images.api.commit, MIGRATIONS) : [])).map((f) => path.basename(f)));
}
const waitingOf = (git, commit, applied) => git.files(commit, MIGRATIONS).filter((f) => f.endsWith('.sql') && !(applied && applied.has(path.basename(f))));

/** Nobody named commits: which pair is meant. → { api, site, said } or { problem } */
async function pairOf(target, git, now) {
  if (target.environment === 'staging') return { api: git.api.newest(target.branch), site: git.site.newest(target.branch), said: `The pair: the newest commits of ${target.branch}` };
  if (target.environment !== 'production') return {};
  const beta = openRecords(target.stagingStore, { now });
  const open = await beta.unfinished();
  if (open) return { problem: `Which pair runs on the beta is not sure now: its release ${open.id} ${open.alive ? 'is still running. Start this again when it has ended' : 'stopped half way. End that one first (Release, staging, finish or undo)'}.` };
  const last = (await beta.history()).find((r) => FINISHED.includes(r.state));
  if (!last?.runningNow) return { problem: 'No good pair runs on the beta now, so there is nothing to bring to production. Release to staging first.' };
  return { api: last.runningNow.api.commit, site: last.runningNow.site.commit, said: `The pair: what runs on the beta now, since ${last.id}`, ofBeta: true };
}

// ── plan ─────────────────────────────────────────────────────────────────────────
/** Steps 1 and 2. Reads everything, changes nothing, and names all that is missing at once. */
async function plan({ target, records, apiRepo, siteRepo, api, site, notOnStaging, freshMayWait, oldSystemLeads, now }) {
  await nobodyElse(records);
  const missing = await withDatabase(target);
  if (missing.length) return { problems: missing }; // nothing more can be asked
  const problems = [];
  const git = { api: gitOf(apiRepo), site: gitOf(siteRepo) };
  const meant = api || site ? {} : await pairOf(target, git, now);
  if (meant.problem) return { problems: [meant.problem] };
  if (meant.api) ({ api, site } = meant);
  const commits = {};
  const said = meant.said ? { pair: meant.said } : {};
  const onBranch = {};
  for (const [app, given, repo] of [['api', api, 'koott-b'], ['site', site, 'koott-f']]) {
    const commit = git[app].commit(given);
    if (!commit) { problems.push(`There is no commit ${mask(given || '(none given)')} in ${repo}. Give 7 or more characters of a commit's own name.`); continue; }
    commits[app] = commit;
    onBranch[app] = git[app].holds(commit, target.branch);
    if (!onBranch[app]) problems.push(`The commit ${commit.slice(0, 7)} of ${repo} is not on the release branch ${target.branch}.`);
    const checks = await target.checks(app, commit);
    said[app] = checks.said;
    if (checks.ok === false) problems.push(`The checks of ${commit.slice(0, 7)} in ${repo} are not green: ${checks.said}.`);
  }
  const { previous, stopped, history, runs, siteIll = false, ill = [], problems: hand = [] } = await whatRuns(target, records);
  problems.push(...hand);
  if (meant.ofBeta && previous && !stopped && ['api', 'site'].every((app) => previous.images[app].commit === commits[app])) problems.push('The pair of the beta runs in production already, so there is nothing to release. To bring the same pair out again, for a changed setting: the workflow Release, with both commits.');
  const settings = await settingProblems(target, siteRepo, onBranch.site ? commits.site : null);
  problems.push(...settings.problems);
  if (!commits.api || !commits.site) return { problems };

  if (target.environment === 'production') {
    const passed = (await openRecords(target.stagingStore).history()).some((r) => r.kind === 'release' && r.state === 'good' && r.images.api.commit === commits.api && r.images.site.commit === commits.site);
    if (!passed && !notOnStaging) problems.push(`These two commits never passed together on staging. To release them all the same, say who decided that: --not-on-staging <${names.roles.join('|')}>.`);
    if (passed) said.staging = 'both passed together on staging';
    else if (notOnStaging) said.staging = `NOT tried on staging. Decided by: the ${notOnStaging}`;
  }

  if (freshMayWait) said.freshMayWait = `koott_fresh may stay behind in this release: when it cannot be brought up, the release goes on and says so. Decided by: the ${freshMayWait}`;
  if (oldSystemLeads) said.oldSystemLeads = true;

  // Whether the old system leads only the database knows, and nobody can ask it yet: run() does, before the first change.
  const bare = [];
  if (target.environment === 'production' && previous && !oldSystemLeads && history.some((r) => r.wasOpened)) for (const list of Object.values(LISTS)) if (saysNone(await target.ask('api', list.api), list.key)) bare.push(`no ${list.one}`);

  // The database changes. Without a koott-b that ran here before, nothing can be asked inside the network.
  let applied = null;
  if (previous) {
    applied = target.databaseFromRecords ? appliedByRecords(history, git.api) : await appliedNow(target, previous.images.api);
    if (!applied) problems.push('The database did not say which changes it has.');
  }
  const waiting = waitingOf(git.api, commits.api, applied).map((f) => ({ name: path.basename(f, '.sql'), sql: git.api.read(commits.api, f) }));

  // The notes: those added since the version that runs, and those that name a waiting change.
  const files = git.api.files(commits.api, notesOf.FOLDER).filter((f) => f.endsWith('.json'));
  const from = previous && git.api.commit(previous.images.api.commit);
  // An older commit would go out as a release with nothing new to say, also over one that is not safe to go
  // back over. After a stop what counts is the release that stopped: else the old version came back this way.
  const ran = stopped ? stopped.images : previous?.images;
  for (const [app, repo] of ran ? [['api', 'koott-b'], ['site', 'koott-f']] : []) {
    const [is, short] = [git[app].commit(ran[app].commit), ran[app].commit.slice(0, 7)];
    if (!is || (app === 'api' && previous && !from)) problems.push(`The commit of ${repo} that runs now (${short}) is not in this copy, so nobody can say what changed since. Fetch the whole history.`);
    else if (!git[app].holds(is, commits[app])) problems.push(`The commit ${commits[app].slice(0, 7)} of ${repo} does not hold ${short}, which ${stopped ? 'the stopped release brought' : 'runs now'}. That would be going back: use \`back\`, which knows what is not safe.`);
  }
  const added = from ? git.api.changed(from, commits.api, '--diff-filter=AM', '--', notesOf.FOLDER) : files;
  const every = files.map((file) => {
    let note;
    try { note = JSON.parse(git.api.read(commits.api, file)); } catch (_) { problems.push(`The note ${path.basename(file)} is not JSON.`); note = null; }
    return { file: path.basename(file), path: file, note };
  }).filter((n) => n.note);
  const named = new Set(every.flatMap((n) => n.note.migrations || []));
  const inForce = every.filter((n) => added.includes(n.path) || (n.note.migrations || []).some((m) => waiting.some((w) => w.name === m)));
  // An old note that was only corrected does not speak for a new change.
  if (from && !git.api.changed(from, commits.api, '--diff-filter=A', '--', notesOf.FOLDER).length && git.api.changed(from, commits.api).some(notesOf.runs)) {
    problems.push('koott-b changed and nobody wrote a note about it. Add one in deploy/release/notes that says "stop old first" or "may run side by side".');
  }
  const meaning = notesOf.together(inForce, { waiting, named });
  problems.push(...meaning.problems);
  for (const { note } of inForce) {
    const needs = note.site?.needs;
    if (needs && !git.site.holds(needs, commits.site)) problems.push(`${note.story}: the site's commit ${commits.site.slice(0, 7)} does not hold ${needs.slice(0, 7)}, which this koott-b needs.`);
    for (const name of note.settings || []) {
      const [where, key, values] = name.startsWith('site:') ? ['the site', name.slice(5), settings.site] : ['koott-b', name, settings.api];
      if (!String(values[key] || '').trim()) problems.push(`Setting ${key} of ${where} must be set first (${note.story}).`);
    }
  }
  if (target.overlaps && meaning.stopOldFirst) problems.push('This release must stop the old version first, and this way of releasing lets old and new run together.');
  const copyRuns = await target.copyRuns();
  // Not at the first release: all that it brings was there when the copy began.
  if (copyRuns && previous) inForce.filter((n) => !n.note.wayBack).forEach((n) => problems.push(`The database copy is running, and the note ${n.file} does not say whether this writes a value that the old system does not know (wayBack). The old database would take it, and nobody would notice before the way back.`));
  if (waiting.length && copyRuns) {
    const { GROUPS } = require('../../scripts/production-upgrade/answers');
    const { NEW_COLUMNS } = require('../../scripts/production-upgrade/newColumns');
    const { copiedTables } = require('../../scripts/production-upgrade/check');
    notesOf.unansweredForTheCopy(waiting, { copied: copiedTables(), answers: [...GROUPS, { differences: Object.keys(NEW_COLUMNS) }] })
      .forEach((what) => problems.push(`The database copy is running, and ${what}. Neither scripts/production-upgrade/answers.js nor newColumns.js has an answer for that, so it could stop the copy or the way back.`));
    const { loadProduction, readColumn } = require('../../scripts/production-upgrade/structure');
    const production = loadProduction();
    const copied = copiedTables(production);
    notesOf.refusedByTheWayBack(waiting, {
      old: Object.fromEntries(production.tables.filter((t) => copied.includes(t.name)).map((t) => [t.name, t.columns.map((c) => readColumn(c).name)])),
      rules: [...production.constraints.map((c) => c.split(' ')[1]), ...production.indexes.map((i) => /^CREATE UNIQUE INDEX (\S+)/.exec(i)?.[1]).filter(Boolean)],
    }).forEach((what) => problems.push(`The database copy is running, and ${what}, which the old side has. The way back could then not bring every row. It waits until back.js end.`));
  }

  const running = { api: previous && await target.runningSettings('api'), site: previous && await target.runningSettings('site') };
  const differ = ['api', 'site'].flatMap((app) => (running[app] ? settingsOf.differences(running[app], settings[app]).map((d) => ({ ...d, app })) : []));
  const builtBefore = previous && settings.siteBuild && history.find((r) => r.id === previous.release)?.siteBuild;
  if (builtBefore) differ.push(...settingsOf.differences(builtBefore, settings.siteBuild).map((d) => ({ ...d, app: 'site' })));
  return {
    problems: [...new Set(problems)],
    environment: target.environment,
    commits,
    program: programCommit(),
    subjects: { api: git.api.subject(commits.api), site: git.site.subject(commits.site) },
    // Counted from what runs, not from a release that stopped: whoever approves sees all that is new.
    brings: Object.fromEntries(['api', 'site'].map((app) => { const old = previous && git[app].commit(previous.images[app].commit); return [app, old ? git[app].between(old, commits[app]) : null]; })),
    said,
    previous,
    turn: (await records.lastTurn()).n,
    migrations: waiting.map((m) => m.name),
    unknownDatabase: !applied,
    ask: notesOf.newThing(waiting),
    // The very first time there is no API yet that a site could ask.
    order: previous && !stopped ? meaning.order : 'api first',
    pause: meaning.pause,
    stopOldFirst: meaning.stopOldFirst,
    // What was not safe to go back over stays so until a release is good.
    back: meaning.back.safe && stopped ? stopped.back : meaning.back,
    // Bookings are paused since a release whose new API had started. This one takes that over with it.
    newStarted: Boolean(stopped),
    runs: runs || null,
    siteIll,
    notes: inForce.map((n) => n.note),
    differ,
    siteBuild: settings.siteBuild || null,
    setUp: (await target.setUp?.()) || null,
    stored: settings.stored,
    notices: [...(bare.length ? [`ATTENTION: the site lists ${bare.join(' and ')} now, though it was opened to clients before. If the old system leads, do not approve this: it would be refused. Start the workflow Release with old_system_leads ticked`] : []), ...[stopped ? openAgain(runs) : unknownRuns(runs)].filter(Boolean), ...ill, ...settings.notices],
  };
}

const OLD_LEADS = 'This release was started with --old-system-leads: the site may be without therapists and posts, because nobody is on it. The database is asked before anything changes, and has to agree';
/** Somebody else's words on the page: shown as they are, never as a picture, a table, or a link that hides its address. */
const plain = (text) => text.replace(/[\\`*_[\]<>|~#!]/g, '\\$&');

/** What one repository brings, commit by commit. */
function brought(repo, commits) {
  if (!commits) return `${repo}: the first release here, so everything up to this commit.`;
  if (!commits.length) return `${repo}: nothing new, the same commit as now.`;
  const more = commits.length - LISTED;
  return [`${repo}, ${commits.length} new:`, ...commits.slice(0, LISTED).map((c) => `  - ${c.slice(0, 7)} ${plain(c.slice(8))}`), ...(more > 0 ? [`  - and ${more} older ones: \`git log\` in ${repo} names them`] : [])].join('\n');
}

/** The page a person approves, in Markdown and in plain words. */
function page(p) {
  if (p.problems.length) return ['# This release cannot go out', '', 'Nothing was changed. What is missing:', '', ...p.problems.map((x) => `- ${x}`), ''].join('\n');
  const list = (title, items) => (items.length ? ['', `## ${title}`, '', ...items.map((x) => `- ${x}`)] : []);
  const paused = p.newStarted;
  const there = (app) => !p.runs || (p.runs.includes(app) && !(app === 'site' && p.siteIll));
  const open = paused && openAgain(p.runs);
  const was = (app) => (paused ? (app === 'api' ? (open ? 'NOT PAUSED, see below' : 'nothing, bookings are paused') : there('site') ? 'open for reading only' : p.siteIll ? 'not healthy, see below' : 'nothing') : p.previous ? p.previous.images[app].commit.slice(0, 7) : p.runs?.some((x) => (x === 'site') === (app === 'site')) ? 'unknown, see below' : 'nothing');
  return [
    `# Release to ${p.environment}`, '',
    '| | Runs now | Will run | Last change |', '|---|---|---|---|',
    `| koott-b (API and jobs) | ${was('api')} | ${p.commits.api.slice(0, 7)} | ${plain(p.subjects.api)} |`,
    `| koott-f (site) | ${was('site')} | ${p.commits.site.slice(0, 7)} | ${plain(p.subjects.site)} |`,
    ...list('Before you approve', [...new Set([
      ...p.notes.flatMap((n) => n.before || []), ...p.notices, ...(p.said.freshMayWait ? [`${p.said.freshMayWait}.`] : []), ...(p.said.oldSystemLeads ? [`${OLD_LEADS}.`] : []),
      ...(p.stopOldFirst ? ['No refunds by hand from the approval until the release has ended.'] : []),
    ])]),
    ...list('What happens after your approval', [
      `Nothing more is asked. ${paused ? `${open ? 'Bookings may be open now, and are paused from the approval.' : 'Bookings are paused already.'} They are open again when this release is good.` : p.environment === 'local' ? 'Bookings are paused for a short time, most often under a minute.' : 'Bookings are paused for more than two minutes: AWS needs that to end the old API and start the new one.'} ${there('site') ? `The site stays open for reading, but for ${p.environment === 'local' ? 'a few seconds' : 'some minutes'} while it changes itself.` : 'The site opens with it.'}`,
      p.stopOldFirst ? 'The old API and the old jobs stop completely before the new ones start. For this release that is a must: old and new together could sell one time twice.' : 'The old API and the old jobs stop before the new ones start.',
      ...(p.pause ? ['The old API stops already before the database is changed, so the pause is longer than usual.'] : []),
      p.order === 'site first' ? 'The site changes first, then the API.' : 'The API changes first, then the site.',
      p.back.safe ? (p.previous ? `If something is wrong, the versions that run now are put back without anybody acting. That takes ${p.environment === 'local' ? 'up to 5 minutes' : 'about 10 minutes on AWS'}.` : 'There is no version before this one. If something is wrong, everything is stopped.')
        : `If something is wrong${paused ? '' : ' after the new API has started'}, it does NOT go back by itself. Bookings stay paused, and ${p.back.decides} decides. Why: ${p.back.why}`,
      'A change to the database is never taken back.',
    ]),
    ...list('Changes to the database', p.unknownDatabase ? [`This is the first release here, so it is not known which of the ${p.migrations.length} changes the database has. It takes those that are missing.`] : p.migrations.length ? p.migrations : ['None.']),
    ...list('Every commit this brings', [brought('koott-b', p.brings.api), brought('koott-f', p.brings.site)]),
    ...list('Settings that differ from the running version', p.differ.map((d) => `${d.name} (${d.app === 'site' ? 'site' : 'koott-b'}): ${d.change}${d.from ? `, from "${d.from}" to "${d.to}"` : ''}`)),
    ...list('The set-up on AWS changes too', Object.entries(p.setUp || {}).filter(([, v]) => p.previous && v.now !== v.next).map(([app, v]) => `${SET_UP_OF[app]}: from version ${versionOf(v.now)} to version ${versionOf(v.next)}`)),
    ...list('What the changes need', p.notes.map((n) => `${n.story}: ${n.why}`)),
    ...list('Afterwards, by a person', [...new Set(p.notes.flatMap((n) => n.after || []))]),
    ...list('Checked', [...(p.said.pair ? [p.said.pair] : []), `The release program itself is from koott-b ${p.program}`, `koott-b: ${p.said.api}`, `koott-f: ${p.said.site}`, ...(p.said.staging ? [p.said.staging] : []), ...(p.setUp ? [`The set-up on AWS: ${Object.entries(p.setUp).map(([app, v]) => `${SET_UP_OF[app]} version ${versionOf(v.next)}`).join(', ')}`] : [])]), '',
  ].join('\n');
}

// ── build, run, back, finish ─────────────────────────────────────────────────────
async function build({ target, records, plan: p }) {
  const images = {};
  // Both environments have one image store, and koott-b's image is the same in both: production finds
  // the one that staging made. (The site's holds its addresses, so its name says for which it is.)
  const known = async (ref, id) => (await records.knowsImage(ref, id)) || Boolean(target.stagingStore && await openRecords(target.stagingStore).wasGood(ref, id));
  for (const app of ['api', 'site']) {
    const { ref, id, made } = await target.build(app, p.commits[app], p.siteBuild);
    // The name alone proves nothing: whoever may store images could have put another one there.
    if (made) await records.madeImage({ ref, id, commit: p.commits[app] });
    else if (!(await known(ref, id))) throw new Refused(`An image named ${ref} is stored already, and no plan or release of ours made it. Somebody has to look where it comes from, and remove it or take another commit.`);
    images[app] = { ref, id, commit: p.commits[app] };
  }
  return { ...p, images };
}

function newRelease(p, { kind, approvedBy, now }) {
  const at = new Date(now()).toISOString();
  return {
    id: `${at.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${p.images.api.commit.slice(0, 7)}-${p.images.site.commit.slice(0, 7)}`,
    kind, environment: p.environment, approvedBy, startedAt: at, state: 'running', images: p.images, previous: p.previous, migrations: p.migrations || [], ask: p.ask || null,
    order: p.order || 'api first', pause: Boolean(p.pause), back: p.back, said: p.said, siteBuild: p.siteBuild || null, newStarted: Boolean(p.newStarted), pausedBefore: Boolean(p.newStarted), madeFrom: p.madeFrom || nextOf(p.setUp), steps: [],
  };
}

async function hasImages(target, images) {
  for (const app of ['api', 'site']) if ((await target.imageId(images[app].ref)) !== images[app].id) throw new Refused(`The image of ${app} is not there any more, or is not the one that was built.`);
}

async function begin(ctx, r, turnNumber) {
  const { target, records, say, now, sleep } = ctx;
  await records.save(r).catch((err) => { throw new Refused(`The record cannot be written, so nothing was begun: ${err.message}`); });
  const turn = await records.take(r.id, turnNumber);
  say(`Release ${r.id}, approved by ${r.approvedBy}`);
  return toItsEnd(createSteps({ target, records, turn, say, now, sleep }).run(r));
}

async function wordCounts(target, r) {
  const why = r.said.oldSystemLeads && await wordRefused(target, r);
  if (why) throw new Refused(why);
}

async function run(ctx, p, approvedBy, { oldSystemLeads = false } = {}) {
  const { target, records, now, apiRepo, siteRepo } = ctx;
  if (p.environment !== target.environment) throw new Refused(`This plan is for ${p.environment}, not for ${target.environment}.`);
  if (p.problems.length || !p.images) throw new Refused('This plan is not ready to run: it has problems, or its images were not built.');
  const missing = await withDatabase(target);
  if (missing.length) throw new Refused(missing.join('\n'));
  await nobodyElse(records);
  if ((await records.lastTurn()).n !== p.turn) throw new Refused('There was another release after this plan was made. Make a new plan, so that what you approve is what happens.');
  for (const app of ['api', 'site']) if (p.images[app].commit !== p.commits[app]) throw new Refused('The images are not of the commits of this plan.');
  await hasImages(target, p.images);
  if (p.previous) await hasImages(target, p.previous.images);
  const settings = await settingProblems(target, siteRepo, p.commits.site);
  const wrong = [...((await whatRuns(target, records)).problems || []), ...changedSince(p.stored || [], settings.stored), ...setUpChanged(nextOf(p.setUp), nextOf(await target.setUp?.())), ...settings.problems];
  if (wrong.length) throw new Refused(`Something changed since the plan. Make a new one:\n${wrong.map((w) => `- ${w}`).join('\n')}`);
  // What was approved is what goes in: the database itself is asked, now that it may be.
  // Also at the first release: a database that does not answer has to be found out before anything is stopped.
  if (target.databaseFromRecords) {
    const applied = await appliedNow(target, (p.previous || p).images.api, p.setUp?.task.next);
    if (!applied) throw new Refused('The database did not say which changes it has. Is it available, and is its address right (DATABASE_URL)?');
    const more = p.unknownDatabase ? [] : waitingOf(gitOf(apiRepo), p.commits.api, applied).map((f) => path.basename(f, '.sql')).filter((m) => !p.migrations.includes(m));
    if (more.length) throw new Refused(`The database lacks changes that were not on the page: ${more.join(', ')}. Make a new plan.`);
  }
  const r = newRelease({ ...p, said: { ...p.said, ...(oldSystemLeads && { oldSystemLeads }) } }, { kind: 'release', approvedBy, now });
  await wordCounts(target, r);
  const missingWord = await wordMissing(target, records, r);
  if (missingWord) throw new Refused(missingWord);
  return begin(ctx, r, p.turn);
}

/** It broke off after it had begun, so something may be stopped. Never to be taken for "nothing was changed". */
class BrokeOff extends Error {}
const toItsEnd = (going) => going.catch((err) => { throw err instanceof Lost ? err : new BrokeOff(err.message, { cause: err }); });

const samePair = (a, b) => Boolean(a && b) && a.api.id === b.api.id && a.site.id === b.site.id;

/** Runs a pair that was good before. Without a name of who approves it only says what it would do. */
async function back(ctx, { to, approvedBy, decidedBy, oldSystemLeads }) {
  const { target, records, say, now } = ctx;
  await nobodyElse(records);
  const missing = await target.ready();
  if (missing.length) throw new Refused(missing.join('\n'));
  await sayDatabase(ctx);
  const { previous: current, stopped, history, runs, problems = [] } = await whatRuns(target, records);
  if (stopped && openAgain(runs)) say(`${openAgain(runs)}.`);
  if (problems.length) throw new Refused(problems.join('\n'));
  const allGood = history.filter((r) => r.kind === 'release' && r.state === 'good');
  const good = allGood.filter((r, i, all) => all.findIndex((x) => samePair(x.images, r.images)) === i).slice(0, KEEP);
  const at = stopped ? -1 : good.findIndex((r) => samePair(r.images, current?.images));
  // From a stop: the pair that ran until then. A newer good one may have been left on purpose.
  const before = stopped ? good.findIndex((r) => samePair(r.images, current?.images)) : at + 1;
  const wanted = to ? good.findIndex((r) => r.id === to) : before;
  const chosen = good[wanted];
  if (!chosen) throw new Refused(`There is no such release to go back to. These can be chosen: ${good.filter((_, i) => i !== at).map((r) => r.id).join(', ') || 'none'}.`);
  if (wanted === at) throw new Refused(`${chosen.id} is what runs now.`);
  await hasImages(target, chosen.images);
  // The same pair can have gone out twice, the second time with nothing new to say. What one of its releases says holds for all.
  const passed = good.slice(Math.max(at, 0), Math.max(wanted, 0));
  const over = [...(stopped ? [stopped] : []), ...allGood.filter((r) => passed.some((x) => samePair(x.images, r.images)))].filter((r) => !r.back.safe);
  if (over.length && !decidedBy) throw new Refused(`Going back over ${over.map((r) => r.id).join(', ')} is not safe: ${over.map((r) => r.back.why).join(' ')} ${[...new Set(over.map((r) => r.back.decides))].join(' and ')} decides. Say which role decided: --decided-by <${names.roles.join('|')}>.`);
  say(`Back to ${chosen.id}: koott-b ${chosen.images.api.commit.slice(0, 7)}, koott-f ${chosen.images.site.commit.slice(0, 7)}. Nothing is built, and the database stays as it is.`);
  if (!approvedBy) { say('Nothing was changed. To do it: the same command with --approved-by <name>.'); return null; }
  const p = {
    environment: target.environment, images: chosen.images, said: { ...(decidedBy && { decidedBy }), ...(oldSystemLeads && { oldSystemLeads }) },
    // From a stop there is nothing safe to return to: if this fails too, it is a stop again, with the same reason.
    previous: current, back: stopped ? stopped.back : { safe: true }, newStarted: Boolean(stopped), siteBuild: chosen.siteBuild,
    madeFrom: chosen.definitions, // it runs as it ran
  };
  const r = newRelease(p, { kind: 'back', approvedBy, now });
  await wordCounts(target, r);
  return begin(ctx, r, (await records.lastTurn()).n);
}

/** Without a name of who approves it only says what it would do. */
async function finish(ctx, { approvedBy, undo }) {
  const { target, records, say, now, sleep } = ctx;
  const missing = await target.ready();
  if (missing.length) throw new Refused(missing.join('\n'));
  await sayDatabase(ctx);
  const open = await records.unfinished();
  if (!open) { say('Every release here has ended. There is nothing to finish.'); return null; }
  if (open.alive) throw new Refused(`The release ${open.id} may still be running: it gave a sign of life less than two minutes ago.`);
  const r = await records.release(open.id);
  // It ended, and died before it could say that its turn is over. Doing it again would release anew.
  const over = FINISHED.includes(r.state);
  if (!approvedBy && over) { say(`The release ${r.id} has ended (${r.state}); only its turn is still open. Nothing was changed. To close it: the same command with --approved-by <name>.`); return null; }
  if (!approvedBy) {
    say(`The release ${r.id} stopped at: ${r.step || 'its beginning'}. ${undo ? 'It would be undone.' : 'It would go on from there.'} Nothing was changed. To do it: the same command with --approved-by <name>.`);
    return null;
  }
  const turn = await records.take(open.id, open.turn);
  if (over) { await turn.end(); say(`The release ${r.id} had ended already. Only its turn was closed.`); return r; }
  r.finishedBy = [...(r.finishedBy || []), approvedBy];
  say(`The release ${r.id} stopped at: ${r.step || 'its beginning'}. ${undo ? 'It is undone.' : 'It goes on from there.'}`);
  return toItsEnd(createSteps({ target, records, turn, say, now, sleep }).run(r, { undo: undo && `undone by ${approvedBy}` }));
}

/** The last lines, and the exit code. What went on in spite of a fault stands under them. */
function ending(r) {
  const { code, lines } = endOf(r);
  return { code, lines: [...lines, ...(r?.warnings || [])] };
}
/** What a person does when a stop could not be seen. */
function handStop(environment, site) {
  if (environment === 'local') return 'look with `docker ps`, and stop what runs';
  const { cluster, services } = names.aws(environment);
  return `in Amazon's console, ECS, cluster ${cluster}, set ${services.api} and ${services.jobs} to 0 desired tasks${site ? `, and ${services.site} too` : ''}, and wait until none of them has a task left`;
}
/** After a stop: what the site does (steps.js, afterStop). An older record does not say it. */
const SITE_NOW = {
  new: 'The new site is healthy and stays, for reading only.',
  'as before': 'The site was not changed and stays, for reading only.',
  previous: 'The site was not healthy. The previous one runs again, for reading only; what it asks the API for is missing.',
  stopped: 'THE SITE IS STOPPED TOO: visitors see an error page until the next release.',
  unknown: 'NOBODY KNOWS WHAT THE SITE DOES. Look at it, in ECS and with a browser.',
};
function endOf(r) {
  if (!r) return { code: 0, lines: [] };
  const pause = r.pausedBefore ? ' Bookings are open again. They were paused by an earlier release.' : r.pauseSeconds === undefined ? '' : ` Bookings were paused for ${r.pauseSeconds} s.`;
  switch (r.state) {
    case 'good': return { code: 0, lines: [`Good. koott-b ${r.images.api.commit.slice(0, 7)} and koott-f ${r.images.site.commit.slice(0, 7)} run.${pause}`] };
    case 'not changed': return { code: 2, lines: [`Not released: ${r.reason}. The old version ran all the time.`] };
    case 'went back': return { code: 2, lines: [`Went back: ${r.reason}. The previous three run again, ${r.backSeconds} s after it was noticed.`] };
    case 'waiting for a decision': return { code: 3, lines: [`Stopped: ${r.reason}.`, `BOOKINGS ARE PAUSED. Going back is not safe: ${r.back.why}`, ...(SITE_NOW[r.site] ? [SITE_NOW[r.site]] : []), `${r.back.decides} decides: ${r.previous ? 'either a corrected release (plan, build, run), or back with --decided-by' : 'what is corrected, and then a new release (plan, build, run). There is no earlier version to go back to'}.`] };
    case 'nothing runs': return { code: 3, lines: [`Stopped: ${r.reason}. There was no version before this one, so nothing runs.`] };
    default:
      // Nobody may believe that it is closed when nobody could see that it is.
      if (r.newStarted && !r.back.safe) return { code: 3, lines: [`${r.reason}.`, `BOOKINGS MAY BE OPEN. Going back is not safe, so the API and the jobs had to stop, and nobody could see that they did: ${r.backFailed}.`, `By hand, at once: ${handStop(r.environment)}. Then: release.js finish.`] };
      if (!r.previous) return { code: 3, lines: [`${r.reason}.`, `THE NEW VERSION MAY STILL RUN. There was none before it, so everything had to stop, and nobody could see that it did: ${r.backFailed}.`, `By hand: ${handStop(r.environment, true)}. Then: release.js finish.`] };
      return { code: 3, lines: [`KOOTT MAY BE CLOSED. ${r.reason}. Going back failed too: ${r.backFailed}.`, 'Look at it, then: release.js finish.'] };
  }
}

/** Says how it ended, and tells whoever watches when the new pair does not run. → the exit code */
async function close({ target, say }, r) {
  const { code, lines } = ending(r);
  lines.forEach((l) => say(l));
  // "not changed" is code 2 as well, but the old version ran all the time: nobody has to be woken.
  if (code && r.state !== 'not changed') await callSomebody(target, say);
  return code;
}
const callSomebody = async (target, say) => { await target.wentWrong?.().catch(() => say('The alarm for this could not be raised. Tell the others yourself.')); };

async function main(argv, { say = (line) => console.log(mask(line)), open = openTarget, now = Date.now, sleep } = {}) {
  const text = { type: 'string' };
  let target;
  try {
    const { values: v, positionals: [what, ...more] } = parseArgs({ args: argv, allowPositionals: true, options: {
      target: text, api: text, site: text, plan: text, to: text, out: text, stack: text, 'approved-by': text, 'decided-by': text, 'not-on-staging': text, 'fresh-may-wait': text, 'api-repo': text, 'site-repo': text, undo: { type: 'boolean' }, 'old-system-leads': { type: 'boolean' },
    } });
    if (what === 'pair') {
      const { commits } = JSON.parse(fs.readFileSync(v.plan, 'utf8'));
      say(`koott-b ${commits.api}, koott-f ${commits.site}`); // look.js reads this in the name of the job
      return 0;
    }
    if (!['plan', 'build', 'run', 'back', 'finish'].includes(what) || more.length) throw new Refused('Say what to do: plan, build, run, back or finish.');
    const approvedBy = (v['approved-by'] || '').trim();
    if (what === 'run' && !approvedBy) throw new Refused('Say who approved it: --approved-by <name>.');
    // The workflow hands on every field, also one that nobody filled in.
    const role = (field) => {
      const given = (v[field] || '').trim();
      if (['', names.nobody].includes(given)) return '';
      if (!names.roles.includes(given)) throw new Refused(`--${field} is a role, not a name or a reason, because everybody can read the run: ${names.roles.join(', ')}.`);
      return given;
    };
    const oldSystemLeads = Boolean(v['old-system-leads']);
    if (oldSystemLeads && !['plan', 'run', 'back'].includes(what)) throw new Refused('--old-system-leads belongs to plan, run or back. A release that is finished keeps what was said when it began.');
    const [decidedBy, notOnStaging, freshMayWait] = [role('decided-by'), role('not-on-staging'), role('fresh-may-wait')];
    const apiRepo = path.resolve(v['api-repo'] || ROOT);
    const siteRepo = path.resolve(v['site-repo'] || path.join(ROOT, '../koott-f'));
    target = open(v.target, { approvedBy: ['run', 'back', 'finish'].includes(what) ? approvedBy : '', stack: v.stack, apiRepo, siteRepo });
    const ctx = { target, records: openRecords(target.store, { now }), say, now, sleep, apiRepo, siteRepo };

    if (what === 'plan') {
      const p = await plan({ ...ctx, api: v.api, site: v.site, notOnStaging, freshMayWait, oldSystemLeads });
      const out = path.resolve(v.out || path.join(__dirname, '.out'));
      fs.mkdirSync(out, { recursive: true });
      const written = mask(page(p));
      fs.writeFileSync(path.join(out, 'page.md'), written);
      fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(p, null, 2));
      say(written);
      return p.problems.length ? 1 : 0;
    }
    if (what === 'build' || what === 'run') {
      if (!v.plan) throw new Refused('Say which plan: --plan <file>.');
      const p = JSON.parse(fs.readFileSync(v.plan, 'utf8'));
      if (what === 'build') {
        if (p.problems.length || p.environment !== target.environment) throw new Refused('This plan is not ready, or is for another environment.');
        const built = await build({ ...ctx, plan: p });
        fs.writeFileSync(v.plan, JSON.stringify(built, null, 2));
        say(`Built. koott-b: ${built.images.api.id}. koott-f: ${built.images.site.id}.`);
        return 0;
      }
      return await close(ctx, await run(ctx, p, approvedBy, { oldSystemLeads }));
    }
    return await close(ctx, what === 'back' ? await back(ctx, { to: v.to, approvedBy, decidedBy, oldSystemLeads }) : await finish(ctx, { approvedBy, undo: v.undo }));
  } catch (err) {
    if (err instanceof Lost) { say(err.message); return 3; }
    if (err instanceof BrokeOff && err.cause?.isGood) {
      say(`THE NEW VERSION RUNS AND IS GOOD, but that could not be written down: ${err.message}.`);
      say('Nothing was taken back. Before the next release: release.js finish.');
      return 3;
    }
    if (err instanceof BrokeOff) {
      say(`KOOTT MAY BE CLOSED, or bookings may be open on a version that failed: nobody knows what runs. The release broke off half way: ${err.message}.`);
      say(`To be sure that nobody books: ${handStop(target.environment)}. To end the release: release.js finish, or finish --undo.`);
      await callSomebody(target, say);
      return 3;
    }
    say(err instanceof Refused || err.code?.startsWith?.('ERR_PARSE_ARGS') ? err.message : `It stopped: ${err.stack}`);
    return 1;
  }
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });

module.exports = { main, plan, page, build, run, back, finish, ending, close };
