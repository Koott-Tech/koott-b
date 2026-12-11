const env = require('../config/env');
const jwt = require('jsonwebtoken');
const supabase = require('../config/supabase');
const supabaseAdmin = require('../config/supabase').supabaseAdmin;
const tokenRevocationService = require('../utils/tokenRevocation');
const { globalCache } = require('../utils/cache');
const { noteActivity } = require('../utils/lastActive');
const { setUser } = require('../utils/observability');
const logger = require('../utils/logger');

// The signed-in user behind a backend JWT, remembered briefly. Resolving it was a chain
// of sequential queries on every request (~2 s from far-off regions). revokeUserTokens
// clears the entry; other changes (e.g. is_active) are picked up within this window.
const AUTH_USER_TTL_MS = 60 * 1000;

/**
 * The columns each per-request sign-in lookup reads (story 13.4c; production fix 5637cd9,
 * egress half). They ran select('*') on every signed-in request, which read a therapist's
 * Google tokens (google_calendar_credentials) and password hashes each time.
 *
 *   psychologists  req.user is built from id, email, created_at, updated_at; is_active is
 *                  checked. Nothing else is read.
 *   users, clients req.user carries the whole row (staff: the users row; a client: users +
 *                  clients), and handlers read many fields off it, so every column is listed:
 *                  req.user stays exactly what it was. A column added to either table is
 *                  added here when a handler needs it on req.user.
 *
 * A listed column that some database lacks makes PostgREST refuse the whole query (42703),
 * which would sign everyone out. So that table falls back to select('*') for the rest of the
 * process, with one warning, as production does.
 */
const AUTH_COLUMNS = Object.freeze({
  psychologists: 'id, email, is_active, created_at, updated_at',
  users: 'id, email, password_hash, name, role, phone_number, profile_picture_url, google_id, is_active, created_at, updated_at, last_active_at',
  clients: 'id, user_id, first_name, last_name, email, phone_number, child_name, child_age, client_message, google_id, terms_accepted, therapy_agreement_accepted, created_at, updated_at, time_zone, phone_verified_at, age, emergency_contact, gender, year_of_birth, preferred_language, reminder_whatsapp, reminder_email',
});
const fellBack = new Set();

const isUnknownColumn = (error) =>
  !!error && (error.code === '42703' || /column .* does not exist/i.test(String(error.message || '')));

/** One sign-in lookup: build(columns) runs the query; retried once with '*' on a missing column. */
async function authLookup(table, build) {
  if (fellBack.has(table)) return build('*');
  const result = await build(AUTH_COLUMNS[table]);
  if (!isUnknownColumn(result && result.error)) return result;
  fellBack.add(table);
  logger.warn(
    { event: 'auth.lookup-fallback', table, code: result.error.code },
    `Sign-in lookup on ${table}: a listed column is missing here (${result.error.message}); reading select('*') for this process`,
  );
  return build('*');
}

