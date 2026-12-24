/**
 * deploy/local-aws/ownRun.js: two proofs side by side get different names and ports, and each removes
 * its own things however it ends. Docker is a small stand-in here that keeps its containers in a file;
 * on the real one it is shown by the proofs themselves.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HERE = path.join(__dirname, '..', 'deploy', 'local-aws');
let dir; let tmp; let kept;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-run-test-'));
  tmp = path.join(dir, 'tmp');
  kept = path.join(dir, 'containers');
  fs.mkdirSync(tmp);
  fs.writeFileSync(kept, 'somebody-elses-db\n');
  // `up` makes one container of the project, `down` removes it. A port in the file `taken` is refused, as Docker does.
  fs.writeFileSync(path.join(dir, 'docker'), `#!${process.execPath}
const fs = require('fs'); const a = process.argv.slice(2); const kept = ${JSON.stringify(kept)};
const all = () => fs.readFileSync(kept, 'utf8').split('\\n').filter(Boolean); const save = (l) => fs.writeFileSync(kept, l.map((x) => x + '\\n').join(''));
if (a[0] === 'ps') console.log(all().join('\\n'));
if (a[0] === 'compose') {
  const name = a[2] + '-db-1';
  if (a.includes('down')) save(all().filter((n) => n !== name));
  if (a.includes('up')) {
    save([...all(), name]);
    const taken = ${JSON.stringify(path.join(dir, 'taken'))};
    if (fs.existsSync(taken)) { fs.rmSync(taken); console.error('Bind for 127.0.0.1:' + process.env.DB_PORT + ' failed: port is already allocated'); process.exit(1); }
  }
}
`, { mode: 0o755 });
});
afterEach(() => { jest.restoreAllMocks(); jest.dontMock('child_process'); fs.rmSync(dir, { recursive: true, force: true }); });

/** A proof in a process of its own: `body` runs with `run`, `stack` and `up()`, which starts its container. */
function proof(body, more = {}) {
  const code = `const stack = require(${JSON.stringify(path.join(HERE, 'stack'))}); const { ownRun, onFreePorts } = require(${JSON.stringify(path.join(HERE, 'ownRun'))});
    const run = ownRun('koott-made-up', { plain: [55001, 55002], ports: { api: 55003 } });
    const up = () => onFreePorts(run.plain, ['dbPort'], () => stack.compose(run.plain, ['up'], { stdio: 'ignore', env: { PATH: process.env.PATH, DB_PORT: String(run.plain.dbPort) } }), () => stack.remove(run.plain, { stdio: 'ignore' }));
    (async () => { ${body} })();`;
  const child = spawn(process.execPath, ['-e', code], { env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, TMPDIR: tmp, ...more }, timeout: 20000, detached: true });
  const p = { child, text: '', out: '' };
  p.said = (word) => new Promise((r) => { child.stdout.on('data', () => { if (p.text.includes(word)) r(); }); });
  child.stdout.on('data', (d) => { p.text += d; p.out += d; });
  child.stderr.on('data', (d) => { p.text += d; });
  p.exit = new Promise((r) => { child.on('close', r); });
  return p;
}
const SHOW = "console.log('RUN ' + JSON.stringify({ name: run.name, plain: run.plain, ports: run.ports }));";
const shown = (p) => JSON.parse(/RUN (.*)/.exec(p.text)[1]);
const lastLine = (p) => p.out.trim().split('\n').at(-1);
const nothingLeft = () => { expect(fs.readdirSync(tmp)).toEqual([]); expect(fs.readFileSync(kept, 'utf8')).toBe('somebody-elses-db\n'); };

it('the same proof six times at once: six names, no port twice, and nothing left of any', async () => {
  const all = Array.from({ length: 6 }, () => proof(`${SHOW} setTimeout(() => {}, 1500);`));
  expect(await Promise.all(all.map((p) => p.exit))).toEqual([0, 0, 0, 0, 0, 0]);
  const runs = all.map(shown);
  const ports = runs.flatMap((r) => [r.plain.dbPort, r.plain.restPort, r.ports.api]);
  expect(new Set(runs.map((r) => r.name)).size).toBe(6);
  expect(new Set(ports).size).toBe(18);
  ports.forEach((n) => expect(n).toBeGreaterThan(1023));
  runs.forEach((r) => expect(r.name).toMatch(/^koott-made-up-r\d{4}-\d{6}-[0-9a-f]{4}$/));
  all.forEach((p, i) => expect(lastLine(p)).toBe(`ok   nothing is left of ${runs[i].name}`));
  nothingLeft();
}, 30000);

it('two runs that the system gives the same port at the same moment: only one keeps it', () => {
  const answers = ['50001 50002', '50001 50003', '50004']; // the second run asks once more for the one it did not get
  jest.isolateModules(() => {
    jest.doMock('child_process', () => ({ spawnSync: () => ({ status: 0, stdout: answers.shift() }) }));
    jest.spyOn(os, 'tmpdir').mockReturnValue(tmp);
    const { freePorts } = require(path.join(HERE, 'ownRun'));
    expect([freePorts(2), freePorts(2)]).toEqual([[50001, 50002], [50003, 50004]]);
  });
});

