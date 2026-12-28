/**
 * koott-b as a process of its own, on a port that is free.
 *
 *   freePort()                       a port nobody listens on, below those the system hands out by itself
 *                                    (Linux from 32768, macOS from 49152), so no connection takes it later
 *   startProgram(file, { env, port })  starts it: { child, port, out, stdout, exit }; exit: { code, signal }
 *   startServer({ env })             server.js, up: /health answered, and it was this one. A port that another
 *                                    program took meanwhile is tried again on another; anything else that
 *                                    ends the server is an error with the server's own words
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const [FROM, TO] = [10000, 32767];
const TRIES = 20; // a taken port ends server.js within a second
const UP_MS = 30000;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** false when somebody listens on it. Any other error is told. */
const canListen = (port, host) => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)));
  s.listen({ port, host }, () => s.close(() => resolve(true)));
});
// On a Mac 127.0.0.1 and "every address" can each have the port: both are asked.
const isFree = async (port) => await canListen(port) && canListen(port, '127.0.0.1');

async function freePort() {
  const count = TO - FROM + 1;
  const first = Math.floor(Math.random() * count);
  // eslint-disable-next-line no-await-in-loop
  for (let i = 0; i < count; i += 1) { const port = FROM + ((first + i) % count); if (await isFree(port)) return port; }
  throw new Error(`No free port from ${FROM} to ${TO}`);
}

function startProgram(file, { env, port }) {
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'noDotenv.cjs'), file], {
    cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, port, out: '', stdout: '' };
  child.stdout.on('data', (c) => { run.out += c; run.stdout += c; });
  child.stderr.on('data', (c) => { run.out += c; });
  run.exit = new Promise((resolve) => { child.once('close', (code, signal) => resolve({ code, signal })); }); // with all it wrote
  return run;
}

const health = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/health', agent: false, timeout: 5000 }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, text }));
    res.on('error', () => resolve(null));
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(null));
});

/** `take`: where the port comes from; a test of this file gives a taken one, and fewer tries. */
async function startServer({ env, take = freePort, tries = TRIES }) {
  for (let i = 1; ; i += 1) {
    /* eslint-disable no-await-in-loop */
    const mark = Math.random().toString(16).slice(2, 9).padEnd(7, '0'); // /health says it: which program answers
    const run = startProgram('server.js', { env: { ...env, GIT_COMMIT: mark }, port: await take() });
    let ended = null;
    const over = run.exit.then((e) => { ended = e; return null; }); // whoever has the port may never answer
    let answer = null;
    const until = Date.now() + UP_MS;
    while (!ended && !(answer?.status === 200 && answer.text.includes(mark)) && Date.now() < until) { await wait(50); answer = await Promise.race([health(run.port), over]); }
    if (!ended && answer?.status === 200 && answer.text.includes(mark)) return run;
    if (!ended) { run.child.kill('SIGKILL'); await run.exit; }
    if (!(ended && /EADDRINUSE/.test(run.out)) || i >= tries) {
      throw new Error(`server.js did not start: ${ended ? `it ended with ${JSON.stringify(ended)}` : `no /health of its own in ${UP_MS / 1000} s, the last answer was ${JSON.stringify(answer)}`} (try ${i}). It said:\n${run.out.slice(-4000)}`);
    }
    /* eslint-enable no-await-in-loop */
  }
}

module.exports = { freePort, startProgram, startServer, FROM, TO };