// Verify JWT token (handles both backend JWT and Supabase JWT)
const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

    // Check if token is revoked
    if (token) {
      try {
        const isRevoked = await tokenRevocationService.isTokenRevoked(token);
        if (isRevoked) {
          return res.status(401).json({
            error: 'Access denied',
            message: 'Token has been revoked'
          });
        }
      } catch (revocationError) {
        // Log error and apply fail-closed policy (consistent with user revocation check)
        // This ensures security consistency - both checks fail closed
        console.error('❌ Error checking token revocation:', revocationError);
        return res.status(500).json({
          error: 'Internal error',
          message: 'Unable to verify token status'
        });
      }
    }

    // Only log auth debug in development mode
    if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
      console.log('🔍 Auth Middleware Debug:', {
        method: req.method,
        url: req.url,
        hasAuthHeader: !!authHeader,
        tokenPreview: token ? token.substring(0, 20) + '...' : 'none',
        origin: req.headers.origin
      });
    }

    if (!token) {
      if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
        console.log('🔍 No token provided');
      }
      return res.status(401).json({
        error: 'Access denied',
        message: 'No token provided'
      });
    }

    // Only log token details in development with debug flag
    if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
      console.log('JWT_SECRET exists:', !!env.JWT_SECRET);
      console.log('Token received:', token.substring(0, 20) + '...');
    }
    
    let decoded;
    let userId;
    
    try {
      // First try to verify as backend JWT token
      // Explicitly specify algorithm to prevent algorithm confusion attacks (e.g., 'none' algorithm)
      decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
      if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
        console.log('Decoded backend token:', decoded);
      }
      userId = decoded.userId || decoded.id;
    } catch (backendJwtError) {
      if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
        console.log('Not a backend JWT token, trying Supabase verification...');
      }
      
      try {
        // Try to verify as Supabase JWT token
        const { data: { user: supabaseUser }, error: supabaseError } = await supabase.auth.getUser(token);
        
        if (supabaseError || !supabaseUser) {
          if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
            console.error('Supabase token verification failed:', supabaseError);
          }
          // Log detailed error server-side only (never expose to client)
          if (env.NODE_ENV === 'production') {
            console.error('Auth: Supabase token verification failed. Ensure backend SUPABASE_URL and SUPABASE_ANON_KEY match the frontend Supabase project.', supabaseError?.message || 'No user');
          }
          return res.status(401).json({
            error: 'Invalid token',
            message: 'Token verification failed'
          });
        }
        
        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('Supabase user verified:', supabaseUser);
        }
        
        // For Supabase users, we need to find them in our database
        // Check clients table first (since clients are stored directly in clients table)
        // Use supabaseAdmin to bypass RLS (authentication middleware needs database access)
        // Note: supabaseAdmin is already imported at the top of the file
        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('🔍 Looking up client in database for email:', supabaseUser.email);
        }
        const { data: client, error: clientError } = await authLookup('clients', (cols) =>
          supabaseAdmin.from('clients').select(cols).eq('email', supabaseUser.email).single());

        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('🔍 Client lookup result:', { client, clientError });
        }

        if (client && !clientError) {
          if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
            console.log('🔍 Found existing client:', client.id);
          }
          req.user = {
            id: client.id,
            email: client.email,
            role: 'client',
            created_at: client.created_at,
            ...client
          };
          return next();
        }

        // If not found in clients table, check users table (for admins/superadmins)
        // Use supabaseAdmin to bypass RLS (authentication middleware needs database access)
        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('🔍 Looking up user in users table for email:', supabaseUser.email);
        }
        const { data: user, error: userError } = await authLookup('users', (cols) =>
          supabaseAdmin.from('users').select(cols).eq('email', supabaseUser.email).single());

        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('🔍 User lookup result:', { user, userError });
        }

        if (user && !userError) {
          if (user.is_active === false) {
            return res.status(401).json({
              error: 'Access denied',
              message: 'Account has been deactivated'
            });
          }
          if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
            console.log('🔍 Found existing user:', user.id);
          }
          req.user = user;
          return next();
        }

        // If not found in users table, check psychologists table
        // Use supabaseAdmin to bypass RLS (authentication middleware needs database access)
        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('🔍 Looking up psychologist for email:', supabaseUser.email);
        }
        const { data: psychologist, error: psychologistError } = await authLookup('psychologists', (cols) =>
          supabaseAdmin.from('psychologists').select(cols).eq('email', supabaseUser.email).single());

        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('🔍 Psychologist lookup result:', { psychologist, psychologistError });
        }

        if (psychologist && !psychologistError) {
          // Offboarded therapists are refused on this path too (Supabase / Google sign-in).
          if (psychologist.is_active === false) {
            return res.status(401).json({ error: 'Access denied', message: 'Account has been deactivated' });
          }
          req.user = {
            id: psychologist.id,
            email: psychologist.email,
            role: 'psychologist',
            created_at: psychologist.created_at,
            updated_at: psychologist.updated_at
          };
          return next();
        }

        // If user not found in either table, create them as a new client
        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.log('Creating new client from Supabase:', supabaseUser.email);
        }
        
        try {
          // Create client directly in clients table (following the same pattern as registration)
          // Use supabaseAdmin to bypass RLS (authentication middleware needs database access)
          const { data: newClient, error: clientCreateError } = await supabaseAdmin
            .from('clients')
            .insert({ 
              email: supabaseUser.email,
              google_id: supabaseUser.id,
              first_name: supabaseUser.user_metadata?.full_name?.split(' ')[0] || 'User', 
              last_name: supabaseUser.user_metadata?.full_name?.split(' ').slice(1).join(' ') || '', 
              phone_number: '+91', 
              child_name: 'Pending', 
              child_age: 1, 
              created_at: new Date().toISOString() 
            })
            .select()
            .single();
            
          if (clientCreateError) {
            console.error('Error creating client:', clientCreateError);
            return res.status(500).json({ 
              error: 'Client creation failed', 
              message: 'Failed to create client account' 
            });
          }

          // Set the user data for the request (following the same pattern as registration)
          req.user = {
            id: newClient.id,
            email: newClient.email,
            role: 'client',
            created_at: newClient.created_at,
            ...newClient
          };
          
          if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
            console.log('Successfully created new client:', req.user.email);
          }
          return next();
          
        } catch (createError) {
          console.error('Error during client creation:', createError);
          return res.status(500).json({ 
            error: 'Client creation failed', 
            message: 'Failed to create client account' 
          });
        }
        
      } catch (supabaseJwtError) {
        if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
          console.error('Supabase JWT verification failed:', supabaseJwtError);
        }
        // Log detailed error server-side only (never expose infrastructure details to client)
        if (env.NODE_ENV === 'production') {
          console.error('Auth: Supabase JWT verification threw.', supabaseJwtError?.message || supabaseJwtError);
        }
        return res.status(401).json({
          error: 'Invalid token',
          message: 'Token verification failed'
        });
      }
    }
    
    // Handle backend JWT token (original logic)
    if (!userId) {
      console.error('Token missing userId:', decoded);
      return res.status(401).json({ 
        error: 'Invalid token structure', 
        message: 'Token missing user ID' 
      });
    }

    // Check if user's tokens are revoked (e.g., account deactivated)
    try {
      const isUserRevoked = await tokenRevocationService.isUserRevoked(userId);
      if (isUserRevoked) {
        return res.status(401).json({
          error: 'Access denied',
          message: 'Account access has been revoked'
        });
      }
    } catch (userRevocationError) {
      // Log error and send appropriate error response
      console.error('❌ Error checking user revocation status:', {
        userId,
        error: userRevocationError
      });
      return res.status(500).json({
        error: 'Internal error',
        message: 'Unable to verify account status'
      });
    }
    
    const cacheKey = `auth_user:${userId}`;
    const cachedUser = globalCache.get(cacheKey);
    if (cachedUser) {
      req.user = { ...cachedUser };
      return next();
    }

    // Use supabaseAdmin to bypass RLS for authentication lookups. Psychologist, user and
    // client rows are fetched together rather than one after another.
    const [psychologistLookup, userLookup, clientLookup] = await Promise.all([
      authLookup('psychologists', (cols) => supabaseAdmin.from('psychologists').select(cols).eq('id', userId).maybeSingle()),
      authLookup('users', (cols) => supabaseAdmin.from('users').select(cols).eq('id', userId).maybeSingle()),
      authLookup('clients', (cols) => supabaseAdmin.from('clients').select(cols).eq('user_id', userId).maybeSingle())
    ]);
    // Check if it's a psychologist first (since login checks psychologists table first)
    const { data: psychologist, error: psychologistError } = psychologistLookup;

    if (psychologist && !psychologistError) {
      // Offboarded therapists (HR → Offboard) lose access at once, like staff users.
      if (psychologist.is_active === false) {
        return res.status(401).json({ error: 'Access denied', message: 'Account has been deactivated' });
      }
      // Psychologist exists in psychologists table (standalone)
      req.user = {
        id: psychologist.id,
        email: psychologist.email,
        role: 'psychologist',
        created_at: psychologist.created_at,
        updated_at: psychologist.updated_at
      };
      globalCache.set(cacheKey, req.user, AUTH_USER_TTL_MS);
      return next();
    }

    // If not a psychologist, check users table for clients/admins
    if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
      console.log('🔍 Looking up user in users table with userId:', userId);
    }
    const { data: user, error: userError } = userLookup;

    // Supabase unreachable / timed out is not "user not found": answering 401 would sign
    // the person out on a network blip. Tell the browser to retry instead.
    const lookupDown = [psychologistLookup, userLookup].some((r) => r.error && !/no rows|PGRST116/i.test(`${r.error.code || ''} ${r.error.message || ''}`));
    if (!psychologist && !user && lookupDown) {
      return res.status(503).json({ error: 'Service unavailable', message: 'Could not check your sign-in just now. Please try again.' });
    }

    if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
      console.log('🔍 User lookup result:', { 
        found: !!user, 
        error: userError?.message || null,
        userId: userId 
      });
    }

    if (userError || !user) {
      console.error('❌ User not found in either table:', { 
        userId, 
        userError: userError?.message || 'No error but no user found',
        psychologistError: psychologistError?.message || null 
      });
      
      // Try to verify the user actually exists by checking if we can find them by email
      // This is just for debugging
      console.log('🔍 Debugging: Checking if user exists with any role...');
      
      return res.status(401).json({ 
        error: 'Access denied', 
        message: 'Invalid token - user not found' 
      });
    }
    
    if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) {
      console.log('✅ User found:', {
        id: user.id,
        email: user.email,
        role: user.role
      });
    }

    if (user.is_active === false) {
      return res.status(401).json({
        error: 'Access denied',
        message: 'Account has been deactivated'
      });
    }

    // If user is a client, fetch the client profile data
    if (user.role === 'client') {
      const { data: client, error: clientError } = clientLookup;

      if (client && !clientError) {
        // Combine user and client data
        // Preserve both user.id (for token validation) and client.id (for client operations)
        req.user = {
          ...user,
          ...client,
          // Keep the users.id as the primary id for token validation
          id: user.id,
          // Store client.id separately so we can use it for client operations
          client_id: client.id
        };
      } else {
        // Client record not found - might be old system client, try lookup by id (backward compatibility)
        const { data: oldClient, error: oldClientError } = await authLookup('clients', (cols) =>
          supabaseAdmin.from('clients').select(cols).eq('id', userId).single());

        if (oldClient && !oldClientError) {
          // Old system client - use client data
          req.user = {
            ...oldClient,
            id: oldClient.id,
            role: 'client'
          };
        } else {
          // Client record not found - just use user data
          req.user = user;
        }
      }
    } else {
      // User exists in users table (admin, superadmin, etc.)
      req.user = user;
    }

    globalCache.set(cacheKey, req.user, AUTH_USER_TTL_MS);
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ 
        error: 'Token expired', 
        message: 'Please login again' 
      });
    }
    
    return res.status(403).json({ 
      error: 'Invalid token', 
      message: 'Access denied' 
    });
  }
};

