/**
 * Where a release goes. A target is an object with these methods and nothing the steps need to know
 * about Docker or AWS (story 9.2). It works only on what is there: what is missing is an error, it
 * never makes a cluster, a role, a store or a service.
 *
 *   ready()                 what is missing or not right, in words: []. Asks for the sign-in too
 *   checks(app, commit)     { ok: true | false | null, said }; null: nobody was asked
 *   settings(app)           { NAME: value } as stored, for 'api' (the jobs read the same) and 'site'
 *   settingVersions()       [{ app, name, version }] for every stored setting, secrets too. `version` is any
 *                           text that is another one after every change, and never tells the value.
 *                           sealed: false for one that is stored as plain text, where that can be told
 *   runningSettings(app)    the same as the running version has them, or null
 *   copyRuns()              whether the database copy runs, in either direction
 *   build(app, commit, siteBuild)   { ref, id, made }: the image and its fingerprint. An image that is there
 *                           is taken, made: false. siteBuild: the site's build settings, or null.
 *                           ref never holds the image store's address: records are masked and public
 *   imageId(ref)            the fingerprint, or null when there is no such image
 *   running(app)            null only when nothing of it is left, also nothing that is still stopping.
 *                           Else { id, release, alive, said, definition }: the image's fingerprint, the release given
 *                           to start(), and alive: false once it ended by itself or was told to stop.
 *                           others: true while something of another version is still on its way out: not up yet.
 *                           none: true while one is wanted and none is there. falls: how many of this version ended by themselves
 *                           made: false while one is wanted and AWS has not created any of this version yet. Only then may again() be called
 *                           definition: on AWS, which version of the task definition it is
 *   start(app, image, release, from)   only when running(app) is null. Must itself fail when one is there.
 *                           from: the definition it is made of. Not given: the newest one of the set-up
 *   again(app)              only on AWS: asks once more for what start() asked for, when nothing at all is there. Else false
 *   setUp()                 may be missing: { api, jobs, site, task }, each { next, now }: the set-up's version that
 *                           the next one is made of, and the one that what runs now was made of
 *   stop(app)               tells it to stop, with 30 seconds to finish. May be called again
 *   healthy(app)            its own health check: true | false. Never throws, nor does ask()
 *   ask(app, path)          { status, text }; status 0: no answer
 *   task(image, args, { ms, from })   { code, out, why, where }: a one-off from koott-b's image, inside the network, one at
 *                           a time. out can hold what the database holds, so it is never shown as it is.
 *                           why: the target's own words when it did not run to its end. where: its full text
 *   logs(app)               its log since it started
 *   databaseApi()           may be missing: why no release can end good, when the database API or the database is not there, or null
 *   wentWrong()             may be missing: tells whoever watches that a release did not end good
 *
 *   environment, branch     which, and the git name of the release branch (origin/… on GitHub)
 *   indexed                 whether search engines may list this site: only then has it a sitemap
 *   store                   for record.js      stagingStore   staging's, for production only
 *   limits                  its own times, where they differ from steps.js
 *   hides(value)            true for a setting that is stored but may not be read before the approval
 *   buildSettings()         the site's build settings, or null after the approval, when the images are there
 *   databaseFromRecords     true when the plan may not ask the database, but takes from the records what it has
 *   overlaps                true for a way of releasing that lets old and new run together. None does
 */
const METHODS = ['ready', 'checks', 'settings', 'settingVersions', 'runningSettings', 'copyRuns', 'build', 'imageId', 'running', 'start', 'stop', 'healthy', 'ask', 'task', 'logs'];
const TARGETS = { local: './local', staging: './aws', production: './aws' };

const { Refused } = require('../record');

/** Without an approval in this very call, a target can only be looked at. */
function lookOnly(target) {
  const no = async () => { throw new Refused('Nobody has approved this, so nothing may be changed.'); };
  return { ...target, start: no, again: no, stop: no, task: (image, args, more) => (args.includes('--status') ? target.task(image, args, more) : no()) };
}

function openTarget(environment, { approvedBy, ...options } = {}) {
  if (!Object.hasOwn(TARGETS, environment || '')) throw new Refused(`Say which environment: --target ${Object.keys(TARGETS).join('|')}`);
  let make;
  try { make = require(TARGETS[environment]); } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND' || !err.message.includes(TARGETS[environment])) throw err;
    throw new Refused(`Releasing to ${environment} is not built yet.`);
  }
  const target = make(environment, { ...options, approvedBy });
  return approvedBy ? target : lookOnly(target);
}

module.exports = { METHODS, TARGETS, openTarget, lookOnly };
