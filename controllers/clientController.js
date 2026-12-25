const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { clientMaySee, isVerifying, beingVerified } = require('../utils/refunds');
const { publicMessage } = require('../utils/envelope');
const {
  deriveSessionCount,
  ensureClientPackageRecord,
  assertClientPackageHasAvailableSlot,
  purchaseHasRoom,
  assignSessionToPurchase,
  comparePurchases,
  sessionsOf,
  purchaseWithoutPlanOf,
  readSessionsOf
} = require('../services/packageService');
const { 
  successResponse, 
  errorResponse,
  formatDate,
  formatTime,
  addMinutesToTime,
  maskPhoneNumber,
  withLoginEmail
} = require('../utils/helpers');
const availabilityService = require('../utils/availabilityCalendarService');
const meetLinkService = require('../utils/meetLinkService');
const { bookedMinutes, getMeetEventDurationMinutes, nextSessionType } = require('../utils/sessionMeetDuration');
const { freeNumber, missingNumbers } = require('../utils/packageRefunds');
const { sessionStart } = require('../utils/sessionCancel');
const { addDaysYmd, todayIst } = require('../utils/istDate');
const userInteractionLogger = require('../utils/userInteractionLogger');
const { ensureBookableTherapist } = require('../utils/bookableTherapist');
const { hasExpertise } = require('../utils/expertiseText');
const { bookingForAnswer } = require('../utils/bookingFor');
const { insertSessionRow, sessionOfPayment, recordPurchase, purchasedPackage, typeOfPaidSession } = require('../services/sessionCreationService');
const { withValidityDays, clientPackageValidity } = require('../utils/packageValidity');
const planPurchaseService = require('../services/planPurchaseService'); // story 8.2
const { fail } = require('../utils/envelope');
const {
  buildKoottSessionDescription,
  buildKoottSessionTitle,
  getClientDisplayName,
  getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');

// Get client profile
const getProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;

    let client = null;
    let error = null;

    // New system: client has user_id reference to users table
    if (userRole === 'client' && req.user.user_id) {
      // User ID in token is from users table, client has user_id
      // This means client profile is already loaded in req.user from middleware
      client = req.user;
    } else if (userRole === 'client') {
      // Try new system: lookup by user_id
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { data: clientByUserId, error: errorByUserId } = await supabaseAdmin
        .from('clients')
        .select('*')
        .eq('user_id', req.user.user_id)
        .single();

      if (clientByUserId && !errorByUserId) {
        client = clientByUserId;
      } else {
        // Fallback to old system: lookup by id (backward compatibility)
        const { data: clientById, error: errorById } = await supabaseAdmin
          .from('clients')
          .select('*')
          .eq('id', userId)
          .single();

        if (clientById && !errorById) {
          client = clientById;
        } else {
          error = errorByUserId || errorById;
        }
      }
    } else {
      error = { message: 'User is not a client' };
    }

    if (error || !client) {
      console.error('Get client profile error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch client profile')
      );
    }

    // Merge with user data if available
    const userData = {
      id: req.user.id,
      email: req.user.email,
      role: req.user.role,
      profile_picture_url: req.user.profile_picture_url,
      google_id: req.user.google_id
    };

    res.json(
      successResponse({ ...userData, ...withLoginEmail(client, req.user.email) })
    );

  } catch (error) {
    console.error('Get client profile error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching profile')
    );
  }
};

/**
 * Get a usable payment credit for the authenticated client by transaction ID.
 * Used when a payment succeeded but the original slot was taken by someone else.
 */
const getPaymentCredit = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { transactionId } = req.params;

    if (!transactionId) {
      return res.status(400).json(
        errorResponse('Transaction ID is required')
      );
    }

    if (userRole !== 'client') {
      return res.status(403).json(
        errorResponse('Only clients can access payment credits')
      );
    }

    // Multi-strategy lookup: new system uses user_id, legacy uses id
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let client = null;
    let clientError = null;
    const { data: clientByUserId, error: errorByUserId } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('user_id', userId)
      .single();
    if (clientByUserId && !errorByUserId) {
      client = clientByUserId;
    } else {
      const { data: clientById, error: errorById } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('id', userId)
        .single();
      if (clientById && !errorById) {
        client = clientById;
      } else {
        clientError = errorByUserId || errorById;
      }
    }

    if (clientError || !client) {
      console.error('Client profile not found for credit lookup:', clientError);
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    const clientId = client.id;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: payment, error: paymentError } = await supabaseAdmin
      .from('payments')
      .select('id, client_id, psychologist_id, amount, status, transaction_id, session_id, session_type, razorpay_payment_id')
      .eq('transaction_id', transactionId)
      .eq('client_id', clientId)
      .single();

    if (paymentError || !payment) {
      console.error('Payment credit not found:', paymentError);
      return res.status(404).json(
        errorResponse('Payment credit not found')
      );
    }

    // Treat as credit only if payment is still pending, has a Razorpay payment id and no session yet
    if (payment.status !== 'pending' || !payment.razorpay_payment_id || payment.session_id) {
      return res.status(400).json(
        errorResponse('This payment cannot be used as a session credit')
      );
    }

    return res.json(
      successResponse(
        {
          payment_id: payment.id,
          transaction_id: payment.transaction_id,
          psychologist_id: payment.psychologist_id,
          amount: payment.amount,
          session_type: payment.session_type || 'Individual Session',
          status: payment.status
        },
        'Payment credit fetched successfully'
      )
    );
  } catch (error) {
    console.error('Get payment credit error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching payment credit')
    );
  }
};

// Update client profile
const updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    
    // HIGH-RISK FIX: Mass assignment protection - explicit allowlist
    // child_name / child_age intentionally NOT in this list — Koott is not a child-focused
    // platform; any such fields in the request body are silently dropped.
    // client_message is what the booking flow's "Notes to your therapist" sheet
    // writes: a line the client wants their therapist to read before the session.
    // time_zone, preferred_language and the two reminder switches are what the Koott 2.0
    // account screen offers (migration 0034); each is checked below before it is saved.
    const allowedFields = ['first_name', 'last_name', 'phone_number', 'client_message'];
    const updateData = {};
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    });

    // A zone we cannot resolve is refused rather than stored: every session time on the
    // client's screens is drawn in it, so a bad value would mis-state appointments.
    if (req.body.time_zone !== undefined) {
      const zone = String(req.body.time_zone || '').trim();
      if (zone) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: zone });
        } catch (_) {
          return res.status(400).json(errorResponse('That time zone is not one we recognise.'));
        }
        updateData.time_zone = zone;
      } else {
        updateData.time_zone = null;   // back to following the browser
      }
    }

    if (req.body.preferred_language !== undefined) {
      const LANGUAGES = ['Malayalam', 'English', 'Hindi', 'Tamil'];
      const want = String(req.body.preferred_language || '').trim();
      if (!want) updateData.preferred_language = null;
      else {
        const match = LANGUAGES.find((l) => l.toLowerCase() === want.toLowerCase());
        if (!match) return res.status(400).json(errorResponse('Please choose one of the languages offered.'));
        updateData.preferred_language = match;
      }
    }

    ['reminder_whatsapp', 'reminder_email'].forEach((field) => {
      if (req.body[field] !== undefined) updateData[field] = req.body[field] !== false && req.body[field] !== 'false';
    });

    // Migration 0034 may not have been run yet. Rather than fail the whole save, the
    // three columns it adds are dropped from the update until they are there.
    const newIn0034 = ['preferred_language', 'reminder_whatsapp', 'reminder_email'];
    if (newIn0034.some((f) => updateData[f] !== undefined)) {
      const ready = await require('../utils/schemaReady').schemaReady('clients', newIn0034.join(', '));
      if (!ready) newIn0034.forEach((f) => delete updateData[f]);
    }

    // Handle optional last_name - allow clearing it
    if (updateData.last_name !== undefined) {
      if (updateData.last_name === null || updateData.last_name === '' || updateData.last_name.trim() === '') {
        // User wants to clear it - set to empty string
        updateData.last_name = '';
      } else {
        // Trim whitespace if provided
        updateData.last_name = updateData.last_name.trim();
      }
    }
    // If last_name is not in updateData, preserve existing value (don't update it)

    // Child fields removed — Koott does not collect child info.
    // Any child_name/child_age in req.body was already dropped by the allowedFields filter above.

    // Use supabaseAdmin to bypass RLS
    const { supabaseAdmin } = require('../config/supabase');

    let client = null;
    let error = null;
    let lastErrorDetails = null;

    if (userRole === 'client') {
      // Attempt updates using different identifiers
      // Priority: 1) user_id (new system), 2) client_id (if available), 3) id as fallback for old system
      const updateAttempts = [
        // New system: client has user_id that references users table
        { column: 'user_id', value: userId },
        // If client_id is available, use it
        req.user.client_id ? { column: 'id', value: req.user.client_id } : null,
        // Old system fallback: try by id (for backward compatibility with old clients)
        { column: 'id', value: userId }
      ].filter(Boolean);

      console.log('Update attempts:', updateAttempts);
      console.log('Update data:', updateData);

      for (const attempt of updateAttempts) {
        try {
          // First check if client exists
          const { data: existingClient, error: checkError } = await supabaseAdmin
            .from('clients')
            .select('*')
            .eq(attempt.column, attempt.value)
            .single();

          if (checkError && checkError.code !== 'PGRST116') {
            console.error(`Error checking client existence (${attempt.column}=${attempt.value}):`, checkError);
            lastErrorDetails = { attempt, error: checkError };
            continue;
          }

          if (!existingClient) {
            console.log(`Client not found with ${attempt.column}=${attempt.value}`);
            lastErrorDetails = { attempt, error: { message: 'Client not found' } };
            continue;
          }

          const updatePayload = {
            ...updateData,
            updated_at: new Date().toISOString()
          };

          const { data: updatedClient, error: updateError } = await supabaseAdmin
            .from('clients')
            .update(updatePayload)
            .eq(attempt.column, attempt.value)
            .select('*')
            .single();

          if (!updateError && updatedClient) {
            client = updatedClient;
            error = null;
            lastErrorDetails = null;
            break;
          }
          if (updateError) {
            error = updateError;
            lastErrorDetails = { attempt, error: updateError };
            console.error(`Update error (${attempt.column}=${attempt.value}):`, updateError);
          }
        } catch (attemptError) {
          error = attemptError;
          lastErrorDetails = { attempt, error: attemptError };
          console.error(`Exception during update attempt (${attempt.column}=${attempt.value}):`, attemptError);
        }
      }
    } else {
      error = { message: 'User is not a client' };
    }

    if (error || !client) {
      const errorMessage = error?.message || 'Unknown error';
      const errorCode = error?.code || 'UNKNOWN_ERROR';
      const errorDetails = lastErrorDetails 
        ? `Failed with ${lastErrorDetails.attempt?.column}=${lastErrorDetails.attempt?.value}: ${lastErrorDetails.error?.message || errorMessage}`
        : errorMessage;
      
      // Sanitize updateData to remove PII
      const sanitizeUpdateData = (data) => {
        if (!data || typeof data !== 'object') return {};
        const sanitized = {};
        const sensitiveKeys = ['first_name', 'last_name', 'phone_number', 'email', 'ssn', 'social_security_number'];
        Object.keys(data).forEach(key => {
          if (sensitiveKeys.includes(key)) {
            sanitized[key] = '[REDACTED]';
          } else {
            sanitized[key] = data[key];
          }
        });
        return sanitized;
      };
      
      const sanitizedUpdateData = sanitizeUpdateData(updateData);
      
      console.error('Update client profile error:', {
        error,
        errorCode,
        errorMessage,
        lastErrorDetails,
        userId,
        userRole,
        updateData: sanitizedUpdateData
      });
      
      return res.status(500).json(
        errorResponse(
          'Failed to update client profile',
          {
            message: errorMessage,
            code: errorCode,
            details: errorDetails
          }
        )
      );
    }

    // The signed-in user is cached for a few minutes (middleware/auth.js), and
    // getProfile answers from that copy — so without this, a setting the client just
    // saved reads back as the old one until the cache expires.
    try {
      require('../utils/cache').globalCache.delete(`auth_user:${userId}`);
    } catch (_) { /* a cache miss is not worth failing the save over */ }

    res.json(
      successResponse(client, 'Profile updated successfully')
    );

  } catch (error) {
    console.error('Update client profile exception:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating profile')
    );
  }
};

/* 0035 adds psychologists.office_address / office_maps_url, where an in-person
   session is held. The client session endpoints ask for them through the
   psychologist join; until 0035 is run that select fails with 42703 (undefined
   column), and the handlers retry without them so the request never fails. */
const OFFICE_COLUMNS = `,
            office_address,
            office_maps_url`;
const isMissingColumn = (error) => error?.code === '42703';

// An in-person session with an office address carries it as `location`.
const withLocation = (session) => {
  const address = session?.psychologist?.office_address;
  if (session?.session_place === 'in_person' && typeof address === 'string' && address.trim()) {
    session.location = {
      address: address.trim(),
      maps_url: session.psychologist.office_maps_url?.trim() || null
    };
  }
  return session;
};

// Get client sessions
/**
 * Marks sessions with the requests still open for them, in place (list and single reads alike):
 *   cancel_request  { status: 'pending', requested_at }  a client cancellation waiting for
 *                   Operations (client cancelled within 24 h): "Cancellation requested"
 *   change_request  { kind, requested_at }  a cancel / reschedule / switch request sent to
 *                   Operations (an open task): "Request sent"
 * A table that isn't set up yet means no badges, never an error.
 */
async function attachOpenRequests(sessions) {
  const ids = (sessions || []).map((x) => x?.id).filter(Boolean);
  if (!ids.length) return;
  try {
    const { data: reqs } = await supabaseAdmin.from('refund_requests').select('session_id, status, created_at, source')
      .in('session_id', ids).eq('source', 'client_request').in('status', ['pending', 'failed', 'processing']);
    const byS = new Map((reqs || []).map((r) => [r.session_id, r]));
    sessions.forEach((x) => { const r = x && byS.get(x.id); if (r) x.cancel_request = { status: 'pending', requested_at: r.created_at }; });
  } catch (_) { /* table not set up yet: no badges */ }
  try {
    const open = await require('../utils/clientRequests').openRequestsFor(ids);
    sessions.forEach((x) => { const r = x && open.get(x.id); if (r) x.change_request = r; });
  } catch (_) { /* tasks not set up yet: no badges */ }
}

const getSessions = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { status } = req.query;
    const { page, limit } = require('../utils/listPaging').pageOf(req.query, 5); // numbers

    // Determine client ID based on system (new or old)
    // For new system: req.user.id is users.id, use req.user.client_id (set by middleware)
    // For old system: req.user.id is already clients.id
    let clientId = req.user.client_id || userId;

    // Check if sessions table exists and has proper relationships
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    try {
      // Handle "upcoming" and "pending" status specially (requires date/time filtering)
      const isUpcomingFilter = status === 'upcoming';
      const isPendingFilter = status === 'pending';

      // Built as a function so the select can be retried without the 0035 columns.
      const buildQuery = (officeColumns) => {
        let query = supabaseAdmin
          .from('sessions')
          .select(`
            *,
            client:clients(
              id,
              first_name,
              last_name,
              child_name,
              child_age,
              phone_number,
              user:users(
                email
              )
            ),
            psychologist:psychologists!sessions_psychologist_id_fkey(
              id,
              first_name,
              last_name,
              area_of_expertise,
              designation,
              profile_picture_url${officeColumns}
            ),
            booked_package:packages(package_type)
          `)
          .eq('client_id', clientId);

        if (status === 'cancelled') {
          // Cancel writes 'canceled' (utils/sessionCancel.js); older rows say 'cancelled'
          query = query.in('status', ['cancelled', 'canceled']);
        } else if (status && !isUpcomingFilter && !isPendingFilter) {
          // Regular status filter
          query = query.eq('status', status);
        } else if (isUpcomingFilter) {
          // For upcoming: exclude sessions that won't happen. Cancel writes 'canceled',
          // older rows say 'cancelled', and a refunded cancellation becomes 'refunded'.
          query = query.not('status', 'in', '(completed,cancelled,canceled,refunded,no_show,noshow)');
          // Also filter by date: from yesterday in India on, as one that began before midnight may
          // still be running; those over are taken out below.
          query = query.gte('scheduled_date', addDaysYmd(todayIst(), -1));
        } else if (isPendingFilter) {
          // For pending: sessions that are expired but not marked as completed/cancelled/no_show
          // Include booked, scheduled, rescheduled, reschedule_requested statuses
          query = query.in('status', ['booked', 'scheduled', 'rescheduled', 'reschedule_requested']);
        }

        // Ordering: upcoming sessions by nearest first, others by most recent first
        if (isUpcomingFilter) {
          query = query.order('scheduled_date', { ascending: true })
                       .order('scheduled_time', { ascending: true });
        } else {
          query = query.order('scheduled_date', { ascending: false });
        }
        return query.order('id'); // sessions of one day keep their place between pages
      };

      // For upcoming and pending, fetch a larger batch to filter properly, then paginate client-side
      // For regular queries, use standard pagination
      let sessions, upcomingTotalCount, sessionsCount = 0;
      if (isUpcomingFilter || isPendingFilter) {
        // Fetch larger batch for upcoming (configurable to avoid silent truncation)
        const fetchLimit = env.SESSIONS_UPCOMING_FETCH_LIMIT;
        let { data: allSessions, error } = await buildQuery(OFFICE_COLUMNS).limit(fetchLimit);
        if (isMissingColumn(error)) {
          console.warn('⚠️ psychologists.office_address/office_maps_url missing — run migration 0035; sessions load without a location');
          ({ data: allSessions, error } = await buildQuery('').limit(fetchLimit));
        }

        if (error) {
          throw error;
        }
        
        // Filter out expired sessions client-side (can't do complex time math in SQL easily)
        const now = Date.now();
        const filteredSessions = (allSessions || []).filter(session => {
          if (!session.scheduled_date || !session.scheduled_time) {
            return false;
          }
          
          // Its end: the start in India time, plus its booked length
          const endsAt = sessionStart(session).getTime() + bookedMinutes({
            packageType: session.booked_package?.package_type, sessionType: session.session_type, durationMinutes: session.duration_minutes,
          }) * 60000;
          
          if (isUpcomingFilter) {
            // For upcoming: only include if session hasn't ended yet
            return endsAt > now;
          } else if (isPendingFilter) {
            // For pending: only include if session has ended (expired) but not marked as completed
            return endsAt < now;
          }
          return false;
        });
        
        // Sort: upcoming by nearest first, pending by most recent first
        if (isUpcomingFilter) {
          filteredSessions.sort((a, b) => sessionStart(a) - sessionStart(b));
        } else if (isPendingFilter) {
          // Sort pending by most recent first (oldest expired sessions first)
          filteredSessions.sort((a, b) => sessionStart(b) - sessionStart(a)); // Most recent first
        }
        
        // Store total count for pagination; detect potential truncation
        upcomingTotalCount = filteredSessions.length;
        if (allSessions && allSessions.length >= fetchLimit) {
          console.warn(`⚠️ Sessions upcoming/pending fetch may be truncated (fetched ${fetchLimit}, consider increasing SESSIONS_UPCOMING_FETCH_LIMIT)`);
        }

        // Apply pagination after filtering
        const offset = (page - 1) * limit;
        sessions = filteredSessions.slice(offset, offset + limit).map((session) => {
          if (session?.client) {
            if (!session.client.user) session.client.user = {};
            if (!session.client.user.email && req.user?.email) {
              session.client.user.email = req.user.email;
            }
          }
          return session;
        });
      } else {
        // Regular pagination for non-upcoming
        // First get total count for pagination
        const countQuery = supabaseAdmin
          .from('sessions')
          .select('*', { count: 'exact', head: true })
          .eq('client_id', clientId)
          .eq('status', status);
        const { count: totalSessionsCount, error: countError } = await countQuery;
        if (countError) throw countError;
        sessionsCount = totalSessionsCount || 0;
        
        // Then get paginated results
        const offset = (page - 1) * limit;
        let { data: fetchedSessions, error } = await buildQuery(OFFICE_COLUMNS).range(offset, offset + limit - 1);
        if (isMissingColumn(error)) {
          console.warn('⚠️ psychologists.office_address/office_maps_url missing — run migration 0035; sessions load without a location');
          ({ data: fetchedSessions, error } = await buildQuery('').range(offset, offset + limit - 1));
        }
        
        if (error) {
          throw error;
        }
        
        sessions = (fetchedSessions || []).map((session) => {
          if (session?.client) {
            if (!session.client.user) session.client.user = {};
            if (!session.client.user.email && req.user?.email) {
              session.client.user.email = req.user.email;
            }
          }
          return session;
        });
        upcomingTotalCount = null; // Not applicable for non-upcoming
      }

      // Also fetch assessment sessions (run in parallel with package fetching for better performance)
      // Only fetch if status filter allows (to reduce unnecessary queries)
      let assessmentSessions = [];
      const shouldFetchAssessments = !status || ['upcoming', 'completed', 'cancelled', 'rescheduled', 'pending'].includes(status);
      
      if (shouldFetchAssessments) {
      try {
        let assessQuery = supabaseAdmin
          .from('assessment_sessions')
          .select(`
            id,
            assessment_id,
            assessment_slug,
            psychologist_id,
            scheduled_date,
            scheduled_time,
            status,
            amount,
            payment_id,
            created_at,
            assessment:assessments(
              id,
              slug,
              hero_title,
              seo_title
            ),
            psychologist:psychologists(
              id,
              first_name,
              last_name,
              area_of_expertise,
              designation,
              profile_picture_url
            )
          `)
          .eq('client_id', clientId);
        
          if (status && status !== 'upcoming') {
            // For non-upcoming, apply status filter directly
            assessQuery = assessQuery.eq('status', status);
          } else if (status === 'upcoming') {
            // For upcoming, exclude completed/cancelled
            assessQuery = assessQuery.not('status', 'in', '(completed,cancelled,no_show,noshow)');
            assessQuery = assessQuery.gte('scheduled_date', addDaysYmd(todayIst(), -1)); // as above
        }
        
        const { data: assessData } = await assessQuery.order('scheduled_date', { ascending: false });
        
          // For upcoming, filter out expired assessment sessions
          if (status === 'upcoming' && assessData) {
            assessmentSessions = (assessData || []).filter(a => {
              if (!a.scheduled_date || !a.scheduled_time) return false;
              return sessionStart(a).getTime() + bookedMinutes() * 60000 > Date.now();
            }).map(a => ({
              ...a,
              session_type: 'assessment',
              type: 'assessment',
              booking_for: null // story 3.14: the same key as the session rows
            }));
          } else {
        // Transform assessment sessions to match session format
        assessmentSessions = (assessData || []).map(a => ({
          ...a,
          session_type: 'assessment',
          type: 'assessment',
          booking_for: null // story 3.14: the same key as the session rows
        }));
          }
      } catch (assessError) {
        console.log('Assessment sessions fetch error (non-blocking):', assessError);
      }
      }

      // Fetch package information for sessions that have package_id (optimized batch query)
      const packageIds = [...new Set((sessions || []).map(s => s.package_id).filter(Boolean))];
      let packagesMap = {};
      let sessionNumberMap = {};
      
      if (packageIds.length > 0) {
          try {
          const { data: packagesData, error: packagesError } = await supabaseAdmin
              .from('packages')
              .select('id, package_type, price, description, session_count')
            .in('id', packageIds);
            
          if (!packagesError && packagesData) {
            packagesMap = packagesData.reduce((acc, pkg) => {
              acc[pkg.id] = pkg;
              return acc;
            }, {});
            
            const { data: allPackageSessions, error: sessionsError } = await supabaseAdmin
                .from('sessions')
              .select('id, package_id, status, created_at')
              .in('package_id', packageIds)
                .eq('client_id', clientId)
              .order('created_at', { ascending: true });
              
            if (!sessionsError && allPackageSessions) {
              const completedCounts = {};
              const counterByPackage = {};
              allPackageSessions.forEach(s => {
                if (s.package_id) {
                  if (s.status === 'completed') {
                    completedCounts[s.package_id] = (completedCounts[s.package_id] || 0) + 1;
                  }
                  counterByPackage[s.package_id] = (counterByPackage[s.package_id] || 0) + 1;
                  sessionNumberMap[s.id] = counterByPackage[s.package_id];
                }
              });
              
              Object.keys(packagesMap).forEach(pkgId => {
                const pkg = packagesMap[pkgId];
                const totalSessions = pkg.session_count || 0;
                const completedSessions = completedCounts[pkgId] || 0;
                pkg.completed_sessions = completedSessions;
                pkg.total_sessions = totalSessions;
                pkg.remaining_sessions = Math.max(totalSessions - completedSessions, 0);
              });
            } else if (sessionsError) {
              console.error('❌ Error fetching package sessions for progress:', sessionsError);
              Object.keys(packagesMap).forEach(pkgId => {
                const pkg = packagesMap[pkgId];
                const totalSessions = pkg.session_count || 0;
                pkg.completed_sessions = 0;
                pkg.total_sessions = totalSessions;
                pkg.remaining_sessions = totalSessions;
              });
            }
            }
          } catch (err) {
          console.log('Error fetching packages:', err);
        }
      }
      
      // Attach package data + session_number to sessions
      const sessionsWithPackages = (sessions || []).map(session => {
        withLocation(session);
        delete session.booked_package; // read for its length only
        // Who the session is for, when not the client (story 3.14; null = the client).
        session.booking_for = bookingForAnswer(session.booking_for);
        if (session.package_id && packagesMap[session.package_id]) {
          session.package = { ...packagesMap[session.package_id] };
          if (sessionNumberMap[session.id]) {
            session.package.session_number = sessionNumberMap[session.id];
          }
        }
        return session;
      });

      // Combine regular sessions and assessment sessions
      // Upcoming by nearest, the others by most recent
      let allSessions = [...(sessionsWithPackages || []), ...assessmentSessions];
      const startsAt = (s) => sessionStart(s)?.getTime() || 0; // India time
      allSessions = allSessions.sort((a, b) => (isUpcomingFilter ? startsAt(a) - startsAt(b) : startsAt(b) - startsAt(a)));

      // Calculate total count for pagination
      // Assessment sessions are already filtered for upcoming, so just use length
      // For non-upcoming, get assessment count separately
      let assessmentCount = 0;
      if (!isUpcomingFilter && status && shouldFetchAssessments) {
        try {
          const { count: assessCount } = await supabaseAdmin
            .from('assessment_sessions')
            .select('*', { count: 'exact', head: true })
            .eq('client_id', clientId)
            .eq('status', status);
          assessmentCount = assessCount || 0;
        } catch (countError) {
          // If count query fails, use length of fetched assessment sessions as fallback
          assessmentCount = assessmentSessions.length;
        }
      } else {
        assessmentCount = assessmentSessions.length;
      }
      
      const totalCount = isUpcomingFilter 
        ? (upcomingTotalCount || 0) + assessmentSessions.length
        : (sessionsCount + assessmentCount);

      await attachOpenRequests(allSessions);
      await require('../utils/attachSessionMinutes').attachSessionMinutes(allSessions);

      res.json(
        successResponse({
          sessions: allSessions,
          pagination: {
            page: parseInt(page),
            limit: parseInt(limit),
            total: totalCount
          }
        })
      );

    } catch (dbError) {
      // If there's any database error, return empty sessions for new clients
      console.log('Database error in sessions query, returning empty sessions for new client:', dbError.message);
      return res.json(
        successResponse({
          sessions: [],
          pagination: {
            page: parseInt(page),
            limit: parseInt(limit),
            total: 0
          }
        })
      );
    }

  } catch (error) {
    console.error('Get client sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching sessions')
    );
  }
};

