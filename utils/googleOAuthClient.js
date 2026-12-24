const env = require('../config/env');
const { google } = require('googleapis');
// Nothing on local disk (story 13.4a, AD-18): the service account comes from
// GOOGLE_SERVICE_ACCOUNT_JSON, the calendar account's OAuth tokens from the database.
const { loadServiceAccount, hasServiceAccount } = require('./googleServiceAccount');
const tokenStore = require('./googleTokenStore');
const oauthState = require('./oauthState');

/**
 * Ensures the service account calendar timezone is set to IST
 * @param {Object} calendarClient Google Calendar client
 */
const ensureServiceAccountCalendarIsIST = async (calendarClient) => {
  try {
    console.log('🌏 Setting service account calendar timezone to IST...');
    
    // Try to update the CalendarList entry first (more likely to work)
    try {
      await calendarClient.calendarList.update({
        calendarId: 'primary',
        requestBody: { timeZone: 'Asia/Kolkata' }
      });
      console.log('✅ CalendarList timezone set to Asia/Kolkata');
    } catch (calListError) {
      console.warn('⚠️ Could not set CalendarList timezone:', calListError.message);
    }

    // Try to set the calendar's default timezone (may not work for service accounts)
    try {
      await calendarClient.calendars.patch({
        calendarId: 'primary',
        requestBody: { timeZone: 'Asia/Kolkata' }
      });
      console.log('✅ Calendar timezone set to Asia/Kolkata');
    } catch (calError) {
      console.warn('⚠️ Could not set calendar timezone:', calError.message);
      console.log('💡 This is normal for service accounts - timezone will be handled in event creation');
    }

  } catch (error) {
    console.warn('⚠️ Timezone setting failed:', error.message);
  }
};

/**
 * Creates and returns a Google Calendar client using service account or OAuth2
 * @param {boolean} requireMeet - If true, forces OAuth2 authentication for Meet conferences
 * @returns {Object} Google Calendar client instance
 */
const calendar = async (requireMeet = false) => {
  try {
    // Skip service account if Meet conferences are required
    if (requireMeet) {
      console.log('🎥 Meet conference required - skipping service account, using OAuth2');
    } else if (hasServiceAccount()) {
      console.log('🔑 Using service account from environment variable');
      console.log('⚠️ WARNING: Service accounts cannot create Meet conferences - only calendar events');
      console.log('⚠️ For Meet links, OAuth2 user authentication is required');
      
      const serviceAccountKey = loadServiceAccount();
      
      const auth = new google.auth.JWT({
        email: serviceAccountKey.client_email,
        key: serviceAccountKey.private_key,
        scopes: [
          'https://www.googleapis.com/auth/calendar',
          'https://www.googleapis.com/auth/calendar.events'
        ]
      });

      await auth.authorize();
      console.log('🔐 Google service account authenticated successfully (env var)');
      
      const calendarClient = google.calendar({ version: 'v3', auth });
      // Note: Service accounts don't need calendar timezone setting - handled in event creation
      return calendarClient;
    }

    // Fallback to OAuth2 (development)
    console.log('🔑 Using OAuth2 client (development)');
    return google.calendar({ version: 'v3', auth: await getOAuth2Client() });

  } catch (error) {
    console.error('❌ Error initializing Google Calendar client:', error.message);
    console.warn('⚠️ Falling back to mock calendar client');
    return createMockCalendarClient();
  }
};

/** The OAuth client of the calendar account, without stored tokens (authUrl needs none). */
function buildOAuth2Client() {
  const oAuth2Client = new google.auth.OAuth2(
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_REDIRECT_URI
  );
  // Every new or refreshed token is merged into the database row (never a file).
  oAuth2Client.on('tokens', (tokens) => {
    tokenStore.save('calendar', tokens)
      .then((ok) => { if (ok) console.log('✅ Tokens updated and saved'); })
      .catch((error) => console.error('❌ Error saving tokens:', error.message));
  });
  return oAuth2Client;
}

/**
 * The calendar account's OAuth client with its tokens: the stored ones (database), then
 * GOOGLE_OAUTH_ACCESS_TOKEN + GOOGLE_OAUTH_REFRESH_TOKEN over them, or GOOGLE_REFRESH_TOKEN
 * when nothing else gives a refresh token.
 */
