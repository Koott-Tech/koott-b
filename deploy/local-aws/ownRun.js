/**
 * A name, free ports and a folder for one run of a proof, so that two proofs, or the same one twice,
 * can work side by side on this Mac.
 *
 *   const run = ownRun('koott-files-flow', { plain: [55674, 55675], supabase: [55673, 55671], ports: { front: 55677 } });
 *   run.name       koott-files-flow-r1224-061500-9f3c: which proof, and when it began (month and day, time)
 *   run.folder     of this user only: the settings file with the made-up passwords, logs, certificates
 *   run.plain      for stack.js      run.supabase   for supabaseCopy.js      run.ports   the proof's own
 *   run.atEnd(fn)  fn runs first when the run ends or is stopped (to kill the processes it started)
 *
 *   PROOF_FIXED=1 node ...   the name and the ports given above, and .env.<name> beside this file, for
 *                            looking into a run by hand. One such run at a time
 *
 * The system chooses the ports (port 0, on 127.0.0.1). Two runs never get the same one: a run keeps
 * each port with a file only one can make (koott-proof-port-<port> in the temporary folder). A
 * program that is not a proof knows nothing of the file: when Docker finds a port taken after all,
 * onFreePorts() starts that server again on another.
 *
 * However the run ends (also by an error, TERM or INT), it removes what it made, by its own name, and
 * its last line says that nothing is left. The queue kills a job 10 seconds after TERM, and at once when
 * the job's first process has ended. So a small process outside the job's group waits for the proof to be
 * gone, and removes what a killed one left, within a few seconds.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const FIXED = process.env.PROOF_FIXED === '1';
/** The names given here, and no other container's: prove.js leaves them out of what it compares. */
const OWN_NAME = /-r\d{4}-\d{6}-[0-9a-f]{4}(?![0-9a-z])/;

const portFile = (port) => path.join(os.tmpdir(), `koott-proof-port-${port}`);
const FREE = "const net = require('net'); let left = Number(process.argv[1]); const all = []; for (let i = left; i; i -= 1) { const s = net.createServer(); all.push(s); s.listen(0, '127.0.0.1', () => { left -= 1; if (!left) { console.log(all.map((x) => x.address().port).join(' ')); all.forEach((x) => x.close()); } }); }";

