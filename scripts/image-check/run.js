/**
 * What belongs to which run of check.js (story 1.2). Every run has an id, in the name and the
 * label of each container and network it makes and in the name of the folder it unpacks the image
 * in: <this machine>-<process id>-<random>. A run removes what carries its own id, and what a dead
 * run left: one of this machine whose process no longer exists. Anything else may belong to a run
 * that is still going, so it stays.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PREFIX = 'koott-b-image-';
const LABEL = 'koott-b-image-run';
const RUN_ID = /^([0-9a-f]{8})-([1-9]\d*)-[0-9a-f]{6}$/;

/** A process id says nothing about another machine, or another container on this one. */
function machine() {
  let processes = '';
  try { processes = fs.readlinkSync('/proc/self/ns/pid'); } catch (_) { /* not Linux */ }
  return crypto.createHash('sha256').update(`${os.hostname()} ${processes}`).digest('hex').slice(0, 8);
}
const newRun = (pid = process.pid) => `${machine()}-${pid}-${crypto.randomBytes(3).toString('hex')}`;

/** True only when that run's process certainly no longer exists. */
function isGone(run) {
  const [, where, pid] = RUN_ID.exec(run) || [];
  if (where !== machine()) return false;
  try {
    process.kill(Number(pid), 0); // sends nothing, only asks
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

const folderOf = (run) => path.join(os.tmpdir(), PREFIX + run);

/** The runs that have a folder here: real folders of this user, by name. */
function runsWithFolder() {
  return fs.readdirSync(os.tmpdir()).filter((name) => {
    if (!name.startsWith(PREFIX)) return false;
    const stat = fs.lstatSync(path.join(os.tmpdir(), name), { throwIfNoEntry: false });
    return Boolean(stat) && stat.isDirectory() && stat.uid === process.getuid();
  }).map((name) => name.slice(PREFIX.length));
}

module.exports = { PREFIX, LABEL, newRun, isGone, folderOf, runsWithFolder };
