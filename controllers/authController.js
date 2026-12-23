// Removed unused supabase import - using supabaseAdmin inline where needed
const { 
  hashPassword, 
  comparePassword,
  successResponse,
  errorResponse
} = require('../utils/helpers');
const AUDIT = require('../utils/auditActions').A; // every audit action, one list (AD-20)
const env = require('../config/env');
const emailVerificationService = require('../utils/emailVerificationService');
const accountLockoutService = require('../utils/accountLockout');
const { validatePassword } = require('../utils/passwordPolicy');
const { answeredBusy, takePlace } = require('../utils/passwordHash');
const auditLogger = require('../utils/auditLogger');
const sessionManager = require('../utils/sessionManager');
// Every login sets the koott_session cookie; no answer body carries the token (story 10.2, AD-12).
const { issueSession, clearSessionCookie, sessionToken } = require('../utils/sessionCookie');
const { clearNotesUnlock } = require('../utils/notesUnlock');

// User registration
const register = async (req, res) => {
  try {
    let { email, password, role } = req.body;
    if (typeof email === 'string') {
      email = email.trim().toLowerCase();
    }

    // Public sign-up (POST /auth/register/client) creates client accounts only.
    // Any other role (psychologist, finance, hr, ops, admin, ...) is created by
    // staff through their own protected endpoints. Blocking only admin/superadmin
    // let anyone self-register as finance, hr, psychologist and so on.
    if (role !== undefined && role !== 'client') {
      return res.status(403).json(
        errorResponse('Only client accounts can be created through public registration.')
      );
    }
    role = 'client';

    // Check if user already exists
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { supabaseAdmin } = require('../config/supabase');
    
    if (role === 'client') {
      // Check users table first (for new system)
      const { data: existingUser, error: userCheckError } = await supabaseAdmin
        .from('users')
        .select('id')
        .eq('email', email.toLowerCase().trim()) // Normalize email
        .maybeSingle(); // Use maybeSingle() instead of single() to avoid error when no record found

      if (userCheckError && userCheckError.code !== 'PGRST116') {
        // PGRST116 is "not found" error which is expected, ignore it
        console.error('Error checking existing user:', userCheckError);
        return res.status(500).json(
          errorResponse('Error checking account. Please try again.')
        );
      }

      if (existingUser) {
        console.log('User already exists with email:', email);
        return res.status(400).json(
          errorResponse('An account with this email already exists. Please login instead.')
        );
      }

      // Also check clients table for old entries (backward compatibility)
      const { data: existingClient, error: clientCheckError } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('email', email.toLowerCase().trim()) // Normalize email
        .maybeSingle(); // Use maybeSingle() instead of single() to avoid error when no record found

      if (clientCheckError && clientCheckError.code !== 'PGRST116') {
        // PGRST116 is "not found" error which is expected, ignore it
        console.error('Error checking existing client:', clientCheckError);
        return res.status(500).json(
          errorResponse('Error checking account. Please try again.')
        );
      }

      if (existingClient) {
        console.log('Client already exists with email:', email);
        return res.status(400).json(
          errorResponse('An account with this email already exists. Please login instead.')
        );
      }
    } else if (role === 'psychologist') {
      const { data: existingPsychologist } = await supabaseAdmin
        .from('psychologists')
        .select('id')
        .eq('email', email)
        .single();

      if (existingPsychologist) {
        return res.status(400).json(
          errorResponse('Psychologist with this email already exists')
        );
      }
    } else {
      // For admin roles, check users table
      const { data: existingUser } = await supabaseAdmin
        .from('users')
        .select('id')
        .eq('email', email)
        .single();

      if (existingUser) {
        return res.status(400).json(
          errorResponse('User with this email already exists')
        );
      }
    }

    // Enforce password presence first
    if (!password || typeof password !== 'string' || password.trim() === '') {
      return res.status(400).json(
        errorResponse('Password is required')
      );
    }

    // Validate password against policy
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.valid) {
      return res.status(400).json(
        errorResponse('Password does not meet requirements', passwordValidation.errors)
      );
    }

    // Hash password only after validation succeeds
    const hashedPassword = await hashPassword(password);

    let user, profileData;

    if (role === 'client') {
      // Use supabaseAdmin for registration to bypass RLS
      const { supabaseAdmin } = require('../config/supabase');
      
      // First create a user record in users table (same as Google sign-in)
      // Normalize email to lowercase and trim
      const normalizedEmail = email.toLowerCase().trim();
      
      const { data: newUser, error: userError } = await supabaseAdmin
        .from('users')
        .insert({
          email: normalizedEmail,
          password_hash: hashedPassword,
          role: 'client',
          created_at: new Date().toISOString()
        })
        .select()
        .single();

      if (userError) {
        console.error('Error creating user:', userError);
        
        // Check if it's a unique constraint violation (duplicate email)
        if (userError.code === '23505' || userError.message?.includes('duplicate') || userError.message?.includes('unique')) {
          return res.status(400).json(
            errorResponse('An account with this email already exists. Please login instead.')
          );
        }
        
        return res.status(500).json(
          errorResponse(`Failed to create user account`)
        );
      }

      console.log('✅ User created successfully:', { id: newUser.id, email: newUser.email });

      const childName = req.body.child_name?.trim() || null;

      // Then create client record with user_id reference (child_name is optional; use placeholder if DB requires NOT NULL)
      const { data: client, error: clientError } = await supabaseAdmin
        .from('clients')
        .insert({
          user_id: newUser.id,
          first_name: req.body.first_name || 'Pending',
          last_name: req.body.last_name || '', // Use empty string instead of 'Update' since we only use full name as first_name
          phone_number: req.body.phone_number || '+91',
          child_name: childName || 'Pending',
          child_age: req.body.child_age || 1,
          client_message: req.body.client_message?.trim() || null,
          terms_accepted: req.body.terms_accepted || false,
          therapy_agreement_accepted: req.body.therapy_agreement_accepted || false,
          created_at: new Date().toISOString()
        })
        .select('*')
        .single();

      if (clientError) {
        console.error('Error creating client:', clientError);
        // Clean up user record if client creation fails
        await supabaseAdmin.from('users').delete().eq('id', newUser.id);
        return res.status(500).json(
          errorResponse(`Failed to create client account`)
        );
      }

      console.log('✅ Client created successfully:', { id: client.id, user_id: client.user_id });

      // Combine user and client data
      // IMPORTANT: Preserve newUser.id (from users table) as the primary ID for token generation
      // Extract client.id separately to avoid overwriting user.id
      const { id: clientId, ...clientDataWithoutId } = client;
      user = {
        ...newUser, // Start with user data
        ...clientDataWithoutId, // Add client data (without client.id)
        id: newUser.id, // Explicitly set user.id LAST to ensure it's not overwritten
        client_id: clientId // Store client.id separately if needed
      };
      profileData = {
        ...newUser,
        ...client
      };

      console.log('✅ Registration complete, token will be generated for user.id:', user.id);
      console.log('🔍 Verification - user object id:', user.id, 'should match newUser.id:', newUser.id);
    } else if (role === 'psychologist') {
      // Create psychologist directly in psychologists table (no users table entry)
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: psychologist, error: psychologistError } = await supabaseAdmin
        .from('psychologists')
        .insert([{
          email,
          password_hash: hashedPassword,
          first_name: req.body.first_name,
          last_name: req.body.last_name,
          ug_college: req.body.ug_college,
          pg_college: req.body.pg_college,
          mphil_college: req.body.mphil_college,
          phd_college: req.body.phd_college,
          area_of_expertise: req.body.area_of_expertise,
          description: req.body.description,
          experience_years: req.body.experience_years || 0,
          phone: req.body.phone || null
        }])
        .select('*')
        .single();

      if (psychologistError) {
        console.error('Psychologist profile creation error:', psychologistError);
        return res.status(500).json(
          errorResponse('Failed to create psychologist profile')
        );
      }

      // Create a mock user object for psychologist (since they don't exist in users table)
      user = {
        id: psychologist.id,
        email: psychologist.email,
        role: 'psychologist',
        created_at: psychologist.created_at
      };
      profileData = psychologist;
    } else {
      // Create admin/super admin/finance user in users table
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: newUser, error: userError } = await supabaseAdmin
        .from('users')
        .insert([{
          email,
          password_hash: hashedPassword,
          role
        }])
        .select('id, email, role, created_at')
        .single();

      if (userError) {
        console.error('Admin user creation error:', userError);
        return res.status(500).json(
          errorResponse('Failed to create admin account')
        );
      }

      user = newUser;
      profileData = newUser; // Admin users don't have separate profile tables
    }

    // Send new user notification to admin (client and psychologist only)
    if (role === 'client' || role === 'psychologist') {
      const adminEmail = env.COMPANY_ADMIN_EMAIL;
      const meetKoottEmail = 'meet.koott@gmail.com';
      const adminRecipients = [adminEmail, meetKoottEmail].filter(Boolean).join(', ');
      if (adminRecipients) {
        try {
          const emailService = require('../utils/emailService');
          // Use created client/psychologist record for name so admin email always has the correct client name
          const firstName = (role === 'client' ? client?.first_name : profileData?.first_name) || req.body.first_name || '';
          const lastName = (role === 'client' ? client?.last_name : profileData?.last_name) || req.body.last_name || '';
          await emailService.sendNewUserRegistrationNotification({
            to: adminRecipients,
            email: user.email,
            role: user.role,
            firstName: firstName.trim(),
            lastName: lastName.trim(),
            phone: profileData.phone_number || profileData.phone || req.body.phone_number || req.body.phone,
            childName: profileData.child_name || req.body.child_name,
            childAge: profileData.child_age ?? req.body.child_age,
            userId: user.id,
            clientId: role === 'client' ? (user.client_id || client?.id) : null,
            createdAt: user.created_at || profileData.created_at
          });
          console.log('📧 New user registration email sent to admin');
        } catch (emailErr) {
          console.error('Error sending new user registration email:', emailErr);
        }
      }
    }

    // The session goes in the cookie only (story 10.2)
    issueSession(req, res, { userId: user.id, role: user.role });

    // Send response immediately (don't wait for email)
    res.status(201).json(
      successResponse({
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          profile: require('../utils/helpers').withoutSecrets(profileData)
        }
      }, 'User registered successfully')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Registration error:', error);
    res.status(500).json(
      errorResponse('Internal server error during registration')
    );
  }
};

