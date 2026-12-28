/**
 * Story 5.9, criterion 3: what a row of audit_logs keeps (utils/auditLogger.js rowOf), and one of security_logs.
 *
 *   - staff read who did it, to which record and what changed, as before: GET /api/leads/access-log
 *     and a session's undo read user_email, resource_id and details;
 *   - the web address and the browser's name are on no screen, and what somebody typed into them (an
 *     email address, a phone number, a token) is hidden there;
 *   - nothing in a row grows without a limit.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const fake = require('./support/fakeSupabase.cjs');
const auditLogger = require('../utils/auditLogger');
const { LIMITS } = require('../utils/redact');

const rowFor = async (over) => {
  fake.reset({ audit_logs: [] });
  await auditLogger.logAction({ userId: 'u-1', userEmail: 'staff@example.test', userRole: 'admin', action: 'CLIENT_UPDATED', resource: 'client', resourceId: 'c-1', ip: '198.51.100.7', ...over });
  return fake.rows('audit_logs')[0];
};

it('a row of normal length is stored as before', async () => {
  const details = {
    changes: [{ field: 'email', from: 'old@example.test', to: 'new@example.test' }, { field: 'phone', from: null, to: '+91 98765 43210' }],
    '2026-12-11': 3, at: new Date(0), none: undefined, list: [1, null, true], deep: { a: { b: [{ c: 'x' }] } },
  };
  const row = await rowFor({ details, endpoint: '/api/clients/c-1', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0' });
  expect(row).toMatchObject({
    user_email: 'staff@example.test', resource_id: 'c-1', endpoint: '/api/clients/c-1',
    user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0',
  });
  expect(JSON.parse(JSON.stringify(row.details))).toEqual(JSON.parse(JSON.stringify(details)));
});

it('what somebody typed into the address is not kept', async () => {
  const row = await rowFor({
    endpoint: '/api/admin/search?q=meera%40example.com&tel=9876543210&again=meera.k@example.com',
    userAgent: 'app meera@example.com', details: null,
  });
  expect(row.endpoint).toBe('/api/admin/search?q=[redacted]&tel=[redacted]&again=[redacted]');
  expect(row.user_agent).toBe('app [redacted]');
});

it('a row does not grow with what is sent', async () => {
  const long = 'word '.repeat(100000);
  const row = await rowFor({
    userEmail: `${'a'.repeat(100000)}@example.test`, resourceId: long, endpoint: `/api/x?q=${long}`, userAgent: long,
    details: { field: 'notes', from: long, to: 'short', many: Array(100000).fill('a'), notes: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`n${i}`, long.slice(0, 1000)])) },
  });
  expect(JSON.stringify(row).length).toBeLessThan(LIMITS.totalText + LIMITS.totalItems * 50);
  expect(row.details).toMatchObject({ field: 'notes', to: 'short', from: expect.stringMatching(/^word .*\[cut: 500000 characters/) });
  expect(row.user_email.length).toBeLessThan(400);
});

it('a row that cannot be written: the line keeps the record and the facts, but no name and no search word', async () => {
  const said = []; const spy = ['error', 'warn', 'log'].map((k) => jest.spyOn(console, k).mockImplementation((...a) => { said.push(require('util').inspect(a, { depth: 9, maxStringLength: null })); }));
  fake.reset({ audit_logs: [] }); fake.failNext('audit_logs', 'insert', { code: 'XX000', message: 'refused (test)' });
  await auditLogger.logAction({ userId: 'u-1', userEmail: 'staff@example.test', userRole: 'admin', action: 'CLIENT_UPDATED', resource: 'client', resourceId: 'c-1', endpoint: '/api/clients/c-1?search=Zebulon&page=2', details: { field: 'status', from: 'booked', to: 'completed', clientName: 'Zebulon Q', first_name: 'Zebulon', last_name: { from: 'Zebulon', to: 'Zebulon R' }, fileName: 'zebulon.pdf', filters: { search: 'Zebulon', page: '2' } } });
  spy.forEach((s) => s.mockRestore());
  const all = said.join('\n');
  ['c-1', 'booked', 'completed', 'clientName', 'page=2'].forEach((fact) => expect(all).toContain(fact));
  expect(all).not.toMatch(/zebulon/i);
});

describe('a row of security_logs: no limit, check or screen reads its address back', () => {
  const securityMonitor = require('../utils/securityMonitor');
  const saved = async (track) => {
    fake.reset({ security_logs: [] });
    track();
    for (let i = 0; i < 20 && !fake.rows('security_logs').length; i += 1) await new Promise((done) => { setImmediate(done); });
    return fake.rows('security_logs')[0];
  };
  const req = { ip: '198.51.100.7', method: 'GET', url: '/api/x?email=meera%40example.com&tel=9876543210', headers: { 'user-agent': 'app meera@example.com' } };

  it.each([
    ['a refused request', () => securityMonitor.trackBlockedRequest(req, 'RATE_LIMIT_EXCEEDED'), 'BLOCKED_REQUEST'],
    ['a robot', () => securityMonitor.trackBotDetection(req, req.headers['user-agent']), 'BOT_DETECTED'],
  ])('%s: what somebody typed into the address is not kept', async (_, track, type) => {
    const row = await saved(track);
    expect(row).toMatchObject({ event_type: type, ip_address: '198.51.100.7', url: '/api/x?email=[redacted]&tel=[redacted]', user_agent: 'app [redacted]' });
    expect(row.event_data).toMatchObject({ url: row.url, userAgent: row.user_agent });
    expect(JSON.stringify(row)).not.toMatch(/meera|9876543210/);
  });

  it.each([['refused', async () => ({ error: { code: '23502', message: 'Failing row: meera-scan.pdf' } })], ['no answer', async () => { throw new Error('meera-scan.pdf'); }]])('the row cannot be written (%s): the lines name the folder of a file, not the file (parallel AWS story 3.1)', async (_, insert) => {
    const { supabaseAdmin } = require('../config/supabase');
    const said = []; const spies = [jest.spyOn(console, 'error').mockImplementation((...a) => { said.push(require('util').format(...a)); }), jest.spyOn(supabaseAdmin, 'from').mockImplementation(() => ({ insert }))];
    securityMonitor.trackBlockedRequest({ ...req, url: '/api/files/payment-proof/some-year/meera-scan.pdf?download=1' }, 'x');
    for (let i = 0; i < 20 && said.length < 2; i += 1) await new Promise((done) => { setImmediate(done); });
    spies.forEach((s) => s.mockRestore());
    expect(said.join('\n')).toContain('/api/files/payment-proof/[file]');
    expect(said.join('\n')).not.toMatch(/meera|some-year/);
  });

  it.each(['/api/files/payment-proof%2Fmeera-scan.pdf', '/api//files/payment-proof/meera-scan.pdf', '/api/files//payment-proof//meera-scan.pdf', '/api/x?search=Meera'])('%s: no file and no search word in the line of a row that cannot be written', async (url) => {
    fake.reset({}); fake.failNext('security_logs', 'insert', { code: 'XX000', message: 'refused (test)' });
    const said = []; const spy = jest.spyOn(console, 'error').mockImplementation((...a) => { said.push(require('util').format(...a)); });
    securityMonitor.trackBlockedRequest({ ...req, url }, 'x');
    for (let i = 0; i < 20 && said.length < 2; i += 1) await new Promise((done) => { setImmediate(done); });
    spy.mockRestore();
    expect(said.join('\n')).toContain('/api');
    expect(said.join('\n')).not.toMatch(/meera/i);
  });

  it('a failed sign-in cannot be written: the line says only that an address was given', async () => {
    fake.reset({}); fake.failNext('security_logs', 'insert', { code: 'XX000', message: 'refused (test)' });
    const said = []; const spy = jest.spyOn(console, 'error').mockImplementation((...a) => { said.push(require('util').format(...a)); });
    securityMonitor.trackAuthFailure(req, 'meera@example.com', 'x');
    for (let i = 0; i < 20 && said.length < 2; i += 1) await new Promise((done) => { setImmediate(done); });
    spy.mockRestore();
    expect(said.join('\n')).toContain('"email": true');
    expect(said.join('\n')).not.toMatch(/m\*\*\*|example\.com/);
  });

  it('a plain address is stored as before, and a long one is cut', async () => {
    const plain = await saved(() => securityMonitor.trackBlockedRequest({ ...req, url: '/api/slots?day=2026-12-23', headers: { 'user-agent': 'Mozilla/5.0' } }, 'x'));
    expect(plain).toMatchObject({ url: '/api/slots?day=2026-12-23', user_agent: 'Mozilla/5.0', method: 'GET', reason: 'x' });
    const long = await saved(() => securityMonitor.trackBlockedRequest({ ...req, url: `/api/x?q=${'word+'.repeat(20000)}` }, 'x'));
    expect(JSON.stringify(long).length).toBeLessThan(6000);
  });
});
