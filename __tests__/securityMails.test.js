/**
 * The alert mails and the security log when a visitor reaches the general limit (found by the joint run
 * of the site's calls): one run of junk sent the admins 721 mails, each naming the site's own address.
 *   - one row and one alert when the limit is reached, none for each request refused after it;
 *   - one mail per kind and address in an hour, five in all; the last one says so;
 *   - they name the visitor, never the site; what a stranger wrote is text in the mail, never HTML.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
const mockSent = [];
jest.mock('../utils/mailServer', () => ({ openMail: () => ({}), deliver: jest.fn(async (_t, mail) => { mockSent.push(mail); }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const express = require('express');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const SECRET = 'made-up-relay-secret-for-tests-0123456789';
const SITE = '10.20.0.5';
const before = { ...process.env };
let app;
let notifications;
let monitor;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

beforeAll(() => {
  Object.assign(process.env, { NODE_ENV: 'production', CONTACT_RELAY_SECRET: SECRET, TRUST_PROXY_HOPS: '1' });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
  notifications = require('../utils/securityNotifications');
  monitor = require('../utils/securityMonitor');
  app = express();
  app.set('trust proxy', 1);
  app.use(require('../middleware/security').createRateLimiters().generalLimiter);
  app.use((req, res) => res.status(404).json({}));
});
afterAll(() => { process.env = before; jest.restoreAllMocks(); });
beforeEach(() => {
  mockSent.length = 0; notifications.mailed = []; notifications.alerts = [];
  fake.reset({ users: [{ id: 'a1', email: 'admin@e2e.test', role: 'admin' }], security_logs: [] });
});

const junk = async (n, headers) => { let last; for (let i = 0; i < n; i += 1) last = await request(app).get(`/wrong-${i}?email=someone@example.com`).set(headers); return last; };

it('a visitor through the site, 60 requests past the limit: one alert, one mail, one row, all with the visitor’s address', async () => {
  const blocked = monitor.metrics.requestsBlocked;
  const res = await junk(210, { 'x-koott-relay': SECRET, 'X-Forwarded-For': `198.51.100.80, ${SITE}`, 'User-Agent': '<a href="https://bad.example">Reset your password</a>' });
  await settle();
  expect(res.status).toBe(429);
  expect(monitor.metrics.requestsBlocked - blocked).toBe(60);
  expect(notifications.alerts).toHaveLength(1);
  expect(mockSent).toHaveLength(1);
  expect(mockSent[0].html).toContain('198.51.100.80');
  expect(mockSent[0].html).not.toContain(SITE);
  expect(mockSent[0].html).not.toContain('<a href="https://bad.example"');
  expect(mockSent[0].html).not.toContain('someone@example.com');
  expect(fake.rows('security_logs')).toEqual([expect.objectContaining({ event_type: 'BLOCKED_REQUEST', ip_address: '198.51.100.80' })]);
});

it('straight to koott-b, with a new browser name each time the limit is reached: still one mail for the address', async () => {
  for (const name of ['one', 'two', 'three']) await junk(152, { 'X-Forwarded-For': '198.51.100.81', 'User-Agent': name });
  await settle();
  expect(notifications.alerts).toHaveLength(3);
  expect(mockSent).toHaveLength(1);
});

it('many addresses: five mails in an hour, the last says so, and an hour later they go out again', async () => {
  const alert = (n) => notifications.createAlert('rate_limit_exceeded', 'high', { ip: `203.0.113.${n}` });
  for (let n = 0; n < 40; n += 1) alert(n);
  await settle();
  expect(mockSent).toHaveLength(5);
  expect(mockSent.map((m) => /last of these mails/.test(m.html))).toEqual([false, false, false, false, true]);
  expect(notifications.alerts).toHaveLength(40);
  notifications.mailed.forEach((m) => { m.at -= 60 * 60 * 1000; });
  alert(1);
  await settle();
  expect(mockSent).toHaveLength(6);
});
