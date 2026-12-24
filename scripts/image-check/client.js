/**
 * The requests the image check sends to a koott-b that is about to be stopped; it runs in the
 * stand-in's container. Prints "ready" once they are in flight, then one JSON line:
 *   slow       the slow request's answer: status, rows, bytes, its Connection header
 *   answered   an answer whose work goes on after it (POST /api/events/workshop-register)
 *   idleClosedAt, refusedAt   when the idle connection closed, and new ones were refused
 */
const http = require('http');
const net = require('net');

const [, , host] = process.argv;
const port = 5001;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

const send = (path, { method = 'GET', body, agent } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host, port, path, method, agent, headers: body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, text, connection: res.headers.connection, at: Date.now(), complete: res.complete }));
    res.on('error', reject);
  });
  req.on('error', reject);
  req.end(body ? JSON.stringify(body) : undefined);
});
const connects = () => new Promise((resolve) => {
  const s = net.connect(port, host, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});

(async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let idleClosedAt = null;
  await send('/health', { agent });
  Object.values(agent.freeSockets).flat().forEach((s) => s.on('close', () => { idleClosedAt = Date.now(); }));

  const slow = send('/api/public/psychologists/made-up/packages', { agent: new http.Agent({ keepAlive: true }) })
    .catch((e) => ({ error: e.code }));
  const answered = await send('/api/events/workshop-register', {
    method: 'POST',
    body: { fullName: 'Made Up', email: 'made-up@example.invalid', countryCode: '+91', phone: '9000000000', eventSlug: 'made-up-event' },
  });
  console.log('ready');

  let refusedAt = null;
  for (let i = 0; i < 200 && !refusedAt; i += 1) {
    if (!(await connects())) refusedAt = Date.now();
    await wait(25);
  }
  const s = await slow;
  const rows = s.status === 200 ? JSON.parse(s.text).data.packages.length : 0;
  console.log(JSON.stringify({
    slow: { status: s.status, error: s.error, complete: s.complete, rows, bytes: (s.text || '').length, connection: s.connection, at: s.at },
    answered: { status: answered.status, text: answered.status === 200 ? undefined : answered.text, at: answered.at },
    idleClosedAt,
    refusedAt,
  }));
  process.exit(0);
})();
