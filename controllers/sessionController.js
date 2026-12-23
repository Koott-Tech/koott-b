const { supabaseAdmin } = require('../config/supabase');
const { publicMessage } = require('../utils/envelope');
const { recordSlotBooking } = require('../utils/slotEvents');
const { attachPaymentChannel } = require('../utils/paymentChannel');
const { 
  successResponse, 
  errorResponse,
  formatDate,
  formatTime,
  addMinutesToTime
} = require('../utils/helpers');
const { getSessionBookingCreatedAtIso } = require('../utils/sessionBookingCreatedAt');
const { getBookingTimeColumnKey, appendBookingTimeSelectFragment, hasOriginalPsychologistColumn } = require('../utils/sessionsBookingTimeColumn');
const { createRealMeetLink } = require('../utils/meetEventHelper'); // Use real Meet link creation
const meetLinkService = require('../utils/meetLinkService'); // New Meet Link Service
const emailService = require('../utils/emailService');
const availabilityService = require('../utils/availabilityCalendarService');
const {
  buildKoottSessionDescription,
  buildKoottSessionTitle,
  getClientDisplayName,
  getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');
const { assertClientPackageHasAvailableSlot } = require('../services/packageService');
const { notifySessionTransfer } = require('../utils/sessionTransferNotifier');
const { getMeetEventDurationMinutes } = require('../utils/sessionMeetDuration');
const { early, late } = require('../utils/queryOverlap');
const { logChanges, change } = require('../utils/accessLog');
const { ilikeValue } = require('../utils/searchTerm');
function isPendingAdminSessionStatus(status) {
  return ['booked', 'scheduled', 'rescheduled', 'reschedule_requested', 'confirmed'].includes(
    String(status || '').toLowerCase()
  );
}

function getSessionScheduledAtMs(session) {
  const dateStr = session?.scheduled_date;
  const timeStr = session?.scheduled_time;
  if (!dateStr || !timeStr) return null;

  const dateOnly = String(dateStr).slice(0, 10);
  const cleanTime = String(timeStr).split('.')[0].trim();
  const parts = cleanTime.split(':');
  if (parts.length < 2) return null;

  const hh = String(parts[0] || '00').padStart(2, '0');
  const mm = String(parts[1] || '00').padStart(2, '0');
  const ss = String((parts[2] || '00').split(' ')[0]).padStart(2, '0');
  const ms = new Date(`${dateOnly}T${hh}:${mm}:${ss}+05:30`).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function isPendingAdminSession(session, nowMs = Date.now()) {
  if (!isPendingAdminSessionStatus(session?.status)) return false;
  const scheduledAtMs = getSessionScheduledAtMs(session);
  if (scheduledAtMs == null) return false;
  return scheduledAtMs < nowMs;
}

// Book a new session
const bookSession = async (req, res) => {
  try {
    const { psychologist_id, scheduled_date, scheduled_time, price } = req.body;

    // Validate required fields
    if (!psychologist_id || !scheduled_date || !scheduled_time) {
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

    // req.user.id is already the client ID, no need to lookup
    const clientId = userId;

    // Check if the time slot is available using availability service
    console.log('🔍 Checking time slot availability...');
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

    // Get client and psychologist details for Google Calendar
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: clientDetails, error: clientDetailsError } = await supabaseAdmin
      .from('clients')
      .select(`
        first_name, 
        last_name, 
        child_name,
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

    const { data: psychologistDetails, error: psychologistDetailsError } = await supabaseAdmin
      .from('psychologists')
      .select('first_name, last_name, email, google_calendar_credentials')
      .eq('id', psychologist_id)
      .single();

    if (psychologistDetailsError || !psychologistDetails) {
      console.error('Error fetching psychologist details:', psychologistDetailsError);
      return res.status(500).json(
        errorResponse('Failed to fetch psychologist details')
      );
    }

    // Meet + calendar event on every booking (therapist's Google, else the company account).
    const DISABLE_AUTO_GOOGLE_MEET_ON_BOOKING = false;

    // Create real Google Meet link using Meet Link Service
    let meetData = null;
    if (DISABLE_AUTO_GOOGLE_MEET_ON_BOOKING) {
      console.log('ℹ️ Google Meet auto-scheduling is temporarily disabled (sessionController.bookSession).');
    } else try {
      console.log('🔄 Creating real Google Meet link...');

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
        console.log('⚠️ Psychologist has no Google Calendar OAuth — event may not appear on their calendar');
      }

      const clientUserEmail = Array.isArray(clientDetails.user)
        ? clientDetails.user[0]?.email
        : clientDetails.user?.email;

      // Prepare session data for Meet link creation (emails → Calendar invites)
      const clientName = getClientDisplayName(clientDetails, 'Client');
      const psychologistName = getPsychologistDisplayName(psychologistDetails);
      const sessionData = {
        summary: buildKoottSessionTitle({ clientName, psychologistName }),
        description: buildKoottSessionDescription({
          clientName,
          psychologistName,
          clientPhone: clientDetails.phone_number,
        }),
        startDate: scheduled_date,
        startTime: scheduled_time,
        endTime: addMinutesToTime(scheduled_time, 50), // 50-minute session
        clientEmail: clientUserEmail,
        psychologistEmail: psychologistDetails.email
      };
      
      // Use the new Meet Link Service for real Meet link creation
      const meetResult = await meetLinkService.generateSessionMeetLink(sessionData, userAuth);
      
      if (meetResult.success) {
        meetData = {
          meetLink: meetResult.meetLink,
          eventId: meetResult.eventId,
          calendarLink: meetResult.eventLink || null,
          method: meetResult.method,
          _refreshedTokens: meetResult.refreshedTokens || null
        };
        
        console.log('✅ Real Google Meet link created successfully!');
        console.log('   Method:', meetResult.method);
        console.log('   Meet Link:', meetResult.meetLink);
        console.log('   Event ID:', meetResult.eventId);
      } else {
        console.log('⚠️ Meet link creation failed, using fallback');
        meetData = {
          meetLink: meetResult.meetLink, // Fallback link
          eventId: null,
          calendarLink: null,
          method: 'fallback'
        };
      }
    } catch (meetError) {
      console.error('❌ Meet link creation failed:', meetError);
      console.log('   Continuing with session creation without Meet link...');
      // Continue with session creation even if meet creation fails
    }

    // Create the session with Google Calendar data
    const sessionData = {
      client_id: clientId,
      psychologist_id,
      scheduled_date,
      scheduled_time,
      status: 'booked',
      session_notes: req.body.notes || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      original_scheduled_date: scheduled_date
    };

    // Add meet data if available
    if (meetData) {
      sessionData.google_calendar_event_id = meetData.eventId;
      sessionData.google_meet_link = meetData.meetLink;
      sessionData.google_meet_join_url = meetData.meetLink;
      sessionData.google_meet_start_url = meetData.meetLink;
      if (meetData.calendarLink) {
        sessionData.google_calendar_link = meetData.calendarLink;
      }
    }

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: session, error: createError } = await supabaseAdmin
      .from('sessions')
      .insert(sessionData)
      .select()
      .single();

    if (createError) {
      console.error('Create session error:', createError);
      
      // Check if it's a unique constraint violation (double booking)
      if (createError.code === '23505' || 
          createError.message?.includes('unique') || 
          createError.message?.includes('duplicate')) {
        console.log('⚠️ Double booking detected - slot was just booked by another user');
        return res.status(409).json(
          errorResponse('This time slot was just booked by another user. Please select another time.')
        );
      }
      
      return res.status(500).json(
        errorResponse('Failed to create session')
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
        console.log('✅ Persisted refreshed Google Calendar OAuth tokens for psychologist');
      } catch (tokenPersistErr) {
        console.error('⚠️ Failed to persist refreshed OAuth tokens:', tokenPersistErr.message);
      }
    }

    // Update availability to block this time slot
    try {
      await availabilityService.updateAvailabilityOnBooking(
        psychologist_id, 
        scheduled_date, 
        scheduled_time
      );
      console.log('✅ Availability updated for booked time slot');
    } catch (availabilityError) {
      console.error('Error updating availability:', availabilityError);
      // Continue even if availability update fails
    }

    // TEMPORARY: Auto booking notifications are disabled.
    // (Disabled: email + WhatsApp on new booking)
    console.log('ℹ️ Booking notifications are temporarily disabled (sessionController.bookSession).');

    res.status(201).json(
      successResponse({
        session,
        message: 'Session booked successfully'
      })
    );

  } catch (error) {
    console.error('Book session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while booking session')
    );
  }
};

// Get all sessions (admin only)
const getAllSessions = async (req, res) => {
  try {
    // Admin, finance, and Operations (bookings & sessions are shared with Operations).
    // Never log req.user: it is the full row, password hash included.
    if (!req.user || !['admin', 'superadmin', 'finance', 'operations'].includes(req.user.role)) {
      return res.status(403).json(
        errorResponse('Access denied. Admin, Operations or Finance role required.')
      );
    }

    const { supabaseAdmin } = require('../config/supabase');
    const adminBookingTimeCol = await getBookingTimeColumnKey(supabaseAdmin);

    const { page = 1, limit = 10, status, session_type, psychologist_id, client_id, date, dateFrom, dateTo, sort = 'created_at', order = 'desc', search = '', source } = req.query;
    const pageNumber = Math.max(1, parseInt(String(page), 10) || 1);
    const pageLimit = Math.min(500, Math.max(1, parseInt(String(limit), 10) || 10));
    const startIndex = (pageNumber - 1) * pageLimit;
    const endIndex = startIndex + pageLimit;

    // ?status=booked&status=rescheduled OR ?status=booked,rescheduled OR ?status=booked
    const normalizeStatusList = (raw) => {
      if (raw == null || raw === '') return [];
      const parts = Array.isArray(raw)
        ? raw.flatMap((x) => String(x).split(','))
        : String(raw).split(',');
      return parts.map((s) => s.trim()).filter(Boolean);
    };
    const normalizeTextList = (raw) => {
      if (raw == null || raw === '') return [];
      const parts = Array.isArray(raw)
        ? raw.flatMap((x) => String(x).split(','))
        : String(raw).split(',');
      return parts.map((s) => s.trim()).filter(Boolean);
    };

    let statusList = normalizeStatusList(status);
    const sourceFilter = String(source || '').trim().toLowerCase();
    const isPendingFilter = statusList.length === 1 && statusList[0].toLowerCase() === 'pending';
    const searchTerm = String(search || '').trim();
    const loweredSearchTerm = searchTerm.toLowerCase();
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    const applySearchCandidateFilter = (q, candidates) => {
      const clauses = [];
      if (candidates.clientIds.length) {
        clauses.push(`client_id.in.(${candidates.clientIds.join(',')})`);
      }
      if (candidates.psychologistIds.length) {
        clauses.push(`psychologist_id.in.(${candidates.psychologistIds.join(',')})`);
      }
      if (candidates.sessionId) {
        clauses.push(`id.eq.${candidates.sessionId}`);
      }
      if (!clauses.length) {
        return q.eq('id', '00000000-0000-0000-0000-000000000000');
      }
      if (clauses.length === 1) {
        const [only] = clauses;
        if (only.startsWith('client_id.in.')) return q.in('client_id', candidates.clientIds);
        if (only.startsWith('psychologist_id.in.')) return q.in('psychologist_id', candidates.psychologistIds);
        return q.eq('id', candidates.sessionId);
      }
      return q.or(clauses.join(','));
    };

    let searchCandidates = null;
    if (searchTerm) {
      const emailClientIds = new Set();
      const nameClientIds = new Set();
      const psychologistIds = new Set();

      // Names are split across first_name/last_name, and each column was matched on its own —
      // so a FULL name never matched anything ("aswathy raman" is in neither column by itself)
      // and every multi-word search silently returned zero sessions. Match each word separately,
      // then require ALL words to appear in the combined name, so "aswathy" finds every Aswathy
      // while "aswathy raman" narrows to just her.
      const terms = searchTerm.split(/\s+/).map((t) => t.trim()).filter(Boolean);
      // Fetch candidates on the LONGEST word only, then narrow in memory. Matching every word
      // blows the row cap when a name contains a short one — "Anagha Baiju T" would also match
      // `%T%` across thousands of clients, pushing the real match outside the limit.
      const pivot = terms.reduce((a, b) => (b.length > a.length ? b : a), terms[0] || '');
      const anyWord = (cols) => cols.map((c) => `${c}.ilike.${ilikeValue(pivot)}`).join(','); // quoted: H148
      const matchesAllWords = (...parts) => {
        const hay = parts.filter(Boolean).join(' ').toLowerCase();
        return terms.every((t) => hay.includes(t.toLowerCase()));
      };

      const [matchedUsersRes, matchedClientsRes, matchedPsychologistsRes] = await Promise.all([
        supabaseAdmin
          .from('users')
          .select('id')
          .ilike('email', `%${searchTerm}%`)
          .limit(100),
        supabaseAdmin
          .from('clients')
          .select('id, first_name, last_name, child_name')
          .or(anyWord(['first_name', 'last_name', 'child_name']))
          .limit(300),
        supabaseAdmin
          .from('psychologists')
          .select('id, first_name, last_name')
          .or(anyWord(['first_name', 'last_name']))
          .limit(300),
      ]);
      // Narrow the any-word candidates down to rows containing every word.
      if (matchedClientsRes.data) {
        matchedClientsRes.data = matchedClientsRes.data.filter((r) =>
          matchesAllWords(r.first_name, r.last_name) || matchesAllWords(r.child_name));
      }
      if (matchedPsychologistsRes.data) {
        matchedPsychologistsRes.data = matchedPsychologistsRes.data.filter((r) =>
          matchesAllWords(r.first_name, r.last_name));
      }

      const matchedUserIds = (matchedUsersRes.data || []).map((row) => row.id).filter(Boolean);
      if (matchedUserIds.length) {
        const { data: emailClients } = await supabaseAdmin
          .from('clients')
          .select('id')
          .in('user_id', matchedUserIds)
          .limit(100);
        (emailClients || []).forEach((row) => {
          if (row?.id) emailClientIds.add(row.id);
        });
      }

      (matchedClientsRes.data || []).forEach((row) => {
        if (row?.id) nameClientIds.add(row.id);
      });
      (matchedPsychologistsRes.data || []).forEach((row) => {
        if (row?.id) psychologistIds.add(row.id);
      });

      searchCandidates = {
        clientIds: [...new Set([...emailClientIds, ...nameClientIds])],
        psychologistIds: [...psychologistIds],
        sessionId: uuidPattern.test(searchTerm) ? searchTerm : null,
      };
    }

    // Admin Booked tab: include rescheduled (comma may be stripped by proxies; some clients send only booked)
    if (statusList.length === 1 && statusList[0].toLowerCase() === 'booked') {
      statusList = ['booked', 'rescheduled'];
    } else if (isPendingFilter) {
      statusList = ['booked', 'scheduled', 'rescheduled', 'reschedule_requested', 'confirmed'];
    }

    // Upcoming tab = booked + rescheduled only — date filter should match by session date OR booking date
    const isUpcomingTab = statusList.length === 2 && statusList.includes('booked') && statusList.includes('rescheduled');
    // Cancelled tab — must NOT exclude cancelled rows
    const isCancelledTab = statusList.length === 1 && statusList[0].toLowerCase() === 'cancelled';
    // Tabs that filter by scheduled_date (what actually happens that month) instead of booking date.
    // Completed / no_show / pending use the session's scheduled date.
    // Cancelled & upcoming use booking_created_at (booking-level event).
    const scheduledDateTabStatuses = new Set(['completed', 'no_show', 'noshow']);
    const tabUsesScheduledDate = !isUpcomingTab && !isCancelledTab
      && statusList.length > 0
      && statusList.every((s) => scheduledDateTabStatuses.has(s.toLowerCase()));

    const applySessionStatusFilter = (q) => {
      if (statusList.length === 0) return q;
      if (statusList.length === 1) return q.eq('status', statusList[0]);
      return q.in('status', statusList);
    };
    const applySourceFilter = (q) => {
      if (!sourceFilter || sourceFilter === 'all') return q;
      // Client-made bookings are labelled 'website'. Rows created before that label existed
      // have a NULL source and are also client bookings, so treat NULL as website too —
      // otherwise the Website tab silently hides them.
      if (sourceFilter === 'website') return q.or('source.is.null,source.eq.website');
      return q.eq('source', sourceFilter);
    };

    // First, get the total count of sessions (without pagination)
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let countQuery = supabaseAdmin
      .from('sessions')
      .select('*', { count: 'exact', head: true })
      .neq('session_type', 'free_assessment'); // Exclude free assessments
    // Only exclude cancelled when not explicitly viewing the cancelled tab
    if (!isCancelledTab) {
      countQuery = countQuery.neq('status', 'cancelled');
    }

    // Apply same filters for count
    countQuery = applySessionStatusFilter(countQuery);
    countQuery = applySourceFilter(countQuery);
    if (session_type) {
      countQuery = countQuery.eq('session_type', String(session_type));
    }
    if (psychologist_id) {
      countQuery = countQuery.eq('psychologist_id', psychologist_id);
    }
    if (client_id) {
      countQuery = countQuery.eq('client_id', client_id);
    }
    if (date) {
      countQuery = countQuery.eq('scheduled_date', date);
    }
    if (searchCandidates) {
      countQuery = applySearchCandidateFilter(countQuery, searchCandidates);
    }
    // Date range filter:
    //   • Upcoming → match session date OR booking date (catch this-month-booked AND this-month-scheduled)
    //   • Completed / no_show / pending → use scheduled_date (what happened that month)
    //   • Cancelled → use booking_created_at (cancellation is a booking-level event)
    if (isUpcomingTab && dateFrom && dateTo) {
      countQuery = countQuery.or(
        `and(scheduled_date.gte.${dateFrom},scheduled_date.lte.${dateTo}),` +
        `and(${adminBookingTimeCol}.gte.${dateFrom}T00:00:00+05:30,${adminBookingTimeCol}.lte.${dateTo}T23:59:59.999+05:30)`
      );
    } else if (tabUsesScheduledDate) {
      if (dateFrom) countQuery = countQuery.gte('scheduled_date', dateFrom);
      if (dateTo) countQuery = countQuery.lte('scheduled_date', dateTo);
    } else {
      if (dateFrom) countQuery = countQuery.gte(adminBookingTimeCol, `${dateFrom}T00:00:00+05:30`);
      if (dateTo) countQuery = countQuery.lte(adminBookingTimeCol, `${dateTo}T23:59:59.999+05:30`);
    }
    // Note: free_assessment exclusion already applied above

    // The count and the page itself are independent: the count is sent now and read here,
    // the page query (built below exactly as before) is sent right after it.
    const countP = early(countQuery);
    let sessionsCount;
    let countError;

    // Now fetch the paginated sessions
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    // Exclude free assessments - they have their own page
    // Note: we intentionally do NOT embed `user:users(email)` inside clients
    // here because PostgREST can't resolve the clients→users relationship in
    // this project's schema cache. Email is fetched separately below and
    // reattached as client.user.email so the frontend contract is preserved.
    //
    let query = supabaseAdmin
      .from('sessions')
      .select(`
        id,client_id,psychologist_id,package_id,session_type,status,scheduled_date,scheduled_time,original_scheduled_date,original_scheduled_time,google_meet_link,google_meet_join_url,google_meet_start_url,google_calendar_link,notes,summary,summary_notes,report,completion_date,feedback,rating,client_feedback,price,amount,created_at,updated_at,source,locally_modified,therapist_commission,package_group_id,package_session_number,session_count,payment_id,session_summary,session_notes,booking_created_at,notified_at,google_calendar_event_id,reminder_sent,is_first_session,payment_verified,payment_verified_at,original_psychologist_id,google_calendar_id,email_sent_at,whatsapp_sent_at,email_error,whatsapp_error,notification_alert_sent,
        client:clients(
          id,
          user_id,
          first_name,
          last_name,
          child_name,
          child_age,
          phone_number
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          area_of_expertise,
          email
        )
      `)
      .neq('session_type', 'free_assessment'); // Exclude free assessments
    if (!isCancelledTab) {
      query = query.neq('status', 'cancelled'); // Hide cancelled rows for non-cancelled tabs
    }
    console.log('Supabase query built, executing...');

    // Apply filters
    query = applySessionStatusFilter(query);
    query = applySourceFilter(query);
    if (session_type) {
      query = query.eq('session_type', String(session_type));
    }
    if (psychologist_id) {
      query = query.eq('psychologist_id', psychologist_id);
    }
    if (client_id) {
      query = query.eq('client_id', client_id);
    }
    if (date) {
      query = query.eq('scheduled_date', date);
    }
    if (searchCandidates) {
      query = applySearchCandidateFilter(query, searchCandidates);
    }
    // Date filter — same rules as the count query above
    if (isUpcomingTab && dateFrom && dateTo) {
      query = query.or(
        `and(scheduled_date.gte.${dateFrom},scheduled_date.lte.${dateTo}),` +
        `and(${adminBookingTimeCol}.gte.${dateFrom}T00:00:00+05:30,${adminBookingTimeCol}.lte.${dateTo}T23:59:59.999+05:30)`
      );
    } else if (tabUsesScheduledDate) {
      if (dateFrom) query = query.gte('scheduled_date', dateFrom);
      if (dateTo) query = query.lte('scheduled_date', dateTo);
    } else {
      if (dateFrom) query = query.gte(adminBookingTimeCol, `${dateFrom}T00:00:00+05:30`);
      if (dateTo) query = query.lte(adminBookingTimeCol, `${dateTo}T23:59:59.999+05:30`);
    }

    // Apply sorting (scheduled_time as tiebreaker so "All" matches Booked-style ordering)
    if (sort && order) {
      const asc = order === 'asc';
      const sortCol = sort === 'created_at' ? adminBookingTimeCol : sort;
      query = query.order(sortCol, { ascending: asc });
      if (sortCol === 'scheduled_date') {
        query = query.order('scheduled_time', { ascending: asc });
      }
    }

    // Excluded from SQL pagination: the "pending" tab (past-due is computed from wall-clock
    // in JS) and the scheduled_date sort (re-sorted in JS with a time tiebreaker).
    const canUseDatabasePagination = !isPendingFilter && sort !== 'scheduled_date';

    if (canUseDatabasePagination) {
      query = query.range(startIndex, endIndex - 1);
    }

    console.log('[getAllSessions] query mode:', {
      sourceFilter: sourceFilter || null,
      sort,
      statusList,
      page: pageNumber,
      limit: pageLimit,
      canUseDatabasePagination,
    });

    console.log(canUseDatabasePagination
      ? 'Executing paginated sessions query...'
      : 'Executing query for all sessions (runtime filtering/sorting required)...');
    const pageP = early(query);
    ({ count: sessionsCount, error: countError } = await late(countP));
    console.log('Total sessions count:', sessionsCount);
    const { data: sessions, error } = await late(pageP);
    console.log('Query result:', { sessionsCount: sessions?.length, error });

    if (error) {
      console.error('Get all sessions error:', error);
      return res.status(500).json(
        errorResponse(
          'Failed to fetch sessions'
        )
      );
    }

    if (sessions && sessions.length) {
      sessions.forEach((s) => {
        s.booking_created_at = getSessionBookingCreatedAtIso(s);
      });
    }

    // Plans, every session of those plans, and client emails need only this page: all sent now.
    const pagePackageIds = sessions && sessions.length > 0 ? [...new Set(sessions.map(s => s.package_id).filter(Boolean))] : [];
    const pagePackagesP = pagePackageIds.length > 0
      ? early(supabaseAdmin
        .from('packages')
        .select('id, name, package_type, price, description, session_count')
        .in('id', pagePackageIds))
      : null;
    const pagePackageSessionsP = pagePackageIds.length > 0
      ? early(supabaseAdmin
        .from('sessions')
        .select(`id, package_id, client_id, status, created_at, ${appendBookingTimeSelectFragment(adminBookingTimeCol)} source`)
        .in('package_id', pagePackageIds)
        .order(adminBookingTimeCol, { ascending: true }))
      : null;
    // Client emails (same chunks and retries as below, each chunk on its own).
    const emailUserIds = [...new Set((sessions || []).map((s) => s?.client?.user_id).filter(Boolean))];
    const emailChunksP = early((async () => {
      const chunks = [];
      for (let i = 0; i < emailUserIds.length; i += 100) chunks.push(emailUserIds.slice(i, i + 100));
      return Promise.all(chunks.map(async (batch) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const { data: users, error: usersError } = await supabaseAdmin
              .from('users')
              .select('id, email')
              .in('id', batch);
            if (usersError) throw usersError;
            return users || [];
          } catch (batchErr) {
            if (attempt === 2) {
              console.warn(`[getAllSessions] users email lookup failed for a batch (after retries):`, batchErr?.message || batchErr);
            } else {
              await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
            }
          }
        }
        return [];
      }));
    })());

    // Fetch package data for sessions that have package_id
    // Since there's no direct foreign key relationship, fetch separately
    if (sessions && sessions.length > 0) {
      const packageIds = [...new Set(sessions.map(s => s.package_id).filter(Boolean))];

      if (packageIds.length > 0) {
        const { data: packages, error: packagesError } = await late(pagePackagesP);

        if (!packagesError && packages) {
          const packagesMap = packages.reduce((acc, pkg) => {
            acc[pkg.id] = pkg;
            return acc;
          }, {});

          // Fetch ALL sessions per package to determine session numbers and completed counts
          const { data: allPackageSessions, error: allPackageSessionsError } = await late(pagePackageSessionsP);

          const completedCountsByClientPackage = {};
          const sessionNumberMap = {};
          if (!allPackageSessionsError && allPackageSessions) {
            const counterByClientPackage = {};
            allPackageSessions.forEach(s => {
              if (s.package_id && s.client_id) {
                const key = `${s.client_id}_${s.package_id}`;
                if (s.status === 'completed') {
                  completedCountsByClientPackage[key] = (completedCountsByClientPackage[key] || 0) + 1;
                }
                counterByClientPackage[key] = (counterByClientPackage[key] || 0) + 1;
                sessionNumberMap[s.id] = counterByClientPackage[key];
              }
            });
          }

          sessions.forEach(session => {
            if (session.package_id && packagesMap[session.package_id]) {
              const pkg = { ...packagesMap[session.package_id] };
              const totalSessions = pkg.session_count || 0;
              const key = `${session.client_id}_${session.package_id}`;
              pkg.completed_sessions = completedCountsByClientPackage[key] || 0;
              pkg.total_sessions = totalSessions;
              pkg.session_number = sessionNumberMap[session.id] || null;
              session.package = pkg;
            }
          });
        }
      }
    }

    // Also fetch assessment sessions for admin dashboard
    let assessmentSessions = [];

    // Reattach client email via a separate users lookup (avoids PostgREST
    // clients→users relationship embed which isn't resolvable on this schema).
    try {
      const userIds = new Set();
      for (const s of sessions || []) {
        const uid = s?.client?.user_id;
        if (uid) userIds.add(uid);
      }
      for (const s of assessmentSessions) {
        const uid = s?.client?.user_id;
        if (uid) userIds.add(uid);
      }
      if (userIds.size) {
        // Resilient lookup: chunk the ids and retry each batch. A single transient
        // "fetch failed" was dropping ALL client emails for the admin Bookings page.
        const emailById = new Map();
        // Fetched above, as soon as the page arrived (assessment sessions are always empty here).
        for (const users of await late(emailChunksP)) {
          users.forEach((u) => emailById.set(u.id, u.email));
        }
        const attach = (s) => {
          if (s?.client && s.client.user_id) {
            s.client.user = { email: emailById.get(s.client.user_id) || null };
          }
        };
        (sessions || []).forEach(attach);
        assessmentSessions.forEach(attach);
      }
    } catch (emailAttachError) {
      console.warn('[getAllSessions] email reattach non-blocking error:', emailAttachError?.message || emailAttachError);
    }

    // Combine regular sessions and assessment sessions
    // Wall-clock date+time are interpreted as Asia/Kolkata (same as admin date filters / product).
    /** Millis for wall-clock sort; missing date → null (caller sorts those last — avoids bare stubs on page 1). */
    const scheduledDateTimeMs = (s) => {
      const d = s?.scheduled_date;
      if (!d) return null;
      const dateOnly = String(d).slice(0, 10);
      const rawT = s.scheduled_time != null ? String(s.scheduled_time) : '00:00:00';
      const t = rawT.split('.')[0].trim();
      const parts = t.split(':');
      const hh = String(parts[0] || '00').padStart(2, '0');
      const mm = String(parts[1] || '00').padStart(2, '0');
      const ss = String((parts[2] || '00').split('.')[0]).padStart(2, '0');
      const ms = new Date(`${dateOnly}T${hh}:${mm}:${ss}+05:30`).getTime();
      if (Number.isFinite(ms)) return ms;
      const fallback = new Date(`${dateOnly}T00:00:00+05:30`).getTime();
      return Number.isFinite(fallback) ? fallback : null;
    };

    const scheduledSortKey = (s) => {
      const ms = scheduledDateTimeMs(s);
      if (ms != null && Number.isFinite(ms)) return ms;
      return sort === 'scheduled_date' && order === 'asc'
        ? Number.POSITIVE_INFINITY
        : Number.NEGATIVE_INFINITY;
    };

    // Admin "Upcoming" (booked + rescheduled) and Rescheduled tab: show next session from now first,
    // not the earliest calendar day in the range (which buries today's slots behind overdue rows).
    const nearestFirstUpcomingView =
      sort === 'scheduled_date' &&
      order === 'asc' &&
      statusList.length > 0 &&
      statusList.every((s) => s === 'booked' || s === 'rescheduled');

    const nowMs = Date.now();

    let allSessions = [...(sessions || []), ...assessmentSessions]
      .sort((a, b) => {
        if (sort === 'scheduled_date') {
          const aMs = scheduledSortKey(a);
          const bMs = scheduledSortKey(b);
          if (nearestFirstUpcomingView) {
            const aEff = scheduledDateTimeMs(a);
            const bEff = scheduledDateTimeMs(b);
            const aMissing = aEff == null || !Number.isFinite(aEff);
            const bMissing = bEff == null || !Number.isFinite(bEff);
            if (aMissing !== bMissing) return aMissing ? 1 : -1;
            if (aMissing && bMissing) return 0;
            const aPast = aEff < nowMs;
            const bPast = bEff < nowMs;
            if (aPast !== bPast) return aPast ? 1 : -1;
            if (aPast && bPast) return bEff - aEff;
            return aEff - bEff;
          }
          return order === 'asc' ? aMs - bMs : bMs - aMs;
        }
        if (sort === 'created_at') {
          const aIso = getSessionBookingCreatedAtIso(a) || a.created_at;
          const bIso = getSessionBookingCreatedAtIso(b) || b.created_at;
          const aVal = aIso ? new Date(aIso) : new Date(0);
          const bVal = bIso ? new Date(bIso) : new Date(0);
          return order === 'asc' ? aVal - bVal : bVal - aVal;
        }
        return 0;
      });

    // Apply search filtering after relation hydration to keep total count aligned with filters.
    if (loweredSearchTerm) {
      allSessions = allSessions.filter((s) => {
        const sessionId = String(s?.id || '').toLowerCase();
        const clientName = `${s?.client?.first_name || ''} ${s?.client?.last_name || ''}`.toLowerCase();
        const clientEmail = String(s?.client?.user?.email || '').toLowerCase();
        const psychologistName = `${s?.psychologist?.first_name || ''} ${s?.psychologist?.last_name || ''}`.toLowerCase();
        return (
          sessionId.includes(loweredSearchTerm) ||
          clientName.includes(loweredSearchTerm) ||
          clientEmail.includes(loweredSearchTerm) ||
          psychologistName.includes(loweredSearchTerm)
        );
      });
    }

    let visibleSessions = allSessions.slice();

    if (isPendingFilter) {
      const nowMs = Date.now();
      visibleSessions = visibleSessions.filter((s) => isPendingAdminSession(s, nowMs));
      visibleSessions.sort((a, b) => {
        const aMs = getSessionScheduledAtMs(a) ?? Number.NEGATIVE_INFINITY;
        const bMs = getSessionScheduledAtMs(b) ?? Number.NEGATIVE_INFINITY;
        return bMs - aMs;
      });
    }

    const totalSessions = canUseDatabasePagination
      ? (sessionsCount || visibleSessions.length)
      : visibleSessions.length;
    const paginatedSessions = canUseDatabasePagination
      ? visibleSessions
      : visibleSessions.slice(startIndex, endIndex);

    // Commission rows and transferred-from names need only the visible page: sent together.
    const commPageIds = paginatedSessions
      .filter((s) => s.session_type !== 'assessment' && s.type !== 'assessment')
      .map((s) => s.id)
      .filter(Boolean);
    const commRowsP = commPageIds.length
      ? early(supabaseAdmin
        .from('commission_history')
        .select('session_id, psychologist_id, payment_status, commission_amount, company_revenue, net_company_revenue')
        .in('session_id', commPageIds))
      : null;
    const transferredIdsEarly = Array.from(new Set(
      paginatedSessions
        .filter((s) => s.original_psychologist_id && s.original_psychologist_id !== s.psychologist_id)
        .map((s) => s.original_psychologist_id)
    ));
    const origPsychsP = transferredIdsEarly.length
      ? early(supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name')
        .in('id', transferredIdsEarly))
      : null;

    // Commission / net revenue (finance sessions table)
    try {
      const pageIds = paginatedSessions
        .filter((s) => s.session_type !== 'assessment' && s.type !== 'assessment')
        .map((s) => s.id)
        .filter(Boolean);
      if (pageIds.length) {
        const { data: commRows, error: commErr } = await late(commRowsP);
        if (!commErr && commRows?.length) {
          // Not an unpaid row that is still another therapist's (services/financeMoney.js).
          const { rowCounts } = require('../services/financeMoney');
          for (const s of paginatedSessions) {
            const c = s?.id && commRows.find((r) => r.session_id === s.id && rowCounts(s, r));
            if (c) {
              s.commission_amount = c.commission_amount ?? 0;
              s.company_revenue = c.company_revenue ?? 0;
              s.net_company_revenue = c.net_company_revenue ?? 0;
            }
          }
        }
      }
    } catch (commEx) {
      console.warn('[getAllSessions] commission attach non-blocking:', commEx?.message || commEx);
    }

    // Resolve original_psychologist_id -> name for sessions that were transferred,
    // so View Details can show "Transferred From Dr. X To Dr. Y".
    try {
      const transferredIds = Array.from(new Set(
        paginatedSessions
          .filter((s) => s.original_psychologist_id && s.original_psychologist_id !== s.psychologist_id)
          .map((s) => s.original_psychologist_id)
      ));
      if (transferredIds.length) {
        const { data: origPsychs } = await late(origPsychsP);
        const nameMap = new Map((origPsychs || []).map((p) => [p.id, `${p.first_name || ''} ${p.last_name || ''}`.trim()]));
        for (const s of paginatedSessions) {
          if (s.original_psychologist_id && s.original_psychologist_id !== s.psychologist_id) {
            s.original_therapist_name = nameMap.get(s.original_psychologist_id) || null;
          }
        }
      }
    } catch (origPsychEx) {
      console.warn('[getAllSessions] original therapist name attach non-blocking:', origPsychEx?.message || origPsychEx);
    }

    console.log('Pagination summary:', {
      sessionsCount: sessionsCount || 0,
      totalSessions,
      allSessionsLength: allSessions.length,
      visibleSessionsLength: visibleSessions.length,
      page: pageNumber,
      limit: pageLimit,
      startIndex,
      endIndex,
      paginatedCount: paginatedSessions.length
    });

    // Razorpay or Bank per booking (staff-only routes: admin, operations, finance).
    await attachPaymentChannel(paginatedSessions);

    res.json(
      successResponse({
        sessions: paginatedSessions,
        pagination: {
          page: pageNumber,
          limit: pageLimit,
          total: totalSessions
        }
      })
    );

  } catch (error) {
    console.error('Get all sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching sessions')
    );
  }
};

// Get sessions for a specific client
const getClientSessions = async (req, res) => {
  try {
    const { clientId } = req.params;
    const { page = 1, limit = 10, status } = req.query;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { supabaseAdmin } = require('../config/supabase');
    let query = supabaseAdmin
      .from('sessions')
      .select(`
        *,
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          area_of_expertise,
          email
        )
      `)
      .eq('client_id', clientId);

    if (status) {
      query = query.eq('status', status);
    }

    // Apply pagination
    const offset = (page - 1) * limit;
    query = query.range(offset, offset + limit - 1).order('scheduled_date', { ascending: false });

    const { data: sessions, error, count } = await query;

    if (error) {
      console.error('Get client sessions error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch client sessions')
      );
    }

    // Debug: Log session times being returned to frontend
    if (sessions && sessions.length > 0) {
      console.log('🔍 Sessions being returned to dashboard:');
      sessions.forEach((session, index) => {
        console.log(`   Session ${index + 1}:`);
        console.log(`   - Date: ${session.scheduled_date}`);
        console.log(`   - Time: ${session.scheduled_time}`);
        console.log(`   - Status: ${session.status}`);
      });
    }

    res.json(
      successResponse({
        sessions,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: count || sessions.length
        }
      })
    );

  } catch (error) {
    console.error('Get client sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching client sessions')
    );
  }
};

// Get sessions for a specific psychologist
const getPsychologistSessions = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    const { page = 1, limit = 10, status } = req.query;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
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
          phone_number
        )
      `)
      .eq('psychologist_id', psychologistId);

    if (status) {
      query = query.eq('status', status);
    }

    // Apply pagination
    const offset = (page - 1) * limit;
    query = query.range(offset, offset + limit - 1).order('scheduled_date', { ascending: false });

    const { data: sessions, error, count } = await query;

    if (error) {
      console.error('Get psychologist sessions error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch psychologist sessions')
      );
    }

    res.json(
      successResponse({
        sessions,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: count || sessions.length
        }
      })
    );

  } catch (error) {
    console.error('Get psychologist sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching psychologist sessions')
    );
  }
};

