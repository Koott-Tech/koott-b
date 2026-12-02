/**
 * PUT /api/clients/sessions/:sessionId/note (clientExtrasController.saveSessionNote).
 * A client writes sessions.client_note only on their own session that has not happened yet.
 */

// A tiny in-memory `sessions` table whose queries honour .eq() filters and .update().
let rows = [];
let failNext = false;
let lastUpdate = null;
const chain = (table) => {
  const filters = [];
  const exclusions = [];
  let patch = null;
  const match = () => (table === 'sessions' ? rows : [])
    .filter((r) => filters.every(([k, v]) => r[k] === v))
    .filter((r) => exclusions.every(([k, list]) => !list.includes(r[k])));
  const finish = () => {
    if (failNext) { failNext = false; return { data: null, error: new Error('db down') }; }
    const hit = match();
    if (patch) { hit.forEach((r) => Object.assign(r, patch)); lastUpdate = patch; }
    return { data: hit[0] ? { ...hit[0] } : null, error: null };
  };
  const q = {
    select: () => q,
    update: (p) => { patch = p; return q; },
    eq: (k, v) => { filters.push([k, v]); return q; },
    // .not(col, 'in', '(a,b)') — leave out rows whose value is in the list.
    not: (k, op, v) => { if (op === 'in') exclusions.push([k, String(v).replace(/[()"]/g, '').split(',')]); return q; },
    maybeSingle: async () => finish(),
  };
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));

const { saveSessionNote } = require('../controllers/clientExtrasController');

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const call = async (sessionId, body, clientId = 'c1') => {
  const r = res();
  await saveSessionNote({ user: { id: 'u', client_id: clientId }, params: { sessionId }, body }, r);
  return r;
};

beforeEach(() => {
  failNext = false;
  lastUpdate = null;
  rows = [
    { id: 's1', client_id: 'c1', status: 'booked', notes: 'staff only', client_note: null },
    { id: 's2', client_id: 'c2', status: 'booked', notes: null, client_note: null },
    { id: 's3', client_id: 'c1', status: 'completed', notes: null, client_note: null },
    { id: 's4', client_id: 'c1', status: 'cancelled', notes: null, client_note: null },
    { id: 's5', client_id: 'c1', status: 'canceled', notes: null, client_note: null },
  ];
});

describe('saving a note on a session', () => {
  it('saves the trimmed note on the caller\'s own upcoming session', async () => {
    const r = await call('s1', { note: '  Feeling low  ' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual({ id: 's1', client_note: 'Feeling low' });
    expect(rows[0].client_note).toBe('Feeling low');
    expect(rows[0].notes).toBe('staff only');           // the staff field is never touched
    expect(Object.keys(lastUpdate).sort()).toEqual(['client_note', 'updated_at']);
  });

  it('clears the note on empty or whitespace', async () => {
    rows[0].client_note = 'old';
    const r = await call('s1', { note: '   ' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data.client_note).toBeNull();
    expect(rows[0].client_note).toBeNull();
  });

  it('refuses a note over 1000 characters, and anything that is not text', async () => {
    expect((await call('s1', { note: 'a'.repeat(1001) })).statusCode).toBe(400);
    expect((await call('s1', { note: 5 })).statusCode).toBe(400);
    expect((await call('s1', {})).statusCode).toBe(400);
    expect(rows[0].client_note).toBeNull();
  });

  it('answers 404 for another client\'s session and leaves it alone', async () => {
    const r = await call('s2', { note: 'hi' });
    expect(r.statusCode).toBe(404);
    expect(rows[1].client_note).toBeNull();
  });

  it('answers 409 for a session that is over', async () => {
    expect((await call('s3', { note: 'hi' })).statusCode).toBe(409);
    expect((await call('s4', { note: 'hi' })).statusCode).toBe(409);
    expect(rows[2].client_note).toBeNull();
  });

  it('answers 409 for the "canceled" spelling too', async () => {
    expect((await call('s5', { note: 'hi' })).statusCode).toBe(409);
    expect(rows[4].client_note).toBeNull();
  });

  it('answers 500 when the database fails', async () => {
    failNext = true;
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('s1', { note: 'hi' });
    spy.mockRestore();
    expect(r.statusCode).toBe(500);
  });
});
