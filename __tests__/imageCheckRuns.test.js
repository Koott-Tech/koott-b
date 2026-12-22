/**
 * Story 1.2: `npm run check:image` removes only what is its own, and what a run left whose process
 * is gone (scripts/image-check/run.js). Another check may be going at the same time: one once
 * removed the other's containers, and a good image looked bad. `docker` is a stand-in here that
 * keeps its containers and networks in a file.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LABEL, PREFIX, newRun, isGone } = require('../scripts/image-check/run');

const DOCKER = `#!${process.execPath}
const fs = require('fs');
const file = process.env.FAKE_DOCKER;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args.join(' '));
const kind = args[0] === 'network' ? 'networks' : 'containers';
const rest = args.slice(args[0] === 'network' ? 1 : 0);
if (rest[0] === 'ps' || rest[0] === 'ls') {
  const [key, run] = rest[rest.indexOf('--filter') + 1].replace('label=', '').split('=');
  if (key === '${LABEL}') state[kind].filter((c) => !run || c.run === run).forEach((c) => console.log(rest.includes('--format') ? c.run : c.id));
} else if (rest[0] === 'rm') {
  state[kind] = state[kind].filter((c) => !rest.includes(c.id));
} else process.exitCode = 1; // no image, so the check itself ends at once
fs.writeFileSync(file, JSON.stringify(state));
`;

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-image-runs-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.mkdirSync(path.join(dir, 'tmp'));
  fs.writeFileSync(path.join(dir, 'bin', 'docker'), DOCKER, { mode: 0o755 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** One run of the check beside what these runs left: what is there afterwards. */
function checkBeside(runs) {
  const file = path.join(dir, 'state.json');
  const things = (kind) => runs.map((run, i) => ({ id: `${kind}${i}`, run }));
  fs.writeFileSync(file, JSON.stringify({ containers: things('c'), networks: things('n'), calls: [] }));
  runs.forEach((run) => {
    fs.mkdirSync(path.join(dir, 'tmp', PREFIX + run));
    fs.writeFileSync(path.join(dir, 'tmp', PREFIX + run, 'image.tar'), 'x');
  });
  const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/image-check/check.js'), 'some-image', '--contents'], {
    encoding: 'utf8', timeout: 30000,
    env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, TMPDIR: path.join(dir, 'tmp'), FAKE_DOCKER: file },
  });
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const left = (kind) => state[kind].map((c) => c.run).sort();
  return {
    status: r.status, out: r.stdout + r.stderr, calls: state.calls,
    left: { containers: left('containers'), networks: left('networks'), folders: fs.readdirSync(path.join(dir, 'tmp')).map((n) => n.slice(PREFIX.length)).sort() },
  };
}
const all = (...runs) => ({ containers: runs.sort(), networks: runs.sort(), folders: runs.sort() });
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

it('what a killed run left goes: containers, network and the unpacked image', () => {
  const { left, status } = checkBeside([newRun(deadPid())]);
  expect(left).toEqual(all());
  expect(status).toBe(1); // there is no image to check
});

it('a run that is still going keeps everything, beside a dead one, and is named', () => {
  const going = newRun();
  const { left, out } = checkBeside([going, newRun(deadPid())]);
  expect(left).toEqual(all(going));
  expect(out).toContain(`left alone: ${PREFIX}*${going}`);
});

it('what cannot be told stays: another machine, another user\'s process, a name of another kind', () => {
  const dead = newRun(deadPid());
  const elsewhere = `${dead[0] === '0' ? '1' : '0'}${dead.slice(1)}`;
  const unsure = [elsewhere, newRun(1), 'AbC123', `${dead}-x`];
  unsure.forEach((run) => expect([run, isGone(run)]).toEqual([run, false]));
  expect(checkBeside(unsure).left).toEqual(all(...unsure));
});

it('a link in the temp folder with a dead run\'s name is not followed or removed', () => {
  const run = newRun(deadPid());
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), 'x');
  fs.symlinkSync(target, path.join(dir, 'tmp', PREFIX + run));
  expect(checkBeside([]).left.folders).toEqual([run]);
  expect(fs.readdirSync(target)).toEqual(['keep']);
});

it('nothing is removed by name', () => {
  const { calls } = checkBeside([newRun(deadPid()), newRun()]);
  const removed = calls.filter((c) => /^(network )?rm /.test(c));
  expect(removed).toEqual(['rm -f -v c0', 'network rm n0']);
});
