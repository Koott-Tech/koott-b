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
// their own fake settings (support/serverApp.cjs) and skip the check: `jest` is something Jest
// hands to every file it loads, so no setting can have a container skip it.
const underJest = typeof jest !== 'undefined';
if (!underJest) {
  const problems = env.check();
  if (problems.length) {
    logger.cannotStart({ settings: problems.map((p) => p.name) }, env.describe(problems));
    process.exit(1);
  }
  logger.installConsoleBridge();
}
// SIGTERM / SIGINT: stop taking requests, finish the ones in flight, exit 0 within 25 seconds
// (utils/shutdown.js). Here, before the routes load, so a stop during start is not missed.
const shutdown = require('./utils/shutdown').createShutdown();
if (!underJest) shutdown.onSignals();
const { fail, envelopeMiddleware } = require('./utils/envelope');
// Errors reach the tracker (CloudWatch, through stdout) only through this wrapper (AD-21).
const observability = require('./utils/observability');

const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { 
  createRateLimiters, 
  memoryMonitor, 
  requestValidator 
} = require('./middleware/security');
const { requestSizeLimiter, readBody, answeredTooLarge } = require('./middleware/bodyLimits');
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
// Stored addresses of files at Supabase go out as addresses of our own (story 8.3)
app.use(require('./utils/imageUrlConverter').answersWithOwnAddresses);
// With SITE_ADDRESSES: which address the request belongs to, or its refusal, before CORS, cookies
// and bodies (utils/sites.js, parallel AWS story 8.1). Without it nothing happens here.
const { ownPairsOnly, allowedOrigins } = require('./utils/sites');
app.use(ownPairsOnly);

// CORS: Handle preflight OPTIONS first so response always has Access-Control-* headers
// (Other middleware may return errors without CORS headers, causing "No 'Access-Control-Allow-Origin'" in browser)
// Use same ALLOWED_ORIGINS as CSRF middleware: set in production (e.g. Render) as comma-separated list
const ALLOWED_HEADERS = [
  'Content-Type', 'Authorization', 'X-Requested-With', 'Origin', 'Accept',
  'x-posthog-distinct-id', 'x-posthog-session-id', 'x-posthog-token', 'x-posthog-window-id',
  'X-PostHog-Distinct-Id', 'X-PostHog-Session-Id', 'X-PostHog-Token', 'X-PostHog-Window-Id'
];

app.use((req, res, next) => {
  const origin = req.headers.origin;
  // Credentials (the session cookie) only for a listed origin (story 10.2, AD-12): an
  // unlisted one gets neither Allow-Origin nor Allow-Credentials.
  res.setHeader('Vary', 'Origin');
  if (allowedOrigins(req).includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS.join(', '));
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// A write carrying the session cookie must come from a listed origin (middleware/csrf.js).
app.use(validateCSRF.requireListedOriginForSessionCookie);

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
  if (shutdown.stopping()) {
    res.setHeader('Connection', 'close');
  } else {
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Keep-Alive', 'timeout=5, max=1000');
  }
  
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

// Health check endpoints (before other middleware for fast response). No database call.
// `commit`: the first 7 characters of GIT_COMMIT (set by the build, E17), or 'unknown'.
const deployedCommit = () => (env.GIT_COMMIT ? String(env.GIT_COMMIT).trim().slice(0, 7) : 'unknown');

app.get('/health', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    timestamp: Date.now(),
    region: env.REGION || 'unknown',
    uptime: process.uptime(),
    commit: deployedCommit()
  });
});

