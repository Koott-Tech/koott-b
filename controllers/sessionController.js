const { supabaseAdmin } = require('../config/supabase');
const { soldPlans, asOrdered } = require('../utils/orderedPlan');
const logger = require('../utils/logger');
const { publicMessage, fail } = require('../utils/envelope');
const { privateNotesOf } = require('../utils/privateNotes');
const completion = require('../services/sessionCompletion');
const { recordSlotBooking } = require('../utils/slotEvents');
const { keptMark } = require('../utils/calendarSyncToken');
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
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { pageOf, pagedRows } = require('../utils/listPaging');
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
        endTime: addMinutesToTime(scheduled_time, getMeetEventDurationMinutes()),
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
      console.error('Create session error:', createError.code || createError.message);
      
      // Check if it's a unique constraint violation (double booking)
      if (createError.code === '23505' || 
          createError.message?.includes('unique') || 
          createError.message?.includes('duplicate')) {
        console.log('⚠️ Double booking detected - slot was just booked by another user');
        return res.status(409).json(
          Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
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
              ...keptMark(psychologistDetails.google_calendar_credentials),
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
          .order('id') // the same people for every page of the list
          .limit(100),
        supabaseAdmin
          .from('clients')
          .select('id, first_name, last_name, child_name')
          .or(anyWord(['first_name', 'last_name', 'child_name']))
          .order('id')
          .limit(300),
        supabaseAdmin
          .from('psychologists')
          .select('id, first_name, last_name')
          .or(anyWord(['first_name', 'last_name']))
          .order('id')
          .limit(300),
      ]);
      const failedLookup = [matchedUsersRes, matchedClientsRes, matchedPsychologistsRes].find((r) => r.error);
      if (failedLookup) throw failedLookup.error;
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
        const { data: emailClients, error: emailClientsError } = await supabaseAdmin
          .from('clients')
          .select('id')
          .in('user_id', matchedUserIds)
          .order('id')
          .limit(100);
        if (emailClientsError) throw emailClientsError;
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
    const pageColumns = `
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
      `;
    // scheduled_time as tiebreaker, so "All" matches Booked-style ordering; the id settles the rest.
    const screenOrder = !(sort && order) ? [] : [sort === 'created_at' ? adminBookingTimeCol : sort, ...(sort === 'scheduled_date' ? ['scheduled_time'] : [])]
      .map((column) => [column, order === 'asc' ? 'asc' : 'desc']);
    /** `sorted`: in the order of the screen; else by id alone, to read them all (utils/fetchAll.js). */
    const buildQuery = (columns, { sorted = false } = {}) => {
      let query = supabaseAdmin
        .from('sessions')
        .select(columns)
        .neq('session_type', 'free_assessment'); // Exclude free assessments
      if (!isCancelledTab) {
        query = query.neq('status', 'cancelled'); // Hide cancelled rows for non-cancelled tabs
      }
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

      if (sorted) screenOrder.forEach(([column, direction]) => { query = query.order(column, { ascending: direction === 'asc' }); });
      // The id settles ties, so that every page agrees on the order.
      return query.order('id');
    };

    // Excluded from SQL pagination: the "pending" tab (past-due is computed from wall-clock
    // in JS) and the scheduled_date sort (re-sorted in JS with a time tiebreaker).
    // An export with a search too: the search drops rows by name, and its pages must join up.
    const canUseDatabasePagination = !isPendingFilter && sort !== 'scheduled_date' && !(loweredSearchTerm && req.exportMemo);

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

    const byScheduledDate = (a, b) => {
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
    };

    /** The pending tab: past its time and not marked yet, latest first. */
    const pendingOnly = (rows) => rows
      .filter((s) => isPendingAdminSession(s, nowMs))
      .sort((a, b) => (getSessionScheduledAtMs(b) ?? Number.NEGATIVE_INFINITY) - (getSessionScheduledAtMs(a) ?? Number.NEGATIVE_INFINITY));

    // Those two need every matching session, and one request answers at most 1,000. Without a
    // search only what they sort by is read of all of them, and the full rows of the page after
    // that; a search also looks at names, so it reads the full rows.
    // An export asks for page after page: its first call keeps the list of ids (req.exportMemo,
    // utils/csvExport.js), so all is read once and no page moves.
    const memo = req.exportMemo || {};
    let matching = null;
    const wholeList = async () => {
      if (loweredSearchTerm && !memo.sessionIds) return fetchAll(() => buildQuery(pageColumns), { order: screenOrder });
      if (!memo.sessionIds) {
        const columns = [...new Set(['id', 'status', 'scheduled_date', 'scheduled_time', ...screenOrder.map(([column]) => column)])].join(', ');
        const light = await fetchAll(() => buildQuery(columns), { order: screenOrder });
        if (sort === 'scheduled_date') light.sort(byScheduledDate);
        memo.sessionIds = (isPendingFilter ? pendingOnly(light) : light).map((s) => s.id);
      }
      matching = memo.sessionIds.length;
      const ids = memo.sessionIds.slice(startIndex, endIndex);
      const rows = await fetchAllByIds(ids, (part) => supabaseAdmin.from('sessions').select(pageColumns).in('id', part).order('id'));
      const byId = new Map(rows.map((s) => [s.id, s]));
      return ids.map((id) => byId.get(id)).filter(Boolean);
    };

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
    const pageP = early(canUseDatabasePagination
      ? buildQuery(pageColumns, { sorted: true }).range(startIndex, endIndex - 1)
      : wholeList().then((data) => ({ data, error: null }), (failed) => ({ data: null, error: failed })));
    ({ count: sessionsCount, error: countError } = await late(countP));
    if (countError) throw countError; // never a total that is only this page's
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
      ? early(fetchAllByIds(pagePackageIds, (part) => supabaseAdmin
        .from('packages')
        .select('id, name, package_type, price, description, session_count')
        .in('id', part)
        .order('id')))
      : null;
    const pagePackageSessionsP = pagePackageIds.length > 0
      ? early(fetchAllByIds(pagePackageIds, (part) => supabaseAdmin
        .from('sessions')
        .select(`id, package_id, client_id, status, created_at, ${appendBookingTimeSelectFragment(adminBookingTimeCol)} source`)
        .in('package_id', part)
        .order('id'), { order: [[adminBookingTimeCol]] }))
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
              if (loweredSearchTerm) throw batchErr; // the search looks at emails: without them it would drop sessions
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
        const packages = await late(pagePackagesP);

        if (packages) {
          const packagesMap = packages.reduce((acc, pkg) => {
            acc[pkg.id] = pkg;
            return acc;
          }, {});

          // Fetch ALL sessions per package to determine session numbers and completed counts
          const allPackageSessions = await late(pagePackageSessionsP);

          const completedCountsByClientPackage = {};
          const sessionNumberMap = {};
          if (allPackageSessions) {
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

          const sold = await soldPlans(sessions, packages);
          sessions.forEach(session => {
            if (session.package_id && packagesMap[session.package_id]) {
              const pkg = { ...(sold.get(session.id) || packagesMap[session.package_id]) };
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
      if (loweredSearchTerm) throw emailAttachError;
      console.warn('[getAllSessions] email reattach non-blocking error:', emailAttachError?.message || emailAttachError);
    }

    let allSessions = [...(sessions || []), ...assessmentSessions]
      .sort((a, b) => {
        if (sort === 'scheduled_date') return byScheduledDate(a, b);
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
    if (loweredSearchTerm && matching === null) {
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
      visibleSessions = pendingOnly(visibleSessions);
    }

    if (!canUseDatabasePagination && matching === null) memo.sessionIds = visibleSessions.map((s) => s.id);

    const totalSessions = canUseDatabasePagination
      ? (sessionsCount || visibleSessions.length)
      : (matching ?? visibleSessions.length);
    const paginatedSessions = canUseDatabasePagination || matching !== null
      ? visibleSessions
      : visibleSessions.slice(startIndex, endIndex);

    // Commission rows and transferred-from names need only the visible page: sent together.
    const commPageIds = paginatedSessions
      .filter((s) => s.session_type !== 'assessment' && s.type !== 'assessment')
      .map((s) => s.id)
      .filter(Boolean);
    const commRowsP = commPageIds.length
      ? early(fetchAllByIds(commPageIds, (part) => supabaseAdmin
        .from('commission_history')
        .select('id, session_id, psychologist_id, payment_status, session_amount, commission_amount')
        .in('session_id', part)
        .order('id')))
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
        const commRows = await late(commRowsP);
        if (commRows?.length) {
          // Not an unpaid row that is still another therapist's (services/financeMoney.js).
          const { rowCounts, koottShare, waitingRows } = require('../services/financeMoney');
          const counting = new Map(paginatedSessions.flatMap((s) => commRows.filter((r) => s?.id === r.session_id && rowCounts(s, r)).slice(0, 1).map((r) => [s.id, r])));
          const waiting = await waitingRows(paginatedSessions.filter((s) => counting.has(s?.id)), counting);
          for (const s of paginatedSessions) {
            const c = counting.get(s?.id);
            if (c) {
              // What Koott keeps, as in finance's list; null when the row does not say, never 0.
              const koott = waiting.has(s.id) ? null : koottShare(c); // no rate is entered: not known
              s.commission_amount = koott;
              s.company_revenue = koott;
              s.net_company_revenue = koott;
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
    await require('../utils/attachSessionMinutes').attachSessionMinutes(paginatedSessions);
    await require('../utils/bookedBy').attachBookedBy(paginatedSessions);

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
    const list = (opts) => {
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
        `, opts)
        .eq('client_id', clientId);

      if (status) {
        query = query.eq('status', status);
      }
      return query.order('scheduled_date', { ascending: false }).order('id');
    };
    const { data: sessions, error, count } = await pagedRows(list, pageOf(req.query));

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
          total: count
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
    const list = (opts) => {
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
        `, opts)
        .eq('psychologist_id', psychologistId);

      if (status) {
        query = query.eq('status', status);
      }
      return query.order('scheduled_date', { ascending: false }).order('id');
    };
    const { data: sessions, error, count } = await pagedRows(list, pageOf(req.query));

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
          total: count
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

/** What the admin's completion form is filled with (story 5.2): the client's details as every form gets them, and whether private notes are stored. Never the notes. */
function forTheAdminForm(session) {
  const out = { ...session, has_private_notes: Boolean(privateNotesOf(session)) };
  const client = Array.isArray(session.client) ? session.client[0] : session.client;
  if (client) {
    const { gender: _gender, ...rest } = client;
    out.client = { ...rest, ...completion.clientDetailsOf(client) };
  }
  return out;
}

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
          ${completion.DETAIL_COLUMNS},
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
            ${completion.DETAIL_COLUMNS},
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
        ...forTheAdminForm(assessSession),
        session_type: 'assessment',
        type: 'assessment',
        booking_created_at: assessSession.created_at || null,
      };
      await require('../utils/attachSessionMinutes').attachSessionMinutes(normalized);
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
        
        if (session.package) session.package = { ...((await soldPlans([session], [{ ...session.package, id: session.package_id }])).get(session.id)) };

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
    await require('../utils/attachSessionMinutes').attachSessionMinutes(session);
    await require('../utils/bookedBy').attachBookedBy(session);
    // What Book next would make the next one, which is not always as long as this one.
    session.next_session_minutes = await require('../services/packageService').nextMinutesFor(session);

    res.json(
      successResponse({ session: forTheAdminForm(session) })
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

    const { saveSession, refuseChange } = require('../utils/bookingGuard');
    const saved = await saveSession(session, { ...updateData, updated_at: new Date().toISOString() });
    if (!saved.ok) return refuseChange(res, saved);

    const { data: updatedSession, error } = await supabaseAdmin
      .from('sessions')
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
      .eq('id', sessionId)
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
    if (!(String(new_date).slice(0, 10) >= require('../utils/istDate').todayIst())) {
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

    // Take the new time (at the session's booked length, break included) or refuse, in one step
    // with the database (utils/bookingGuard.js), before anyone is told.
    const { minutesOf, moveSession, refuseChange } = require('../utils/bookingGuard');
    let moved;
    try {
      moved = await moveSession(session, {
        scheduled_date: formatDate(new_date),
        scheduled_time: formatTime(new_time),
        status: 'rescheduled',
        reminder_sent: false, // Reset reminder flag when rescheduled
        updated_at: new Date().toISOString()
      });
    } catch (moveError) {
      console.error('Reschedule slot conflict lookup failed:', moveError.message);
      return res.status(500).json(
        errorResponse('Could not verify slot availability. Please try again.')
      );
    }
    if (!moved.ok) return refuseChange(res, moved, { taken: 'This time slot is already booked' });
    const updatedSession = moved.row;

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
    
    const sessionRescheduleNotifyMinutes = await minutesOf(session);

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
          const whatsapp = require('../utils/whatsapp');
          const clientPhone = clientDetails.phone_number || null;
          if (clientPhone) {
            const meetLink = session.google_meet_link || session.google_meet_join_url || null;
            const clientResult = await whatsapp.sendBookingConfirmation(clientPhone, { event: { session: session.id, therapist: session.psychologist_id, change: true, from: session.updated_at },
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
    const sessions = await fetchAll(() => {
      const query = supabaseAdmin
        .from('sessions')
        .select('id, status, scheduled_date, price')
        .order('id');
      return start_date && end_date
        ? query.gte('scheduled_date', start_date).lte('scheduled_date', end_date)
        : query;
    });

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
    const list = (opts) => {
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
        `, opts);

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
      return supabaseQuery.order('scheduled_date', { ascending: false }).order('id');
    };
    const { data: sessions, error, count } = await pagedRows(list, pageOf(req.query));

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
          total: searchQuery ? filteredSessions.length : count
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
      console.error('Create session error:', sessionError.code || sessionError.message);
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
      .select('id, status, client_id, psychologist_id, scheduled_date, scheduled_time, package_id, session_type, duration_minutes, emergency_contact, google_calendar_event_id')
      .eq('id', sessionId)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // Allow deletion of all sessions including completed ones (admin can delete any session)
    // Refused while a refund request of it is open, or its money went back: its place in the
    // package and the refund stay with it. A purchase that names it as its first session gets another.
    const { removeSession, refuseChange } = require('../utils/bookingGuard');
    let removed;
    try {
      removed = await removeSession(session, { was: {} });
    } catch (deleteError) {
      console.error('Delete session error:', deleteError);
      if (deleteError.code === '23503') {
        return res.status(400).json(
          errorResponse('Cannot delete session: it is still linked to a package. Unlink it first or try again.')
        );
      }
      return res.status(500).json(errorResponse('Failed to delete session'));
    }
    if (!removed.ok) return refuseChange(res, removed);

    res.json(
      successResponse(null, 'Session deleted successfully')
    );
    require('../utils/calendarEntry').removeEntryOf(session); // after the answer; never throws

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
      // Move it if the new time is still free (utils/bookingGuard.js)
      const { formatDate, formatTime } = require('../utils/helpers');
      let moved;
      try {
        moved = await require('../utils/bookingGuard').moveSession(session, {
          scheduled_date: formatDate(newDate),
          scheduled_time: formatTime(newTime),
          status: 'rescheduled',
          reschedule_count: (session.reschedule_count || 0) + 1,
          reminder_sent: false, // Reset reminder flag when rescheduled
          updated_at: new Date().toISOString()
        });
      } catch (updateError) {
        console.error('Error updating session:', updateError);
        return res.status(500).json(
          errorResponse('Failed to reschedule session')
        );
      }
      if (!moved.ok) return require('../utils/bookingGuard').refuseChange(res, moved, { taken: 'Selected time slot is no longer available' });
      const updatedSession = moved.row;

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

      // Read is what marks a request as handled: the table has no status or is_approved
      const { error: markError } = await supabaseAdmin
        .from('notifications')
        .update({ is_read: true })
        .eq('id', notificationId);
      if (markError) console.error('Reschedule request not marked as handled:', notificationId, markError.code || markError.message);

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

      // Read is what marks a request as handled: the table has no status or is_approved
      const { error: markError } = await supabaseAdmin
        .from('notifications')
        .update({ is_read: true })
        .eq('id', notificationId);
      if (markError) console.error('Reschedule request not marked as handled:', notificationId, markError.code || markError.message);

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
    const body = req.body || {};
    const { summary, report, summary_notes } = body;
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

    const { day, unchanged, refused } = completion.readCompletion(body);
    if (refused) return fail(res, 400, refused.message, refused);

    // What an admin leaves empty stays as it is stored (services/sessionCompletion.js).
    const { refuseChange } = require('../utils/bookingGuard');
    const { priceOnReturn, logReturn } = require('../utils/priceBack');
    const { client: _client, ...plain } = session;
    const done = await completion.saveCompletion(plain, body, {
      day,
      unchanged,
      by: 'admin',
      priceOnReturn: isAdmin ? priceOnReturn : undefined,
      reread: async () => {
        const { data, error } = await supabaseAdmin.from('sessions').select('*').eq('id', sessionId).maybeSingle();
        if (error) throw error;
        return data;
      },
    });
    if (done.already) return fail(res, 400, 'Session is already completed', 'ALREADY_COMPLETED');
    if (done.gone) return res.status(404).json(errorResponse('Session not found or you do not have permission to complete this session'));
    if (!done.ok) return refuseChange(res, done);
    const { priceBack } = done;
    if (priceBack) await logReturn(req, done.before, { status: 'completed', ...priceBack.patch }, priceBack, 'complete');
    const detailsKept = await completion.saveClientDetails(session.client_id, body, unchanged);
    const { data: updatedSession, error: updateError } = await supabaseAdmin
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
          user:users(email)
        )
      `)
      .eq('id', sessionId)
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
          console.warn('⚠️ Failed to update free_assessments status:', assessmentUpdateError.code || assessmentUpdateError.message);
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
        const whatsapp = require('../utils/whatsapp');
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
          const result = await whatsapp.sendSessionFollowUp(clientPhone, { event: { session: sessionId },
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
      via: 'complete', undoable: true, ...undo, ...(priceBack?.answer.restored ? { price_back: priceBack.patch.price } : {}),
    })]);

    const completedBy = isAdmin ? 'admin' : 'psychologist';
    console.log(`✅ Session ${sessionId} completed by ${completedBy} ${userId}${isFreeAssessment ? ' (free assessment)' : ''}`);
    
    res.json(
      successResponse({ ...updatedSession, details_kept: detailsKept, ...(priceBack ? { price_back: priceBack.answer } : {}) }, 'Session completed successfully')
    );
    require('../services/therapistSheets').writeSoon(sessionId);

  } catch (error) {
    // The code alone: Postgres quotes the row, and with it the answers.
    logger.error({ event: 'sessions.completion-failed', session_id: req.params.sessionId, code: error?.code || error?.name }, 'A session could not be completed');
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
const markSessionAsNoShow = async (req, res, _next, again = 0) => {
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
    const { changeSession, refuseChange } = require('../utils/bookingGuard');
    // Staff set a cancelled one to a no-show: the price it had, or why not (story 5.8, criterion 15).
    const { priceOnReturn, logReturn } = require('../utils/priceBack');
    const { client: _client, psychologist: _psychologist, ...plain } = session;
    const priceBack = userRole === 'psychologist' ? null : await priceOnReturn(plain, noShowPatch);
    const marked = await changeSession(session, { ...noShowPatch, ...priceBack?.patch }, priceBack ? { was: { status: session.status, ...priceBack.was } } : undefined);
    // Somebody saved in between: it is read and worked out again.
    if (!marked.ok && marked.reason === 'session_changed' && priceBack?.answer?.restored && again < 5) return markSessionAsNoShow(req, res, null, again + 1);
    if (!marked.ok) return refuseChange(res, marked);
    if (priceBack) await logReturn(req, session, { status: 'no_show', ...priceBack.patch }, priceBack, 'no-show');
    const { data: updatedSession, error: updateError } = await supabaseAdmin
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
      ...(priceBack?.patch.price ? { price_back: priceBack.patch.price } : {}), // undone, it goes too
    })]);

    if (priceBack?.answer) updatedSession.price_back = priceBack.answer;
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
    const allNotifications = await fetchAll(() => supabaseAdmin
      .from('notifications')
      .select('*')
      .or('type.eq.warning,type.eq.info')
      .eq('related_type', 'session')
      .order('id'), { order: [['created_at', 'desc']] });

    // Filter for reschedule-related notifications
    let rescheduleNotifications = allNotifications.filter(notif => 
      (notif.message?.toLowerCase().includes('reschedule') || 
       notif.title?.toLowerCase().includes('reschedule'))
    );

    // Get sessions for these notifications and filter by psychologist_id
    const enrichedRequests = [];
    const sessions = await fetchAllByIds(rescheduleNotifications.map((n) => n.related_id), (part) => supabaseAdmin
      .from('sessions')
      .select('*, client:clients(*), psychologist:psychologists!sessions_psychologist_id_fkey(*)')
      .in('id', part)
      .eq('psychologist_id', psychologistId) // Only sessions for this psychologist
      .order('id'));
    const sessionById = new Map(sessions.map((s) => [s.id, s]));

    for (const notification of rescheduleNotifications) {
      const session = sessionById.get(notification.related_id);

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
  const { startsInPast } = require('../utils/pastStart');
  const { emergencyContactFor } = require('../utils/emergencyContact');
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
        id, status, psychologist_id, client_id, session_type, package_id, therapist_commission, updated_at,
        scheduled_date, scheduled_time, original_scheduled_date, duration_minutes,
        google_calendar_event_id, google_meet_link, google_meet_join_url,
        google_meet_start_url, google_calendar_link, notified_at, emergency_contact, booked_by${hasOrigPsychCol ? ', original_psychologist_id' : ''},
        client:clients(id, first_name, last_name, child_name, phone_number, emergency_contact, user:users(email)),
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

    // ── 3b. The whole move is one write in the database (utils/bookingGuard.js), before any
    //        calendar changes: the new therapist must be free then (overlap + 10-min break), the
    //        session must still be as it was read, and one whose money went back stays put.
    const typedMinutes = parseInt(req.body.new_duration, 10);
    const { minutesOf, saveSession, refuseChange } = require('../utils/bookingGuard');
    const newTherapist = String(new_psychologist_id) !== String(session.psychologist_id);
    const patch = {
      psychologist_id: new_psychologist_id,
      scheduled_date: formatDate(finalDate),
      scheduled_time: formatTime(finalTime),
      ...(typedMinutes > 0 ? { duration_minutes: typedMinutes } : {}),
      updated_at: new Date().toISOString(),
    };
    // The amount set by hand was for the last therapist; the new one gets their own rate.
    if (newTherapist && Number(session.therapist_commission)) patch.therapist_commission = null;
    // Preserve the ORIGINAL (pre-transfer) therapist so View Details can show
    // "Transferred From Dr. X To Dr. Y" — never overwrite once already set.
    if (hasOrigPsychCol && !session.original_psychologist_id) patch.original_psychologist_id = session.psychologist_id;
    // A transfer that also moves the slot is a reschedule — and
    // adminController.updateSession, so the admin list doesn't keep showing "booked".
    if (
      (new_date || new_time) &&
      (patch.scheduled_date !== session.scheduled_date ||
        patch.scheduled_time.slice(0, 5) !== String(session.scheduled_time || '').slice(0, 5)) &&
      !['completed', 'cancelled', 'canceled', 'refund_request', 'refunded', 'no_show', 'noshow'].includes(String(session.status || '').toLowerCase())
    ) {
      patch.status = 'rescheduled';
      patch.reminder_sent = false;
    }
    const firstDate = require('../utils/originalDate').originalDateOf(session, patch.scheduled_date, patch.status || session.status);
    if (firstDate) patch.original_scheduled_date = firstDate;
    // Mark as paid may settle it at this very moment (utils/settledSession.js).
    const move = newTherapist ? await prepareMove(session, new_psychologist_id) : null;
    if (move?.paid) return refusePaidOut(res, move.paid);
    if (move) patch.updated_at = move.stamp;
    const moved = await saveSession(session, patch, { was: { status: session.status, ...(move ? move.was : {}) } });
    if (!moved.ok) {
      const at = (moved.conflicts || []).map((c) => String(c.start != null
        ? `${String(Math.floor(c.start / 60)).padStart(2, '0')}:${String(c.start % 60).padStart(2, '0')}` : '')).join(', ');
      return refuseChange(res, moved, { taken: `The new therapist is not free then — it overlaps another booking at ${at} IST. Pick another time.` });
    }
    if (move) await move.finish();

    // ── 4. Create new GMeet / calendar event under new therapist ─────────────
    let newMeetData = { meetLink: null, eventId: null, calendarLink: null };
    let newUserAuth = null;
    // Cancelled, and still so: no new meeting and no messages, as with the staff edit (story 5.5).
    // A start before now is a record that is put right: nobody is told either (story 5.3).
    const past = startsInPast(patch);
    const off = past || ['cancelled', 'canceled', 'refund_request', 'refunded'].includes(String(session.status || '').toLowerCase());
    try {
      const client = Array.isArray(session.client) ? session.client[0] : session.client;
      const clientName = getClientDisplayName(client, 'Client');
      const newPsychName = getPsychologistDisplayName(newPsych);
      const clientEmail = Array.isArray(client?.user) ? client.user[0]?.email : client?.user?.email;

      // Resolve duration
      const durationMinutes = await minutesOf({ ...session, ...patch });

      const meetSessionData = {
        summary: buildKoottSessionTitle({ clientName, psychologistName: newPsychName }),
        description: buildKoottSessionDescription({ clientName, psychologistName: newPsychName, clientPhone: client?.phone_number, emergencyContact: emergencyContactFor(session, client) }),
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

      const meetResult = off ? null : await meetLinkService.generateSessionMeetLink(meetSessionData, newUserAuth);
      if (meetResult?.eventId) {
        newMeetData.eventId = meetResult.eventId;
        newMeetData.calendarLink = meetResult.eventLink || meetResult.calendarLink || null;
      }
      if (meetResult?.meetLink && !meetResult.meetLink.includes('meet.google.com/new')) {
        newMeetData.meetLink = meetResult.meetLink;
        console.log('✅ [transferSession] New Meet link created:', meetResult.method);
      } else if (!off) {
        console.warn('[transferSession] Meet link fallback or OAuth required');
      }
    } catch (meetErr) {
      console.error('❌ [transferSession] Meet link creation failed (non-fatal):', meetErr.message || meetErr);
    }

    // ── 5. The new meeting, only while the session is still as it was moved above ─
    const updates = {
      google_calendar_event_id: newMeetData.eventId || null,
      google_meet_link: newMeetData.meetLink || null,
      google_meet_join_url: newMeetData.meetLink || null,
      google_meet_start_url: newMeetData.meetLink || null,
      google_calendar_link: newMeetData.calendarLink || null,
      ...(past ? { reminder_sent: true, notified_at: session.notified_at || new Date().toISOString() } : {}),
    };
    const status = patch.status || session.status;
    const saving = supabaseAdmin.from('sessions').update(updates).eq('id', sessionId)
      .eq('psychologist_id', new_psychologist_id).eq('scheduled_date', patch.scheduled_date).eq('scheduled_time', patch.scheduled_time);
    const { data: updatedSession, error: updateErr } = await (status == null ? saving.is('status', null) : saving.eq('status', status))
      .select('*')
      .maybeSingle();
    if (!updatedSession) {
      // Refused: the new meeting goes. (Cancelled or moved while it was being made.)
      if (newMeetData.eventId) {
        await Promise.resolve(meetLinkService.deleteCalendarEvent(newMeetData.eventId, newUserAuth))
          .catch((e) => console.warn('[transferSession] new calendar event not removed (non-fatal):', e.message || e));
      }
      if (!updateErr) return refuseChanged(res);
      console.error('❌ [transferSession] Update failed:', updateErr.message);
      return res.status(500).json(errorResponse(publicMessage(updateErr)));
    }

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
          const delResult = await meetLinkService.deleteCalendarEvent(eid, oldUserAuth, { quiet: past });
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
    if (!off) (async () => {
      try {
        const emailService = require('../utils/emailService');
        const whatsapp = require('../utils/whatsapp');
        
        const client = Array.isArray(session.client) ? session.client[0] : session.client;
        const clientEmail = client?.user && (Array.isArray(client.user) ? client.user[0]?.email : client.user.email);
        const clientName = getClientDisplayName(client, 'Client');
        const psychologistName = getPsychologistDisplayName(newPsych);
        const meetLink = newMeetData.meetLink;

        // Fetch payment info for email receipt/pricing details
        const { data: paymentRows } = await supabaseAdmin
          .from('payments')
          .select('amount, package_id, notes, razorpay_params')
          .eq('session_id', sessionId)
          .order('created_at', { ascending: true });

        const paymentRow = (paymentRows || []).find((p) => !require('../utils/refunds').isNoShowFee(p));

        let packageInfo = null;
        if (paymentRow?.package_id) {
          const { data: now } = await supabaseAdmin.from('packages').select('package_type, session_count').eq('id', paymentRow.package_id).single();
          const pkg = asOrdered(now, paymentRow);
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
          const res = await whatsapp.sendBookingConfirmation(client.phone_number, { event: { session: session.id, therapist: newPsych.id, change: true, from: session.updated_at },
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
          const res = await whatsapp.sendSessionNotificationPsychologist(newPsych.phone, { event: { session: session.id, therapist: newPsych.id, change: true, from: session.updated_at },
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
  getSessionStats,
  searchSessions,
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

    // A session of a package: its refund follows PACKAGE_SESSION_REFUND (story 5.8, utils/packageRefunds).
    const { packageOf, ruleFor, cancelPackageSession } = require('../utils/packageRefunds');
    const { sessionStart } = require('../utils/sessionCancel');
    const { data: whole, error: wholeErr } = await supabaseAdmin.from('sessions').select('*').eq('id', sessionId).maybeSingle();
    if (wholeErr || !whole) return res.status(wholeErr ? 500 : 404).json(errorResponse(wholeErr ? publicMessage(wholeErr) : 'Session not found'));
    const pkg = await packageOf(whole);
    const { personOf } = require('../utils/staffRoles');
    const refundDetails = { source: 'staff', requestedBy: personOf(req.user), reason: req.body?.reason || 'Cancelled by staff with Cancel & refund' };

    // Cancelled now; it becomes "refunded" only when the money really goes back — Operations
    // gets a refund request (header icon → Refund → Razorpay). This used to mark the session
    // "refunded" without any money moving.
    let pack = null;
    if (pkg) {
      const start = sessionStart(whole);
      pack = await cancelPackageSession({
        session: whole, pkg, status: 'cancelled', rule: ruleFor(start ? (start.getTime() - Date.now()) / 3600000 : 0), ...refundDetails,
      });
      if (!pack.ok) return res.status(pack.reason === 'refunded' ? 409 : 404).json(errorResponse(pack.reason === 'refunded' ? 'This was already refunded.' : 'Session not found'));
    } else {
      if (whole.status === 'refunded') return res.status(409).json(errorResponse('This was already refunded.'));
      const { changeSession, refuseChange } = require('../utils/bookingGuard');
      const off = await changeSession(whole, { status: 'cancelled', updated_at: new Date().toISOString() });
      if (!off.ok) return refuseChange(res, off);
    }
    // Not undoable: emails go out and a refund request is raised (typed confirm instead, S2.6).
    await logChanges(req, res, 'session', sessionId, [change('status', session.status, 'cancelled', { via: 'cancel-refund' })]);
    const refundRequest = pkg ? pack.request : await require('../utils/refunds').createRefundRequest({ sessionId, ...refundDetails });
    // `share`: the equal part goes back at once, and stays a request for staff if Razorpay refuses.
    let sent = null;
    let unknown = false;
    if (pack?.rule === 'share' && pack.created && refundRequest.razorpay_payment_id && Number(refundRequest.amount_suggested) > 0) {
      try {
        const out = await require('./refundsController').executeRefund(refundRequest, {
          amount: refundRequest.amount_suggested, note: 'Automatic: cancelled by staff 24 h or more before the session',
        });
        if (out.ok) sent = out.refund;
        unknown = Boolean(out.unknown);
      } catch (e) {
        console.warn('[cancelRefundSession] automatic refund failed, left for Operations:', e.message);
      }
    }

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
          if (!each.failed()) console.log(`✅ [cancelRefundSession] Cancellation email sent to the client of session ${sessionId}`);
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
          if (!each.failed()) console.log(`✅ [cancelRefundSession] Cancellation email sent to the therapist of session ${sessionId}`);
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
      message: sent ? `Session cancelled. ₹${Number(sent.amount).toLocaleString('en-IN')} is refunded.`
        : unknown ? 'Session cancelled. Razorpay has not said yet whether the refund went through: it is checked by itself every few minutes (Refunds shows it).'
        : pack?.rule === 'give_back' ? 'Session cancelled. It is back in the package and can be booked again.'
        : refundRequest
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

    // 1. Session → on_hold; clear the calendar/meet fields but keep the row so it stays
    //    reschedulable. Not one whose money went back (utils/bookingGuard.js).
    const { changeSession, refuseChange } = require('../utils/bookingGuard');
    const held = await changeSession(session, {
      status: 'on_hold',
      locally_modified: true,
      google_calendar_event_id: null,
      google_meet_link: null,
      google_meet_join_url: null,
      google_meet_start_url: null,
      google_calendar_link: null,
      reminder_sent: false,
      updated_at: new Date().toISOString(),
    });
    if (!held.ok) return refuseChange(res, held);

    // 2. Remove the calendar event(s) from the therapist's calendar so the slot reopens.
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
