/**
 * The real server.js app for HTTP tests (story 13.6: the Express 5 upgrade's guard tests).
 *
 * journeyApp.buildApp() copies server.js's body parser; this loads server.js itself, so a
 * test goes through every app-level piece the Express upgrade can change: trust proxy, the
 * rate limiters, express.json with the webhook's raw-body hook, the debug wildcard, the
 * catch-all 404 and the global error handler.
 *
 * What is kept out:
 *   - app.listen: stubbed for the load, so no port is opened (and its callback is not called
 *     unless opts.runListenCallback asks; since story 13.4b it starts no job either way).
 *   - .env: the calling test mocks `dotenv` (jest.mock('dotenv', ...)), so a laptop's local
 *     settings never leak into a test; journeyApp.setTestEnv() sets fake ones instead.
 *   - process.on('uncaughtException') from server.js: it calls process.exit, which would
 *     take the Jest worker down. Its unhandledRejection logger stays (it only logs).
 *
 * controllers/clientController.js (and routes/clients.js, which requires it) are loaded
 * without Babel, as journeyApp.requireWithoutBabel explains.
 *
 *   jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
 *   jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
 *   const app = require('./support/serverApp.cjs').loadServer(require);
 *   const srv = await listen(app);   // one server for the whole file; request(srv) …
 *
 * Why one server per file: request(app) opens and closes a server per request. On macOS,
 * with Node's keep-alive agent and Jest's parallel workers, hundreds of short-lived ports
 * (the rate limit tests send 500+ requests) let a request now and then reach another
 * worker's server. A single server per file keeps every request on this app.
 */
const path = require('path');
const journey = require('./journeyApp.cjs');

const ROOT = path.join(__dirname, '..', '..');

/**
 * opts.runListenCallback: call server.js's listen callback (no port is opened), as a real
 * start would, so a test sees everything that runs at start (story 13.4b: no job does).
 */
function loadServer(jestRequire, env = {}, opts = {}) {
  journey.setTestEnv();
  // ALLOWED_ORIGINS is required (story 13.4a): one local origin unless the test gives its own.
  Object.assign(process.env, { LIVE_JOBS: 'off', AUTO_TASKS: 'off', BOOKING_SWEEPER: 'off', ALLOWED_ORIGINS: 'http://localhost:3000', ...env });
  ['ENABLE_DEBUG_ROUTES'].forEach((k) => { if (!(k in env)) delete process.env[k]; });

  const express = jestRequire('express');
  const realListen = express.application.listen;
  const exitListenersBefore = process.listeners('uncaughtException');
  express.application.listen = function listenStub(...args) {
    const cb = args.find((a) => typeof a === 'function');
    if (opts.runListenCallback && cb) cb();
    return { close: (cb) => cb && cb(), on() { return this; }, address: () => null };
  };
  try {
    return journey.requireWithoutBabel(path.join(ROOT, 'server.js'), jestRequire, [
      path.join(ROOT, 'routes', 'clients.js'),
      path.join(ROOT, 'controllers', 'clientController.js'),
    ]);
  } finally {
    express.application.listen = realListen;
    process.listeners('uncaughtException')
      .filter((l) => !exitListenersBefore.includes(l))
      .forEach((l) => process.removeListener('uncaughtException', l));
  }
}

/** Listen on a free port (all interfaces, as supertest does); resolves the http.Server. */
function listen(app) {
  const http = require('http');
  return new Promise((resolve) => { const server = http.createServer(app).listen(0, () => resolve(server)); });
}

const close = (server) => new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));

module.exports = { loadServer, listen, close };
