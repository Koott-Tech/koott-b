/**
 * Token Revocation Service
 * 
 * Manages revoked tokens to prevent their use even if they haven't expired.
 * Uses database for persistent storage (survives server restarts).
 * Falls back to in-memory cache if database is unavailable.
 */

const { globalCache } = require('./cache');
const { supabaseAdmin } = require('../config/supabase');
const crypto = require('crypto');
const logger = require('./logger');

// A "not revoked" answer is remembered this long, so the check doesn't cost a database
// round trip on every request. Revocations on this server apply at once (in-memory map /
// cache are checked first, and revoking clears these entries); another server instance
// picks one up within this window.
const CLEAR_CHECK_TTL_MS = 60 * 1000;

// A user's cutoff is asked for again after this long: a password change, a closed password or an
// offboarding in another process counts here within it (story 5.10).
const CUTOFF_CHECK_TTL_MS = 5 * 1000;

class TokenRevocationService {
  constructor() {
    this.revokedTokens = new Map(); // In-memory map for fast lookups (Map<tokenHash, revokedAt>)
    this.useDatabase = true; // Use database for persistence
    this.useCache = true; // Use cache as fallback/secondary storage
  }

  /**
   * Hash token for storage (don't store full token for security)
   * @param {string} token - JWT token
   * @returns {string} - SHA-256 hash of token
   */
  hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Revoke a token (add to blacklist)
   * @param {string} token - JWT token to revoke
   * @param {number} ttl - Time to live in milliseconds (default: token expiry time)
   * @param {string} userId - Optional user ID for tracking
   * @param {string} reason - Optional reason for revocation
   */
  async revokeToken(token, ttl = 30 * 24 * 60 * 60 * 1000, userId = null, reason = 'logout') {
    try {
      if (!token || typeof token !== 'string' || token.length === 0) {
        return { success: false, error: 'Invalid token' };
      }

      const tokenHash = this.hashToken(token);
      const expiresAt = new Date(Date.now() + ttl).toISOString();

      // Add to in-memory map for fast lookups (store hash, not raw token)
      this.revokedTokens.set(tokenHash, Date.now());
      globalCache.delete(`token_ok:${tokenHash}`);

      // Store in cache as backup
      if (this.useCache) {
        const cacheKey = `revoked_token:${tokenHash}`;
        globalCache.set(cacheKey, true, ttl);
      }

      // Store in database for persistence (survives restarts)
      if (this.useDatabase) {
        try {
          const { error: dbError } = await supabaseAdmin
            .from('revoked_tokens')
            .insert({
              token_hash: tokenHash,
              user_id: userId,
              expires_at: expiresAt,
              reason: reason
            });

          if (dbError) {
            // If table doesn't exist, log warning but continue
            if (dbError.code === '42P01') { // Table doesn't exist
              console.warn('⚠️ revoked_tokens table not found. Run migration: create_revoked_tokens_table.sql');
            } else {
              console.error('❌ Error storing revoked token in database:', dbError);
            }
          }
        } catch (dbError) {
          console.error('❌ Database error revoking token:', dbError);
          // Continue with in-memory/cache revocation
        }
      }

      // Log token hash instead of substring to avoid leaking JWT header/payload
      console.log('🔒 Token revoked:', tokenHash.substring(0, 12) + '...');
      return { success: true };
    } catch (error) {
      console.error('❌ Error revoking token:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Check if a token is revoked
   * @param {string} token - JWT token to check
   * @returns {Promise<boolean>} - True if token is revoked
   */
  async isTokenRevoked(token) {
    try {
      if (!token || typeof token !== 'string' || token.length === 0) {
        return false;
      }

      const tokenHash = this.hashToken(token);

      // Check in-memory map first (fastest) - using hash
      if (this.revokedTokens.has(tokenHash)) {
        return true;
      }

      // Check cache
      if (this.useCache) {
        const cacheKey = `revoked_token:${tokenHash}`;
        const isRevoked = globalCache.get(cacheKey);
        if (isRevoked) {
          // Add back to in-memory map for faster future lookups (using hash)
          this.revokedTokens.set(tokenHash, Date.now());
          return true;
        }
      }

      // Checked (and clear) within the last minute
      if (globalCache.get(`token_ok:${tokenHash}`)) {
        return false;
      }

      // Check database (persistent storage)
      if (this.useDatabase) {
        try {
          const { data, error } = await supabaseAdmin
            .from('revoked_tokens')
            .select('id, expires_at')
            .eq('token_hash', tokenHash)
            .gt('expires_at', new Date().toISOString()) // Only non-expired
            .limit(1)
            .maybeSingle();

          if (error) {
            // If table doesn't exist, fall back to cache/memory
            if (error.code === '42P01') { // Table doesn't exist
              console.warn('⚠️ revoked_tokens table not found. Using cache/memory only.');
              return false;
            }
            
            // Check if it's a timeout/connection/network error (Cloudflare 522, fetch failed, etc.)
            const errorMessage = error.message || '';
            const isTimeoutError = errorMessage.includes('522') ||
                                  errorMessage.includes('fetch failed') ||
                                  errorMessage.includes('TypeError: fetch failed') ||
                                  errorMessage.includes('Connection timed out') ||
                                  errorMessage.includes('timeout') ||
                                  errorMessage.includes('ETIMEDOUT') ||
                                  errorMessage.includes('ECONNREFUSED') ||
                                  errorMessage.includes('ENOTFOUND') ||
                                  errorMessage.includes('<!DOCTYPE html>'); // HTML error page (Cloudflare)
            
            if (isTimeoutError) {
              // Network/unreachable - fail-open (allow token). One-line warning to avoid log spam.
              console.warn('⚠️ Supabase unreachable when checking token revocation (allowing token). Check SUPABASE_URL and network.');
              return false; // Fail-open: Allow token if database check fails due to network
            }
            
            // For other database errors, log cleanly and fail-open (consistent with try-path)
            console.error('❌ Database error checking token revocation (allowing token):', {
              message: error.message?.substring(0, 200) || 'Unknown error',
              code: error.code,
              details: error.details,
              hint: error.hint
            });
            // Fail-open: Allow token if database check fails (cache/memory still provides protection)
            return false;
          }

          if (data) {
            // Token is revoked, add to in-memory map and cache (using hash)
            this.revokedTokens.set(tokenHash, Date.now());
            if (this.useCache) {
              const expiresAt = new Date(data.expires_at).getTime();
              const ttl = expiresAt - Date.now();
              if (ttl > 0) {
                globalCache.set(`revoked_token:${tokenHash}`, true, ttl);
              }
            }
            return true;
          }
          globalCache.set(`token_ok:${tokenHash}`, true, CLEAR_CHECK_TTL_MS);
        } catch (dbError) {
          // Check if it's a timeout/connection/network error (including fetch failed = Supabase unreachable)
          const errorMessage = dbError.message || String(dbError);
          const isNetworkError = errorMessage.includes('522') ||
                                errorMessage.includes('fetch failed') ||
                                errorMessage.includes('TypeError: fetch failed') ||
                                errorMessage.includes('Connection timed out') ||
                                errorMessage.includes('timeout') ||
                                errorMessage.includes('ETIMEDOUT') ||
                                errorMessage.includes('ECONNREFUSED') ||
                                errorMessage.includes('ENOTFOUND') ||
                                errorMessage.includes('<!DOCTYPE html>');

          if (isNetworkError) {
            // Network error - fail-open (allow token). Log once at debug level to avoid spam.
            console.warn('⚠️ Supabase unreachable when checking token revocation (allowing token). Check SUPABASE_URL and network.');
            return false;
          } else {
            console.error('❌ Database error checking token revocation (allowing token):', 
              errorMessage.substring(0, 200) + (errorMessage.length > 200 ? '...' : ''));
            return false;
          }
        }
      }

      return false;
    } catch (error) {
      console.error('❌ Error checking token revocation:', error);
      return false; // Fail-open: allow token if check fails
    }
  }

  /**
   * End every session of a user issued before now (password change or reset, logout
   * everywhere, deactivation, offboarding; story 10.2). A revoked_users row is a cutoff: a
   * session whose issue time (`iat_ms`, else `iat`) is at or before the row's created_at gets
   * 401; one issued after it (the new cookie of the browser that changed the password, a later
   * login) signs in. A switched-off login is refused at login and in middleware/auth.js
   * (is_active), so deactivation still locks the account. Kept `ttl` (the longest session's
   * life, 30 days): after that every earlier session has expired anyway.
   * On this server it applies at once: the cutoff is cached and the "clear" answer and the
   * signed-in user (middleware/auth.js) are forgotten.
   * @returns {Promise<{success: boolean, cutoffMs?: number}>}
   */
  async revokeUserTokens(userId, reason = 'deactivation', ttl = 30 * 24 * 60 * 60 * 1000) {
    try {
      if (!userId) {
        return { success: false, error: 'User ID required' };
      }

      const cutoffMs = Date.now();
      this.noteCutoff([userId], cutoffMs, ttl);

      if (this.useDatabase) {
        try {
          // revoked_users has no unique key on user_id (0001_initial_schema), so an upsert
          // with onConflict fails (42P10). The new row first, then the older ones go: there is
          // no moment without a cutoff, and none is lost when the write fails.
          const createdAt = new Date(cutoffMs).toISOString();
          const { error: dbError } = await supabaseAdmin
            .from('revoked_users')
            .insert({ user_id: userId, expires_at: new Date(cutoffMs + ttl).toISOString(), reason, created_at: createdAt });

          if (dbError) {
            logger.error({ event: 'auth.revoke-user.store-failed', code: dbError.code }, 'User sessions revoked on this server only: the revoked_users row was not written');
          } else {
            await supabaseAdmin.from('revoked_users').delete().eq('user_id', userId).lt('created_at', createdAt);
          }
        } catch (dbError) {
          logger.error({ event: 'auth.revoke-user.store-failed', err: dbError }, 'User sessions revoked on this server only: the revoked_users row was not written');
        }
      }

      logger.info({ event: 'auth.revoke-user', userId, reason }, 'Sessions issued before now revoked for a user');
      return { success: true, cutoffMs };
    } catch (error) {
      logger.error({ event: 'auth.revoke-user.failed', err: error }, 'Revoking user sessions failed');
      return { success: false, error: 'Revoking sessions failed' };
    }
  }

  /** A cutoff that is, or is being, stored: this server follows it at once. */
  noteCutoff(userIds, cutoffMs, ttl = 30 * 24 * 60 * 60 * 1000) {
    userIds.forEach((userId) => {
      if (this.useCache) globalCache.set(`revoked_user:${userId}`, cutoffMs, ttl);
      // Forget the remembered "clear" answer and the signed-in user (middleware/auth.js)
      globalCache.delete(`user_ok:${userId}`);
      globalCache.delete(`auth_user:${userId}`);
    });
  }

  /**
   * The user's session cutoff in ms (sessions issued at or before it are revoked), or null when
   * there is none. The one this server knows is kept, and the database is asked again for a later
   * one every CUTOFF_CHECK_TTL_MS. A database or network error reads as none but the known one
   * (fail-open, as before).
   */
  async userCutoff(userId) {
    if (!userId) return null;
    const cached = this.useCache ? globalCache.get(`revoked_user:${userId}`) : null;
    if (cached === true) return Infinity;
    const known = typeof cached === 'number' ? cached : null;
    // Asked within the last seconds
    if (globalCache.get(`user_ok:${userId}`)) return known;
    if (!this.useDatabase) return known;
    try {
      const { data, error } = await supabaseAdmin
        .from('revoked_users')
        .select('id, expires_at, created_at')
        .eq('user_id', userId)
        .gt('expires_at', new Date().toISOString()) // Only non-expired
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        logger.warn({ event: 'auth.revoke-user.check-failed', code: error.code }, 'User revocation not checked (allowing request)');
        return known;
      }
      globalCache.set(`user_ok:${userId}`, true, CUTOFF_CHECK_TTL_MS);
      if (!data) return known;
      const parsed = Date.parse(data.created_at);
      const cutoffMs = Math.max(Number.isFinite(parsed) ? parsed : Infinity, known || 0);
      const ttl = new Date(data.expires_at).getTime() - Date.now();
      if (this.useCache && ttl > 0) globalCache.set(`revoked_user:${userId}`, cutoffMs, ttl);
      return cutoffMs;
    } catch (dbError) {
      logger.warn({ event: 'auth.revoke-user.check-failed', err: dbError }, 'User revocation not checked (allowing request)');
      return known;
    }
  }

  /**
   * Is this user's session revoked? `issuedAtMs` is the session's issue time; a session
   * issued at or before the user's cutoff is. Without it (a caller with no session in hand), any
   * live cutoff counts as revoked, as before.
   * @returns {Promise<boolean>}
   */
  async isUserRevoked(userId, issuedAtMs = null) {
    try {
      const cutoffMs = await this.userCutoff(userId);
      if (cutoffMs === null) return false;
      if (!Number.isFinite(issuedAtMs)) return true;
      return issuedAtMs <= cutoffMs;
    } catch (error) {
      logger.warn({ event: 'auth.revoke-user.check-failed', err: error }, 'User revocation not checked (allowing request)');
      return false; // Fail-open: Allow request if check fails
    }
  }

  /**
   * Cleanup old revoked tokens from memory (periodic cleanup)
   */
  cleanup() {
    // In-memory map will grow, but tokens are short-lived
    // For production, consider using Redis with TTL
    // Use timestamp-based LRU cleanup to prevent memory bloat
    if (this.revokedTokens.size > 10000) {
      console.log('🧹 Cleaning up revoked tokens map (size:', this.revokedTokens.size, ')');
      // Sort by revokedAt timestamp and keep only most recent 5000 entries
      const entriesArray = Array.from(this.revokedTokens.entries())
        .sort((a, b) => b[1] - a[1]) // Sort by revokedAt descending (newest first)
        .slice(0, 5000); // Keep top 5000
      
      // In-place pruning: delete old entries instead of reassigning Map
      const keysToKeep = new Set(entriesArray.map(([key]) => key));
      for (const key of this.revokedTokens.keys()) {
        if (!keysToKeep.has(key)) {
          this.revokedTokens.delete(key);
        }
      }
    }
  }
}

// Singleton instance
const tokenRevocationService = new TokenRevocationService();

// Periodic cleanup (every hour)
setInterval(() => {
  tokenRevocationService.cleanup();
}, 60 * 60 * 1000).unref();

tokenRevocationService.CUTOFF_CHECK_TTL_MS = CUTOFF_CHECK_TTL_MS;
module.exports = tokenRevocationService;

