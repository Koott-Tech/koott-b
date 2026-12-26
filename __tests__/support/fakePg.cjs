/**
 * Preloaded with `node -r` by tests that run `node worker.js --run` as its own process: `pg`'s
 * Client is replaced by one whose locks are always free. Its connection is a real socket to
 * DATABASE_URL's host and port, so the test sees how long the lock is held, and an open
 * connection keeps the process alive as pg's own does.
 */
const net = require('net');
const pg = require(require.resolve('pg', { paths: [process.cwd()] }));

class FakeClient {
  constructor({ connectionString }) { this.url = new URL(connectionString); }
  on() { return this; }
  connect() {
    return new Promise((resolve, reject) => {
      this.socket = net.connect(Number(this.url.port), this.url.hostname, resolve).on('error', reject);
    });
  }
  async query() { return { rows: [{ locked: true, released: true, door: 'none' }] }; }
  unref() { this.socket.unref(); }
  async end() { this.socket.destroy(); }
}
Object.defineProperty(pg, 'Client', { value: FakeClient });