// Book a new session
const bookSession = async (req, res) => {
  try {
    console.log('🚀 Starting session booking process...');
    const { psychologist_id, package_id, scheduled_date, scheduled_time, price, session_mode, session_place } = req.body;

    // Validate required fields
    if (!psychologist_id || !scheduled_date || !scheduled_time) {
      // Log booking failure
      await userInteractionLogger.logBooking({
        userId: req.user.id,
        userRole: req.user.role,
        psychologistId: psychologist_id,
        packageId: package_id,
        scheduledDate: scheduled_date,
        scheduledTime: scheduled_time,
        price,
        status: 'failure',
        error: new Error('Missing required fields')
      });
      
      return res.status(400).json(
        errorResponse('Missing required fields: psychologist_id, scheduled_date, scheduled_time')
      );
    }

    // Get client_id from authenticated user
    const userId = req.user.id;
    const userRole = req.user.role;

    // Check if user is a client
    if (userRole !== 'client') {
      return res.status(403).json(
        errorResponse('Only clients can book sessions')
      );
    }

    // Get client profile: try user_id first (new system), then id (legacy)
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let client = null;
    let clientError = null;
    const { data: clientByUserId, error: errorByUserId } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('user_id', userId)
      .single();
    if (clientByUserId && !errorByUserId) {
      client = clientByUserId;
    } else {
      const { data: clientById, error: errorById } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('id', userId)
        .single();
      if (clientById && !errorById) {
        client = clientById;
      } else {
        clientError = errorByUserId || errorById;
      }
    }

    if (clientError || !client) {
      console.error('Client profile not found:', clientError);
      return res.status(404).json(
        errorResponse('Client profile not found. Please complete your profile first.')
      );
    }

    const clientId = client.id;

    console.log('🔍 Step 1: Client validation');
    console.log('   - Client ID:', clientId);
    console.log('   - User ID:', userId);
    console.log('   - User Role:', userRole);

    // Step 2: Package validation
    console.log('🔍 Step 2: Package validation');
    console.log('📦 Package ID provided:', package_id);
    console.log('📦 Package ID type:', typeof package_id);
    console.log('📦 Package ID truthiness:', !!package_id);

    let packageData = null;

    // Only validate package if package_id is provided and not null/undefined (and not individual)
    if (package_id && package_id !== 'null' && package_id !== 'undefined' && package_id !== 'individual') {
      console.log('📦 Validating package...');
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { data: packageDataResult, error: packageError } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('id', package_id)
        .eq('psychologist_id', psychologist_id)
        .single();

      console.log('📦 Package lookup result:', packageDataResult);
      console.log('📦 Package lookup error:', packageError);

      if (!packageDataResult) {
        console.log('❌ Package validation failed');
        return res.status(400).json(
          errorResponse('Package not found or does not belong to this psychologist')
        );
      }

      packageData = packageDataResult;
      console.log('✅ Package validation passed');

      const quotaCheck = await assertClientPackageHasAvailableSlot(
        supabaseAdmin,
        clientId,
        packageData
      );
      if (!quotaCheck.ok) {
        return res.status(quotaCheck.httpStatus || 400).json(
          errorResponse(quotaCheck.message)
        );
      }
    } else {
      console.log('📦 No package validation needed (package_id not provided)');
    }

    // Step 3: Check if the time slot is available using availability service
    console.log('🔍 Step 3: Checking time slot availability...');
    const isAvailable = await availabilityService.isTimeSlotAvailable(
      psychologist_id, 
      scheduled_date, 
      scheduled_time
    );

    if (!isAvailable) {
      return res.status(400).json(
        errorResponse('This time slot is not available. Please select another time.')
      );
    }

    console.log('✅ Time slot is available');

    // Step 4: Get client and psychologist details for Google Calendar
    console.log('🔍 Step 4: Fetching user details for Google Calendar...');
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: clientDetails, error: clientDetailsError } = await supabaseAdmin
      .from('clients')
      .select(`
        first_name, 
        last_name, 
        child_name,
        phone_number,
        emergency_contact,
        user:users(email)
      `)
      .eq('id', clientId)
      .single();

    if (clientDetailsError || !clientDetails) {
      console.error('Error fetching client details:', clientDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch client details')
      );
    }

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: psychologistDetails, error: psychologistDetailsError } = await supabaseAdmin
      .from('psychologists')
      .select('first_name, last_name, email, phone, google_calendar_credentials')
      .eq('id', psychologist_id)
      .single();

    if (psychologistDetailsError || !psychologistDetails) {
      console.error('Error fetching psychologist details:', psychologistDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch psychologist details')
      );
    }

    console.log('✅ User details fetched successfully');

    // Step 5: Create Google Calendar event on the psychologist's calendar (OAuth) when connected,
    // with client + psychologist as attendees so invites appear in their Google Calendars.
    console.log('🔍 Step 5: Creating Google Calendar event...');
    let meetData = null;
    try {
      let creds = psychologistDetails.google_calendar_credentials;
      if (typeof creds === 'string') {
        try {
          creds = JSON.parse(creds);
        } catch (_) {
          creds = null;
        }
      }
      let userAuth = null;
      if (creds?.access_token) {
        userAuth = {
          access_token: creds.access_token,
          refresh_token: creds.refresh_token,
          expiry_date: creds.expiry_date
        };
        console.log('✅ Using psychologist Google Calendar OAuth for Meet + calendar event');
      } else {
        console.log('⚠️ Psychologist has no Google Calendar OAuth — Meet may use service account or fallback (not on their calendar)');
      }

      const clientUserEmail = Array.isArray(clientDetails.user)
        ? clientDetails.user[0]?.email
        : clientDetails.user?.email;
      const meetMinutes = getMeetEventDurationMinutes(packageData?.package_type);
      const clientName = getClientDisplayName(clientDetails, 'Client');
      const psychologistName = getPsychologistDisplayName(psychologistDetails);
      const sessionData = {
        summary: buildKoottSessionTitle({ clientName, psychologistName }),
        description: buildKoottSessionDescription({
          clientName,
          psychologistName,
          clientPhone: clientDetails?.phone_number,
        }),
        startDate: scheduled_date,
        startTime: scheduled_time,
        endTime: addMinutesToTime(scheduled_time, meetMinutes),
        clientEmail: clientUserEmail,
        psychologistEmail: psychologistDetails.email
      };

      const meetResult = await meetLinkService.generateSessionMeetLink(sessionData, userAuth);
      
      if (meetResult.success) {
        meetData = {
          meetLink: meetResult.meetLink,
          eventId: meetResult.eventId,
          calendarLink: meetResult.eventLink || null,
          method: meetResult.method,
          _refreshedTokens: meetResult.refreshedTokens || null
        };
        console.log('✅ Real Meet link created successfully:', meetResult);
      } else {
        meetData = {
          meetLink: meetResult.meetLink, // Fallback link
          eventId: null,
          calendarLink: null,
          method: 'fallback'
        };
        console.log('⚠️ Using fallback Meet link:', meetResult.meetLink);
      }
    } catch (meetError) {
      console.error('❌ Meet link creation failed:', meetError);
      // Continue without Meet link if it fails
      meetData = {
        meetLink: 'https://meet.google.com/new?hs=122&authuser=0',
        eventId: null,
        calendarLink: null,
        method: 'error'
      };
    }

    // Step 6: Create session record
    console.log('🔍 Step 6: Creating session record...');
    const sessionData = {
      client_id: clientId,
      psychologist_id,
      scheduled_date: formatDate(scheduled_date),
      scheduled_time: formatTime(scheduled_time),
      status: 'booked',
      google_calendar_event_id: meetData.eventId,
      google_meet_link: meetData.meetLink,
      google_calendar_link: meetData.calendarLink,
      price: price || (packageData?.price || 100), // Default to $100 for individual sessions
      original_scheduled_date: formatDate(scheduled_date)
    };

    // Only add package_id if it's provided and valid (not individual)
    if (package_id && package_id !== 'null' && package_id !== 'undefined' && package_id !== 'individual') {
      sessionData.package_id = package_id;
    }

    // How and where the session is held, which the Koott 2.0 booking flow asks
    // on its "Session mode" screen. Anything else the client sends is ignored.
    if (['video', 'audio', 'chat'].includes(session_mode)) sessionData.session_mode = session_mode;
    if (['online', 'in_person'].includes(session_place)) sessionData.session_place = session_place;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .insert([sessionData])
      .select('*')
      .single();

    /* 0033 adds session_mode and session_place. Until that migration is run the
       columns are not there, and a booking must not fail over the answer to one
       screen — so the row goes in without them and the booking goes through. */
    if (sessionError?.code === '42703' && (sessionData.session_mode || sessionData.session_place)) {
      console.warn('⚠️ sessions.session_mode/session_place missing — run migration 0033; booking without them');
      delete sessionData.session_mode;
      delete sessionData.session_place;
      ({ data: session, error: sessionError } = await supabaseAdmin
        .from('sessions')
        .insert([sessionData])
        .select('*')
        .single());
    }

    if (sessionError) {
      console.error('❌ Session creation failed:', sessionError);
      
      // Log booking failure
      await userInteractionLogger.logBooking({
        userId,
        userRole,
        psychologistId: psychologist_id,
        packageId: package_id,
        scheduledDate: scheduled_date,
        scheduledTime: scheduled_time,
        price,
        status: 'failure',
        error: sessionError
      });
      
      // Check if it's a unique constraint violation (double booking)
      if (sessionError.code === '23505' || 
          sessionError.message?.includes('unique') || 
          sessionError.message?.includes('duplicate')) {
        console.log('⚠️ Double booking detected - slot was just booked by another user');
        return res.status(409).json(
          Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
        );
      }
      
      return res.status(500).json(
        errorResponse('Failed to create session')
      );
    }

    console.log('✅ Session record created successfully');
    console.log('   - Session ID:', session.id);
    console.log('   - Status:', session.status);
    console.log('   - Price:', session.price);

    if (meetData?._refreshedTokens) {
      try {
        await supabaseAdmin
          .from('psychologists')
          .update({
            google_calendar_credentials: {
              access_token: meetData._refreshedTokens.access_token,
              refresh_token: meetData._refreshedTokens.refresh_token,
              expiry_date: meetData._refreshedTokens.expiry_date
            }
          })
          .eq('id', psychologist_id);
        console.log('✅ Persisted refreshed Google Calendar OAuth tokens for psychologist');
      } catch (tokenPersistErr) {
        console.error('⚠️ Failed to persist refreshed OAuth tokens:', tokenPersistErr.message);
      }
    }

    // Step 7: If this is a package purchase, create client package record
    if (packageData && packageData.session_count > 1 && packageData.id !== 'individual') {
      console.log('🔍 Step 7: Creating client package record...');
      console.log('📦 Package details:', packageData);
      
      try {
        const clientPackageData = {
          client_id: clientId,
          psychologist_id,
          package_id: packageData.id,
          package_type: packageData.package_type,
          total_sessions: packageData.session_count,
          remaining_sessions: packageData.session_count - 1, // First session already booked
          total_amount: packageData.price,
          amount_paid: packageData.price,
          status: 'active',
          purchased_at: new Date().toISOString(),
          first_session_id: session.id
        };

        // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
        const { data: newPurchase, error: clientPackageError } = await supabaseAdmin
          .from('client_packages')
          .insert([clientPackageData])
          .select('*')
          .single();

        if (clientPackageError) {
          console.error('❌ Client package creation failed:', clientPackageError);
          // Continue even if client package creation fails
        } else {
          // First session of this purchase: its group id is the purchase id.
          await assignSessionToPurchase(session.id, newPurchase);
          console.log('✅ Client package record created successfully');
          console.log('   - Remaining sessions:', packageData.session_count - 1);
        }
      } catch (packageError) {
        console.error('❌ Exception while creating client package:', packageError);
        // Continue even if client package creation fails
      }
    }

    // Step 8: Send email + WhatsApp notifications
    console.log('🔍 Step 8: Sending email notifications...');
    try {
      const emailService = require('../utils/emailService');
      
      const clientName = getClientDisplayName(clientDetails, 'Client');
      const psychologistName = `${psychologistDetails.first_name} ${psychologistDetails.last_name}`.trim();

      await emailService.sendSessionConfirmation({
        clientEmail: clientDetails.user?.email || 'client@placeholder.com',
        psychologistEmail: psychologistDetails?.email || 'psychologist@placeholder.com',
        clientName,
        psychologistName,
        sessionId: session.id,
        scheduledDate: scheduled_date,
        scheduledTime: scheduled_time,
        meetLink: meetData.meetLink,
        googleCalendarEventId: meetData.eventId,
        price: session.price,
        // meetMinutes is scoped to the Meet-creation block above; recompute here
        durationMinutes: getMeetEventDurationMinutes(packageData?.package_type)
      });

      console.log('✅ Email notifications sent successfully');

      // WhatsApp notifications via Interakt (best-effort, non-blocking)
      try {
        console.log('📱 Sending WhatsApp notifications via Interakt...');
        const whatsapp = require('../utils/whatsapp');

        // Send WhatsApp to client → booking_confirmation_v1
        const clientPhone = clientDetails.phone_number || null;
        if (clientPhone && meetData?.meetLink) {
          const clientWaResult = await whatsapp.sendBookingConfirmation(clientPhone, { event: { session: session.id, therapist: psychologist_id },
            clientName: getClientDisplayName(clientDetails, 'Client'),
            psychologistName,
            date: scheduled_date,
            time: scheduled_time,
            meetLink: meetData.meetLink,
          });
          if (clientWaResult?.success) {
            console.log('✅ WhatsApp confirmation sent to client via UltraMsg');
            
            // Log WhatsApp success
            const maskedClientPhone = maskPhoneNumber(clientPhone);
            await userInteractionLogger.logInteraction({
              userId,
              userRole,
              action: 'whatsapp_client_booking',
              status: 'success',
              details: {
                sessionId: session.id,
                maskedClientPhone: maskedClientPhone,
                messageId: clientWaResult.data?.msgId
              }
            });
          } else if (clientWaResult?.skipped) {
            const skipReason = clientWaResult.reason || 'Unknown reason';
            console.log('ℹ️ Client WhatsApp skipped:', skipReason);
            
            // Log WhatsApp skip with reason
            const maskedClientPhone = maskPhoneNumber(clientPhone);
            await userInteractionLogger.logInteraction({
              userId,
              userRole,
              action: 'whatsapp_client_booking',
              status: 'skipped',
              details: {
                sessionId: session.id,
                maskedClientPhone: maskedClientPhone,
                skipReason: skipReason
              }
            });
          } else {
            const failureReason = clientWaResult?.error?.message || 
                                 clientWaResult?.error || 
                                 clientWaResult?.reason || 
                                 'Unknown WhatsApp API error';
            console.warn('⚠️ Client WhatsApp send failed:', failureReason);
            
            // Log WhatsApp failure with detailed reason
            const maskedClientPhone = maskPhoneNumber(clientPhone);
            await userInteractionLogger.logInteraction({
              userId,
              userRole,
              action: 'whatsapp_client_booking',
              status: 'failure',
              details: {
                sessionId: session.id,
                maskedClientPhone: maskedClientPhone,
                failureReason: failureReason,
                errorDetails: clientWaResult?.error || clientWaResult
              },
              error: clientWaResult?.error || new Error(failureReason)
            });
          }
        } else {
          const skipReason = !clientPhone ? 'No client phone number' : 'No Google Meet link available';
          console.log('ℹ️ No client phone or meet link; skipping client WhatsApp');
          
          // Log WhatsApp skip with reason
          const maskedClientPhone = maskPhoneNumber(clientPhone);
          await userInteractionLogger.logInteraction({
            userId,
            userRole,
            action: 'whatsapp_client_booking',
            status: 'skipped',
            details: {
              sessionId: session.id,
              maskedClientPhone: maskedClientPhone,
              hasMeetLink: !!meetData?.meetLink,
              skipReason: skipReason
            }
          });
        }

        // Send WhatsApp to therapist → therapistconfirmation
        const psychologistPhone = psychologistDetails.phone || null;
        if (psychologistPhone && meetData?.meetLink) {
          const psychologistWaResult = await whatsapp.sendSessionNotificationPsychologist(psychologistPhone, { event: { session: session.id, therapist: psychologist_id },
            therapistName: psychologistName,
            clientName,
            date: scheduled_date,
            time: scheduled_time,
            meetLink: meetData.meetLink,
          });
          if (psychologistWaResult?.success) {
            console.log('✅ WhatsApp notification sent to psychologist via WhatsApp API');
            
            const maskedPsychologistPhone = maskPhoneNumber(psychologistPhone);
            // Log WhatsApp success
            await userInteractionLogger.logInteraction({
              userId,
              userRole,
              action: 'whatsapp_psychologist_booking',
              status: 'success',
              details: {
                sessionId: session.id,
                psychologistPhone: maskedPsychologistPhone,
                psychologistId: psychologist_id,
                messageId: psychologistWaResult.data?.msgId
              }
            });
          } else if (psychologistWaResult?.skipped) {
            const skipReason = psychologistWaResult.reason || 'Unknown reason';
            console.log('ℹ️ Psychologist WhatsApp skipped:', skipReason);
            
            const maskedPsychologistPhone = maskPhoneNumber(psychologistPhone);
            // Log WhatsApp skip with reason
            await userInteractionLogger.logInteraction({
              userId,
              userRole,
              action: 'whatsapp_psychologist_booking',
              status: 'skipped',
              details: {
                sessionId: session.id,
                psychologistPhone: maskedPsychologistPhone,
                psychologistId: psychologist_id,
                skipReason: skipReason
              }
            });
          } else {
            const failureReason = psychologistWaResult?.error?.message || 
                                 psychologistWaResult?.error || 
                                 psychologistWaResult?.reason || 
                                 'Unknown WhatsApp API error';
            console.warn('⚠️ Psychologist WhatsApp send failed:', failureReason);
            
            const maskedPsychologistPhone = maskPhoneNumber(psychologistPhone);
            // Log WhatsApp failure with detailed reason
            await userInteractionLogger.logInteraction({
              userId,
              userRole,
              action: 'whatsapp_psychologist_booking',
              status: 'failure',
              details: {
                sessionId: session.id,
                psychologistPhone: maskedPsychologistPhone,
                psychologistId: psychologist_id,
                failureReason: failureReason,
                errorDetails: psychologistWaResult?.error || psychologistWaResult
              },
              error: psychologistWaResult?.error || new Error(failureReason)
            });
          }
        } else {
          const skipReason = !psychologistPhone ? 'No psychologist phone number' : 'No Google Meet link available';
          console.log('ℹ️ No psychologist phone or meet link; skipping psychologist WhatsApp');
          
          const maskedPsychologistPhone = psychologistPhone ? maskPhoneNumber(psychologistPhone) : null;
          // Log WhatsApp skip with reason
          await userInteractionLogger.logInteraction({
            userId,
            userRole,
            action: 'whatsapp_psychologist_booking',
            status: 'skipped',
            details: {
              sessionId: session.id,
              psychologistPhone: maskedPsychologistPhone,
              psychologistId: psychologist_id,
              hasMeetLink: !!meetData?.meetLink,
              skipReason: skipReason
            }
          });
        }
      } catch (waError) {
        const failureReason = waError?.message || 
                             waError?.response?.data?.message || 
                             waError?.code || 
                             'Unknown WhatsApp service error';
        console.error('❌ WhatsApp notification error:', failureReason);
        console.error('   Full error:', waError);
        
        // Log WhatsApp failure with detailed reason
        await userInteractionLogger.logInteraction({
          userId,
          userRole,
          action: 'whatsapp_notifications',
          status: 'failure',
          details: {
            sessionId: session.id,
            failureReason: failureReason,
            errorCode: waError?.code,
            errorResponse: waError?.response?.data,
            fullError: waError
          },
          error: waError
        });
      }
    } catch (emailError) {
      const failureReason = emailError?.message || 
                           emailError?.response?.data?.message || 
                           emailError?.code || 
                           'Unknown email service error';
      console.error('❌ Error sending email notifications:', failureReason);
      console.error('   Full error:', emailError);
      
      // Log email sending failure with detailed reason
      await userInteractionLogger.logInteraction({
        userId,
        userRole,
        action: 'email_confirmation',
        status: 'failure',
        details: {
          sessionId: session.id,
          clientEmail: clientDetails?.user?.email || clientDetails?.email,
          psychologistEmail: psychologistDetails?.email,
          failureReason: failureReason,
          errorCode: emailError?.code,
          errorResponse: emailError?.response?.data,
          smtpError: emailError?.smtpError,
          fullError: emailError
        },
        error: emailError
      });
      // Continue even if email fails
    }

    console.log('✅ Session booking completed successfully with Meet link and email notifications');
    
    // Log successful booking
    await userInteractionLogger.logBooking({
      userId,
      userRole,
      psychologistId: psychologist_id,
      packageId: package_id,
      scheduledDate: scheduled_date,
      scheduledTime: scheduled_time,
      price: session.price,
      status: 'success',
      sessionId: session.id
    });
    
    res.status(201).json(
      successResponse({
        session,
        meetLink: meetData.meetLink,
        calendarLink: meetData.calendarLink,
        package: packageData && packageData.id !== 'individual' ? {
          type: packageData.package_type,
          remaining_sessions: packageData.session_count - 1,
          total_amount: packageData.price
        } : null
      }, 'Session booked successfully')
    );

    // PRIORITY: Check and send reminder immediately if session is 2 hours away
    // This gives new bookings priority over batch reminder processing
    try {
      const sessionReminderService = require('../services/sessionReminderService');
      // Run asynchronously to not block the response
      sessionReminderService.checkAndSendReminderForSessionId(session.id).catch(err => {
        console.error('❌ Error in priority reminder check:', err);
        // Don't block response - reminder will be sent in next hourly check
      });
    } catch (reminderError) {
      console.error('❌ Error initiating priority reminder check:', reminderError);
      // Don't block response
    }

  } catch (error) {
    console.error('❌ Session booking error:', error);
    
    // Log booking failure
    await userInteractionLogger.logBooking({
      userId: req.user?.id,
      userRole: req.user?.role,
      psychologistId: req.body?.psychologist_id,
      packageId: req.body?.package_id,
      scheduledDate: req.body?.scheduled_date,
      scheduledTime: req.body?.scheduled_time,
      price: req.body?.price,
      status: 'failure',
      error
    });
    
    res.status(500).json(
      errorResponse('Internal server error while booking session')
    );
  }
};


