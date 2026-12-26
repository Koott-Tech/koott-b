/**
 * Stopping cleanly on SIGTERM / SIGINT (story 1.2; the Shutdown convention: stop taking work,
 * finish what is in flight within 25 seconds). ECS sends SIGTERM and kills after 30.
 *
 *   const shutdown = createShutdown();
 *   shutdown.onSignals();                      // server.js, before anything slow loads
 *   shutdown.watch(app.listen(PORT));
 *   shutdown.stopping()                        // true once a stop has begun
 *   shutdown.atEnd(fn)                         // one thing to do when nothing is left, before the exit
 *
 *   exitWhenIdle({ code: 0, limitMs });        // worker.js, once its jobs are done; --run too
 *
 *   askToStop(); stopAsked()                   // long work asks this before it takes up the next piece
 *
 * The API, on the first signal (later ones change nothing):
 *   1. the listener closes at once, so a new connection is refused and traffic moves away;
 *   2. connections with no request on them are closed;
 *   3. requests in flight are answered in full, with `Connection: close`;
 *   4. the process exits 0 when nothing is left to do, or at the limit, whatever is left.
 *
 * Work started after an answer (emails, Meet links, audit rows) needs no registration: step 4
 * waits for Node's own event loop to run empty, so every open call or retry timer counts. The
 * price: a housekeeping timer must be unref()'d, or each stop takes the full limit
 * (__tests__/shutdownServer.test.js checks it). What is still running at the limit is lost.
 *
 * Connections are tracked here because http.Server.close() also destroys a connection whose
 * answer has ended but not yet left the process: a large answer to a slow reader is cut.
 */
const net = require('net');
const logger = require('./logger');

const SHUTDOWN_GRACE_MS = 25 * 1000;

let asked = false;
const askToStop = () => { asked = true; };
const stopAsked = () => asked;

/**
 * Exit with `code` once the event loop has nothing left, or with `limitCode` after limitMs. `code` may
 * be a function, asked at the end. `last`: one thing more to do then, before the exit; it never throws.
 */
function exitWhenIdle({ code = 0, limitCode = code, last = null, limitMs = SHUTDOWN_GRACE_MS, log = logger, proc = process } = {}) {
  const from = Date.now();
  const timer = setTimeout(() => {
    log.warn({ event: 'shutdown.limit', ms: Date.now() - from, left: proc.getActiveResourcesInfo() }, 'Stopping at the time limit with work unfinished');
    proc.exit(limitCode);
  }, limitMs);
  timer.unref(); // it must not itself keep the process alive
  proc.once('beforeExit', () => {
    const leave = () => {
      log.info({ event: 'shutdown.done', ms: Date.now() - from }, 'Stopped: nothing left to do');
      proc.exit(typeof code === 'function' ? code() : code);
    };
    if (last) last().finally(leave); else leave();
  });
}

function createShutdown({ graceMs = SHUTDOWN_GRACE_MS, log = logger, proc = process } = {}) {
  let server = null;
  let stopping = false;
  let last = null;
  const answers = new Set(); // responses not yet closed
  const busy = new Map(); // every open socket -> how many of those are on it

  const closeIfIdle = (socket) => { if (busy.get(socket) === 0) socket.destroySoon(); };

  function watch(httpServer) {
    if (!httpServer) return httpServer; // app.listen is stubbed in tests
    server = httpServer;
    server.on('connection', (socket) => {
      busy.set(socket, 0);
      socket.once('close', () => busy.delete(socket));
    });
    server.on('request', (req, res) => {
      const { socket } = req;
      answers.add(res);
      busy.set(socket, (busy.get(socket) || 0) + 1);
      res.once('close', () => {
        answers.delete(res);
        if (!busy.has(socket)) return;
        busy.set(socket, busy.get(socket) - 1);
        if (stopping) closeIfIdle(socket);
      });
    });
    return server;
  }

  function stop(signal) {
    if (stopping) return;
    stopping = true;
    askToStop();
    log.info({ event: 'api.stop', signal, inFlight: answers.size }, `API stopping (${signal})`);
    exitWhenIdle({ limitMs: graceMs, log, proc, last });
    if (!server) return;
    net.Server.prototype.close.call(server); // the listener only; see the header
    answers.forEach((res) => {
      if (res.headersSent) return;
      res.setHeader('Connection', 'close');
      res.removeHeader('Keep-Alive');
    });
    [...busy.keys()].forEach(closeIfIdle);
  }

  // `on`, not `once`: with the handler gone, a second signal would kill the process.
  const onSignals = () => ['SIGTERM', 'SIGINT'].forEach((s) => proc.on(s, () => stop(s)));

  return { watch, stop, onSignals, stopping: () => stopping, atEnd: (fn) => { last = fn; } };
}

module.exports = { createShutdown, exitWhenIdle, askToStop, stopAsked, SHUTDOWN_GRACE_MS };
