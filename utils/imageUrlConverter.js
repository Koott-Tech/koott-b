const env = require('../config/env');
/**
 * Image URL Converter Utility
 * 
 * Converts existing Supabase direct URLs to proxy URLs and vice versa
 */

/**
 * Convert Supabase storage URL to proxy URL
 * @param {string} supabaseUrl - Direct Supabase storage URL
 * @param {string} frontendUrl - Frontend URL (default: FRONTEND_URL)
 * @returns {string|null} Proxy URL or null if invalid
 */
function convertToProxyUrl(supabaseUrl, frontendUrl = env.FRONTEND_URL) {
  if (!supabaseUrl || typeof supabaseUrl !== 'string') {
    return null;
  }

  // Check if it's already a proxy URL
  if (supabaseUrl.includes('/api/images/')) {
    return supabaseUrl; // Already a proxy URL
  }

  // Extract bucket and path from Supabase URL
  // Pattern: https://{project_id}.supabase.co/storage/v1/object/public/{bucket}/{path}
  const supabasePattern = /https:\/\/[^.]+\.supabase\.co\/storage\/v1\/object\/public\/([^\/]+)\/(.+)/;
  const match = supabaseUrl.match(supabasePattern);

  if (!match) {
    return null; // Not a valid Supabase storage URL
  }

  const bucket = match[1];
  const filePath = match[2];

  // Construct proxy URL
  return `${frontendUrl}/api/images/${bucket}/${filePath}`;
}

/**
 * Convert proxy URL back to Supabase direct URL (if needed)
 * @param {string} proxyUrl - Proxy URL
 * @param {string} supabaseUrl - Supabase project URL
 * @returns {string|null} Direct Supabase URL or null if invalid
 */
function convertToSupabaseUrl(proxyUrl, supabaseUrl) {
  if (!proxyUrl || typeof proxyUrl !== 'string') {
    return null;
  }
  
  // Validate supabaseUrl parameter
  if (!supabaseUrl || typeof supabaseUrl !== 'string') {
    return null;
  }

  // Check if it's already a Supabase URL
  if (proxyUrl.includes('.supabase.co/storage/')) {
    return proxyUrl; // Already a Supabase URL
  }

  // Extract bucket and path from proxy URL
  // Pattern: {domain}/api/images/{bucket}/{path}
  const proxyPattern = /\/api\/images\/([^\/]+)\/(.+)/;
  const match = proxyUrl.match(proxyPattern);

  if (!match) {
    return null; // Not a valid proxy URL
  }

  const bucket = match[1];
  const filePath = match[2];

  // Extract project ID from Supabase URL (safe now that supabaseUrl is validated)
  const projectId = supabaseUrl.match(/https:\/\/([^.]+)\.supabase\.co/)?.[1];
  if (!projectId) {
    return null;
  }

  // Construct Supabase URL
  return `https://${projectId}.supabase.co/storage/v1/object/public/${bucket}/${filePath}`;
}

/**
 * Convert image URL based on environment setting
 * Uses proxy if USE_IMAGE_PROXY is enabled, otherwise returns original
 * @param {string} imageUrl - Image URL (can be either format)
 * @param {string} frontendUrl - Frontend URL
 * @returns {string} Converted URL
 */
function convertImageUrl(imageUrl, frontendUrl = env.FRONTEND_URL) {
  // Validate and coerce input to string
  if (!imageUrl) return '';
  if (typeof imageUrl !== 'string') {
    const imageUrlString = String(imageUrl);
    if (!imageUrlString) return '';
    imageUrl = imageUrlString;
  }

  // If proxy is enabled, convert to proxy URL
  if (env.USE_IMAGE_PROXY) {
    const proxyUrl = convertToProxyUrl(imageUrl, frontendUrl);
    return proxyUrl || imageUrl; // Return original if conversion fails
  }

  // Otherwise return as-is (or convert to Supabase URL if it's a proxy URL)
  if (imageUrl.includes('/api/images/')) {
    const supabaseUrl = convertToSupabaseUrl(imageUrl, env.serviceAddresses().files.url);
    return supabaseUrl || imageUrl;
  }

  return imageUrl;
}