// Get session by ID (admin only). Tries sessions table first, then assessment_sessions.
const getSessionById = async (req, res) => {
  try {
    if (!req.user || !['admin', 'superadmin', 'operations'].includes(req.user.role)) {
      return res.status(403).json(
        errorResponse('Access denied. Admin or Operations role required.')
      );
    }

    const { sessionId } = req.params;
    if (!sessionId) {
      return res.status(400).json(errorResponse('Session ID is required'));
    }

    const { data: session, error } = await supabaseAdmin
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
          description,
          email
        )
      `)
      .eq('id', sessionId)
      .neq('session_type', 'free_assessment')
      .maybeSingle();

    if (error) {
      console.error('Get session error:', error);
      return res.status(500).json(errorResponse('Failed to fetch session'));
    }

    if (!session) {
      // Not in sessions table — try assessment_sessions
      const { data: assessSession, error: assessError } = await supabaseAdmin
        .from('assessment_sessions')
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
          psychologist:psychologists(
            id,
            first_name,
            last_name,
            area_of_expertise,
            email
          )
        `)
        .eq('id', sessionId)
        .maybeSingle();

      if (assessError || !assessSession) {
        return res.status(404).json(errorResponse('Session not found'));
      }

      const normalized = {
        ...assessSession,
        session_type: 'assessment',
        type: 'assessment',
        booking_created_at: assessSession.created_at || null,
      };
      return res.json(successResponse({ session: normalized }));
    }

    // Debug: Log session data
    console.log('📋 GetSessionById - Session data:', {
      sessionId: session.id,
      package_id: session.package_id,
      hasPackage: !!session.package,
      package: session.package
    });

    // If session has a package_id, calculate package progress
    if (session.package_id) {
      try {
        // If package object doesn't exist, fetch it
        if (!session.package) {
          console.log('⚠️ Package object missing, fetching from packages table...');
          const { data: packageData, error: packageError } = await supabaseAdmin
            .from('packages')
            .select('id, package_type, price, description, session_count')
            .eq('id', session.package_id)
            .single();
          
          if (!packageError && packageData) {
            session.package = packageData;
            console.log('✅ Fetched package data:', packageData);
          } else {
            console.error('❌ Error fetching package:', packageError);
          }
        } else {
          console.log('✅ Package object exists in response:', session.package);
        }
        
        // Count completed sessions for this package
        const { data: packageSessions, error: sessionsError } = await supabaseAdmin
          .from('sessions')
          .select('id, status')
          .eq('package_id', session.package_id)
          .eq('client_id', session.client_id);
        
        if (!sessionsError && packageSessions && session.package) {
          const totalSessions = session.package.session_count || 0;
          const completedSessions = packageSessions.filter(
            s => s.status === 'completed'
          ).length;
          
          // Ensure we have a valid totalSessions (should be > 0 for a valid package)
          if (totalSessions > 0) {
            session.package.completed_sessions = completedSessions;
            session.package.total_sessions = totalSessions;
            session.package.remaining_sessions = Math.max(totalSessions - completedSessions, 0);
            
            console.log('✅ Package progress calculated:', {
              package_id: session.package_id,
              total_sessions: totalSessions,
              completed_sessions: completedSessions,
              remaining_sessions: session.package.remaining_sessions
            });
          } else {
            console.warn('⚠️ Package session_count is 0 or missing:', {
              package_id: session.package_id,
              session_count: session.package.session_count,
              package: session.package
            });
          }
        } else {
          console.warn('⚠️ Could not calculate package progress:', {
            sessionsError: sessionsError,
            hasPackageSessions: !!packageSessions,
            hasPackage: !!session.package,
            package_id: session.package_id
          });
        }
      } catch (packageErr) {
        console.log('Error calculating package progress:', packageErr);
        // Continue without package progress - not critical
      }
    }

    // Debug: Log what we're returning
    console.log('📤 Returning session response:', {
      sessionId: session.id,
      package_id: session.package_id,
      hasPackage: !!session.package,
      package: session.package ? {
        id: session.package.id,
        session_count: session.package.session_count,
        total_sessions: session.package.total_sessions,
        completed_sessions: session.package.completed_sessions
      } : null
    });

    session.booking_created_at = getSessionBookingCreatedAtIso(session);
    await attachPaymentChannel(session);

    res.json(
      successResponse({ session })
    );

  } catch (error) {
    console.error('Get session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching session')
    );
  }
};

