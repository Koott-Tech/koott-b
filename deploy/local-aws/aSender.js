/**
 * The return feed's own sender (scripts/database-copy/sender.js) as a program of its own, for the proofs on this
 * Mac: startSender({ env, dieAt, waitAt, heapMb, slot, origin, times }). `dieAt: 'noted:3'` kills it with SIGKILL when it
 * gets to that step for the third time; `waitAt`: it stops there as a whole (SIGSTOP) until s.kill('SIGCONT').
 *
 *   s.alive (how often it said that it got on or had nothing to do), s.lines, s.exited (a promise of { code, signal }), s.kill(signal), s.steps ({ step: times }), s.peakMb
 */
const { fork } = require('child_process');
const path = require('path');
const { sleep } = require('./copyPair');

const running = new Set();
function startSender({ env, dieAt = null, waitAt = null, heapMb = null, slot, origin, times }) {
  const p = fork(__filename, [JSON.stringify({ env, dieAt, waitAt, slot, origin, times })], { execArgv: heapMb ? [`--max-old-space-size=${heapMb}`] : [], env: { PATH: process.env.PATH, HOME: '/var/empty', TZ: 'UTC' }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const s = { p, lines: [], steps: {}, alive: 0, peakMb: 0, kill: (signal = 'SIGKILL') => p.kill(signal) };
  running.add(p);
  p.on('message', (m) => { if (m.line) s.lines.push(m.line); if (m.alive) s.alive += 1; if (m.step) s.steps[m.step] = (s.steps[m.step] || 0) + 1; if (m.mb) s.peakMb = Math.max(s.peakMb, m.mb); });
  s.exited = new Promise((resolve) => { p.on('exit', (code, signal) => { running.delete(p); s.over = { code, signal }; resolve(s.over); }); });
  return s;
}
const killAll = () => running.forEach((p) => p.kill('SIGKILL'));

if (require.main === module) {
  const { env, dieAt, waitAt, slot, origin, times } = JSON.parse(process.argv[2]);
  const { run } = require('../../scripts/database-copy/sender');
  const [[die, dieNth = 1], [wait, waitNth = 1]] = [dieAt, waitAt].map((x) => (x || '').split(':'));
  const seen = {};
  const at = (step) => {
    seen[step] = (seen[step] || 0) + 1;
    process.send({ step });
    if (step === die && seen[step] === Number(dieNth)) process.kill(process.pid, 'SIGKILL');
    // Stands still as a whole, as a program that is not given any time: only SIGCONT wakes it.
    if (step === wait && seen[step] === Number(waitNth)) process.kill(process.pid, 'SIGSTOP');
  };
  setInterval(() => process.send({ mb: Math.round(process.memoryUsage().rss / 1048576) }), 250).unref();
  run({ argv: [], env, out: (line) => process.send({ line }), forProof: true, at, slot, origin, times, alive: () => process.send({ alive: true }), onStop: (stop) => process.on('SIGTERM', stop) })
    .then(async (code) => { await sleep(50); process.exit(code); });
}

module.exports = { startSender, killAll };
