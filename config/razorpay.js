const env = require('../config/env');
const Razorpay = require('razorpay');
const crypto = require('crypto');

// Get frontend URL from environment variables
const getFrontendUrl = () => {
  // If RAZORPAY_SUCCESS_URL is explicitly set, extract base URL from it
  if (env.RAZORPAY_SUCCESS_URL) {
    try {
      const url = new URL(env.RAZORPAY_SUCCESS_URL);
      const baseUrl = `${url.protocol}//${url.host}`;
      console.log('🔧 Using RAZORPAY_SUCCESS_URL base:', baseUrl);
      return baseUrl;
    } catch (error) {
      console.warn('⚠️ Invalid RAZORPAY_SUCCESS_URL format, using default');
    }
  }
  
  // Prefer explicit full URL override (production-safe)
  if (env.FRONTEND_URL) {
    try {
      const url = new URL(env.FRONTEND_URL);
      const baseUrl = `${url.protocol}//${url.host}`;
      console.log('🔧 Using FRONTEND_URL:', baseUrl);
      return baseUrl;
    } catch (error) {
      console.warn('⚠️ Invalid FRONTEND_URL format, falling through');
    }
  }

  // FRONTEND_PORT localhost fallback only for non-production
  if (env.NODE_ENV !== 'production' && env.FRONTEND_PORT) {
    const frontendPort = env.FRONTEND_PORT;
    const baseUrl = `http://localhost:${frontendPort}`;
    console.log('🔧 Using FRONTEND_PORT from env:', frontendPort);
    return baseUrl;
  }

  if (env.NODE_ENV === 'development') {
    // Default to 3000 in development
    const frontendPort = '3000';
    console.log('🔧 Using default development port:', frontendPort);
    return `http://localhost:${frontendPort}`;
  }
  
  // Production URL from environment (no hardcoded fallback)
  const productionUrl = env.PRODUCTION_URL || env.NEXT_PUBLIC_PRODUCTION_URL;
  if (!productionUrl || typeof productionUrl !== 'string' || !productionUrl.startsWith('http')) {
    console.error('❌ PRODUCTION_URL or NEXT_PUBLIC_PRODUCTION_URL must be set to a valid URL in production.');
    throw new Error('Production URL not configured. Set PRODUCTION_URL or NEXT_PUBLIC_PRODUCTION_URL.');
  }
  console.log('🔧 Using production URL from env');
  return productionUrl.trim();
};

// Razorpay Configuration
const RAZORPAY_CONFIG = {
  // Test Environment (for development)
  test: {
    keyId: env.RAZORPAY_TEST_KEY_ID || '',
    keySecret: env.RAZORPAY_TEST_KEY_SECRET || '',
    // Razorpay Dashboard (test mode) → Webhooks → the secret typed there
    webhookSecret: env.RAZORPAY_TEST_WEBHOOK_SECRET || env.RAZORPAY_WEBHOOK_SECRET || '',
  },
  // Production Environment (for live payments)
  production: {
    keyId: env.RAZORPAY_PROD_KEY_ID,
    keySecret: env.RAZORPAY_PROD_KEY_SECRET,
    // Razorpay Dashboard (live mode) → Webhooks → the secret typed there
    webhookSecret: env.RAZORPAY_PROD_WEBHOOK_SECRET || env.RAZORPAY_WEBHOOK_SECRET || '',
  }
};

// The keys and the webhook secret in use, without the pages a client returns to: the jobs, refunds and
// questions to Razorpay need no page, and must not fail because no site address is set
const razorpayKeys = () => (env.RAZORPAY_USE_PRODUCTION ? RAZORPAY_CONFIG.production : RAZORPAY_CONFIG.test);

