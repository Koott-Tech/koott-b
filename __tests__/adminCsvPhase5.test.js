/**
 * Admin redesign Phase 5: ?format=csv on the remaining admin lists (utils/adminCsvLists.js),
 * the unpaged CSV mode of utils/csvExport.js, and the opt-in ?page= paging
 * (utils/listPaging.js) on Job applications, Access log, Safety alerts and Event registrations.
 * Without ?page= every list answers exactly as before.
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
  ['select', 'eq', 'neq', 'in', 'not', 'or', 'like', 'ilike', 'gte', 'lte', 'lt', 'order', 'limit', 'range'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.maybeSingle = () => Promise.resolve(answer());
  q.single = () => Promise.resolve(answer());
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(() => Promise.resolve()), logRequest: jest.fn(() => Promise.resolve()) }));
jest.mock('../utils/cache', () => ({ globalCache: { delete: jest.fn(), get: jest.fn(), set: jest.fn() } }));
jest.mock('../utils/tokenRevocation', () => ({ revokeUserTokens: jest.fn(() => Promise.resolve()) }));
jest.mock('../utils/people', () => ({
  key: (t, i) => `${t}:${i}`,
  namesFor: jest.fn(async () => ({})),
  isMissingTable: () => false,
  NOT_READY: 'not ready',
  teamByName: jest.fn(),
  listPeople: jest.fn(async () => []),
}));

const { csvCell, streamCsv, csvOr } = require('../utils/csvExport');
const L = require('../utils/adminCsvLists');
const { pagingOf, pagedRows } = require('../utils/listPaging');
const applications = require('../controllers/jobApplicationsController');
const { accessLog } = require('../controllers/leadsController');
const hr = require('../controllers/hrExtrasController');
const { getEventRegistrations } = require('../controllers/adminController');

const res = () => {
  const r = { statusCode: 200, body: null, headers: {}, chunks: [], headersSent: false, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.write = (s) => { r.headersSent = true; r.chunks.push(s); return true; };
  r.end = () => {};
  r.text = () => r.chunks.join('');
  return r;
};
const lines = (text) => text.replace(/^﻿/, '').split('\r\n').filter(Boolean);
const ADMIN = { id: 'a1', role: 'admin' };
const HR = { id: 'h1', role: 'hr' };
const tableQ = (t) => queries.find((q) => q.table === t && !q.calls.some((c) => c[0] === 'select' && c[2]?.head));
const has = (rec, m) => rec.calls.some((c) => c[0] === m);
const row = (spec, r) => {
  const out = {};
  spec.columns.forEach((c) => { out[c.header] = csvCell(c.value(r)); });
  return out;
};

beforeEach(() => { queries = []; respond = {}; });

describe('pagingOf / pagedRows', () => {
  it('is null without ?page=, so the list answers as before', () => {
    expect(pagingOf({})).toBeNull();
    expect(pagingOf({ page: '' })).toBeNull();
    expect(pagingOf({ limit: '10' })).toBeNull();
  });

  it('defaults to 50 a page, caps at 500, and turns bad numbers into page 1', () => {
    expect(pagingOf({ page: '2' })).toEqual({ page: 2, limit: 50, from: 50, to: 99 });
    expect(pagingOf({ page: '1', limit: '9999' })).toEqual({ page: 1, limit: 500, from: 0, to: 499 });
    expect(pagingOf({ page: 'x', limit: '-3' })).toEqual({ page: 1, limit: 50, from: 0, to: 49 });
  });

  it('a page past the end is empty with the real total', async () => {
    respond.t = (rec) => (rec.calls.some((c) => c[0] === 'select' && c[2]?.head)
      ? { count: 7 } : { error: { code: 'PGRST103', message: 'Requested range not satisfiable' } });
    const { supabaseAdmin } = require('../config/supabase');
    const out = await pagedRows((opts) => supabaseAdmin.from('t').select('*', opts).order('id'), pagingOf({ page: '9' }));
    expect(out).toEqual({ data: [], count: 7, error: null });
  });
});

describe('streamCsv with paged: false', () => {
  it('calls the list once, without page/limit, and writes every row', async () => {
    const calls = [];
    const rows = Array.from({ length: 800 }, (_, i) => ({ id: `r${i}` }));
    const handler = async (req, r) => { calls.push({ ...req.query }); r.json({ success: true, data: { items: rows } }); };
    const r = res();
    await streamCsv({ query: { format: 'csv', page: '2', limit: '5', person: 'user:1' } }, r, {
      handler, paged: false, filename: 'x', rowsOf: (b) => b.data.items, columns: [{ header: 'ID', value: (x) => x.id }],
    });
    expect(calls).toEqual([{ person: 'user:1' }]);
    expect(lines(r.text())).toHaveLength(801);
    expect(r.headers['x-total-count']).toBe('800');
    expect(r.headers['x-export-truncated']).toBe('false');
  });
});

describe('Job applications', () => {
  const app = (n) => ({ id: `app-${n}`, name: `A ${n}`, email: 'a@x.in', stage: 'applied', created_at: '2026-12-01T00:00:00Z' });

  it('without ?page= answers as before: newest 500, same keys, no range', async () => {
    respond.job_applications = { data: [app(1)] };
    const r = res();
    await applications.list({ query: { stage: 'interview' }, user: HR }, r);
    expect(Object.keys(r.body.data).sort()).toEqual(['applications', 'stages']);
    expect(tableQ('job_applications').calls).toEqual(expect.arrayContaining([['limit', 500], ['eq', 'stage', 'interview']]));
    expect(has(tableQ('job_applications'), 'range')).toBe(false);
  });

  it('with ?page= answers one page and pagination { page, limit, total }', async () => {
    respond.job_applications = { data: [app(3)], count: 41 };
    const r = res();
    await applications.list({ query: { page: '2', limit: '20', career_id: 'c1' }, user: HR }, r);
    expect(r.body.data.applications).toHaveLength(1);
    expect(r.body.data.pagination).toEqual({ page: 2, limit: 20, total: 41 });
    const q = tableQ('job_applications');
    expect(q.calls).toEqual(expect.arrayContaining([['range', 20, 39], ['order', 'id'], ['eq', 'career_id', 'c1'], ['select', '*', { count: 'exact' }]]));
    expect(has(q, 'limit')).toBe(false);
  });

  it('?format=csv pages through the whole filtered set', async () => {
    const all = Array.from({ length: 620 }, (_, i) => app(i));
    respond.job_applications = (rec) => {
      const range = rec.calls.find((c) => c[0] === 'range');
      return { data: all.slice(range[1], range[2] + 1), count: all.length };
    };
    const r = res();
    const next = jest.fn();
    await csvOr(applications.list, L.applicationsCsv)({ query: { format: 'csv', stage: 'applied' }, user: HR }, r, next);
    expect(next).not.toHaveBeenCalled();
    expect(lines(r.text())).toHaveLength(621);
    expect(r.headers['x-total-count']).toBe('620');
    expect(r.headers['content-disposition']).toMatch(/job-applications-\d{4}-\d{2}-\d{2}\.csv/);
    const ranges = queries.filter((q) => q.table === 'job_applications').map((q) => q.calls.find((c) => c[0] === 'range'));
    expect(ranges).toEqual([['range', 0, 499], ['range', 500, 999]]);
  });

  it('flattens an application', () => {
    const out = row(L.applicationsCsv, { ...app(1), career_title: 'Therapist', phone: '+91 98000', interviewer: 'HR' });
    expect(out.Job).toBe('Therapist');
    expect(out.Phone).toBe("'+91 98000");
    expect(out.Stage).toBe('applied');
  });
});

describe('Access log', () => {
  const entry = { id: 'e1', user_id: null, user_email: 'ops@k.in', user_role: 'operations', action: 'RECORD_CHANGED', resource: 'session', resource_id: 's1', details: { field: 'status', from: 'booked', to: 'no_show' }, timestamp: '2026-12-01T00:00:00Z' };

  it('without ?page= is the newest 300, no pagination key', async () => {
    respond.audit_logs = { data: [entry] };
    const r = res();
    await accessLog({ query: { resource: 'session' }, user: ADMIN }, r);
    expect(Object.keys(r.body.data)).toEqual(['entries']);
    expect(tableQ('audit_logs').calls).toEqual(expect.arrayContaining([['limit', 300], ['eq', 'resource', 'session']]));
  });

  it('with ?page= adds pagination and a stable order', async () => {
    respond.audit_logs = { data: [entry], count: 1234 };
    const r = res();
    await accessLog({ query: { page: '3', limit: '100', who: 'ops' } , user: ADMIN }, r);
    expect(r.body.data.pagination).toEqual({ page: 3, limit: 100, total: 1234 });
    expect(r.body.data.entries[0].verb).toBe('changed');
    expect(tableQ('audit_logs').calls).toEqual(expect.arrayContaining([['range', 200, 299], ['order', 'id', { ascending: false }]]));
  });

  it('a bad date is still a 400', async () => {
    const r = res();
    await accessLog({ query: { from: 'nope', page: '1' }, user: ADMIN }, r);
    expect(r.statusCode).toBe(400);
  });

  it('flattens an entry, with therapist names for a therapist change', () => {
    const out = row(L.accessLogCsv, { ...entry, at: entry.timestamp, actor: { email: 'ops@k.in', role: 'operations', name: 'Ops' }, verb: 'changed', record: 'Session 2026-12-01 10:00' });
    expect(out).toMatchObject({ Who: 'Ops', Action: 'changed', Field: 'status', From: 'booked', To: 'no_show', 'Record type': 'session' });
    const moved = row(L.accessLogCsv, { ...entry, details: { field: 'psychologist_id', from: 'p1', to: 'p2' }, labels: { from: 'Dr A', to: 'Dr B' } });
    expect([moved.From, moved.To]).toEqual(['Dr A', 'Dr B']);
  });
});

describe('Safety alerts', () => {
  beforeEach(() => { respond.app_settings = { data: null }; });

  it('without ?page= is the newest 200 with the same keys', async () => {
    respond.safety_alerts = { data: [{ id: 'x', status: 'open' }] };
    const r = res();
    await hr.listAlerts({ query: {}, user: ADMIN }, r);
    expect(Object.keys(r.body.data).sort()).toEqual(['alerts', 'canAct']);
    expect(tableQ('safety_alerts').calls).toEqual(expect.arrayContaining([['limit', 200]]));
  });

  it('with ?page= and ?status= answers a page with pagination', async () => {
    respond.safety_alerts = { data: [{ id: 'x', status: 'closed' }], count: 3 };
    const r = res();
    await hr.listAlerts({ query: { page: '1', status: 'closed' }, user: ADMIN }, r);
    expect(r.body.data.pagination).toEqual({ page: 1, limit: 50, total: 3 });
    expect(tableQ('safety_alerts').calls).toEqual(expect.arrayContaining([['eq', 'status', 'closed'], ['range', 0, 49]]));
  });

  it('a therapist still sees only their own alerts', async () => {
    respond.safety_alerts = { data: [], count: 0 };
    await hr.listAlerts({ query: { page: '1' }, user: { id: 'p9', role: 'psychologist' } }, res());
    expect(tableQ('safety_alerts').calls).toEqual(expect.arrayContaining([['eq', 'raised_by_id', 'p9']]));
  });

  it('flattens an alert', () => {
    const out = row(L.safetyAlertsCsv, { id: 'x', status: 'open', raisedBy: 'Dr A', client_ref: 'K-1', summary: 'Needs a call, now' });
    expect(out).toMatchObject({ Status: 'open', 'Raised by': 'Dr A', 'Client ref': 'K-1', Summary: '"Needs a call, now"' });
  });
});

describe('Documents', () => {
  it('?expiry= narrows the list; no ?expiry= keeps everything', async () => {
    respond.staff_documents = { data: [{ id: 'd1', expires_on: '2000-01-01' }, { id: 'd2', expires_on: null }, { id: 'd3', expires_on: '2999-01-01' }] };
    let r = res();
    await hr.listDocuments({ query: {}, user: HR }, r);
    expect(r.body.data.documents.map((d) => d.expiry)).toEqual(['expired', 'none', 'ok']);
    expect(Object.keys(r.body.data).sort()).toEqual(['documents', 'kinds']);
    r = res();
    await hr.listDocuments({ query: { expiry: 'attention' }, user: HR }, r);
    expect(r.body.data.documents.map((d) => d.id)).toEqual(['d1']);
  });

  it('?format=csv is one read of the whole list', async () => {
    respond.staff_documents = { data: [{ id: 'd1', title: 'Licence', kind: 'licence', expires_on: null, file_name: 'l.pdf' }] };
    const r = res();
    await csvOr(hr.listDocuments, L.documentsCsv)({ query: { format: 'csv' }, user: HR }, r, jest.fn());
    expect(lines(r.text())).toEqual(['Document ID,Title,Kind,Person,Expires on,Expiry,File,Uploaded at', 'd1,Licence,licence,Unknown,,none,l.pdf,']);
    expect(queries.filter((q) => q.table === 'staff_documents')).toHaveLength(1);
  });
});

describe('Event registrations', () => {
  const reg = { id: 'r1', event_slug: 'parenting-101', name: 'P Q', email: 'p@q.in', phone: '98000', metadata: { country_code: '+91', event_title: 'Old title' }, attendance_status: 'registered', created_at: '2026-12-01T00:00:00Z' };

  it('without ?page= keeps the grouped { events } answer, of every row', async () => {
    respond.event_registrations = { data: [reg] };
    respond.event_pages = { data: [] };
    respond.cms = { data: [] };
    const r = res();
    await getEventRegistrations({ query: {} }, r);
    expect(Object.keys(r.body.data)).toEqual(['events']);
    expect(r.body.data.events[0].registrations[0]).toMatchObject({ id: 'r1', full_name: 'P Q' });
    expect(tableQ('event_registrations').calls.find((c) => c[0] === 'range')).toEqual(['range', 0, 999]);
  });

  it('with ?page= answers flat rows, filtered, with pagination and the page title', async () => {
    respond.event_registrations = { data: [reg], count: 61 };
    respond.event_pages = { data: [{ slug: 'parenting-101', title: 'Parenting 101' }] };
    const r = res();
    await getEventRegistrations({ query: { page: '2', limit: '30', event: 'parenting-101', status: 'attended', q: 'p@q' } }, r);
    expect(r.body.data.pagination).toEqual({ page: 2, limit: 30, total: 61 });
    expect(r.body.data.registrations[0]).toMatchObject({ id: 'r1', event_slug: 'parenting-101', event_title: 'Parenting 101', full_name: 'P Q', country_code: '+91' });
    const q = tableQ('event_registrations');
    expect(q.calls).toEqual(expect.arrayContaining([
      ['eq', 'event_slug', 'parenting-101'], ['eq', 'attendance_status', 'attended'], ['range', 30, 59],
      ['or', 'name.ilike."%p@q%",email.ilike."%p@q%",event_slug.ilike."%p@q%"'], // quoted LIKE literals (H148)
    ]));
  });

  it('flattens a registration', () => {
    const out = row(L.eventRegistrationsCsv, { id: 'r1', event_title: 'Parenting 101', full_name: 'P Q', phone: '+91 98000', attendance_status: 'attended' });
    expect(out).toMatchObject({ Event: 'Parenting 101', Name: 'P Q', Phone: "'+91 98000", Attendance: 'attended' });
  });
});

describe('the unpaged lists', () => {
  it('are read once, whole', () => {
    [L.peopleCsv, L.teamsCsv, L.therapistOnboardingCsv, L.trainingProgressCsv, L.documentsCsv, L.leadSourcesCsv, L.couponsCsv]
      .forEach((s) => expect(s.paged).toBe(false));
    [L.applicationsCsv, L.eventRegistrationsCsv, L.safetyAlertsCsv, L.accessLogCsv].forEach((s) => expect(s.paged).toBeUndefined());
  });

  it('People: teams joined, salary blank where the list hides it', () => {
    const out = row(L.peopleCsv, { key: 'user:1', name: 'H R', roleLabel: 'HR', teams: [{ name: 'HR' }, { name: 'Ops' }], active: true, salaryMonthly: undefined });
    expect(out).toMatchObject({ Person: 'user:1', Role: 'HR', Teams: 'HR; Ops', Active: 'true', 'Monthly salary': '' });
    expect(row(L.peopleCsv, { salaryMonthly: 50000 })['Monthly salary']).toBe('50000');
  });

  it('Teams: lead and member count', () => {
    const out = row(L.teamsCsv, { id: 't1', name: 'HR', lead: { name: 'H R' }, members: [{ name: 'A' }, { name: 'B' }] });
    expect(out).toMatchObject({ Team: 'HR', Lead: 'H R', Members: '2', 'Member names': 'A; B' });
  });

  it('Therapist onboarding: one column per step', () => {
    const steps = [{ key: 'login', done: true }, { key: 'calendar', done: false }];
    const out = row(L.therapistOnboardingCsv, { id: 'p1', name: 'Dr A', done: 1, total: 6, steps });
    expect(out).toMatchObject({ 'Steps done': '1', 'Steps total': '6', 'Login created': 'true', 'Google Calendar connected': 'false', 'In a therapist group': '' });
  });

  it('Training: one row per person and course, with the course title', () => {
    const body = { data: { courses: [{ id: 'c1', title: 'Safety', required: true }], people: [{ key: 'user:1', name: 'A', roleLabel: 'HR', courses: [{ id: 'c1', done: 3, total: 3 }] }, { key: 'user:2', name: 'B', courses: [{ id: 'c1', done: 1, total: 3 }] }] } };
    const rows = L.trainingProgressCsv.rowsOf(body);
    expect(rows).toHaveLength(2);
    expect(row(L.trainingProgressCsv, rows[0])).toMatchObject({ Name: 'A', Course: 'Safety', Required: 'true', 'Lessons done': '3', Complete: 'true' });
    expect(row(L.trainingProgressCsv, rows[1]).Complete).toBe('false');
  });

  it('Lead sources: one row per source', () => {
    const body = { data: { sources: [{ source: 'contact', leads: 9, contacted: 5, converted: 2, lost: 1, paying: 1 }] } };
    expect(L.leadSourcesCsv.rowsOf(body).map((r) => L.leadSourcesCsv.columns.map((c) => csvCell(c.value(r))))).toEqual([['contact', '9', '5', '2', '1', '1']]);
  });

  it('Coupons: numbers as numbers', () => {
    const out = row(L.couponsCsv, { id: 'c1', code: 'WELCOME10', discount_type: 'percentage', discount_value: '10.00', used_count: 4, is_active: false, max_redemptions: null });
    expect(out).toMatchObject({ Code: 'WELCOME10', 'Discount value': '10', Used: '4', Active: 'false', 'Max redemptions': '' });
  });
});