/**
 * Google sign-in: the one exchange (story 10.1; AD-11). The body's `idToken` (or
 * `accessToken`) is a Supabase access token from a Google sign-in or a Google ID token;
 * utils/googleIdentity checks it once, and the answer is a koott-b session for the matched or
 * new account, in the same shape as the email login's (POST /api/auth/login).
 *
 * The account is found by services/googleAccountLink (story 10.4): by the Google subject
 * stored in google_id, else an old Supabase id (only as the identity check returned it),
 * else today's account by email (a therapist, else a users row), which signs in only if it
 * can be linked; an account linked to another Google id is refused. No account: a new
 * client (users + clients rows, both holding the subject). A switched-off login gets no
 * session, as with the email login. The session's user id is the one the
 * email login issues (psychologists.id, or users.id for clients and staff), so
 * middleware/auth.js finds the account.
 *
 *   400  no token in the body
 *   401  the token is invalid, expired, altered, not a Google sign-in, or its email is not
 *        confirmed; or the account is linked to another Google id (one message; no
 *        account is created or changed; LOGIN_FAILED audit with the reason); or the
 *        login is switched off
 *   503  Google sign-in is not configured (no client id)
 */
const googleLogin = async (req, res) => {
  const { fail } = require('../utils/envelope');
  const logger = require('../utils/logger');
  const { verifyGoogleIdentity, IdentityError } = require('../utils/googleIdentity');
  try {
    const body = req.body || {};
    const rawToken = typeof body.idToken === 'string' && body.idToken ? body.idToken : body.accessToken;
    if (typeof rawToken !== 'string' || !rawToken) {
      return fail(res, 400, 'Google ID token is required');
    }

    // Every refused sign-in: one message, no session, a LOGIN_FAILED audit entry with the
    // reason (story 10.4). No email in the log line or the audit entry: the identity was not
    // accepted, so its email is not this person's to record.
    const refuse = (reason, accountId = null) => {
      logger.info({ event: 'auth.google-login.refused', reason }, 'Google sign-in refused');
      Promise.resolve(auditLogger.logAction({
        userId: null,
        userEmail: null,
        userRole: null,
        action: AUDIT.LOGIN_FAILED,
        resource: 'authentication',
        resourceId: accountId,
        endpoint: '/api/auth/google-login',
        method: 'POST',
        details: { reason, provider: 'google' },
        ip: require('../utils/clientIp').clientIp(req),
        userAgent: (req.headers && req.headers['user-agent']) || 'Unknown',
      })).catch(() => {});
      return fail(res, 401, GOOGLE_SIGN_IN_REFUSED);
    };

    let identity;
    try {
      identity = await verifyGoogleIdentity(rawToken);
    } catch (err) {
      if (err instanceof IdentityError && err.code === 'unavailable') {
        return fail(res, 503, 'Google sign-in is not available');
      }
      return refuse(err instanceof IdentityError ? err.reason : 'error');
    }
    // The identity check refuses an unconfirmed email; checked again so no later change there
    // can let one through (story 10.4; SB-02).
    if (identity.emailVerified !== true) return refuse('email-unverified');

    const email = identity.email; // already trimmed and lower-cased
    const { subject: googleId } = identity;
    const { name, picture } = identity.profile;
    const { supabaseAdmin } = require('../config/supabase');

    const { findGoogleAccount, linkGoogleAccount, LinkChanged } = require('../services/googleAccountLink');
    let account = null; // the row the session is issued for
    let userRole = 'client';
    let profile = null;

    // Linked by the Google subject, never by email alone (story 10.4; AD-11).
    const match = await findGoogleAccount(supabaseAdmin, identity);
    if (match.refused) return refuse(match.refused, match.accountId || null);

    if (!match.none) {
      if (match.row && match.row.is_active === false) {
        return fail(res, 401, 'This login has been switched off. Please contact Koott.');
      }
      let linked = match;
      if (match.link) {
        try {
          linked = await linkGoogleAccount(supabaseAdmin, match, identity, { picture });
        } catch (err) {
          if (err instanceof LinkChanged) return refuse('link-changed', match.row ? match.row.id : null);
          logger.error({ event: 'auth.google-login.link-failed', code: err && err.code }, 'Google sign-in: Google id not stored');
          return fail(res, 500, 'Failed to create user account');
        }
        logger.info({ event: 'auth.google-login.linked', from: match.link.from, kind: match.kind }, 'Google sign-in: Google id stored on the account');
      }
      account = linked.row;
      if (match.kind === 'psychologist') {
        userRole = 'psychologist';
        profile = account;
      } else {
        userRole = account.role || 'client';
        profile = account;
        if (userRole === 'client' && linked.clientRow) {
          const { users: _nested, ...clientFields } = linked.clientRow;
          profile = { ...account, ...clientFields };
        }
      }
      // Keep the picture on the account, as before (the Google id only changes when linked).
      const table = userRole === 'psychologist' ? 'psychologists' : 'users';
      const { error: updateError } = await supabaseAdmin
        .from(table)
        .update({ profile_picture_url: picture })
        .eq('id', account.id);
      if (updateError) {
        logger.warn({ event: 'auth.google-login.update-failed', table, code: updateError.code }, 'Google sign-in: picture not saved on the account');
      }
    } else {
      // A new client: a users row, then its clients row, both holding the Google subject.
      const { data: newUser, error: userError } = await supabaseAdmin
        .from('users')
        .insert({
          email,
          role: 'client',
          google_id: googleId,
          profile_picture_url: picture,
          created_at: new Date().toISOString(),
        })
        .select()
        .single();
      if (userError || !newUser) {
        if (userError && String(userError.code || '').includes('23505')) {
          return fail(res, 400, 'Account with this email already exists. Please try logging in instead.');
        }
        logger.error({ event: 'auth.google-login.create-user-failed', code: userError && userError.code }, 'Google sign-in: users row not created');
        return fail(res, 500, 'Failed to create user account');
      }
      const { data: newClient, error: createError } = await supabaseAdmin
        .from('clients')
        .insert({
          user_id: newUser.id,
          first_name: name?.split(' ')[0] || '',
          last_name: name?.split(' ').slice(1).join(' ') || '',
          phone_number: '+91',
          child_name: 'Pending',
          child_age: 1,
          google_id: googleId,
          created_at: new Date().toISOString(),
        })
        .select()
        .single();
      if (createError || !newClient) {
        logger.error({ event: 'auth.google-login.create-client-failed', code: createError && createError.code }, 'Google sign-in: clients row not created');
        await supabaseAdmin.from('users').delete().eq('id', newUser.id);
        return fail(res, 500, 'Failed to create client account');
      }
      account = newUser;
      userRole = 'client';
      profile = { ...newUser, ...newClient };
    }

    const token = issueSession(req, res, { userId: account.id, role: userRole });
    if (userRole === 'psychologist') {
      require('../middleware/auth').rememberSignedIn(token, {
        id: account.id, email: account.email, role: 'psychologist',
        created_at: account.created_at, updated_at: account.updated_at,
      });
    } else if (userRole !== 'client') {
      require('../middleware/auth').rememberSignedIn(token, account);
    }

    const ip = require('../utils/clientIp').clientIp(req);
    const userAgent = (req.headers && req.headers['user-agent']) || 'Unknown';
    Promise.resolve(auditLogger.logAction({
      userId: account.id,
      userEmail: email,
      userRole,
      action: AUDIT.LOGIN_SUCCESS,
      resource: 'authentication',
      resourceId: account.id,
      endpoint: '/api/auth/google-login',
      method: 'POST',
      details: { role: userRole, provider: 'google' },
      ip,
      userAgent,
    })).catch(() => {});
    // Session record in the background, as the email login does.
    Promise.resolve(sessionManager.createSession(account.id, token, ip, userAgent)).catch(() => {
      logger.warn({ event: 'auth.google-login.session-record-failed' }, 'Google sign-in: session record not written');
    });

    return res.json(
      successResponse({
        user: {
          id: account.id,
          email: account.email,
          role: userRole,
          profile_picture_url: picture,
          profile: require('../utils/helpers').withoutSecrets(profile),
        },
      }, 'Google login successful')
    );
  } catch (error) {
    require('../utils/observability').captureException(error, { req });
    logger.error({ event: 'auth.google-login.failed', err: error }, 'Google sign-in failed');
    return fail(res, 500, 'Google authentication failed. Please try again.');
  }
};