/** 409 the client dashboard turns into the "less than 24 hours" popup (request / WhatsApp). */
const within24h = (res, kind, hours) => res.status(409).json({
  success: false,
  code: 'WITHIN_24H',
  kind,
  hoursLeft: Math.max(0, Math.round(hours * 10) / 10),
  message: kind === 'cancel'
    ? `Your session is less than ${require('../utils/clientRequests').CLIENT_CHANGE_HOURS} hours away, so it can't be cancelled here and isn't refunded. You can send a request to our team or talk to us on WhatsApp.`
    : `Your session is less than ${require('../utils/clientRequests').CLIENT_CHANGE_HOURS} hours away, so it can't be changed here. You can send a request to our team or talk to us on WhatsApp.`,
});

// Cancel a session
/**
 * The client cancels a session from their profile (refund policy: 24 hours).
 *   24 h or more before it: cancelled now and refunded automatically through Razorpay
 *     (if that refund cannot go through, Operations gets it as a refund request).
 *   Less than 24 h before: not cancelled here and not refunded. The dashboard offers to send
 *     a request (an Operations task, requestSessionChange) or to talk to Operations on
 *     WhatsApp; this answers 409 WITHIN_24H.
 * The 24 can be changed with CLIENT_CHANGE_HOURS.
 */
const cancelSession = async (req, res) => {
  try {
    const userId = req.user.id;
    const { sessionId } = req.params;
    const { cancelSessionCore, sessionStart, LIVE } = require('../utils/sessionCancel');
    const { createRefundRequest } = require('../utils/refunds');
    const reason = req.body?.reason ? String(req.body.reason).slice(0, 300) : null;

    // req.user.id is the login (users.id); the client row is req.user.client_id.
    const { data: client } = await supabaseAdmin.from('clients').select('id').eq('id', req.user.client_id || userId).maybeSingle();
    if (!client) return res.status(404).json(errorResponse('Client profile not found'));

    const { data: session } = await supabaseAdmin.from('sessions').select('*').eq('id', sessionId).eq('client_id', client.id).maybeSingle();
    if (!session) return res.status(404).json(errorResponse('Session not found'));
    if (!LIVE.includes(session.status)) return res.status(400).json(errorResponse('This session cannot be cancelled.'));
    const start = sessionStart(session);
    if (!start || start.getTime() <= Date.now()) return res.status(400).json(errorResponse('This session has already started.'));

    const hoursLeft = (start.getTime() - Date.now()) / 3600000;
    const { CLIENT_CHANGE_HOURS } = require('../utils/clientRequests');
    // Less than 24 h: not here (no refund). The dashboard shows the request / WhatsApp popup.
    if (hoursLeft < CLIENT_CHANGE_HOURS) return within24h(res, 'cancel', hoursLeft);

    // A session of a package: what happens is PACKAGE_SESSION_REFUND (story 5.8). Read first, so
    // a fault here leaves the session as it is. Null for a single session or one from a plan.
    const { packageOf, ruleFor, cancelPackageSession } = require('../utils/packageRefunds');
    const requestedBy = { type: 'client', id: client.id };
    const pkg = await packageOf(session);
    let pack = null;
    const done = await cancelSessionCore(session.id, {
      status: 'canceled',
      write: pkg ? async () => {
        pack = await cancelPackageSession({
          session, pkg, status: 'canceled', rule: ruleFor(hoursLeft), onlyLive: true, source: 'client', requestedBy,
          reason: reason || 'Cancelled by the client (24 h or more before)',
        });
        return pack;
      } : null,
    });
    if (!done.ok) return res.status(409).json(errorResponse(done.message));
    if (pack && pack.rule !== 'share') {
      // Staff check it, then Razorpay sends it; money that came another way is sent back by hand.
      const open = pack.rule === 'staff' && pack.created && pkg.payment;
      const words = !open ? '' : pkg.payment.razorpay_payment_id
        ? ' Once your cancellation is verified, your refund is made automatically.'
        : ' Once your cancellation is verified, we\'ll refund you.';
      return res.json(successResponse({ outcome: 'cancelled', refund: null, sessionId: session.id }, `Your session is cancelled.${words}`));
    }

    // 24 h or more before (or nothing paid): refund automatically.
    let refund = null;
    const request = pack ? (pack.created ? pack.request : null) : await createRefundRequest({
      sessionId: session.id, source: 'client', requestedBy, reason: reason || 'Cancelled by the client (24 h or more before)',
    });
    if (request && request.razorpay_payment_id && Number(request.amount_suggested) > 0) {
      try {
        const out = await require('./refundsController').executeRefund(request, {
          amount: request.amount_suggested, note: `Automatic: cancelled ${Math.round(hoursLeft)} h before the session`,
        });
        refund = out.ok ? { status: 'sent', amount: out.refund.amount } : { status: 'with_team', ...(out.unknown ? {} : { message: out.message }) };
        if (!out.ok) console.warn('auto refund did not go through, left for Operations:', out.message);
      } catch (e) {
        refund = { status: 'with_team' };
        console.warn('auto refund failed, left for Operations:', e.message);
      }
    } else if (request) {
      refund = { status: 'with_team' }; // paid outside Razorpay: Operations refunds by hand
    }

    const message = !request ? 'Your session is cancelled.'
      : refund?.status === 'sent' ? `Your session is cancelled and ₹${Number(refund.amount).toLocaleString('en-IN')} is refunded. It usually reaches your account in 5–7 working days.`
        : request.razorpay_payment_id ? 'Your session is cancelled. Our team will process your refund shortly.'
          : 'Your session is cancelled. Once your cancellation is verified, we\'ll refund you.'; // paid by hand, sent back by hand
    return res.json(successResponse({ outcome: 'cancelled', refund, sessionId: session.id }, message));
  } catch (error) {
    console.error('Cancel session error:', error);
    res.status(500).json(errorResponse('Internal server error while cancelling session'));
  }
};

/** GET /sessions/:sessionId/refund → { refund }: how the money comes back if it is cancelled now (utils/refunds.js refundOnCancel). */
const getSessionRefund = async (req, res) => {
  try {
    const { sessionStart } = require('../utils/sessionCancel');
    const { data: session, error } = await supabaseAdmin.from('sessions').select('*')
      .eq('id', req.params.sessionId).eq('client_id', req.user.client_id || req.user.id).maybeSingle();
    if (error && error.code !== '22P02') throw error; // 22P02: not an id at all
    if (!session) return res.status(404).json(errorResponse('Session not found'));
    const hoursLeft = ((sessionStart(session)?.getTime() || 0) - Date.now()) / 3600000;
    return res.json(successResponse({ refund: await require('../utils/refunds').refundOnCancel(session, hoursLeft) }));
  } catch (error) {
    console.error('Refund of a session not read:', error.message);
    return res.status(500).json(errorResponse('We could not check the refund just now.'));
  }
};

// Request reschedule for a session
// The sentence a client already gets when a change is refused because the session changed
const CHANGED_FOR_CLIENT = { all: 'That time is no longer available for this session. Please pick another slot.' };

const requestReschedule = async (req, res) => {
  try {
    const userId = req.user.id;
    const { sessionId } = req.params;

    // Get client ID
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: client } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('id', req.user.client_id || userId) // the client row, not the login id
      .maybeSingle();

    if (!client) {
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    // Check if session exists and belongs to client
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('client_id', client.id)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Check if session can be rescheduled (allow both booked and rescheduled sessions)
    if (!['booked', 'rescheduled'].includes(session.status)) {
      return res.status(400).json(
        errorResponse('Only booked or rescheduled sessions can be rescheduled')
      );
    }

    // For now, just change the status to indicate reschedule request
    // TODO: Add reschedule_request field to database schema
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { changeSession, refuseChange } = require('../utils/bookingGuard');
    let asked = null;
    let updateError = null;
    try {
      asked = await changeSession(session, { status: 'reschedule_requested', updated_at: new Date().toISOString() });
    } catch (error) {
      updateError = error;
    }
    if (asked && !asked.ok) return refuseChange(res, asked, CHANGED_FOR_CLIENT);
    const updatedSession = asked?.row;

    if (updateError) {
      console.error('Update session status error:', updateError);
      
      // Log reschedule failure
      await userInteractionLogger.logReschedule({
        userId,
        userRole: req.user.role,
        sessionId,
        oldDate: session.scheduled_date,
        oldTime: session.scheduled_time,
        newDate: null,
        newTime: null,
        status: 'failure',
        error: updateError
      });
      
      return res.status(500).json(
        errorResponse('Failed to create reschedule request')
      );
    }

    // Log reschedule request
    await userInteractionLogger.logReschedule({
      userId,
      userRole: req.user.role,
      sessionId,
      oldDate: session.scheduled_date,
      oldTime: session.scheduled_time,
      newDate: null,
      newTime: null,
      status: 'success'
    });

    res.json(
      successResponse(updatedSession, 'Reschedule request sent successfully')
    );

  } catch (error) {
    console.error('Request reschedule error:', error);
    res.status(500).json(
      errorResponse('Internal server error while requesting reschedule')
    );
  }
};

// Get available psychologists
/**
 * Filters the booking page offers, and the column each one narrows.
 *
 * The multi-valued ones use .contains(), which asks "does this therapist's
 * array include the value" and is answered by the GIN indexes from migration
 * 0020. Team and employment are deliberately absent: they are internal, and
 * accepting them here would let anyone filter the public listing by them.
 */
const EXPERTISE_FILTERS = ['expertise', 'condition']; // area_of_expertise, checked in code (utils/expertiseText.js)
const ARRAY_FILTERS = {
  language: 'languages',
  method: 'therapy_methods',
  mode: 'session_modes',
};

const getAvailablePsychologists = async (req, res) => {
  try {
    const { date, type, minExperience, maxPrice } = req.query;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let query = supabaseAdmin
      .from('psychologists')
      .select(`
        id,
        first_name,
        last_name,
        designation,
        specialist_category,
        area_of_expertise,
        languages,
        therapy_methods,
        session_modes,
        description,
        card_intro,
        experience_years,
        individual_session_price,
        cover_image_url,
        profile_picture_url,
        packages(id, package_type, price, description)
      `)
      .eq('shown_on_site', true); // a hidden therapist is no choice for a new booking (utils/shownOnSite.js)

    // Several of a kind narrow together: ?language=malayalam&language=hindi
    // asks for someone who speaks both, which is what picking two in the UI
    // means.
    const asked = (param) => {
      const raw = req.query[param];
      return (Array.isArray(raw) ? raw : String(raw || '').split(',')).map((v) => String(v).trim()).filter(Boolean);
    };
    for (const [param, column] of Object.entries(ARRAY_FILTERS)) {
      const values = asked(param);
      if (values.length) query = query.contains(column, values);
    }
    if (type) query = query.eq('specialist_category', String(type).trim());
    if (minExperience && Number.isFinite(Number(minExperience))) {
      query = query.gte('experience_years', Number(minExperience));
    }
    if (maxPrice && Number.isFinite(Number(maxPrice))) {
      query = query.lte('individual_session_price', Number(maxPrice));
    }

    const { data: found, error } = await query;

    if (error) {
      console.error('Get psychologists error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch psychologists')
      );
    }
    const expertise = EXPERTISE_FILTERS.flatMap(asked);
    const psychologists = (found || []).filter((p) => hasExpertise(p, expertise));

    // Filter by availability if date is provided
    if (date) {
      const availablePsychologists = [];

      // Every therapist's row for the date in one read per 100 (story 12.3, CH-18; was one
      // read per therapist). Two rows for one therapist counted as none (.single()): kept.
      const ids = (psychologists || []).map((p) => p.id);
      const rowsById = new Map();
      for (let i = 0; i < ids.length; i += 100) {
        // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
        const { data: rows } = await supabaseAdmin
          .from('availability')
          .select('psychologist_id, time_slots')
          .in('psychologist_id', ids.slice(i, i + 100))
          .eq('date', date)
          .eq('is_available', true);
        (rows || []).forEach((r) => rowsById.set(r.psychologist_id, rowsById.has(r.psychologist_id) ? null : r));
      }

      for (const psychologist of psychologists) {
        const availability = rowsById.get(psychologist.id);

        if (availability && availability.time_slots.length > 0) {
          psychologist.available_slots = availability.time_slots;
          availablePsychologists.push(psychologist);
        }
      }

      res.json(
        successResponse(availablePsychologists)
      );
    } else {
      res.json(
        successResponse(psychologists)
      );
    }

  } catch (error) {
    console.error('Get psychologists error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching psychologists')
    );
  }
};

