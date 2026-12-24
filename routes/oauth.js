/**
 * The company Google account connect flow, the one place it happens (story 10.1; SB-08,
 * AD-18, AD-20). server.js's old test callback (a localhost redirect that created a test
 * Meet event) is gone.
 *
 *   GET /api/oauth2/url?account=meet|calendar   admins only. { url }: Google's consent page,
 *       with a koott-b-signed state bound to this admin and the account (10 minutes).
 *   GET /api/oauth2/callback?code&state         Google sends the admin's browser here
 *       (GOOGLE_OAUTH_REDIRECT_URI). No session travels on that redirect, so the state is
 *       the proof: missing / altered / expired → 400 and nothing is exchanged; an account
 *       that is no longer an active admin → 401. Otherwise the code is exchanged and only
 *       that account's google_oauth_tokens row is written (migration 0043), with an audit
 *       entry (COMPANY_GOOGLE_ACCOUNT_CONNECTED). The code and tokens are never logged.
 */
const express = require('express');
const env = require('../config/env');
const { authUrl, exchangeCode, calendar, COMPANY_ACCOUNTS } = require('../utils/googleOAuthClient');
const oauthState = require('../utils/oauthState');
const { siteOf, siteAddress } = require('../utils/sites');
const { fail } = require('../utils/envelope');
const logger = require('../utils/logger');
const AUDIT = require('../utils/auditActions').A;
const auditLogger = require('../utils/auditLogger');
const { clientIp } = require('../utils/clientIp');
const tokenRevocation = require('../utils/tokenRevocation');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const router = express.Router();

const ADMIN_ROLES = ['admin', 'superadmin'];
const STATE_REFUSED = 'This connection link has expired or is not valid. Start again from the admin connect link.';

const googleConfigured = () => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_OAUTH_REDIRECT_URI);

router.get('/oauth2/url', authenticateToken, requireAdmin, (req, res) => {
  const account = String(req.query.account || '');
  if (!COMPANY_ACCOUNTS.includes(account)) {
    return fail(res, 400, 'account must be meet or calendar');
  }
  if (!googleConfigured()) {
    return fail(res, 503, 'Google is not configured on the server');
  }
  try {
    const state = oauthState.sign({ userId: req.user.id, purpose: oauthState.PURPOSES.COMPANY_GOOGLE, account, site: siteAddress(req) });
    return res.json({ url: authUrl({ state, site: siteOf(req) }) });
  } catch (error) {
    logger.error({ event: 'oauth.company.url-failed', err: error }, 'Company Google connect: URL not built');
    return fail(res, 500, 'Failed to generate auth URL');
  }
});

/**
 * The admin who started the flow, if they are still an active admin whose sessions were not
 * revoked after the flow started (`startedAtMs`: the state's issue time; story 10.2).
 */
async function activeAdmin(userId, startedAtMs) {
  const { supabaseAdmin } = require('../config/supabase');
  const { data: user } = await supabaseAdmin.from('users').select('id, email, role, is_active').eq('id', userId).maybeSingle();
  if (!user || !ADMIN_ROLES.includes(user.role) || user.is_active === false) return null;
  if (await tokenRevocation.isUserRevoked(user.id, startedAtMs)) return null;
  return user;
}

router.get('/oauth2/callback', async (req, res) => {
  try {
    if (req.query.error) return fail(res, 400, 'Google sign-in was not completed');
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = oauthState.verify(typeof req.query.state === 'string' ? req.query.state : '', { purpose: oauthState.PURPOSES.COMPANY_GOOGLE, site: siteAddress(req) });
    if (!code) return fail(res, 400, 'Missing authorization code');
    if (!state || !COMPANY_ACCOUNTS.includes(state.account)) return fail(res, 400, STATE_REFUSED, 'OAUTH_STATE_INVALID');
    const admin = await activeAdmin(state.userId, state.expiresAt - oauthState.TTL_MS);
    if (!admin) return fail(res, 401, 'Only an admin can connect the company Google account');
    if (!googleConfigured()) return fail(res, 503, 'Google is not configured on the server');

    try {
      await exchangeCode(code, state.account, { state: req.query.state, site: siteOf(req) });
    } catch (error) {
      // Google's error code only (e.g. invalid_grant): never the code or a token.
      const reason = error && error.code === 'TOKENS_NOT_SAVED' ? 'not-saved' : String(error?.response?.data?.error || 'exchange-failed').slice(0, 40);
      logger.warn({ event: 'oauth.company.connect-failed', account: state.account, reason }, 'Company Google connect failed');
      return reason === 'not-saved'
        ? fail(res, 500, 'The Google account could not be saved. Please try again.')
        : fail(res, 400, 'Google did not accept this connection. Start again from the admin connect link.');
    }

    await Promise.resolve(auditLogger.logAction({
      userId: admin.id,
      userEmail: admin.email,
      userRole: admin.role,
      action: AUDIT.COMPANY_GOOGLE_ACCOUNT_CONNECTED,
      resource: 'google_oauth_tokens',
      resourceId: state.account,
      endpoint: '/api/oauth2/callback',
      method: 'GET',
      details: { account: state.account },
      ip: clientIp(req),
      userAgent: req.headers['user-agent'] || 'Unknown',
    })).catch(() => {});
    logger.info({ event: 'oauth.company.connected', account: state.account }, 'Company Google account connected');

    return res.send(`<!DOCTYPE html><html><body><h2>Google ${state.account === 'meet' ? 'Meet' : 'Calendar'} account connected</h2><p>You can close this tab.</p></body></html>`);
  } catch (error) {
    require('../utils/observability').captureException(error, { req });
    logger.error({ event: 'oauth.company.callback-failed' }, 'Company Google connect: callback failed');
    return fail(res, 500, 'OAuth callback failed');
  }
});

// Get conference capabilities (diagnostic route). Admins only: it returns the calendar
// account's settings. (It always failed before: calendar() is async and wasn't awaited.)
router.get('/conference-capabilities', authenticateToken, requireAdmin, async (req, res, next) => {
  try {
    console.log('🔍 Checking conference capabilities...');

    const cal = await calendar();
    const { data } = await cal.calendarList.get({ calendarId: 'primary' });
    
    const allowedTypes = data.conferenceProperties?.allowedConferenceSolutionTypes || [];
    
    console.log('📊 Conference Properties:', {
      allowedTypes,
      hasConferenceProperties: !!data.conferenceProperties,
      calendarId: data.id,
      summary: data.summary
    });
    
    res.json({
      allowed: allowedTypes,
      calendarId: data.id,
      summary: data.summary,
      hasConferenceSupport: allowedTypes.length > 0,
      raw: data
    });
    
  } catch (error) {
    console.error('❌ Error checking conference capabilities:', error);
    next(error);
  }
});

module.exports = router;
