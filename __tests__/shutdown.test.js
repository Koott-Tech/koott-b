/**
 * Story 1.2, criterion 4: the API stops cleanly on SIGTERM (utils/shutdown.js). A real server
 * process (support/slowApp.cjs) gets real signals.
 */
jest.setTimeout(20000);

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const running = [];

async function start(graceMs = 5000) {
  const child = spawn(process.execPath, [path.join(__dirname, 'support', 'slowApp.cjs')], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', GRACE_MS: String(graceMs) }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  running.push(child);
  const app = { child, out: '' };
  app.exit = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal, at: Date.now() })));
  child.stdout.on('data', (c) => { app.out += c; });
  while (!/port \d+/.test(app.out)) await wait(20);
  app.port = Number(app.out.match(/port (\d+)/)[1]);
  app.stop = () => { app.stoppedAt = Date.now(); child.kill('SIGTERM'); };
  return app;
}
afterEach(() => running.splice(0).forEach((c) => c.kill('SIGKILL')));

const get = (port, url, { agent, slowly = false } = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: url, agent }, (res) => {
    let bytes = 0;
    if (slowly) { res.pause(); setTimeout(() => res.resume(), 500); }
    res.on('data', (c) => { bytes += c.length; });
    res.on('end', () => resolve({ status: res.statusCode, bytes, connection: res.headers.connection, at: Date.now() }));
    res.on('error', reject);
  }).on('error', reject);
});

it('answers the request in flight, refuses new connections, and exits 0', async () => {
  const app = await start();
  const slow = get(app.port, '/slow', { agent: new http.Agent({ keepAlive: true }) });
  await wait(200);
  app.stop();
  await wait(100);
  await expect(get(app.port, '/')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  expect(await slow).toMatchObject({ status: 200, bytes: 11, connection: 'close' });
  expect(await app.exit).toMatchObject({ code: 0, signal: null });
});

it('a second and third signal change nothing', async () => {
  const app = await start();
  const slow = get(app.port, '/slow');
  await wait(200);
  app.stop();
  await wait(50);
  app.child.kill('SIGTERM');
  await wait(50);
  app.child.kill('SIGINT');
  expect(await slow).toMatchObject({ status: 200, bytes: 11 });
  expect(await app.exit).toMatchObject({ code: 0, signal: null });
  expect(app.out.match(/api\.stop/g)).toHaveLength(1);
});

it('an answer still being read is not cut', async () => {
  const app = await start();
  const big = get(app.port, '/big', { agent: new http.Agent({ keepAlive: true }), slowly: true });
  await wait(250);
  app.stop();
  expect(await big).toMatchObject({ status: 200, bytes: 20e6 });
  expect(await app.exit).toMatchObject({ code: 0 });
});

it('work begun after an answer gets its chance', async () => {
  const app = await start();
  await get(app.port, '/after');
  app.stop();
  expect(await app.exit).toMatchObject({ code: 0 });
  expect(app.out).toContain('after-work done');
});

it('idle connections, used or not, do not hold it', async () => {
  const app = await start();
  await get(app.port, '/', { agent: new http.Agent({ keepAlive: true }) });
  const unused = net.connect(app.port, '127.0.0.1');
  unused.on('error', () => {});
  await wait(100);
  app.stop();
  const { code, at } = await app.exit;
  expect(code).toBe(0);
  expect(at - app.stoppedAt).toBeLessThan(1000);
});

it('stops at the limit when a request never ends, and says so', async () => {
  const app = await start(500);
  const never = get(app.port, '/never').catch((e) => e.code);
  await wait(100);
  app.stop();
  const { code, at } = await app.exit;
  expect(code).toBe(0);
  expect(at - app.stoppedAt).toBeGreaterThanOrEqual(480);
  expect(await never).toBe('ECONNRESET');
  expect(app.out).toContain('shutdown.limit');
});