/**
 * The address on the site, `/api/images/<bucket>/<key>`, of a public file that a stored address names by
 * its file store: any Supabase project's public address, the configured storage's, or MEDIA_URL's
 * (story 8.3). An address on the site already stays. null for every other address.
 */
function sitePathOf(address) {
  if (typeof address !== 'string') return null;
  const storage = require('./storage');
  const { withoutEndSlashes } = require('./linearText');
  const text = address.trim();
  let rest = null;
  if (text.startsWith('/api/images/')) rest = text.slice('/api/images/'.length);
  else {
    const supabase = /^https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/public\//i.exec(text);
    const own = [];
    try { own.push(`${withoutEndSlashes(env.serviceAddresses().files.url.trim())}/storage/v1/object/public/`); } catch { /* not set */ }
    if (env.MEDIA_URL) own.push(`${withoutEndSlashes(env.MEDIA_URL.trim())}/`);
    const prefix = supabase ? supabase[0] : own.find((p) => text.startsWith(p));
    if (prefix) rest = text.slice(prefix.length);
  }
  if (!rest) return null;
  const [bucket, ...key] = rest.split(/[?#]/)[0].split('/');
  if (!storage.PUBLIC_PROXY_BUCKETS.includes(bucket)) return null;
  let plain;
  try { plain = decodeURIComponent(key.join('/')); } catch { return null; }
  const clean = storage.sanitizeFilePath(plain);
  return clean.valid ? storage.proxyPath(bucket, clean.normalizedPath.split('/').map(encodeURIComponent).join('/')) : null;
}

const STORED = /https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/public\/([a-z0-9-]+)\//gi;

/**
 * A text with every address of a stored file at a Supabase project's public door as our own: a public
 * file at /api/images, one of the private folders of GET /api/files there (it asks for the login). The
 * rows the old system wrote hold such addresses (story 8.3). A signed link, and any other folder, stays.
 */
function withOwnAddresses(text) {
  const { PUBLIC_PROXY_BUCKETS, FILE_ENDPOINT_BUCKETS } = require('./storage');
  return text.replace(STORED, (all, bucket) => (PUBLIC_PROXY_BUCKETS.includes(bucket) ? `/api/images/${bucket}/` : FILE_ENDPOINT_BUCKETS.includes(bucket) ? `/api/files/${bucket}/` : all));
}

/** Middleware: every JSON answer goes out like that, so the site shows such rows without Supabase. */
function answersWithOwnAddresses(req, res, next) {
  const send = res.send;
  res.send = function sendOwn(body) {
    return send.call(this, typeof body === 'string' && body.includes('.supabase.co/storage/v1/object/public/') ? withOwnAddresses(body) : body);
  };
  next();
}

/**
 * Extract file path from Supabase URL
 * Useful for getting just the path part for database storage
 * @param {string} supabaseUrl - Supabase storage URL
 * @returns {string|null} File path or null
 */
function extractFilePath(supabaseUrl) {
  if (typeof supabaseUrl !== 'string' || !supabaseUrl.trim()) return null;
  const pattern = /\/storage\/v1\/object\/public\/[^\/]+\/(.+)/;
  const match = supabaseUrl.match(pattern);
  return match ? match[1] : null;
}

/**
 * Extract bucket name from Supabase URL
 * @param {string} supabaseUrl - Supabase storage URL
 * @returns {string|null} Bucket name or null
 */
function extractBucketName(supabaseUrl) {
  if (typeof supabaseUrl !== 'string' || !supabaseUrl.trim()) return null;
  const pattern = /\/storage\/v1\/object\/public\/([^\/]+)\//;
  const match = supabaseUrl.match(pattern);
  return match ? match[1] : null;
}

module.exports = {
  convertToProxyUrl,
  convertToSupabaseUrl,
  convertImageUrl,
  sitePathOf,
  withOwnAddresses,
  answersWithOwnAddresses,
  extractFilePath,
  extractBucketName
};