// Update session status (admin only)
const updateSessionStatus = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { status, notes } = req.body;

    if (!status) {
      return res.status(400).json(
        errorResponse('Status is required')
      );
    }

    // Check if session exists
    const { data: session } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .single();

    if (!session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    const updateData = { status };
    if (notes) {
      updateData.session_notes = notes;
    }

    const { data: updatedSession, error } = await supabaseAdmin
      .from('sessions')
      .update({
        ...updateData,
        updated_at: new Date().toISOString()
      })
      .eq('id', sessionId)
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          phone_number,
          email
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          phone,
          email
        )
      `)
      .single();

    if (error) {
      console.error('Update session status error:', error);
      return res.status(500).json(
        errorResponse('Failed to update session status')
      );
    }

    // No WhatsApp, email, or in-app notification for no-show (per product requirement)

    res.json(
      successResponse(updatedSession, 'Session status updated successfully')
    );

  } catch (error) {
    console.error('Update session status error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating session status')
    );
  }
};

// Reschedule session
const rescheduleSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { new_date, new_time } = req.body;

    if (!new_date || !new_time) {
      return res.status(400).json(
        errorResponse('New date and time are required')
      );
    }

    // Check if session exists
    const { data: session } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .single();

    if (!session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Check if new date is in the future
    const sessionDate = new Date(new_date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    if (sessionDate <= today) {
      return res.status(400).json(
        errorResponse('New session date must be in the future')
      );
    }

    // Check if new time slot is available
    const { data: availability } = await supabaseAdmin
      .from('availability')
      .select('time_slots')
      .eq('psychologist_id', session.psychologist_id)
      .eq('date', new_date)
      .eq('is_available', true)
      .single();

    if (!availability || !availability.time_slots.includes(new_time)) {
      return res.status(400).json(
        errorResponse('Selected time slot is not available')
      );
    }

    // Check if new time slot is already booked.
    // scheduled_time is TEXT: the stored value is 'HH:MM:SS' while new_time arrives as 'HH:MM',
    // so comparing the raw value matched nothing and the guard never fired. Match both shapes,
    // and don't use .single() — it reports "2+ rows" as an error with data=null, i.e. as though
    // the slot were free.
    const normalizedNewTime = formatTime(new_time);
    const { data: existingSessions, error: conflictError } = await supabaseAdmin
      .from('sessions')
      .select('id')
      .eq('psychologist_id', session.psychologist_id)
      .eq('scheduled_date', formatDate(new_date))
      .in('scheduled_time', [normalizedNewTime, normalizedNewTime.slice(0, 5)])
      .in('status', ['booked', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'])
      .neq('id', sessionId);

    if (conflictError) {
      console.error('Reschedule slot conflict lookup failed:', conflictError.message);
      return res.status(500).json(
        errorResponse('Could not verify slot availability. Please try again.')
      );
    }

    if (existingSessions && existingSessions.length) {
      return res.status(400).json(
        errorResponse('This time slot is already booked')
      );
    }

    // COMMENTED OUT: Google Calendar sync (Update Google Calendar event if it exists)
    /* 
    if (session.google_calendar_event_id) {
      try {
        const { data: clientDetails } = await supabaseAdmin
          .from('clients')
          .select('first_name, last_name, child_name')
          .eq('id', session.client_id)
          .single();

        const { data: psychologistDetails } = await supabaseAdmin
          .from('psychologists')
          .select('first_name, last_name')
          .eq('id', session.psychologist_id)
          .single();

        if (clientDetails && psychologistDetails) {
          await googleCalendarService.updateSessionEvent(session.google_calendar_event_id, {
            clientName: getClientDisplayName(clientDetails, 'Client'),
            psychologistName: `${psychologistDetails.first_name} ${psychologistDetails.last_name}`.trim(),
            scheduledDate: new_date,
            scheduledTime: new_time,
            duration: 50
          });
        }
    */
    
    let sessionRescheduleNotifyMinutes = session.session_type === 'free_assessment' ? 20 : 50;
    if (session.session_type !== 'free_assessment' && session.package_id) {
      const { data: sessionReschedulePkg } = await supabaseAdmin
        .from('packages')
        .select('package_type')
        .eq('id', session.package_id)
        .maybeSingle();
      sessionRescheduleNotifyMinutes = getMeetEventDurationMinutes(sessionReschedulePkg?.package_type);
    }

    // Get client and psychologist details for email and WhatsApp notifications
    if (true) { // Always fetch for email notifications
      try {
        const { data: clientDetails } = await supabaseAdmin
          .from('clients')
          .select(`
            first_name, 
            last_name, 
            child_name, 
            phone_number,
            user:users(email)
          `)
          .eq('id', session.client_id)
          .single();

        const { data: psychologistDetails } = await supabaseAdmin
          .from('psychologists')
          .select('first_name, last_name, email')
          .eq('id', session.psychologist_id)
          .single();

        // Send reschedule notification emails
        try {
          await emailService.sendRescheduleNotification({
            clientName: getClientDisplayName(clientDetails, 'Client'),
            psychologistName: `${psychologistDetails.first_name} ${psychologistDetails.last_name}`.trim(),
            clientEmail: clientDetails.user?.email,
            psychologistEmail: psychologistDetails.email,
            scheduledDate: new_date,
            scheduledTime: new_time,
            sessionId: session.id,
            isFreeAssessment: session.session_type === 'free_assessment',
            durationMinutes: sessionRescheduleNotifyMinutes,
            clientPhone: clientDetails?.phone_number || null,
            clientId: session.client_id
          }, session.scheduled_date, session.scheduled_time);
          console.log('Reschedule notification emails sent successfully');
        } catch (emailError) {
          console.error('Error sending reschedule notification emails:', emailError);
          // Continue even if email sending fails
        }

        // Send WhatsApp notification to client via Interakt booking template
        try {
          const interaktService = require('../utils/interaktService');
          const clientPhone = clientDetails.phone_number || null;
          if (clientPhone) {
            const meetLink = session.google_meet_link || session.google_meet_join_url || null;
            const clientResult = await interaktService.sendBookingConfirmation(clientPhone, {
              clientName: getClientDisplayName(clientDetails, 'Client'),
              psychologistName: `${psychologistDetails.first_name} ${psychologistDetails.last_name}`.trim(),
              date: new_date,
              time: new_time,
              meetLink,
            });
            if (clientResult?.success) {
              console.log('✅ Reschedule WhatsApp sent to client via Interakt booking template');
            } else {
              console.warn('⚠️ Failed to send reschedule WhatsApp to client via Interakt');
            }
          }
        } catch (waError) {
          console.error('Error sending reschedule WhatsApp:', waError);
          // Continue even if WhatsApp fails
        }
      } catch (googleError) {
        console.error('Error updating Google Calendar event:', googleError);
        // Continue with session update even if Google Calendar fails
      }
    }

    // Update session (reset reminder_sent since it's rescheduled)
    const { data: updatedSession, error } = await supabaseAdmin
      .from('sessions')
      .update({
        scheduled_date: formatDate(new_date),
        scheduled_time: formatTime(new_time),
        status: 'rescheduled',
        reminder_sent: false, // Reset reminder flag when rescheduled
        updated_at: new Date().toISOString()
      })
      .eq('id', sessionId)
      .select('*')
      .single();

    if (error) {
      console.error('Reschedule session error:', error);
      return res.status(500).json(
        errorResponse('Failed to reschedule session')
      );
    }

    res.json(
      successResponse(updatedSession, 'Session rescheduled successfully')
    );

  } catch (error) {
    console.error('Reschedule session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while rescheduling session')
    );
  }
};

// Get session statistics
const getSessionStats = async (req, res) => {
  try {
    const { start_date, end_date } = req.query;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let query = supabaseAdmin
      .from('sessions')
      .select('status, scheduled_date, price');

    if (start_date && end_date) {
      query = query.gte('scheduled_date', start_date).lte('scheduled_date', end_date);
    }

    const { data: sessions, error } = await query;

    if (error) {
      console.error('Get session stats error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch session statistics')
      );
    }

    // Calculate statistics
    const stats = {
      total_sessions: sessions.length,
      total_revenue: sessions.reduce((sum, session) => sum + parseFloat(session.price || 0), 0),
      status_breakdown: {},
      daily_sessions: {}
    };

    sessions.forEach(session => {
      // Status breakdown
      stats.status_breakdown[session.status] = (stats.status_breakdown[session.status] || 0) + 1;
      
      // Daily sessions
      const date = session.scheduled_date;
      stats.daily_sessions[date] = (stats.daily_sessions[date] || 0) + 1;
    });

    res.json(
      successResponse(stats)
    );

  } catch (error) {
    console.error('Get session stats error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching session statistics')
    );
  }
};

// Search sessions
const searchSessions = async (req, res) => {
  try {
    const { 
      query: searchQuery, 
      page = 1, 
      limit = 10,
      status,
      psychologist_id,
      client_id,
      start_date,
      end_date
    } = req.query;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let supabaseQuery = supabaseAdmin
      .from('sessions')
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          email
        ),
        package:packages(
          id,
          package_type,
          price
        )
      `);

    // Apply filters
    if (status) {
      supabaseQuery = supabaseQuery.eq('status', status);
    }
    if (psychologist_id) {
      supabaseQuery = supabaseQuery.eq('psychologist_id', psychologist_id);
    }
    if (client_id) {
      supabaseQuery = supabaseQuery.eq('client_id', client_id);
    }
    if (start_date) {
      supabaseQuery = supabaseQuery.gte('scheduled_date', start_date);
    }
    if (end_date) {
      supabaseQuery = supabaseQuery.lte('scheduled_date', end_date);
    }

    // Add pagination
    const offset = (page - 1) * limit;
    supabaseQuery = supabaseQuery.range(offset, offset + limit - 1);

    const { data: sessions, error, count } = await supabaseQuery;

    if (error) {
      console.error('Search sessions error:', error);
      return res.status(500).json(
        errorResponse('Failed to search sessions')
      );
    }

    // Filter by search query if provided
    let filteredSessions = sessions;
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      filteredSessions = sessions.filter(session => 
        session.client?.first_name?.toLowerCase().includes(query) ||
        session.client?.last_name?.toLowerCase().includes(query) ||
        session.client?.child_name?.toLowerCase().includes(query) ||
        session.psychologist?.first_name?.toLowerCase().includes(query) ||
        session.psychologist?.last_name?.toLowerCase().includes(query) ||
        session.package?.package_type?.toLowerCase().includes(query)
      );
    }

    res.json(
      successResponse({
        sessions: filteredSessions,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: count || filteredSessions.length
        }
      })
    );

  } catch (error) {
    console.error('Search sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while searching sessions')
    );
  }
};

