// Load .env from backend directory so it works regardless of where you run the server from.
// First, so every module (the logger's LOG_LEVEL included) reads its settings from it.
const path = require('path');
// quiet: dotenv 17+ prints an "injected env" line on every start; dotenv 16 printed nothing.
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

// Every setting is read through config/env.js (story 13.4a, AD-18).
const env = require('./config/env');
// One logger (utils/logger.js, story 13.3): from here on every console.* call in koott-b is
// one redacted JSON line on stdout. Not under Jest, so test output stays as it was.
const logger = require('./utils/logger');

// A missing or invalid setting stops koott-b here, before anything starts or listens: one
// line naming every bad setting, never a value (story 13.4a). Tests load this file with
// their own fake settings (support/serverApp.cjs) and skip the check.
if (!env.JEST_WORKER_ID) {
  const problems = env.check();
  if (problems.length) {
    logger.fatal({ settings: problems.map((p) => p.name) }, env.describe(problems));
    process.exit(1);
  }
  logger.installConsoleBridge();
}
const { publicMessage, fail, envelopeMiddleware } = require('./utils/envelope');
// Errors reach the tracker (CloudWatch, through stdout) only through this wrapper (AD-21).
const observability = require('./utils/observability');

const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { 
  createRateLimiters, 
  requestSizeLimiter, 
  memoryMonitor, 
  requestValidator 
} = require('./middleware/security');
const securityMonitor = require('./utils/securityMonitor');

const authRoutes = require('./routes/auth');
const clientRoutes = require('./routes/clients');
const psychologistRoutes = require('./routes/psychologists');
const sessionRoutes = require('./routes/sessions');
const adminRoutes = require('./routes/admin');
const superadminRoutes = require('./routes/superadmin');
const availabilityRoutes = require('./routes/availability');
const availabilityControllerRoutes = require('./routes/availabilityControllerRoutes');
const oauthRoutes = require('./routes/oauth');
const meetRoutes = require('./routes/meet');
const notificationRoutes = require('./routes/notifications');
const clientNotificationRoutes = require('./routes/clientNotifications');
const messageRoutes = require('./routes/messages');
const paymentRoutes = require('./routes/payment');
const emailVerificationRoutes = require('./routes/emailVerification');
const calendarSyncService = require('./services/calendarSyncService');
const sessionReminderService = require('./services/sessionReminderService');
const dailyAvailabilityService = require('./services/dailyAvailabilityService');
const dailyCalendarConflictAlert = require('./services/dailyCalendarConflictAlert');
const overbookingCrawlerService = require('./services/overbookingCrawlerService');
const monthlyFinanceSnapshotService = require('./services/monthlyFinanceSnapshotService');
const googleCalendarRoutes = require('./routes/googleCalendar');
const eventPagesRoutes = require('./routes/eventPages');
const eventRegistrationsAdminRoutes = require('./routes/eventRegistrationsAdmin');
const validateCSRF = require('./middleware/csrf');
const eventsRoutes = require('./routes/events');
const assessmentsRoutes = require('./routes/assessments');
const careerRoutes = require('./routes/careers');
// Security routes removed - security page removed from admin dashboard
// const securityRoutes = require('./routes/security');
const betterParentingRoutes = require('./routes/betterParenting');
const blogRoutes = require('./routes/blogs');
const counsellingRoutes = require('./routes/counselling');
const financeRoutes = require('./routes/finance');
const couponRoutes = require('./routes/coupons');

const app = express();
// Dev-only: database calls / time / sequential rounds per request as response headers
// (DEBUG_DB_TIMING=1; utils/dbTiming.js). A pass-through otherwise.
app.use(require('./utils/dbTiming').middleware);
const PORT = env.PORT;

