/**
 * Saved views (controllers/adminViewsController.js, admin redesign S2.3): validation, the
 * { shared, mine } shape, reordering, and that nobody reaches someone else's views.
 */
let queries = [];
let respond = {};
const chain = (table) => {
  const rec = { table, calls: [] };
  queries.push(rec);
  const answer = () => {
    const fn = respond[table];
    const out = typeof fn === 'function' ? fn(rec) : fn;
    return { data: null, error: null, ...(out || {}) };
  };
  const q = {};
  ['select', 'eq', 'order', 'insert', 'update', 'delete', 'single', 'maybeSingle', 'limit'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));

const c = require('../controllers/adminViewsController');

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const ME = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: 'operations' };
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const view = (n, extra = {}) => ({ id: id(n), page: 'bookings', name: `View ${n}`, filters: {}, position: n - 1, created_at: '2026-12-07T00:00:00Z', ...extra });
const has = (rec, m) => rec.calls.filter((x) => x[0] === m);
const scopedToMe = (rec) => rec.calls.some((x) => x[0] === 'eq' && x[1] === 'user_id' && x[2] === ME.id);
const isUpdate = (rec) => has(rec, 'update').length > 0;
const isInsert = (rec) => has(rec, 'insert').length > 0;
const isDelete = (rec) => has(rec, 'delete').length > 0;
const isOwnLookup = (rec) => has(rec, 'maybeSingle').length > 0;

beforeEach(() => { queries = []; respond = {}; });