// Create session (admin only)
const createSession = async (req, res) => {
  try {
    const { client_id, psychologist_id, package_id, scheduled_date, scheduled_time, notes } = req.body;

    // Validate required fields
    if (!client_id || !psychologist_id || !package_id || !scheduled_date || !scheduled_time) {
      return res.status(400).json(
        errorResponse('Missing required fields: client_id, psychologist_id, package_id, scheduled_date, scheduled_time')
      );
    }

    // Check if client exists
    const { data: client, error: clientError } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('id', client_id)
      .single();

    if (clientError || !client) {
      return res.status(404).json(
        errorResponse('Client not found')
      );
    }

    // Check if psychologist exists
    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('id')
      .eq('id', psychologist_id)
      .single();

    if (psychologistError || !psychologist) {
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    // Check if package exists
    const { data: pkgRow, error: packageError } = await supabaseAdmin
      .from('packages')
      .select('id, price, session_count, package_type')
      .eq('id', package_id)
      .single();

    if (packageError || !pkgRow) {
      return res.status(404).json(
        errorResponse('Package not found')
      );
    }

    const quotaCheck = await assertClientPackageHasAvailableSlot(
      supabaseAdmin,
      client_id,
      pkgRow
    );
    if (!quotaCheck.ok) {
      return res.status(quotaCheck.httpStatus || 400).json(
        errorResponse(quotaCheck.message)
      );
    }

    // Create session
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .insert([{
        client_id,
        psychologist_id,
        package_id,
        scheduled_date,
        scheduled_time,
        status: 'booked',
        notes: notes || '',
        amount: pkgRow.price
      }])
      .select('*')
      .single();

    if (sessionError) {
      console.error('Create session error:', sessionError);
      return res.status(500).json(
        errorResponse('Failed to create session')
      );
    }

    res.status(201).json(
      successResponse(session, 'Session created successfully')
    );

  } catch (error) {
    console.error('Create session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating session')
    );
  }
};