// Trust exactly one reverse proxy (e.g. Cloudflare, Nginx). Using a number instead of
// true avoids express-rate-limit ERR_ERL_PERMISSIVE_TRUST_PROXY (trust proxy true
// would allow clients to spoof X-Forwarded-For and bypass IP-based rate limiting).
// TRUST_PROXY_HOPS (default 1: nginx; 2 behind CloudFront and the load balancer) sets it, and
// utils/clientIp reads the same setting for every rate limit (story 13.3).
app.set('trust proxy', require('./utils/clientIp').trustProxyHops());
// Express 5 parses ?a[b]=1 and ?ids[]=1 with Node's simple parser by default; Express 4
// used qs ("extended"). Kept on qs so every query string reads as it always has.
app.set('query parser', 'extended');

// Initialize advanced security middleware
const {
  generalLimiter,
  authLimiter,
  uploadLimiter,
  passwordResetLimiter,
  emailVerificationLimiter
} = createRateLimiters();

// MEDIUM-RISK FIX: Request ID correlation middleware (must be early in chain)
const requestIdMiddleware = require('./middleware/requestId');
app.use(requestIdMiddleware);
// Every failure body leaves as { success: false, message, code } (utils/envelope.js, AD-10).
app.use(envelopeMiddleware);

// CORS: Handle preflight OPTIONS first so response always has Access-Control-* headers
// (Other middleware may return errors without CORS headers, causing "No 'Access-Control-Allow-Origin'" in browser)
// Use same ALLOWED_ORIGINS as CSRF middleware: set in production (e.g. Render) as comma-separated list
const DEFAULT_ORIGINS = [
  'https://kutikkal-one.vercel.app',
  'https://koott-f.vercel.app',
  'https://www.koott.in',
  'https://koott.in',
  'https://www.koott.com',
  'https://koott.com',
  'https://mykoott.com',
  'https://www.mykoott.com',
  'http://localhost:3000',
  'http://localhost:3001'
];
const ALLOWED_ORIGINS = env.ALLOWED_ORIGINS || DEFAULT_ORIGINS;
const ALLOWED_HEADERS = [
  'Content-Type', 'Authorization', 'X-Requested-With', 'Origin', 'Accept',
  'x-posthog-distinct-id', 'x-posthog-session-id', 'x-posthog-token', 'x-posthog-window-id',
  'X-PostHog-Distinct-Id', 'X-PostHog-Session-Id', 'X-PostHog-Token', 'X-PostHog-Window-Id'
];

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS.join(', '));
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Security middleware stack
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'"], // Removed 'unsafe-inline' for better XSS protection
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false
}));

// The API is never meant to appear in search results.
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Trust Cloudflare proxy - Express will automatically use CF-Connecting-IP
// With 'trust proxy' set, req.ip will automatically use the correct IP
// No need to manually parse headers - Express handles it correctly

// Keep-alive headers for better connection reuse (especially for international users)
// Cloudflare-compatible: Cloudflare manages connections but these headers help with origin connections
app.use((req, res, next) => {
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Keep-Alive', 'timeout=5, max=1000');
  
  // Cloudflare-specific headers for better caching and performance
  // CF-Cache-Status will be set by Cloudflare automatically
  // Add cache-control hints for Cloudflare
  const url = req.url || req.path || '';
  
  // Public endpoints that can be cached by Cloudflare
  if (url.includes('/api/public/') || url.includes('/health')) {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
  }
  
  next();
});

// Health check endpoints (before other middleware for fast response)
app.get('/health', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    timestamp: Date.now(),
    region: env.REGION || 'unknown',
    uptime: process.uptime()
  });
});

app.get('/api/health', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    timestamp: Date.now(),
    service: 'api'
  });
});

// Note: IP filtering and bot detection handled by Cloudflare at the edge
// App-level filtering removed to avoid false positives and duplicate logic

// Request validation and size limiting
app.use(requestValidator);
app.use(requestSizeLimiter);

// Memory monitoring
app.use(memoryMonitor);

// Progressive slow down removed (was causing IPv6 issues)

// General rate limiting
app.use(generalLimiter);

