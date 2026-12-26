/**
 * The admin shell endpoints (controllers/adminShellController.js, admin redesign S1.4–S1.6):
 * nav counts, the bell inbox and its read state, and the ⌘K search.
 */

// Every query is recorded (table, calls) and answered by `respond`, per table.
let queries = [];
let respond = {};
const chain = (table) => {
  const rec = { table, calls: [] };
  queries.push(rec);
  const answer = () => {
    const fn = respond[table];
    const out = typeof fn === 'function' ? fn(rec) : fn;
    return { data: null, error: null, count: null, ...(out || {}) };
  };
  const q = {};
  ['select', 'eq', 'neq', 'is', 'in', 'not', 'or', 'ilike', 'gte', 'lte', 'lt', 'order', 'limit', 'range', 'upsert'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
jest.mock('../utils/people', () => ({
  teamIdsOf: jest.fn(async () => ['11111111-1111-1111-1111-111111111111']),
  isMissingTable: (e) => Boolean(e && (e.code === '42P01' || e.code === 'PGRST205')),
}));

const c = require('../controllers/adminShellController');

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const ADMIN = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: 'admin' };
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const callsOf = (table, method) => queries.filter((q) => q.table === table).flatMap((q) => q.calls.filter((x) => x[0] === method));

beforeEach(() => { queries = []; respond = {}; });

describe('GET /admin/nav-counts', () => {
  it('returns the five counts under the keys the frontend nav uses', async () => {
    respond = {
      tasks: { count: 3 },
      notifications: (rec) => (rec.calls.find((x) => x[0] === 'select' && x[2]?.head) ? { count: 2 } : { data: [] }),
      leads: (rec) => (rec.calls.find((x) => x[0] === 'select' && x[2]?.head) ? { count: 7 } : { data: [] }),
      sessions: { count: 4 },
      safety_alerts: { data: [{ id: id(1), created_at: '2026-12-06T10:00:00Z' }] },
      refund_requests: { data: [{ id: id(2), created_at: '2026-12-05T10:00:00Z' }] },
      admin_inbox_seen: { data: [{ item_key: `refund:${id(2)}` }] },
    };
    const r = res();
    await c.navCounts({ user: ADMIN }, r);
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual([...c.COUNT_KEYS].sort());
    expect(r.body.data).toEqual({ tasksOpen: 3, inboxUnread: 1, rescheduleRequests: 2, leadsToCall: 7, sessionsToMark: 4 });
  });

  it('scopes tasks to the caller and their teams, open only', async () => {
    respond = { tasks: { count: 0 } };
    await c.navCounts({ user: ADMIN }, res());
    const [or] = callsOf('tasks', 'or');
    expect(or[1]).toContain(`assignee_type.eq.user,assignee_id.eq.${ADMIN.id}`);
    expect(or[1]).toContain('assignee_type.eq.team,assignee_id.in.(11111111-1111-1111-1111-111111111111)');
    expect(callsOf('tasks', 'not')[0]).toEqual(['not', 'status', 'in', '(done,cancelled)']);
    expect(callsOf('tasks', 'select')[0][2]).toEqual({ count: 'exact', head: true });
  });

  it('counts reschedule requests addressed to the caller, leads to call and sessions to mark', async () => {
    await c.navCounts({ user: ADMIN }, res());
    const headNotif = queries.find((q) => q.table === 'notifications' && q.calls.some((x) => x[0] === 'select' && x[2]?.head));
    expect(headNotif.calls).toEqual(expect.arrayContaining([
      ['eq', 'user_id', ADMIN.id], ['eq', 'is_read', false], ['eq', 'type', 'warning'], ['ilike', 'title', 'Reschedule Request%'],
    ]));
    const leadOr = callsOf('leads', 'or')[0][1];
    expect(leadOr).toMatch(/^stage\.eq\.new,and\(stage\.in\.\(contacted,follow_up\),next_follow_up_at\.lte\."/);
    const sess = queries.find((q) => q.table === 'sessions');
    expect(sess.calls).toEqual(expect.arrayContaining([['in', 'status', ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming']]]));
    expect(sess.calls.find((x) => x[0] === 'or')[1]).toMatch(/^scheduled_date\.lt\.\d{4}-\d\d-\d\d,and\(scheduled_date\.eq\.\d{4}-\d\d-\d\d,scheduled_time\.lte\.\d\d:\d\d:\d\d\)$/);
  });

  it('a failing count is null, the others still come back', async () => {
    respond = { tasks: { error: { message: 'boom' } }, leads: (rec) => (rec.calls.some((x) => x[2]?.head) ? { count: 5 } : { data: [] }) };
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const r = res();
    await c.navCounts({ user: ADMIN }, r);
    spy.mockRestore();
    expect(r.body.data.tasksOpen).toBeNull();
    expect(r.body.data.leadsToCall).toBe(5);
  });
});

describe('GET /admin/inbox', () => {
  it('merges the four sources newest first with stable keys, hrefs and read state', async () => {
    respond = {
      safety_alerts: { data: [{ id: id(1), client_ref: 'K-ABC123', status: 'open', created_at: '2026-12-03T10:00:00Z' }] },
      refund_requests: { data: [{ id: id(2), amount_suggested: 1500, source: 'client', status: 'pending', created_at: '2026-12-06T10:00:00Z' }] },
      notifications: { data: [{ id: id(3), related_id: id(9), created_at: '2026-12-05T10:00:00Z' }] },
      sessions: { data: [{ id: id(9), scheduled_date: '2026-12-08', scheduled_time: '10:30:00' }] },
      leads: { data: [{ id: id(4), name: 'Asha', source: 'booking', source_detail: null, created_at: '2026-12-04T10:00:00Z' }] },
      admin_inbox_seen: { data: [{ item_key: `lead:${id(4)}` }] },
    };
    const r = res();
    await c.getInbox({ user: ADMIN }, r);
    expect(r.statusCode).toBe(200);
    const { items } = r.body.data;
    expect(items.map((i) => i.key)).toEqual([`refund:${id(2)}`, `reschedule:${id(3)}`, `lead:${id(4)}`, `safety:${id(1)}`]);
    expect(items.map((i) => i.type)).toEqual(['refund', 'reschedule', 'lead', 'safety']);
    expect(items[0]).toEqual({
      key: `refund:${id(2)}`, type: 'refund', title: 'Refund request · ₹1,500', subtitle: 'Pending · requested by client',
      createdAt: '2026-12-06T10:00:00Z', href: `/admin/bookings?refund=${id(2)}`, seen: false,
    });
    expect(items[1].subtitle).toBe('Session on 2026-12-08 at 10:30');
    expect(items[1].href).toBe(`/admin/rescheduling?open=${id(3)}`);
    expect(items[2]).toMatchObject({ title: 'New lead · Asha', href: `/admin/leads?open=${id(4)}`, seen: true });
    expect(items[3]).toMatchObject({ title: 'Urgent safety alert · K-ABC123', href: `/admin/safety?open=${id(1)}`, seen: false });
    // Only open work, last 30 days, capped
    expect(callsOf('safety_alerts', 'in')[0]).toEqual(['in', 'status', ['open', 'acknowledged']]);
    expect(callsOf('refund_requests', 'in')[0]).toEqual(['in', 'status', ['pending', 'failed']]);
    expect(callsOf('leads', 'eq')[0]).toEqual(['eq', 'stage', 'new']);
    expect(callsOf('leads', 'limit')[0]).toEqual(['limit', 50]);
  });

  it('works before migration 0038: nothing seen', async () => {
    respond = {
      leads: { data: [{ id: id(4), name: null, source: 'contact', created_at: '2026-12-04T10:00:00Z' }] },
      admin_inbox_seen: { error: { code: '42P01', message: 'relation does not exist' } },
    };
    const r = res();
    await c.getInbox({ user: ADMIN }, r);
    expect(r.body.data.items).toEqual([expect.objectContaining({ key: `lead:${id(4)}`, title: 'New lead', seen: false })]);
  });
});

describe('POST /admin/inbox/seen', () => {
  it('upserts the given keys for the caller', async () => {
    const r = res();
    await c.markInboxSeen({ user: ADMIN, body: { keys: [`lead:${id(4)}`, `lead:${id(4)}`, `safety:${id(1)}`] } }, r);
    expect(r.body).toEqual({ success: true, data: { marked: 2 } });
    const [up] = callsOf('admin_inbox_seen', 'upsert');
    expect(up[1].map((x) => [x.user_id, x.item_key])).toEqual([[ADMIN.id, `lead:${id(4)}`], [ADMIN.id, `safety:${id(1)}`]]);
    expect(up[2]).toEqual({ onConflict: 'user_id,item_key' });
  });

  it('{ all: true } marks every current inbox item', async () => {
    respond = { leads: { data: [{ id: id(4), created_at: '2026-12-04T10:00:00Z' }] }, refund_requests: { data: [{ id: id(2), created_at: '2026-12-01T00:00:00Z' }] } };
    const r = res();
    await c.markInboxSeen({ user: ADMIN, body: { all: true } }, r);
    expect(r.body.data.marked).toBe(2);
    expect(callsOf('admin_inbox_seen', 'upsert')[0][1].map((x) => x.item_key)).toEqual([`lead:${id(4)}`, `refund:${id(2)}`]);
  });

  it('refuses unknown keys and empty bodies', async () => {
    let r = res();
    await c.markInboxSeen({ user: ADMIN, body: { keys: ['lead:1 or 1=1'] } }, r);
    expect(r.statusCode).toBe(400);
    r = res();
    await c.markInboxSeen({ user: ADMIN, body: {} }, r);
    expect(r.statusCode).toBe(400);
    expect(callsOf('admin_inbox_seen', 'upsert')).toHaveLength(0);
  });

  it('says to run 0038 when the table is missing', async () => {
    respond = { admin_inbox_seen: { error: { code: 'PGRST205' } } };
    const r = res();
    await c.markInboxSeen({ user: ADMIN, body: { keys: [`lead:${id(4)}`] } }, r);
    expect(r.statusCode).toBe(503);
  });
});

describe('GET /admin/search', () => {
  it('ignores queries shorter than 2 characters without touching the database', async () => {
    const r = res();
    await c.search({ user: ADMIN, query: { q: ' a ' } }, r);
    expect(r.body.data).toEqual({ clients: [], bookings: [], leads: [], therapists: [] });
    expect(queries).toHaveLength(0);
  });

  it('escapes LIKE wildcards and quotes PostgREST or() values', () => {
    expect(c.likePattern('50%_off')).toBe('%50\\%\\_off%');
    expect(c.likePattern('a*b')).toBe('%ab%');
    // , ( ) stay inside the double quotes; \ and " are escaped for them
    expect(c.likeValue('x,y(z)"w')).toBe('"%x,y(z)\\"w%"');
    expect(c.likeValue('a_b')).toBe('"%a\\\\_b%"');
  });

  it('returns up to 5 of each with id, label, sublabel and href', async () => {
    respond = {
      clients: { data: [{ id: id(10), user_id: id(20), first_name: 'Asha', last_name: 'Menon', phone_number: '+919800000000', email: null }] },
      users: { data: [{ id: id(20), email: 'asha@example.com' }] },
      sessions: { data: [{ id: id(30), client_id: id(10), scheduled_date: '2026-12-08', scheduled_time: '10:30:00', status: 'booked', psychologist: { first_name: 'Irene', last_name: 'Cherian' } }] },
      leads: { data: [{ id: id(40), name: 'Asha M', phone: '9800000000', stage: 'follow_up', source: 'booking' }] },
      psychologists: { data: [{ id: id(50), first_name: 'Asha', last_name: 'Rao', email: 't@example.com', designation: 'Psychologist', is_active: true }] },
    };
    const r = res();
    await c.search({ user: ADMIN, query: { q: 'Asha Menon' } }, r);
    expect(r.statusCode).toBe(200);
    expect(callsOf('clients', 'is')[0]).toEqual(['is', 'erased_at', null]); // a deleted client is not found (story 5.8)
    const d = r.body.data;
    expect(d.clients).toEqual([{ id: id(10), userId: id(20), label: 'Asha Menon', sublabel: '+919800000000 · asha@example.com', href: `/admin/users?open=${id(10)}` }]);
    expect(d.bookings).toEqual([{ id: id(30), clientId: id(10), label: 'Asha Menon with Irene Cherian', sublabel: '2026-12-08 · 10:30 · booked', href: `/admin/bookings?open=${id(30)}` }]);
    expect(d.leads).toEqual([{ id: id(40), label: 'Asha M', sublabel: 'follow up · booking · 9800000000', href: `/admin/leads?open=${id(40)}` }]);
    expect(d.therapists).toEqual([{ id: id(50), label: 'Asha Rao', sublabel: 'Psychologist · t@example.com', href: `/admin/therapists?open=${id(50)}` }]);
    // name, phone and email, and "First Last" across the two columns
    const clientOr = callsOf('clients', 'or')[0][1];
    expect(clientOr).toContain('first_name.ilike."%Asha Menon%"');
    expect(clientOr).toContain('phone_number.ilike.');
    expect(clientOr).toContain('email.ilike.');
    expect(clientOr).toContain('and(first_name.ilike."%Asha%",last_name.ilike."%Menon%")');
    expect(callsOf('leads', 'limit')[0]).toEqual(['limit', 5]);
    expect(callsOf('psychologists', 'limit')[0]).toEqual(['limit', 5]);
  });

  it('also matches phone digits typed with spaces', async () => {
    await c.search({ user: ADMIN, query: { q: '98000 00000' } }, res());
    expect(callsOf('leads', 'or')[0][1]).toContain('phone.ilike."%9800000000%"');
  });

  it('rejects repeated q params', async () => {
    const r = res();
    await c.search({ user: ADMIN, query: { q: ['ab', 'cd'] } }, r);
    expect(r.statusCode).toBe(400);
  });
});

describe('routes', () => {
  it('mounts the four endpoints behind requireAdmin', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../routes/admin.js'), 'utf8');
    expect(src).toMatch(/router\.get\('\/nav-counts', requireAdmin, adminShellController\.navCounts\)/);
    expect(src).toMatch(/router\.get\('\/inbox', requireAdmin, adminShellController\.getInbox\)/);
    expect(src).toMatch(/router\.post\('\/inbox\/seen', requireAdmin, adminShellController\.markInboxSeen\)/);
    expect(src).toMatch(/router\.get\('\/search', requireAdmin, adminShellController\.search\)/);
  });
});