// Reschedule session with new date/time selection
const rescheduleSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { new_date, new_time, psychologist_id } = req.body;
    const userId = req.user.id;

    console.log('🔄 Starting session reschedule process');
    console.log('   - Session ID:', sessionId);
    console.log('   - New Date:', new_date);
    console.log('   - New Time:', new_time);
    console.log('   - Psychologist ID:', psychologist_id);

    // Validate required fields
    if (!new_date || !new_time || !psychologist_id) {
      return res.status(400).json(
        errorResponse('Missing required fields: new_date, new_time, psychologist_id')
      );
    }

    // Get client ID (userId is from users.id, so we need to query clients.user_id)
    // First attempt to fetch by user_id, then fall back to id for legacy clients
    let { data: client } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('user_id', userId)
      .single();

    // If not found by user_id, try by id (legacy clients)
    if (!client) {
      const { data: legacyClient } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('id', userId)
        .single();
      client = legacyClient;
    }

    if (!client) {
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    // Get existing session and verify ownership
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('client_id', client.id)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Validate psychologist_id matches the session
    if (session.psychologist_id !== psychologist_id) {
      return res.status(400).json(
        errorResponse('Psychologist ID does not match the session')
      );
    }

    // A switched-off therapist takes no new times, moved sessions included. The client has
    // paid for this session, so the answer points them at Change therapist / our team.
    if (!(await ensureBookableTherapist(res, session.psychologist_id, { paid: 'reschedule' }))) return;

    // Check if session can be rescheduled
    // Allow both 'booked' and 'rescheduled' sessions to be rescheduled again
    // Free assessment sessions can also be rescheduled if they're booked or already rescheduled
    const allowedStatuses = ['booked', 'rescheduled'];
    if (!allowedStatuses.includes(session.status) && session.session_type !== 'free_assessment') {
      return res.status(400).json(
        errorResponse('Only booked or rescheduled sessions can be rescheduled')
      );
    }
    
    // For free assessment sessions, allow rescheduling even if status is not exactly 'booked'
    if (session.session_type === 'free_assessment' && !['booked', 'rescheduled'].includes(session.status)) {
      return res.status(400).json(
        errorResponse('This free assessment session cannot be rescheduled')
      );
    }

    // Validate that new date/time is in the future
    // (a session's date and time are India's, whatever zone the server runs in)
    const newDate = formatDate(new_date);
    const newTime = formatTime(new_time);
    if (!(sessionStart({ scheduled_date: newDate, scheduled_time: newTime }) >= new Date())) {
      return res.status(400).json(
        errorResponse('New session date and time must be in the future')
      );
    }

    // The new start must be a free start for THIS session's booked length, with the
    // 10-min break after each — the same rule as booking.
    // Checked before the within-24h branch too, so admin is never asked to
    // approve a move onto a taken slot. Free assessments keep their own slots.
    if (session.session_type !== 'free_assessment') {
      const { checkSlotBookable } = require('../utils/sessionSlots');
      const slotCheck = await checkSlotBookable({
        psychologistId: session.psychologist_id,
        date: newDate,
        time: newTime,
        packageType: await bookedTypeOf(session),
        durationMinutes: session.duration_minutes,
        excludeSessionId: session.id
      });
      if (!slotCheck.ok) {
        // A taken time carries code SLOT_TAKEN (story 5.2 koott-b follow-up); status and message as before.
        const body = errorResponse(slotCheck.message);
        if (slotCheck.code) body.code = slotCheck.code;
        return res.status(409).json(body);
      }
    }

    // Check 24-hour rule: if session is within 24 hours (IST), require admin approval
    const hoursUntilSession = require('../utils/clientRequests').hoursUntil(session);
    const rescheduleCount = session.reschedule_count || 0;
    
    console.log('🕐 24-hour rule check (IST):', {
      hoursUntilSession: hoursUntilSession.toFixed(2),
      rescheduleCount
    });

    // Less than 24 h before: not here. The dashboard offers a request (Operations task) or
    // WhatsApp instead (409 WITHIN_24H).
    if (hoursUntilSession < require('../utils/clientRequests').CLIENT_CHANGE_HOURS) {
      return within24h(res, 'reschedule', hoursUntilSession);
    }

    // Decide if this reschedule needs admin approval:
    // - Never within CLIENT_CHANGE_HOURS: refused above. Exactly 24 hours is allowed.
    // - Always from the second reschedule onwards (reschedule_count >= 1),
    //   even if it's still beyond 24 hours
    const requiresApproval = rescheduleCount >= 1;

    if (requiresApproval) {
      console.log('⚠️ Session requires admin approval for reschedule', {
        reason: 'multiple_reschedules',
        hoursUntilSession: hoursUntilSession.toFixed(2),
        rescheduleCount
      });
      
      // Create reschedule request for admin approval
      
      try {
        // The session first, and only as it was read: refused, nobody is told of a request
        const { changeSession, refuseChange } = require('../utils/bookingGuard');
        const asked = await changeSession(session, { status: 'reschedule_requested', updated_at: new Date().toISOString() });
        if (!asked.ok) return refuseChange(res, asked, CHANGED_FOR_CLIENT);

        // Create reschedule request notification for admin
        const { data: clientDetails } = await supabaseAdmin
          .from('clients')
          .select('first_name, last_name, child_name, email')
          .eq('id', client.id)
          .single();

        const { data: psychologistDetails } = await supabaseAdmin
          .from('psychologists')
          .select('first_name, last_name, email')
          .eq('id', session.psychologist_id)
          .single();

        const clientName = getClientDisplayName(clientDetails, 'Client');
        const psychologistName = `${psychologistDetails?.first_name || ''} ${psychologistDetails?.last_name || ''}`.trim();

        // Get all admin users to send notifications to
        // user_id is NOT NULL in notifications table, so we must have admin users
        // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
        const { data: adminUsers, error: adminUsersError } = await supabaseAdmin
          .from('users')
          .select('id')
          .in('role', ['admin', 'superadmin']);

        if (adminUsersError || !adminUsers || adminUsers.length === 0) {
          console.error('Error fetching admin users or no admin users found:', adminUsersError);
          // Cannot create notification without user_id (NOT NULL constraint)
          // Log error but don't fail the reschedule request - session status is still updated
          console.warn('⚠️ Cannot create admin notification: No admin users found. Reschedule request will be created but admin may not be notified.');
        }

        // Create admin notifications for reschedule request
        // Schema: user_id (NOT NULL), title, message, type, is_read, related_id, related_type, created_at, updated_at
        // Note: user_role and metadata columns don't exist in the schema, so we store extra info in message
        const adminNotifications = [];
        
        if (adminUsers && adminUsers.length > 0) {
          // Create notification for each admin user
          adminUsers.forEach(admin => {
            // Include all relevant info in the message since metadata column doesn't exist
            const detailedMessage = `${clientName} has requested to reschedule their session from ${session.scheduled_date} at ${session.scheduled_time} to ${new_date} at ${new_time}. This requires admin approval as it's within 24 hours. Session ID: ${session.id}, Client ID: ${client.id}, Psychologist ID: ${session.psychologist_id}`;
            
            adminNotifications.push({
              user_id: admin.id, // NOT NULL - required
          title: 'Reschedule Request (Within 24 Hours)',
              message: detailedMessage,
              type: 'warning', // Must be one of: 'info', 'success', 'warning', 'error' per schema constraint
              related_id: session.id,
              related_type: 'session',
          is_read: false, // unread is what the pending list goes by
              created_at: new Date().toISOString()
            });
          });
        }

        // Only insert notifications if we have admin users
        if (adminNotifications.length > 0) {
        // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
        const { error: notificationError } = await supabaseAdmin
          .from('notifications')
            .insert(adminNotifications);

        if (notificationError) {
          console.error('Error creating admin notification:', notificationError);
            // Don't fail the reschedule request if notification fails - session status is still updated
            console.warn('⚠️ Failed to create admin notifications, but reschedule request status is updated');
          } else {
            console.log(`✅ Created ${adminNotifications.length} admin notification(s) for reschedule request`);
          }
        }

        // Send email to admin (same template and style as other admin emails)
        const adminEmail = env.COMPANY_ADMIN_EMAIL;
        const meetKoottEmail = 'meet.koott@gmail.com';
        const adminRecipients = [adminEmail, meetKoottEmail].filter(Boolean).join(', ');
        if (adminRecipients) {
          try {
            const emailService = require('../utils/emailService');
            await emailService.sendRescheduleRequestNotification({
              to: adminRecipients,
              clientName,
              psychologistName,
              fromDate: session.scheduled_date,
              fromTime: session.scheduled_time,
              toDate: new_date,
              toTime: new_time,
              sessionId: session.id,
              clientId: client.id,
              psychologistId: session.psychologist_id,
              reasonText: req.body.reason || null
            });
            console.log('📧 Reschedule request email sent to admin');
          } catch (emailError) {
            console.error('Error sending reschedule request email:', emailError);
            console.warn('⚠️ Reschedule request created but email notification failed');
          }
        }

        // Also create informational notification for psychologist (not for approval - admin approves)
        // Get psychologist user_id
        const { data: psychologistUser } = await supabaseAdmin
          .from('psychologists')
          .select('user_id')
          .eq('id', session.psychologist_id)
          .single();

        if (psychologistUser?.user_id) {
          const psychologistNotification = {
            user_id: psychologistUser.user_id,
            title: 'Reschedule Request (Within 24 Hours)',
            message: `${clientName} has requested to reschedule their session from ${session.scheduled_date} at ${session.scheduled_time} to ${new_date} at ${new_time}. This request is pending admin approval as it's within 24 hours. You will be notified once admin makes a decision.`,
            type: 'info', // Informational only - not for approval
            related_id: session.id,
            related_type: 'session',
            is_read: false,
            created_at: new Date().toISOString()
          };

          // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
          const { error: psychNotificationError } = await supabaseAdmin
            .from('notifications')
            .insert([psychologistNotification]);

          if (psychNotificationError) {
            console.error('Error creating psychologist notification:', psychNotificationError);
          } else {
            console.log('✅ Created informational notification for psychologist');
          }
        }

        return res.json(
          successResponse(
            { 
              session: session,
              requiresApproval: true,
              hoursUntilSession: Math.round(hoursUntilSession * 100) / 100
            },
            'Reschedule request sent to admin for approval'
          )
        );

      } catch (error) {
        console.error('Error creating reschedule request:', error);
        return res.status(500).json(
          errorResponse('Failed to create reschedule request')
        );
      }
    }

    // Beyond 24 hours - proceed with direct reschedule
    console.log('✅ Session is beyond 24 hours, proceeding with direct reschedule');

    // Check if session can be rescheduled (redundant check but catches status changes)
    if (['completed', 'cancelled', 'canceled', 'refunded'].includes(session.status)) {
      return res.status(400).json(
        errorResponse('Cannot reschedule completed or cancelled sessions')
      );
    }

    // Therapy sessions were validated above against the session-length slots
    // (checkSlotBookable). Free assessments still use the hourly schedule check.
    if (session.session_type === 'free_assessment') {
      console.log('🔍 Checking time slot availability using availability service...');
      const isAvailable = await availabilityService.isTimeSlotAvailable(
        psychologist_id,
        formatDate(new_date),
        formatTime(new_time)
      );

      if (!isAvailable) {
        return res.status(400).json(
          errorResponse('Selected time slot is not available in psychologist schedule')
        );
      }
      console.log('✅ Time slot is available in psychologist schedule');
    }

    // Get client and psychologist details for Meet link and notifications
    const { data: clientDetails } = await supabaseAdmin
      .from('clients')
      .select('first_name, last_name, child_name, phone_number, emergency_contact, user:users(email)')
      .eq('id', client.id)
      .single();

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: psychologistDetails } = await supabaseAdmin
      .from('psychologists')
      .select('first_name, last_name, phone, email, google_calendar_credentials')
      .eq('id', psychologist_id)
      .single();

    // Update session with new date/time (Meet link will be added later in background)
    // Do NOT overwrite original_scheduled_date/time if already set — it stays as the
    // first scheduled date/time forever, so View Details can show "was X, now Y".
    const updateData = {
      scheduled_date: formatDate(new_date),
      scheduled_time: formatTime(new_time),
      status: 'rescheduled',
      reschedule_count: (session.reschedule_count || 0) + 1,
      reminder_sent: false, // Reset reminder flag when rescheduled
      updated_at: new Date().toISOString()
    };
    if (!session.original_scheduled_date) updateData.original_scheduled_date = session.scheduled_date;
    if (!session.original_scheduled_time) updateData.original_scheduled_time = session.scheduled_time;

    // Moved only while the time is free and the session is as it was read above, decided
    // together with the database: of two clients at once, one gets it (utils/bookingGuard.js).
    const { minutesOf, moveSession, stillAs } = require('../utils/bookingGuard');
    const sessionMinutes = await minutesOf(session);
    const moved = await moveSession(session, updateData);
    if (!moved.ok) {
      const body = errorResponse('That time is no longer available for this session. Please pick another slot.');
      if (moved.conflicts) body.code = 'SLOT_TAKEN';
      return res.status(409).json(body);
    }
    const updatedSession = moved.row;

    // Update receipt with new session date and time
    try {
      const { data: receipt, error: receiptError } = await supabaseAdmin
        .from('receipts')
        .select('id, receipt_details')
        .eq('session_id', sessionId)
        .maybeSingle();

      if (!receiptError && receipt) {
        // Update receipt_details JSON with new session date and time
        const updatedReceiptDetails = {
          ...receipt.receipt_details,
          session_date: formatDate(new_date),
          session_time: formatTime(new_time)
        };

        await supabaseAdmin
          .from('receipts')
          .update({
            receipt_details: updatedReceiptDetails,
            updated_at: new Date().toISOString()
          })
          .eq('id', receipt.id);

        console.log('✅ Receipt updated with new session date and time');
      } else if (receiptError && receiptError.code !== 'PGRST116') {
        console.error('Error fetching receipt:', receiptError);
      }
    } catch (receiptUpdateError) {
      console.error('Error updating receipt:', receiptUpdateError);
      // Continue even if receipt update fails
    }

    // CRITICAL: Return response IMMEDIATELY after session update
    // All heavy operations (Meet link, emails, WhatsApp, availability) will run async
    res.json(
      successResponse(updatedSession, 'Session rescheduled successfully')
    );

    // Continue with background tasks (don't await - let them run async)
    (async () => {
      try {
        // Create new Google Meet link for rescheduled session (async)
        // NOTE: We create a NEW Meet link (not reuse old one) because:
        // 1. The old Meet link is tied to the old calendar event with old date/time
        // 2. Google Calendar events are immutable - can't change date/time of existing event
        // 3. New Meet link ensures calendar event matches the new rescheduled date/time
        // If creation fails, we fall back to the old link (which will still work)
    let meetData = null;
    const meetLinkService = require('../utils/meetLinkService');
    try {
      console.log('🔄 Creating new Google Meet link for rescheduled session...');
      
      // Check if this is a free assessment session
      const isFreeAssessment = session.session_type === 'free_assessment';
      
      // Convert new_time from 12-hour format (e.g., "6:00 PM") to 24-hour format (e.g., "18:00")
      // for Google Calendar API compatibility
      const convertTo24Hour = (time12Hour) => {
        if (!time12Hour || typeof time12Hour !== 'string') {
          return '00:00';
        }
        
        // If already in 24-hour format, return as is
        if (!time12Hour.includes('AM') && !time12Hour.includes('PM')) {
          const [hours, minutes] = time12Hour.split(':');
          return `${hours.padStart(2, '0')}:${minutes || '00'}`;
        }
        
        // Handle 12-hour format with AM/PM
        const [time, period] = time12Hour.split(' ');
        if (!time || !period) {
          return '00:00';
        }
        
        const [hours, minutes] = time.split(':');
        let hour24 = parseInt(hours);
        
        if (period === 'PM' && hour24 !== 12) {
          hour24 += 12;
        } else if (period === 'AM' && hour24 === 12) {
          hour24 = 0;
        }
        
        return `${hour24.toString().padStart(2, '0')}:${minutes || '00'}`;
      };
      
      const newTime24Hour = convertTo24Hour(new_time);

      const sessionDataForMeet = {
        summary: isFreeAssessment
          ? `Free Assessment - ${getClientDisplayName(clientDetails, 'Client')}`
          : buildKoottSessionTitle({
              clientName: getClientDisplayName(clientDetails, 'Client'),
              psychologistName: getPsychologistDisplayName(psychologistDetails),
            }),
        description: isFreeAssessment
          ? `Rescheduled free 20-minute assessment session`
          : buildKoottSessionDescription({
              clientName: getClientDisplayName(clientDetails, 'Client'),
              psychologistName: getPsychologistDisplayName(psychologistDetails),
              clientPhone: clientDetails?.phone_number,
              emergencyContact: require('../utils/emergencyContact').emergencyContactFor(session, clientDetails),
              isRescheduled: true,
            }),
        startDate: new_date,
        startTime: newTime24Hour,
        endTime: addMinutesToTime(newTime24Hour, sessionMinutes),
        eventId: require('../utils/calendarEventId').eventIdOf(updatedSession), // the booking's work, still running, finds this event
        clientEmail: clientDetails?.email,
        psychologistEmail: psychologistDetails?.email,
        attendees: []
      };

      // Add attendees
      if (clientDetails?.email) {
        sessionDataForMeet.attendees.push(clientDetails.email);
      }
      if (psychologistDetails?.email) {
        sessionDataForMeet.attendees.push(psychologistDetails.email);
      }

          // Get OAuth credentials for Meet link creation
      let userAuth = null;
      // Use the session's psychologist OAuth credentials
      if (psychologistDetails?.google_calendar_credentials) {
        try {
          const credentials = psychologistDetails.google_calendar_credentials;
          const now = Date.now();
          const bufferTime = 5 * 60 * 1000; // 5 minutes buffer
          if (credentials.access_token) {
            const expiryDate = credentials.expiry_date ? new Date(credentials.expiry_date).getTime() : null;
            if (!expiryDate || expiryDate > (now + bufferTime)) {
              userAuth = {
                access_token: credentials.access_token,
                refresh_token: credentials.refresh_token,
                expiry_date: credentials.expiry_date
              };
              console.log('✅ Using psychologist OAuth credentials for Meet link creation (token valid)');
            } else if (credentials.refresh_token) {
              userAuth = {
                access_token: credentials.access_token,
                refresh_token: credentials.refresh_token,
                expiry_date: credentials.expiry_date
              };
              console.log('⚠️ Psychologist OAuth token expired, but refresh token available - service will attempt refresh');
            } else {
              console.log('⚠️ Psychologist OAuth credentials expired and no refresh token - will use fallback method');
            }
          }
        } catch (credError) {
          console.warn('⚠️ Error parsing psychologist OAuth credentials:', credError.message);
        }
      } else {
        console.log('ℹ️ Psychologist does not have Google Calendar connected - will use service account method');
      }

      const meetResult = await meetLinkService.generateSessionMeetLink(sessionDataForMeet, userAuth);
      
          if (meetResult.success && meetResult.meetLink) {
        meetData = {
          meetLink: meetResult.meetLink,
          eventId: meetResult.eventId,
          calendarLink: meetResult.eventLink || null,
        };
        console.log('✅ New Google Meet link created for rescheduled session');
            
            // Update session with new Meet link, only while it is still at that time: cancelled or
            // moved while the link was being made, the new event goes again
            const { data: linked, error: linkError } = await stillAs(supabaseAdmin
              .from('sessions')
              .update({
                google_meet_link: meetResult.meetLink,
                google_calendar_event_id: meetResult.eventId || null,
                google_meet_join_url: meetResult.meetLink,
                google_meet_start_url: meetResult.meetLink,
                ...(meetResult.eventLink && { google_calendar_link: meetResult.eventLink })
              }), updatedSession)
              .select('id');
            if (!linkError && !linked?.length && meetResult.eventId) {
              await meetLinkService.deleteCalendarEvent(meetResult.eventId, userAuth);
              return;
            }
            // The session has its new event, so the one at the old time goes: it would keep the hour
            // taken in the therapist's calendar and stay in the client's. Google tells nobody of it. The
            // booking may have made it a moment ago without saving it: its id follows from the booking.
            if (!linkError) {
              const { eventIdOf } = require('../utils/calendarEventId');
              const old = new Set([session, updatedSession].flatMap((s) => String(s.google_calendar_event_id || '').split(',')).map((eid) => eid.trim()).filter(Boolean));
              old.add(eventIdOf(session)).delete(meetResult.eventId);
              await require('../utils/pastStart').dropOldEvent([...old].join(','), session.psychologist_id);
            }
      } else {
            console.log('⚠️ Using existing Meet link as fallback');
        meetData = {
          meetLink: session.google_meet_link || null,
          eventId: session.google_calendar_event_id || null,
          calendarLink: null,
        };
      }
    } catch (meetError) {
      console.error('❌ Meet link creation failed:', meetError);
      // Use existing meet link as fallback
      meetData = {
        meetLink: session.google_meet_link || null,
        eventId: session.google_calendar_event_id || null,
        calendarLink: null,
      };
    }

    // For free assessment sessions, update the timeslot availability and free_assessments table
    if (session.session_type === 'free_assessment') {
      try {
        const oldDate = session.scheduled_date;
        const oldTime = session.scheduled_time;
        const newDate = formatDate(new_date);
        const newTime = formatTime(new_time);

        // Update the free_assessments table to sync with sessions table
        // Use the same formatted date/time as sessions table for consistency
        try {
          const { error: freeAssessmentUpdateError } = await supabaseAdmin
            .from('free_assessments')
            .update({
              scheduled_date: newDate, // Already formatted above
              scheduled_time: newTime,  // Already formatted above
              status: 'rescheduled',
              updated_at: new Date().toISOString()
            })
            .eq('session_id', sessionId);

          if (freeAssessmentUpdateError) {
            console.error('⚠️ Error updating free_assessments table:', freeAssessmentUpdateError);
          } else {
            console.log('✅ Updated free_assessments table with new date/time');
          }
        } catch (freeAssessmentError) {
          console.error('⚠️ Error updating free_assessments table:', freeAssessmentError);
          // Don't fail the reschedule if free_assessments update fails
        }

        // Add back the old slot
        const { data: oldDateConfig } = await supabaseAdmin
          .from('free_assessment_date_configs')
          .select('time_slots')
          .eq('date', oldDate)
          .single();

        if (oldDateConfig && oldDateConfig.time_slots) {
          const oldSlots = Array.isArray(oldDateConfig.time_slots) ? oldDateConfig.time_slots : [];
          if (!oldSlots.includes(oldTime)) {
            oldSlots.push(oldTime);
            oldSlots.sort();
            await supabaseAdmin
              .from('free_assessment_date_configs')
              .update({ time_slots: oldSlots })
              .eq('date', oldDate);
            console.log(`✅ Added back old slot ${oldTime} on ${oldDate}`);
          }
        }

        // Remove the new slot
        const { data: newDateConfig } = await supabaseAdmin
          .from('free_assessment_date_configs')
          .select('time_slots')
          .eq('date', newDate)
          .single();

        if (newDateConfig && newDateConfig.time_slots) {
          const newSlots = Array.isArray(newDateConfig.time_slots) ? newDateConfig.time_slots : [];
          const index = newSlots.indexOf(newTime);
          if (index > -1) {
            newSlots.splice(index, 1);
            await supabaseAdmin
              .from('free_assessment_date_configs')
              .update({ time_slots: newSlots })
              .eq('date', newDate);
            console.log(`✅ Removed booked slot ${newTime} from free assessment config on ${newDate}`);
          }
        }
      } catch (slotError) {
        console.error('⚠️ Error updating free assessment timeslots:', slotError);
        // Don't fail the reschedule if timeslot update fails
      }
    }

    // Create notification for psychologist
    await createRescheduleNotification(session, updatedSession, client.id);

    const rescheduleNotifyDurationMinutes = sessionMinutes;

    // Send email notifications
    try {
      const emailService = require('../utils/emailService');
      const clientEmail = clientDetails?.user?.email;
      const psychologistEmail = psychologistDetails?.email;
      
      console.log('📧 Preparing to send reschedule emails...');
      console.log(`   Client Email: ${clientEmail || 'NOT FOUND'}`);
      console.log(`   Psychologist Email: ${psychologistEmail || 'NOT FOUND'}`);
      
      if (!clientEmail && !psychologistEmail) {
        console.warn('⚠️ No email addresses found - skipping email notifications');
      } else {
        await emailService.sendRescheduleNotification(
          {
            clientName: getClientDisplayName(clientDetails, 'Client'),
            psychologistName: `${psychologistDetails?.first_name || ''} ${psychologistDetails?.last_name || ''}`.trim(),
            clientEmail: clientEmail,
            psychologistEmail: psychologistEmail,
            scheduledDate: updatedSession.scheduled_date,
            scheduledTime: updatedSession.scheduled_time,
            sessionId: updatedSession.id,
            meetLink: meetData?.meetLink,
            isFreeAssessment: session.session_type === 'free_assessment',
            durationMinutes: rescheduleNotifyDurationMinutes,
            clientPhone: clientDetails?.phone_number || null,
            clientId: session.client_id
          },
          session.scheduled_date,
          session.scheduled_time
        );
        console.log('✅ Reschedule emails sent successfully');
      }
    } catch (emailError) {
      console.error('❌ Error sending reschedule emails:', emailError);
      // Continue even if email fails
    }

      // Send WhatsApp notifications for reschedule
      try {
        console.log('📱 Sending WhatsApp notifications for reschedule...');
        const whatsapp = require('../utils/whatsapp');
        const clientName = getClientDisplayName(clientDetails, 'Client');
        const psychologistName = `${psychologistDetails?.first_name || ''} ${psychologistDetails?.last_name || ''}`.trim();
        const meetLink = meetData?.meetLink || updatedSession.google_meet_link || null;

        // Client → rescheduled_link_sharing
        if (clientDetails?.phone_number) {
          const r = await whatsapp.sendRescheduleNotification(clientDetails.phone_number, { event: { session: updatedSession.id, therapist: updatedSession.psychologist_id, change: true, from: session.updated_at },
            recipientName: clientName, otherPartyName: psychologistName,
            date: updatedSession.scheduled_date, time: updatedSession.scheduled_time, meetLink,
            recipientRole: 'client',
          });
          if (r?.success) console.log('✅ rescheduled_link_sharing sent to client');
          else console.warn('⚠️ rescheduled_link_sharing to client failed:', r?.error || r?.reason);
        }

        // Therapist → rescheduled_link_sharing
        if (psychologistDetails?.phone) {
          const r = await whatsapp.sendRescheduleNotification(psychologistDetails.phone, { event: { session: updatedSession.id, therapist: updatedSession.psychologist_id, change: true, from: session.updated_at },
            recipientName: psychologistName, otherPartyName: clientName,
            date: updatedSession.scheduled_date, time: updatedSession.scheduled_time, meetLink,
          });
          if (r?.success) console.log('✅ rescheduled_link_sharing sent to therapist');
          else console.warn('⚠️ rescheduled_link_sharing to therapist failed:', r?.error || r?.reason);
        }
    } catch (waError) {
      console.error('❌ Error sending reschedule WhatsApp:', waError);
      // Continue even if WhatsApp fails
    }

    console.log('✅ Session rescheduled successfully');
    
    // PRIORITY: Check and send reminder immediately if rescheduled session is 2 hours away
    // This gives rescheduled bookings priority over batch reminder processing
    try {
      const sessionReminderService = require('../services/sessionReminderService');
      // Run asynchronously to not block the response
      sessionReminderService.checkAndSendReminderForSessionId(updatedSession.id).catch(err => {
        console.error('❌ Error in priority reminder check:', err);
        // Don't block response - reminder will be sent in next hourly check
      });
    } catch (reminderError) {
      console.error('❌ Error initiating priority reminder check:', reminderError);
      // Don't block response
    }
    
    // Log successful reschedule
    await userInteractionLogger.logReschedule({
      userId,
      userRole: req.user.role,
      sessionId,
      oldDate: session.scheduled_date,
      oldTime: session.scheduled_time,
      newDate: formatDate(new_date),
      newTime: formatTime(new_time),
      status: 'success'
    });
      } catch (backgroundError) {
        console.error('❌ Error in background reschedule tasks:', backgroundError);
        // Don't throw - background tasks shouldn't affect the response
      }
    })();

  } catch (error) {
    console.error('Reschedule session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while rescheduling session')
    );
  }
};

// Helper function to get reschedule count for a session
const getRescheduleCount = async (sessionId) => {
  try {
    const { data: session } = await supabaseAdmin
      .from('sessions')
      .select('reschedule_count')
      .eq('id', sessionId)
      .single();
    
    return session?.reschedule_count || 0;
  } catch (error) {
    console.error('Error getting reschedule count:', error);
    return 0;
  }
};