// Delete session (admin only)
const deleteSession = async (req, res) => {
  try {
    const { sessionId } = req.params;

    // Check if session exists
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('id, status')
      .eq('id', sessionId)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Allow deletion of all sessions including completed ones (admin can delete any session)
    // COMMENTED OUT: Google Calendar sync (Delete from Google Calendar if event exists)
    /*
    if (session.google_calendar_event_id) {
      try {
        await googleCalendarService.deleteSessionEvent(session.google_calendar_event_id);
      } catch (googleError) {
        console.error('Error deleting Google Calendar event:', googleError);
        // Continue with session deletion even if Google Calendar fails
      }
    }
    */
    console.log('ℹ️  Google Calendar sync disabled - skipping calendar event deletion');

    // Clear client_packages.first_session_id if this session is referenced (avoids FK violation on delete)
    const { data: refs } = await supabaseAdmin
      .from('client_packages')
      .select('id, client_id, package_id')
      .eq('first_session_id', sessionId);

    if (refs && refs.length > 0) {
      for (const cp of refs) {
        // Try setting to another session in the same package (if any), else null
        const { data: otherSession } = await supabaseAdmin
          .from('sessions')
          .select('id')
          .eq('client_id', cp.client_id)
          .eq('package_id', cp.package_id)
          .neq('id', sessionId)
          .limit(1)
          .maybeSingle();

        const { error: unlinkError } = await supabaseAdmin
          .from('client_packages')
          .update({ first_session_id: otherSession?.id ?? null })
          .eq('id', cp.id);

        if (unlinkError) {
          console.warn('Unlink client_packages first_session_id:', unlinkError?.message);
        }
      }
    }

    const { error: deleteError } = await supabaseAdmin
      .from('sessions')
      .delete()
      .eq('id', sessionId);

    if (deleteError) {
      console.error('Delete session error:', deleteError);
      if (deleteError.code === '23503') {
        return res.status(400).json(
          errorResponse('Cannot delete session: it is still linked to a package. Unlink it first or try again.')
        );
      }
      return res.status(500).json(errorResponse('Failed to delete session'));
    }

    res.json(
      successResponse(null, 'Session deleted successfully')
    );

  } catch (error) {
    console.error('Delete session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting session')
    );
  }
};

// Approve or reject reschedule request (psychologist only)
const handleRescheduleRequest = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const { action, reason } = req.body; // action: 'approve' or 'reject'
    const psychologistId = req.user.id;

    console.log('🔄 Handling reschedule request');
    console.log('   - Notification ID:', notificationId);
    console.log('   - Action:', action);
    console.log('   - Psychologist ID:', psychologistId);

    // Validate action
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json(
        errorResponse('Invalid action. Must be "approve" or "reject"')
      );
    }

    // Get the notification and verify it belongs to this psychologist
    // Note: notifications table uses user_id, not psychologist_id
    const { data: notification, error: notificationError } = await supabaseAdmin
      .from('notifications')
      .select('*')
      .eq('id', notificationId)
      .eq('user_id', psychologistId) // Use user_id instead of psychologist_id
      .eq('type', 'warning') // Changed from 'reschedule_request' to 'warning' per schema
      .single();

    if (notificationError || !notification) {
      return res.status(404).json(
        errorResponse('Reschedule request not found or access denied')
      );
    }

    // IMPORTANT: Check if this is a within-24-hours request that requires admin approval
    // Psychologists cannot approve within-24-hours requests - only admin can
    if (notification.type === 'warning' && 
        notification.message?.includes('admin approval') &&
        notification.message?.includes('within 24 hours')) {
      return res.status(403).json(
        errorResponse('This reschedule request requires admin approval. Only administrators can approve requests within 24 hours. Please contact admin for approval.')
      );
    }

    // Parse session_id and date/time from notification message or related_id
    // Message format: "ClientName has requested to reschedule their session from YYYY-MM-DD at HH:MM to YYYY-MM-DD at HH:MM..."
    const sessionId = notification.related_id;
    if (!sessionId) {
      return res.status(400).json(
        errorResponse('Session ID not found in notification')
      );
    }

    // Parse new date/time from message
    const message = notification.message || '';
    const newDateMatch = message.match(/to (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2})/);
    const originalDateMatch = message.match(/from (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2})/);
    
    if (!newDateMatch || !originalDateMatch) {
      return res.status(400).json(
        errorResponse('Could not parse reschedule date/time from notification message')
      );
    }

    const newDate = newDateMatch[1];
    const newTime = newDateMatch[2] + ':00'; // Add seconds
    const originalDate = originalDateMatch[1];
    const originalTime = originalDateMatch[2] + ':00';

    // Get the session details
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId) // Verify session belongs to psychologist
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    if (action === 'approve') {
      // Check if new time slot is still available
      const { data: conflictingSessions } = await supabaseAdmin
        .from('sessions')
        .select('id')
        .eq('psychologist_id', psychologistId)
        .eq('scheduled_date', newDate)
        .eq('scheduled_time', newTime)
        .in('status', ['booked', 'rescheduled', 'confirmed'])
        .neq('id', session.id);

      if (conflictingSessions && conflictingSessions.length > 0) {
        return res.status(400).json(
          errorResponse('Selected time slot is no longer available')
        );
      }

      // Update session with new date/time
      const { formatDate, formatTime } = require('../utils/helpers');
      const { data: updatedSession, error: updateError } = await supabaseAdmin
        .from('sessions')
        .update({
          scheduled_date: formatDate(newDate),
          scheduled_time: formatTime(newTime),
          status: 'rescheduled',
          reschedule_count: (session.reschedule_count || 0) + 1,
          reminder_sent: false, // Reset reminder flag when rescheduled
          updated_at: new Date().toISOString()
        })
        .eq('id', session.id)
        .select('*')
        .single();

      if (updateError) {
        console.error('Error updating session:', updateError);
        return res.status(500).json(
          errorResponse('Failed to reschedule session')
        );
      }

      // Update receipt with new session date and time
      try {
        const { data: receipt, error: receiptError } = await supabaseAdmin
          .from('receipts')
          .select('id, receipt_details')
          .eq('session_id', session.id)
          .maybeSingle();

        if (!receiptError && receipt) {
          // Update receipt_details JSON with new session date and time
          const updatedReceiptDetails = {
            ...receipt.receipt_details,
            session_date: formatDate(newDate),
            session_time: formatTime(newTime)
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

      // Get client user_id for notification
      const { data: client } = await supabaseAdmin
        .from('clients')
        .select('user_id')
        .eq('id', session.client_id)
        .single();

      // Create approval notification for client
      if (client?.user_id) {
      const clientNotificationData = {
          user_id: client.user_id,
        title: 'Reschedule Approved',
          message: `Your reschedule request has been approved. Session moved to ${newDate} at ${newTime}`,
          type: 'success',
          related_id: session.id,
          related_type: 'session',
        is_read: false,
        created_at: new Date().toISOString()
      };

      await supabaseAdmin
        .from('notifications')
        .insert([clientNotificationData]);
      }

      // Mark original request as read and set status to approved
      await supabaseAdmin
        .from('notifications')
        .update({ is_read: true, status: 'approved', is_approved: true })
        .eq('id', notificationId);

      console.log('✅ Reschedule request approved');
      res.json(
        successResponse(updatedSession, 'Reschedule request approved successfully')
      );

    } else {
      // Reject the request
      // Get client user_id for notification
      const { data: client } = await supabaseAdmin
        .from('clients')
        .select('user_id')
        .eq('id', session.client_id)
        .single();

      if (client?.user_id) {
        const rejectionMessage = reason 
          ? `Your reschedule request has been declined. Reason: ${reason}. Your session remains scheduled for ${session.scheduled_date} at ${session.scheduled_time}. For further communication, please contact our operations team via WhatsApp or call.`
          : `Your reschedule request has been declined. Your session remains scheduled for ${session.scheduled_date} at ${session.scheduled_time}. For further communication, please contact our operations team via WhatsApp or call.`;

      const clientNotificationData = {
          user_id: client.user_id,
          title: 'Reschedule Request Declined',
          message: rejectionMessage,
          type: 'error',
          related_id: session.id,
          related_type: 'session',
        is_read: false,
        created_at: new Date().toISOString()
      };

      await supabaseAdmin
        .from('notifications')
        .insert([clientNotificationData]);
      }

      // Mark original request as read and set status to rejected
      await supabaseAdmin
        .from('notifications')
        .update({ is_read: true, status: 'rejected', is_approved: false })
        .eq('id', notificationId);

      console.log('❌ Reschedule request rejected');
      res.json(
        successResponse(null, 'Reschedule request rejected successfully')
      );
    }

  } catch (error) {
    console.error('Handle reschedule request error:', error);
    res.status(500).json(
      errorResponse('Internal server error while handling reschedule request')
    );
  }
};

// Complete session with summary, report, and notes (psychologist or admin for free assessments)
const completeSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { summary, report, summary_notes, completion_date } = req.body;
    const userId = req.user.id;
    const userRole = req.user.role;
    const isAdmin = ['admin', 'superadmin'].includes(userRole);

    // Check if session exists
    let sessionQuery = supabaseAdmin
      .from('sessions')
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          child_age,
          user_id,
          phone_number,
          user:users(email)
        )
      `)
      .eq('id', sessionId);

    // For psychologists, check if session belongs to them
    // For admins, allow completing any session (especially free assessments)
    if (!isAdmin) {
      sessionQuery = sessionQuery.eq('psychologist_id', userId);
    }

    const { data: session, error: sessionError } = await sessionQuery.single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found or you do not have permission to complete this session')
      );
    }

    const isFreeAssessment = session.session_type === 'free_assessment';

    // Validate required fields: for admin, summary / report / summary_notes are all optional
    if (!isAdmin) {
      if (!summary || !summary_notes) {
        return res.status(400).json(
          errorResponse('Summary and summary notes are required')
        );
      }
      if (!isFreeAssessment && !report) {
        return res.status(400).json(
          errorResponse('Report is required for regular sessions')
        );
      }
    }

    // Check if session is already completed
    if (session.status === 'completed') {
      return res.status(400).json(
        errorResponse('Session is already completed')
      );
    }

    // Prepare update data (admin may leave summary/report/summary_notes empty)
    const updateData = {
      status: 'completed',
      summary: (summary && summary.trim()) || '',
      updated_at: new Date().toISOString()
    };
    // An empty summary_notes (useBookingActions sends '') leaves stored private notes as they
    // are: no staff save wipes a therapist's notes (story 11.1, requirement 3).
    if (summary_notes && String(summary_notes).trim()) updateData.summary_notes = String(summary_notes).trim();

    // Add completion_date if provided (for finance dashboard filtering)
    // If not provided, use scheduled_date as default
    if (completion_date) {
      updateData.completion_date = completion_date;
    } else {
      // Default to scheduled_date if completion_date not provided
      updateData.completion_date = session.scheduled_date || session.original_scheduled_date;
    }

    // Report: for non-free-assessment, set to trimmed value or empty (optional for admin)
    if (!isFreeAssessment) {
      updateData.report = (report && report.trim()) || '';
    }

    // Update session with completion data
    const { data: updatedSession, error: updateError } = await supabaseAdmin
      .from('sessions')
      .update(updateData)
      .eq('id', sessionId)
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          child_age,
          user_id,
          user:users(email)
        )
      `)
      .single();

    if (updateError) {
      console.error('Error updating session:', updateError);
      return res.status(500).json(
        errorResponse('Failed to complete session')
      );
    }

    // What the Undo needs to put back (S2.6): only statuses and ids, never the form's text.
    const undo = { prev_completion_date: session.completion_date ?? null, commission_id: null, notification_id: null };

    // If this is a free assessment, also update the free_assessments table status
    if (isFreeAssessment) {
      try {
        const { data: faBefore } = await supabaseAdmin
          .from('free_assessments')
          .select('status')
          .eq('session_id', sessionId)
          .limit(1);
        if (faBefore && faBefore[0]) undo.prev_free_assessment_status = faBefore[0].status ?? null;
        const { error: assessmentUpdateError } = await supabaseAdmin
          .from('free_assessments')
          .update({ status: 'completed' })
          .eq('session_id', sessionId);

        if (assessmentUpdateError) {
          console.warn('⚠️ Failed to update free_assessments status:', assessmentUpdateError);
          // Don't fail the request if this update fails
        } else {
          console.log('✅ Free assessment status updated to completed');
        }
      } catch (assessmentError) {
        console.warn('⚠️ Error updating free_assessments status:', assessmentError);
        // Don't fail the request if this update fails
      }
    }

    // Calculate commission (if payment is completed)
    try {
      if (updatedSession.payment_status === 'paid') {
        const commissionService = require('../services/commissionCalculationService');
        // A row that was already there (an earlier completion) is not this completion's to undo.
        const { data: existingCommission } = await supabaseAdmin
          .from('commission_history')
          .select('id')
          .eq('session_id', sessionId)
          .limit(1);
        const commission = await commissionService.calculateAndRecordCommission(sessionId, updatedSession);
        if (!(existingCommission && existingCommission.length) && commission?.id) undo.commission_id = commission.id;
      }
    } catch (commissionError) {
      console.error('Error calculating commission:', commissionError);
      // Don't fail the request if commission calculation fails
    }

    // Normalize client (Supabase PostgREST can return FK relation as object or array)
    const client = Array.isArray(session.client) ? session.client[0] : session.client;

    console.log(`📋 Session ${sessionId} updated successfully, proceeding to send notifications...`);
    console.log(`📋 Session client data available:`, {
      hasClient: !!client,
      clientId: client?.id,
      userId: client?.user_id,
      hasPhoneNumber: !!(client?.phone_number)
    });

    // Send completion notification to client
    console.log(`🔔 Starting completion notification process for session ${sessionId}...`);
    try {
      if (client?.user_id) {
        const clientNotificationData = {
          user_id: client.user_id,
          title: 'Session Completed',
          message: `Your session with ${req.user.first_name || 'your psychologist'} has been completed. You can now view the summary and report.`,
          type: 'success',
          related_id: sessionId,
          related_type: 'session'
        };

        console.log(`📬 Creating in-app notification for user ${client.user_id}...`);
        const { data: notificationRows } = await supabaseAdmin
          .from('notifications')
          .insert([clientNotificationData])
          .select('id');
        undo.notification_id = (Array.isArray(notificationRows) ? notificationRows[0]?.id : notificationRows?.id) || null;
        console.log(`✅ In-app notification created successfully`);
      }

      // TEMPORARILY DISABLED: WhatsApp follow-up to client via Interakt template `session_follow_up_v2`
      // console.log(`📱 Skipping session_follow_up_v2 (disabled temporarily)`);
      /* DISABLED START
      try {
        const interaktService = require('../utils/interaktService');
        const clientPhone = client?.phone_number || null;

        if (clientPhone) {
          let psychologistName = '';
          if (!isAdmin) {
            psychologistName = `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim();
          }
          if (!psychologistName) {
            const { data: psych } = await supabaseAdmin
              .from('psychologists')
              .select('first_name, last_name')
              .eq('id', session.psychologist_id)
              .single();
            psychologistName = `${psych?.first_name || ''} ${psych?.last_name || ''}`.trim();
          }
          if (!psychologistName) psychologistName = isFreeAssessment ? 'our specialist' : 'your therapist';

          const clientName = getClientDisplayName(client, 'there');
          const therapistNote = (updatedSession.summary && String(updatedSession.summary).trim()) || '';
          const completedAt = updatedSession.completion_date || updatedSession.updated_at || new Date().toISOString();

          console.log(`📱 Sending session_follow_up_v2 to client (${clientPhone.substring(0,3)}***) for session ${sessionId}`);
          const result = await interaktService.sendSessionFollowUp(clientPhone, {
            clientName,
            psychologistName,
            completedAt,
            therapistNote,
          });
          if (result?.success) {
            console.log(`✅ session_follow_up_v2 sent to client for session ${sessionId}`);
          } else {
            console.warn(`⚠️ Failed to send session_follow_up_v2 to client for session ${sessionId}:`, result?.error || result?.reason);
          }
        } else {
          console.warn(`⚠️ Skipping session_follow_up_v2 for session ${sessionId}: client phone not found.`);
        }
      } catch (waError) {
        console.error(`❌ Error sending session_follow_up_v2 for session ${sessionId}:`, waError.message);
      }
      DISABLED END */
    } catch (notificationError) {
      console.error('Error sending completion notification:', notificationError);
      // Don't fail the request if notification fails
    }

    // Audit trail (S2.7). Undoable for a minute from the admin pages (S2.6): the revert
    // removes the commission row and the client's notification made here and puts the status,
    // completion date and free-assessment status back (sessionRevertController.revertCompletion).
    await logChanges(req, res, 'session', sessionId, [change('status', session.status, 'completed', {
      via: 'complete', undoable: true, ...undo,
    })]);

    const completedBy = isAdmin ? 'admin' : 'psychologist';
    console.log(`✅ Session ${sessionId} completed by ${completedBy} ${userId}${isFreeAssessment ? ' (free assessment)' : ''}`);
    
    res.json(
      successResponse(updatedSession, 'Session completed successfully')
    );

  } catch (error) {
    console.error('Error completing session:', error);
    res.status(500).json(
      errorResponse('Internal server error while completing session')
    );
  }
};

