/**
 * What the image check runs next to koott-b, instead of a database API: an HTTP server that
 * answers like PostgREST with made-up rows, slowly where the check needs work to be in flight.
 * GET /__seen lists the requests it got. On port 3001 there is also a booking whose confirmations
 * never went out; port 3002 has no rows. It runs in a container of the image under test.
 */
const http = require('http');

const seen = [];
const packages = Array.from({ length: 3000 }, (_, i) => ({ id: `row-${i}`, session_count: 1, package_type: 'made-up', description: 'x'.repeat(100) }));
const therapist = { id: 'made-up', shown_on_site: true, is_active: true };
const eventPage = { slug: 'made-up-event', content: { cms_data: { sessionJoinUrl: 'https://example.invalid/join', hero: { title: 'Made up' } } } };

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

const booking = { id: 'made-up-session', payment_id: 'made-up-payment', status: 'cancelled', notified_at: null };
const work = { id: 'made-up-work', session_id: booking.id, kind: 'booked', steps: {} }; // what is left to do for it

async function answer(req, res) {
  const path = req.url.replace(/^\/rest\/v1/, '').split('?')[0];
  if (path === '/__seen') return res.end(JSON.stringify(seen));
  req.resume();
  await new Promise((r) => { req.on('end', r); });
  const entry = { method: req.method, path, at: Date.now(), done: null };
  seen.push(entry);

  let body = [];
  if (path === '/psychologists' && req.method === 'GET') body = [therapist]; // on the site, or koott-b answers 404 at once
  if (path === '/packages') { await wait(6000); body = packages; } // the slow request
  if (path === '/rpc/analytics_claim_outbox') await wait(8000); // the running job
  if (path === '/leads' && req.method === 'GET') await wait(4000); // work after an answer
  if (path === '/event_pages') body = [eventPage];
  if (req.socket.localPort === 3001 && path === '/session_work') body = [work];
  if (req.socket.localPort === 3001 && path.startsWith('/rpc/')) body = path === '/rpc/take_session_work' ? { ok: true, work: [work] } : true;
  if (req.socket.localPort === 3001 && req.method === 'GET') {
    if (path === '/sessions' && /[?&]id=eq\./.test(req.url)) await wait(3000); // the booking's first step
    if (path === '/sessions') body = [booking];
    if (path === '/payments') body = [{ id: booking.payment_id }];
  }
  if (req.method === 'POST' && !path.startsWith('/rpc/')) body = [{ id: 'made-up-id' }];

  if (req.socket.localPort === 3002) body = [];

  entry.done = Date.now();
  const one = /pgrst\.object/.test(req.headers.accept || '');
  res.setHeader('Content-Type', 'application/json');
  if (one && !body.length) {
    res.statusCode = 406;
    return res.end(JSON.stringify({ code: 'PGRST116', message: 'no rows', details: null, hint: null }));
  }
  res.setHeader('Content-Range', body.length ? `0-${body.length - 1}/${body.length}` : '*/0');
  return res.end(JSON.stringify(one ? body[0] : body));
}

[3000, 3001, 3002].forEach((port) => http.createServer(answer).listen(port));