// Helper function to create reschedule request
const createRescheduleRequest = async (session, newDate, newTime, clientId, reason) => {
  try {
    // Get client details
    const { data: clientDetails } = await supabaseAdmin
      .from('clients')
      .select('first_name, last_name, child_name')
      .eq('id', clientId)
      .single();

    const clientName = getClientDisplayName(clientDetails, 'Client');

    // Create reschedule request notification
    const notificationData = {
      psychologist_id: session.psychologist_id,
      type: 'reschedule_request',
      title: 'Reschedule Request',
      message: `${clientName} has requested to reschedule their session from ${session.scheduled_date} at ${session.scheduled_time} to ${newDate} at ${newTime}. Reason: ${reason}`,
      session_id: session.id,
      client_id: clientId,
      is_read: false,
      created_at: new Date().toISOString(),
      metadata: {
        request_type: 'reschedule',
        new_date: newDate,
        new_time: newTime,
        reason: reason,
        original_date: session.scheduled_date,
        original_time: session.scheduled_time
      }
    };

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { error: notificationError } = await supabaseAdmin
      .from('notifications')
      .insert([notificationData]);

    if (notificationError) {
      console.error('Error creating reschedule request notification:', notificationError);
      return { success: false, error: notificationError };
    }

    console.log('✅ Reschedule request notification created');
    return { 
      success: true, 
      data: { 
        message: 'Reschedule request sent to psychologist',
        notification: notificationData 
      } 
    };

  } catch (error) {
    console.error('Error creating reschedule request:', error);
    return { success: false, error };
  }
};

// Helper function to create reschedule notification
const createRescheduleNotification = async (originalSession, updatedSession, clientId) => {
  try {
    // Get client and psychologist details
    const { data: clientDetails } = await supabaseAdmin
      .from('clients')
      .select('first_name, last_name, child_name')
      .eq('id', clientId)
      .single();

    const clientName = getClientDisplayName(clientDetails, 'Client');

    // Get psychologist user_id (required for notifications table)
    // Psychologists can exist standalone or with a linked user_id
    const { data: psychologistUser } = await supabaseAdmin
      .from('psychologists')
      .select('user_id, email')
      .eq('id', updatedSession.psychologist_id)
      .single();

    let targetUserId = psychologistUser?.user_id;

    // If psychologist doesn't have user_id, try to find user by email
    if (!targetUserId && psychologistUser?.email) {
      const { data: userByEmail } = await supabaseAdmin
        .from('users')
        .select('id')
        .eq('email', psychologistUser.email)
        .single();

      if (userByEmail?.id) {
        targetUserId = userByEmail.id;
        // Optionally backfill psychologist.user_id for future use
        await supabaseAdmin
          .from('psychologists')
          .update({ user_id: targetUserId, updated_at: new Date().toISOString() })
          .eq('id', updatedSession.psychologist_id);
        console.log('✅ Found and linked user_id for psychologist via email');
      }
    }

    if (!targetUserId) {
      console.warn('⚠️ Cannot create psychologist notification: No user_id found for psychologist. Email and WhatsApp notifications were still sent successfully.');
      return;
    }

    // Format dates for notification message
    const formatDateForNotification = (date, time) => {
      return new Date(`${date}T${time}+05:30`).toLocaleDateString('en-IN', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Asia/Kolkata'
      });
    };

    // The session's IST wall time. It used setHours on the server clock, which on a UTC
    // server printed 10:30 as 16:00 (story 12.3).
    const formatTimeForNotification = (time) => require('../utils/istDate').fmtIstTime(time);

    // Create notification record using correct schema
    // Schema: user_id (NOT NULL), title, message, type, is_read, related_id, related_type, created_at, updated_at
    const notificationData = {
      user_id: targetUserId, // NOT NULL - required
      title: 'Session Rescheduled',
      message: `${clientName} has rescheduled their session from ${originalSession.scheduled_date} at ${originalSession.scheduled_time} to ${updatedSession.scheduled_date} at ${updatedSession.scheduled_time}`,
      type: 'info', // Must be one of: 'info', 'success', 'warning', 'error' per schema constraint
      related_id: updatedSession.id,
      related_type: 'session',
      is_read: false,
      status: 'approved', // Auto-approved reschedules (outside 24h window)
      created_at: new Date().toISOString()
    };

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { error: notificationError } = await supabaseAdmin
      .from('notifications')
      .insert([notificationData]);

    if (notificationError) {
      console.error('Error creating reschedule notification:', notificationError);
    } else {
      console.log('✅ Reschedule notification created for psychologist');
    }

  } catch (error) {
    console.error('Error creating reschedule notification:', error);
  }
};

// Helper function to send reschedule emails
const sendRescheduleEmails = async (originalSession, updatedSession, psychologistId) => {
  try {
    console.log('📧 Sending reschedule email notifications...');
    
    // Get client and psychologist details for email
    const { data: clientDetails } = await supabaseAdmin
      .from('clients')
      .select('first_name, last_name, child_name, user:users(email)')
      .eq('id', originalSession.client_id)
      .single();

    const { data: psychologistDetails } = await supabaseAdmin
      .from('psychologists')
      .select('first_name, last_name, email')
      .eq('id', psychologistId)
      .single();

    if (clientDetails && psychologistDetails) {
      const emailService = require('../utils/emailService');
      
      const clientName = getClientDisplayName(clientDetails, 'Client');
      const psychologistName = `${psychologistDetails.first_name} ${psychologistDetails.last_name}`.trim();

      // sendRescheduleNotification(sessionData, oldDate, oldTime) reads scheduledDate/scheduledTime —
      // this call used to pass newDate/originalDate keys, so the emails went out with blank dates.
      await emailService.sendRescheduleNotification({
        clientEmail: clientDetails.user?.email,
        psychologistEmail: psychologistDetails.email,
        clientName,
        psychologistName,
        sessionId: updatedSession.id,
        scheduledDate: updatedSession.scheduled_date,
        scheduledTime: updatedSession.scheduled_time,
        meetLink: updatedSession.google_meet_link,
        clientId: originalSession.client_id
      }, originalSession.scheduled_date, originalSession.scheduled_time);

      console.log('✅ Reschedule emails sent successfully');
    }
  } catch (error) {
    console.error('Error sending reschedule emails:', error);
    // Don't throw - let the reschedule complete even if email fails
  }
};