// Mark session as no-show (psychologist or admin only — never automatic).
// When session time passes, the session remains booked/pending until psychologist or admin
// explicitly marks it as no-show or completed.
/**
 * Mark a session as a no-show, saying whose: no_show_by 'client' (default; what every no-show
 * meant until now) or 'therapist' (a fine for therapists is planned). The status stays
 * 'no_show' either way, so package slots, finance and reports are unchanged.
 * Admin, superadmin and Operations (who run Bookings) mark either kind; a therapist can mark
 * only a client no-show on their own session. Needs sessions.no_show_by (SQL 0025) for the
 * therapist kind.
 */
const markSessionAsNoShow = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { reason } = req.body; // Optional reason for no-show
    const noShowBy = req.body?.no_show_by === 'therapist' ? 'therapist' : 'client';
    const userId = req.user.id;
    const userRole = req.user.role;

    // Check if session exists
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          child_age,
          user_id,
          phone_number,
          user:users(email)
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          phone
        )
      `)
      .eq('id', sessionId)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Check permissions
    if (userRole === 'psychologist') {
      // Psychologist can only mark their own sessions
      if (session.psychologist_id !== userId) {
        return res.status(403).json(
          errorResponse('You do not have permission to mark this session as no-show')
        );
      }
      if (noShowBy === 'therapist') {
        return res.status(403).json(errorResponse('A therapist no-show is marked by Admin or Operations.'));
      }
    } else if (!['admin', 'superadmin', 'operations'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Only Admin, Operations and the session therapist can mark a no-show')
      );
    }

    // Check if session is already completed or no-show
    if (session.status === 'completed') {
      return res.status(400).json(
        errorResponse('Cannot mark a completed session as no-show')
      );
    }
    if (session.status === 'no_show' || session.status === 'noshow') {
      return res.status(400).json(
        errorResponse('Session is already marked as no-show')
      );
    }

    // Update session status
    const noShowPatch = { status: 'no_show', no_show_by: noShowBy, updated_at: new Date().toISOString() };
    // Before SQL 0025 the column doesn't exist: a client no-show still saves (as before); a
    // therapist no-show can't be recorded, so it says to run the SQL instead of mislabelling.
    const missingColumn = (e) => e && (e.code === '42703' || e.code === 'PGRST204' || /no_show_by/.test(e.message || ''));
    {
      const probe = await supabaseAdmin.from('sessions').select('no_show_by').eq('id', sessionId).maybeSingle();
      if (missingColumn(probe.error)) {
        if (noShowBy === 'therapist') {
          return res.status(503).json(errorResponse('Therapist no-shows need backend/supabase/RUN_PENDING_0025.sql to be run in Supabase first.'));
        }
        delete noShowPatch.no_show_by;
      }
    }
    const { data: updatedSession, error: updateError } = await supabaseAdmin
      .from('sessions')
      .update(noShowPatch)
      .eq('id', sessionId)
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          child_age,
          user_id,
          phone_number,
          user:users(email)
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          phone
        )
      `)
      .single();

    if (updateError) {
      console.error('Error updating session:', updateError);
      return res.status(500).json(
        errorResponse('Failed to mark session as no-show')
      );
    }

    // No WhatsApp, email, or in-app notification for no-show (per product requirement)

    // Audit trail (S2.7); undoable for a few seconds from the admin pages (S2.6).
    await logChanges(req, res, 'session', sessionId, [change('status', session.status, 'no_show', {
      via: 'no-show', undoable: true, no_show_by: noShowBy, prev_no_show_by: session.no_show_by ?? null,
    })]);

    console.log(`✅ Session ${sessionId} marked as no-show by ${userRole} ${userId}`);

    res.json(
      successResponse(updatedSession, 'Session marked as no-show successfully')
    );

  } catch (error) {
    console.error('Error marking session as no-show:', error);
    res.status(500).json(
      errorResponse('Internal server error while marking session as no-show')
    );
  }
};

// Get reschedule requests for psychologist's sessions
const getRescheduleRequests = async (req, res) => {
  try {
    // For psychologists, req.user.id IS the psychologist_id (from psychologists table)
    // This is set by the auth middleware - no need to look it up
    const psychologistId = req.user.id;
    const { status } = req.query; // 'pending', 'approved', or undefined for all

    // Get all reschedule request notifications
    // These are notifications where related_type='session' and message/title contains 'reschedule'
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    let query = supabaseAdmin
      .from('notifications')
      .select('*')
      .or('type.eq.warning,type.eq.info')
      .eq('related_type', 'session')
      .order('created_at', { ascending: false });

    const { data: allNotifications, error: fetchError } = await query;

    if (fetchError) {
      console.error('Get reschedule requests error:', fetchError);
      return res.status(500).json(
        errorResponse('Failed to fetch reschedule requests')
      );
    }

    // Filter for reschedule-related notifications
    let rescheduleNotifications = (allNotifications || []).filter(notif => 
      (notif.message?.toLowerCase().includes('reschedule') || 
       notif.title?.toLowerCase().includes('reschedule'))
    );

    // Get sessions for these notifications and filter by psychologist_id
    const enrichedRequests = [];
    
    for (const notification of rescheduleNotifications) {
      const sessionId = notification.related_id;
      
      // Get session details
      const { data: session } = await supabaseAdmin
        .from('sessions')
        .select('*, client:clients(*), psychologist:psychologists!sessions_psychologist_id_fkey(*)')
        .eq('id', sessionId)
        .eq('psychologist_id', psychologistId) // Only sessions for this psychologist
        .single();

      // Only include if session belongs to this psychologist
      if (session) {
        // Filter by status if provided
        if (status === 'pending' && notification.is_read) {
          continue; // Skip if status is pending but notification is read
        } else if (status === 'approved' && !notification.is_read) {
          continue; // Skip if status is approved but notification is not read
        }

        enrichedRequests.push({
          ...notification,
          session: session || null,
          client: session?.client || null,
          psychologist: session?.psychologist || null
        });
      }
    }

    res.json(successResponse(enrichedRequests || [], 'Reschedule requests fetched successfully'));

  } catch (error) {
    console.error('Get reschedule requests error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching reschedule requests')
    );
  }
};

