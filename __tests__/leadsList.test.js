/**
 * The Leads list (leadsController.listLeads, admin redesign S3.4): the stage filter takes one
 * stage or several, optional paging, and ?format=csv through the shared csvOr helper.
 */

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
  ['select', 'eq', 'neq', 'in', 'not', 'or', 'ilike', 'gte', 'lte', 'lt', 'order', 'limit', 'range'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.maybeSingle = () => Promise.resolve(answer());
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
jest.mock('../utils/attribution', () => ({
  attributionsFor: jest.fn(async () => ({})),
  pick: jest.fn(() => ({ label: 'Google search' })),
  last10: (p) => p,
}));
jest.mock('../utils/people', () => ({
  key: (t, i) => `${t}:${i}`,
  namesFor: jest.fn(async () => ({})),
  isMissingTable: () => false,
  NOT_READY: 'not ready',
}));

const { listLeads, getLead } = require('../controllers/leadsController');
const { csvOr } = require('../utils/csvExport');
const { leadsCsv } = require('../utils/adminCsvLists');

const res = () => {
  const r = { statusCode: 200, body: null, headers: {}, chunks: [], headersSent: false };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.write = (s) => { r.headersSent = true; r.chunks.push(s); return true; };
  r.end = () => {};
  return r;
};
const OPS = { id: 'op', role: 'operations' };
const listQuery = () => queries.find((q) => q.table === 'leads' && q.calls.some((c) => c[0] === 'select' && c[1] === '*'));
const lead = (n, extra = {}) => ({ id: `lead-${n}`, name: `Lead ${n}`, phone: '+91 98000', stage: 'new', source: 'contact', created_at: '2026-12-01T00:00:00Z', ...extra });

beforeEach(() => {
  queries = [];
  respond = { leads: (rec) => (rec.calls.some((c) => c[0] === 'select' && c[2]?.head) ? { count: 0 } : { data: [lead(1)] }) };
});

describe('GET /api/leads', () => {
  it('keeps the default answer: newest 1,000, same keys', async () => {
    const r = res();
    await listLeads({ query: {}, user: OPS }, r);
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual(['counts', 'leads', 'sources', 'stages']);
    expect(listQuery().calls).toEqual(expect.arrayContaining([['limit', 1000]]));
    expect(listQuery().calls.some((c) => c[0] === 'range')).toBe(false);
  });

  it('one stage is an eq, several (comma-separated) an in; unknown stages are ignored', async () => {
    await listLeads({ query: { stage: 'new' }, user: OPS }, res());
    expect(listQuery().calls).toEqual(expect.arrayContaining([['eq', 'stage', 'new']]));
    queries = [];
    await listLeads({ query: { stage: 'new, follow_up,bogus,new' }, user: OPS }, res());
    expect(listQuery().calls).toEqual(expect.arrayContaining([['in', 'stage', ['new', 'follow_up']]]));
    queries = [];
    await listLeads({ query: { stage: 'bogus' }, user: OPS }, res());
    expect(listQuery().calls.some((c) => c[1] === 'stage')).toBe(false);
  });

  it('pages with ?page=&limit= (at most 500) in a stable order', async () => {
    await listLeads({ query: { page: '3', limit: '2000' }, user: OPS }, res());
    expect(listQuery().calls).toEqual(expect.arrayContaining([['order', 'id'], ['range', 1000, 1499]]));
    expect(listQuery().calls.some((c) => c[0] === 'limit')).toBe(false);
  });

  it('?format=csv streams every page with the filters kept', async () => {
    const all = [...Array.from({ length: 500 }, (_, i) => lead(i, { stage: 'follow_up' })), lead(999, { stage: 'contacted', name: '=cmd', notes: 'Call, after 6' })];
    respond = {
      leads: (rec) => {
        if (rec.calls.some((c) => c[0] === 'select' && c[2]?.head)) return { count: 0 };
        const range = rec.calls.find((c) => c[0] === 'range');
        return { data: all.slice(range[1], range[2] + 1), count: all.length };
      },
    };
    const r = res();
    const next = jest.fn();
    await csvOr(listLeads, leadsCsv)({ query: { format: 'csv', stage: 'follow_up,contacted' }, user: OPS }, r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['content-disposition']).toMatch(/filename="leads-\d{4}-\d\d-\d\d\.csv"/);
    const rows = r.chunks.join('').replace(/^﻿/, '').split('\r\n').filter(Boolean);
    expect(rows[0]).toBe('Lead ID,Created at,Name,Phone,Email,Stage,Source,Source detail,Came from,Owner,Therapist,Next follow-up,Contacted at,Converted at,Lost reason,Client ID,Notes');
    expect(rows).toHaveLength(502);
    expect(rows[501]).toBe("lead-999,2026-12-01T00:00:00Z,'=cmd,'+91 98000,,contacted,contact,,Google search,,,,,,,,\"Call, after 6\"");
    const lists = queries.filter((q) => q.table === 'leads' && q.calls.some((c) => c[0] === 'range'));
    expect(lists).toHaveLength(2);
    lists.forEach((q) => expect(q.calls).toEqual(expect.arrayContaining([['in', 'stage', ['follow_up', 'contacted']]])));
  });

  it('without format=csv the JSON handler runs', async () => {
    const next = jest.fn();
    await csvOr(listLeads, leadsCsv)({ query: { stage: 'new' }, user: OPS }, res(), next);
    expect(next).toHaveBeenCalled();
  });
});

describe('GET /api/leads/:id', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  it('returns { lead } in the same shape as a list item', async () => {
    respond = { leads: (rec) => (rec.calls.some((c) => c[0] === 'select' && c[2]?.head) ? { count: 0 } : { data: [lead(1, { id: ID })] }) };
    const list = res();
    await listLeads({ query: {}, user: OPS }, list);
    respond = { leads: { data: lead(1, { id: ID }) } };
    queries = [];
    const r = res();
    await getLead({ params: { id: ID }, user: OPS }, r);
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.body.data)).toEqual(['lead']);
    expect(listQuery().calls).toEqual(expect.arrayContaining([['eq', 'id', ID]]));
    const strip = (l) => ({ ...l, waitingTooLong: null, followUpDue: null });
    expect(strip(r.body.data.lead)).toEqual(strip(list.body.data.leads[0]));
  });

  it('404 when the lead does not exist', async () => {
    respond = { leads: { data: null } };
    const r = res();
    await getLead({ params: { id: ID }, user: OPS }, r);
    expect(r.statusCode).toBe(404);
    expect(r.body).toEqual({ success: false, message: 'Lead not found.', code: 'NOT_FOUND' });
  });

  it('400 for a malformed id, without querying', async () => {
    const r = res();
    await getLead({ params: { id: 'not-a-uuid' }, user: OPS }, r);
    expect(r.statusCode).toBe(400);
    expect(r.body.success).toBe(false);
    expect(queries.length).toBe(0);
  });
});

describe('routes/leads.js', () => {
  it('registers GET /:id after the /leads/<word> routes, gated to operations', () => {
    const router = require('../routes/leads');
    const gets = router.stack.filter((l) => l.route?.methods.get).map((l) => l.route.path);
    const at = gets.indexOf('/:id');
    expect(at).toBeGreaterThan(-1);
    ['/sources', '/event-results', '/client-timeline/:id', '/client-source/:id', '/access-log'].forEach((p) => expect(gets.indexOf(p)).toBeLessThan(at));
  });
});