app.get('/api/health', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    timestamp: Date.now(),
    service: 'api',
    commit: deployedCommit()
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

// While the bookings door is shut (the switch, story 2.3): reading works, every change is refused, in
// this one place, before any route. New routes need nothing (utils/switchDoors.js).
const doors = require('./utils/switchDoors');
if (!underJest) doors.start();
shutdown.atEnd(doors.gone);
app.use(doors.guard);

// The three public assessments (story 5.1): health data, with a body limit of its own, so it goes
// before the app's own parser.
app.use('/api/assessment-reports', require('./routes/assessmentReports'));

// Body parsing: each route's limit, and Razorpay's notices with their exact bytes (story 5.9).
app.use(readBody);

// Security status endpoint removed - security page removed from admin dashboard


// The company Google account connect flow is routes/oauth.js (GET /api/oauth2/url, admins
// only, and /api/oauth2/callback with a signed state); the test-Meet-link callback that was
// here is gone (story 10.1, SB-08).







// Public read-only answers are cached briefly (utils/cache.js cachePublic); any successful
// write — booking, payment, admin/CMS edit — clears that cache so changes show at once.
const { cachePublic, clearPublicCacheOnWrite } = require('./utils/cache');
app.use('/api', clearPublicCacheOnWrite);

// The public therapist list, and one therapist by URL slug (listed or kept only so an old
// koott.in URL still opens): controllers/publicPsychologistsController.js.
// Long TTLs are safe: any successful write clears these (clearPublicCacheOnWrite). Only
// data that changes with the clock (next availability, free slots) keeps a short one.
const publicPsychologists = require('./controllers/publicPsychologistsController');
// A therapist who is not shown on koott.in is answered as unknown (utils/shownOnSite.js).
const { hiddenAsUnknown } = require('./utils/shownOnSite');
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

// The curated reviews (story 3.13, requirement 6; H3): initials only, active ones by order, at
// most 20. Staff edit them on /api/admin/reviews (admins and marketing); any write clears this.
app.get('/api/public/reviews', cachePublic(10 * 60 * 1000), require('./controllers/curatedReviewsController').publicList);

// The GST line the booking's Review step shows, the same the order charges (story 3.14,
// requirement 5; B2): { mode: 'off' | 'included' | 'added', ratePercent } from GST_MODE /
// GST_RATE_PERCENT (utils/tax.js; ratePercent 0 when off). Settings change only with a restart.
app.get('/api/public/tax', cachePublic(10 * 60 * 1000), (req, res) => res.json({ success: true, data: require('./utils/tax').publicTax() }));

// Home's Our Services "From ₹X" (18 Dec design update D0.2; H5): the lowest listed-therapist
// price per service, { currency, prices: { individual, couple, psychiatry, child, sexual,
// parenting, elderly, assessment } } (null = none): controllers/publicServicePricesController.js.
app.get('/api/public/services/prices', cachePublic(10 * 60 * 1000), require('./controllers/publicServicePricesController').prices);

// One therapist's full public profile, by id: controllers/publicPsychologistsController.js.
app.get('/api/public/psychologists/:psychologistId/details', hiddenAsUnknown('psychologistId'), cachePublic(10 * 60 * 1000), publicPsychologists.details);

// Public psychologist packages endpoint
app.get('/api/public/psychologists/:psychologistId/packages', hiddenAsUnknown('psychologistId'), cachePublic(10 * 60 * 1000), async (req, res) => {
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
      // Each package with validity_days (integer or null; story 3.14).
      data: { packages: (packages || []).map(require('./utils/packageValidity').withValidityDays) }
    });

  } catch (error) {
    console.error('Error getting psychologist packages:', error);
    res.status(500).json({
      success: false,
      error: 'Internal server error while fetching packages'
    });
  }
});

// The debug routes (user dump, clear-test-data, seed-availability…) are deleted (story 13.4a,
// SB-20): /api/debug/* answers the catch-all 404 like any unknown path.

// Public endpoint to get psychologist availability (no authentication required)
// This is now handled by the availability routes with better Google Calendar integration

// Public image proxy (Supabase Storage) — must stay unauthenticated
const imageProxyRoutes = require('./routes/imageProxy');
app.use('/api/images', imageProxyRoutes);
// Private files (session attachments, payment proofs): login-checked, logged, 5-minute signed links (story 11.2; AD-17)
app.use('/api/files', require('./routes/files'));

// Password reset: 3 per hour per address and IP, every request counted (forgot-password always
// answers 200); each route its own count (story 12.2, requirement 4; SB-18). With the link of an
// email: 10 per hour per link, and 100 per IP over all links (story 5.10).
const security = require('./middleware/security');
app.post('/api/auth/forgot-password', passwordResetLimiter);
app.post('/api/auth/reset-password', security.createResetLinkAddressLimiter(), security.createResetLinkLimiter(), security.createPasswordResetLimiter());
// Google sign-in without Supabase: counts of its own per address (parallel AWS story 4.1).
const googleLimiters = security.createGoogleLimiters();
app.post('/api/auth/google/start', googleLimiters.start);
app.post('/api/auth/google-login', googleLimiters.exchange);
// Uploads: 10 failed uploads per hour per IP (successes do not count: staff upload many
// files from one office). Every route that takes a file (story 12.2, requirement 4).
const UPLOAD_PATHS = [
  '/api/admin/upload/image', '/api/admin/upload/document', '/api/admin/upload/audio',
  '/api/blogs/admin/upload-image', '/api/blogs/admin/upload-multiple-images',
  '/api/assessments/admin/upload-image', '/api/counselling/admin/upload-image',
  '/api/psychologists/upload/file', '/api/tasks/:id/attachments', '/api/documents',
];
app.post(UPLOAD_PATHS, uploadLimiter);

