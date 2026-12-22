/**
 * Hooks called by the database, not by people.
 *
 * POST /api/internal/listing-changed — sent by the trigger on `psychologists`
 * (pg_net on Supabase, the worker job listing-refresh elsewhere; migrations 0037, 0059) with `x-webhook-secret: LISTING_WEBHOOK_SECRET`. Any edit
 * reaches it: admin screens, scripts, or a change made in the Supabase dashboard.
 * Answers at once; the refresh itself runs after a short quiet period.
 */
const env = require('../config/env');
const crypto = require('crypto');
const express = require('express');
const { listingChanged } = require('../utils/listingChanged');

const router = express.Router();

const same = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

router.post('/listing-changed', (req, res) => {
  const secret = env.LISTING_WEBHOOK_SECRET;
  if (!secret || !same(req.get('x-webhook-secret'), secret)) {
    return res.status(401).json({ success: false });
  }
  const table = typeof req.body?.table === 'string' ? req.body.table.slice(0, 64) : 'psychologists';
  const op = typeof req.body?.op === 'string' ? req.body.op.slice(0, 16) : '';
  listingChanged(`${table} ${op}`.trim());
  return res.status(202).json({ success: true });
});

module.exports = router;
