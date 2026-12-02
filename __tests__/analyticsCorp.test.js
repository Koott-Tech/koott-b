/**
 * S8: the analytics beacon from the site (another origin) must be readable, or the browser
 * logs ERR_BLOCKED_BY_RESPONSE.NotSameOrigin on every page change. Helmet's default
 * Cross-Origin-Resource-Policy is same-origin; the analytics router overrides it.
 */

jest.mock('../config/supabase', () => ({ supabaseAdmin: {}, supabase: {} }));
// The real middleware starts an hourly token-cleanup timer that keeps Jest from exiting.
jest.mock('../middleware/auth', () => ({ authenticateToken: (req, res, next) => next() }));
jest.mock('../analytics/analytics.service', () => ({
  recordBrowserBatch: jest.fn(() => Promise.resolve({ accepted: 0 })),
  recordConsent: jest.fn(() => Promise.resolve(true)),
  identify: jest.fn(() => Promise.resolve({})),
  logError: jest.fn(),
}));

const express = require('express');
const helmet = require('helmet');
const request = require('supertest');

const app = express();
app.use(helmet({ crossOriginEmbedderPolicy: false }));
app.use(express.json());
app.use(express.text());
app.use('/api/analytics', require('../routes/analytics'));
app.get('/api/other', (req, res) => res.json({ ok: true }));

test('a cross-origin beacon to /api/analytics/events gets Cross-Origin-Resource-Policy: cross-origin', async () => {
  const res = await request(app)
    .post('/api/analytics/events')
    .set('Origin', 'http://localhost:3000')
    .set('Content-Type', 'text/plain')
    .send(JSON.stringify({ context: {}, events: [] }));
  expect(res.status).toBeLessThan(500);
  expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
});

test("other routes keep helmet's same-origin policy", async () => {
  const res = await request(app).get('/api/other');
  expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
});
