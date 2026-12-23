/**
 * Story 13.4b, requirement 9 (AD-20): one list of audit actions, utils/auditActions.js. It
 * lists every action koott-b writes, each marked with its AD-20 protected class or general;
 * every audit write in runtime code names an action from it (a free-text or unknown name
 * fails the scan below), and the logger itself warns on an unknown one.
 */
const path = require('path');
const { runtimeFiles, read } = require('./support/envTestKit.cjs');
const { A, ACTIONS, PROTECTED_ACTIONS, CLASSES, RECORD_VERBS, isKnown, classOf, isProtected } = require('../utils/auditActions');

// The helpers that pass an action through; their callers are what is scanned.
const PASS_THROUGH = ['utils/auditLogger.js', 'utils/accessLog.js', 'middleware/auditMiddleware.js', 'utils/clinicalReadAudit.js'];

/** The text of a call from its opening parenthesis to the matching one. */
function callText(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    if (src[i] === ')') { depth -= 1; if (depth === 0) return src.slice(openIdx + 1, i); }
  }
  return src.slice(openIdx + 1);
}

const constantOk = (expr) => {
  const m = String(expr).trim().match(/^AUDIT\.([A-Z0-9_]+)$/);
  return Boolean(m && A[m[1]]);
};
const verbOk = (expr) => {
  const m = String(expr).trim().match(/^'([a-z]+)'$/);
  return Boolean(m && RECORD_VERBS[m[1]]);
};

