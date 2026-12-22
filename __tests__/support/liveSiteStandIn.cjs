/**
 * The live site, on this machine, for tests that start scripts/wix-backup/refresh.js as its own
 * process: preloaded with `node -r`, it answers every fetch from the folder in LIVE_SITE and lets
 * nothing reach the network. Waits are 1,000 times shorter.
 *
 *   LIVE_SITE/answers.json  { "<whole address>": answer | [answer, answer, ... the last repeats] }
 *                           answer: { status, type, body, base64, location, retryAfter } (all optional)
 *   LIVE_SITE/asked.log     each address asked, in order: "<address> <requests open at that moment>"
 *   LIVE_SITE_WAIT_MS       how long each answer takes (5)
 *   LIVE_SITE_KILL_AT       an address at which the process is killed, as a power cut would
 */
const fs = require('fs');
const path = require('path');

const dir = process.env.LIVE_SITE;
const answers = JSON.parse(fs.readFileSync(path.join(dir, 'answers.json'), 'utf8'));
const times = new Map();
let open = 0;

const realTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => realTimeout(fn, (ms || 0) / 1000, ...a);

global.fetch = async (input) => {
  const url = String(input);
  open += 1;
  fs.appendFileSync(path.join(dir, 'asked.log'), `${url} ${open}\n`);
  if (url === process.env.LIVE_SITE_KILL_AT) process.kill(process.pid, 'SIGKILL');
  await new Promise((r) => { realTimeout(r, Number(process.env.LIVE_SITE_WAIT_MS) || 5); });
  open -= 1;
  const n = times.get(url) || 0;
  times.set(url, n + 1);
  const list = [].concat(answers[url] || { status: 404, body: '<html>Not found</html>' });
  const a = list[Math.min(n, list.length - 1)];
  if (a.networkError) throw new TypeError('fetch failed');
  const headers = { 'content-type': a.type || 'text/html', ...(a.location && { location: a.location }), ...(a.retryAfter && { 'retry-after': a.retryAfter }) };
  return new Response(a.base64 ? Buffer.from(a.base64, 'base64') : (a.body || ''), { status: a.status || 200, headers });
};