/** The one answer to a token that does not verify (story 10.1, requirement 3). */
const GOOGLE_SIGN_IN_REFUSED = 'Google sign-in could not be verified. Please try again.';

// Helper function to find user with flexible Gmail dot handling
const findUserWithFlexibleEmail = async (table, email) => {
  // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
  const { supabaseAdmin } = require('../config/supabase');
  
  // First try exact match (case-insensitive)
  let { data, error } = await supabaseAdmin
    .from(table)
    .select('*')
    .ilike('email', email)
    .single();
  
  if (data && !error) {
    return { data, error };
  }
  
  // If Gmail and no exact match, try without dots
  if (email.includes('@gmail.com')) {
    const [localPart, domain] = email.split('@');
    const emailWithoutDots = localPart.replace(/\./g, '') + '@' + domain;
    
    const { data: dataWithoutDots, error: errorWithoutDots } = await supabaseAdmin
      .from(table)
      .select('*')
      .ilike('email', emailWithoutDots)
      .single();
    
    if (dataWithoutDots && !errorWithoutDots) {
      return { data: dataWithoutDots, error: errorWithoutDots };
    }
  }
  
  // If Gmail and no match without dots, try with dots added
  if (email.includes('@gmail.com')) {
    const [localPart, domain] = email.split('@');
    // Try common dot patterns
    const dotPatterns = [
      localPart.charAt(0) + '.' + localPart.slice(1), // first char + dot + rest
      localPart.slice(0, -1) + '.' + localPart.slice(-1), // rest + dot + last char
    ];
    
    for (const dotPattern of dotPatterns) {
      const emailWithDots = dotPattern + '@' + domain;
      const { data: dataWithDots, error: errorWithDots } = await supabaseAdmin
        .from(table)
        .select('*')
        .ilike('email', emailWithDots)
        .single();
      
      if (dataWithDots && !errorWithDots) {
        return { data: dataWithDots, error: errorWithDots };
      }
    }
  }
  
  return { data: null, error: { message: 'User not found' } };
};