// Verify the token, then note the staff member's activity for "last active" (throttled,
// fire-and-forget: utils/lastActive never blocks or fails the request). The error tracker
// learns who the caller is: an id and a role only (utils/observability, story 13.3).
const authenticateToken = (req, res, next) => verifyToken(req, res, (...args) => {
  if (!args.length) {
    setUser(req.user?.id, req.user?.role);
    noteActivity(req.user);
  }
  return next(...args);
});

// Check if user has specific role
const requireRole = (roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ 
        error: 'Unauthorized', 
        message: 'Authentication required' 
      });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ 
        error: 'Forbidden', 
        message: 'Insufficient permissions' 
      });
    }

    next();
  };
};

// Specific role middlewares
const requireClient = requireRole(['client']);
const requirePsychologist = requireRole(['psychologist', 'superadmin']); // Superadmin can access psychologist routes
const requireAdmin = requireRole(['admin', 'superadmin']);
const requireSuperAdmin = requireRole(['superadmin']);
const FINANCE_ROLES = ['finance', 'admin', 'superadmin'];
const requireFinance = requireRole(FINANCE_ROLES); // Finance can access finance routes, admins can too
const requireEventOrganizer = requireRole(['marketing', 'admin', 'superadmin']); // event routes (Marketing runs events)
const requireMarketing = requireRole(['marketing', 'admin', 'superadmin']); // Marketing dashboard: aggregates only