// API routes
// Routers that clients share with others, or that answer before a sign-in: who asks decides what a
// session shows (story 5.2; utils/privateNotes). A new one goes in this list.
['/api/auth', '/api/phone-verification', '/api/email-verification', '/api/payment', '/api/messages', '/api/notifications', '/api/client-notifications',
  '/api/availability', '/api/availability-controller', '/api/assessments']
  .forEach((p) => app.use(p, require('./utils/privateNotes').answersByReader()));
app.use('/api/auth', authLimiter, authRoutes);
// A client's own answers: no therapist's private notes, no part of the report and no answer of a
// completion; booking notes on open sessions and the client's own client_note kept (stories 11.1
// and 5.2; utils/privateNotes). A new client router goes in this list.
['/api/clients'].forEach((p) => app.use(p, require('./utils/privateNotes').answersWithoutPrivateNotes({ client: true })));
app.use('/api/clients', clientRoutes);
// The therapist's own routes: no password hash or Google token in any answer (story 11.1,
// requirement 5; SB-15; utils/helpers), and sessions carry has_private_notes instead of the
// private notes, which leave only through GET /sessions/:id/private-notes after the unlock
// (requirement 6; SB-16; utils/privateNotes, utils/notesUnlock).
app.use('/api/psychologists', require('./utils/helpers').stripSecretsFromResponses,
  require('./utils/privateNotes').answersWithoutPrivateNotes({ flag: true }));
app.use('/api/psychologists', psychologistRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/user-sessions', sessionRoutes);
// Staff dashboards: no password hash / OAuth token ever leaves in a response (utils/helpers),
// no answer carries a therapist's private notes, and finance's carry no clinical field
// (story 11.1, requirement 3; SB-05; utils/privateNotes).
['/api/admin', '/api/superadmin', '/api/finance', '/api/marketing', '/api/tasks', '/api/leads', '/api/people', '/api/teams',
  '/api/documents', '/api/safety', '/api/training', '/api/blog-calendar', '/api/careers/admin', '/api/refunds']
  .forEach((p) => app.use(p, require('./utils/helpers').stripSecretsFromResponses,
    require('./utils/privateNotes').answersWithoutPrivateNotes({ staff: true, finance: p === '/api/finance' })));
app.use('/api/admin/event-registrations', require('./middleware/auth').authenticateToken, require('./utils/staffRoles').allowRoles('marketing', 'operations'), eventRegistrationsAdminRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/superadmin', superadminRoutes);
// The tag vocabulary the booking filters are built from. Public: topics and
// languages, with nobody's data in it, needed before anyone signs in.
app.use('/api/tags', require('./routes/tags'));
// The plans on sale (story 8.1): public, `buyable` decided by koott-b; staff edit them under /api/admin/plans.
app.use('/api/plans', require('./routes/plans'));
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
app.use('/api/newsletter', require('./routes/newsletter')); // the blog's sign-up (story 11.2; SF-10)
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
  if (answeredTooLarge(err, res)) return undefined;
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
shutdown.watch(app.listen(PORT, (err) => {
  // Express 5 hands a listen error (e.g. port in use) to this callback; Express 4 let it
  // crash the process. Rethrown, it still does (uncaughtException handler above exits).
  if (err) throw err;
console.log(`🚀 Koott Backend running on port ${PORT}`);
  console.log(`📊 Health check: http://localhost:${PORT}/health`);
  console.log(`🔐 Environment: ${env.NODE_ENV}`);

  require('./utils/mailServer').warnIfUnverified();

  // Assessment reports that no one would get (story 5.1).
  require('./services/assessmentReportService').reportSetup();
  // Sign-in without its migration, or without the rules on the demo (story 5.10).
  require('./services/accountPasswords').reportSetup();
  // Without the site's secret its server counts as one visitor (utils/clientIp.js).
  require('./utils/clientIp').reportSetup();

  // Auth env check (development): ensure backend uses same Supabase project as frontend
  if (env.NODE_ENV === 'development') {
    const { url: supabaseUrl, key: supabaseAnon } = env.serviceAddresses().auth;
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

  // No job runs or is scheduled here (story 13.4b; AD-19): every scheduled job is listed in
  // jobs/registry.js and runs in its own process, `node worker.js`. An API deployed without
  // the worker runs no jobs. The in-memory sweeps (token revocation cache, bot detector,
  // security monitor metrics, security alert list) only tidy this process and stay here.
}));

module.exports = app;