describe('GET /admin/views', () => {
  it('needs a page', async () => {
    const r = res();
    await c.listViews({ user: ME, query: {} }, r);
    expect(r.statusCode).toBe(400);
  });

  it('returns shared presets and only my views', async () => {
    respond.admin_saved_views = { data: [view(1), view(2)] };
    const r = res();
    await c.listViews({ user: ME, query: { page: 'bookings' } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.page).toBe('bookings');
    expect(r.body.data.mine.map((v) => v.id)).toEqual([id(1), id(2)]);
    expect(r.body.data.shared.length).toBeGreaterThan(0);
    expect(r.body.data.shared[0]).toEqual(expect.objectContaining({ id: 'shared:bookings:upcoming', shared: true, filters: expect.any(Object) }));
    expect(scopedToMe(queries[0])).toBe(true);
  });

  it('still answers the presets before migration 0039 is applied', async () => {
    respond.admin_saved_views = { error: { code: '42P01' } };
    const r = res();
    await c.listViews({ user: ME, query: { page: 'users' } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual(expect.objectContaining({ mine: [], setupNeeded: true }));
    expect(r.body.data.shared[0].id).toBe('shared:users:clients');
  });
});

describe('POST /admin/views', () => {
  const post = async (body) => { const r = res(); await c.createView({ user: ME, body }, r); return r; };

  it.each([
    ['no page', { name: 'x', filters: {} }, /page/],
    ['bad page', { page: 'Bad Page!', name: 'x', filters: {} }, /page/],
    ['no name', { page: 'bookings', filters: {} }, /name/],
    ['blank name', { page: 'bookings', name: '   ', filters: {} }, /name/],
    ['long name', { page: 'bookings', name: 'x'.repeat(61), filters: {} }, /60/],
    ['array filters', { page: 'bookings', name: 'x', filters: ['a'] }, /object/],
    ['string filters', { page: 'bookings', name: 'x', filters: 'status=booked' }, /object/],
    ['huge filters', { page: 'bookings', name: 'x', filters: { q: 'y'.repeat(5000) } }, /too large/],
    ['negative position', { page: 'bookings', name: 'x', filters: {}, position: -1 }, /position/],
    ['fractional position', { page: 'bookings', name: 'x', filters: {}, position: 1.5 }, /position/],
  ])('rejects %s', async (_label, body, msg) => {
    const r = await post(body);
    expect(r.statusCode).toBe(400);
    expect(r.body.success).toBe(false);
    expect(r.body.message).toMatch(msg);
    expect(queries).toHaveLength(0);
  });

  it('saves a view for me at the end of my list', async () => {
    respond.admin_saved_views = (rec) => (isInsert(rec)
      ? { data: { ...view(3), name: 'No-shows this week', filters: { status: ['no_show'] }, position: 2 } }
      : { data: [view(1), view(2)] });
    const r = await post({ page: 'bookings', name: '  No-shows   this week ', filters: { status: ['no_show'] } });
    expect(r.statusCode).toBe(201);
    expect(r.body.data).toEqual(expect.objectContaining({ id: id(3), name: 'No-shows this week', position: 2 }));
    const insert = queries.find(isInsert);
    expect(has(insert, 'insert')[0][1]).toEqual({ user_id: ME.id, page: 'bookings', name: 'No-shows this week', filters: { status: ['no_show'] }, position: 2 });
  });

  it('refuses a name I already use on that page (any case)', async () => {
    respond.admin_saved_views = { data: [view(1, { name: 'Mine' })] };
    const r = await post({ page: 'bookings', name: 'MINE', filters: {} });
    expect(r.statusCode).toBe(409);
    expect(queries.some(isInsert)).toBe(false);
  });

  it('answers 503 before migration 0039 is applied', async () => {
    respond.admin_saved_views = { error: { code: 'PGRST205' } };
    const r = await post({ page: 'bookings', name: 'x', filters: {} });
    expect(r.statusCode).toBe(503);
    expect(r.body.message).toMatch(/0039/);
  });
});

describe('PATCH /admin/views/:id', () => {
  const patch = async (vid, body) => { const r = res(); await c.updateView({ user: ME, params: { id: vid }, body }, r); return r; };

  it('will not change a shared preset', async () => {
    const r = await patch('shared:bookings:upcoming', { name: 'x' });
    expect(r.statusCode).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('needs something to change', async () => {
    const r = await patch(id(1), {});
    expect(r.statusCode).toBe(400);
  });

  it("answers 404 for someone else's view (the lookup is scoped to me)", async () => {
    respond.admin_saved_views = { data: null };
    const r = await patch(id(9), { name: 'Taken over' });
    expect(r.statusCode).toBe(404);
    const lookup = queries.find(isOwnLookup);
    expect(scopedToMe(lookup)).toBe(true);
    expect(queries.some(isUpdate)).toBe(false);
  });

  it('renames and changes filters, scoped to me', async () => {
    respond.admin_saved_views = (rec) => {
      if (isOwnLookup(rec)) return { data: view(1) };
      if (isUpdate(rec)) return { data: view(1, { name: 'Renamed', filters: { status: ['completed'] } }) };
      return { data: [view(1), view(2)] };
    };
    const r = await patch(id(1), { name: 'Renamed', filters: { status: ['completed'] } });
    expect(r.statusCode).toBe(200);
    expect(r.body.data.view).toEqual(expect.objectContaining({ id: id(1), name: 'Renamed' }));
    expect(r.body.data.mine.map((v) => v.name)).toEqual(['Renamed', 'View 2']);
    const update = queries.find(isUpdate);
    expect(has(update, 'update')[0][1]).toEqual({ name: 'Renamed', filters: { status: ['completed'] } });
    expect(scopedToMe(update)).toBe(true);
  });

  it('moves a view and renumbers the rest in one request', async () => {
    respond.admin_saved_views = (rec) => {
      if (isOwnLookup(rec)) return { data: view(3) };
      if (isUpdate(rec)) return {};
      return { data: [view(1), view(2), view(3)] };
    };
    const r = await patch(id(3), { position: 0 });
    expect(r.statusCode).toBe(200);
    expect(r.body.data.mine.map((v) => [v.id, v.position])).toEqual([[id(3), 0], [id(1), 1], [id(2), 2]]);
    expect(r.body.data.view.position).toBe(0);
    const updates = queries.filter(isUpdate);
    expect(updates).toHaveLength(3);
    expect(updates.every(scopedToMe)).toBe(true);
  });

  it('refuses to rename onto another of my views', async () => {
    respond.admin_saved_views = (rec) => (isOwnLookup(rec) ? { data: view(1) } : { data: [view(1), view(2)] });
    const r = await patch(id(1), { name: 'view 2' });
    expect(r.statusCode).toBe(409);
  });
});

describe('DELETE /admin/views/:id', () => {
  it('deletes my view', async () => {
    respond.admin_saved_views = { data: [{ id: id(1) }] };
    const r = res();
    await c.deleteView({ user: ME, params: { id: id(1) } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual({ deleted: id(1) });
    expect(scopedToMe(queries.find(isDelete))).toBe(true);
  });

  it("answers 404 when it is not mine (nothing deleted)", async () => {
    respond.admin_saved_views = { data: [] };
    const r = res();
    await c.deleteView({ user: ME, params: { id: id(9) } }, r);
    expect(r.statusCode).toBe(404);
  });

  it('answers 404 for a malformed id without a query', async () => {
    const r = res();
    await c.deleteView({ user: ME, params: { id: 'nope' } }, r);
    expect(r.statusCode).toBe(404);
    expect(queries).toHaveLength(0);
  });
});
