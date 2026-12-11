/**
 * Preloaded with `node -r` by tests that start `node server.js` as its own process: dotenv
 * is replaced by a no-op before server.js asks for it, so a laptop's .env never reaches the
 * test server (only the fake settings the test passes do).
 */
const Module = require('module');
const id = require.resolve('dotenv', { paths: [process.cwd()] });
const stub = new Module(id);
stub.filename = id;
stub.loaded = true;
stub.exports = { config: () => ({ parsed: {} }) };
require.cache[id] = stub;