// User login
const login = async (req, res) => {
  try {
    let { email, password } = req.body;
    if (typeof email === 'string') {
      email = email.trim().toLowerCase();
    }

    // Before anything is looked up or counted: a full line is no try, and says nothing about the account.
    const place = takePlace(res);

    // Lockout status and the account lookups run together: one database round trip instead
    // of three in a row (each ~0.3 s from far-off regions, so login took 2-5 s).
    const [lockoutStatus, psychologistLookup, usersLookup] = await Promise.all([
      accountLockoutService.isAccountLocked(email),
      findUserWithFlexibleEmail('psychologists', email),
      findUserWithFlexibleEmail('users', email),
    ]);
    // Check if account is locked (before attempting login)
    if (lockoutStatus.locked) {
      const minutesRemaining = Math.ceil((lockoutStatus.lockoutUntil.getTime() - Date.now()) / 60000);
      return res.status(429).json(
        errorResponse(
          `Account temporarily locked due to too many failed login attempts. Please try again in ${minutesRemaining} minute(s).`,
          null,
          429
        )
      );
    }

    // First check if it's a psychologist with flexible email matching
    const { data: psychologist, error: psychologistError } = psychologistLookup;

    if (psychologist && !psychologistError) {
      // Verify password for psychologist
      const isValidPassword = await comparePassword(password, psychologist.password_hash, place);
      if (!isValidPassword) {
        // Record failed attempt
        const ip = req.ip || req.connection.remoteAddress;
        await accountLockoutService.recordFailedAttempt(email, ip);
        
        // Log failed login attempt
        await auditLogger.logAction({
          userId: null,
          userEmail: email,
          userRole: 'psychologist',
          action: AUDIT.LOGIN_FAILED,
          resource: 'authentication',
          resourceId: psychologist.id,
          endpoint: '/api/auth/login',
          method: 'POST',
          details: { reason: 'Invalid password', role: 'psychologist' },
          ip: ip,
          userAgent: req.headers['user-agent'] || 'Unknown'
        }).catch(err => console.error('Error logging failed login:', err));
        
        return res.status(401).json(
          errorResponse('Invalid email or password')
        );
      }

      // Offboarded (HR → Offboard): the login is switched off.
      if (psychologist.is_active === false) {
        return res.status(401).json(errorResponse('This login has been switched off. Please contact Koott HR.'));
      }

      // Log successful login
      const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
      auditLogger.logAction({
        userId: psychologist.id,
        userEmail: email,
        userRole: 'psychologist',
        action: AUDIT.LOGIN_SUCCESS,
        resource: 'authentication',
        resourceId: psychologist.id,
        endpoint: '/api/auth/login',
        method: 'POST',
        details: { role: 'psychologist' },
        ip: ip,
        userAgent: req.headers['user-agent'] || 'Unknown'
      }).catch(err => console.error('Error logging successful login:', err));

      // Clear failed attempts on successful login
      accountLockoutService.clearFailedAttempts(email).catch((err) => console.error('Error clearing failed attempts:', err)); // not awaited: bookkeeping

      // Generate JWT token for psychologist
      const token = issueSession(req, res, { userId: psychologist.id, role: 'psychologist' });
      // Same req.user shape authenticateToken builds for a therapist.
      require('../middleware/auth').rememberSignedIn(token, {
        id: psychologist.id, email: psychologist.email, role: 'psychologist',
        created_at: psychologist.created_at, updated_at: psychologist.updated_at,
      });

      // Create session (reuse ip variable from above)
      // Session record in the background: no request needs it to exist (the auth middleware
    // checks token revocation), so the reply doesn't wait for it.
    sessionManager.createSession(psychologist.id, token, ip, req.headers['user-agent'] || 'Unknown').catch((sessionError) => {
        auditLogger.logAction({
          userId: psychologist.id,
          userEmail: email,
          userRole: 'psychologist',
          action: AUDIT.SESSION_CREATION_FAILED,
          resource: 'authentication',
          resourceId: psychologist.id,
          endpoint: '/api/auth/login',
          method: 'POST',
          details: { 
            error: sessionError.message,
            psychologistId: psychologist.id
          },
          ip: ip,
          userAgent: req.headers['user-agent'] || 'Unknown'
        }).catch(err => console.error('Error logging session creation failure:', err));
    });

      res.json(
        successResponse({
          user: {
            id: psychologist.id,
            email: psychologist.email,
            role: 'psychologist',
            profile_picture_url: null,
            profile: require('../utils/helpers').withoutSecrets(psychologist)
          }
        }, 'Login successful')
      );
      return;
    }

    // If not a psychologist, check for clients or admin users
    let user = null;
    let userRole = null;
    
    // First check users table for new system clients (with user_id reference)
    // This handles clients created via email/password or Google sign-in
    let clientData = null;
    const { data: userFromUsers, error: userFromUsersError } = usersLookup;

    if (userFromUsers && !userFromUsersError && userFromUsers.role === 'client') {
      // Found a client in users table (new system)
      // Verify password
      const isValidPassword = await comparePassword(password, userFromUsers.password_hash, place);
      
      if (isValidPassword) {
        // Clear failed attempts on successful login
        accountLockoutService.clearFailedAttempts(email).catch((err) => console.error('Error clearing failed attempts:', err)); // not awaited: bookkeeping
        
        // Now fetch the client profile
        // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
        const { supabaseAdmin } = require('../config/supabase');
        const { data: clientProfile, error: clientProfileError } = await supabaseAdmin
          .from('clients')
          .select('*')
          .eq('user_id', userFromUsers.id)
          .single();

        if (clientProfile && !clientProfileError) {
          user = userFromUsers;
          userRole = 'client';
          clientData = clientProfile;
        } else {
          // User exists but client profile not found - might be a data inconsistency
          user = userFromUsers;
          userRole = 'client';
        }
      } else {
        // Record failed attempt
        const ip = req.ip || req.connection.remoteAddress;
        await accountLockoutService.recordFailedAttempt(email, ip);
        
        // Log failed login attempt
        await auditLogger.logAction({
          userId: null,
          userEmail: email,
          userRole: 'client',
          action: AUDIT.LOGIN_FAILED,
          resource: 'authentication',
          resourceId: userFromUsers?.id || null,
          endpoint: '/api/auth/login',
          method: 'POST',
          details: { reason: 'Invalid password', role: 'client' },
          ip: ip,
          userAgent: req.headers['user-agent'] || 'Unknown'
        }).catch(err => console.error('Error logging failed login:', err));
        
        return res.status(401).json(
          errorResponse('Invalid email or password')
        );
      }
    } else {
      // Check old system: clients table with direct email (backward compatibility)
      const { data: oldClient, error: oldClientError } = await findUserWithFlexibleEmail('clients', email);

      if (oldClient && !oldClientError && oldClient.password_hash) {
        // Old system client - password is in clients table
        const isValidPassword = await comparePassword(password, oldClient.password_hash, place);
        
        if (isValidPassword) {
          // Clear failed attempts on successful login
          accountLockoutService.clearFailedAttempts(email).catch((err) => console.error('Error clearing failed attempts:', err)); // not awaited: bookkeeping
          
          user = oldClient;
          userRole = 'client';
          clientData = oldClient;
        } else {
          // Record failed attempt
          const ip = req.ip || req.connection.remoteAddress;
          await accountLockoutService.recordFailedAttempt(email, ip);
          
          // Log failed login attempt
          await auditLogger.logAction({
            userId: null,
            userEmail: email,
            userRole: 'client',
            action: AUDIT.LOGIN_FAILED,
            resource: 'authentication',
            resourceId: oldClient?.id || null,
            endpoint: '/api/auth/login',
            method: 'POST',
            details: { reason: 'Invalid password', role: 'client' },
            ip: ip,
            userAgent: req.headers['user-agent'] || 'Unknown'
          }).catch(err => console.error('Error logging failed login:', err));
          
          return res.status(401).json(
            errorResponse('Invalid email or password')
          );
        }
      } else {
        // Check users table for admin roles with flexible email matching
        const { data: adminUser, error: userError } = usersLookup;

        if (adminUser && !userError) {
          const isValidPassword = await comparePassword(password, adminUser.password_hash, place);
          
          if (isValidPassword) {
            // Clear failed attempts on successful login
            accountLockoutService.clearFailedAttempts(email).catch((err) => console.error('Error clearing failed attempts:', err)); // not awaited: bookkeeping
            
            user = adminUser;
            userRole = adminUser.role;
          } else {
            // Record failed attempt
            const ip = req.ip || req.connection.remoteAddress;
            await accountLockoutService.recordFailedAttempt(email, ip);
            
            // Log failed login attempt
            await auditLogger.logAction({
              userId: null,
              userEmail: email,
              userRole: adminUser?.role || 'unknown',
              action: AUDIT.LOGIN_FAILED,
              resource: 'authentication',
              resourceId: adminUser?.id || null,
              endpoint: '/api/auth/login',
              method: 'POST',
              details: { reason: 'Invalid password', role: adminUser?.role || 'unknown' },
              ip: ip,
              userAgent: req.headers['user-agent'] || 'Unknown'
            }).catch(err => console.error('Error logging failed login:', err));
            
            return res.status(401).json(
              errorResponse('Invalid email or password')
            );
          }
        } else {
          // User not found - record failed attempt (don't reveal user doesn't exist)
          const ip = req.ip || req.connection.remoteAddress;
          await accountLockoutService.recordFailedAttempt(email, ip);
          
          // Log failed login attempt (user not found)
          await auditLogger.logAction({
            userId: null,
            userEmail: email,
            userRole: 'unknown',
            action: AUDIT.LOGIN_FAILED,
            resource: 'authentication',
            resourceId: null,
            endpoint: '/api/auth/login',
            method: 'POST',
            details: { reason: 'User not found' },
            ip: ip,
            userAgent: req.headers['user-agent'] || 'Unknown'
          }).catch(err => console.error('Error logging failed login:', err));
          
          return res.status(401).json(
            errorResponse('Invalid email or password')
          );
        }
      }
    }

    // Log successful login
    const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    auditLogger.logAction({
      userId: user.id,
      userEmail: email,
      userRole: userRole,
      action: AUDIT.LOGIN_SUCCESS,
      resource: 'authentication',
      resourceId: user.id,
      endpoint: '/api/auth/login',
      method: 'POST',
      details: { role: userRole },
      ip: ip,
      userAgent: req.headers['user-agent'] || 'Unknown'
    }).catch(err => console.error('Error logging successful login:', err));

    // Get role-specific profile
    let profile = null;
    if (userRole === 'client') {
      // Combine user and client data if available
      if (clientData) {
        // Remove the nested users object if it exists and merge client data
        const { users, ...clientFields } = clientData;
        profile = { ...user, ...clientFields };
      } else {
        profile = user;
      }
    } else {
      // Admin users don't have separate profile tables
      profile = user;
    }

    // A switched-off login (HR → Offboard, or Admin deactivate) gets no token.
    if (user.is_active === false) {
      return res.status(401).json(errorResponse('This login has been switched off. Please contact Koott.'));
    }

    // Generate JWT token - use user.id (from users table for new clients, or client.id for old clients)
    const token = issueSession(req, res, { userId: user.id, role: userRole });
    // Staff: authenticateToken's req.user is the users row itself.
    if (userRole !== 'client') require('../middleware/auth').rememberSignedIn(token, user);

    // Create session (reuse ip variable from above)
    // Session record in the background: no request needs it to exist (the auth middleware
    // checks token revocation), so the reply doesn't wait for it.
    sessionManager.createSession(user.id, token, ip, req.headers['user-agent'] || 'Unknown').catch((sessionError) => {
      auditLogger.logAction({
        userId: user.id,
        userEmail: email,
        userRole: userRole,
        action: AUDIT.SESSION_CREATION_FAILED,
        resource: 'authentication',
        resourceId: user.id,
        endpoint: '/api/auth/login',
        method: 'POST',
        details: { 
          error: sessionError.message,
          userId: user.id
        },
        ip: ip,
        userAgent: req.headers['user-agent'] || 'Unknown'
      }).catch(err => console.error('Error logging session creation failure:', err));
    });

    res.json(
      successResponse({
        user: {
          id: user.id,
          email: user.email,
          role: userRole,
          profile_picture_url: user.profile_picture_url,
          profile: require('../utils/helpers').withoutSecrets(profile)
        }
      }, 'Login successful')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Login error:', error);
    res.status(500).json(
      errorResponse('Internal server error during login')
    );
  }
};

// Get current user profile
const getProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;

    // Get user with profile based on role
    let profile = null;
    
    if (userRole === 'client') {
      // New system: client has user_id reference to users table
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { supabaseAdmin } = require('../config/supabase');
      // Try lookup by user_id first (new system)
      let { data: client, error: clientError } = await supabaseAdmin
        .from('clients')
        .select('*')
        .eq('user_id', userId)
        .single();

      // If not found, try old system: lookup by id (backward compatibility)
      if (clientError || !client) {
        ({ data: client, error: clientError } = await supabaseAdmin
          .from('clients')
          .select('*')
          .eq('id', userId)
          .single());
      }

      // If client data is already in req.user (from middleware), use it
      if (!client && req.user.first_name) {
        profile = req.user;
      } else {
        profile = client;
      }
    } else if (userRole === 'psychologist') {
      // For psychologists, the profile is the user data itself
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { supabaseAdmin } = require('../config/supabase');
      const { data: psychologist } = await supabaseAdmin
        .from('psychologists')
        .select('*')
        .eq('id', userId)
        .single();
      profile = psychologist;
    }

    // Never send secrets to the browser. Staff roles fell back to the raw users row
    // (password_hash included) and therapists to the psychologists row (Google
    // Calendar OAuth tokens). The browser gets the profile without them.
    const { withoutSecrets } = require('../utils/helpers');

    res.json(
      successResponse({
        user: {
          id: req.user.id,
          email: req.user.email,
          role: req.user.role,
          profile_picture_url: req.user.profile_picture_url || null,
          profile: withoutSecrets(profile || req.user)
        }
      })
    );

  } catch (error) {
    console.error('Get profile error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching profile')
    );
  }
};