async function getOAuth2Client() {
  const oAuth2Client = buildOAuth2Client();

  const stored = await tokenStore.load('calendar');
  if (stored) {
    oAuth2Client.setCredentials(stored);
    console.log('✅ OAuth tokens loaded from the database');
  }
  
  // Fallback: Try to load tokens from environment variables
  console.log('🔍 Checking OAuth environment variables...');
  console.log('   GOOGLE_OAUTH_ACCESS_TOKEN exists:', !!env.GOOGLE_OAUTH_ACCESS_TOKEN);
  console.log('   GOOGLE_OAUTH_REFRESH_TOKEN exists:', !!env.GOOGLE_OAUTH_REFRESH_TOKEN);
  console.log('   GOOGLE_OAUTH_EXPIRY_DATE exists:', !!env.GOOGLE_OAUTH_EXPIRY_DATE);
  
  if (env.GOOGLE_OAUTH_ACCESS_TOKEN && env.GOOGLE_OAUTH_REFRESH_TOKEN) {
    try {
      const accessToken = env.GOOGLE_OAUTH_ACCESS_TOKEN;
      const refreshToken = env.GOOGLE_OAUTH_REFRESH_TOKEN;
      
      // Check if token appears truncated (OAuth tokens are usually 200+ characters)
      if (accessToken.length < 150) {
        console.log('⚠️ WARNING: Access token appears truncated!');
        console.log('   Token length:', accessToken.length);
        console.log('   Expected length: 200+ characters');
        console.log('   Token ends with:', accessToken.slice(-20));
        console.log('   💡 Connect the calendar account again (/api/oauth) so the database holds a full token');
      }
      
      const envTokens = {
        access_token: accessToken,
        refresh_token: refreshToken,
        expiry_date: env.GOOGLE_OAUTH_EXPIRY_DATE || Date.now() + 3600000
      };
      oAuth2Client.setCredentials(envTokens);
      console.log('✅ OAuth tokens loaded from environment variables');
      console.log('   Access token length:', envTokens.access_token.length);
      console.log('   Refresh token length:', envTokens.refresh_token.length);
      console.log('   Expiry date:', new Date(envTokens.expiry_date).toISOString());
    } catch (error) {
      console.log('⚠️ Error loading tokens from environment:', error.message);
    }
  } else if (env.GOOGLE_REFRESH_TOKEN && !oAuth2Client.credentials?.refresh_token) {
    // Company account token (care@koott.in) — the same one meetLinkService falls back to.
    oAuth2Client.setCredentials({ refresh_token: env.GOOGLE_REFRESH_TOKEN });
    console.log('✅ Company OAuth refresh token loaded from GOOGLE_REFRESH_TOKEN');
  } else {
    console.log('⚠️ OAuth environment variables not found or incomplete');
  }
  
  return oAuth2Client;
}

// Mock calendar client for fallback
function createMockCalendarClient() {
  return {
    events: {
      insert: async () => ({ data: { id: 'mock-event-id', hangoutLink: 'https://meet.google.com/mock-link' } }),
      get: async () => ({ data: { hangoutLink: 'https://meet.google.com/mock-link' } })
    }
  };
}

/**
 * The company account connect flow (story 10.1; routes/oauth.js): an admin connects the
 * company Meet account ('meet', utils/meetLinkService.js) or calendar account ('calendar').
 * Its redirect is GOOGLE_OAUTH_REDIRECT_URI (<api>/api/oauth2/callback), from config/env.js; with
 * SITE_ADDRESSES the same path on the API of `site`, the request's entry (utils/sites).
 */
const COMPANY_ACCOUNTS = Object.freeze(['meet', 'calendar']);
// Always asked for, whatever GOOGLE_SCOPES adds: both accounts make calendar events with Meet links,
// and drive.file opens the therapists' sheets this client made (story 5.2).
const COMPANY_SCOPES = ['calendar', 'calendar.events', 'drive.file'].map((s) => `https://www.googleapis.com/auth/${s}`);

function companyConnectClient(site) {
  return new google.auth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, site ? `${site.api}/api/oauth2/callback` : env.GOOGLE_OAUTH_REDIRECT_URI);
}

/** The Google consent URL for the company account, carrying the caller's signed state. */
function authUrl({ state, site = null } = {}) {
  if (!state) throw new Error('authUrl: a signed state is required');
  const more = (env.GOOGLE_SCOPES || '').split(/\s+/).filter(Boolean);
  return companyConnectClient(site).generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [...new Set([...COMPANY_SCOPES, ...more])],
    state,
    code_challenge: oauthState.codeChallenge(state),
    code_challenge_method: 'S256',
  });
}

/**
 * Exchange the callback's code, given for this state, and store the tokens in that account's google_oauth_tokens
 * row only (never a file). The Meet account goes through meetLinkService so the running
 * process uses the new tokens at once. Throws when Google refuses the code or the row is not
 * written; the error never holds the code or a token.
 */
async function exchangeCode(code, account, { state, site = null } = {}) {
  if (!state) throw new Error('exchangeCode: the signed state is required');
  if (!COMPANY_ACCOUNTS.includes(account)) throw new Error(`exchangeCode: unknown account ${account}`);
  const { tokens } = await companyConnectClient(site).getToken({ code, codeVerifier: oauthState.codeVerifier(state) });
  const saved = account === 'meet'
    ? await require('./meetLinkService').storeOAuthTokens(tokens)
    : await tokenStore.save(account, tokens);
  if (!saved) throw Object.assign(new Error('Google tokens were not saved'), { code: 'TOKENS_NOT_SAVED' });
  return tokens;
}

module.exports = {
  getOAuth2Client,
  calendar,
  authUrl,
  exchangeCode,
  COMPANY_ACCOUNTS,
};
