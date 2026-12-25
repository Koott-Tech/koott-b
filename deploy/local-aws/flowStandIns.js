/**
 * What koott-b talks to in bookingFlow.js and assessmentFlow.js besides its database, all on
 * 127.0.0.1:
 *
 *   outside   api.razorpay.com, oauth2.googleapis.com and www.googleapis.com, over TLS with a
 *             certificate made for this run (flowGuard.cjs sends those hosts here)
 *   nearby    koott-f's /api/revalidate, file storage and the sign-in service, over HTTP
 *   tap       passes requests on to PostgREST and can stop at one of them, so a process can be
 *             killed at a known moment
 *   mail      a mail server (assessmentFlow.js only) that can be away, or refuse one address
 *
 * Razorpay here keeps the rules koott-b leans on: Basic auth with the test keys, amounts in paise,
 * a payment belongs to an order, and refunds never add up to more than was paid. The key secret
 * and webhook secret are made for the run, and every signature is a real HMAC with them.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const tls = require('tls');
const path = require('path');
const { execFileSync } = require('child_process');

const OUTSIDE_HOSTS = ['api.razorpay.com', 'oauth2.googleapis.com', 'www.googleapis.com'];

function certificate(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert,
    '-subj', '/CN=koott booking flow stand-in', '-addext', `subjectAltName=${[...OUTSIDE_HOSTS.map((h) => `DNS:${h}`), 'IP:127.0.0.1'].join(',')}`], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), file: cert };
}

const bodyOf = (req) => new Promise((resolve, reject) => {
  const parts = [];
  req.on('data', (d) => parts.push(d));
  req.on('end', () => resolve(Buffer.concat(parts)));
  req.on('error', reject);
});
const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const listen = (server, port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

// ── Razorpay ─────────────────────────────────────────────────────────────────────────────────
function razorpay() {
  const keys = { id: `rzp_test_${crypto.randomBytes(7).toString('hex')}`, secret: crypto.randomBytes(12).toString('hex'), webhook: crypto.randomBytes(12).toString('hex') };
  const orders = new Map();
  const payments = new Map();
  const refunds = new Map();
  let made = 0;
  let onOrder = null; // awaited before the next order is answered
  const id = (kind) => { made += 1; return `${kind}_Flow${String(made).padStart(10, '0')}`; };
  const now = () => Math.floor(Date.now() / 1000);
  const refusal = (description, field) => ({ error: { code: 'BAD_REQUEST_ERROR', description, source: 'business', step: 'payment_initiation', reason: 'input_validation_failed', field, metadata: {} } });
  const missing = [400, refusal('The id provided does not exist')];

  /** [status, body] for one call, as api.razorpay.com answers it. */
  async function answer(method, url, headers, body) {
    if (headers.authorization !== `Basic ${Buffer.from(`${keys.id}:${keys.secret}`).toString('base64')}`) return [401, refusal('Authentication failed')];
    const [, , kind, one, more] = url.pathname.split('/');
    if (method === 'POST' && kind === 'orders' && !one) {
      if (!Number.isInteger(body.amount) || body.amount < 100) return [400, refusal('Order amount less than minimum amount allowed', 'amount')];
      const order = { id: id('order'), entity: 'order', amount: body.amount, amount_paid: 0, amount_due: body.amount, currency: body.currency, receipt: body.receipt, status: 'created', attempts: 0, notes: body.notes || [], created_at: now() };
      orders.set(order.id, order);
      if (onOrder) { const wait = onOrder; onOrder = null; await wait(order); }
      return [200, order];
    }
    if (method === 'GET' && kind === 'orders' && more === 'payments') {
      if (!orders.has(one)) return missing;
      const items = [...payments.values()].filter((p) => p.order_id === one);
      return [200, { entity: 'collection', count: items.length, items }];
    }
    if (method === 'GET' && kind === 'orders' && one && !more) return orders.has(one) ? [200, orders.get(one)] : missing;
    if (method === 'GET' && kind === 'payments' && !one) { // newest first, 10 unless asked for more, 100 at most
      const [from, to, count, skip] = ['from', 'to', 'count', 'skip'].map((k) => Number(url.searchParams.get(k)) || 0);
      if (count > 100) return [400, refusal('The count may not be greater than 100', 'count')];
      const items = [...payments.values()].reverse().filter((p) => p.created_at >= from && (!to || p.created_at <= to)).sort((a, b) => b.created_at - a.created_at).slice(skip, skip + (count || 10));
      return [200, { entity: 'collection', count: items.length, items }];
    }
    const payment = kind === 'payments' && payments.get(one);
    if (!payment) return kind === 'payments' ? missing : [404, refusal('The requested URL was not found on the server')];
    if (method === 'GET' && !more) return [200, payment];
    const mine = [...refunds.values()].filter((r) => r.payment_id === one);
    if (method === 'GET' && more === 'refunds') return [200, { entity: 'collection', count: mine.length, items: mine }];
    if (method === 'POST' && more === 'refund') {
      const amount = body.amount === undefined ? payment.amount - payment.amount_refunded : Number(body.amount);
      if (payment.status !== 'captured') return [400, refusal('The payment has been fully refunded already')];
      if (amount > payment.amount - payment.amount_refunded) return [400, refusal('The total refund amount is greater than the refund payment amount', 'amount')];
      // Razorpay answers "pending" and says "processed" by webhook later.
      const refund = { id: id('rfnd'), entity: 'refund', amount, currency: payment.currency, payment_id: one, notes: body.notes || [], receipt: body.receipt || null, status: 'pending', speed_requested: body.speed || 'normal', created_at: now() };
      refunds.set(refund.id, refund);
      payment.amount_refunded += amount;
      payment.refund_status = payment.amount_refunded === payment.amount ? 'full' : 'partial';
      if (payment.refund_status === 'full') payment.status = 'refunded';
      return [200, refund];
    }
    return [404, refusal('The requested URL was not found on the server')];
  }

  /** What a person does on Razorpay's own page. Money moves here, before koott-b hears of it. */
  function pay(orderId, { fails = false } = {}) {
    const order = orders.get(orderId);
    if (order.status === 'paid') throw new Error('that order is paid');
    const fee = fails ? null : Math.round(order.amount * 0.02);
    const payment = {
      id: id('pay'), entity: 'payment', amount: order.amount, currency: order.currency, status: fails ? 'failed' : 'captured', order_id: orderId, method: 'upi', amount_refunded: 0, refund_status: null,
      captured: !fails, vpa: 'someone@example', email: 'someone@example.invalid', contact: '', notes: order.notes, fee, tax: fails ? null : Math.round(fee * 0.18), created_at: now(),
      ...(fails && { error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment was not completed on time.', error_source: 'customer', error_step: 'payment_authentication', error_reason: 'payment_timed_out' }),
    };
    payments.set(payment.id, payment);
    order.attempts += 1;
    order.status = fails ? 'attempted' : 'paid';
    if (!fails) { order.amount_paid = order.amount; order.amount_due = 0; }
    return payment;
  }

  /** The webhook Razorpay sends: { headers, raw }. */
  function webhook(event, entities, secret = keys.webhook) {
    const raw = JSON.stringify({ entity: 'event', account_id: 'acc_FlowTest000001', event, contains: Object.keys(entities), payload: Object.fromEntries(Object.entries(entities).map(([k, entity]) => [k, { entity }])), created_at: now() });
    return { raw, headers: { 'content-type': 'application/json', 'x-razorpay-signature': hmac(secret, raw), 'x-razorpay-event-id': id('evt') } };
  }
  /** What Razorpay's page hands the browser after a payment. */
  const handed = (payment) => ({ razorpay_order_id: payment.order_id, razorpay_payment_id: payment.id, razorpay_signature: hmac(keys.secret, `${payment.order_id}|${payment.id}`) });

  return { keys, orders, payments, refunds, answer, pay, webhook, handed, beforeNextOrder: (fn) => { onOrder = fn; }, refundsOf: (paymentId) => [...refunds.values()].filter((r) => r.payment_id === paymentId) };
}

// ── Google Calendar and Meet ─────────────────────────────────────────────────────────────────
function google() {
  const events = new Map();
  const made = [];
  const token = `ya29.${crypto.randomBytes(16).toString('hex')}`;
  function answer(method, host, url, headers, body) {
    if (host === 'oauth2.googleapis.com') return [200, { access_token: token, expires_in: 3599, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/calendar' }];
    if (headers.authorization !== `Bearer ${token}`) return [401, { error: { code: 401, message: 'Invalid Credentials' } }];
    const id = /\/calendars\/[^/]+\/events\/([^/]+)/.exec(url.pathname)?.[1];
    if (method === 'POST' && !id && /\/events$/.test(url.pathname)) {
      // Named after what it is, not in turn: koott-b makes several at once, in any order. `made` has
      // every event asked for, so one made twice for a session shows there.
      const name = crypto.createHash('sha256').update(JSON.stringify([body?.summary, body?.start])).digest('hex').slice(0, 12);
      if (body?.id && events.has(body.id)) return [409, { error: { code: 409, message: 'The requested identifier already exists.' } }];
      made.push(name);
      const link = `https://meet.google.com/flow-${name}`;
      const event = { ...body, id: body?.id || `flowevent${name}`, status: 'confirmed', htmlLink: `https://www.google.com/calendar/event?eid=${name}`, hangoutLink: link, organizer: { email: 'calendar@example.invalid', self: true }, conferenceData: { entryPoints: [{ entryPointType: 'video', uri: link }], createRequest: { ...body?.conferenceData?.createRequest, status: { statusCode: 'success' } } } };
      events.set(event.id, event);
      return [200, event];
    }
    if (!id) return [200, { items: [...events.values()].filter((e) => e.status !== 'cancelled') }];
    if (!events.has(id)) return [404, { error: { code: 404, message: 'Not Found' } }];
    if (method === 'DELETE') { events.get(id).status = 'cancelled'; return [204, null]; } // its id stays taken
    if (method === 'PATCH' || method === 'PUT') events.set(id, { ...events.get(id), ...body, id });
    return [200, events.get(id)];
  }
  return { events, made, answer };
}

/** The three servers for one run. `ports` = { outside, nearby, tap }. */
async function start({ dir, ports, databaseApi }) {
  const cert = certificate(dir);
  const pay = razorpay();
  const cal = google();
  const calls = []; // everything asked of a stand-in, in order: 'host METHOD /path status'
  const heard = []; // the same requests whole, as text
  const hear = (req, body) => heard.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${body}`);
  const outside = https.createServer({ key: cert.key, cert: cert.cert }, async (req, res) => {
    const host = String(req.headers.host || '').split(':')[0];
    const url = new URL(req.url, `https://${host}`);
    const raw = (await bodyOf(req)).toString();
    hear(req, raw);
    const body = /json/.test(req.headers['content-type'] || '') && raw ? JSON.parse(raw) : raw;
    const [status, answer] = host === 'api.razorpay.com' ? await pay.answer(req.method, url, req.headers, body) : cal.answer(req.method, host, url, req.headers, body);
    calls.push(`${host} ${req.method} ${url.pathname} ${status}`);
    if (answer === null) res.writeHead(status).end(); else json(res, status, answer);
  });
  const site = [];
  const nearby = http.createServer(async (req, res) => {
    hear(req, await bodyOf(req));
    const { pathname } = new URL(req.url, 'http://local');
    calls.push(`nearby ${req.method} ${pathname}`);
    if (pathname === '/api/revalidate') { site.push({ at: Date.now(), secret: req.headers['x-revalidate-secret'] }); return json(res, 200, { revalidated: true }); }
    return json(res, 200, pathname.startsWith('/storage/') ? { Key: pathname } : {});
  });

  let stop = null; // { method, path, when, caught }
  const tap = http.createServer(async (req, res) => {
    const body = await bodyOf(req);
    const { pathname } = new URL(req.url, 'http://local');
    const mine = stop && stop.method === req.method && stop.path === pathname ? stop : null;
    if (mine) stop = null;
    const pause = async () => { let go; const pass = new Promise((r) => { go = r; }); mine.caught({ release: () => go(true), drop: () => { go(false); res.destroy(); } }); return pass; };
    if (mine?.when === 'before' && !(await pause())) return;
    const { host, connection, 'content-length': _length, ...headers } = req.headers;
    const up = await fetch(`${databaseApi}${req.url}`, { method: req.method, headers, body: body.length ? body : undefined });
    const text = Buffer.from(await up.arrayBuffer());
    if (mine?.when === 'after' && !(await pause())) return;
    const back = Object.fromEntries([...up.headers].filter(([k]) => !/^(transfer-encoding|content-encoding|content-length|connection)$/.test(k)));
    res.writeHead(up.status, back).end(text);
  });
  /** Resolves with { release, drop } once koott-b sends `method path` and is held there. */
  const holdAt = (method, table, when) => new Promise((caught) => { stop = { method, path: `/${table}`, when, caught }; });

  await listen(outside, ports.outside);
  await listen(nearby, ports.nearby);
  await listen(tap, ports.tap);
  return { razorpay: pay, google: cal, site, calls, heard, holdAt, certFile: cert.file, cert, stop: () => Promise.all([outside, nearby, tap].map(close)) };
}

// ── A mail server ────────────────────────────────────────────────────────────────────────────
/**
 * SMTP as koott-b's mail library speaks it, encrypted from the first byte (SMTP_SECURE), because
 * koott-b sends nothing in the open (story 5.9). `cert`: of start(). `mode('down')` drops every connection, `mode('ok')`
 * takes every mail, and `mode('ok', address)` refuses that one address. `mails`: { id, to, pdfs }.
 */
async function mailServer(port, { key, cert }) {
  const mails = [];
  let up = false;
  let refused = null;
  const open = new Set();
  const server = tls.createServer({ key, cert }, (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => {});
    if (!up) { socket.destroy(); return; }
    let rest = '';
    let mail = null; // its lines, while it comes in
    let to = [];
    const say = (line) => socket.write(`${line}\r\n`);
    const command = (line) => {
      if (/^EHLO/i.test(line)) say('250-stand-in\r\n250 AUTH PLAIN');
      else if (/^AUTH/i.test(line)) say('235 ok');
      else if (/^RCPT/i.test(line)) {
        const address = /<([^>]*)>/.exec(line)[1].toLowerCase();
        if (address === refused) { say('550 5.1.1 no such mailbox'); return; }
        to.push(address);
        say('250 ok');
      } else if (/^DATA/i.test(line)) { mail = []; say('354 go on'); } else if (/^QUIT/i.test(line)) { say('221 bye'); socket.end(); } else {
        if (/^MAIL/i.test(line)) to = [];
        say('250 ok');
      }
    };
    say('220 stand-in');
    socket.setEncoding('latin1').on('data', (d) => {
      const lines = (rest + d).split('\r\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!mail) command(line);
        else if (line !== '.') mail.push(line);
        else {
          mails.push({ id: /^Message-ID: *(\S+)/im.exec(mail.join('\n'))?.[1], to, pdfs: mail.filter((l) => l.startsWith('JVBER')).length }); // '%PDF' in base64
          mail = null;
          say('250 ok');
        }
      }
    });
  });
  await listen(server, port);
  return {
    mails,
    mode: (now, address = null) => { up = now === 'ok'; refused = address; if (!up) for (const s of open) s.destroy(); },
    stop: () => new Promise((r) => { for (const s of open) s.destroy(); server.close(r); }),
  };
}

module.exports = { start, mailServer, certificate, OUTSIDE_HOSTS };