// Compression middleware (reduces egress by 60-80% and transfer time)
// Note: Requires 'npm install compression' - install if not already installed
let compression;
try {
  compression = require('compression');
  app.use(compression({ level: 6, threshold: 1024 })); // Compress responses > 1KB
  console.log('✅ Response compression enabled (reduces egress by 60-80%)');
} catch (err) {
  console.warn('⚠️ Compression module not found. Install with: npm install compression');
  console.warn('   This reduces egress by 60-80% - highly recommended!');
}

// Body parsing middleware
app.use(express.json({
  limit: '10mb',
  // Razorpay signs the exact bytes it sends; re-serialising the parsed body can differ,
  // so the webhook keeps the raw text for its signature check.
  verify: (req, _res, buf) => {
    if (req.originalUrl && req.originalUrl.startsWith('/api/payment/webhook')) req.rawBody = buf.toString('utf8');
  }
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// Express 5 leaves req.body undefined when nothing was parsed (no body, or a type the
// parsers skip); Express 4 gave {}. Handlers read req.body directly, so keep {}.
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Static files for uploads
app.use('/uploads', express.static('uploads'));

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ 
    status: 'OK', 
    message: 'Koott Backend is running',
    timestamp: new Date().toISOString()
  });
});

// Security status endpoint removed - security page removed from admin dashboard


// OAuth callback handler for Google Meet integration
app.get('/api/oauth2/callback', async (req, res) => {
  try {
    // The query holds the one-time authorization code: never logged (SB-14).
    console.log('🔄 OAuth callback received');
    
    const { code, error } = req.query;
    
    if (error) {
      console.log('❌ OAuth error:', error);
      return res.status(400).json({
        success: false,
        error: 'OAuth authorization failed',
        details: error
      });
    }
    
    if (!code) {
      console.log('❌ No authorization code received');
      return res.status(400).json({
        success: false,
        error: 'No authorization code received'
      });
    }
    
    console.log('✅ Authorization code received');
    
    // Exchange code for tokens
    const { google } = require('googleapis');
    const oauth2Client = new google.auth.OAuth2(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      'http://localhost:5001/api/oauth2/callback' // Use local redirect URI
    );
    
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    
    console.log('✅ OAuth tokens obtained successfully');
    console.log('Access token:', tokens.access_token ? 'Present' : 'Missing');
    console.log('Refresh token:', tokens.refresh_token ? 'Present' : 'Missing');
    
    // Store OAuth tokens for future use
    const meetLinkService = require('./utils/meetLinkService');
    await meetLinkService.storeOAuthTokens(tokens);
    
    // Test creating a Meet link with the OAuth token
    
    const testSessionData = {
      summary: 'Test OAuth Meet Link',
      description: 'Testing real Meet link creation with OAuth token',
      startDate: '2024-09-07',
      startTime: '20:00:00',
      endTime: '21:00:00'
    };
    
    console.log('🔄 Testing Meet link creation with OAuth token...');
    const result = await meetLinkService.createMeetLinkWithOAuth(tokens.access_token, testSessionData);
    
    res.json({
      success: true,
      message: 'OAuth authorization successful!',
      tokens: {
        access_token: tokens.access_token ? 'Present' : 'Missing',
        refresh_token: tokens.refresh_token ? 'Present' : 'Missing',
        expires_in: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : 'Unknown'
      },
      meetLinkTest: result,
      instructions: [
        '✅ OAuth authorization completed successfully',
        '✅ Access token obtained for Google Meet API',
        '✅ Meet link creation tested',
        '🎉 Real Google Meet links can now be created!'
      ]
    });
    
  } catch (error) {
    console.error('❌ OAuth callback error:', error);
    res.status(500).json({
      success: false,
      error: 'OAuth callback failed'
    });
  }
});







// Public read-only answers are cached briefly (utils/cache.js cachePublic); any successful
// write — booking, payment, admin/CMS edit — clears that cache so changes show at once.
const { cachePublic, clearPublicCacheOnWrite } = require('./utils/cache');
app.use('/api', clearPublicCacheOnWrite);