// Update profile picture
const updateProfilePicture = async (req, res) => {
  try {
    const userId = req.user.id;
    const { profile_picture_url } = req.body;

    if (!profile_picture_url) {
      return res.status(400).json(
        errorResponse('Profile picture URL is required')
      );
    }

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { supabaseAdmin } = require('../config/supabase');
    const { data: user, error } = await supabaseAdmin
      .from('users')
      .update({ 
        profile_picture_url,
        updated_at: new Date().toISOString()
      })
      .eq('id', userId)
      .select('profile_picture_url')
      .single();

    if (error) {
      console.error('Profile picture update error:', error);
      return res.status(500).json(
        errorResponse('Failed to update profile picture')
      );
    }

    res.json(
      successResponse({
        profile_picture_url: user.profile_picture_url
      }, 'Profile picture updated successfully')
    );

  } catch (error) {
    console.error('Profile picture update error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating profile picture')
    );
  }
};

// Change password
const changePassword = async (req, res) => {
  try {
    const userId = req.user.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json(
        errorResponse('Current password and new password are required')
      );
    }

    // Validate password against policy
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.valid) {
      return res.status(400).json(
        errorResponse('Password does not meet requirements', passwordValidation.errors)
      );
    }

    const place = takePlace(res); // for both passwords

    // Get current user to verify current password
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { supabaseAdmin } = require('../config/supabase');
    const { data: user } = await supabaseAdmin
      .from('users')
      .select('password_hash')
      .eq('id', userId)
      .single();

    // Verify current password
    const isValidPassword = await comparePassword(currentPassword, user.password_hash, place);
    if (!isValidPassword) {
      return res.status(400).json(
        errorResponse('Current password is incorrect')
      );
    }

    // Hash new password
    const hashedNewPassword = await hashPassword(newPassword, place);

    // Update password
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { error } = await supabaseAdmin
      .from('users')
      .update({ 
        password_hash: hashedNewPassword,
        updated_at: new Date().toISOString()
      })
      .eq('id', userId);

    if (error) {
      console.error('Password change error:', error);
      return res.status(500).json(
        errorResponse('Failed to change password')
      );
    }

    // Every other session of this user ends now; this browser gets a new cookie issued
    // after the cutoff, so it stays signed in (story 10.2, requirement 4).
    const { cutoffMs } = await revokeAllSessions(req, userId, req.user.role, 'password_change');
    issueSession(req, res, { userId, role: req.user.role, issuedAtMs: (cutoffMs || Date.now()) + 1 });

    res.json(
      successResponse(null, 'Password changed successfully')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Password change error:', error);
    res.status(500).json(
      errorResponse('Internal server error while changing password')
    );
  }
};