// Get single session with summary (visible to client)
const getSession = async (req, res) => {
  try {
    // Use client_id if available (new system), otherwise fall back to req.user.id (old system)
    const clientId = req.user.client_id || req.user.id;
    const { sessionId } = req.params;

    console.log(`📋 Getting session ${sessionId} for client ${clientId} (user.id: ${req.user.id}, client_id: ${req.user.client_id})`);

    // Get session with psychologist details, but exclude session_notes
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    // Note: Can't join packages directly due to no FK relationship, so we'll fetch it separately
    const fetchSession = (officeColumns) => supabaseAdmin
      .from('sessions')
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          child_age,
          phone_number,
          user:users(
            email
          )
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          area_of_expertise,
          designation,
          profile_picture_url${officeColumns}
        )
      `)
      .eq('id', sessionId)
      .eq('client_id', clientId)
      .single();

    let { data: session, error: sessionError } = await fetchSession(OFFICE_COLUMNS);
    if (isMissingColumn(sessionError)) {
      console.warn('⚠️ psychologists.office_address/office_maps_url missing — run migration 0035; session loads without a location');
      ({ data: session, error: sessionError } = await fetchSession(''));
    }

    if (sessionError) {
      console.error('Error fetching session:', sessionError);
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    if (session?.client) {
      if (!session.client.user) session.client.user = {};
      if (!session.client.user.email && req.user?.email) {
        session.client.user.email = req.user.email;
      }
    }
    withLocation(session);
    // Who the session is for, when not the client (story 3.14; null = the client).
    session.booking_for = bookingForAnswer(session.booking_for);
    // The same open-request badges as the list read (story 5.2 koott-b follow-up).
    await attachOpenRequests([session]);

    // If session has a package_id, fetch package and calculate progress
    // Note: Can't join packages table directly, so fetch separately
    if (session.package_id) {
      try {
        console.log('📦 Fetching package for session:', session.package_id);
        // Fetch package data
        // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
        const { data: packageData, error: packageError } = await supabaseAdmin
          .from('packages')
          .select('id, name, package_type, price, description, session_count')
          .eq('id', session.package_id)
          .single();
        
        if (!packageError && packageData) {
          session.package = packageData;
          console.log('✅ Package data fetched:', {
            id: packageData.id,
            session_count: packageData.session_count
          });
          
          // Fetch all sessions for this package to determine session_number
          const { data: packageSessions, error: sessionsError } = await supabaseAdmin
            .from('sessions')
            .select('id, status, created_at')
            .eq('package_id', session.package_id)
            .eq('client_id', clientId)
            .order('created_at', { ascending: true });
          
          if (!sessionsError && packageSessions) {
            const totalSessions = packageData.session_count || 0;
            const completedSessions = packageSessions.filter(s => s.status === 'completed').length;
            
            let sessionNumber = null;
            packageSessions.forEach((s, i) => {
              if (s.id === session.id) sessionNumber = i + 1;
            });
            
            session.package.completed_sessions = completedSessions;
            session.package.total_sessions = totalSessions;
            session.package.remaining_sessions = Math.max(totalSessions - completedSessions, 0);
            session.package.session_number = sessionNumber;
          } else {
            const totalSessions = packageData.session_count || 0;
            session.package.total_sessions = totalSessions;
            session.package.completed_sessions = 0;
            session.package.remaining_sessions = totalSessions;
          }
        } else {
          console.error('❌ Error fetching package:', packageError);
        }
      } catch (packageErr) {
        console.error('❌ Exception in package fetch/calculation:', packageErr);
      }
    }

    await require('../utils/attachSessionMinutes').attachSessionMinutes(session);
    console.log(`✅ Session ${sessionId} retrieved successfully for client ${clientId}`, {
      hasPackage: !!session.package,
      package_id: session.package_id,
      package: session.package ? {
        total_sessions: session.package.total_sessions,
        completed_sessions: session.package.completed_sessions
      } : null
    });
    
    res.json(
      successResponse(session)
    );

  } catch (error) {
    console.error('Error getting session:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching session')
    );
  }
};

// Get psychologist packages for client viewing
const getPsychologistPackages = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    console.log(`📦 Getting packages for psychologist ${psychologistId}`);

    // (This used to sync child-specialist packages first via utils/childSpecialistPricing,
    // which was removed with that feature in 2128132 — every call then failed with a 500.
    // The list is the same one the public /api/public/psychologists/:id/packages returns.)

    // Get packages for this psychologist
    const { data: packages, error: packagesError } = await supabaseAdmin
      .from('packages')
      .select('*')
      .eq('psychologist_id', psychologistId)
      .order('session_count', { ascending: true });

    if (packagesError) {
      console.error('Error fetching packages:', packagesError);
      return res.status(500).json(
        errorResponse('Failed to fetch packages')
      );
    }

    console.log(`✅ Found ${packages?.length || 0} packages for psychologist ${psychologistId}`);
    res.json(
      // Each package with validity_days (integer or null; story 3.14).
      successResponse({ packages: (packages || []).map(withValidityDays) })
    );

  } catch (error) {
    console.error('Error getting psychologist packages:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching packages')
    );
  }
};

// Submit session feedback
const submitSessionFeedback = async (req, res) => {
  try {
    const userId = req.user.id;
    const { sessionId } = req.params;
    const { feedback, rating, tags } = req.body;

    console.log(`📝 User ${userId} submitting feedback for session ${sessionId}`);

    // A rating is required; the written feedback is optional, so a one-tap star rating saves.
    const parsed = require('../utils/sessionFeedback').parseSessionFeedback({ feedback, rating });
    if (parsed.error) {
      return res.status(400).json(errorResponse(parsed.error));
    }
    const ratingNum = parsed.rating;

    // Get client ID from user_id
    // Use client_id if available (new system), otherwise fall back to req.user.id (old system)
    // Or try lookup by user_id first, then fallback to id for backward compatibility
    let clientId = req.user.client_id || req.user.id;
    
    // If client_id is not in req.user, try to find it
    if (!req.user.client_id) {
      // Try new system first: lookup by user_id
      let { data: client, error: clientError } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('user_id', userId)
        .single();

      // Fallback to old system: lookup by id (backward compatibility)
      if (clientError || !client) {
        ({ data: client, error: clientError } = await supabaseAdmin
          .from('clients')
          .select('id')
          .eq('id', userId)
          .single());
      }

      if (clientError || !client) {
        console.error('Error finding client:', clientError);
        return res.status(404).json(
          errorResponse('Client profile not found')
        );
      }

      clientId = client.id;
    }
    console.log(`📝 Client ${clientId} submitting feedback for session ${sessionId}`);

    // Check if session exists and belongs to this client
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('id, status, client_id')
      .eq('id', sessionId)
      .eq('client_id', clientId)
      .single();

    if (sessionError || !session) {
      console.error('Error finding session:', sessionError);
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Check if session is completed
    if (session.status !== 'completed') {
      return res.status(400).json(
        errorResponse('Feedback can only be submitted for completed sessions')
      );
    }

    // Check if feedback already exists
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: existingFeedback } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .single();

    if (existingFeedback?.feedback || existingFeedback?.rating) {
      return res.status(400).json(
        errorResponse('Feedback has already been submitted for this session')
      );
    }

    // Update session with feedback and rating
    // Try with rating first, fallback to feedback only if rating column doesn't exist
    let updateData = {
      updated_at: new Date().toISOString()
    };
    if (parsed.feedback) updateData.feedback = parsed.feedback;

    // The short tags the client tapped ("Felt heard", "Non-judgmental") — what the
    // therapist profile's reviews are built from (migration 0034). Dropped silently if
    // the column is not there yet; the rating and the words still save.
    const cleanTags = (Array.isArray(tags) ? tags : String(tags || '').split(','))
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 6);
    if (cleanTags.length) updateData.feedback_tags = cleanTags.join(', ');
    
    // Try to include rating (may not exist in all database schemas)
    let { data: updatedSession, error: updateError } = await supabaseAdmin
      .from('sessions')
      .update({
        ...updateData,
        rating: ratingNum
      })
      .eq('id', sessionId)
      .select('id, feedback, rating, updated_at')
      .single();

    // If update fails with column error, try without rating (for backward compatibility)
    if (updateError && (
      updateError.code === '42703' || // PostgreSQL: undefined column
      updateError.message?.includes('column') && updateError.message?.includes('does not exist') ||
      updateError.message?.includes('rating')
    )) {
      // A one-tap rating has no words to fall back to: nothing would be stored, so say so.
      if (!parsed.feedback) {
        console.error('Rating could not be saved and there is no feedback to save instead:', updateError);
        return res.status(500).json(errorResponse('Failed to save your rating'));
      }
      console.log('⚠️ Rating column not found or error with rating, updating feedback only');
      ({ data: updatedSession, error: updateError } = await supabaseAdmin
        .from('sessions')
        .update(updateData)
        .eq('id', sessionId)
        .select('id, feedback, updated_at')
        .single());
      // Before migration 0034 there is no feedback_tags column either; the words still save.
      if (updateError && (updateError.code === 'PGRST204' || /feedback_tags/.test(updateError.message || ''))) {
        delete updateData.feedback_tags;
        ({ data: updatedSession, error: updateError } = await supabaseAdmin
          .from('sessions')
          .update(updateData)
          .eq('id', sessionId)
          .select('id, feedback, updated_at')
          .single());
      }
    }

    if (updateError) {
      console.error('Error updating session with feedback:', updateError);
      console.error('Update error details:', JSON.stringify(updateError, null, 2));
      return res.status(500).json(
        errorResponse('Failed to submit feedback')
      );
    }

    console.log(`✅ Feedback submitted successfully for session ${sessionId}`);
    res.json(
      successResponse(updatedSession, 'Feedback submitted successfully')
    );

  } catch (error) {
    console.error('Error submitting feedback:', error);
    res.status(500).json(
      errorResponse('Internal server error while submitting feedback')
    );
  }
};

// Get client packages
const getClientPackages = async (req, res) => {
  try {
    const userId = req.user.id;
    let clientId = null;

    // Try multiple lookup strategies (same pattern as updateProfile)
    // Priority: 1) client_id (from middleware), 2) user_id (new system), 3) id (old system fallback)
    if (req.user.client_id) {
      clientId = req.user.client_id;
    } else {
      // Try new system: lookup by user_id
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { data: clientByUserId, error: errorByUserId } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('user_id', userId)
        .single();

      if (clientByUserId && !errorByUserId) {
        clientId = clientByUserId.id;
      } else {
        // Fallback to old system: lookup by id (backward compatibility)
        const { data: clientById, error: errorById } = await supabaseAdmin
          .from('clients')
          .select('id')
          .eq('id', userId)
          .single();

        if (clientById && !errorById) {
          clientId = clientById.id;
        }
      }
    }

    if (!clientId) {
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    const THERAPIST_OF_PACKAGE = 'id, first_name, last_name, area_of_expertise, cover_image_url, slug';
    const fetchClientPackages = async () => {
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      return await supabaseAdmin
      .from('client_packages')
      .select(`
        *,
        package:packages(
          id,
          package_type,
          description,
          session_count,
          price
        ),
        psychologist:psychologists(${THERAPIST_OF_PACKAGE})
      `)
      .eq('client_id', clientId)
      .order('purchased_at', { ascending: false });
    };

    let { data: clientPackages, error: packagesError } = await fetchClientPackages();

    if (packagesError) {
      console.error('Error fetching client packages:', packagesError);
      return res.status(500).json(
        errorResponse('Failed to fetch client packages')
      );
    }

    const existingPackageIds = new Set(
      (clientPackages || []).map(pkg => pkg.package_id || pkg.id).filter(Boolean)
    );

    const { data: packageSessions, error: packageSessionsError } = await supabaseAdmin
      .from('sessions')
      .select('id, package_id, psychologist_id, status, scheduled_date, created_at')
      .eq('client_id', clientId)
      .not('package_id', 'is', null);

    if (packageSessionsError) {
      console.error('Error fetching package sessions:', packageSessionsError);
    } else if (packageSessions && packageSessions.length > 0) {
      let backfillAdded = false;
      const sessionsByPackage = packageSessions.reduce((acc, session) => {
        if (!session.package_id) return acc;
        if (!acc.has(session.package_id)) {
          acc.set(session.package_id, []);
        }
        acc.get(session.package_id).push(session);
        return acc;
      }, new Map());

      for (const [packageId, sessionsForPackage] of sessionsByPackage.entries()) {
        if (existingPackageIds.has(packageId)) continue;

        try {
          const { data: packageRecord } = await supabaseAdmin
            .from('packages')
            .select('*')
            .eq('id', packageId)
            .single();

          if (!packageRecord) continue;

          const completedSessions = sessionsForPackage.filter(
            (session) => !['cancelled', 'canceled', 'refunded'].includes(session.status)
          ).length;
          const earliestSession = sessionsForPackage.reduce((earliest, session) => {
            if (!earliest) return session;
            const earliestDate = new Date(earliest.scheduled_date || earliest.created_at || 0);
            const sessionDate = new Date(session.scheduled_date || session.created_at || 0);
            return sessionDate < earliestDate ? session : earliest;
          }, null);

          const psychologistId = earliestSession?.psychologist_id || packageRecord.psychologist_id;

          const { created, error: backfillError } = await ensureClientPackageRecord({
            clientId,
            psychologistId,
            packageId,
            sessionId: earliestSession?.id || null,
            purchasedAt: earliestSession?.created_at || new Date().toISOString(),
            packageData: packageRecord,
            consumedSessions: Math.max(completedSessions, 1)
          });

          if (backfillError) {
            console.error('Failed to backfill client package:', backfillError);
          } else if (created) {
            console.log('✅ Backfilled client package for package_id:', packageId);
            backfillAdded = true;
          }
        } catch (backfillException) {
          console.error('Exception while backfilling client package:', backfillException);
        }
      }

      if (backfillAdded) {
        const refetch = await fetchClientPackages();
        if (!refetch.error && refetch.data) {
          clientPackages = refetch.data;
        }
      }
    }

    // Fetch all package sessions to calculate completed_sessions accurately
    // It throws when they cannot be read: no counts and no length without them.
    const allPackageSessionsForCount = await require('../utils/fetchAll').fetchAll(() => supabaseAdmin
      .from('sessions')
      .select('id, package_id, package_group_id, status, package_cancel_rule, session_type, scheduled_date, scheduled_time, package_session_number')
      .eq('client_id', clientId)
      .not('package_id', 'is', null)
      .order('id'));

    // Count per PURCHASE (sessions.package_group_id = client_packages.id), so two purchases of
    // the same plan don't show each other's sessions. Sessions not grouped yet (booked before
    // grouping existed) still count against the oldest purchase of their plan.
    // A cancelled session whose refund is open or sent is `lost`: not to be booked again (story 5.8).
    const { withPlaces, OFF } = require('../utils/packageRefunds');
    const nothing = () => ({ completed: 0, booked: 0, lost: 0, sessions: [] });
    const tally = (map, key, session) => {
      map[key] = map[key] || nothing();
      map[key].sessions.push(session);
      if (session.status === 'completed') map[key].completed += 1;
      else if (session.uses_place) map[key][[...OFF, 'refunded'].includes(session.status) ? 'lost' : 'booked'] += 1;
    };
    const byPurchase = {};
    const ungroupedByPlan = {};
    (await withPlaces(allPackageSessionsForCount)).forEach((session) => {
      if (session.package_group_id) tally(byPurchase, session.package_group_id, session);
      else if (session.package_id) tally(ungroupedByPlan, session.package_id, session);
    });
    // Plan purchases (story 8.2): their sessions have no catalogue package, so they are counted
    // from their group (package_group_id = the purchase), and the plan's name and slug are read.
    // Nothing is read when the client has none, so therapist packages are answered as before.
    const planPurchases = (clientPackages || []).filter((pkg) => pkg.plan_id);
    const plansById = {};
    if (planPurchases.length) {
      const [{ data: planSessions }, { data: planRows }] = await Promise.all([
        supabaseAdmin.from('sessions').select('id, package_id, package_group_id, status, package_cancel_rule').in('package_group_id', planPurchases.map((pkg) => pkg.id)),
        supabaseAdmin.from('plans').select('id, name, slug').in('id', [...new Set(planPurchases.map((pkg) => pkg.plan_id))]),
      ]);
      (await withPlaces(planSessions)).forEach((session) => { if (!session.package_id) tally(byPurchase, session.package_group_id, session); });
      (planRows || []).forEach((plan) => { plansById[plan.id] = plan; });
    }

    // Purchases without a catalogue package: their sessions are only known by their group.
    const { nextSessionMinutes } = require('../utils/sessionMeetDuration');
    const loose = (clientPackages || []).filter((pkg) => !pkg.plan_id && !pkg.package_id).map((pkg) => pkg.id);
    const { data: looseSessions, error: looseError } = loose.length
      ? await supabaseAdmin.from('sessions').select('id, package_id, package_group_id, session_type, status, package_cancel_rule, created_at, package_session_number, psychologist_id').eq('client_id', clientId).in('package_group_id', loose)
        .order('created_at', { ascending: true }).order('package_session_number', { ascending: true })
      : { data: [], error: null };
    if (looseError) throw looseError;
    (await withPlaces(looseSessions)).forEach((session) => { if (!session.package_id) tally(byPurchase, session.package_group_id, session); });
    // The next session is with the therapist of the latest one: staff may have moved them to another.
    const nowWith = new Map((looseSessions || []).map((s) => [s.package_group_id, s.psychologist_id]));
    const moved = (clientPackages || []).filter((pkg) => nowWith.get(pkg.id) && nowWith.get(pkg.id) !== (pkg.psychologist?.id || pkg.psychologist_id));
    if (moved.length) {
      const { data: theirs, error: theirsError } = await supabaseAdmin.from('psychologists').select(THERAPIST_OF_PACKAGE).in('id', moved.map((pkg) => nowWith.get(pkg.id)));
      if (theirsError) throw theirsError;
      moved.forEach((pkg) => {
        pkg.psychologist_id = nowWith.get(pkg.id);
        pkg.psychologist = theirs.find((t) => t.id === pkg.psychologist_id) || null;
      });
    }

    const oldestPurchaseOfPlan = {};
    [...(clientPackages || [])]
      .sort(comparePurchases)
      .forEach((pkg) => { if (!oldestPurchaseOfPlan[pkg.package_id]) oldestPurchaseOfPlan[pkg.package_id] = pkg.id; });

    // A purchase copied from the old system names its therapist only through the package (story 2.4).
    // A plan that is not bound yet has no therapist.
    const unnamed = (clientPackages || []).filter((pkg) => !pkg.psychologist && !pkg.psychologist_id && !pkg.plan_id && pkg.package_id);
    if (unnamed.length) {
      const { data: theirs, error: theirsError } = await supabaseAdmin
        .from('packages')
        .select(`id, psychologist:psychologists(${THERAPIST_OF_PACKAGE})`)
        .in('id', [...new Set(unnamed.map((pkg) => pkg.package_id))]);
      if (theirsError) throw theirsError;
      const byPackage = new Map((theirs || []).map((p) => [p.id, p.psychologist]));
      unnamed.forEach((pkg) => { pkg.psychologist = byPackage.get(pkg.package_id) || null; });
    }

    const normalizedPackages = (clientPackages || []).map((row) => {
      // 0053's columns (story 8.2) are answered for plan purchases only: a therapist package is
      // answered exactly as before 0053. The payment link is never answered.
      const { plan_id: planId, payment_id: _paymentId, expires_at: expiresAt, plan_therapist_types: planTypes, ...pkg } = row;
      const planKeys = planId ? {
        plan_id: planId,
        plan_name: plansById[planId]?.name || null,
        plan_slug: plansById[planId]?.slug || null,
        expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
        plan_therapist_types: Array.isArray(planTypes) ? planTypes : [],
      } : {};
      const totalSessions = deriveSessionCount(pkg);
      const own = byPurchase[pkg.id] || nothing();
      const legacy = oldestPurchaseOfPlan[pkg.package_id] === pkg.id ? (ungroupedByPlan[pkg.package_id] || nothing()) : nothing();

      // Calculate completed_sessions by counting actual completed sessions
      const completedSessions = own.completed + legacy.completed;

      // Calculate booked (but not completed) sessions
      const bookedSessions = own.booked + legacy.booked;
      const lostSessions = own.lost + legacy.lost;

      // Calculate remaining_sessions for display: total - completed (sessions left to complete)
      // This is different from the database remaining_sessions which tracks sessions left to book
      const remainingSessionsForDisplay = Math.max(totalSessions - completedSessions - lostSessions, 0);
      
      // Calculate remaining_sessions_for_booking: total - completed - booked (sessions left to book)
      // This represents how many more sessions can be booked
      // total = completed + booked + remaining_for_booking
      // So: remaining_for_booking = total - completed - booked
      const remainingSessionsForBooking = Math.max(totalSessions - completedSessions - bookedSessions - lostSessions, 0);

      return {
        ...pkg,
        total_sessions: totalSessions,
        // How long the next session is: what is offered, booked and put in the calendar.
        session_minutes: planId ? nextSessionMinutes('individual') : nextSessionMinutes(pkg.package?.package_type || pkg.package_type,
          sessionsOf(pkg, [...allPackageSessionsForCount, ...(looseSessions || [])])),
        completed_sessions: completedSessions,
        remaining_sessions: remainingSessionsForDisplay, // For display: sessions left to complete
        // The number the next booking gets: the lowest free one, not "how many so far, and one more". Null when
        // nothing is left, for a single session or a plan, and beside older sessions that name no purchase.
        next_session_number: remainingSessionsForBooking > 0 && totalSessions > 1 && !planId && !legacy.sessions.length ? freeNumber(own.sessions, totalSessions) : null,
        remaining_sessions_for_booking: remainingSessionsForBooking, // For booking logic: sessions left to book (calculated from completed + booked)
        status: remainingSessionsForDisplay === 0 ? 'completed' : (pkg.status || 'active'),
        currency: pkg.currency || 'INR', // Default to INR (can be enhanced to fetch from payment later)
        // The pack's validity (story 3.14; A3): validity_days and valid_until, or null. Shown
        // beside "Left to use"; nothing here refuses or expires a pack past valid_until.
        ...clientPackageValidity(pkg),
        ...planKeys
      };
    });

    res.json(
      successResponse({
        clientPackages: normalizedPackages
      })
    );

  } catch (error) {
    console.error('Error getting client packages:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching client packages')
    );
  }
};

// Book remaining session from package
const bookRemainingSession = async (req, res, _next, tries = 0) => {
  try {
    const userId = req.user.id;
    const { package_id, scheduled_date, scheduled_time } = req.body;

    console.log('🚀 Starting remaining session booking process...');
    console.log('   - Package ID:', package_id);
    console.log('   - Scheduled Date:', scheduled_date);
    console.log('   - Scheduled Time:', scheduled_time);

    // Validate required fields
    if (!package_id || !scheduled_date || !scheduled_time) {
      return res.status(400).json(
        errorResponse('Missing required fields: package_id, scheduled_date, scheduled_time')
      );
    }

    // Get client ID - use multi-strategy lookup (same pattern as getClientPackages)
    let clientId = null;

    // Priority: 1) client_id (from middleware), 2) user_id (new system), 3) id (old system fallback)
    if (req.user.client_id) {
      clientId = req.user.client_id;
    } else {
      // Try new system: lookup by user_id
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { data: clientByUserId, error: errorByUserId } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('user_id', userId)
        .single();

      if (clientByUserId && !errorByUserId) {
        clientId = clientByUserId.id;
      } else {
        // Fallback to old system: lookup by id (backward compatibility)
        // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
        const { data: clientById, error: errorById } = await supabaseAdmin
          .from('clients')
          .select('id')
          .eq('id', userId)
          .single();

        if (clientById && !errorById) {
          clientId = clientById.id;
        }
      }
    }

    if (!clientId) {
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    // Get client package and verify ownership
    const { data: clientPackage, error: packageError } = await supabaseAdmin
      .from('client_packages')
      .select(`
        *,
        package:packages(
          id,
          package_type,
          description,
          session_count,
          price,
          psychologist_id
        )
      `)
      .eq('id', package_id)
      .eq('client_id', clientId)
      .single();

    if (packageError || !clientPackage) {
      // Another client's plan purchase (story 8.2): 403. Anything else: 404, as before.
      const { data: foreign } = await supabaseAdmin
        .from('client_packages').select('id, plan_id').eq('id', package_id).maybeSingle();
      if (foreign?.plan_id) return fail(res, 403, planPurchaseService.MESSAGES.NOT_YOUR_PLAN, 'NOT_YOUR_PLAN');
      return res.status(404).json(
        errorResponse('Package not found or access denied')
      );
    }

    // A plan purchase (story 8.2, requirement 7): bought on Pricing with no therapist, bound to
    // the first one booked with it, usable until expires_at, counted per purchase (a cancelled
    // session is given back). Each refusal comes before anything is written.
    const isPlan = planPurchaseService.isPlanPurchase(clientPackage);
    let psychologistId;
    let planRoom = null;
    let own = null; // staff sold it without a catalogue package: what it is, its sessions say
    if (isPlan) {
      psychologistId = req.body.psychologist_id || clientPackage.psychologist_id;
      if (!psychologistId) return fail(res, 400, planPurchaseService.MESSAGES.THERAPIST_REQUIRED, 'PSYCHOLOGIST_REQUIRED');
      const refusal = await planPurchaseService.planBookingRefusal(clientPackage, psychologistId, {
        scheduledDate: formatDate(scheduled_date),
        scheduledTime: formatTime(scheduled_time),
      });
      if (refusal) return fail(res, refusal.status, refusal.message, refusal.code);
      planRoom = await purchaseHasRoom(clientPackage);
      if (!planRoom.ok) {
        if (planRoom.httpStatus === 500) return res.status(500).json(errorResponse(planRoom.message));
        return fail(res, 409, planPurchaseService.MESSAGES.PLAN_USED_UP, 'PLAN_USED_UP');
      }
    } else if (!clientPackage.package) {
      own = await purchaseWithoutPlanOf(clientPackage);
      if (!own) return fail(res, 409, 'Please contact our team to book the next session of this package.', 'PACKAGE_NEEDS_TEAM');
      if (own.sessions.filter((s) => s.uses_place).length >= own.session_count) {
        return res.status(400).json(errorResponse('This package has no remaining sessions. All sessions for this package have already been booked or completed.'));
      }
      psychologistId = own.package.psychologist_id;
    } else {
      const quotaCheck = await assertClientPackageHasAvailableSlot(
        supabaseAdmin,
        clientId,
        clientPackage.package
      );
      if (!quotaCheck.ok) {
        return res.status(quotaCheck.httpStatus || 400).json(
          errorResponse(quotaCheck.message || 'No remaining sessions in this package')
        );
      }
      // …and THIS purchase must have a free slot (two purchases of one plan are counted apart).
      const roomCheck = await purchaseHasRoom({ ...clientPackage, session_count: clientPackage.session_count ?? clientPackage.package?.session_count });
      if (!roomCheck.ok) {
        return res.status(roomCheck.httpStatus || 400).json(
          errorResponse(roomCheck.message || 'No remaining sessions in this package')
        );
      }

      psychologistId = clientPackage.package.psychologist_id;
    }
    // Already paid for (package): a switched-off therapist gets the "contact our team" answer.
    if (!(await ensureBookableTherapist(res, psychologistId, { paid: 'package' }))) return;

    // The start must be a free start for this package's session length, with the 10-min break
    // after each (utils/sessionSlots.js).
    const { checkSlotBookable } = require('../utils/sessionSlots');
    // A plan session is an individual 50-minute session (story 8.2).
    // A couple's package typed `package` has couple sessions in it already.
    const remainingPackageType = isPlan ? 'individual' : own ? nextSessionType(null, own.sessions) : await purchaseType(clientPackage);
    const slotCheck = await checkSlotBookable({
      psychologistId,
      date: formatDate(scheduled_date),
      time: formatTime(scheduled_time),
      packageType: remainingPackageType
    });
    if (!slotCheck.ok) {
      return res.status(409).json(Object.assign(errorResponse(slotCheck.message), { code: slotCheck.code }));
    }

    // Double-check: Verify slot isn't already booked in sessions table (race condition protection)
    const formattedDate = formatDate(scheduled_date);
    const formattedTime = formatTime(scheduled_time);
    const { data: existingSession, error: checkError } = await supabaseAdmin
      .from('sessions')
      .select('id, status')
      .eq('psychologist_id', psychologistId)
      .eq('scheduled_date', formattedDate)
      .eq('scheduled_time', formattedTime)
      .in('status', ['booked', 'scheduled', 'reschedule_requested', 'rescheduled'])
      .maybeSingle();

    if (checkError) {
      console.error('Error checking existing session:', checkError);
      return res.status(500).json(
        errorResponse('Error verifying slot availability')
      );
    }

    if (existingSession) {
      console.log('⚠️ Slot already booked - race condition detected');
      return res.status(409).json(
        Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
      );
    }

    // Get client and psychologist details for Google Calendar
    const { data: clientDetails, error: clientDetailsError } = await supabaseAdmin
      .from('clients')
      .select(`
        first_name, 
        last_name, 
        child_name,
        phone_number,
        emergency_contact,
        user:users(email)
      `)
      .eq('id', clientId)
      .single();

    if (clientDetailsError || !clientDetails) {
      console.error('Error fetching client details:', clientDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch client details')
      );
    }

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    // phone: the therapist's booking WhatsApp below needs it (it was never selected).
    const { data: psychologistDetails, error: psychologistDetailsError } = await supabaseAdmin
      .from('psychologists')
      .select('first_name, last_name, email, phone')
      .eq('id', psychologistId)
      .single();

    if (psychologistDetailsError || !psychologistDetails) {
      console.error('Error fetching psychologist details:', psychologistDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch psychologist details')
      );
    }

    // Create session record first (use fallback Meet link initially to prevent timeout)
    // Meet link will be created asynchronously after response is sent
    const fallbackMeetLink = 'https://meet.google.com/new?hs=122&authuser=0';

    // The first plan booking binds the plan to this therapist (compare-and-set: of two first
    // bookings at once for two therapists, one binds; the other is refused). Given back below if
    // the session is not written.
    let boundNow = false;
    if (isPlan) {
      const binding = await planPurchaseService.bindPlan(clientPackage, psychologistId);
      if (!binding.ok) {
        return fail(res, 403, planPurchaseService.MESSAGES.PLAN_NOT_FOR_THERAPIST, 'PLAN_NOT_FOR_THERAPIST');
      }
      boundNow = binding.boundNow;
    }
    
    const sessionData = isPlan ? {
      client_id: clientId,
      psychologist_id: psychologistId,
      package_id: null,
      // The purchase is the session's group from the start, so it counts against the plan.
      package_group_id: clientPackage.id,
      package_session_number: planRoom.used + 1,
      scheduled_date: formatDate(scheduled_date),
      scheduled_time: formatTime(scheduled_time),
      status: 'booked',
      google_calendar_event_id: null,
      google_meet_link: fallbackMeetLink,
      google_calendar_link: null,
      original_scheduled_date: formatDate(scheduled_date),
      session_type: 'Individual Session',
      source: 'website',
      booking_created_at: new Date().toISOString()
    } : {
      client_id: clientId,
      psychologist_id: psychologistId,
      package_id: clientPackage.package?.id || null,
      scheduled_date: formatDate(scheduled_date),
      scheduled_time: formatTime(scheduled_time),
      status: 'booked',
      google_calendar_event_id: null, // Will be updated async
      google_meet_link: fallbackMeetLink, // Fallback initially, will be updated async
      google_calendar_link: null, // Will be updated async
      price: 0, // Free since it's from a package
      original_scheduled_date: formatDate(scheduled_date),
      // An older couple package is typed `package`: only its sessions say it is a couple's
      session_type: remainingPackageType === 'couple' ? 'couple' : own ? 'package' : 'Package Session',
      ...(own ? { session_count: own.session_count, package_session_number: freeNumber(own.sessions, own.session_count) } : {}),
      source: 'website',
      booking_created_at: new Date().toISOString()
    };

    // It joins its purchase as it is written, so that two bookings at once never take one place
    // (a purchase of one session is not a group).
    const bought = deriveSessionCount({ ...clientPackage, session_count: clientPackage.session_count ?? clientPackage.package?.session_count }, 0);
    let purchase = !isPlan && bought > 1 ? { group: clientPackage.id, total: bought } : null;
    // Without a catalogue package as staff's Book next: its number in the same step (0079).
    if (own) purchase = { group: own.id, total: own.session_count, first: own.first, numbers: missingNumbers(own.sessions) };
    if (purchase) sessionData.package_group_id = clientPackage.id;

    // A plan session records its share of the plan's price (paidBy: the plan's price ÷ its
    // sessions), so finance reads it like a package session; therapist pay for it is held.
    const { data: session, error: sessionError } = isPlan
      ? await require('../services/sessionCreationService').insertSessionRow(sessionData, {
        paidBy: { amount: planPurchaseService.perSessionPrice(clientPackage) },
        source: 'bookFromPlan',
        place: { group: clientPackage.id, total: deriveSessionCount(clientPackage) },
      })
      : await insertSessionRow(sessionData, { source: 'bookRemainingSession', ...(purchase ? { place: purchase } : {}) });

    if (sessionError) {
      console.error('Session creation failed:', sessionError);
      if (boundNow) await planPurchaseService.unbindPlan(clientPackage, psychologistId);
      // Another session of it was booked meanwhile, and nothing was written: read it again.
      if (sessionError.code === 'PACKAGE_CHANGED' && tries < 5) return bookRemainingSession(req, res, _next, tries + 1);
      if (sessionError.code === 'PACKAGE_CHANGED') return fail(res, 409, 'This package was changed just now. Please try again.', 'PACKAGE_CHANGED');
      if (sessionError.code === 'PACKAGE_REFUNDED') return fail(res, 409, require('../utils/bookingGuard').PACKAGE_REFUNDED, 'PACKAGE_REFUNDED');
      if (sessionError.code === 'NO_PLACE') {
        return isPlan
          ? fail(res, 409, planPurchaseService.MESSAGES.PLAN_USED_UP, 'PLAN_USED_UP')
          : res.status(400).json(errorResponse('This package has no remaining sessions. All sessions for this package have already been booked or completed.'));
      }
      
      // Check if it's a duplicate key violation (double booking)
      if (sessionError.code === '23505' || 
          sessionError.message?.includes('unique') || 
          sessionError.message?.includes('duplicate')) {
        console.log('⚠️ Double booking detected - slot was just booked by another user');
        return res.status(409).json(
          Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
        );
      }
      
      return res.status(500).json(
        errorResponse('Failed to create session')
      );
    }

    // The session joins the purchase it was booked from (group id = purchase id). A plan
    // session was written in its group, and so was one without a catalogue package.
    if (!isPlan && !own) {
      const grouped = await assignSessionToPurchase(session.id, { ...clientPackage, session_count: clientPackage.session_count ?? clientPackage.package?.session_count });
      if (!grouped.ok) console.error('bookRemainingSession: could not group session', session.id, grouped.error?.message);
    }

    const totalSessions = own ? own.session_count : deriveSessionCount(clientPackage);
    const currentRemaining = Number.isFinite(clientPackage.remaining_sessions)
      ? clientPackage.remaining_sessions
      : Math.max(totalSessions - 1, 0);
    // A plan's sessions left are its total less the sessions now in it (a cancelled one was given back).
    const updatedRemaining = isPlan
      ? Math.max(totalSessions - (planRoom.used + 1), 0)
      : own ? totalSessions - own.sessions.filter((s) => s.uses_place).length - 1 : Math.max(currentRemaining - 1, 0);

    // Calculate completed sessions by counting actual completed sessions from database
    // This ensures accuracy regardless of package size (3, 6, 8, etc.)
    const { data: packageSessions, error: sessionsError } = await supabaseAdmin
      .from('sessions')
      .select('id, status')
      .eq('package_group_id', clientPackage.id); // this purchase only, not every purchase of the plan

    const completedSessions = (!sessionsError && packageSessions)
      ? packageSessions.filter(s => s.status === 'completed').length
      : 0;

    // Update remaining sessions in client package
    const { error: updateError } = await supabaseAdmin
      .from('client_packages')
      .update({
        remaining_sessions: updatedRemaining,
        updated_at: new Date().toISOString()
      })
      .eq('id', package_id);

    if (updateError) {
      console.error('Failed to update remaining sessions:', updateError);
      // Continue even if update fails
    }

    // Prepare names for notifications
    const clientName = getClientDisplayName(clientDetails, 'Client');
    const psychologistName = `${psychologistDetails.first_name} ${psychologistDetails.last_name}`.trim();

    // Package information for notifications
    const packageInfo = {
      totalSessions: totalSessions,
      completedSessions: completedSessions,
      remainingSessions: updatedRemaining,
      packageType: isPlan ? 'individual' : (clientPackage.package?.package_type || null)
    };

    // Send response immediately (don't wait for Meet link or notifications)
    res.json(
      successResponse({
        session,
        message: 'Session booked successfully',
        packageInfo: {
          totalSessions,
          completedSessions,
          remainingSessions: updatedRemaining
        }
      })
    );
    
    // All remaining code runs asynchronously (after response is sent)
    // Use setImmediate to ensure response is sent first
    setImmediate(async () => {
      try {
        // Create Meet link asynchronously (after response is sent - doesn't block user)
        console.log('🔄 Creating real Google Meet link for package session (async)...');
        
        const meetMinutes = getMeetEventDurationMinutes(remainingPackageType);
        const clientName = getClientDisplayName(clientDetails, 'Client');
        const psychologistName = getPsychologistDisplayName(psychologistDetails);
        const meetSessionData = {
          summary: buildKoottSessionTitle({ clientName, psychologistName }),
          description: buildKoottSessionDescription({
            clientName,
            psychologistName,
            clientPhone: clientDetails?.phone_number,
            emergencyContact: clientDetails?.emergency_contact,
          }),
          startDate: scheduled_date,
          startTime: scheduled_time,
          endTime: addMinutesToTime(scheduled_time, meetMinutes),
          clientEmail: Array.isArray(clientDetails.user)
            ? clientDetails.user[0]?.email
            : clientDetails.user?.email,
          psychologistEmail: psychologistDetails?.email
        };

        // Try to get psychologist OAuth tokens for better Meet link creation
        let userAuth = null;
        const { data: psychologistWithAuth } = await supabaseAdmin
          .from('psychologists')
          .select('google_calendar_credentials')
          .eq('id', psychologistId)
          .single();

        if (psychologistWithAuth?.google_calendar_credentials) {
          let credentials = psychologistWithAuth.google_calendar_credentials;
          if (typeof credentials === 'string') {
            try {
              credentials = JSON.parse(credentials);
            } catch (_) {
              credentials = null;
            }
          }
          if (credentials?.access_token) {
            userAuth = {
              access_token: credentials.access_token,
              refresh_token: credentials.refresh_token,
              expiry_date: credentials.expiry_date
            };
            console.log('✅ Using psychologist OAuth tokens for Meet link creation');
          }
        }

        let emailMeetLink = fallbackMeetLink;
        let emailCalendarEventId = null;

        const meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, userAuth);
        
        if (meetResult.success) {
          const meetData = {
            meetLink: meetResult.meetLink,
            eventId: meetResult.eventId,
            calendarLink: meetResult.eventLink || null,
            method: meetResult.method
          };
          emailMeetLink = meetData.meetLink;
          emailCalendarEventId = meetData.eventId;
          console.log('✅ Real Meet link created successfully (async):', meetResult);
          
          // Update session with real Meet link
          await supabaseAdmin
            .from('sessions')
            .update({
              google_calendar_event_id: meetData.eventId,
              google_meet_link: meetData.meetLink,
              google_meet_join_url: meetData.meetLink,
              google_meet_start_url: meetData.meetLink,
              google_calendar_link: meetData.calendarLink,
              updated_at: new Date().toISOString()
            })
            .eq('id', session.id);
          
          console.log('✅ Session updated with real Meet link');

          if (meetResult.refreshedTokens && psychologistId) {
            try {
              await supabaseAdmin
                .from('psychologists')
                .update({
                  google_calendar_credentials: {
                    access_token: meetResult.refreshedTokens.access_token,
                    refresh_token: meetResult.refreshedTokens.refresh_token,
                    expiry_date: meetResult.refreshedTokens.expiry_date
                  }
                })
                .eq('id', psychologistId);
              console.log('✅ Persisted refreshed Google Calendar OAuth tokens (package booking async)');
            } catch (tokenPersistErr) {
              console.error('⚠️ Failed to persist refreshed OAuth tokens:', tokenPersistErr.message);
            }
          }
        } else {
          console.log('⚠️ Meet link creation failed (async), keeping fallback');
        }

        // Send email after Meet/Calendar (avoid duplicate calendar entries from .ics + API invite)
        try {
          const emailService = require('../utils/emailService');

          await emailService.sendSessionConfirmation({
            clientEmail: clientDetails.user?.email || clientDetails.email || 'client@placeholder.com',
            psychologistEmail: psychologistDetails?.email || 'psychologist@placeholder.com',
            clientName,
            psychologistName,
            sessionId: session.id,
            scheduledDate: scheduled_date,
            scheduledTime: scheduled_time,
            meetLink: emailMeetLink,
            googleCalendarEventId: emailCalendarEventId,
            price: null, // null for package sessions (already paid as part of package)
            status: 'booked',
            psychologistId: psychologistId,
            clientId: clientId,
            packageInfo: packageInfo,
            durationMinutes: meetMinutes
          });
          console.log('✅ Email notifications sent successfully');
        } catch (emailError) {
          console.error('❌ Error sending email notifications:', emailError);
          // Continue even if email fails
        }

        // WhatsApp notifications via Interakt templates
        try {
          const whatsapp = require('../utils/whatsapp');

          // Client → booking_confirmation_v1
          const clientPhone = clientDetails.phone_number || null;
          if (clientPhone && emailMeetLink) {
            const r = await whatsapp.sendBookingConfirmation(clientPhone, { event: { session: session.id, therapist: psychologistId },
              clientName: clientDetails.child_name && clientDetails.child_name.trim() !== '' && clientDetails.child_name.toLowerCase() !== 'pending'
                ? clientDetails.child_name
                : `${clientDetails.first_name || ''} ${clientDetails.last_name || ''}`.trim(),
              psychologistName,
              date: scheduled_date, time: scheduled_time, meetLink: emailMeetLink,
            });
            if (r?.success) console.log('✅ booking_confirmation_v1 sent to client');
            else console.warn('⚠️ booking_confirmation_v1 to client failed:', r?.error || r?.reason);
          }

          // Therapist → therapistconfirmation
          const psychologistPhone = psychologistDetails.phone || null;
          if (psychologistPhone && emailMeetLink) {
            const r = await whatsapp.sendSessionNotificationPsychologist(psychologistPhone, { event: { session: session.id, therapist: psychologistId },
              therapistName: psychologistName,
              clientName, date: scheduled_date, time: scheduled_time,
              meetLink: emailMeetLink,
            });
            if (r?.success) console.log('✅ therapistconfirmation sent to therapist');
            else console.warn('⚠️ therapistconfirmation failed:', r?.error || r?.reason);
          }
        } catch (waError) {
          console.error('❌ Error sending WhatsApp via Interakt:', waError.message || waError);
        }

        console.log('✅ Remaining session booked successfully');
        // PRIORITY: Check and send reminder immediately if remaining session booking is 2 hours away
        // This gives new bookings priority over batch reminder processing
        try {
          const sessionReminderService = require('../services/sessionReminderService');
          // Run asynchronously to not block the response
          sessionReminderService.checkAndSendReminderForSessionId(session.id).catch(err => {
            console.error('❌ Error in priority reminder check:', err);
            // Don't block response - reminder will be sent in next hourly check
          });
        } catch (reminderError) {
          console.error('❌ Error initiating priority reminder check:', reminderError);
          // Don't block response
        }
      } catch (asyncError) {
        console.error('❌ Error in async post-booking operations:', asyncError);
      }
    });

  } catch (error) {
    console.error('Error booking remaining session:', error);
    res.status(500).json(
      errorResponse('Internal server error while booking session')
    );
  }
};

// Reserve a time slot for payment (without creating session)
const reserveTimeSlot = async (req, res) => {
  try {
    const userId = req.user.id;
    const { psychologist_id, scheduled_date, scheduled_time, package_id } = req.body;

    console.log('🔍 Step 1: Client validation');
    // Get client by user_id (new system); fallback to id (legacy)
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let { data: client, error: clientError } = await supabaseAdmin
      .from('clients')
      .select('*')
      .eq('user_id', userId)
      .single();

    if (clientError || !client) {
      const fallback = await supabaseAdmin
        .from('clients')
        .select('*')
        .eq('id', userId)
        .single();
      client = fallback.data;
      clientError = fallback.error;
    }

    if (clientError || !client) {
      console.log('❌ Client not found');
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    const clientId = client.id;
    console.log('   - Client ID:', clientId);
    console.log('   - User ID:', userId);
    console.log('   - User Role:', req.user.role);

    if (!(await ensureBookableTherapist(res, psychologist_id))) return;

    // Check if time slot is available
    console.log('🔍 Step 2: Checking time slot availability...');
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: existingSessions } = await supabaseAdmin
      .from('sessions')
      .select('id')
      .eq('psychologist_id', psychologist_id)
      .eq('scheduled_date', scheduled_date)
      .eq('scheduled_time', scheduled_time)
      .eq('status', 'booked');

    if (existingSessions && existingSessions.length > 0) {
      console.log('❌ Time slot already booked');
      return res.status(400).json(
        errorResponse('This time slot is already booked')
      );
    }

    console.log('✅ Time slot is available');

    // Get psychologist details first (needed for psychiatrist 15/30 min pricing)
    const { data: psychologistDetails } = await supabaseAdmin
      .from('psychologists')
      .select('*')
      .eq('id', psychologist_id)
      .single();

    if (!psychologistDetails) {
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    const isPsychiatrist = (psychologistDetails.designation || '').toLowerCase().includes('psychiatrist');

    // Get package details for pricing (skip DB lookup for psychiatrist virtual package IDs)
    let package = null;
    const psychiatristVirtualIds = ['individual-15', 'individual-30'];
    if (package_id && package_id !== 'individual' && !psychiatristVirtualIds.includes(package_id)) {
      console.log('🔍 Looking up package with ID:', package_id);
      const { data: packageData, error: packageError } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('id', package_id)
        .single();
      
      if (packageError) {
        console.error('❌ Package lookup error:', packageError);
        return res.status(404).json(
          errorResponse(`Package not found`)
        );
      }
      
      if (!packageData) {
        console.error('❌ Package not found for ID:', package_id);
        return res.status(404).json(
          errorResponse('Selected package not found. Please select a valid package.')
        );
      }
      
        package = packageData;
      // Switched off by staff: not for sale (only `false` counts; story 5.8).
      if (package.is_active === false) {
        return res.status(400).json(errorResponse('Invalid package selected'));
      }
      console.log('✅ Package found:', {
        id: package.id,
        name: package.name,
        price: package.price,
        session_count: package.session_count
      });
      
      // Validate package has a price
      if (!package.price || package.price <= 0) {
        console.error('❌ Package price is missing or invalid:', package.price);
        return res.status(400).json(
          errorResponse('Selected package has an invalid price. Please contact support.')
        );
      }
    } else if (psychiatristVirtualIds.includes(package_id)) {
      console.log('ℹ️ Psychiatrist individual session (15 or 30 min) selected');
    } else {
      console.log('ℹ️ Individual session selected');
    }

    // Determine price - no fallback, must be explicit
    let price = null;
    
    if (package) {
      // Package booking - use package price
      price = package.price;
      console.log('💰 Using package price:', price);
    } else if (package_id === 'individual-15' && isPsychiatrist) {
      // Psychiatrist 15 min session
      const p = psychologistDetails.psychiatrist_15min_price ?? psychologistDetails.price;
      price = p != null ? parseFloat(p) : null;
      console.log('💰 Using psychiatrist_15min_price:', price);
    } else if (package_id === 'individual-30' && isPsychiatrist) {
      // Psychiatrist 30 min session
      const p = psychologistDetails.psychiatrist_30min_price ?? psychologistDetails.price;
      price = p != null ? parseFloat(p) : null;
      console.log('💰 Using psychiatrist_30min_price:', price);
    } else {
      // Individual session (non-psychiatrist or generic individual)
      if (psychologistDetails.individual_session_price) {
        price = parseFloat(psychologistDetails.individual_session_price);
        console.log('✅ Using individual_session_price field:', price);
      } else if (psychologistDetails.description) {
        const priceMatch = psychologistDetails.description.match(/Individual Session Price: [₹\$](\d+(?:\.\d+)?)/);
        if (priceMatch) {
          price = parseFloat(priceMatch[1]);
          console.log('✅ Extracted individual price from description:', price);
        }
      }

      // Validate individual session price
      if (!price || price <= 0 || isNaN(price)) {
        console.error('❌ Individual session price is missing or invalid:', {
          individual_session_price: psychologistDetails.individual_session_price,
          psychiatrist_15min_price: psychologistDetails.psychiatrist_15min_price,
          psychiatrist_30min_price: psychologistDetails.psychiatrist_30min_price,
          hasDescription: !!psychologistDetails.description
        });
        return res.status(400).json(
          errorResponse('Individual session price is not configured. Please select a package or contact support.')
        );
      }
    }
    
    // Final validation - price must be valid
    if (!price || price <= 0 || isNaN(price)) {
      console.error('❌ Final price validation failed:', price);
      return res.status(400).json(
        errorResponse('Unable to determine session price. Please contact support.')
      );
    }
    
    console.log('💰 Final price:', price);

    // The slot must still be free for THIS session's length: individual 50 min,
    // couple 80 min, 10-min break after each — so a couple booking can clash
    // with neighbouring starts that an exact-time check would miss.
    const { checkSlotBookable } = require('../utils/sessionSlots');
    const slotCheck = await checkSlotBookable({
      psychologistId: psychologist_id,
      date: scheduled_date,
      time: scheduled_time,
      packageType: package?.package_type || 'individual',
      ignoreClientId: clientId
    });
    if (!slotCheck.ok) {
      return res.status(409).json(Object.assign(errorResponse(slotCheck.message), { code: slotCheck.code }));
    }

    res.json({
      success: true,
      data: {
        clientId: clientId,
        psychologistId: psychologist_id,
        scheduledDate: scheduled_date,
        scheduledTime: scheduled_time,
        packageId: package_id,
        price: price,
        package: package,
        psychologist: psychologistDetails
      }
    });

  } catch (error) {
    console.error('❌ Reserve time slot error:', error);
    res.status(500).json(
      errorResponse('Internal server error while reserving time slot')
    );
  }
};

// Get free assessment availability for rescheduling
const getFreeAssessmentAvailabilityForReschedule = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const userId = req.user.id;

    console.log('📅 Fetching free assessment availability for reschedule');
    console.log('   - Session ID:', sessionId);
    console.log('   - User ID:', userId);

    // Get client ID - userId is from users.id, so we need to query clients.user_id
    const { data: client } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('user_id', userId)
      .single();

    if (!client) {
      return res.status(404).json(
        errorResponse('Client profile not found')
      );
    }

    // Get existing session and verify ownership
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('client_id', client.id)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found or access denied')
      );
    }

    // Check if this is a free assessment session
    if (session.session_type !== 'free_assessment') {
      return res.status(400).json(
        errorResponse('This endpoint is only for free assessment sessions')
      );
    }

    // IST today and the next 30 days (utils/istDate: before 05:30 IST the UTC date is
    // still yesterday; 12.3 found in passing, fixed in E12)
    const { todayIst, addDaysYmd } = require('../utils/istDate');
    const fromYmd = todayIst();
    const toYmd = addDaysYmd(fromYmd, 30);

    // Fetch free assessment availability for the next 30 days
    const { data: dateConfigs, error: configError } = await supabaseAdmin
      .from('free_assessment_date_configs')
      .select('date, time_slots')
      .gte('date', fromYmd)
      .lte('date', toYmd)
      .order('date', { ascending: true });

    if (configError) {
      console.error('Error fetching free assessment configs:', configError);
      return res.status(500).json(
        errorResponse('Failed to fetch free assessment availability')
      );
    }

    console.log('📅 Fetched date configs:', dateConfigs);
    console.log('📅 Sample time_slots structure:', dateConfigs?.[0]?.time_slots);

    // Process availability data
    const availabilityData = {};

    // Bookings for every configured date with slots: one read per table, paged past
    // PostgREST's 1000-row cap (story 12.3, CH-18; was two reads per date).
    const flatSlots = (obj) => Object.values(obj || {}).filter(Array.isArray).flat();
    const bookedDates = (dateConfigs || []).filter((c) => flatSlots(c.time_slots).length > 0).map((c) => c.date);
    const sessionsByDate = new Map();
    const assessmentsByDate = new Map();
    if (bookedDates.length) {
      const { fetchAll } = require('../utils/fetchAll');
      const group = (rows, into) => (rows || []).forEach((r) => into.set(r.scheduled_date, [...(into.get(r.scheduled_date) || []), r]));
      const [allSessions, allAssessments] = await Promise.all([
        fetchAll(() => supabaseAdmin
          .from('sessions')
          .select('id, scheduled_date, scheduled_time')
          .in('scheduled_date', bookedDates)
          .eq('session_type', 'free_assessment')
          .in('status', ['booked', 'rescheduled', 'confirmed'])
          .order('id', { ascending: true })).catch(() => []),
        fetchAll(() => supabaseAdmin
          .from('free_assessments')
          .select('id, scheduled_date, scheduled_time')
          .in('scheduled_date', bookedDates)
          .eq('status', 'booked')
          .order('id', { ascending: true })).catch(() => []),
      ]);
      group(allSessions, sessionsByDate);
      group(allAssessments, assessmentsByDate);
    }

    for (const config of dateConfigs || []) {
      const date = config.date;
      const timeSlotsObj = config.time_slots || {};
      
      // Convert the object structure to a flat array of time slots
      let allTimeSlots = [];
      
      // Extract time slots from all categories
      Object.values(timeSlotsObj).forEach(categorySlots => {
        if (Array.isArray(categorySlots)) {
          allTimeSlots = allTimeSlots.concat(categorySlots);
        }
      });
      
      console.log(`📅 Date ${date} - All time slots:`, allTimeSlots);
      
      // Skip if no time slots available
      if (allTimeSlots.length === 0) {
        continue;
      }
      
      // Existing bookings for this date (read above for every date at once)
      const bookedSessions = sessionsByDate.get(date) || [];
      const bookedAssessments = assessmentsByDate.get(date) || [];

      // Count bookings per time slot
      const bookingCounts = {};
      
      // Count session bookings
      bookedSessions?.forEach(booking => {
        bookingCounts[booking.scheduled_time] = (bookingCounts[booking.scheduled_time] || 0) + 1;
      });

      // Count assessment bookings
      bookedAssessments?.forEach(booking => {
        bookingCounts[booking.scheduled_time] = (bookingCounts[booking.scheduled_time] || 0) + 1;
      });

      // Filter available slots
      const availableSlots = allTimeSlots
        .filter(timeSlot => {
          const currentBookings = bookingCounts[timeSlot] || 0;
          return currentBookings < 20; // Max 20 bookings per slot
        })
        .map(timeSlot => ({
          time: timeSlot,
          displayTime: timeSlot,
          availableBookings: 20 - (bookingCounts[timeSlot] || 0),
          maxBookings: 20,
          currentBookings: bookingCounts[timeSlot] || 0
        }));

      if (availableSlots.length > 0) {
        availabilityData[date] = {
          availableSlots: availableSlots.length,
          totalSlots: allTimeSlots.length,
          slots: availableSlots
        };
      }
    }

    console.log('✅ Free assessment availability fetched successfully');
    
    res.json(
      successResponse({
        session: session,
        availability: availabilityData,
        dateRange: {
          start: fromYmd,
          end: toYmd
        }
      })
    );

  } catch (error) {
    console.error('Get free assessment availability error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching availability')
    );
  }
};

/**
 * Book a session using an existing payment credit (no new payment).
 * Expects: transaction_id, scheduled_date, scheduled_time, psychologist_id (must match credit).
 */
const bookSessionWithCredit = async (req, res) => {
  try {
    const { psychologist_id, scheduled_date, scheduled_time, transaction_id } = req.body;

    if (!psychologist_id || !scheduled_date || !scheduled_time || !transaction_id) {
      return res.status(400).json(
        errorResponse('Missing required fields: psychologist_id, scheduled_date, scheduled_time, transaction_id')
      );
    }

    const userId = req.user.id;
    const userRole = req.user.role;

    if (userRole !== 'client') {
      return res.status(403).json(
        errorResponse('Only clients can book sessions')
      );
    }

    // Get client profile: try user_id first (new system), then id (legacy)
    let client = null;
    let clientError = null;
    const { data: clientByUserId, error: errorByUserId } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('user_id', userId)
      .single();
    if (clientByUserId && !errorByUserId) {
      client = clientByUserId;
    } else {
      const { data: clientById, error: errorById } = await supabaseAdmin
        .from('clients')
        .select('id')
        .eq('id', userId)
        .single();
      if (clientById && !errorById) {
        client = clientById;
      } else {
        clientError = errorByUserId || errorById;
      }
    }

    if (clientError || !client) {
      console.error('Client profile not found:', clientError);
      return res.status(404).json(
        errorResponse('Client profile not found. Please complete your profile first.')
      );
    }

    const clientId = client.id;

    // Look up the payment credit
    const { data: payment, error: paymentError } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('transaction_id', transaction_id)
      .eq('client_id', clientId)
      .single();

    if (paymentError || !payment) {
      console.error('Payment credit not found:', paymentError);
      return res.status(404).json(
        errorResponse('Payment credit not found')
      );
    }

    // Credit is valid only if payment is still pending, has a Razorpay payment id and no session yet
    if (payment.status !== 'pending' || !payment.razorpay_payment_id || payment.session_id) {
      return res.status(400).json(
        errorResponse('This payment credit has already been used or is not available')
      );
    }

    if (payment.psychologist_id !== psychologist_id) {
      return res.status(400).json(
        errorResponse('This payment credit is not valid for the selected psychologist')
      );
    }

    // Refused before anything is made for it; the database refuses the same when it happens at the
    // same moment (0063, claim_therapist_time). The same request twice gets the same answer.
    const refuseUsed = async () => {
      const used = await sessionOfPayment(payment.id);
      if (used && used.scheduled_date === formatDate(scheduled_date) && String(used.scheduled_time).slice(0, 5) === formatTime(scheduled_time).slice(0, 5) && used.status === 'booked') {
        return res.json(successResponse({ sessionId: used.id, paymentId: payment.id }, 'Session already exists for this slot (idempotent)'));
      }
      return used ? res.status(409).json(Object.assign(errorResponse('This payment already has its session. Please see your bookings.'), { code: 'PAYMENT_USED' })) : null;
    };
    const refuseRefunding = () => res.status(409).json(Object.assign(errorResponse('This payment is being refunded, so no session can be booked with it.'), { code: 'PAYMENT_REFUNDING' }));
    if (await refuseUsed()) return;
    if (await require('./razorpayWebhookController').takenSlotRequest(payment.id)) return refuseRefunding();

    // Already paid for (credit): a switched-off therapist gets the "contact our team" answer.
    if (!(await ensureBookableTherapist(res, psychologist_id, { paid: 'credit' }))) return;

    // Check time slot availability — for this credit's session length, with the 10-min break.
    console.log('🔍 Checking time slot availability for credit booking...');
    const { checkSlotBookable } = require('../utils/sessionSlots');
    let creditPackageType = 'individual';
    if (payment.package_id && String(payment.package_id) !== 'individual') {
      const { data: creditPkgType } = await supabaseAdmin
        .from('packages')
        .select('package_type')
        .eq('id', payment.package_id)
        .maybeSingle();
      creditPackageType = creditPkgType?.package_type || 'individual';
    }
    const slotCheck = await checkSlotBookable({
      psychologistId: psychologist_id,
      date: formatDate(scheduled_date),
      time: formatTime(scheduled_time),
      packageType: creditPackageType,
      ignoreClientId: clientId
    });
    if (!slotCheck.ok) {
      return res.status(409).json(Object.assign(errorResponse(slotCheck.message), { code: slotCheck.code }));
    }

    console.log('✅ Time slot is available for credit booking');

    // Pre-check: Verify slot isn't already booked in sessions table (race condition protection)
    const formattedDate = formatDate(scheduled_date);
    const formattedTime = formatTime(scheduled_time);
    const { data: existingSession, error: checkError } = await supabaseAdmin
      .from('sessions')
      .select('id, status')
      .eq('psychologist_id', psychologist_id)
      .eq('scheduled_date', formattedDate)
      .eq('scheduled_time', formattedTime)
      .in('status', ['booked', 'scheduled', 'reschedule_requested', 'rescheduled'])
      .maybeSingle();

    if (checkError) {
      console.error('Error checking existing session:', checkError);
      return res.status(500).json(
        errorResponse('Error verifying slot availability')
      );
    }

    if (existingSession) {
      console.log('⚠️ Slot already booked - race condition detected');
      return res.status(409).json(
        Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
      );
    }

    const creditMeetMinutes = getMeetEventDurationMinutes(creditPackageType);

    // Fetch client and psychologist details for meet link
    const { data: clientDetails, error: clientDetailsError } = await supabaseAdmin
      .from('clients')
      .select(`
        first_name, 
        last_name, 
        child_name,
        phone_number,
        emergency_contact,
        user:users(email)
      `)
      .eq('id', clientId)
      .single();

    if (clientDetailsError || !clientDetails) {
      console.error('Error fetching client details for credit booking:', clientDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch client details')
      );
    }

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: psychologistDetails, error: psychologistDetailsError } = await supabaseAdmin
      .from('psychologists')
      .select('first_name, last_name, email, phone, google_calendar_credentials')
      .eq('id', psychologist_id)
      .single();

    if (psychologistDetailsError || !psychologistDetails) {
      console.error('Error fetching psychologist details for credit booking:', psychologistDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch psychologist details')
      );
    }

    // Create Google Meet link (same as normal booking)
    let meetData = null;
    try {
      let creds = psychologistDetails.google_calendar_credentials;
      if (typeof creds === 'string') {
        try {
          creds = JSON.parse(creds);
        } catch (_) {
          creds = null;
        }
      }
      let userAuth = null;
      if (creds?.access_token) {
        userAuth = {
          access_token: creds.access_token,
          refresh_token: creds.refresh_token,
          expiry_date: creds.expiry_date
        };
        console.log('✅ Credit booking: using psychologist Google Calendar OAuth');
      }

      const clientName = getClientDisplayName(clientDetails, 'Client');
      const psychologistName = getPsychologistDisplayName(psychologistDetails);
      const sessionData = {
        summary: buildKoottSessionTitle({ clientName, psychologistName }),
        description: buildKoottSessionDescription({
          clientName,
          psychologistName,
          clientPhone: clientDetails?.phone_number,
          emergencyContact: clientDetails?.emergency_contact,
        }),
        startDate: scheduled_date,
        startTime: scheduled_time,
        endTime: addMinutesToTime(scheduled_time, creditMeetMinutes),
        clientEmail: Array.isArray(clientDetails.user)
          ? clientDetails.user[0]?.email
          : clientDetails.user?.email,
        psychologistEmail: psychologistDetails.email
      };

      const meetResult = await meetLinkService.generateSessionMeetLink(sessionData, userAuth);
      if (meetResult.success) {
        meetData = {
          meetLink: meetResult.meetLink,
          eventId: meetResult.eventId,
          calendarLink: meetResult.eventLink || null,
          method: meetResult.method,
          _refreshedTokens: meetResult.refreshedTokens || null
        };
      } else {
        meetData = {
          meetLink: meetResult.meetLink,
          eventId: null,
          calendarLink: null,
          method: meetResult.method || 'fallback'
        };
      }
    } catch (meetError) {
      console.error('⚠️ Error creating Google Meet link for credit booking:', meetError);
    }

    // Create session using the existing payment (formatted date/time already computed above)
    const sessionInsert = {
      client_id: clientId,
      psychologist_id: psychologist_id,
      scheduled_date: formattedDate,
      scheduled_time: formattedTime,
      status: 'booked',
      // price and booking_for: insertSessionRow's paidBy below (story 3.14; utils/paidSessionFields).
      payment_id: payment.id,
      original_scheduled_date: formattedDate
    };
    const creditPackage = purchasedPackage(payment);
    sessionInsert.session_type = payment.session_type || await typeOfPaidSession(creditPackage);
    if (creditPackage) sessionInsert.package_id = creditPackage;

    if (meetData) {
      sessionInsert.google_meet_link = meetData.meetLink;
      if (meetData.eventId) sessionInsert.google_calendar_event_id = meetData.eventId;
      if (meetData.calendarLink) sessionInsert.google_calendar_link = meetData.calendarLink;
    }

    const { data: session, error: sessionError } = await insertSessionRow(sessionInsert, {
      paidBy: payment,
      source: 'bookSessionWithCredit',
      ignoreClientId: clientId,
    });

    if (sessionError) {
      console.error('❌ Session creation failed for credit booking:', sessionError);
      if (sessionError.code === 'PAYMENT_REFUNDING') return refuseRefunding();
      if (sessionError.code === 'PAYMENT_USED' && await refuseUsed()) return;
      // Unique constraint violation (23505): slot/session already exists; return existing session idempotently
      if (sessionError.code === '23505') {
        const { data: existingSession, error: fetchErr } = await supabaseAdmin
          .from('sessions')
          .select('*')
          .eq('payment_id', payment.id)
          .eq('psychologist_id', psychologist_id)
          .eq('scheduled_date', formattedDate)
          .eq('scheduled_time', formattedTime)
          .maybeSingle();
        if (!fetchErr && existingSession) {
          return res.json(
            successResponse(
              { sessionId: existingSession.id, paymentId: payment.id },
              'Session already exists for this slot (idempotent)'
            )
          );
        }
        return res.status(409).json(
          Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
        );
      }
      return res.status(500).json(
        errorResponse('Failed to create session with existing payment. Please contact support.')
      );
    }

    if (meetData?._refreshedTokens) {
      try {
        await supabaseAdmin
          .from('psychologists')
          .update({
            google_calendar_credentials: {
              access_token: meetData._refreshedTokens.access_token,
              refresh_token: meetData._refreshedTokens.refresh_token,
              expiry_date: meetData._refreshedTokens.expiry_date
            }
          })
          .eq('id', psychologist_id);
        console.log('✅ Persisted refreshed Google Calendar OAuth tokens (credit booking)');
      } catch (tokenPersistErr) {
        console.error('⚠️ Failed to persist refreshed OAuth tokens:', tokenPersistErr.message);
      }
    }

    // Mark payment as fully used. The purchase of a package first: when it cannot be written, the
    // payment stays without its session, and booking-recovery finishes both.
    const recorded = !creditPackage || await recordPurchase({ clientId, psychologistId: psychologist_id, packageId: creditPackage, sessionId: session.id });
    const { error: updateError } = await supabaseAdmin
      .from('payments')
      .update({
        status: 'success',
        ...(recorded ? { session_id: session.id } : {}),
        completed_at: payment.completed_at || new Date().toISOString()
      })
      .eq('id', payment.id);

    if (updateError) {
      console.error('⚠️ Failed to update payment status after credit booking:', updateError);
    }

    // Send email + WhatsApp notifications (mirror bookSession)
    try {
      const emailService = require('../utils/emailService');
      const clientName = getClientDisplayName(clientDetails, 'Client');
      const psychologistName = `${psychologistDetails.first_name || ''} ${psychologistDetails.last_name || ''}`.trim() || 'Psychologist';

      await emailService.sendSessionConfirmation({
        clientEmail: clientDetails.user?.email || 'client@placeholder.com',
        psychologistEmail: psychologistDetails?.email || 'psychologist@placeholder.com',
        clientName,
        psychologistName,
        sessionId: session.id,
        scheduledDate: formattedDate,
        scheduledTime: formattedTime,
        meetLink: meetData?.meetLink || 'https://meet.google.com/new',
        googleCalendarEventId: meetData?.eventId,
        price: session.price,
        durationMinutes: creditMeetMinutes
      });
      console.log('✅ Email notifications sent for credit booking');

      try {
        const whatsapp = require('../utils/whatsapp');

        // Client → booking_confirmation_v1
        const clientPhone = clientDetails.phone_number || null;
        if (clientPhone && meetData?.meetLink) {
          const r = await whatsapp.sendBookingConfirmation(clientPhone, { event: { session: session.id, therapist: psychologist_id },
            clientName: getClientDisplayName(clientDetails, 'Client'),
            psychologistName,
            date: formattedDate, time: formattedTime, meetLink: meetData.meetLink,
          });
          if (r?.success) console.log('✅ booking_confirmation_v1 sent to client (credit booking)');
          else console.warn('⚠️ booking_confirmation_v1 (credit) failed:', r?.error || r?.reason);
        }

        // Therapist → therapistconfirmation
        const psychologistPhone = psychologistDetails.phone || null;
        if (psychologistPhone && meetData?.meetLink) {
          const r = await whatsapp.sendSessionNotificationPsychologist(psychologistPhone, { event: { session: session.id, therapist: psychologist_id },
            therapistName: psychologistName,
            clientName, date: formattedDate, time: formattedTime,
            meetLink: meetData.meetLink,
          });
          if (r?.success) console.log('✅ therapistconfirmation sent to therapist (credit booking)');
          else console.warn('⚠️ therapistconfirmation (credit) failed:', r?.error || r?.reason);
        }
      } catch (waErr) {
        console.warn('⚠️ Interakt WhatsApp skipped for credit booking:', waErr?.message);
      }
    } catch (notifyErr) {
      console.warn('⚠️ Notification error for credit booking:', notifyErr?.message);
    }

    // Log successful booking
    await userInteractionLogger.logBooking({
      userId: req.user.id,
      userRole: req.user.role,
      psychologistId: psychologist_id,
      packageId: payment.package_id,
      scheduledDate: scheduled_date,
      scheduledTime: scheduled_time,
      price: payment.amount,
      status: 'success',
      sessionId: session.id,
      paymentId: payment.id
    });

    return res.json(
      successResponse(
        {
          sessionId: session.id,
          paymentId: payment.id
        },
        'Session booked successfully using existing payment'
      )
    );
  } catch (error) {
    console.error('Book session with credit error:', error);
    
    // Log failed booking (no await so .catch() handles rejection and response is always sent)
    userInteractionLogger.logBooking({
      userId: req.user?.id,
      userRole: req.user?.role,
      psychologistId: req.body?.psychologist_id,
      packageId: req.body?.package_id,
      scheduledDate: req.body?.scheduled_date,
      scheduledTime: req.body?.scheduled_time,
      price: null,
      status: 'failure',
      error: error
    }).catch(logErr => {
      console.error('Failed to log booking failure:', logErr);
    });
    
    res.status(500).json(
      errorResponse('Internal server error while booking session with existing payment')
    );
  }
};

/* -------------------------------------------------------------------------------------
 * Client change requests and therapist switch (utils/clientRequests.js)
 * ----------------------------------------------------------------------------------- */

async function clientAndSession(req) {
  const { data: client } = await supabaseAdmin.from('clients')
    .select('id, first_name, last_name, child_name, email, phone_number')
    .eq('id', req.user.client_id || req.user.id).maybeSingle();
  if (!client) return { error: [404, 'Client profile not found'] };
  const { data: session } = await supabaseAdmin.from('sessions').select('*')
    .eq('id', req.params.sessionId).eq('client_id', client.id).maybeSingle();
  if (!session) return { error: [404, 'Session not found'] };
  return { client, session };
}

/** The package type a session was booked as (utils/sessionMeetDuration.js, bookedType). */
async function bookedTypeOf(session) {
  let packageType = null;
  if (session.package_id) {
    const { data, error } = await supabaseAdmin.from('packages').select('package_type').eq('id', session.package_id).maybeSingle();
    if (error) throw error;
    packageType = data?.package_type;
  }
  return require('../utils/sessionMeetDuration').bookedType({ packageType, sessionType: session.session_type });
}

/** The kind of session a purchase holds: an older couple package is only known by its sessions. */
const purchaseType = async (purchase) => require('../utils/sessionMeetDuration')
  .nextSessionType(purchase.package?.package_type, await readSessionsOf(purchase));

const CHANGEABLE = ['booked', 'scheduled', 'rescheduled', 'reschedule_requested', 'pending'];

/**
 * POST /api/clients/sessions/:sessionId/change-request  { kind: cancel|reschedule|switch, note? }
 * Sends the request to Operations as a task (one open task per session and kind).
 */
const requestSessionChange = async (req, res) => {
  try {
    const { createClientRequest, KINDS, hoursUntil } = require('../utils/clientRequests');
    const kind = String(req.body?.kind || '');
    if (!KINDS[kind]) return res.status(400).json(errorResponse('Choose what you want to change.'));
    const found = await clientAndSession(req);
    if (found.error) return res.status(found.error[0]).json(errorResponse(found.error[1]));
    const { client, session } = found;
    if (!CHANGEABLE.includes(String(session.status || '').toLowerCase())) {
      return res.status(400).json(errorResponse('This session can no longer be changed.'));
    }
    const hrs = hoursUntil(session);
    if (hrs !== null && hrs <= 0) return res.status(400).json(errorResponse('This session has already started.'));
    const { task, existing } = await createClientRequest({ session, client, kind, note: req.body?.note });
    return res.status(existing ? 200 : 201).json(successResponse({
      requested: true, existing, kind, requested_at: task?.created_at || new Date().toISOString(),
    }, existing
      ? 'Your request is already with our team. We will contact you soon.'
      : 'Your request has been sent to our team. We will contact you soon.'));
  } catch (error) {
    console.error('requestSessionChange:', error.message || error);
    return res.status(500).json(errorResponse('Could not send your request. Please try WhatsApp.'));
  }
};

/**
 * POST /api/clients/sessions/:sessionId/switch-therapist  { psychologist_id, new_date, new_time }
 * 24 hours or more before a single (non-package) session, move it to another therapist at a
 * time that therapist has free, when they cost the same or less than what was paid. Uses the
 * admin transfer (new Meet link + calendar, old event removed, both told, commission recalculated).
 * Anything else answers with a code the dashboard turns into the request / WhatsApp popup.
 */
const switchTherapist = async (req, res) => {
  try {
    const { CLIENT_CHANGE_HOURS, hoursUntil, isPackageSession } = require('../utils/clientRequests');
    const { psychologist_id: newPsychId, new_date, new_time } = req.body || {};
    if (!newPsychId || !new_date || !new_time) return res.status(400).json(errorResponse('Choose a therapist and a time.'));
    const found = await clientAndSession(req);
    if (found.error) return res.status(found.error[0]).json(errorResponse(found.error[1]));
    const { session } = found;
    if (!CHANGEABLE.includes(String(session.status || '').toLowerCase())) {
      return res.status(400).json(errorResponse('This session can no longer be changed.'));
    }
    if (String(newPsychId) === String(session.psychologist_id)) {
      return res.status(400).json(errorResponse('That is already your therapist. To change the time, use Change date & time.'));
    }
    const hrs = hoursUntil(session);
    if (hrs === null || hrs <= 0) return res.status(400).json(errorResponse('This session has already started.'));
    if (hrs < CLIENT_CHANGE_HOURS) return within24h(res, 'switch', hrs);
    if (isPackageSession(session)) {
      return res.status(409).json({ success: false, code: 'NEEDS_TEAM', kind: 'switch',
        message: 'This session is part of a package with your therapist, so our team needs to arrange the switch. Send a request or talk to us on WhatsApp.' });
    }

    const { data: newPsych } = await supabaseAdmin.from('psychologists')
      .select('id, first_name, last_name, is_active, shown_on_site, individual_session_price').eq('id', newPsychId).maybeSingle();
    if (!newPsych || newPsych.is_active === false || newPsych.shown_on_site === false) return res.status(404).json(errorResponse('That therapist is not available.'));

    // The same kind of session, as it was booked (individual, couple, a 15 or 30 minute
    // consultation, a child specialist's type), with the new therapist, at no more than was paid.
    const type = await bookedTypeOf(session);
    const { data: plans } = await supabaseAdmin.from('packages').select('price, package_type, is_active')
      .eq('psychologist_id', newPsych.id).eq('package_type', type);
    const plan = (plans || []).find((p) => p.is_active !== false);
    const newPrice = Number(plan?.price ?? (type === 'individual' ? newPsych.individual_session_price : NaN));
    let paid = Number(session.price) || 0;
    if (session.payment_id) {
      const { data: pay } = await supabaseAdmin.from('payments').select('amount').eq('id', session.payment_id).maybeSingle();
      if (pay && Number(pay.amount) > 0) paid = Number(pay.amount);
    }
    if (!Number.isFinite(newPrice) || newPrice > paid) {
      return res.status(409).json({ success: false, code: 'NEEDS_TEAM', kind: 'switch',
        message: `${[newPsych.first_name, newPsych.last_name].filter(Boolean).join(' ')}'s sessions cost more than you paid, so our team needs to arrange this switch. Send a request or talk to us on WhatsApp.` });
    }

    // The new therapist must have this time free (working hours, blocks, other bookings).
    const { checkSlotBookable } = require('../utils/sessionSlots');
    const slot = await checkSlotBookable({
      psychologistId: newPsych.id, date: formatDate(new_date), time: formatTime(new_time),
      packageType: type, durationMinutes: session.duration_minutes, anyStart: true, excludeSessionId: session.id,
    });
    if (!slot.ok) return fail(res, 409, slot.message || 'That time is no longer free. Please choose another.', slot.code);

    // Hand over to the admin transfer (it only reads params and body).
    const { transferSession } = require('./sessionController');
    const result = await new Promise((resolve) => {
      const fakeRes = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { resolve({ status: this.statusCode, payload }); return this; },
      };
      Promise.resolve(transferSession({
        params: { sessionId: session.id },
        body: { new_psychologist_id: newPsych.id, new_date: formatDate(new_date), new_time: formatTime(new_time) },
        user: req.user,
      }, fakeRes)).catch((e) => resolve({ status: 500, payload: errorResponse(publicMessage(e, 'Could not switch')) }));
    });
    if ([require('../utils/settledSession').PAID_OUT, 'SESSION_HOLDS_THERAPIST_NOTES'].includes(result.payload?.code)) {
      // What a therapist was paid, or wrote, is for the team to know.
      return res.status(409).json({ success: false, code: 'NEEDS_TEAM', kind: 'switch',
        message: 'Our team needs to arrange this switch. Send a request or talk to us on WhatsApp.' });
    }
    if (result.status === 409 && result.payload?.code && result.payload.code !== 'SLOT_TAKEN') {
      // The reasons are written for staff; a client reads the sentence they get when a time is gone.
      return fail(res, 409, 'That time is no longer available for this session. Please pick another slot.', result.payload.code);
    }
    if (result.status >= 400) return res.status(result.status).json(result.payload);
    return res.json(successResponse(result.payload?.data || {}, `Your session is now with ${newPsych.first_name}. You'll get the new joining link on WhatsApp and email.`));
  } catch (error) {
    console.error('switchTherapist:', error.message || error);
    return res.status(500).json(errorResponse('Could not switch therapist. Please try again or talk to us on WhatsApp.'));
  }
};