// The public therapist list, and one therapist by URL slug (listed or kept only so an old
// koott.in URL still opens): controllers/publicPsychologistsController.js.
// Long TTLs are safe: any successful write clears these (clearPublicCacheOnWrite). Only
// data that changes with the clock (next availability, free slots) keeps a short one.
const publicPsychologists = require('./controllers/publicPsychologistsController');
app.get('/api/public/psychologists', cachePublic(10 * 60 * 1000), publicPsychologists.list);
app.get('/api/public/psychologists/by-slug/:slug', cachePublic(10 * 60 * 1000), publicPsychologists.bySlug);

// Card order for the public therapist lists — therapist ids and their next free
// time only (group membership stays internal). ?list=booking applies the admin's
// group pattern (/book-malayali-psychologists); anything else = soonest availability.
app.get('/api/public/psychologists/order', cachePublic(60 * 1000), async (req, res) => {
  try {
    const list = req.query.list === 'booking' ? 'booking' : 'default';
    const result = await require('./utils/therapistListing').listingOrder(list);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ success: true, data: result });
  } catch (error) {
    console.error('Error ordering psychologists:', error);
    res.status(500).json({ success: false, message: 'Failed to order therapists' });
  }
});

// Public endpoint to get cache version (for cache invalidation)
app.get('/api/public/psychologists/cache-version', async (req, res) => {
  try {
    // Get the most recent update timestamp from psychologists table
    // Use supabaseAdmin to bypass RLS (public endpoint, backend handles auth logic)
    const { supabaseAdmin } = require('./config/supabase');
    const { data: latestPsychologist, error } = await supabaseAdmin
      .from('psychologists')
      .select('updated_at')
      .order('updated_at', { ascending: false })
      .limit(1)
      .single();

    if (error && error.code !== 'PGRST116') { // PGRST116 = no rows returned
      console.error('Error fetching cache version:', error);
    }

    const cacheVersion = latestPsychologist?.updated_at 
      ? new Date(latestPsychologist.updated_at).getTime()
      : Date.now();

    // Set cache headers (1 minute browser cache, 5 minutes CDN)
    res.set({
      'Cache-Control': 'public, max-age=60, s-maxage=300',
      'ETag': `"cache-version-${cacheVersion}"`
    });

    res.json({
      success: true,
      data: {
        cache_version: cacheVersion,
        timestamp: Date.now()
      }
    });
  } catch (error) {
    console.error('Error getting cache version:', error);
    res.json({
      success: true,
      data: {
        cache_version: Date.now(),
        timestamp: Date.now()
      }
    });
  }
});

// One therapist's full public profile, by id: controllers/publicPsychologistsController.js.
app.get('/api/public/psychologists/:psychologistId/details', cachePublic(10 * 60 * 1000), publicPsychologists.details);

// Public psychologist packages endpoint
app.get('/api/public/psychologists/:psychologistId/packages', cachePublic(10 * 60 * 1000), async (req, res) => {
  try {
    const { supabaseAdmin } = require('./config/supabase');
    const { psychologistId } = req.params;
    console.log(`📦 Getting packages for psychologist ${psychologistId}`);

    // Get packages for this psychologist
    // Use supabaseAdmin to bypass RLS (public endpoint, backend handles auth logic)
    const { data: packages, error: packagesError } = await supabaseAdmin
      .from('packages')
      .select('*')
      .eq('psychologist_id', psychologistId)
      .order('session_count', { ascending: true });

    if (packagesError) {
      console.error('Error fetching packages:', packagesError);
      return res.status(500).json({
        success: false,
        error: 'Failed to fetch packages'
      });
    }

    console.log(`✅ Found ${packages?.length || 0} packages for psychologist ${psychologistId}`);
    res.json({
      success: true,
      data: { packages: packages || [] }
    });

  } catch (error) {
    console.error('Error getting psychologist packages:', error);
    res.status(500).json({
      success: false,
      error: 'Internal server error while fetching packages'
    });
  }
});