/**
 * POST /api/auth/forgot-password answers the same for every email (story 10.3, requirement 6;
 * SB-21): the same status and message for a client, a staff member, a therapist and an
 * unknown address, so it no longer tells which emails belong to staff. Only a client account
 * (users.role = client) gets a code. The code is sent after the answer, so the time taken
 * does not tell either; a failure to send is logged (no email, no code), never answered.
 */
const FORGOT_PASSWORD_MESSAGE = 'If this email belongs to a Koott client account, we have sent it a code to reset the password.';

const sendPasswordResetOTP = async (req, res) => {
  const logger = require('../utils/logger');
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json(
        errorResponse('Email is required')
      );
    }

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { supabaseAdmin } = require('../config/supabase');
    const { data: user } = await supabaseAdmin
      .from('users')
      .select('id, role')
      .eq('email', email)
      .maybeSingle();

    if (user && user.role === 'client') {
      Promise.resolve()
        .then(() => emailVerificationService.sendOTP(email, 'password_reset', 'client'))
        .then((result) => {
          if (!result || !result.success) {
            logger.warn({ event: 'auth.forgot-password.not-sent', userId: user.id, code: result && result.error }, 'Password reset code not sent');
          }
        })
        .catch((err) => logger.error({ event: 'auth.forgot-password.send-failed', userId: user.id, err }, 'Password reset code could not be sent'));
    }

    res.json(
      successResponse(null, FORGOT_PASSWORD_MESSAGE)
    );

  } catch (error) {
    console.error('Send password reset OTP error:', error);
    res.status(500).json(
      errorResponse('Internal server error while sending password reset OTP')
    );
  }
};