/**
 * GET /clients/refunds — the signed-in client's own refunds, newest first.
 *
 * Read-only. The admin side already has /refunds for the whole queue; this one is
 * scoped to one client so the account area can show "Active refunds: 1" and the
 * Refunds screen without handing a client anyone else's rows. It returns the few
 * fields those screens draw, not the whole record.
 */
/** Without what only decides whether it is shown. The reasons (typed by staff, or Razorpay's words) are for staff and never read here. */
const clientRefund = ({ package_rule: _rule, razorpay_refund_id: _refundId, razorpay_payment_id: _paymentId, source: _source, ...r }) => r;

const getClientRefunds = async (req, res) => {
  try {
    const clientId = await resolveClientIdForRequest(req);
    if (!clientId) return res.json(successResponse({ refunds: [], verifying: [] }));

    const { data, error } = await supabaseAdmin
      .from('refund_requests')
      .select(`
        id, session_id, payment_id, status, currency, amount_paid, amount_suggested, amount_refunded,
        created_at, updated_at, decided_at, refunded_at, package_rule, razorpay_refund_id, razorpay_payment_id, source,
        session:sessions(
          id, scheduled_date, scheduled_time, session_type, status, amount, price,
          coupon_code, discount_amount, booking_created_at,
          psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, designation, profile_picture_url)
        )
      `)
      .eq('client_id', clientId)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error fetching client refunds:', error);
      return res.status(500).json(errorResponse('Failed to fetch refunds'));
    }
    return res.json(successResponse({
      refunds: await withPaymentMethod((data || []).filter(clientMaySee).map(clientRefund), clientId),
      verifying: (data || []).filter(isVerifying).map(beingVerified),
    }));
  } catch (error) {
    console.error('Error getting client refunds:', error);
    return res.status(500).json(errorResponse('Internal server error while fetching refunds'));
  }
};