/**
 * Called by login with a token it has just issued: fill the caches authenticateToken would
 * fill on the first request (token not revoked, account not revoked, the signed-in user), so
 * a dashboard's first requests skip ~3 database round trips each. A brand-new token cannot be
 * revoked, and login has just checked the account is active. revokeUserTokens / offboarding
 * clear these entries. Only staff and therapists: a client's req.user is assembled from
 * several tables, so it is left to the middleware.
 */
const rememberSignedIn = (token, reqUser) => {
  try {
    if (!token || !reqUser?.id || reqUser.role === 'client') return;
    const tokenHash = tokenRevocationService.hashToken(token);
    globalCache.set(`token_ok:${tokenHash}`, true, AUTH_USER_TTL_MS);
    globalCache.set(`user_ok:${reqUser.id}`, true, AUTH_USER_TTL_MS);
    globalCache.set(`auth_user:${reqUser.id}`, reqUser, AUTH_USER_TTL_MS);
  } catch (_) { /* a cache miss just means the normal first-request lookup */ }
};

module.exports = {
  rememberSignedIn,
  authenticateToken,
  requireRole,
  requireClient,
  requirePsychologist,
  requireAdmin,
  requireSuperAdmin,
  requireFinance,
  FINANCE_ROLES,
  requireMarketing,
  requireEventOrganizer
};