// Reset password with OTP
const resetPassword = async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
      return res.status(400).json(
        errorResponse('Email, OTP, and new password are required')
      );
    }

    // Validate password against policy
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.valid) {
      return res.status(400).json(
        errorResponse('Password does not meet requirements', passwordValidation.errors)
      );
    }

    const place = takePlace(res); // the code works once: not used up when the new password would have to wait

    // Verify OTP
    const verificationResult = await emailVerificationService.verifyOTP(email, otp, 'password_reset');
    if (!verificationResult.success) {
      return res.status(400).json(
        errorResponse(verificationResult.message, verificationResult.error)
      );
    }

    // Check if user exists
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { supabaseAdmin } = require('../config/supabase');
    const { data: user } = await supabaseAdmin
      .from('users')
      .select('id, email, role')
      .eq('email', email)
      .single();

    if (!user) {
      return res.status(404).json(
        errorResponse('User not found')
      );
    }

    // Only allow password reset for clients
    if (user.role !== 'client') {
      return res.status(403).json(
        errorResponse('Password reset is only available for client accounts')
      );
    }

    // Hash new password
    const hashedPassword = await hashPassword(newPassword, place);

    // Update password
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { error: updateError } = await supabaseAdmin
      .from('users')
      .update({ 
        password_hash: hashedPassword,
        updated_at: new Date().toISOString()
      })
      .eq('id', user.id);

    if (updateError) {
      console.error('Password reset update error:', updateError);
      return res.status(500).json(
        errorResponse('Failed to reset password')
      );
    }

    // Every session of this user ends: whoever held one signs in again (story 10.2).
    await revokeAllSessions(req, user.id, user.role, 'password_reset');

    res.json(
      successResponse(null, 'Password reset successfully')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Reset password error:', error);
    res.status(500).json(
      errorResponse('Internal server error while resetting password')
    );
  }
};

