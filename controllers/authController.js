// Removed unused supabase import - using supabaseAdmin inline where needed
const { 
  hashPassword, 
  successResponse,
  errorResponse,
  withLoginEmail
} = require('../utils/helpers');
const AUDIT = require('../utils/auditActions').A; // every audit action, one list (AD-20)
const env = require('../config/env');
const emailVerificationService = require('../utils/emailVerificationService');
const { answeredBusy, takePlace } = require('../utils/passwordHash');
const limits = require('../utils/accountLockout');
const passwords = require('../services/accountPasswords');
const { clientIp } = require('../utils/clientIp');
const auditLogger = require('../utils/auditLogger');
const sessionManager = require('../utils/sessionManager');
// Every login sets the koott_session cookie; no answer body carries the token (story 10.2, AD-12).
const { issueSession, clearSessionCookie, sessionToken } = require('../utils/sessionCookie');
const { clearNotesUnlock } = require('../utils/notesUnlock');
const logger = require('../utils/logger');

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
    const passwordErrors = passwords.newPasswordErrors(password, [email]);
    if (passwordErrors.length) {
      return res.status(400).json(
        errorResponse('Password does not meet requirements', passwordErrors)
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
      
      const { row: newUser, taken, error: userError } = await passwords.makeLogin('users', {
        email: normalizedEmail,
        password_hash: hashedPassword,
        role: 'client',
        created_at: new Date().toISOString()
      }, { ownWay: true });
      if (taken) {
        return res.status(400).json(
          errorResponse('An account with this email already exists. Please login instead.')
        );
      }

      if (userError) {
        console.error('Error creating user:', userError);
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
      const clientData = withLoginEmail(client, newUser.email);
      const { id: clientId, ...clientDataWithoutId } = clientData;
      user = {
        ...newUser, // Start with user data
        ...clientDataWithoutId, // Add client data (without client.id)
        id: newUser.id, // Explicitly set user.id LAST to ensure it's not overwritten
        client_id: clientId // Store client.id separately if needed
      };
      profileData = {
        ...newUser,
        ...clientData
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
 *
 * With GOOGLE_SIGN_IN=direct the body is { code, state } instead, and nothing else is accepted:
 * controllers/googleSignInController.js.
 */
const googleLogin = async (req, res) => {
  if (env.GOOGLE_SIGN_IN === 'direct') return require('./googleSignInController').exchange(req, res);
  const { fail } = require('../utils/envelope');
  const { verifyGoogleIdentity, IdentityError } = require('../utils/googleIdentity');
  try {
    const body = req.body || {};
    const rawToken = typeof body.idToken === 'string' && body.idToken ? body.idToken : body.accessToken;
    if (typeof rawToken !== 'string' || !rawToken) {
      return fail(res, 400, 'Google ID token is required');
    }

    const refuse = (reason, accountId) => refuseGoogle(req, res, reason, accountId);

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

    return await signInGoogleIdentity(req, res, identity, { refuse });
  } catch (error) {
    return googleFailed(req, res, error);
  }
};

/** Something broke on the way: no reason in the answer. */
const googleFailed = (req, res, error) => {
  require('../utils/observability').captureException(error, { req });
  logger.error({ event: 'auth.google-login.failed', err: error }, 'Google sign-in failed');
  return require('../utils/envelope').fail(res, 500, GOOGLE_SIGN_IN_BROKEN);
};

/**
 * Every refused Google sign-in: one message, no session, a LOGIN_FAILED audit entry with the reason
 * (story 10.4). No email in the log line or the audit entry: the identity was not accepted, so its
 * email is not this person's to record. A direct sign-in keeps the reason in the audit entry only.
 */
const refuseGoogle = (req, res, reason, accountId = null, endpoint = '/api/auth/google-login') => {
  const direct = env.GOOGLE_SIGN_IN === 'direct';
  logger.info({ event: 'auth.google-login.refused', ...(!direct && { reason }) }, 'Google sign-in refused');
  Promise.resolve(auditLogger.logAction({
    userId: null,
    userEmail: null,
    userRole: null,
    action: AUDIT.LOGIN_FAILED,
    resource: 'authentication',
    resourceId: accountId,
    endpoint,
    method: 'POST',
    details: { reason, provider: 'google' },
    ip: clientIp(req),
    userAgent: (req.headers && req.headers['user-agent']) || 'Unknown',
  })).catch(() => {});
  return require('../utils/envelope').fail(res, 401, GOOGLE_SIGN_IN_REFUSED);
};

/**
 * The account of a checked Google identity, and its session. direct: { startedAtMs, linkTo }, for
 * GOOGLE_SIGN_IN=direct only (controllers/googleSignInController.js). There
 *   - linkTo is the signed-in client whose account the identity is linked to; else it is found;
 *   - a new login is made as every other one is (accountPasswords.makeLogin), so of two at the same
 *     moment one is made; whoever comes second looks again, once, and finds the first one's;
 *   - the session counts from the start of the request, so whatever ends sign-ins meanwhile ends it;
 *   - a picture is stored only where there is none.
 */
const signInGoogleIdentity = async (req, res, identity, { refuse, direct = null, again = false }) => {
  const { fail } = require('../utils/envelope');
  const secondLook = () => signInGoogleIdentity(req, res, identity, { refuse, direct, again: true });
  const broken = (message) => fail(res, 500, direct ? GOOGLE_SIGN_IN_BROKEN : message);
  const email = identity.email; // already trimmed and lower-cased
  const { subject: googleId } = identity;
  const { name, picture } = identity.profile;
  const { supabaseAdmin } = require('../config/supabase');

  const { findGoogleAccount, matchForLink, linkGoogleAccount, LinkChanged } = require('../services/googleAccountLink');
  let account = null; // the row the session is issued for
  let userRole = 'client';
  let profile = null;

  // Linked by the Google subject, never by email alone (story 10.4; AD-11).
  const linkTo = direct && direct.linkTo;
  const match = await (linkTo ? matchForLink(supabaseAdmin, linkTo, identity) : findGoogleAccount(supabaseAdmin, identity));
  if (match.refused) return refuse(match.refused, match.accountId || null);

  if (!match.none) {
    if (match.row && match.row.is_active === false) {
      if (direct) return refuse('switched-off', match.row.id);
      return fail(res, 401, 'This login has been switched off. Please contact Koott.');
    }
    let linked = match;
    if (match.link) {
      try {
        linked = await linkGoogleAccount(supabaseAdmin, match, identity, { picture });
      } catch (err) {
        if (err instanceof LinkChanged && direct && !linkTo && !again) return secondLook();
        if (err instanceof LinkChanged) return refuse('link-changed', match.row ? match.row.id : null);
        logger.error({ event: 'auth.google-login.link-failed', code: err && err.code }, 'Google sign-in: Google id not stored');
        return broken('Failed to create user account');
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
        const { users: _nested, ...clientFields } = withLoginEmail(linked.clientRow, account.email);
        profile = { ...account, ...clientFields };
      }
    }
    // Keep the picture on the account, as before (the Google id only changes when linked).
    const table = userRole === 'psychologist' ? 'psychologists' : 'users';
    const keep = direct && (!picture || account.profile_picture_url);
    const { error: updateError } = keep ? {} : await supabaseAdmin
      .from(table)
      .update({ profile_picture_url: picture })
      .eq('id', account.id);
    if (updateError) {
      logger.warn({ event: 'auth.google-login.update-failed', table, code: updateError.code }, 'Google sign-in: picture not saved on the account');
    }
  } else {
    // A new client: a users row, then its clients row, both holding the Google subject.
    const row = {
      email,
      role: 'client',
      google_id: googleId,
      profile_picture_url: picture,
      created_at: new Date().toISOString(),
    };
    const { row: madeUser, data: storedUser, taken, error: userError } = direct
      ? await passwords.makeLogin('users', row)
      : await supabaseAdmin.from('users').insert(row).select().single();
    if (taken) return again ? refuse('email-taken') : secondLook();
    const newUser = madeUser || storedUser;
    if (userError || !newUser) {
      if (userError && String(userError.code || '').includes('23505')) {
        return fail(res, 400, 'Account with this email already exists. Please try logging in instead.');
      }
      logger.error({ event: 'auth.google-login.create-user-failed', code: userError && userError.code }, 'Google sign-in: users row not created');
      return broken('Failed to create user account');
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
      return broken('Failed to create client account');
    }
    account = newUser;
    userRole = 'client';
    profile = { ...newUser, ...newClient };
  }

  const token = issueSession(req, res, { userId: account.id, role: userRole, ...(direct && { issuedAtMs: direct.startedAtMs }) });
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
    details: { role: userRole, provider: 'google', ...(direct && match.link && { linked: match.link.from }) },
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
        profile_picture_url: (direct && account.profile_picture_url) || picture,
        profile: require('../utils/helpers').withoutSecrets(profile),
      },
    }, 'Google login successful')
  );
};