/**
 * POST /admin/sessions/:sessionId/transfer
 * Transfer a session to a different therapist.
 * Optionally change date/time at the same time.
 * Side-effects:
 *  - Removes old Google Calendar event from the old therapist's calendar
 *  - Creates a new GMeet / calendar event under the new therapist's credentials
 *  - Updates the session row with new psychologist_id, new meet fields, new date/time
 */
async function transferSession(req, res) {
  try {
    const { sessionId } = req.params;
    const { 
      new_psychologist_id, 
      new_date, 
      new_time,
      transfer_fee_amount,
      transfer_fee_method,
      transfer_fee_receipt_url
    } = req.body;

    if (!new_psychologist_id) {
      return res.status(400).json(errorResponse('new_psychologist_id is required'));
    }

    // ── 1. Fetch session + old psychologist creds ────────────────────────────
    const hasOrigPsychCol = await hasOriginalPsychologistColumn(supabaseAdmin);
    const { data: session, error: fetchErr } = await supabaseAdmin
      .from('sessions')
      .select(`
        id, status, psychologist_id, client_id, session_type, package_id, therapist_commission,
        scheduled_date, scheduled_time, original_scheduled_date,
        google_calendar_event_id, google_meet_link, google_meet_join_url,
        google_meet_start_url, google_calendar_link${hasOrigPsychCol ? ', original_psychologist_id' : ''},
        client:clients(id, first_name, last_name, child_name, phone_number, user:users(email)),
        psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, google_calendar_credentials)
      `)
      .eq('id', sessionId)
      .single();

    if (fetchErr || !session) {
      return res.status(404).json(errorResponse('Session not found'));
    }

    // Already paid out: it stays with the therapist who was paid (story 5.5).
    const { paidOutElsewhere, refusePaidOut, prepareMove, refuseChanged } = require('../utils/settledSession');
    const paidOut = await paidOutElsewhere(session, new_psychologist_id);
    if (paidOut) return refusePaidOut(res, paidOut);

    // ── 2. Fetch new psychologist ────────────────────────────────────────────
    const { data: newPsych, error: psychErr } = await supabaseAdmin
      .from('psychologists')
      .select('id, first_name, last_name, email, google_calendar_credentials')
      .eq('id', new_psychologist_id)
      .single();

    if (psychErr || !newPsych) {
      return res.status(404).json(errorResponse('New psychologist not found'));
    }

    // ── 3. Determine final date / time ───────────────────────────────────────
    const finalDate = new_date || session.scheduled_date;
    const finalTime = new_time || session.scheduled_time;

    // ── 3b. The new therapist must be free then (overlap + 10-min break), like every
    //        other admin booking. Transfers never checked, so one could land on top of the
    //        new therapist's own client. Runs before anything is changed.
    {
      const { findOverlaps, sessionLengthMinutes } = require('../utils/sessionSlots');
      let packageType = null;
      if (session.package_id) {
        const { data: pkg } = await supabaseAdmin
          .from('packages').select('package_type').eq('id', session.package_id).maybeSingle();
        packageType = pkg?.package_type || null;
      }
      const clashes = await findOverlaps({
        psychologistId: new_psychologist_id,
        date: finalDate,
        time: formatTime(finalTime),
        minutes: sessionLengthMinutes({ packageType, sessionType: session.session_type }),
        excludeSessionId: session.id,
      });
      if (clashes.length) {
        const at = clashes.map((c) => String(c.start != null
          ? `${String(Math.floor(c.start / 60)).padStart(2, '0')}:${String(c.start % 60).padStart(2, '0')}` : '')).join(', ');
        return res.status(409).json(errorResponse(
          `The new therapist is not free then — it overlaps another booking at ${at} IST. Pick another time.`
        ));
      }
    }

    // ── 4. Create new GMeet / calendar event under new therapist ─────────────
    let newMeetData = { meetLink: null, eventId: null, calendarLink: null };
    let newUserAuth = null;
    try {
      const client = Array.isArray(session.client) ? session.client[0] : session.client;
      const clientName = getClientDisplayName(client, 'Client');
      const newPsychName = getPsychologistDisplayName(newPsych);
      const clientEmail = Array.isArray(client?.user) ? client.user[0]?.email : client?.user?.email;

      // Resolve duration
      let durationMinutes = 50;
      if (req.body.new_duration) {
        durationMinutes = parseInt(req.body.new_duration, 10);
      } else if (session.package_id) {
        const { data: pkg } = await supabaseAdmin
          .from('packages')
          .select('package_type')
          .eq('id', session.package_id)
          .maybeSingle();
        durationMinutes = getMeetEventDurationMinutes(pkg?.package_type);
      }

      const meetSessionData = {
        summary: buildKoottSessionTitle({ clientName, psychologistName: newPsychName }),
        description: buildKoottSessionDescription({ clientName, psychologistName: newPsychName, clientPhone: client?.phone_number }),
        startDate: finalDate,
        startTime: finalTime,
        endTime: addMinutesToTime(finalTime, durationMinutes),
        clientEmail: clientEmail || null,
        psychologistEmail: newPsych.email || null,
      };

      // Build OAuth creds for new therapist
      const newCreds = newPsych.google_calendar_credentials;
      if (newCreds?.access_token) {
        newUserAuth = {
          access_token: newCreds.access_token,
          refresh_token: newCreds.refresh_token,
          expiry_date: newCreds.expiry_date,
        };
      }

      const meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, newUserAuth);
      if (meetResult?.eventId) {
        newMeetData.eventId = meetResult.eventId;
        newMeetData.calendarLink = meetResult.eventLink || meetResult.calendarLink || null;
      }
      if (meetResult?.meetLink && !meetResult.meetLink.includes('meet.google.com/new')) {
        newMeetData.meetLink = meetResult.meetLink;
        console.log('✅ [transferSession] New Meet link created:', meetResult.method);
      } else {
        console.warn('[transferSession] Meet link fallback or OAuth required');
      }
    } catch (meetErr) {
      console.error('❌ [transferSession] Meet link creation failed (non-fatal):', meetErr.message || meetErr);
    }

    // ── 5. Update session row ─────────────────────────────────────────────────
    const updates = {
      psychologist_id: new_psychologist_id,
      scheduled_date: formatDate(finalDate),
      scheduled_time: formatTime(finalTime),
      google_calendar_event_id: newMeetData.eventId || null,
      google_meet_link: newMeetData.meetLink || null,
      google_meet_join_url: newMeetData.meetLink || null,
      google_meet_start_url: newMeetData.meetLink || null,
      google_calendar_link: newMeetData.calendarLink || null,
      updated_at: new Date().toISOString(),
    };
    // The amount set by hand was for the last therapist; the new one gets their own rate.
    const newTherapist = String(new_psychologist_id) !== String(session.psychologist_id);
    if (newTherapist && Number(session.therapist_commission)) updates.therapist_commission = null;
    // Only update date/time fields when explicitly requested
    if (!new_date && !new_time) {
      updates.scheduled_date = formatDate(session.scheduled_date);
      updates.scheduled_time = formatTime(session.scheduled_time);
    }
    // Preserve the ORIGINAL (pre-transfer) therapist so View Details can show
    // "Transferred From Dr. X To Dr. Y" — never overwrite once already set.
    if (hasOrigPsychCol && !session.original_psychologist_id) {
      updates.original_psychologist_id = session.psychologist_id;
    }
    // A transfer that also moves the slot is a reschedule — and
    // adminController.updateSession, so the admin list doesn't keep showing "booked".
    if (
      (new_date || new_time) &&
      (formatDate(finalDate) !== session.scheduled_date ||
        formatTime(finalTime).slice(0, 5) !== String(session.scheduled_time || '').slice(0, 5)) &&
      !['completed', 'cancelled', 'refunded', 'no_show', 'noshow'].includes(String(session.status || '').toLowerCase())
    ) {
      updates.status = 'rescheduled';
      updates.reminder_sent = false;
    }
    const firstDate = require('../utils/originalDate').originalDateOf(session, updates.scheduled_date, updates.status || session.status);
    if (firstDate) updates.original_scheduled_date = firstDate;

    // Refused from here on: the old meeting is still there, and the new one goes.
    const dropNewMeeting = async () => {
      if (!newMeetData.eventId) return;
      await Promise.resolve(meetLinkService.deleteCalendarEvent(newMeetData.eventId, newUserAuth))
        .catch((e) => console.warn('[transferSession] new calendar event not removed (non-fatal):', e.message || e));
    };

    // Mark as paid may settle it at this very moment (utils/settledSession.js).
    let move = null;
    if (newTherapist) {
      try { move = await prepareMove(session, new_psychologist_id); } catch (error) { await dropNewMeeting(); throw error; }
      if (move.paid) { await dropNewMeeting(); return refusePaidOut(res, move.paid); }
      updates.updated_at = move.stamp;
    }
    const saving = supabaseAdmin.from('sessions').update(updates).eq('id', sessionId);
    const { data: updatedSession, error: updateErr } = await (move ? move.onlyIfUnchanged(saving) : saving)
      .select('*')
      .maybeSingle();
    if (move && !updatedSession) await dropNewMeeting();
    if (!updateErr && !updatedSession) return refuseChanged(res);

    if (updateErr) {
      console.error('❌ [transferSession] Update failed:', updateErr.message);
      return res.status(500).json(errorResponse(publicMessage(updateErr)));
    }

    if (move) await move.finish();
    console.log('✅ [transferSession] Session transferred to psychologist:', new_psychologist_id);

    // Record optional differential payment (transfer fee) if provided
    if (transfer_fee_amount) {
      const { recordNoShowRescheduleFee } = require('../utils/noShowRescheduleFee');
      await recordNoShowRescheduleFee({
        sessionId,
        clientId: session.client_id,
        psychologistId: new_psychologist_id,
        amount: transfer_fee_amount,
        method: transfer_fee_method,
        receiptUrl: transfer_fee_receipt_url,
      });
    }

    // Audit trail (S2.7). A transfer can carry a fee and a new date, so it is not undoable.
    await logChanges(req, res, 'session', sessionId, ['psychologist_id', 'status', 'scheduled_date', 'scheduled_time']
      .filter((f) => String(session[f] ?? '') !== String(updatedSession?.[f] ?? ''))
      .map((f) => change(f, session[f], updatedSession?.[f], { via: 'transfer' })));

    // ── 7. Delete old calendar event from old therapist, now that it is saved ─
    const oldPsych = Array.isArray(session.psychologist) ? session.psychologist[0] : session.psychologist;
    let calendarEventRemoved = false;
    if (session.google_calendar_event_id) {
      try {
        let oldUserAuth = null;
        const oldCreds = oldPsych?.google_calendar_credentials;
        if (oldCreds?.access_token) {
          oldUserAuth = {
            access_token: oldCreds.access_token,
            refresh_token: oldCreds.refresh_token,
            expiry_date: oldCreds.expiry_date,
          };
        }
        const eventIds = String(session.google_calendar_event_id).split(',').map(id => id.trim()).filter(Boolean);
        for (const eid of eventIds) {
          const delResult = await meetLinkService.deleteCalendarEvent(eid, oldUserAuth);
          if (delResult?.success) {
            calendarEventRemoved = true;
            console.log('✅ [transferSession] Deleted old calendar event:', eid);
          } else {
            console.warn('[transferSession] calendar delete non-fatal:', delResult?.error);
          }
        }
      } catch (calErr) {
        console.warn('[transferSession] old calendar delete failed (non-fatal):', calErr.message || calErr);
      }
    }

    // ── 8. Send Notifications ────────────────────────────────────────────────
    (async () => {
      try {
        const emailService = require('../utils/emailService');
        const interaktService = require('../utils/interaktService');
        
        const client = Array.isArray(session.client) ? session.client[0] : session.client;
        const clientEmail = client?.user && (Array.isArray(client.user) ? client.user[0]?.email : client.user.email);
        const clientName = getClientDisplayName(client, 'Client');
        const psychologistName = getPsychologistDisplayName(newPsych);
        const meetLink = newMeetData.meetLink;

        // Fetch payment info for email receipt/pricing details
        const { data: paymentRow } = await supabaseAdmin
          .from('payments')
          .select('amount, package_id')
          .eq('session_id', sessionId)
          .maybeSingle();

        let packageInfo = null;
        if (paymentRow?.package_id) {
          const { data: pkg } = await supabaseAdmin.from('packages').select('package_type, session_count').eq('id', paymentRow.package_id).single();
          if (pkg) {
            const { data: pkgSessions } = await supabaseAdmin
              .from('sessions')
              .select('id')
              .eq('package_id', paymentRow.package_id)
              .eq('client_id', session.client_id)
              .eq('status', 'completed');
            const completed = (pkgSessions || []).length;
            packageInfo = {
              totalSessions: pkg.session_count || 0,
              completedSessions: completed,
              remainingSessions: Math.max((pkg.session_count || 0) - completed, 0),
              packageType: pkg.package_type || 'Package'
            };
          }
        }

        // Email the client and the NEW therapist that the session was transferred.
        // This used to send a generic "session confirmation", which never said the therapist
        // had changed — the client just got what looked like a duplicate booking mail. Uses
        // the shared transfer notifier, so transfer paths cannot diverge.
        const oldPsychForMail = Array.isArray(session.psychologist) ? session.psychologist[0] : session.psychologist;
        await notifySessionTransfer({
          clientName,
          clientEmail,
          oldPsychologistName: oldPsychForMail ? getPsychologistDisplayName(oldPsychForMail) : null,
          newPsychologistName: psychologistName,
          newPsychologistEmail: newPsych.email || null,
          sessionDate: formatDate(finalDate),
          sessionTime: formatTime(finalTime),
          oldSessionDate: session.scheduled_date,
          oldSessionTime: session.scheduled_time,
          meetLink,
          sessionId: session.id,
          label: 'transferSession',
        });

        // Send WhatsApp to Client
        if (client?.phone_number && meetLink) {
          const res = await interaktService.sendBookingConfirmation(client.phone_number, {
            clientName, psychologistName,
            date: formatDate(finalDate),
            time: formatTime(finalTime),
            meetLink,
          });
          if (res?.success) console.log('✅ [transferSession] booking_confirmation_v1 sent to client');
          else console.warn('⚠️ [transferSession] booking_confirmation_v1 failed:', res?.error || res?.reason);
        }

        // Send WhatsApp to New Therapist
        if (newPsych.phone && meetLink) {
          const res = await interaktService.sendSessionNotificationPsychologist(newPsych.phone, {
            therapistName: psychologistName,
            clientName,
            date: formatDate(finalDate),
            time: formatTime(finalTime),
            meetLink,
          });
          if (res?.success) console.log('✅ [transferSession] therapistconfirmation sent to new therapist');
          else console.warn('⚠️ [transferSession] therapistconfirmation failed:', res?.error || res?.reason);
        }
      } catch (notifErr) {
        console.error('❌ [transferSession] Notification error:', notifErr.message || notifErr);
      }
    })();

    return res.json(successResponse({
      session: updatedSession,
      calendarEventRemoved,
      newMeetLink: newMeetData.meetLink,
    }, 'Session transferred successfully'));
  } catch (err) {
    console.error('❌ [transferSession] Unexpected error:', err.message || err);
    return res.status(500).json(errorResponse('Internal server error'));
  }
}