/** `count` ports free now, which no other run has. */
function freePorts(count) {
  const mine = [];
  for (let i = 0; mine.length < count; i += 1) {
    if (i === 50) throw new Error('no free port was found');
    const r = spawnSync(process.execPath, ['-e', FREE, String(count - mine.length)], { encoding: 'utf8', timeout: 20000 });
    for (const port of (r.stdout || '').split(/\s+/).filter(Boolean).map(Number)) {
      try { fs.writeFileSync(portFile(port), `${process.pid}\n`, { flag: 'wx', mode: 0o600 }); mine.push(port); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
  }
  return mine;
}

const TAKEN = /port is already allocated|address already in use|ports are not available/i;
/** go(), and again with new ports in at[keys] when one is taken; undo() first removes what go() made. */
function onFreePorts(at, keys, go, undo) {
  for (let i = 1; ; i += 1) {
    try { return go(); } catch (err) {
      if (!at.newPorts || i === 5 || !TAKEN.test(err.message)) throw err;
      undo();
      at.newPorts(keys);
    }
  }
}

const runs = [];
let stopping = false;

function docker(args) {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean);
}
/** What Docker has of a run: its name, or its name and a part (`-db-1`, `_default`). */
const inDocker = (name) => [['ps', '-a', '--filter', `name=${name}`, '--format', '{{.Names}}'], ['network', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}'], ['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}']]
  .flatMap(docker).filter((n) => (n === name || n.startsWith(`${name}-`) || n.startsWith(`${name}_`)) && (OWN_NAME.test(name) || !OWN_NAME.test(n)));

function removeRun(run) {
  run.ends.forEach((fn) => { try { fn(); } catch { /* the rest is removed all the same */ } });
  for (let i = 0; i < 3 && inDocker(run.name).length; i += 1) {
    if (run.supabase) require('./supabaseCopy').remove(run.supabase);
    if (run.plain) require('./stack').remove(run.plain, { stdio: 'ignore' });
  }
  if (run.plain) fs.rmSync(run.plain.envFile, { force: true });
  fs.rmSync(run.folder, { recursive: true, force: true });
  run.claimed.forEach((port) => fs.rmSync(portFile(port), { force: true }));
  return inDocker(run.name);
}

/** What the process outside the group is told of the runs, again after each change. */
let watcher;
function tellWatcher() {
  if (!watcher) {
    watcher = spawn(process.execPath, [__filename, '--after', String(process.pid)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    for (const x of [watcher, watcher.stdin]) { x.on('error', () => {}); x.unref(); }
  }
  watcher.stdin.write(`${JSON.stringify(runs.map(({ name, folder, plain, supabase }) => ({ name, folder, plain, supabase })))}\n`);
}

/** That process: its input ends when the proof is gone, however. A run that removed its folder has removed the rest before. */
function afterwards(pid) {
  const told = JSON.parse(fs.readFileSync(0, 'utf8').trim().split('\n').at(-1)); // waits here
  const mine = fs.readdirSync(os.tmpdir()).filter((f) => /^koott-proof-port-\d+$/.test(f)).map((f) => path.join(os.tmpdir(), f))
    .filter((f) => { try { return fs.readFileSync(f, 'utf8').trim() === pid; } catch { return false; } });
  for (const run of told.filter((r) => fs.existsSync(r.folder))) {
    if (run.plain) run.plain.newPorts = !FIXED;
    // Once more after a moment: Docker may still finish what the killed proof had asked for.
    const again = () => { try { removeRun({ ...run, ends: [], claimed: [] }); } catch { /* the second time, or the name tells */ } };
    again();
    setTimeout(again, 4000);
  }
  mine.forEach((f) => fs.rmSync(f, { force: true }));
}

/** The last thing the process does, in one go: nothing may wait here. */
function end() {
  const left = [];
  for (const run of runs) {
    try { left.push(...removeRun(run)); } catch (err) { left.push(`${run.name}: ${err.message}`); }
  }
  if (left.length) process.exitCode = 1;
  console.log(left.length ? `FAIL left on this Mac: ${left.join(', ')}` : `ok   nothing is left of ${runs.map((r) => r.name).join(' and ')}`);
}

function ownRun(base, { plain, supabase, ports = {} } = {}) {
  if (!runs.length) {
    process.once('exit', end);
    // Stays in place: a second TERM does not break off the removal.
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (stopping) return; stopping = true; console.log(`stopped by ${signal}`); process.exit(1); });
  }
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().replace(/[-:]/g, ''); // 20261224T061500…, this Mac's time
  const name = FIXED ? base : `${base}-r${now.slice(4, 8)}-${now.slice(9, 15)}-${crypto.randomBytes(2).toString('hex')}`;
  const run = { name, claimed: [], ends: [], folder: fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)), atEnd: (fn) => run.ends.push(fn) };
  runs.push(run);
  const claim = (keys) => { const got = freePorts(keys.length); run.claimed.push(...got); return Object.fromEntries(keys.map((k, i) => [k, got[i]])); };
  const withPorts = (rest, fixed) => {
    const at = { ...rest, ...fixed };
    if (FIXED) return at;
    // Not listed with the ports: Object.values(run.ports) is ports only.
    Object.defineProperty(at, 'newPorts', { value: (keys) => { Object.assign(at, claim(keys)); if (watcher) tellWatcher(); return at; } });
    return at.newPorts(Object.keys(fixed));
  };
  const two = ([dbPort, restPort]) => ({ dbPort, restPort });
  if (plain) run.plain = withPorts({ project: name, envFile: FIXED ? path.join(__dirname, `.env.${name}`) : path.join(run.folder, 'stack.env') }, two(plain));
  if (supabase) run.supabase = withPorts({ name: `${name}-supabase` }, two(supabase));
  run.ports = withPorts({}, ports);
  tellWatcher();
  return run;
}

if (require.main === module && process.argv[2] === '--after') afterwards(process.argv[3]);

module.exports = { ownRun, onFreePorts, freePorts, inDocker, OWN_NAME };