// Debug endpoints - ONLY available in development mode
// SECURITY: These endpoints are disabled in production to prevent unauthorized access
if (env.NODE_ENV === 'development' && env.ENABLE_DEBUG_ROUTES) {
  // TEMPORARY: Check database contents (for debugging)
  app.get('/api/debug/users', async (req, res) => {
    try {
      const { supabaseAdmin } = require('./config/supabase');
      
      // Check users table
      const { data: users, error: usersError } = await supabaseAdmin
        .from('users')
        .select('*');
      
      // Check clients table
      const { data: clients, error: clientsError } = await supabaseAdmin
        .from('clients')
        .select('*');
      
      // Check psychologists table
      const { data: psychologists, error: psychologistsError } = await supabaseAdmin
        .from('psychologists')
        .select('*');

      res.json({
        success: true,
        data: {
          users: users || [],
          clients: clients || [],
          psychologists: psychologists || [],
          errors: {
            users: !!usersError, // which reads failed; the error text stays in the log
            clients: !!clientsError,
            psychologists: !!psychologistsError
          }
        }
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: publicMessage(error)
      });
    }
  });


  // TEMPORARY: Clear test data (for debugging)
  app.delete('/api/debug/clear-test-data', async (req, res) => {
  try {
    const { supabaseAdmin } = require('./config/supabase');
    
    // Clear test data from all tables
    const { error: usersError } = await supabaseAdmin
      .from('users')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000'); // Keep system IDs
    
    const { error: clientsError } = await supabaseAdmin
      .from('clients')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000');
    
    const { error: psychologistsError } = await supabaseAdmin
      .from('psychologists')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000');

    res.json({
      success: true,
      message: 'Test data cleared successfully',
      errors: {
        users: !!usersError, // which reads failed; the error text stays in the log
        clients: !!clientsError,
        psychologists: !!psychologistsError
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: publicMessage(error)
    });
  }
  });

  // TEMPORARY: Seed availability for testing
  app.post('/api/debug/seed-availability', async (req, res) => {
  try {
    const { supabaseAdmin } = require('./config/supabase');
    const { psychologist_id, date, time_slots } = req.body;

    if (!psychologist_id || !date || !Array.isArray(time_slots)) {
      return res.status(400).json({
        success: false,
        error: 'psychologist_id, date (YYYY-MM-DD), and time_slots (array like ["10:00 AM"]) are required'
      });
    }

    // Upsert availability
    const { data: existing } = await supabaseAdmin
      .from('availability')
      .select('*')
      .eq('psychologist_id', psychologist_id)
      .eq('date', date)
      .single();

    if (existing) {
      const { data, error } = await supabaseAdmin
        .from('availability')
        .update({ time_slots, is_available: true })
        .eq('id', existing.id)
        .select()
        .single();
      
      if (error) throw error;
      res.json({ success: true, data, message: 'Availability updated' });
    } else {
      const { data, error } = await supabaseAdmin
        .from('availability')
        .insert({ psychologist_id, date, time_slots, is_available: true })
        .select()
        .single();
      
      if (error) throw error;
      res.json({ success: true, data, message: 'Availability created' });
    }
  } catch (error) {
    console.error('Error seeding availability:', error);
    res.status(500).json({ success: false, error: publicMessage(error) });
  }
  });

  // TEMPORARY: Check sessions for a specific date and psychologist
  app.get('/api/debug/sessions/:psychologist_id/:date', async (req, res) => {
  try {
    const { supabaseAdmin } = require('./config/supabase');
    const { psychologist_id, date } = req.params;

    const { data: sessions, error } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('psychologist_id', psychologist_id)
      .eq('scheduled_date', date);

    if (error) {
      return res.status(500).json({
        success: false,
        error: publicMessage(error)
      });
    }

    res.json({
      success: true,
      data: {
        date,
        psychologist_id,
        sessions: sessions || []
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: publicMessage(error)
    });
  }
  });

  // TEMPORARY: Debug client sessions
  app.get('/api/debug/client-sessions/:clientId', async (req, res) => {
  try {
    const { supabaseAdmin } = require('./config/supabase');
    const { clientId } = req.params;

    console.log('🔍 Debug - Checking sessions for client:', clientId);

    // Get all sessions for this client
    const { data: sessions, error } = await supabaseAdmin
      .from('sessions')
      .select(`
        id,
        scheduled_date,
        scheduled_time,
        status,
        payment_id,
        payment:payments!sessions_payment_id_fkey(
          id,
          transaction_id,
          amount,
          status,
          completed_at
        )
      `)
      .eq('client_id', clientId)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(500).json({
        success: false,
        error: publicMessage(error)
      });
    }

    console.log('🔍 Debug - Found sessions:', sessions);

    res.json({
      success: true,
      data: {
        clientId,
        sessionsCount: sessions?.length || 0,
        sessions: sessions
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: publicMessage(error)
    });
  }
  });
} else {
  // In production, return 404 for debug endpoints
  app.use('/api/debug/{*splat}', (req, res) => {
    res.status(404).json({
      error: 'Not found',
      message: 'Debug endpoints are not available in production'
    });
  });
}

// Public endpoint to get psychologist availability (no authentication required)
// This is now handled by the availability routes with better Google Calendar integration

// Public image proxy (Supabase Storage) — must stay unauthenticated
const imageProxyRoutes = require('./routes/imageProxy');
app.use('/api/images', imageProxyRoutes);

// API routes
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/clients', clientRoutes);
app.use('/api/psychologists', psychologistRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/user-sessions', sessionRoutes);
// Staff dashboards: no password hash / OAuth token ever leaves in a response (utils/helpers).
['/api/admin', '/api/superadmin', '/api/finance', '/api/marketing', '/api/tasks', '/api/leads', '/api/people', '/api/teams',
  '/api/documents', '/api/safety', '/api/training', '/api/blog-calendar', '/api/careers/admin', '/api/refunds']
  .forEach((p) => app.use(p, require('./utils/helpers').stripSecretsFromResponses));
app.use('/api/admin/event-registrations', require('./middleware/auth').authenticateToken, require('./utils/staffRoles').allowRoles('marketing', 'operations'), eventRegistrationsAdminRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/superadmin', superadminRoutes);
// The tag vocabulary the booking filters are built from. Public: topics and
// languages, with nobody's data in it, needed before anyone signs in.
app.use('/api/tags', require('./routes/tags'));
app.use('/api/availability', availabilityRoutes);
app.use('/api/availability-controller', availabilityControllerRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/client-notifications', clientNotificationRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/email-verification', emailVerificationLimiter, emailVerificationRoutes);
// Booking flow: WhatsApp code for the client's mobile number
app.use('/api/phone-verification', require('./routes/phoneVerification'));
// Database hooks: the listing trigger (migration 0037) → refresh the cached home list
app.use('/api/internal', require('./routes/internal'));
app.use('/api', oauthRoutes);
app.use('/api/psychologists/google-calendar', googleCalendarRoutes);
app.use('/api/event-pages', eventPagesRoutes);
// Site-wide chrome held in the `cms` table (footer link columns, etc.)
app.use('/api/site-config', require('./routes/siteConfig'));
app.use('/api/pages', require('./routes/pages'));
app.use('/api/events', eventsRoutes);
app.use('/api/assessments', assessmentsRoutes);
app.use('/api/better-parenting', betterParentingRoutes);
app.use('/api/careers', careerRoutes);
app.use('/api/blogs', blogRoutes);
app.use('/api/counselling', counsellingRoutes);
app.use('/api/finance', financeRoutes);
// Therapist groups — read-only report for finance/admin (management is under /api/admin)
app.use('/api/therapist-groups', require('./routes/therapistGroups'));
app.use('/api/coupons', couponRoutes);
// First-party analytics (public, rate-limited) and the marketing dashboard API (marketing/admin roles)
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/marketing', require('./routes/marketing'));
// Staff dashboards (plans/Koott dashboards and tasks plan): tasks, leads, people, teams
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/leads', require('./routes/leads'));
app.use('/api/people', require('./routes/people').people);
app.use('/api/teams', require('./routes/people').teams);
app.use('/api/documents', require('./routes/hrExtras').documents);
app.use('/api/safety', require('./routes/hrExtras').safety);
app.use('/api/blog-calendar', require('./routes/blogCalendar'));
app.use('/api/training', require('./routes/training'));
app.use('/api/refunds', require('./routes/refunds'));

// 404 handler (no path: every request no route answered). AD-10 envelope; the method and
// path are not echoed back (story 13.3).
app.use((req, res) => {
  fail(res, 404, 'Route not found');
});

// Global error handler: one envelope, no exception text in the body (story 13.3, AD-10).
// The error itself is logged with the request id, and reported (ERROR_TRACKING=on).
app.use((err, req, res, next) => {
  const status = err && err.name === 'ValidationError' ? 400 : err && err.name === 'UnauthorizedError' ? 401 : 500;
  logger.error({ err, method: req.method, route: observability.routePattern(req), status }, 'Request failed');
  observability.captureException(err, { req, status });
  if (res.headersSent) return next(err);

  if (status === 400) return fail(res, 400, 'Please check your input', { error: 'Validation Error' });
  if (status === 401) return fail(res, 401, 'Invalid or expired token', { error: 'Unauthorized' });
  return fail(res, 500, 'Something went wrong');
});

// Last-resort guards: log and keep serving instead of crashing the whole API on one
// stray promise (e.g. a notification send nobody awaited). A genuinely broken process
// state (uncaught exception) still exits so the process manager restarts it cleanly.
// Both are logged and reported through utils/observability (ERROR_TRACKING=on).
process.on('unhandledRejection', observability.handleUnhandledRejection);
process.on('uncaughtException', (err) => observability.handleUncaughtException(err));

// Start server
app.listen(PORT, (err) => {
  // Express 5 hands a listen error (e.g. port in use) to this callback; Express 4 let it
  // crash the process. Rethrown, it still does (uncaughtException handler above exits).
  if (err) throw err;
console.log(`🚀 Koott Backend running on port ${PORT}`);
  console.log(`📊 Health check: http://localhost:${PORT}/health`);
  console.log(`🔐 Environment: ${env.NODE_ENV}`);

  // Auth env check (development): ensure backend uses same Supabase project as frontend
  if (env.NODE_ENV === 'development') {
    const supabaseUrl = env.SUPABASE_URL || '';
    const supabaseAnon = env.SUPABASE_ANON_KEY || '';
    if (supabaseUrl && supabaseAnon) {
      console.log('🔑 Auth Supabase URL (must match frontend NEXT_PUBLIC_SUPABASE_URL):', supabaseUrl);
    } else {
      console.warn('⚠️  Auth: Set SUPABASE_URL and SUPABASE_ANON_KEY in backend/.env to match frontend NEXT_PUBLIC_* (same Supabase project).');
    }
    // One-time Supabase connectivity check (surfaces real network error if fetch fails)
    (async () => {
      try {
        const { supabaseAdmin } = require('./config/supabase');
        const { error } = await supabaseAdmin.from('psychologists').select('id').limit(1).maybeSingle();
        if (error) {
          console.warn('⚠️  Supabase reachable but query error:', error.message, error.code || '');
        } else {
          console.log('✅ Supabase connectivity OK');
        }
      } catch (err) {
        const cause = err.cause || err;
        const code = cause.code || cause.errno || '';
        const message = cause.message || err.message;
        console.error('❌ Supabase connectivity failed:', message);
        if (code) console.error('   Error code:', code, '(ECONNREFUSED=connection refused, ETIMEDOUT=timeout, ENOTFOUND=DNS/URL not found)');
        if (cause.message && cause.message !== err.message) console.error('   Cause:', cause.message);
      }
    })();
  }

  // Start Google Calendar sync service
  calendarSyncService.start();
  
  // Jobs that message clients or change live sessions. A laptop in development shares the
  // live database, so there they are off (it once tried to WhatsApp a real client a
  // reminder). Anywhere else they run as before. LIVE_JOBS=on / off overrides.
  const liveJobs = env.LIVE_JOBS === true
    || (env.LIVE_JOBS !== false && env.NODE_ENV !== 'development');
  if (!liveJobs) console.log('⏸️  Live jobs off here (session reminders, booking recovery, missing-links crawler). Set LIVE_JOBS=on to run them.');

  // Start Session Reminder service (2-hour WhatsApp reminders)
  if (liveJobs) sessionReminderService.start();
  
  // Start Daily Availability service (adds next day at 12 AM)
  dailyAvailabilityService.start();
  
  // Start Daily Calendar Conflict Monitor service (checks for conflicts at 1 AM)
  dailyCalendarConflictAlert.start();

  // Start Daily Overbooking Crawler (05:30 IST; emails ops only if overbookings found)
  overbookingCrawlerService.start();


  // Start monthly finance snapshot service (persists previous month automatically)
  monthlyFinanceSnapshotService.start();
  
  // Start Recovery Job (recovers failed session creations, runs every 5 minutes)
  const { startRecoveryScheduler } = require('./jobs/recoveryJob');
  if (liveJobs) startRecoveryScheduler(5); // Run every 5 minutes
  
  // Start Security Logs Cleanup Job (deletes logs older than 1 week, runs weekly)
  const { startSecurityLogsCleanupScheduler } = require('./jobs/securityLogsCleanupJob');
  startSecurityLogsCleanupScheduler(7); // Run every 7 days (weekly)
  
  // Start Audit Logs Cleanup Job (deletes logs older than 1 week, runs weekly)
  const { startAuditLogsCleanupScheduler } = require('./jobs/auditLogsCleanupJob');
  startAuditLogsCleanupScheduler(7); // Run every 7 days (weekly)

  const { startDailyCrawlerScheduler } = require('./jobs/dailyCrawlerJob');
  if (liveJobs) startDailyCrawlerScheduler();

  // Automatic tasks (services/autoTasksService.js): leads, reschedules, renewals, availability…
  require('./services/autoTasksService').startAutoTasks();

  // Booking sweeper (services/sessionCreationService.js): finishes the Meet link /
  // email / WhatsApp of any website booking whose background work was lost (restart,
  // crash). Live server only by default: a laptop on the same database would otherwise
  // send messages for live bookings. BOOKING_SWEEPER=on / off overrides.
  const sweeperOn = env.BOOKING_SWEEPER === true
    || (env.NODE_ENV === 'production' && env.BOOKING_SWEEPER !== false);
  if (sweeperOn) {
    const { sweepUnfinishedBookings } = require('./services/sessionCreationService');
    const sweep = () => sweepUnfinishedBookings().catch((e) => console.warn('⚠️ Booking sweeper:', e?.message || e));
    setTimeout(sweep, 30 * 1000);
    setInterval(sweep, 2 * 60 * 1000);
    console.log('🧹 Booking sweeper on (every 2 minutes)');
  }

  // Analytics outbox: turns verified payments into funnel events (never on the booking path)
  require('./analytics/analyticsWorker').startAnalyticsWorker();
  
  // Start Slot Lock Cleanup Job (releases expired slots and cleans up abandoned payments, runs every 10 minutes)
  const { releaseExpiredSlots, cleanupAbandonedPendingPayments } = require('./services/slotLockService');
  setInterval(async () => {
    try {
      await releaseExpiredSlots();
      await cleanupAbandonedPendingPayments();
    } catch (error) {
      console.error('❌ Error in slot lock cleanup:', error);
    }
  }, 10 * 60 * 1000); // Every 10 minutes
  // Run immediately on startup
  releaseExpiredSlots().catch(err => {
    console.error('❌ Error in initial slot lock cleanup:', err);
  });
  cleanupAbandonedPendingPayments().catch(err => {
    console.error('❌ Error in initial abandoned payments cleanup:', err);
  });
});

module.exports = app;