/** The one answer to a token that does not verify (story 10.1, requirement 3). */
const GOOGLE_SIGN_IN_REFUSED = 'Google sign-in could not be verified. Please try again.';
const GOOGLE_SIGN_IN_BROKEN = 'Google authentication failed. Please try again.';

const TOO_MANY_WRONG = (until) => `Account temporarily locked due to too many failed login attempts. Please try again in ${limits.minutesUntil(until)} minute(s).`;

/**
 * POST /api/auth/login. One path for every refusal (story 5.10): a wrong password, one koott-b
 * does not accept, an account whose password was closed, one without a password and no account all do
 * the same work and get the same answer. What only some of them need (closing the account, the help
 * email) is done after the answer has gone out.
 */
const login = async (req, res) => {
  try {
    // A session counts from here, before the account is read: one made with the old password while
    // a new one is being stored is then older than that password's cutoff, and ends with it.
    const startedAtMs = Date.now();
    const { password } = req.body;
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const ip = req.ip || req.connection.remoteAddress;
    const address = clientIp(req);
    const forAudit = {
      userEmail: email,
      resource: 'authentication',
      endpoint: '/api/auth/login',
      method: 'POST',
      ip,
      userAgent: req.headers['user-agent'] || 'Unknown',
    };

    // The try is counted before the password is looked at, so many at the same moment are not one.
    const limitKey = limits.accountKey(email);
    const place = takePlace(res); // first: a full line is no wrong password, and not counted
    const [limit, account] = await Promise.all([limits.begin(limitKey, address), passwords.findSignInAccount(email)]);
    if (limit.blocked === 'address') {
      return res.status(429).json({
        error: 'Too many authentication attempts',
        message: 'Too many login attempts. Please try again in 15 minutes.',
        retryAfter: '15 minutes'
      });
    }
    if (limit.blocked) {
      return res.status(429).json(errorResponse(TOO_MANY_WRONG(limit.until), null, 429));
    }

    const row = account && account.row;
    const role = !account ? 'unknown' : account.table === 'psychologists' ? 'psychologist' : account.table === 'clients' ? 'client' : row.role;
    const check = await passwords.checkPassword(account, password, place, [email]);
    if (check.known) passwords.afterAnswer(res, () => passwords.refusedKnownPassword(account));
    if (!check.ok || !(await passwords.stillHolds(account))) {
      await auditLogger.logAction({
        ...forAudit,
        action: AUDIT.LOGIN_FAILED,
        userId: null,
        userRole: role,
        resourceId: row ? row.id : null,
        details: account ? { reason: 'Invalid password', role } : { reason: 'User not found' },
      }).catch((err) => console.error('Error logging failed login:', err));
      return res.status(401).json(errorResponse('Invalid email or password'));
    }

    // The right password: the count ends. Bookkeeping, not awaited.
    limits.succeeded(limitKey, address);

    // Offboarded or deactivated: the login is switched off.
    if (row.is_active === false) {
      return res.status(401).json(errorResponse(`This login has been switched off. Please contact Koott${role === 'psychologist' ? ' HR' : ''}.`));
    }

    auditLogger.logAction({ ...forAudit, action: AUDIT.LOGIN_SUCCESS, userId: row.id, userRole: role, resourceId: row.id, details: { role } })
      .catch((err) => console.error('Error logging successful login:', err));

    let profile = row;
    if (account.table === 'users' && role === 'client') {
      const { supabaseAdmin } = require('../config/supabase');
      const { data: client } = await supabaseAdmin.from('clients').select('*').eq('user_id', row.id).single();
      if (client) {
        const { users: _nested, ...clientFields } = withLoginEmail(client, row.email);
        profile = { ...row, ...clientFields };
      }
    }

    const token = issueSession(req, res, { userId: row.id, role, issuedAtMs: startedAtMs });
    // The same req.user authenticateToken builds: a therapist's few fields, a staff member's row.
    if (role === 'psychologist' && account.table === 'psychologists') {
      require('../middleware/auth').rememberSignedIn(token, {
        id: row.id, email: row.email, role, created_at: row.created_at, updated_at: row.updated_at,
      });
    } else if (role !== 'client') {
      require('../middleware/auth').rememberSignedIn(token, row);
    }

    // Session record in the background: no request needs it to exist (the auth middleware
    // checks token revocation), so the reply doesn't wait for it.
    sessionManager.createSession(row.id, token, ip, req.headers['user-agent'] || 'Unknown').catch((sessionError) => {
      auditLogger.logAction({
        ...forAudit,
        action: AUDIT.SESSION_CREATION_FAILED,
        userId: row.id, userRole: role, resourceId: row.id, details: { error: sessionError.message, userId: row.id },
      }).catch((err) => console.error('Error logging session creation failure:', err));
    });

    return res.json(
      successResponse({
        user: {
          id: row.id,
          email: row.email,
          role,
          profile_picture_url: account.table === 'psychologists' ? null : row.profile_picture_url,
          profile: require('../utils/helpers').withoutSecrets(profile)
        }
      }, 'Login successful')
    );
  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Login error:', error);
    return res.status(500).json(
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
        profile = withLoginEmail(client, req.user.email);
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

    // The row this person signs in with: a therapist's own, a login, or a client row from before.
    const account = await passwords.accountOf(req.user.role, userId);
    if (!account) return res.status(404).json(errorResponse('User not found'));

    const passwordErrors = await passwords.newPasswordErrorsFor(account, newPassword);
    if (passwordErrors.length) {
      return res.status(400).json(
        errorResponse('Password does not meet requirements', passwordErrors)
      );
    }

    // A count of its own: strangers who lock the sign-in do not lock this, and the other way round.
    const place = takePlace(res); // first: a full line is no wrong password, and not counted
    const limitKey = limits.changeKey(userId);
    const limit = await limits.begin(limitKey);
    if (limit.blocked) return res.status(429).json(errorResponse(TOO_MANY_WRONG(limit.until), null, 429));

    const check = await passwords.checkPassword(account, currentPassword, place);
    if (check.known) passwords.afterAnswer(res, () => passwords.refusedKnownPassword(account));
    if (!check.ok) {
      return res.status(400).json(
        errorResponse('Current password is incorrect')
      );
    }
    limits.succeeded(limitKey);

    // Every table at once, or none; every other session of this person ends with it.
    const set = await passwords.setPassword({ account, password: newPassword, reason: 'password_change', checked: true, place });
    if (!set.ok) {
      return set.reason === 'changed'
        ? res.status(400).json(errorResponse('Current password is incorrect'))
        : res.status(500).json(errorResponse('Failed to change password'));
    }
    auditSessionsRevoked(req, userId, req.user.role, 'password_change');
    // This browser gets a new cookie issued after the cutoff, so it stays signed in
    // (story 10.2, requirement 4).
    issueSession(req, res, { userId, role: req.user.role, issuedAtMs: set.cutoffMs + 1 });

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
 * unknown address, so it does not tell which emails have an account. Everyone who can sign in with
 * a password gets a code (story 5.10), at the address Koott has. The code is sent after the answer,
 * so the time taken does not tell either; a failure to send is logged (no email, no code), never
 * answered. The words wait for the review of the site's copy.
 */
const FORGOT_PASSWORD_MESSAGE = 'If this email belongs to a Koott client account, we have sent it a code to reset the password.';

const roleOf = ({ table, row }) => (table === 'psychologists' ? 'psychologist' : row.role || 'client');

const sendPasswordResetOTP = async (req, res) => {
  const logger = require('../utils/logger');
  try {
    const { email } = req.body;

    if (!email || typeof email !== 'string') {
      return res.status(400).json(
        errorResponse('Email is required')
      );
    }

    const account = await passwords.findSignInAccount(email);
    if (account && account.row.is_active !== false) {
      passwords.afterAnswer(res, () => passwords.sendReset(account));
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

const RESET_LINK_INVALID = 'This reset link is no longer valid. Please use "Forgot password" to get a new code.';

/**
 * POST /api/auth/reset-password: { email, otp, newPassword } with the code of "Forgot password", or
 * { token, newPassword } with the link of the help email (story 5.10; the token is what stands after
 * #reset= in it). For every role. The new password replaces the old one in every table at once,
 * earlier sign-ins and other codes and links end, and so does a lock from wrong passwords.
 */
const resetPassword = async (req, res) => {
  try {
    const { email, otp, token, newPassword } = req.body;

    if (!newPassword || (!token && (!email || !otp)) || (!token && typeof email !== 'string')) {
      return res.status(400).json(
        errorResponse('Email, OTP, and new password are required')
      );
    }

    const refused = (errors) => {
      if (!errors.length) return false;
      res.status(400).json(errorResponse('Password does not meet requirements', errors));
      return true;
    };
    // Before the code is used up, and by what was typed: this says nothing about the account.
    if (refused(passwords.newPasswordErrors(newPassword, token ? [] : [email]))) return undefined;

    const account = token ? await passwords.accountOfLink(token) : await passwords.findSignInAccount(email);
    const invalid = () => res.status(400).json(token
      ? errorResponse(RESET_LINK_INVALID, 'RESET_LINK_INVALID')
      // One answer, whatever is wrong with the code or the email: it says nothing about the account.
      : errorResponse('Invalid or expired OTP', 'INVALID_OTP'));
    const place = takePlace(res); // first: a full line costs no try of a code
    // Codes are kept under the address Koott has, which the typed one may write differently.
    const code = token ? null : await passwords.rightCode(account ? account.row.email : email.trim().toLowerCase(), otp);
    if (!account || (!token && !code)) return invalid();
    if (refused(await passwords.newPasswordErrorsFor(account, newPassword))) return undefined;

    const set = await passwords.setPassword({ account, link: token || null, code, password: newPassword, reason: 'password_reset', place });
    if (!set.ok) {
      return ['link', 'code'].includes(set.reason)
        ? invalid()
        : res.status(500).json(errorResponse('Failed to reset password'));
    }
    auditSessionsRevoked(req, account.row.id, roleOf(account), 'password_reset');

    return res.json(
      successResponse(null, 'Password reset successfully')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Reset password error:', error);
    return res.status(500).json(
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
  auditSessionsRevoked(req, userId, role, reason);
  return result || {};
}

function auditSessionsRevoked(req, userId, role, reason) {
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
  resetPassword,
  forDirectGoogle: { refuseGoogle, googleFailed, signInGoogleIdentity }, // controllers/googleSignInController.js
};
