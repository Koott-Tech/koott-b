/**
 * Story 1.2, criterion 4: `node worker.js --run <name>` waits for the work its job left running,
 * under the job's lock, and then exits. booking-sweeper returns once its bookings are queued; the
 * Meet links, emails and WhatsApp messages come after. Real processes, with fake settings, a
 * database API played by the server below, and locks played by support/fakePg.cjs.
 */
jest.setTimeout(120000);

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const { JOBS } = require('../jobs/registry');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');

const ROOT = path.join(__dirname, '..');
const support = (f) => path.join(__dirname, 'support', f);
const BOOKING = { id: 'made-up-session', payment_id: 'made-up-payment', status: 'cancelled', notified_at: null };

const children = new Set();
let bookings; // what the sweeper finds
let changes; // what listing-refresh finds
let writes; // changes to sessions, and whether a lock was held at that moment
const locks = new Set(); // open lock connections
let api;
let postgres;

beforeAll(async () => {
  api = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://api');
    const table = pathname.replace('/rest/v1/', '');
    const one = /pgrst\.object/.test(req.headers.accept || '');
    let body = [];
    let after = 0;
    if (table === 'sessions' && searchParams.get('source') === 'eq.website') body = bookings;
    else if (table === 'sessions' && searchParams.get('id') === `eq.${BOOKING.id}`) { body = [BOOKING]; after = 1000; } // the queued work's first read
    else if (table === 'listing_changes') body = changes;
    else if (table === 'internal_webhooks') body = [{ url: 'http://127.0.0.1:9/', secret: 'made-up' }];
    else if (table === 'payments' && bookings.length) body = [{ id: BOOKING.payment_id }];
    if (req.method === 'PATCH' && table === 'sessions') writes.push({ lockHeld: locks.size > 0 });
    req.resume();
    setTimeout(() => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(one && body.length ? body[0] : body));
    }, after);
  });
  postgres = net.createServer((socket) => {
    locks.add(socket);
    socket.on('error', () => {}).on('close', () => locks.delete(socket)).resume();
  });
  await Promise.all([api, postgres].map((s) => new Promise((r) => { s.listen(0, '127.0.0.1', r); })));
});
beforeEach(() => { bookings = []; changes = []; writes = []; });
afterAll(() => {
  children.forEach((c) => c.kill('SIGKILL'));
  api.closeAllConnections();
  api.close();
  postgres.close();
});

function run(name) {
  const child = spawn(process.execPath, ['-r', support('noDotenv.cjs'), '-r', support('fakePg.cjs'), 'worker.js', '--run', name], {
    cwd: ROOT,
    env: {
      ...REQUIRED_OK,
      PATH: process.env.PATH,
      LIVE_JOBS: 'on',
      SUPABASE_URL: `http://127.0.0.1:${api.address().port}`,
      DATABASE_URL: `postgresql://fake:fake@127.0.0.1:${postgres.address().port}/fake`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  // A run that never ends is stopped here, well before the worker's own 10 minutes.
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
  return new Promise((resolve) => {
    child.once('close', (code) => { clearTimeout(timer); children.delete(child); resolve({ name, code, out }); });
  });
}

it('booking-sweeper: the queued booking is finished, under the lock, before the exit', async () => {
  bookings = [BOOKING];
  const { code, out } = await run('booking-sweeper');
  expect(out).toContain('Job booking-sweeper done');
  expect(writes).toEqual([{ lockHeld: true }]); // notified_at, the last step of a cancelled booking
  expect(code).toBe(0);
});

it('a job that fails exits 1, also one that a worker reports only after several failures', async () => {
  changes = [{ id: 1, changed_at: new Date().toISOString() }];
  const { code, out } = await run('listing-refresh');
  expect(out).toContain('Job listing-refresh reported a failure');
  expect(code).toBe(1);
});

it('no job leaves a timer or a connection that would hold --run open', async () => {
  const names = JOBS.map((j) => j.name);
  const held = [];
  const next = async () => {
    for (let name = names.shift(); name; name = names.shift()) {
      const r = await run(name);
      if (!r.out.includes('Stopped: nothing left to do')) held.push(`${name}: exit ${r.code}, ${r.out.slice(-300)}`);
    }
  };
  await Promise.all([next(), next()]);
  expect(held).toEqual([]);
});
