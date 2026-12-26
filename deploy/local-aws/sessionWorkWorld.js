/**
 * What is outside for sessionWorkProof.js and sessionWorkPaths.js: Google Calendar, the mail server and
 * Interakt, played on this machine. They count what they get; sessionWorkOutside.cjs brings it here.
 * Every booking has a client of its own (`Meera<number>x`), so its number is in all that goes out.
 */
const http = require('http');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

exports.make = () => {
  const got = new Map(); // number -> { events, mails, whatsapps }
  const of = (n) => { if (!got.has(n)) got.set(n, { events: [], mails: [], whatsapps: [] }); return got.get(n); };
  const numberIn = (text) => Number(/Meera(\d+)x/.exec(text)?.[1] || 0);
  const calendars = new Map(); // `account|id` -> event
  const outside = { slowMs: 0, onGot: null, refuse: null, made: 0, orders: new Map(), payments: new Map(), asked: [], razorpaySilent: false, razorpayMs: 0 }; // onGot(kind, number, how many of that kind) => true: no answer
  async function took(kind, n) {
    const list = of(n)[kind];
    if (outside.onGot?.(kind, n, list.length)) return true;
    await sleep(outside.slowMs);
    return false;
  }
  const reading = (fn) => http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => fn(req, res, JSON.parse(body)));
  });
  const world = reading(async (req, res, b) => {
    const say = (status, data) => res.writeHead(status).end(JSON.stringify(data));
    if (req.url === '/mail') {
      const n = numberIn(b.subject + b.text);
      of(n).mails.push(b.to);
      if (!(await took('mails', n))) say(200, {});
      return;
    }
    if (req.url.startsWith('/razorpay/')) {
      const what = req.url.slice(10);
      outside.asked.push(what);
      if (what === 'made') outside.orders.set(b.id, b);
      if (what !== 'made' && outside.razorpaySilent) return; // the connection stays open
      if (what !== 'made') await sleep(outside.razorpayMs);
      if (what === 'all') { say(200, { items: [...outside.payments.values()].filter((p) => p.created_at >= b.from && p.created_at <= b.to).slice(b.skip, b.skip + b.count) }); return; }
      if (what === 'refund') { say(200, { id: `rfnd_${b.id.slice(4)}`, amount: b.amount, status: 'processed' }); return; }
      const found = what === 'made' ? b : what === 'payment' ? outside.payments.get(b.id) || null : outside.orders.get(b.id);
      const paid = [...outside.payments.values()].filter((p) => p.order_id === b.id);
      say(found ? 200 : 400, what === 'paid' ? { items: paid } : found || {});
      return;
    }
    if (outside.refuse && req.url.startsWith('/google/')) {
      if (outside.refuse === 'late' && req.url === '/google/insert') calendars.set(`${b.account}|${b.event.id}`, { ...b.event, status: 'confirmed', organizer: { self: true }, hangoutLink: 'https://meet.example.test/late' });
      say(503, {});
      return;
    }
    if (req.url === '/google/insert') b.event.id ||= `google${outside.made + 1}`; // as Google, when koott-b gives none
    const key = `${b.account}|${b.id || b.event.id}`;
    if (req.url === '/google/insert') {
      if (calendars.has(key)) { say(409, {}); return; }
      outside.made += 1;
      const event = { ...b.event, status: 'confirmed', organizer: { self: true }, hangoutLink: `https://meet.example.test/${outside.made}` };
      calendars.set(key, event);
      const n = numberIn(JSON.stringify(event));
      of(n).events.push(event);
      if (!(await took('events', n))) say(200, event);
      return;
    }
    const event = calendars.get(key);
    if (event && req.url === '/google/patch') Object.assign(event, b.event);
    if (event && req.url === '/google/delete') event.status = 'cancelled';
    say(event ? 200 : 404, event || {});
  });
  const interakt = reading(async (req, res, b) => {
    const n = numberIn(JSON.stringify(b));
    of(n).whatsapps.push(`${b.template.name} to ${b.fullPhoneNumber || b.phoneNumber}`); // a move has one template for both
    if (!(await took('whatsapps', n))) res.writeHead(200).end(JSON.stringify({ result: true, id: 'm' }));
  });
  /** [entries that are there, emails, WhatsApp messages] */
  const counts = (n) => { const g = of(n); return [g.events.filter((e) => e.status !== 'cancelled').length, g.mails.length, g.whatsapps.length]; };
  const listen = (server) => new Promise((r) => { server.listen(0, '127.0.0.1', () => r(server.address().port)); });
  return { got, of, outside, world, interakt, listen, counts, calendars };
};