it('its folder and its settings are for this user only, and in no other place', async () => {
  const p = proof(`const fs = require('fs'); ${SHOW} fs.writeFileSync(run.plain.envFile, 'x'); console.log('MODE ' + (fs.statSync(run.folder).mode & 0o777).toString(8), run.plain.envFile.startsWith(run.folder));`);
  expect(await p.exit).toBe(0);
  expect(p.text).toContain('MODE 700 true');
  nothingLeft();
}, 30000);

it.each([
  ['an error nobody caught', "up(); throw new Error('broken');", null, 1],
  ['TERM', "up(); console.log('UP'); setInterval(() => {}, 1000);", 'SIGTERM', 1],
  ['INT', "up(); console.log('UP'); setInterval(() => {}, 1000);", 'SIGINT', 1],
])('stopped by %s: its container, folder and ports go, its processes first, and nobody else\'s', async (_, body, signal, code) => {
  const p = proof(`run.atEnd(() => console.log('ITS PROCESSES')); ${body}`);
  if (signal) {
    await p.said('UP');
    expect(fs.readFileSync(kept, 'utf8')).toMatch(/koott-made-up-r.*-db-1/);
    p.child.kill(signal);
  }
  expect(await p.exit).toBe(code);
  expect(p.text).toContain('ITS PROCESSES');
  expect(lastLine(p)).toMatch(/^ok {3}nothing is left of koott-made-up-r/);
  nothingLeft();
}, 30000);

it.each([
  ['KILL', (p) => p.child.kill('SIGKILL')],
  ['TERM and at once KILL for its whole group, as when the queue\'s job has ended', (p) => { process.kill(-p.child.pid, 'SIGTERM'); process.kill(-p.child.pid, 'SIGKILL'); }],
])('stopped by %s: a process outside its group removes the same', async (_, stop) => {
  const p = proof("up(); console.log('UP'); setInterval(() => {}, 1000);");
  await p.said('UP');
  expect(fs.readdirSync(tmp).length).toBeGreaterThan(3);
  stop(p);
  await p.exit;
  for (const end = Date.now() + 15000; Date.now() < end && fs.readdirSync(tmp).length;) await new Promise((r) => { setTimeout(r, 100); });
  nothingLeft();
}, 30000);

it('a port that Docker finds taken: started again on another one', async () => {
  fs.writeFileSync(path.join(dir, 'taken'), '');
  const p = proof(`const before = run.plain.dbPort; up(); console.log('NOW ' + (before !== run.plain.dbPort));`);
  expect(await p.exit).toBe(0);
  expect(p.text).toContain('NOW true');
  nothingLeft();
}, 30000);

it('any other fault is not tried again', async () => {
  const p = proof("let n = 0; try { onFreePorts(run.plain, ['dbPort'], () => { n += 1; throw new Error('no such image'); }, () => {}); } catch (e) { console.log('SAID ' + n + ' ' + e.message); }");
  await p.exit;
  expect(p.text).toContain('SAID 1 no such image');
}, 30000);

it('what cannot be removed is named, and the run fails', async () => {
  const p = proof("require('fs').appendFileSync(" + JSON.stringify(kept) + ", run.name + '-stays\\n');");
  expect(await p.exit).toBe(1);
  expect(lastLine(p)).toMatch(/^FAIL left on this Mac: koott-made-up-r.*-stays$/);
}, 30000);

it('PROOF_FIXED=1: the name and the ports as written in the proof', async () => {
  const p = proof(SHOW, { PROOF_FIXED: '1' });
  expect(await p.exit).toBe(0);
  expect(shown(p)).toEqual({ name: 'koott-made-up', plain: { project: 'koott-made-up', envFile: path.join(HERE, '.env.koott-made-up'), dbPort: 55001, restPort: 55002 }, ports: { api: 55003 } });
}, 30000);

it('no proof starts a container beside this: every one that uses the two scripts asks for a run', () => {
  const files = fs.readdirSync(HERE).filter((f) => f.endsWith('.js') && !['stack.js', 'supabaseCopy.js', 'ownRun.js'].includes(f));
  const starts = files.filter((f) => /\b(stack|supabaseCopy|copy)\.(start|compose)\(|\bstartDatabase\(/.test(fs.readFileSync(path.join(HERE, f), 'utf8')));
  expect(starts.length).toBeGreaterThan(10);
  starts.forEach((f) => {
    const text = fs.readFileSync(path.join(HERE, f), 'utf8');
    expect([f, /ownRun\(/.test(text), /\bdbPort: \d|project: '/.test(text)]).toEqual([f, true, false]);
  });
});
