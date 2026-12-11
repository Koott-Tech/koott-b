/**
 * Story 13.4b, requirement 8 (AD-20; CH-01; port of koott-backend 1b0351b): the audit-log
 * cleanup keeps general entries AUDIT_LOG_RETENTION_DAYS (30) and protected ones
 * AUDIT_LOG_PROTECTED_RETENTION_DAYS (365), deletes nothing else, counts and deletes with one
 * filter, and is the only code that deletes audit rows. (It never runs at boot: see
 * apiStartsNoJobs.test.js and worker.test.js.)
 *
 * The fake below evaluates the PostgREST `or` filter the job sends, so the test checks the
 * filter itself, not a copy of its logic. Clocks are fixed instants.
 */
const audit = { rows: [], calls: [] };

/** Splits "a,b(c,d),e" at the top-level commas. */
function splitTop(s) {
  const out = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') depth += 1;
    if (!quoted && ch === ')') depth -= 1;
    if (!quoted && ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
const unquote = (v) => v.replace(/^"(.*)"$/, '$1');
/** One PostgREST condition, e.g. timestamp.lt.<iso> or action.not.in.("A","B"). */
function condition(text) {
  const m = text.match(/^(\w+)\.(not\.)?(lt|in)\.(.*)$/);
  if (!m) throw new Error(`fake cannot read condition ${text}`);
  const [, col, not, op, raw] = m;
  return (row) => {
    let hit;
    if (op === 'lt') hit = row[col] < raw;
    else hit = splitTop(raw.replace(/^\((.*)\)$/, '$1')).map(unquote).includes(row[col]);
    return not ? !hit : hit;
  };
}
function orFilter(filter) {
  const groups = splitTop(filter).map((g) => {
    const m = g.match(/^and\((.*)\)$/);
    if (!m) throw new Error(`fake cannot read group ${g}`);
    const conds = splitTop(m[1]).map(condition);
    return (row) => conds.every((c) => c(row));
  });
  return (row) => groups.some((g) => g(row));
}

function mockBuilder(table) {
  const st = { op: 'select', head: false, count: null, or: null, limit: null };
  const q = {
    select(cols, opts) { if (opts) { st.count = opts.count; st.head = opts.head; } return q; },
    delete() { st.op = 'delete'; return q; },
    or(f) { st.or = f; return q; },
    limit(n) { st.limit = n; return q; },
    lt() { throw new Error('the cleanup must filter with or() only'); },
    then(resolve, reject) {
      return Promise.resolve().then(() => {
        audit.calls.push({ table, op: st.op, or: st.or });
        const match = st.or ? orFilter(st.or) : () => true;
        const hit = audit.rows.filter(match).slice(0, st.limit ?? Infinity);
        if (st.op === 'delete') {
          audit.rows = audit.rows.filter((r) => !hit.includes(r));
          return { data: hit.map((r) => ({ id: r.id })), error: null };
        }
        return { data: null, count: hit.length, error: null };
      }).then(resolve, reject);
    },
  };
  return q;
}
jest.mock('../config/supabase', () => {
  const client = { from: (t) => mockBuilder(t) };
  return { supabaseAdmin: client, supabase: client };
});

const { runAuditLogsCleanup, retentionFilter } = require('../jobs/auditLogsCleanupJob');
const { PROTECTED_ACTIONS } = require('../utils/auditActions');
const { runtimeFiles, read } = require('./support/envTestKit.cjs');

const NOW = new Date('2026-12-11T00:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();

const seed = () => {
  audit.calls = [];
  audit.rows = [
    { id: 'general-29', action: 'FINANCE_DASHBOARD_VIEWED', timestamp: daysAgo(29) },
    { id: 'general-31', action: 'FINANCE_DASHBOARD_VIEWED', timestamp: daysAgo(31) },
    { id: 'dotted-31', action: 'cms.page.published', timestamp: daysAgo(31) },
    { id: 'protected-31', action: 'RECORD_CHANGED', timestamp: daysAgo(31) },
    { id: 'protected-364', action: 'RECORD_CHANGED', timestamp: daysAgo(364) },
    { id: 'protected-366', action: 'RECORD_CHANGED', timestamp: daysAgo(366) },
    { id: 'old-backend-364', action: 'WIX_BOOKING_RESCHEDULED', timestamp: daysAgo(364) },
    { id: 'role-200', action: 'UPDATE_USER_ROLE', timestamp: daysAgo(200) },
  ];
};

const SETTINGS = ['AUDIT_LOG_RETENTION_DAYS', 'AUDIT_LOG_PROTECTED_RETENTION_DAYS'];
let saved;
beforeEach(() => { saved = SETTINGS.map((k) => process.env[k]); SETTINGS.forEach((k) => delete process.env[k]); seed(); });
afterEach(() => SETTINGS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }));

it('defaults: 30 days general, 365 protected', () => {
  const env = require('../config/env');
  expect(env.AUDIT_LOG_RETENTION_DAYS).toBe(30);
  expect(env.AUDIT_LOG_PROTECTED_RETENTION_DAYS).toBe(365);
});

it('deletes only the 31-day general rows and the 366-day protected row', async () => {
  const res = await runAuditLogsCleanup({ now: NOW });
  expect(res).toMatchObject({ success: true, deleted: 3 });
  expect(audit.rows.map((r) => r.id).sort()).toEqual(['general-29', 'old-backend-364', 'protected-31', 'protected-364', 'role-200']);
});

it('counts and deletes with one filter', async () => {
  await runAuditLogsCleanup({ now: NOW });
  const filters = audit.calls.map((c) => c.or);
  expect(audit.calls.map((c) => c.op)).toEqual(['select', 'delete']);
  expect(new Set(filters).size).toBe(1);
  expect(filters[0]).toBe(retentionFilter(NOW));
  expect(audit.calls.every((c) => c.table === 'audit_logs')).toBe(true);
});

it('follows the settings', async () => {
  process.env.AUDIT_LOG_RETENTION_DAYS = '60';
  process.env.AUDIT_LOG_PROTECTED_RETENTION_DAYS = '180';
  await runAuditLogsCleanup({ now: NOW });
  expect(audit.rows.map((r) => r.id).sort()).toEqual(['dotted-31', 'general-29', 'general-31', 'protected-31']);
});

it('nothing past retention: deletes nothing', async () => {
  audit.rows = audit.rows.filter((r) => ['general-29', 'protected-364'].includes(r.id));
  expect(await runAuditLogsCleanup({ now: NOW })).toEqual({ success: true, deleted: 0 });
  expect(audit.calls.map((c) => c.op)).toEqual(['select']);
});

it('the protected list carries production\'s seven booking actions and the role changes', () => {
  expect(PROTECTED_ACTIONS).toEqual(expect.arrayContaining([
    'WIX_BOOKING_RESCHEDULED', 'WIX_BOOKING_TRANSFERRED', 'WIX_BOOKING_EDITED',
    'SESSION_UPDATED', 'SESSION_RESCHEDULED', 'SESSION_DELETED', 'SESSION_CANCELLED',
    'UPDATE_USER_ROLE', 'RECORD_CHANGED',
  ]));
});

it('no other code deletes audit rows', () => {
  const deleters = runtimeFiles().filter((rel) => {
    const src = read(rel);
    return src.split(/from\(\s*['"]audit_logs['"]\s*\)/).slice(1).some((after) => /^[^;]*?\.delete\(/.test(after));
  });
  expect(deleters).toEqual([require('path').join('jobs', 'auditLogsCleanupJob.js')]);
});