/**
 * Revoke every session of a user issued before now and record it (SESSIONS_REVOKED, sign-in
 * and account security; details name the reason only). Revocation failing is not hidden:
 * the caller gets { success: false } and the change still answers as before.
 */
async function revokeAllSessions(req, userId, role, reason) {
  const tokenRevocationService = require('../utils/tokenRevocation');
  const result = await tokenRevocationService.revokeUserTokens(userId, reason);
  Promise.resolve(auditLogger.logAction({
    userId,
    userRole: role,
    action: AUDIT.SESSIONS_REVOKED,
    resource: 'authentication',
    resourceId: userId,
    endpoint: req.originalUrl ? req.originalUrl.split('?')[0] : undefined,
    method: req.method,
    details: { reason, scope: 'all' },
    ip: require('../utils/clientIp').clientIp(req),
    userAgent: req.headers['user-agent'] || 'Unknown'
  })).catch(() => {});
  return result || {};
}

/**
 * POST /api/auth/logout (story 10.2, requirement 4). The session (cookie, else Bearer) is
 * revoked on the server, so the next request with it gets 401 at once, and the cookie is
 * cleared. { revokeAll: true } ends every session of the user. Always 200 and the cookie
 * cleared, even with no session or one that no longer verifies: signing out never fails.
 */
const logout = async (req, res) => {
  try {
    const jwt = require('jsonwebtoken');
    const tokenRevocationService = require('../utils/tokenRevocation');
    const token = sessionToken(req);
    let claims = null;
    if (token) {
      try {
        claims = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
      } catch (_) {
        claims = null; // expired or not ours: nothing to revoke
      }
    }
    const userId = claims && (claims.userId || claims.id);

    if (claims) {
      const remainingMs = Number.isFinite(claims.exp) ? claims.exp * 1000 - Date.now() : undefined;
      await tokenRevocationService.revokeToken(token, remainingMs > 0 ? remainingMs : undefined, userId || null, 'logout');
      Promise.resolve(auditLogger.logAction({
        userId,
        userRole: claims.role,
        action: AUDIT.SESSIONS_REVOKED,
        resource: 'authentication',
        resourceId: userId,
        endpoint: '/api/auth/logout',
        method: 'POST',
        details: { reason: 'logout', scope: 'this' },
        ip: require('../utils/clientIp').clientIp(req),
        userAgent: req.headers['user-agent'] || 'Unknown'
      })).catch(() => {});
    }

    if (req.body?.revokeAll === true && userId) {
      await revokeAllSessions(req, userId, claims.role, 'logout_all');
    }

    clearSessionCookie(res);
    clearNotesUnlock(res); // the private-notes unlock ends with the login (story 11.1)
    res.json(
      successResponse(null, 'Logged out successfully')
    );
  } catch (error) {
    console.error('Logout error:', error);
    clearSessionCookie(res);
    clearNotesUnlock(res); // the private-notes unlock ends with the login (story 11.1)
    res.status(500).json(
      errorResponse('Internal server error during logout')
    );
  }
};

// Send OTP for email verification during registration
module.exports = {
  register,
  login,
  googleLogin,
  getProfile,
  updateProfilePicture,
  changePassword,
  logout,
  sendPasswordResetOTP,
  resetPassword
};