module.exports = {
  bookSession,
  getClientSessions,
  getPsychologistSessions,
  getAllSessions,
  getSessionById,
  updateSessionStatus,
  deleteSession,
  handleRescheduleRequest,
  completeSession,
  markSessionAsNoShow,
  getRescheduleRequests,
  cancelRefundSession,
  cancelOnlySession,
  verifyPayment,
  transferSession,
};

/**
 * PATCH /admin/sessions/:sessionId/verify-payment
 * Finance team marks a manual/admin-created session's payment as verified.
 * Requires: sessions table has payment_verified (boolean) + payment_verified_at (timestamptz) columns.
 * SQL migration: ALTER TABLE sessions ADD COLUMN IF NOT EXISTS payment_verified boolean DEFAULT false;
 *               ALTER TABLE sessions ADD COLUMN IF NOT EXISTS payment_verified_at timestamptz;
 */
async function verifyPayment(req, res) {
  try {
    const { sessionId } = req.params;
    const verifiedBy = req.user?.email || req.user?.id || 'admin';

    const { data, error } = await supabaseAdmin
      .from('sessions')
      .update({
        payment_verified: true,
        payment_verified_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', sessionId)
      .select('id, payment_verified, payment_verified_at')
      .single();

    if (error) {
      // Column may not exist yet — guide admin to run migration
      if (error.message?.includes('payment_verified')) {
        return res.status(500).json(errorResponse(
          'Column payment_verified missing. Run: ALTER TABLE sessions ADD COLUMN IF NOT EXISTS payment_verified boolean DEFAULT false; ALTER TABLE sessions ADD COLUMN IF NOT EXISTS payment_verified_at timestamptz;'
        ));
      }
      return res.status(500).json(errorResponse(publicMessage(error)));
    }

    console.log(`✅ [verifyPayment] Session ${sessionId} payment verified by ${verifiedBy}`);
    return res.json({ success: true, message: 'Payment verified', data });
  } catch (e) {
    console.error('[verifyPayment]', e);
    return res.status(500).json(errorResponse(publicMessage(e)));
  }
}

/**
 * PATCH /admin/sessions/:sessionId/cancel-refund
 * Mark a session as refunded + remove Google Calendar event so the slot reopens.
 */
async function cancelRefundSession(req, res) {
  try {
    const { sessionId } = req.params;

    // Pull session WITH client + psychologist details for emails
    const { data: session, error: fetchErr } = await supabaseAdmin
      .from('sessions')
      .select(`
        id, status, psychologist_id, client_id,
        scheduled_date, scheduled_time, google_calendar_event_id,
        client:clients(id, first_name, last_name, child_name, user:users(email)),
        psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, google_calendar_credentials)
      `)
      .eq('id', sessionId)
      .single();

    if (fetchErr || !session) {
      return res.status(404).json(errorResponse('Session not found'));
    }

    // Cancelled now; it becomes "refunded" only when the money really goes back — Operations
    // gets a refund request (header icon → Refund → Razorpay). This used to mark the session
    // "refunded" without any money moving.
    const { error: updateErr } = await supabaseAdmin
      .from('sessions')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', sessionId);
    if (updateErr) return res.status(500).json(errorResponse(publicMessage(updateErr)));
    // Not undoable: emails go out and a refund request is raised (typed confirm instead, S2.6).
    await logChanges(req, res, 'session', sessionId, [change('status', session.status, 'cancelled', { via: 'cancel-refund' })]);
    const { personOf } = require('../utils/staffRoles');
    const refundRequest = await require('../utils/refunds').createRefundRequest({
      sessionId, source: 'staff', requestedBy: personOf(req.user), reason: req.body?.reason || 'Cancelled by staff with Cancel & refund',
    });

    // Remove Google Calendar event from therapist's calendar
    let calendarEventRemoved = false;
    if (session.google_calendar_event_id) {
      try {
        let userAuth = null;
        const creds = (Array.isArray(session.psychologist) ? session.psychologist[0] : session.psychologist)?.google_calendar_credentials;
        if (creds?.access_token) {
          userAuth = { access_token: creds.access_token, refresh_token: creds.refresh_token, expiry_date: creds.expiry_date };
        }
        const eventIds = String(session.google_calendar_event_id).split(',').map((id) => id.trim()).filter(Boolean);
        for (const eid of eventIds) {
          const delResult = await meetLinkService.deleteCalendarEvent(eid, userAuth);
          if (delResult?.success) {
            calendarEventRemoved = true;
            console.log('✅ [cancelRefundSession] Removed calendar event from therapist:', eid);
          } else {
            console.warn('[cancelRefundSession] calendar delete non-fatal:', delResult?.error);
          }
        }
        // Clear the FK so future code doesn't try to delete a dead event
        if (calendarEventRemoved) {
          await supabaseAdmin.from('sessions').update({ google_calendar_event_id: null }).eq('id', sessionId);
        }
      } catch (calErr) {
        console.warn('[cancelRefundSession] calendar delete failed (non-fatal):', calErr.message || calErr);
      }
    }

    // Send cancellation emails to BOTH client and therapist
    (async () => {
      try {
        const emailService = require('../utils/emailService');
        const client = Array.isArray(session.client) ? session.client[0] : session.client;
        const psych = Array.isArray(session.psychologist) ? session.psychologist[0] : session.psychologist;
        const clientEmail = Array.isArray(client?.user) ? client.user[0]?.email : client?.user?.email;
        const psychEmail = psych?.email || null;
        const clientName = getClientDisplayName(client, 'Client');
        const psychologistName = `${psych?.first_name || ''} ${psych?.last_name || ''}`.trim() || 'Therapist';

        const each = require('../utils/mailServer').oneByOne();
        if (clientEmail) {
          await each(() => emailService.sendCancellationNotification({
            to: clientEmail,
            clientName, psychologistName,
            sessionDate: session.scheduled_date,
            sessionTime: session.scheduled_time,
            sessionId,
            isPsychologist: false,
          }));
          if (!each.failed()) console.log(`✅ [cancelRefundSession] Cancellation email sent to client ${clientEmail}`);
        } else {
          console.warn(`⚠️ [cancelRefundSession] No client email for session ${sessionId}`);
        }

        if (psychEmail) {
          await each(() => emailService.sendCancellationNotification({
            to: psychEmail,
            clientName, psychologistName,
            sessionDate: session.scheduled_date,
            sessionTime: session.scheduled_time,
            sessionId,
            isPsychologist: true,
          }));
          if (!each.failed()) console.log(`✅ [cancelRefundSession] Cancellation email sent to therapist ${psychEmail}`);
        } else {
          console.warn(`⚠️ [cancelRefundSession] No therapist email for session ${sessionId}`);
        }
        each.done();
      } catch (mailErr) {
        console.error('[cancelRefundSession] email send failed (non-fatal):', mailErr.message || mailErr);
      }
    })();

    return res.json({
      success: true,
      message: refundRequest
        ? 'Session cancelled. The refund is waiting for Operations to approve (refund icon in the Operations dashboard).'
        : 'Session cancelled. Nothing was paid through Razorpay for it, so there is no refund to send.',
      data: { sessionId, calendarEventRemoved, refundRequestId: refundRequest?.id || null },
    });
  } catch (e) {
    console.error('[cancelRefundSession]', e);
    return res.status(500).json(errorResponse(publicMessage(e)));
  }
}

/**
 * PATCH /admin/sessions/:sessionId/cancel-only
 * For a client who can't attend but
 * doesn't want a refund and will reschedule later (date not yet confirmed):
 * - status → 'on_hold' (NOT a refund; money is retained)
 * - Frees the slot: removes the Google Calendar event(s) from the therapist's/client's
 *   calendars so the time reopens.
 * - Keeps the session row (and clears the dead meet/calendar fields) so it can be
 *   rescheduled later once the client confirms a new date/time.
 * - Sends NO notifications — silent pause.
 */
async function cancelOnlySession(req, res) {
  try {
    const { sessionId } = req.params;

    const { data: session, error: fetchErr } = await supabaseAdmin
      .from('sessions')
      .select(`
        id, status, psychologist_id, scheduled_date, scheduled_time, google_calendar_event_id,
        psychologist:psychologists!sessions_psychologist_id_fkey(id, google_calendar_credentials)
      `)
      .eq('id', sessionId)
      .single();

    if (fetchErr || !session) {
      return res.status(404).json(errorResponse('Session not found'));
    }

    // 1. Remove the calendar event(s) from the therapist's calendar so the slot reopens.
    let calendarEventRemoved = false;
    if (session.google_calendar_event_id) {
      try {
        let userAuth = null;
        const creds = (Array.isArray(session.psychologist) ? session.psychologist[0] : session.psychologist)?.google_calendar_credentials;
        if (creds?.access_token) {
          userAuth = { access_token: creds.access_token, refresh_token: creds.refresh_token, expiry_date: creds.expiry_date };
        }
        const eventIds = String(session.google_calendar_event_id).split(',').map((id) => id.trim()).filter(Boolean);
        for (const eid of eventIds) {
          const delResult = await meetLinkService.deleteCalendarEvent(eid, userAuth);
          if (delResult?.success) {
            calendarEventRemoved = true;
            console.log('✅ [cancelOnlySession] Removed calendar event:', eid);
          } else {
            console.warn('[cancelOnlySession] calendar delete non-fatal:', delResult?.error);
          }
        }
      } catch (calErr) {
        console.warn('[cancelOnlySession] calendar delete failed (non-fatal):', calErr.message || calErr);
      }
    }

    // 2. Session → on_hold; clear the now-dead calendar/meet fields but keep the row so it
    //    stays reschedulable.
    const { error: updateErr } = await supabaseAdmin
      .from('sessions')
      .update({
        status: 'on_hold',
        locally_modified: true,
        google_calendar_event_id: null,
        google_meet_link: null,
        google_meet_join_url: null,
        google_meet_start_url: null,
        google_calendar_link: null,
        reminder_sent: false,
        updated_at: new Date().toISOString(),
      })
      .eq('id', sessionId);
    if (updateErr) return res.status(500).json(errorResponse(publicMessage(updateErr)));

    // Audit trail (S2.7). Undoable (S2.6): the revert puts the status back and makes a new
    // Meet link, since the calendar event was removed above.
    await logChanges(req, res, 'session', sessionId, [change('status', session.status, 'on_hold', { via: 'cancel-only', undoable: true })]);

    // The slot is bookable again, which the dashboard counts against the
    // 'booked' event recorded when it was taken.
    await recordSlotBooking({
      psychologistId: session.psychologist_id,
      date: session.scheduled_date,
      time: session.scheduled_time,
      event: 'cancelled',
      actor: req.user?.role === 'psychologist' ? 'therapist' : 'admin',
      actorId: req.user?.id || null,
      source: 'sessionController.cancelOnlySession',
    });

    console.log(`⏸️  [cancelOnlySession] ${sessionId} → on_hold (no refund); slot freed.`);
    return res.json({
      success: true,
      message: 'Session put on hold without refund. The slot is now free — reschedule it once the client confirms a new date/time.',
      data: { sessionId, calendarEventRemoved },
    });
  } catch (e) {
    console.error('[cancelOnlySession]', e);
    return res.status(500).json(errorResponse(publicMessage(e)));
  }
}
