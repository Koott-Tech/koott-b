/**
 * Made-up rows for the suites of story 5.6: more of them than the 1,000 that one request answers,
 * many with the same date and the same time of creation. No real person, number or amount.
 *
 *   const { sessions, people } = require('./support/manyRows.cjs');
 *   db.load({ psychologists: people(), sessions: sessions() });   the 2,400 sessions of criterion 1
 *   const res = await call(controller.list, { query: { page: '2', limit: '100' } });
 */
const crypto = require('crypto');

/** An id that says nothing about the order the rows were made in. */
const ids = new Map();
const uuid = (text) => ids.get(text) || ids.set(text, idOf(text)).get(text);
const idOf = (text) => {
  const h = crypto.createHash('sha256').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const THERAPIST = Object.fromEntries(['Asha', 'Bina', 'Chitra'].map((name) => [name, uuid(`therapist ${name}`)]));
const people = () => Object.entries(THERAPIST).map(([name, id]) => ({
  id, first_name: name, last_name: 'Made-up', email: `${name.toLowerCase()}@therapist.example.test`, is_active: true, area_of_expertise: ['Anxiety'],
  google_calendar_credentials: null, created_at: '2026-01-01T00:00:00+00:00',
}));

/** Who has how many: [therapist, completed, booked]. */
const SHARES = [['Asha', 1200, 50], ['Bina', 800, 100], ['Chitra', 200, 0], [null, 0, 50]];

/**
 * The 2,400 sessions of ₹1,000, or the first `count` of them mixed: 1,100 held and created in
 * October, 1,300 in November, ten to a moment. Asha's newest is 30 November at 16:30 in UTC.
 */
function sessions(count = 2400) {
  const list = SHARES.flatMap(([name, completed, booked]) => [
    ...Array.from({ length: completed }, () => [name, 'completed']), ...Array.from({ length: booked }, () => [name, 'booked']),
  ]);
  const rows = list.map(([name, status], i) => ({ name, status, id: uuid(`session ${i}`) }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map(({ name, status, id }, i) => {
      const month = i < 1100 ? '2026-10' : '2026-11';
      const day = String(1 + (Math.floor(i / 10) % 28)).padStart(2, '0');
      const at = `${month}-${day}T09:00:00+00:00`;
      return {
        id, psychologist_id: name && THERAPIST[name], client_id: uuid(`client ${i % 300}`), package_id: null, package_group_id: null, session_type: 'Individual Session', session_count: 1,
        status, price: 1000, amount: 1000, source: 'website', scheduled_date: `${month}-${day}`, scheduled_time: '10:00:00', created_at: at, booking_created_at: at, updated_at: at,
      };
    });
  const newest = rows.filter((r) => r.psychologist_id === THERAPIST.Asha && r.scheduled_date.startsWith('2026-11'))[0];
  Object.assign(newest, { scheduled_date: '2026-11-30', created_at: '2026-11-30T16:30:00+00:00', booking_created_at: '2026-11-30T16:30:00+00:00' });
  if (count === 2400) return rows;
  return [newest, ...rows.filter((r) => r !== newest)].slice(0, count);
}

/** 1,300 packages of three (1,200 clients: 100 have two), each with one session done and one booked. */
function packages() {
  const rows = { psychologists: people(), clients: [], packages: [], client_packages: [], sessions: [], users: [] };
  for (let c = 0; c < 1200; c += 1) rows.clients.push({ id: uuid(`client ${c}`), first_name: `Client ${c}`, last_name: 'Made-up', user_id: null });
  for (let p = 0; p < 1300; p += 1) {
    const [id, group, client] = [uuid(`package ${p}`), uuid(`purchase ${p}`), uuid(`client ${p % 1200}`)];
    rows.packages.push({ id, name: `Three ${p}`, package_type: 'individual', session_count: 3, price: 3000, psychologist_id: THERAPIST.Asha });
    rows.client_packages.push({ id: group, purchased_at: `2026-${p < 1200 ? '09' : '10'}-01`, created_at: '2026-10-01T00:00:00+00:00' });
    ['completed', 'booked'].forEach((status, i) => rows.sessions.push({
      id: uuid(`session ${p} ${i}`), client_id: client, psychologist_id: THERAPIST.Asha, package_id: id, package_group_id: group, session_type: 'package', session_count: 3, status, price: 1000,
      scheduled_date: status === 'completed' ? '2026-11-02' : '2026-12-30', scheduled_time: '10:00:00', created_at: `2026-10-01T0${i}:00:00+00:00`, booking_created_at: `2026-10-01T0${i}:00:00+00:00`,
    }));
  }
  return rows;
}

/** Call a handler as Express does, without a server. */
async function call(handler, { query = {}, params = {}, body = {}, user = { id: uuid('admin'), role: 'superadmin' }, method = 'GET' } = {}) {
  const res = {
    statusCode: 200, headers: {},
    status(code) { this.statusCode = code; return this; },
    json(answer) { this.body = JSON.parse(JSON.stringify(answer)); return this; },
    set(k, v) { this.headers[k] = v; return this; },
    setHeader(k, v) { this.headers[k] = v; },
  };
  await handler({ query, params, body, user, method, headers: {}, ip: '203.0.113.9', get: () => undefined }, res);
  return res;
}

/** Every row of a paged list, followed to its last page. */
async function follow(readPage, { limit = 100, total }) {
  const rows = [];
  for (let page = 1; page <= Math.ceil(total / limit); page += 1) rows.push(...await readPage({ page: String(page), limit: String(limit) }));
  return rows;
}

/** The most ids any one request asked for. */
const mostIds = (requests) => Math.max(0, ...requests.flatMap((r) => r.filters.filter((f) => f.op === 'in' && Array.isArray(f.value)).map((f) => f.value.length)));

module.exports = { uuid, THERAPIST, people, sessions, packages, call, follow, mostIds };
