/**
 * A small server run as its own process by shutdown.test.js, wired as server.js is
 * (utils/shutdown.js). Env: GRACE_MS. Prints its port.
 *   GET /slow    answers after 700 ms
 *   GET /big     20 MB, already ended when the reader has taken little of it
 *   GET /after   answers at once, then works 700 ms and writes "after-work done"
 *   GET /never   never answers
 */
const http = require('http');
const { createShutdown } = require('../../utils/shutdown');

const line = (text) => process.stdout.write(`${text}\n`);
const log = { info: (f) => line(JSON.stringify(f)), warn: (f) => line(JSON.stringify(f)) };
const shutdown = createShutdown({ graceMs: Number(process.env.GRACE_MS), log });
shutdown.onSignals();

const server = shutdown.watch(http.createServer((req, res) => {
  if (req.url === '/slow') setTimeout(() => res.end('slow answer'), 700);
  else if (req.url === '/big') res.end(Buffer.alloc(20e6, 'a'));
  else if (req.url === '/after') { res.end('ok'); setTimeout(() => line('after-work done'), 700); }
  else if (req.url !== '/never') res.end('ok');
}));
server.listen(0, '127.0.0.1', () => line(`port ${server.address().port}`));