/**
 * Each refund with its payment's method and paid time (story 3.14, requirement 3; A4):
 * payment_method (lower case, or null) and paid_at (paid_at, else completed_at, ISO, or null).
 * The payment is the refund's payment_id, else its session's (sessions.payment_id, else the
 * payment whose session_id is that session), and only ever one of this client's payments.
 * Three batched reads; a read that fails leaves the two fields null, never the list down.
 */
const withPaymentMethod = async (refunds, clientId) => {
  if (!refunds.length) return refunds;
  const iso = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
  const unique = (list) => [...new Set(list.filter(Boolean))];
  let paymentsById = new Map();
  let paymentBySession = new Map();
  let sessionPayment = new Map();
  try {
    const sessionIds = unique(refunds.filter((r) => !r.payment_id).map((r) => r.session_id));
    if (sessionIds.length) {
      const [{ data: sessions }, { data: bySession }] = await Promise.all([
        supabaseAdmin.from('sessions').select('id, payment_id').in('id', sessionIds).eq('client_id', clientId),
        supabaseAdmin.from('payments').select('id, session_id, payment_method, paid_at, completed_at, created_at')
          .in('session_id', sessionIds).eq('client_id', clientId).order('created_at', { ascending: false }),
      ]);
      sessionPayment = new Map((sessions || []).map((x) => [x.id, x.payment_id]));
      (bySession || []).forEach((p) => { if (!paymentBySession.has(p.session_id)) paymentBySession.set(p.session_id, p); });
    }
    const paymentIds = unique([...refunds.map((r) => r.payment_id), ...sessionPayment.values()]);
    if (paymentIds.length) {
      const { data: payments } = await supabaseAdmin.from('payments')
        .select('id, payment_method, paid_at, completed_at').in('id', paymentIds).eq('client_id', clientId);
      paymentsById = new Map((payments || []).map((p) => [p.id, p]));
    }
  } catch (e) {
    console.error('Refund payment details not read:', e?.message || e);
  }
  return refunds.map(({ payment_id: paymentId, ...refund }) => {
    const payment = (paymentId && paymentsById.get(paymentId))
      || (refund.session_id && (paymentsById.get(sessionPayment.get(refund.session_id)) || paymentBySession.get(refund.session_id)))
      || null;
    const method = typeof payment?.payment_method === 'string' && payment.payment_method.trim() ? payment.payment_method.trim().toLowerCase() : null;
    return { ...refund, payment_method: method, paid_at: iso(payment?.paid_at) || iso(payment?.completed_at) };
  });
};

/** The same client lookup the other handlers do, in one place. */
const resolveClientIdForRequest = async (req) => {
  if (req.user?.client_id) return req.user.client_id;
  const { data: byUserId } = await supabaseAdmin
    .from('clients').select('id').eq('user_id', req.user.id).maybeSingle();
  if (byUserId?.id) return byUserId.id;
  const { data: byId } = await supabaseAdmin
    .from('clients').select('id').eq('id', req.user.id).maybeSingle();
  return byId?.id || null;
};

module.exports = {
  getProfile,
  updateProfile,
  getSessions,
  getSession,
  bookSession,
  cancelSession,
  getSessionRefund,
  getAvailablePsychologists,
  getPsychologistPackages,
  requestReschedule,
  rescheduleSession,
  submitSessionFeedback,
  getClientPackages,
  getClientRefunds,
  bookRemainingSession,
  requestSessionChange,
  switchTherapist,
  reserveTimeSlot,
  getFreeAssessmentAvailabilityForReschedule,
  getPaymentCredit,
  bookSessionWithCredit
};