// Get current environment config. site: the request's address (utils/sites), where its payment
// returns to; none: the settings below, as with one address
const getRazorpayConfig = (site = null) => {
  // Read from environment variable (defaults to test mode for safety)
  // Set RAZORPAY_USE_PRODUCTION=true in .env to enable live payments
  const isProduction = env.RAZORPAY_USE_PRODUCTION;
  
  // Get fresh frontend URL each time (not cached)
  const frontendBaseUrl = site || getFrontendUrl();
  
  const config = {
    ...razorpayKeys(),
    successUrl: (!site && env.RAZORPAY_SUCCESS_URL) || `${frontendBaseUrl}/payment/success`,
    failureUrl: (!site && env.RAZORPAY_FAILURE_URL) || `${frontendBaseUrl}/payment/failure`
  };
  
  console.log('🔧 Razorpay Environment:', isProduction ? 'PRODUCTION (LIVE PAYMENTS)' : 'TEST MODE (SAFE FOR TESTING)');
  console.log('🔧 RAZORPAY_USE_PRODUCTION:', isProduction ? 'on' : 'off (TEST mode)');
  console.log('🔧 NODE_ENV:', env.NODE_ENV);
  console.log('🔧 FRONTEND_PORT:', env.FRONTEND_PORT || 'not set (using default 3000)');
  console.log('🔧 Frontend Base URL:', frontendBaseUrl);
  console.log('🔧 Using Test Credentials:', !isProduction);
  console.log('🔧 Success URL:', config.successUrl);
  console.log('🔧 Failure URL:', config.failureUrl);
  
  if (!isProduction) {
    console.log('✅ Using Razorpay TEST mode - payments will not be charged');
  } else {
    console.log('⚠️  Using Razorpay PRODUCTION mode - REAL MONEY will be charged!');
  }
  
  return config;
};

/** Razorpay's answer is not waited for longer than this. The browser's order waits as long (createPaymentOrder), some jobs less. */
const ANSWER_MS = 30 * 1000;

// Initialize Razorpay instance
const getRazorpayInstance = () => {
  const config = razorpayKeys();
  
  if (!config.keyId || !config.keySecret) {
    throw new Error('Razorpay credentials not configured. Please set RAZORPAY_TEST_KEY_ID and RAZORPAY_TEST_KEY_SECRET or RAZORPAY_PROD_KEY_ID and RAZORPAY_PROD_KEY_SECRET');
  }
  
  const razorpay = new Razorpay({
    key_id: config.keyId,
    key_secret: config.keySecret,
  });
  // The library sets no limit of its own. Cut off, a call fails without a statusCode: no answer, never a no
  // (utils/razorpayRefunds.js), so a refund or an order is looked up afterwards and not sent again.
  if (razorpay.api?.rq?.defaults) razorpay.api.rq.defaults.timeout = ANSWER_MS;
  return razorpay;
};

// The receipt on an order of koott-b, and of the old system, which makes it in the same way. The one
// Razorpay account is also used by the public Wix site and by payment links: their orders have another
// receipt or none. Any payment can have an order number, so that alone proves nothing.
// Until February 2026 the old system's receipts ended in up to nine letters and digits.
const OUR_RECEIPT = /^TXN_\d{13}_(?:[0-9a-f]{16}|[0-9a-z]{1,9})$/;

// Generate transaction ID (receipt ID for Razorpay)
const generateTransactionId = () => {
  // Use cryptographically secure randomness
  const randomBytes = crypto.randomBytes(8); // 8 bytes = 16 hex characters
  const randomHex = randomBytes.toString('hex');
  return 'TXN_' + Date.now() + '_' + randomHex;
};

// Verify Razorpay payment signature (constant-time comparison)
const verifyPaymentSignature = (orderId, paymentId, signature, secret) => {
  try {
    const payload = orderId + '|' + paymentId;
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(payload.toString())
      .digest('hex');
    const expectedBuf = Buffer.from(expectedSignature, 'hex');
    const incomingBuf = Buffer.from(signature, 'hex');
    if (expectedBuf.length !== incomingBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, incomingBuf);
  } catch (error) {
    console.error('❌ Error verifying payment signature:', error);
    return false;
  }
};

// Verify Razorpay webhook signature (constant-time comparison)
const verifyWebhookSignature = (webhookBody, signature, secret) => {
  try {
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(webhookBody)
      .digest('hex');
    const expectedBuf = Buffer.from(expectedSignature, 'hex');
    const incomingBuf = Buffer.from(signature, 'hex');
    if (expectedBuf.length !== incomingBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, incomingBuf);
  } catch (error) {
    console.error('❌ Error verifying webhook signature:', error);
    return false;
  }
};

module.exports = {
  razorpayKeys,
  getRazorpayConfig,
  getRazorpayInstance,
  generateTransactionId,
  OUR_RECEIPT,
  verifyPaymentSignature,
  verifyWebhookSignature
};