/** Every audit write in runtime code: [file, the action expression, ok]. */
function auditWrites() {
  const out = [];
  runtimeFiles().map((rel) => rel.split(path.sep).join('/')).forEach((rel) => {
    const src = read(rel).replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/\S/g, ' '));
    const each = (re, pick, ok) => {
      for (const m of src.matchAll(re)) {
        if (/function\s+$|async\s+$/.test(src.slice(Math.max(0, m.index - 12), m.index))) continue; // a definition
        const args = callText(src, m.index + m[0].length - 1);
        const expr = pick(args);
        out.push([rel, expr, PASS_THROUGH.includes(rel) ? true : ok(expr)]);
      }
    };
    each(/\blogAction\(/g, (args) => (args.match(/\baction:\s*([^,\n}]+)/) || [])[1] || '(none)', constantOk);
    each(/\blogRequest\(/g, (args) => (args.split(',')[1] || '(none)').trim(), constantOk);
    each(/\blogAccess\(/g, (args) => (args.match(/\baction:\s*([^,\n}]+)/) || [])[1] || '(none)', verbOk);
    each(/\blogOnSuccess\(/g, (args) => (args.split(',')[0] || '(none)').trim(), verbOk);
    // reads of clinical data (story 11.1): logClinicalRead(req, AUDIT.X, …), auditClinicalReadOnSuccess(AUDIT.X, …)
    each(/\blogClinicalRead\(/g, (args) => (args.split(',')[1] || '(none)').trim(), constantOk);
    each(/\bauditClinicalReadOnSuccess\(/g, (args) => (args.split(',')[0] || '(none)').trim(), constantOk);
  });
  return out;
}

describe('the list', () => {
  it('has about 40 actions koott-b writes, each general or in an AD-20 class', () => {
    const classes = new Set(Object.values(CLASSES));
    expect(Object.keys(ACTIONS).length).toBeGreaterThanOrEqual(40);
    Object.entries(ACTIONS).forEach(([name, cls]) => {
      expect(cls === null || classes.has(cls)).toBe(true);
      expect(isKnown(name)).toBe(true);
      expect(classOf(name)).toBe(cls);
    });
    expect(new Set(Object.values(A)).size).toBe(Object.keys(A).length);
    expect(isKnown('MADE_UP')).toBe(false);
    expect(isProtected('MADE_UP')).toBe(false);
  });

  it('protects production\'s seven booking actions, booking changes, and role and access changes', () => {
    ['WIX_BOOKING_RESCHEDULED', 'WIX_BOOKING_TRANSFERRED', 'WIX_BOOKING_EDITED', 'SESSION_UPDATED', 'SESSION_RESCHEDULED', 'SESSION_DELETED', 'SESSION_CANCELLED']
      .forEach((a) => expect(classOf(a)).toBe(CLASSES.BOOKING));
    expect(classOf(A.RECORD_CHANGED)).toBe(CLASSES.BOOKING);
    [A.UPDATE_USER_ROLE, A.DEACTIVATE_USER, A.CREATE_ADMIN, A.DELETE_USER].forEach((a) => expect(classOf(a)).toBe(CLASSES.ACCESS));
    [A.LOGIN_SUCCESS, A.LOGIN_FAILED].forEach((a) => expect(classOf(a)).toBe(CLASSES.SIGN_IN));
    [A.FINANCE_PAYOUT_PROCESSED, A.FINANCE_PAYOUT_MARKED_PAID, A.FINANCE_COMMISSION_UPDATED].forEach((a) => expect(classOf(a)).toBe(CLASSES.MONEY));
    expect(classOf(A.FINANCE_DASHBOARD_VIEWED)).toBeNull();
    expect(PROTECTED_ACTIONS).toEqual(Object.keys(ACTIONS).filter((n) => ACTIONS[n]));
  });
});

describe('every audit write names an action from the list', () => {
  const writes = auditWrites();

  it('finds the audit writes (66 call sites on 2026-12-11, logChanges aside)', () => {
    expect(writes.length).toBeGreaterThanOrEqual(60);
  });

  it('none uses a free-text or unknown name', () => {
    expect(writes.filter(([, , ok]) => !ok).map(([rel, expr]) => `${rel}: ${expr}`)).toEqual([]);
  });

  it('uses every action koott-b writes (the list has no stale names but the old backend\'s)', () => {
    const used = new Set();
    writes.forEach(([, expr]) => {
      const c = String(expr).trim().match(/^AUDIT\.([A-Z0-9_]+)$/);
      if (c) used.add(A[c[1]]);
      const v = String(expr).trim().match(/^'([a-z]+)'$/);
      if (v) used.add(RECORD_VERBS[v[1]]);
    });
    used.add(A.RECORD_CHANGED); // logChanges
    const oldBackend = ['WIX_BOOKING_RESCHEDULED', 'WIX_BOOKING_TRANSFERRED', 'WIX_BOOKING_EDITED', 'SESSION_UPDATED', 'SESSION_RESCHEDULED', 'SESSION_DELETED', 'SESSION_CANCELLED'];
    // Its address is gone (story 5.5). The name stays, so that log rows written by it stay protected.
    const nowGone = ['FINANCE_PAYOUT_PROCESSED'];
    expect(Object.keys(ACTIONS).filter((n) => !used.has(n) && !oldBackend.includes(n) && !nowGone.includes(n))).toEqual([]);
  });

  it('the scan catches a free-text name', () => {
    expect(constantOk("'SOMETHING_NEW'")).toBe(false);
    expect(constantOk('AUDIT.NOT_IN_THE_LIST')).toBe(false);
    expect(verbOk("'deleted'")).toBe(false);
    expect(constantOk('AUDIT.LOGIN_SUCCESS')).toBe(true);
  });
});

describe('at run time', () => {
  it('the logger warns on an action not in the list, and still writes it', async () => {
    jest.resetModules();
    jest.doMock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
    const fake = require('./support/fakeSupabase.cjs');
    fake.reset({});
    const auditLogger = require('../utils/auditLogger');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    await auditLogger.logAction({ userId: 'u-1', userRole: 'admin', action: 'MADE_UP_ACTION', resource: 'x' });
    expect(warn.mock.calls.some(([m]) => /not in utils\/auditActions/.test(String(m)))).toBe(true);
    expect(fake.rows('audit_logs').map((r) => r.action)).toEqual(['MADE_UP_ACTION']);
    warn.mockClear();
    await auditLogger.logAction({ userId: 'u-1', userRole: 'admin', action: 'LOGIN_SUCCESS', resource: 'x' });
    expect(warn).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('record-of-access verbs write their listed action', async () => {
    jest.resetModules();
    jest.doMock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
    const fake = require('./support/fakeSupabase.cjs');
    fake.reset({});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const { logAccess } = require('../utils/accessLog');
    const req = { user: { id: 'u-1', role: 'operations' }, originalUrl: '/x', method: 'GET', headers: {} };
    await Promise.all(Object.keys(RECORD_VERBS).map((verb) => logAccess(req, { action: verb, resource: 'client', resourceId: 'c-1' })));
    expect(fake.rows('audit_logs').map((r) => r.action).sort()).toEqual(Object.values(RECORD_VERBS).sort());
    jest.restoreAllMocks();
  });
});
