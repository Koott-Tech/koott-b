const { supabaseAdmin } = require('../config/supabase');
const { publicMessage, fail } = require('../utils/envelope');
const logger = require('../utils/logger');
const { A: AUDIT } = require('../utils/auditActions');
const { logClinicalRead } = require('../utils/clinicalReadAudit');
const { privateNotesOf, splitSessionNotes, privatePartOfSessionNotes, composeSessionNotes } = require('../utils/privateNotes');
const notesUnlock = require('../utils/notesUnlock');
const { istNow } = require('../utils/istDate');
const { loadSessionMoney } = require('../services/financeMoney');
const { getClientDisplayName } = require('../utils/sessionTitleFormatter');
const { 
  successResponse, 
  errorResponse,
  formatDate,
  formatTime,
  withoutSecrets
} = require('../utils/helpers');
const { getSessionBookingCreatedAtIso } = require('../utils/sessionBookingCreatedAt');
const assessmentSessionService = require('../services/assessmentSessionService');
const {
  getRecurringBlocksForPsychologist,
  filterSlotsByRecurringBlocks,
  getDayName
} = require('../utils/recurringBlocksHelper');
const timeBlockingService = require('../utils/timeBlockingService');
const { syncFutureAvailabilityForRecurringBlockDay } = require('../utils/defaultAvailabilityService');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { saysInOrder } = require('../utils/linearText');

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * Convert 12-hour time to 24-hour format for comparison
 * Handles both "5:00 PM" and "17:00" formats
 */
function convertSlotTimeTo24Hour(timeStr) {
  if (!timeStr) return null;
  
  const time = typeof timeStr === 'string' ? timeStr.trim() : String(timeStr).trim();
  
  // If already in 24-hour format (no AM/PM), extract HH:MM
  if (!time.includes('AM') && !time.includes('PM')) {
    // Extract first 5 characters (HH:MM) if longer string
    const match = time.match(/(\d{1,2}):(\d{2})/);
    if (match) {
      const hours = parseInt(match[1]);
      const minutes = match[2];
      return `${String(hours).padStart(2, '0')}:${minutes}`;
    }
    return time.substring(0, 5);
  }
  
  // Parse 12-hour format (e.g., "5:00 PM" or "5:00PM")
  const match = time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return null;
  
  let hour24 = parseInt(match[1]);
  const minutes = match[2];
  const period = match[3].toUpperCase();
  
  if (period === 'PM' && hour24 !== 12) {
    hour24 += 12;
  } else if (period === 'AM' && hour24 === 12) {
    hour24 = 0;
  }
  
  return `${String(hour24).padStart(2, '0')}:${minutes}`;
}

/**
 * The columns the therapist's own profile answer carries (story 11.1, requirement 5; SB-15):
 * every column but password_hash, private_note_password_hash and google_calendar_credentials.
 * A listed column that some database lacks makes PostgREST refuse the query (42703); the read
 * then falls back to select('*') with the secrets removed here, as middleware/auth.js does.
 * /api/psychologists also strips secret keys from every answer (server.js).
 */
const PROFILE_COLUMNS = [
  'id', 'user_id', 'first_name', 'last_name', 'email', 'phone', 'google_id', 'designation', 'description',
  'experience_years', 'area_of_expertise', 'specialist_category', 'profile_picture_url', 'cover_image_url',
  'display_order', 'is_active', 'individual_session_price', 'better_parent_pricing', 'child_specialist_pricing',
  'psychiatrist_15min_price', 'psychiatrist_30min_price', 'ug_college', 'pg_college', 'mphil_college', 'phd_college',
  'created_at', 'updated_at', 'card_intro', 'working_hours', 'therapist_group_id', 'languages', 'therapy_methods',
  'session_modes', 'employment_type', 'registration_number', 'intro_video_url', 'intro_video_thumb', 'approaches',
  'profile_videos', 'profile_media', 'office_address', 'office_maps_url', 'slug', 'seo_title', 'seo_description',
].join(', ');
const isUnknownColumn = (error) =>
  !!error && (error.code === '42703' || saysInOrder(error.message, 'column ', ' does not exist'));

async function readOwnProfile(psychologistId) {
  const read = (cols) => supabaseAdmin.from('psychologists').select(cols).eq('id', psychologistId).single();
  const named = await read(PROFILE_COLUMNS);
  if (!isUnknownColumn(named.error)) return named;
  const all = await read('*');
  return { ...all, data: all.data ? withoutSecrets(all.data) : all.data };
}

// Get psychologist profile
const getProfile = async (req, res) => {
  try {
    const psychologistId = req.user.id;

    // Check if psychologist profile exists in psychologists table
    try {
      const { data: psychologist, error } = await readOwnProfile(psychologistId);

      if (error) {
        // If psychologist profile doesn't exist, return a default profile
        if (error.code === 'PGRST116' || error.message.includes('No rows returned')) {
          console.log('Psychologist profile not found, returning default profile');
          return res.json(
            successResponse({
              id: psychologistId,
              email: req.user.email || 'pending@example.com',
              first_name: 'Pending',
              last_name: 'Profile',
              ug_college: 'Pending',
              pg_college: 'Pending',
              phd_college: null,
              area_of_expertise: [],
              description: 'Profile setup pending',
              experience_years: 0,
              cover_image_url: null,
              phone: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
          );
        }
        
        // If there's a database relationship error, return default profile
        if (error.code === 'PGRST200' || error.message.includes('relationship') || error.message.includes('schema cache')) {
          console.log('Database relationships not fully established, returning default psychologist profile');
          return res.json(
            successResponse({
              id: psychologistId,
              email: req.user.email || 'pending@example.com',
              first_name: 'Pending',
              last_name: 'Profile',
              ug_college: 'Pending',
              pg_college: 'Pending',
              phd_college: null,
              area_of_expertise: [],
              description: 'Profile setup pending',
              experience_years: 0,
              cover_image_url: null,
              phone: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
          );
        }
        
        console.error('Get psychologist profile error:', error);
        return res.status(500).json(
          errorResponse('Failed to fetch psychologist profile')
        );
      }

      res.json(
        successResponse(psychologist)
      );

    } catch (dbError) {
      // If there's any database error, return default profile
      console.log('Database error in psychologist profile query, returning default profile:', dbError.message);
      return res.json(
        successResponse({
          id: psychologistId,
          email: req.user.email || 'pending@example.com',
          first_name: 'Pending',
          last_name: 'Profile',
          ug_college: 'Pending',
          pg_college: 'Pending',
          phd_college: null,
          area_of_expertise: [],
          description: 'Profile setup pending',
          experience_years: 0,
          cover_image_url: null,
          phone: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
      );
    }

  } catch (error) {
    console.error('Get psychologist profile error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching profile')
    );
  }
};

// Update psychologist profile
const updateProfile = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    
    // HIGH-RISK FIX: Mass assignment protection - explicit allowlist
    const allowedFields = [
      'first_name', 'last_name', 'phone', 'ug_college', 'pg_college', 'mphil_college', 'phd_college',
      'area_of_expertise', 'description', 'card_intro', 'experience_years', 'profile_picture_url',
      'personality_traits', 'display_order', 'faq_question_1', 'faq_answer_1',
      'faq_question_2', 'faq_answer_2', 'faq_question_3', 'faq_answer_3'
    ];
    const updateData = {};
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    });
    updateData.updated_at = new Date().toISOString();

    const { data: psychologist, error } = await supabaseAdmin
      .from('psychologists')
      .update(updateData)
      .eq('id', psychologistId)
      .select('*')
      .single();

    if (error) {
      console.error('Update psychologist profile error:', error);
      return res.status(500).json(
        errorResponse('Failed to update psychologist profile')
      );
    }

    res.json(
      successResponse(psychologist, 'Profile updated successfully')
    );

  } catch (error) {
    console.error('Update psychologist profile error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating profile')
    );
  }
};

// Get psychologist sessions
const getSessions = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { page = 1, limit = 10, status, date } = req.query;

    // Check if sessions table exists and has proper relationships
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    try {
      let query = supabaseAdmin
        .from('sessions')
        .select(`
          *,
          client:clients(
            id,
            first_name,
            last_name,
            phone_number,
            user:users(
              email
            )
          )
        `)
        .eq('psychologist_id', psychologistId);

      // Filter by status if provided
      if (status) {
        query = query.eq('status', status);
      }

      // Filter by date if provided
      if (date) {
        query = query.eq('scheduled_date', date);
      }

      // Add pagination and ordering
      const offset = (page - 1) * limit;
      query = query.range(offset, offset + limit - 1).order('scheduled_date', { ascending: false });

      const { data: sessions, error, count } = await query;

      const enrichedRegular = (sessions || []).map((s) => ({
        ...s,
        booking_created_at: getSessionBookingCreatedAtIso(s),
      }));

      // What each session pays, worked out as finance does, so the therapist sees what they will be
      // paid (couple plans, first sessions, newest rates). Started here, while package info loads;
      // on copies, because it marks the rows it is given.
      const moneyRows = enrichedRegular.map((s) => ({ ...s }));
      const moneyPromise = loadSessionMoney(moneyRows).then((money) => ({ money }), (error) => ({ error }));

      // Attach package info and session index (e.g. "2/3") for package sessions
      if (enrichedRegular.length > 0) {
        const packageIds = [...new Set(enrichedRegular.map(s => s.package_id).filter(Boolean))];
        if (packageIds.length > 0) {
          const [{ data: packages }, { data: allPackageSessions }] = await Promise.all([
            supabaseAdmin
              .from('packages')
              .select('id, package_type, session_count')
              .in('id', packageIds),
            supabaseAdmin
              .from('sessions')
              .select('id, client_id, package_id, scheduled_date')
              .eq('psychologist_id', psychologistId)
              .in('package_id', packageIds)
              .order('scheduled_date', { ascending: true, nullsFirst: false }),
          ]);
          const packagesMap = (packages || []).reduce((acc, p) => { acc[p.id] = p; return acc; }, {});

          const sessionToPackageInfo = {};
          if (allPackageSessions && allPackageSessions.length > 0) {
            const byKey = {};
            allPackageSessions.forEach(s => {
              const key = `${s.client_id}_${s.package_id}`;
              if (!byKey[key]) byKey[key] = [];
              byKey[key].push(s);
            });
            Object.values(byKey).forEach(arr => {
              const pkg = arr[0] && packagesMap[arr[0].package_id];
              const totalFromPackage = pkg?.session_count || 0;
              const totalSessions = totalFromPackage > 0 ? totalFromPackage : arr.length;
              arr.forEach((s, i) => {
                const p = packagesMap[s.package_id];
                sessionToPackageInfo[s.id] = {
                  package_type: p?.package_type || 'Package',
                  session_count: p?.session_count || totalSessions,
                  session_index: i + 1,
                  total_sessions: totalSessions
                };
              });
            });
          }
          enrichedRegular.forEach(s => {
            if (s.package_id && sessionToPackageInfo[s.id]) {
              const info = sessionToPackageInfo[s.id];
              s.package = {
                package_type: info.package_type,
                session_count: info.session_count,
                session_index: info.session_index,
                session_number: info.session_index,
                total_sessions: info.total_sessions
              };
            }
          });
        }
      }

      // Also fetch assessment sessions assigned to this psychologist OR unassigned pending sessions
      // Unassigned pending sessions (psychologist_id = null) can be scheduled by any psychologist
      let assessmentSessions = [];


      // ── Commission: attach doctor_wallet to each regular session ──────────
      const { money, error: moneyError } = await moneyPromise;
      if (moneyError) console.warn('[psychologist/sessions] commission calc error (non-fatal):', moneyError.message);
      else enrichedRegular.forEach((s, i) => {
        // Settled with the therapist it was with before: it pays this one nothing.
        s.doctor_wallet = money.countsFor(moneyRows[i], psychologistId) ? money.therapist(moneyRows[i]) : 0;
      });
      // ────────────────────────────────────────────────────────────────────────

      // Combine regular sessions and assessment sessions
      // Sort: pending sessions first (for scheduling), then by date
      const allSessions = [...enrichedRegular, ...assessmentSessions]
        .sort((a, b) => {
          // Pending sessions (null dates) come first
          if (!a.scheduled_date && b.scheduled_date) return -1;
          if (a.scheduled_date && !b.scheduled_date) return 1;
          if (!a.scheduled_date && !b.scheduled_date) {
            // Both pending — order by booking instant when available, else created_at
            const tb = getSessionBookingCreatedAtIso(b) || b.created_at;
            const ta = getSessionBookingCreatedAtIso(a) || a.created_at;
            return new Date(tb || 0) - new Date(ta || 0);
          }
          // Both have dates, sort by date descending
          return new Date(b.scheduled_date) - new Date(a.scheduled_date);
        });


      res.json(
        successResponse({
          sessions: allSessions,
          pagination: {
            page: parseInt(page),
            limit: parseInt(limit),
            total: (count || 0) + assessmentSessions.length
          }
        })
      );

    } catch (dbError) {
      // If there's any database error, return empty sessions
      console.log('Database error in sessions query, returning empty sessions for psychologist:', dbError.message);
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
    console.error('Get psychologist sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching sessions')
    );
  }
};

// Update session (for session notes, summary, etc.)
const updateSession = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { sessionId } = req.params;
    const updateData = req.body;

    // SECURITY FIX: Define allowed statuses to prevent invalid status values
    const ALLOWED_STATUSES = ['booked', 'rescheduled', 'completed', 'no_show', 'cancelled'];

    // Check if session exists and belongs to psychologist
    const { data: session } = await supabaseAdmin
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId)
      .single();

    if (!session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    // SECURITY FIX: Validate status if provided
    if (updateData.status !== undefined) {
      if (!ALLOWED_STATUSES.includes(updateData.status)) {
        return res.status(400).json(
          errorResponse(`Invalid session status. Allowed values: ${ALLOWED_STATUSES.join(', ')}`)
        );
      }

      // SECURITY FIX: Require session summary when marking as completed
      if (updateData.status === 'completed' && !updateData.session_summary) {
        return res.status(400).json(
          errorResponse('Session summary is required to mark session as completed')
        );
      }
    }

    // Only allow updating certain fields
    // An empty session_notes (a form opened without the unlock) leaves the stored notes as
    // they are (story 11.1, requirement 6).
    const sentNotes = typeof updateData.session_notes === 'string' && updateData.session_notes.trim()
      ? updateData.session_notes
      : undefined;
    const allowedUpdates = {
      session_notes: sentNotes,
      session_summary: updateData.session_summary,
      status: updateData.status
    };

    // Remove undefined values
    Object.keys(allowedUpdates).forEach(key =>
      allowedUpdates[key] === undefined && delete allowedUpdates[key]
    );

    // Stamp completion_date when marking completed (finance Doctors page filters by it).
    if (allowedUpdates.status === 'completed' && !session.completion_date) {
      allowedUpdates.completion_date = istNow();
    }

    const { data: updatedSession, error } = await supabaseAdmin
      .from('sessions')
      .update({
        ...allowedUpdates,
        updated_at: new Date().toISOString()
      })
      .eq('id', sessionId)
      .select('*')
      .single();

    if (error) {
      console.error('Update session error:', error);
      return res.status(500).json(
        errorResponse('Failed to update session')
      );
    }

    res.json(
      successResponse(updatedSession, 'Session updated successfully')
    );

  } catch (error) {
    console.error('Update session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating session')
    );
  }
};

// Get availability
const getAvailability = async (req, res) => {
  try {
    // SECURITY FIX: Always use authenticated psychologist's ID, ignore query parameters
    // This prevents IDOR vulnerability where psychologists could view other psychologists' availability
    const psychologistId = req.user.id;
    const { date, start_date, end_date, page = 1, limit = 10 } = req.query;

    // Check if availability table exists and has proper relationships
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    try {
      // First get total count for pagination
      let countQuery = supabaseAdmin
        .from('availability')
        .select('*', { count: 'exact', head: true })
        .eq('psychologist_id', psychologistId);

      if (date) {
        countQuery = countQuery.eq('date', date);
      } else if (start_date && end_date) {
        countQuery = countQuery.gte('date', start_date).lte('date', end_date);
      }

      // Build main query with pagination
      let query = supabaseAdmin
        .from('availability')
        .select('*')
        .eq('psychologist_id', psychologistId);

      if (date) {
        query = query.eq('date', date);
      } else if (start_date && end_date) {
        query = query.gte('date', start_date).lte('date', end_date);
      }

      // Order by date ascending
      query = query.order('date', { ascending: true });

      // Apply pagination
      const pageNum = parseInt(page) || 1;
      const limitNum = parseInt(limit) || 10;
      const offset = (pageNum - 1) * limitNum;
      query = query.range(offset, offset + limitNum - 1);

      // Booked sessions / assessment sessions (to filter out of availability)
      let bookedSessionsQuery = supabaseAdmin
        .from('sessions')
        .select('scheduled_date, scheduled_time')
        .eq('psychologist_id', psychologistId)
        .in('status', ['booked', 'rescheduled', 'confirmed']);
      let bookedAssessmentSessionsQuery = supabaseAdmin
        .from('assessment_sessions')
        .select('scheduled_date, scheduled_time')
        .eq('psychologist_id', psychologistId)
        .in('status', ['booked', 'reserved']);
      if (date) {
        bookedSessionsQuery = bookedSessionsQuery.eq('scheduled_date', date);
        bookedAssessmentSessionsQuery = bookedAssessmentSessionsQuery.eq('scheduled_date', date);
      } else if (start_date && end_date) {
        bookedSessionsQuery = bookedSessionsQuery.gte('scheduled_date', start_date).lte('scheduled_date', end_date);
        bookedAssessmentSessionsQuery = bookedAssessmentSessionsQuery.gte('scheduled_date', start_date).lte('scheduled_date', end_date);
      }

      // All five lookups at once (they were one after another: ~5 database round trips)
      const [countResult, mainResult, bookedResult, bookedAssessmentResult, recurringBlocks] = await Promise.all([
        countQuery, query, bookedSessionsQuery, bookedAssessmentSessionsQuery,
        getRecurringBlocksForPsychologist(psychologistId),
      ]);
      const { count } = countResult;
      const { data: availability, error } = mainResult;
      const { data: bookedSessions } = bookedResult;
      const { data: bookedAssessmentSessions } = bookedAssessmentResult;

      if (error) {
        // If there's a database relationship error, return empty availability
        if (error.code === 'PGRST200' || error.message.includes('relationship') || error.message.includes('schema cache')) {
          console.log('Database relationships not fully established, returning empty availability for psychologist');
          return res.json(
            successResponse({
              availability: [],
              pagination: {
                page: parseInt(page) || 1,
                limit: parseInt(limit) || 10,
                total: 0,
                totalPages: 0
              }
            })
          );
        }
        
        console.error('Get availability error:', error);
        return res.status(500).json(
          errorResponse('Failed to fetch availability')
        );
      }

      // Calculate pagination info
      const totalPages = count ? Math.ceil(count / limitNum) : 0;

      // Helper function to convert 24-hour time to 12-hour format for comparison
      const convertTo12Hour = (time24) => {
        if (!time24) return null;
        const timeStr = typeof time24 === 'string' ? time24 : String(time24);
        const timeOnly = timeStr.split(' ')[0]; // Remove timezone if present
        const [hours, minutes = '00'] = timeOnly.split(':');
        const hourNum = parseInt(hours, 10);
        if (isNaN(hourNum)) return null;
        
        const minuteStr = minutes.padStart(2, '0');
        if (hourNum === 0) return `12:${minuteStr} AM`;
        if (hourNum === 12) return `12:${minuteStr} PM`;
        if (hourNum > 12) return `${hourNum - 12}:${minuteStr} PM`;
        return `${hourNum}:${minuteStr} AM`;
      };

      // Create a map of booked times by date: { 'YYYY-MM-DD': Set(['9:00 PM', '21:00', ...]) }
      // Store both 12-hour and 24-hour formats for matching
      const bookedTimesByDate = new Map();
      [...(bookedSessions || []), ...(bookedAssessmentSessions || [])].forEach(session => {
        if (!session.scheduled_date || !session.scheduled_time) return;
        const dateKey = session.scheduled_date;
        const time24 = typeof session.scheduled_time === 'string' 
          ? session.scheduled_time.substring(0, 5) 
          : String(session.scheduled_time).substring(0, 5);
        const time12 = convertTo12Hour(session.scheduled_time);
        
        if (!bookedTimesByDate.has(dateKey)) {
          bookedTimesByDate.set(dateKey, new Set());
        }
        // Add both formats for matching
        bookedTimesByDate.get(dateKey).add(time24);
        if (time12) {
          bookedTimesByDate.get(dateKey).add(time12);
          // Also add variations like "9:00PM", "9:00 PM", "09:00 PM"
          bookedTimesByDate.get(dateKey).add(time12.replace(' ', ''));
          if (time12.includes(':')) {
            const [hour, rest] = time12.split(':');
            const paddedHour = hour.padStart(2, '0');
            bookedTimesByDate.get(dateKey).add(`${paddedHour}:${rest}`);
            bookedTimesByDate.get(dateKey).add(`${paddedHour}:${rest.replace(' ', '')}`);
          }
        }
      });

      // Recurring blocks (e.g. block every Sunday) were fetched above

      // Filter out booked slots from availability, then apply recurring blocks
      const filteredAvailability = (availability || []).map(dayAvailability => {
        const bookedTimes = bookedTimesByDate.get(dayAvailability.date) || new Set();
        let availableSlots = (dayAvailability.time_slots || []).filter(slot => {
          const slotStr = typeof slot === 'string' ? slot.trim() : String(slot).trim();
          if (!slotStr) return false;
          
          // Check if slot matches any booked time format
          const slotNormalized = slotStr.toLowerCase();
          const isBooked = Array.from(bookedTimes).some(bookedTime => {
            const bookedStr = String(bookedTime).trim();
            const bookedNormalized = bookedStr.toLowerCase();
            
            // Exact match
            if (slotNormalized === bookedNormalized) return true;
            
            // Match without spaces (e.g., "9:00PM" vs "9:00 PM")
            if (slotNormalized.replace(/\s+/g, '') === bookedNormalized.replace(/\s+/g, '')) return true;
            
            // Extract time components for both slot and booked time
            const slotTimeMatch = slotStr.match(/(\d{1,2}):(\d{2})/);
            const bookedTimeMatch = bookedStr.match(/(\d{1,2}):(\d{2})/);
            
            if (!slotTimeMatch || !bookedTimeMatch) return false;
            
            const slotHour = parseInt(slotTimeMatch[1], 10);
            const slotMin = slotTimeMatch[2];
            const bookedHour = parseInt(bookedTimeMatch[1], 10);
            const bookedMin = bookedTimeMatch[2];
            
            // Check AM/PM for both
            const slotPeriod = slotStr.match(/(AM|PM)/i)?.[1]?.toUpperCase();
            const bookedPeriod = bookedStr.match(/(AM|PM)/i)?.[1]?.toUpperCase();
            
            // Convert both to 24-hour format for accurate comparison
            let slotHour24 = slotHour;
            let bookedHour24 = bookedHour;
            
            // Convert slot to 24-hour
            if (slotPeriod === 'PM' && slotHour !== 12) {
              slotHour24 = slotHour + 12;
            } else if (slotPeriod === 'AM' && slotHour === 12) {
              slotHour24 = 0;
            }
            
            // Convert booked to 24-hour
            if (bookedPeriod === 'PM' && bookedHour !== 12) {
              bookedHour24 = bookedHour + 12;
            } else if (bookedPeriod === 'AM' && bookedHour === 12) {
              bookedHour24 = 0;
            }
            
            // If booked time is already in 24-hour format (no period), use it directly
            if (!bookedPeriod && bookedHour >= 0 && bookedHour <= 23) {
              bookedHour24 = bookedHour;
            }
            
            // Compare in 24-hour format
            if (slotHour24 === bookedHour24 && slotMin === bookedMin) {
              return true;
            }
            
            return false;
          });
          
          return !isBooked;
        });
        // Apply recurring blocks (e.g. block every Sunday) - only this psychologist affected
        availableSlots = filterSlotsByRecurringBlocks(availableSlots, dayAvailability.date, recurringBlocks);

        return {
          ...dayAvailability,
          time_slots: availableSlots
        };
      });

      // Get psychologist's Google Calendar credentials to check for blocked slots
      const { data: psychologist, error: psychError } = await supabaseAdmin
        .from('psychologists')
        .select('google_calendar_credentials')
        .eq('id', psychologistId)
        .single();

      if (psychError || !psychologist) {
        console.log('Psychologist not found or no Google Calendar credentials');
        const totalPages = count ? Math.ceil(count / limitNum) : 0;
        return res.json(
          successResponse({
            availability: filteredAvailability || [],
            pagination: {
              page: pageNum,
              limit: limitNum,
              total: count || 0,
              totalPages: totalPages
            }
          })
        );
      }

      // If Google Calendar is connected, check for blocked slots
      if (psychologist.google_calendar_credentials) {
        try {
          const googleCalendarService = require('../utils/googleCalendarService');
          
          // Determine date range for Google Calendar check
          let calendarStartDate, calendarEndDate;
          if (date) {
            calendarStartDate = new Date(date);
            calendarEndDate = new Date(date);
          } else if (start_date && end_date) {
            calendarStartDate = new Date(start_date);
            calendarEndDate = new Date(end_date);
          } else {
            // Default to current month if no date range specified
            const now = new Date();
            calendarStartDate = new Date(now.getFullYear(), now.getMonth(), 1);
            calendarEndDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
          }

          // Get Google Calendar busy slots (all events including external Google Meet sessions)
          const result = await googleCalendarService.getBusyTimeSlots(
            psychologist.google_calendar_credentials,
            calendarStartDate,
            calendarEndDate
          );
          const busySlots = result.busySlots || [];

          // Filter logic:
          // 1. Block ALL events in Google Calendar (system events, external events, etc.)
          //    - If an event corresponds to a session in our database, it's already blocked by the session
          //    - If an event doesn't correspond to a session, it should still block (orphaned system event or external event)
          // 2. Exclude only public holidays
          // 3. Exclude cancelled/deleted events
          const externalSlots = busySlots.filter(slot => {
            // Skip cancelled or deleted events
            if (slot.status === 'cancelled') {
              return false;
            }
            
            const title = (slot.title || '').toLowerCase();
            
            // Exclude only public holidays (common patterns)
            const isPublicHoliday = 
              title.includes('holiday') ||
              title.includes('public holiday') ||
              title.includes('national holiday') ||
              title.includes('festival') ||
              title.includes('celebration') ||
              title.includes('observance');
            
            // Block ALL events that are NOT public holidays
            // Note: System events will also block, but if they correspond to sessions in our DB,
            // those sessions will already block the slot (no double-blocking issue)
            return !isPublicHoliday;
          });

          console.log(`📅 Found ${busySlots.length} total Google Calendar events, ${externalSlots.length} external events (including Google Meet sessions) to block`);

          // Process availability data to remove external Google Calendar events (already filtered booked sessions above)
          const processedAvailability = filteredAvailability.map(dayAvailability => {
            // Get all external events for this date (including multi-day events)
            const dayExternalEvents = externalSlots.filter(slot => {
              // Extract dates in IST timezone to avoid day boundary issues
              const slotStartDate = dayjs(slot.start).tz('Asia/Kolkata').format('YYYY-MM-DD');
              const slotEndDate = dayjs(slot.end).tz('Asia/Kolkata').format('YYYY-MM-DD');
              
              // Include event if:
              // 1. Event starts on this date, OR
              // 2. Event ends on this date (multi-day event)
              return slotStartDate === dayAvailability.date || slotEndDate === dayAvailability.date;
            });

            // Get already booked times for this date (from database sessions)
            const bookedTimesForDate = bookedTimesByDate.get(dayAvailability.date) || new Set();
            
            // Convert external events to time slots and add to blocked times
            // An event might span multiple time slots, so we need to check overlap
            const googleCalendarBlockedTimes = new Set();
            dayExternalEvents.forEach(event => {
              // Extract dates in IST timezone to avoid day boundary issues
              const eventStartTz = dayjs(event.start).tz('Asia/Kolkata');
              const eventEndTz = dayjs(event.end).tz('Asia/Kolkata');
              const eventStartDate = eventStartTz.format('YYYY-MM-DD');
              const eventEndDate = eventEndTz.format('YYYY-MM-DD');
              const isMultiDayEvent = eventStartDate !== eventEndDate;
              
              // For each time slot in availability, check if it overlaps with this event
              (dayAvailability.time_slots || []).forEach(slot => {
                // Store original slot format for blocking (normalized to HH:MM for consistency)
                const slotTime = typeof slot === 'string' ? slot.substring(0, 5) : String(slot).substring(0, 5);
                
                // Convert slot time to 24-hour format (handles both "5:00 PM" and "17:00" formats)
                const time24Hour = convertSlotTimeTo24Hour(slot);
                if (!time24Hour) return; // Skip invalid times
                
                const [slotHour, slotMinute] = time24Hour.split(':').map(Number);
                
                // Create slot start and end times using timezone-aware dayjs (Asia/Kolkata)
                const slotStart = dayjs(`${dayAvailability.date} ${String(slotHour).padStart(2, '0')}:${String(slotMinute).padStart(2, '0')}:00`).tz('Asia/Kolkata');
                const slotEnd = slotStart.add(60, 'minutes'); // 1-hour slot
                
                // Parse event times with timezone support (already parsed above, reuse)
                // eventStartTz and eventEndTz are already defined above
                
                // Check if slot overlaps with event
                let overlaps = false;
                
                if (isMultiDayEvent) {
                  // Multi-day event: check if this date is the start date or end date
                  if (dayAvailability.date === eventStartDate) {
                    // On start date: block from event start time until end of day
                    const endOfDay = dayjs(`${dayAvailability.date} 23:59:59`).tz('Asia/Kolkata');
                    overlaps = slotStart.isBefore(eventEndTz) && slotEnd.isAfter(eventStartTz) && slotStart.isBefore(endOfDay);
                  } else if (dayAvailability.date === eventEndDate) {
                    // On end date: block from start of day until event end time
                    const startOfDay = dayjs(`${dayAvailability.date} 00:00:00`).tz('Asia/Kolkata');
                    overlaps = slotStart.isBefore(eventEndTz) && slotEnd.isAfter(startOfDay);
                  }
                } else {
                  // Single-day event: standard overlap check using timezone-aware comparisons
                  overlaps = slotStart.isBefore(eventEndTz) && slotEnd.isAfter(eventStartTz);
                }
                
                if (overlaps) {
                  googleCalendarBlockedTimes.add(slotTime);
                }
              });
            });

            // Combine booked times and Google Calendar blocked times
            const allBlockedTimes = new Set([...bookedTimesForDate, ...googleCalendarBlockedTimes]);

            // Remove all blocked time slots from availability (booked sessions + external Google Calendar events)
            const availableSlots = (dayAvailability.time_slots || []).filter(slot => {
              const slotTime = typeof slot === 'string' ? slot.substring(0, 5) : String(slot).substring(0, 5);
              return !allBlockedTimes.has(slotTime);
            });

            return {
              ...dayAvailability,
              time_slots: availableSlots,
              blocked_slots: Array.from(allBlockedTimes),
              total_blocked: allBlockedTimes.size,
              external_events: dayExternalEvents.length,
              booked_sessions: bookedTimesForDate.size,
              google_calendar_blocked: googleCalendarBlockedTimes.size
            };
          });

          const totalPages = count ? Math.ceil(count / limitNum) : 0;
          res.json(
            successResponse({
              availability: processedAvailability,
              pagination: {
                page: pageNum,
                limit: limitNum,
                total: count || 0,
                totalPages: totalPages
              }
            })
          );

        } catch (calendarError) {
          console.error('Error checking Google Calendar for blocked slots:', calendarError);
          // Return filtered availability (booked sessions already removed) without Google Calendar data if it fails
          const totalPages = count ? Math.ceil(count / limitNum) : 0;
          res.json(
            successResponse({
              availability: filteredAvailability || [],
              pagination: {
                page: pageNum,
                limit: limitNum,
                total: count || 0,
                totalPages: totalPages
              }
            })
          );
        }
      } else {
        // No Google Calendar connected, return filtered availability (booked sessions already removed)
        const totalPages = count ? Math.ceil(count / limitNum) : 0;
        res.json(
          successResponse({
            availability: filteredAvailability || [],
            pagination: {
              page: pageNum,
              limit: limitNum,
              total: count || 0,
              totalPages: totalPages
            }
          })
        );
      }

    } catch (dbError) {
      // If there's any database error, return empty availability
      console.log('Database error in availability query, returning empty availability for psychologist:', dbError.message);
      return res.json(
        successResponse({
          availability: [],
          pagination: {
            page: parseInt(page) || 1,
            limit: parseInt(limit) || 10,
            total: 0,
            totalPages: 0
          }
        })
      );
      }
  } catch (error) {
    console.error('Get availability error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching availability')
    );
  }
};

// Update availability
const updateAvailability = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { date, time_slots } = req.body;

    // Check for conflicts with Google Calendar
    let filteredTimeSlots = time_slots;
    let blockedSlots = [];
    
    try {
      const { data: psychologist } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, google_calendar_credentials')
        .eq('id', psychologistId)
        .single();

      if (psychologist && psychologist.google_calendar_credentials) {
        const googleCalendarService = require('../utils/googleCalendarService');
        const conflictingSlots = [];
        
        for (const timeSlot of time_slots) {
          const [hours, minutes] = timeSlot.split(':');
          const slotStart = new Date(date);
          slotStart.setHours(parseInt(hours), parseInt(minutes), 0, 0);
          
          const slotEnd = new Date(slotStart);
          slotEnd.setHours(slotEnd.getHours() + 1); // Assuming 1-hour sessions
          
          const hasConflict = await googleCalendarService.hasTimeConflict(
            psychologist.google_calendar_credentials,
            slotStart,
            slotEnd
          );
          
          if (hasConflict) {
            conflictingSlots.push(timeSlot);
          }
        }
        
        // Filter out conflicting time slots
        filteredTimeSlots = time_slots.filter(slot => !conflictingSlots.includes(slot));
        blockedSlots = conflictingSlots;
        
        if (conflictingSlots.length > 0) {
          console.log(`⚠️  Blocked ${conflictingSlots.length} conflicting slots: ${conflictingSlots.join(', ')}`);
        }
      }
    } catch (googleError) {
      console.error('Error checking Google Calendar conflicts:', googleError);
      // Continue without blocking if Google Calendar check fails
    }

    // Check if availability already exists for this date
    const { data: existingAvailability } = await supabaseAdmin
      .from('availability')
      .select('id')
      .eq('psychologist_id', psychologistId)
      .eq('date', date)
      .single();

    let result;
    if (existingAvailability) {
      // Update existing availability with filtered slots
      const { data: updatedAvailability, error } = await supabaseAdmin
        .from('availability')
        .update({
          time_slots: filteredTimeSlots,
          updated_at: new Date().toISOString()
        })
        .eq('id', existingAvailability.id)
        .select('*')
        .single();

      if (error) {
        console.error('Update availability error:', error);
        return res.status(500).json(
          errorResponse('Failed to update availability')
        );
      }
      result = updatedAvailability;
    } else {
      // Create new availability with filtered slots
      const { data: newAvailability, error } = await supabaseAdmin
        .from('availability')
        .insert([{
          psychologist_id: psychologistId,
          date,
          time_slots: filteredTimeSlots
        }])
        .select('*')
        .single();

      if (error) {
        console.error('Create availability error:', error);
        return res.status(500).json(
          errorResponse('Failed to create availability')
        );
      }
      result = newAvailability;
    }

    const message = blockedSlots.length > 0 
      ? `Availability updated. ${blockedSlots.length} slot(s) blocked due to Google Calendar conflicts: ${blockedSlots.join(', ')}`
      : 'Availability updated successfully';

    res.json(
      successResponse({
        ...result,
        blocked_slots: blockedSlots,
        blocked_count: blockedSlots.length
      }, message)
    );

  } catch (error) {
    console.error('Update availability error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating availability')
    );
  }
};

// Add new availability
const addAvailability = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { date, time_slots, is_available = true } = req.body;

    // Validate required fields
    if (!date || !time_slots || time_slots.length === 0) {
      return res.status(400).json(
        errorResponse('Date and time slots are required')
      );
    }

    // Check if availability already exists for this date
    const { data: existingAvailability } = await supabaseAdmin
      .from('availability')
      .select('id')
      .eq('psychologist_id', psychologistId)
      .eq('date', date)
      .single();

    if (existingAvailability) {
      return res.status(400).json(
        errorResponse('Availability already exists for this date. Use update instead.')
      );
    }

    // Check for conflicts with Google Calendar
    let filteredTimeSlots = time_slots;
    let blockedSlots = [];
    
    try {
      const { data: psychologist } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, google_calendar_credentials')
        .eq('id', psychologistId)
        .single();

      if (psychologist && psychologist.google_calendar_credentials) {
        const googleCalendarService = require('../utils/googleCalendarService');
        const conflictingSlots = [];
        
        for (const timeSlot of time_slots) {
          const [hours, minutes] = timeSlot.split(':');
          const slotStart = new Date(date);
          slotStart.setHours(parseInt(hours), parseInt(minutes), 0, 0);
          
          const slotEnd = new Date(slotStart);
          slotEnd.setHours(slotEnd.getHours() + 1); // Assuming 1-hour sessions
          
          const hasConflict = await googleCalendarService.hasTimeConflict(
            psychologist.google_calendar_credentials,
            slotStart,
            slotEnd
          );
          
          if (hasConflict) {
            conflictingSlots.push(timeSlot);
          }
        }
        
        // Filter out conflicting time slots
        filteredTimeSlots = time_slots.filter(slot => !conflictingSlots.includes(slot));
        blockedSlots = conflictingSlots;
        
        if (conflictingSlots.length > 0) {
          console.log(`⚠️  Blocked ${conflictingSlots.length} conflicting slots: ${conflictingSlots.join(', ')}`);
        }
      }
    } catch (googleError) {
      console.error('Error checking Google Calendar conflicts:', googleError);
      // Continue without blocking if Google Calendar check fails
    }

    // Create new availability with filtered slots
    const { data: newAvailability, error } = await supabaseAdmin
      .from('availability')
      .insert([{
        psychologist_id: psychologistId,
        date,
        time_slots: filteredTimeSlots,
        is_available,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select('*')
      .single();

    if (error) {
      console.error('Create availability error:', error);
      return res.status(500).json(
        errorResponse('Failed to create availability')
      );
    }

    const message = blockedSlots.length > 0 
      ? `Availability created. ${blockedSlots.length} slot(s) blocked due to Google Calendar conflicts: ${blockedSlots.join(', ')}`
      : 'Availability created successfully';

    res.status(201).json(
      successResponse({
        ...newAvailability,
        blocked_slots: blockedSlots,
        blocked_count: blockedSlots.length
      }, message)
    );

  } catch (error) {
    console.error('Add availability error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating availability')
    );
  }
};

// Delete availability
const deleteAvailability = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const availabilityId = req.params.availabilityId;

    // Check if availability exists and belongs to this psychologist
    const { data: existingAvailability, error: checkError } = await supabaseAdmin
      .from('availability')
      .select('id')
      .eq('id', availabilityId)
      .eq('psychologist_id', psychologistId)
      .single();

    if (checkError || !existingAvailability) {
      return res.status(404).json(
        errorResponse('Availability not found or access denied')
      );
    }

    // Delete the availability
    const { error: deleteError } = await supabaseAdmin
      .from('availability')
      .delete()
      .eq('id', availabilityId);

    if (deleteError) {
      console.error('Delete availability error:', deleteError);
      return res.status(500).json(
        errorResponse('Failed to delete availability')
      );
    }

    res.json(
      successResponse(null, 'Availability deleted successfully')
    );

  } catch (error) {
    console.error('Delete availability error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting availability')
    );
  }
};

/**
 * Whose time is being blocked. A therapist blocking their own carries no id and
 * falls back to the signed-in user; an admin blocking on someone's behalf names
 * them in the path, on routes that sit behind requireAdmin.
 */
const blockTargetId = (req) => req.params.psychologistId || req.user.id;

// Weekly blocks (e.g. block every Sunday) - only affects this psychologist
const getRecurringBlocks = async (req, res) => {
  try {
    const psychologistId = blockTargetId(req);
    const { data: blocks, error } = await supabaseAdmin
      .from('psychologist_recurring_blocks')
      .select('*')
      .eq('psychologist_id', psychologistId)
      .order('day_of_week', { ascending: true });

    if (error) {
      console.error('Get recurring blocks error:', error);
      return res.status(500).json(errorResponse('Failed to fetch recurring blocks'));
    }
    res.json(successResponse(blocks || [], 'Recurring blocks fetched'));
  } catch (err) {
    console.error('Get recurring blocks error:', err);
    res.status(500).json(errorResponse('Internal server error while fetching recurring blocks'));
  }
};

const addRecurringBlock = async (req, res) => {
  try {
    const psychologistId = blockTargetId(req);
    const { day_of_week, block_entire_day = true, time_slots } = req.body;

    if (day_of_week == null || day_of_week < 0 || day_of_week > 6) {
      return res.status(400).json(errorResponse('day_of_week must be 0 (Sunday) through 6 (Saturday)'));
    }

    const { normalizeTimeSlotsForStorage } = require('../utils/recurringBlocksHelper');
    const dayNum = Number(day_of_week);
    let calendarError = null;
    const normalizedSlots = normalizeTimeSlotsForStorage(time_slots);
    const payload = {
      psychologist_id: psychologistId,
      day_of_week: dayNum,
      block_entire_day: !!block_entire_day,
      time_slots: normalizedSlots
    };

    // If updating an existing block, remove old Google Calendar event(s) first (may be comma-separated for specific slots)
    const { data: existing } = await supabaseAdmin
      .from('psychologist_recurring_blocks')
      .select('id, google_calendar_event_id')
      .eq('psychologist_id', psychologistId)
      .eq('day_of_week', dayNum)
      .maybeSingle();

    if (existing?.google_calendar_event_id) {
      const ids = String(existing.google_calendar_event_id).split(',').map((id) => id.trim()).filter(Boolean);
      for (const eventId of ids) {
        await timeBlockingService.deleteRecurringBlockCalendarEvent(psychologistId, eventId);
      }
    }

    // Create recurring event(s) on Google Calendar (full-day, range, or one per specific slot) when GCal connected
    if (payload.block_entire_day || (payload.time_slots && payload.time_slots.length > 0)) {
      const gcalResult = await timeBlockingService.createRecurringBlockCalendarEvent(
        psychologistId,
        { day_of_week: dayNum, block_entire_day: payload.block_entire_day, time_slots: payload.time_slots },
        'Recurring block'
      );
      if (gcalResult.success) {
        if (gcalResult.eventIds && gcalResult.eventIds.length > 0) {
          payload.google_calendar_event_id = gcalResult.eventIds.join(',');
        } else if (gcalResult.eventId) {
          payload.google_calendar_event_id = gcalResult.eventId;
        }
      }
      // The repeat stops six months out. Storing the same date the calendar
      // event's RRULE UNTIL carries keeps the row and the calendar in step, and
      // lets the dashboard tell the therapist when the block lapses.
      payload.blocked_until = gcalResult.until
        || timeBlockingService.constructor.sixMonthHorizon().date;
      calendarError = gcalResult.success ? null : gcalResult.error;
    }

    const { data: block, error } = await supabaseAdmin
      .from('psychologist_recurring_blocks')
      .upsert(payload, {
        onConflict: 'psychologist_id,day_of_week',
        ignoreDuplicates: false
      })
      .select()
      .single();

    if (error) {
      console.error('Add recurring block error:', error);
      return res.status(500).json(errorResponse(publicMessage(error, 'Failed to add recurring block')));
    }
    // Sync future availability so a blocked day has empty/reduced slots in the DB
    await syncFutureAvailabilityForRecurringBlockDay(psychologistId, dayNum, { useDefaultSlots: false });
    res.json(successResponse(
      { ...block, calendar_synced: !calendarError, calendar_error: calendarError },
      'Weekly block saved. It repeats for the next six months.'
    ));
  } catch (err) {
    console.error('Add recurring block error:', err);
    res.status(500).json(errorResponse('Internal server error while adding recurring block'));
  }
};

const deleteRecurringBlock = async (req, res) => {
  try {
    const psychologistId = blockTargetId(req);
    const blockId = req.params.blockId;

    const { data: block } = await supabaseAdmin
      .from('psychologist_recurring_blocks')
      .select('id, google_calendar_event_id, day_of_week')
      .eq('id', blockId)
      .eq('psychologist_id', psychologistId)
      .single();

    if (block?.google_calendar_event_id) {
      const ids = String(block.google_calendar_event_id).split(',').map((id) => id.trim()).filter(Boolean);
      for (const eventId of ids) {
        await timeBlockingService.deleteRecurringBlockCalendarEvent(psychologistId, eventId);
      }
    }

    const { error } = await supabaseAdmin
      .from('psychologist_recurring_blocks')
      .delete()
      .eq('id', blockId)
      .eq('psychologist_id', psychologistId);

    if (error) {
      console.error('Delete recurring block error:', error);
      return res.status(500).json(errorResponse('Failed to delete recurring block'));
    }
    // Restore default slots for that day in future availability (visible as available again)
    if (block?.day_of_week != null) {
      await syncFutureAvailabilityForRecurringBlockDay(psychologistId, block.day_of_week, { useDefaultSlots: true });
    }
    res.json(successResponse(null, 'Recurring block removed'));
  } catch (err) {
    console.error('Delete recurring block error:', err);
    res.status(500).json(errorResponse('Internal server error while deleting recurring block'));
  }
};

// Complete session with summary and notes
const completeSession = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { sessionId } = req.params;
    // Accept both frontend format (summary, report, summary_notes) and backend format (session_summary, session_notes)
    const { 
      summary, 
      report, 
      summary_notes,
      session_summary, 
      session_notes, 
      status = 'completed' 
    } = req.body;

    // Use frontend format if provided, otherwise fall back to backend format
    const finalSummary = summary || session_summary;
    const finalNotes = summary_notes || session_notes;
    const finalReport = report || '';

    // Only the "Message to Team" (report) is required — it's what's sent to operations.
    // The client-visible summary and therapist notes are optional.
    if (!finalReport || finalReport.trim().length === 0) {
      return res.status(400).json(
        errorResponse('Message to Team (report) is required')
      );
    }

    // Prepare update data
    const updateData = {
      status: status,
      updated_at: new Date().toISOString()
    };
    // Stamp completion_date when marking completed — the finance Doctors page filters
    // completed sessions/payouts by completion_date, so a NULL here makes completed
    // sessions vanish from that page's "Completed" and "Completed Payout" totals.
    if (status === 'completed') {
      updateData.completion_date = istNow();
    }
    // Store the client-visible summary only if provided (now optional)
    if (finalSummary && finalSummary.trim().length > 0) {
      updateData.session_summary = finalSummary.trim();
    }

    // session_notes holds the therapist's private notes, the separator, then the report
    // (utils/privateNotes). A completion that sends no notes keeps the stored ones (below).
    const hasNewNotes = Boolean(finalNotes && String(finalNotes).trim());
    if (finalReport && finalReport.trim().length > 0) updateData.report = finalReport.trim();
    const composedNotes = composeSessionNotes(hasNewNotes ? finalNotes : null, finalReport);
    if (composedNotes) updateData.session_notes = composedNotes;

    // First, try to find it as a regular session with client data (for notifications)
    const { data: regularSession } = await supabaseAdmin
      .from('sessions')
      .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          user_id,
          phone_number,
          user:users(email)
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name
        )
      `)
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId)
      .single();

    if (regularSession) {
      // Normalize client (Supabase PostgREST can return FK relation as object or array)
      const client = Array.isArray(regularSession.client) ? regularSession.client[0] : regularSession.client;

      // Saving without private notes (the form shows them only after the unlock) keeps the
      // stored ones (story 11.1, requirement 6).
      if (!hasNewNotes) {
        const kept = privatePartOfSessionNotes(regularSession);
        if (kept) updateData.session_notes = composeSessionNotes(kept, finalReport);
      }

      // Update regular session
      let { data: updatedSession, error } = await supabaseAdmin
        .from('sessions')
        .update(updateData)
        .eq('id', sessionId)
        .eq('psychologist_id', psychologistId)
        .select('*')
        .single();

      // Backward-compatible fallback for older schemas that may not have notes/summary columns.
      if (error && String(error.message || '').includes("session_notes")) {
        const retryPayload = { ...updateData };
        delete retryPayload.session_notes;

        ({ data: updatedSession, error } = await supabaseAdmin
          .from('sessions')
          .update(retryPayload)
          .eq('id', sessionId)
          .eq('psychologist_id', psychologistId)
          .select('*')
          .single());
      }

      if (error && String(error.message || '').includes("session_summary")) {
        const retryPayload = { ...updateData };
        delete retryPayload.session_summary;

        ({ data: updatedSession, error } = await supabaseAdmin
          .from('sessions')
          .update(retryPayload)
          .eq('id', sessionId)
          .eq('psychologist_id', psychologistId)
          .select('*')
          .single());
      }

      if (error) {
        console.error('Complete session error:', error);
        return res.status(500).json(
          errorResponse('Failed to complete session')
        );
      }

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
        // Create in-app notification
        if (client?.user_id) {
          const clientNotificationData = {
            user_id: client.user_id,
            title: 'Session Completed',
            message: `Your session has been completed. You can now view the summary and report.`,
            type: 'success',
            related_id: sessionId,
            related_type: 'session'
          };

          console.log(`📬 Creating in-app notification for user ${client.user_id}...`);
          await supabaseAdmin
            .from('notifications')
            .insert([clientNotificationData]);
          console.log(`✅ In-app notification created successfully`);
        }

        // ── TEMPORARILY PAUSED: client follow-up WhatsApp on completion ──
        // Flip to true to re-enable. Only pauses this therapist-marks-complete path;
        // admin-side completion (sessionController) is untouched.
        const DISABLE_CLIENT_FOLLOWUP_WHATSAPP_ON_COMPLETE = true;
        if (DISABLE_CLIENT_FOLLOWUP_WHATSAPP_ON_COMPLETE) {
          console.log(`⏸️ session_follow_up_v2 to client SKIPPED (temporarily paused) for session ${sessionId}`);
        } else {
        console.log(`▶️ Sending session_follow_up_v2 to client (session ${sessionId})`);
        try {
          const interaktService = require('../utils/interaktService');
          const clientPhone = client?.phone_number || null;
          if (clientPhone) {
            let psychologistName = `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim();
            if (!psychologistName) {
              const psychologistRow = Array.isArray(regularSession?.psychologist)
                ? regularSession.psychologist[0]
                : regularSession?.psychologist;
              psychologistName = `${psychologistRow?.first_name || ''} ${psychologistRow?.last_name || ''}`.trim();
            }
            if (!psychologistName) {
              const { data: psychologist } = await supabaseAdmin
                .from('psychologists')
                .select('first_name, last_name')
                .eq('id', regularSession?.psychologist_id || psychologistId)
                .maybeSingle();
              psychologistName = `${psychologist?.first_name || ''} ${psychologist?.last_name || ''}`.trim();
            }
            if (!psychologistName) psychologistName = 'your therapist';
            const clientName = getClientDisplayName(client, 'there');
            const therapistNote = (
              (updatedSession?.summary && String(updatedSession.summary).trim()) ||
              (updatedSession?.session_summary && String(updatedSession.session_summary).trim()) ||
              ''
            );
            const completedAt = updatedSession?.completion_date || updatedSession?.updated_at || new Date().toISOString();

            const result = await interaktService.sendSessionFollowUp(clientPhone, {
              clientName, psychologistName, completedAt, therapistNote,
            });
            if (result?.success) console.log(`✅ session_follow_up_v2 sent to client for session ${sessionId}`);
            else console.warn(`⚠️ session_follow_up_v2 to client failed for session ${sessionId}:`, result?.error || result?.reason);
          } else {
            console.warn(`⚠️ Skipping session_follow_up_v2 for session ${sessionId}: client phone not found.`);
          }
        } catch (waError) {
          console.error(`❌ Error sending session_follow_up_v2 for session ${sessionId}:`, waError.message);
        }
        }
      } catch (notificationError) {
        console.error('Error sending completion notification:', notificationError);
        // Don't fail the request if notification fails
      }

      return res.json(
        successResponse(updatedSession, 'Session completed successfully with summary and notes')
      );
    }

    // If not found in regular sessions, check assessment sessions
    const { data: assessmentSession, error: assessCheckError } = await supabaseAdmin
      .from('assessment_sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId)
      .single();

    if (assessCheckError || !assessmentSession) {
      return res.status(404).json(
        errorResponse('Session not found or you do not have permission to complete this session')
      );
    }

    // Update assessment session
    const { data: updatedAssessmentSession, error: assessUpdateError } = await supabaseAdmin
      .from('assessment_sessions')
      .update(updateData)
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId)
      .select('*')
      .single();

    if (assessUpdateError) {
      console.error('Complete assessment session error:', assessUpdateError);
      return res.status(500).json(
        errorResponse('Failed to complete assessment session')
      );
    }

    console.log('✅ Assessment session completed successfully:', updatedAssessmentSession.id);

    res.json(
      successResponse(updatedAssessmentSession, 'Assessment session completed successfully with summary and notes')
    );

  } catch (error) {
    console.error('Complete session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while completing session')
    );
  }
};

// Schedule pending assessment session (for psychologists)
const scheduleAssessmentSession = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { assessmentSessionId } = req.params;
    // SECURITY FIX: Remove target_psychologist_id from request body - force self-assignment
    const { scheduled_date, scheduled_time } = req.body;

    if (!scheduled_date || !scheduled_time) {
      return res.status(400).json(
        errorResponse('Missing required fields: scheduled_date, scheduled_time')
      );
    }

    // Fetch assessment session by ID (allow reassignment to another psychologist)
    const { data: assessmentSession, error: fetchError } = await supabaseAdmin
      .from('assessment_sessions')
      .select('*')
      .eq('id', assessmentSessionId)
      .single();

    if (fetchError || !assessmentSession) {
      return res.status(404).json(
        errorResponse('Assessment session not found')
      );
    }

    // Check if session is in pending status
    if (assessmentSession.status !== 'pending') {
      return res.status(400).json(
        errorResponse(`Cannot schedule session. Current status: ${assessmentSession.status}`)
      );
    }

    // SECURITY FIX: Force self-assignment to prevent arbitrary reassignment
    // Psychologists can only schedule sessions for themselves
    const targetPsychologistId = psychologistId;

    // Check conflicts for TARGET psychologist
    const { data: conflictingAssessmentSessions } = await supabaseAdmin
      .from('assessment_sessions')
      .select('id')
      .eq('psychologist_id', targetPsychologistId)
      .eq('scheduled_date', scheduled_date)
      .eq('scheduled_time', scheduled_time)
      .in('status', ['reserved', 'booked']);

    // Also check regular therapy sessions for target psychologist
    const { data: conflictingRegularSessions } = await supabaseAdmin
      .from('sessions')
      .select('id')
      .eq('psychologist_id', targetPsychologistId)
      .eq('scheduled_date', scheduled_date)
      .eq('scheduled_time', scheduled_time)
      .in('status', ['booked', 'rescheduled', 'confirmed']);

    const hasConflict = (conflictingAssessmentSessions && conflictingAssessmentSessions.length > 0) ||
                       (conflictingRegularSessions && conflictingRegularSessions.length > 0);

    if (hasConflict) {
      return res.status(400).json(
        errorResponse('This time slot is already booked for you. Please select another time.')
      );
    }

    // Update the assessment session with scheduled date/time and change status to booked
    const { data: updatedSession, error: updateError } = await supabaseAdmin
      .from('assessment_sessions')
      .update({
        scheduled_date,
        scheduled_time,
        status: 'booked',
        psychologist_id: targetPsychologistId,
        updated_at: new Date().toISOString()
      })
      .eq('id', assessmentSessionId)
      .eq('status', 'pending')
      .select('*')
      .single();

    if (updateError || !updatedSession) {
      console.error('Error scheduling assessment session:', updateError);
      return res.status(500).json(
        errorResponse('Failed to schedule assessment session')
      );
    }

    console.log('✅ Assessment session scheduled successfully by psychologist:', updatedSession.id);

    // Block the booked slot from availability (best-effort)
    // Use targetPsychologistId (the psychologist the session is assigned to), not the logged-in psychologist
    try {
      const hhmm = (scheduled_time || '').substring(0,5);
      const { data: avail } = await supabaseAdmin
        .from('availability')
        .select('id, time_slots')
        .eq('psychologist_id', targetPsychologistId)
        .eq('date', scheduled_date)
        .single();
      if (avail && Array.isArray(avail.time_slots)) {
        const filtered = avail.time_slots.filter(t => (typeof t === 'string' ? t.substring(0,5) : String(t).substring(0,5)) !== hhmm);
        if (filtered.length !== avail.time_slots.length) {
          await supabaseAdmin
            .from('availability')
            .update({ time_slots: filtered, updated_at: new Date().toISOString() })
            .eq('id', avail.id);
          console.log('✅ Availability updated to block scheduled assessment slot', { date: scheduled_date, time: hhmm });
        }
      }
    } catch (blockErr) {
      console.warn('⚠️ Failed to update availability after scheduling:', blockErr?.message);
    }

    let sessionWithMeet = updatedSession;
    try {
      const { session: enrichedSession } = await assessmentSessionService.finalizeAssessmentSessionBooking(updatedSession.id, {
        durationMinutes: 50
      });
      if (enrichedSession) {
        sessionWithMeet = enrichedSession;
      }
    } catch (notifyError) {
      console.error('⚠️ Failed to finalize assessment session notifications:', notifyError?.message || notifyError);
    }

    res.json(
      successResponse(sessionWithMeet, 'Assessment session scheduled successfully')
    );

  } catch (error) {
    console.error('Schedule assessment session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while scheduling assessment session')
    );
  }
};

// Delete a regular therapy session (owned by psychologist)
const deleteSession = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { sessionId } = req.params;

    const { data: existing, error: fetchError } = await supabaseAdmin
      .from('sessions')
      .select('id, payment_id')
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId)
      .single();

    if (fetchError || !existing) {
      return res.status(404).json(
        errorResponse('Session not found or access denied')
      );
    }

    // Delete related payment records (if any)
    try {
      await supabaseAdmin
        .from('payments')
        .delete()
        .eq('session_id', sessionId);
    } catch (payErr) {
      console.warn('⚠️  Failed to delete related payments for session:', sessionId, payErr?.message);
    }

    const { error: delError } = await supabaseAdmin
      .from('sessions')
      .delete()
      .eq('id', sessionId);

    if (delError) {
      console.error('Delete session error:', delError);
      return res.status(500).json(
        errorResponse('Failed to delete session')
      );
    }

    res.json(successResponse(null, 'Session deleted successfully'));
  } catch (error) {
    console.error('Delete session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting session')
    );
  }
};

// Delete an assessment session (owned by psychologist or admin)
const deleteAssessmentSession = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const { assessmentSessionId } = req.params;

    // Check if session exists
    let query = supabaseAdmin
      .from('assessment_sessions')
      .select('id, psychologist_id, status')
      .eq('id', assessmentSessionId);

    // If not admin, only allow deletion of sessions owned by the psychologist
    if (userRole !== 'admin' && userRole !== 'superadmin') {
      query = query.eq('psychologist_id', userId);
    }

    const { data: existing, error: fetchError } = await query.single();

    if (fetchError || !existing) {
      return res.status(404).json(
        errorResponse('Assessment session not found or access denied')
      );
    }

    // Only allow deletion of sessions that are not completed (unless admin)
    if (existing.status === 'completed' && userRole !== 'admin' && userRole !== 'superadmin') {
      return res.status(400).json(
        errorResponse('Cannot delete completed assessment sessions')
      );
    }

    // Delete related payment records (if any)
    try {
      await supabaseAdmin
        .from('payments')
        .delete()
        .eq('assessment_session_id', assessmentSessionId);
    } catch (payErr) {
      console.warn('⚠️  Failed to delete related payments for assessment session:', assessmentSessionId, payErr?.message);
    }

    const { error: delError } = await supabaseAdmin
      .from('assessment_sessions')
      .delete()
      .eq('id', assessmentSessionId);

    if (delError) {
      console.error('Delete assessment session error:', delError);
      return res.status(500).json(
        errorResponse('Failed to delete assessment session')
      );
    }

    res.json(successResponse(null, 'Assessment session deleted successfully'));
  } catch (error) {
    console.error('Delete assessment session error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting assessment session')
    );
  }
};

// Get monthly stats (completed and upcoming sessions for current month)
const getMonthlyStats = async (req, res) => {
  try {
    const psychologistId = req.user.id;

    // Current month boundaries in UTC calendar (aligned with finance / admin date presets).
    const now = dayjs.utc();
    const monthStart = now.startOf('month').format('YYYY-MM-DD');
    const monthEnd = now.endOf('month').format('YYYY-MM-DD');

    // Get completed sessions for current month
    const { count: completedCount, error: completedError } = await supabaseAdmin
      .from('sessions')
      .select('*', { count: 'exact', head: true })
      .eq('psychologist_id', psychologistId)
      .eq('status', 'completed')
      .gte('scheduled_date', monthStart)
      .lte('scheduled_date', monthEnd);

    if (completedError) {
      console.error('Error fetching completed sessions:', completedError);
    }

    // Upcoming sessions: appointment date from UTC “today” through end of UTC month (operational calendar).
    const today = now.format('YYYY-MM-DD');
    const { count: upcomingCount, error: upcomingError } = await supabaseAdmin
      .from('sessions')
      .select('*', { count: 'exact', head: true })
      .eq('psychologist_id', psychologistId)
      .in('status', ['booked', 'rescheduled', 'reschedule_requested', 'scheduled'])
      .gte('scheduled_date', today)
      .lte('scheduled_date', monthEnd);

    if (upcomingError) {
      console.error('Error fetching upcoming sessions:', upcomingError);
    }

    res.json(
      successResponse({
        completed_sessions: completedCount || 0,
        upcoming_sessions: upcomingCount || 0,
        month: now.format('MMMM YYYY'),
        month_start: monthStart,
        month_end: monthEnd
      })
    );

  } catch (error) {
    console.error('Error in getMonthlyStats:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching monthly stats')
    );
  }
};

// A client's completed session history (story 11.1, requirement 2; SB-04). A therapist
// sees it only when they have a session of their own with that client (any status); a
// superadmin keeps today's access (held for the user). Other therapists' summaries and
// reports are included as today; private notes never are (requirement 6): each entry says
// has_private_notes (true only on the caller's own sessions), and the notes themselves come
// from GET /sessions/:id/private-notes after the unlock. Every 200 is audited (requirement 9).
const getClientSessionHistory = async (req, res) => {
  try {
    const currentPsychologistId = req.user.id;
    const { clientId } = req.params;

    if (!clientId) {
      return res.status(400).json(errorResponse('Client ID is required'));
    }

    if (req.user.role === 'psychologist') {
      const { data: own, error: ownError } = await supabaseAdmin
        .from('sessions')
        .select('id')
        .eq('client_id', clientId)
        .eq('psychologist_id', currentPsychologistId)
        .limit(1);
      if (ownError) {
        logger.error({ event: 'psychologists.history-check-failed', err: ownError }, 'getClientSessionHistory: own-session check failed');
        return res.status(500).json(errorResponse('Failed to fetch session history'));
      }
      if (!own || own.length === 0) {
        return fail(res, 403, 'You can open the history of your own clients only.', 'FORBIDDEN');
      }
    }

    const { data: sessions, error } = await supabaseAdmin
      .from('sessions')
      .select(`
        id,
        client_id,
        psychologist_id,
        scheduled_date,
        scheduled_time,
        status,
        session_summary,
        session_notes,
        summary,
        report,
        summary_notes,
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name
        )
      `)
      .eq('client_id', clientId)
      .eq('status', 'completed')
      .order('scheduled_date', { ascending: false })
      .order('scheduled_time', { ascending: false });

    if (error) {
      logger.error({ event: 'psychologists.history-failed', err: error }, 'getClientSessionHistory failed');
      return res.status(500).json(errorResponse('Failed to fetch session history'));
    }

    const list = (sessions || []).map((s) => {
      const isOwnSession = s.psychologist_id === currentPsychologistId;
      const summary = s.summary ?? s.session_summary ?? null;
      const report = s.report ?? splitSessionNotes(s.session_notes).after;

      const psychologistName = s.psychologist
        ? [s.psychologist.first_name, s.psychologist.last_name].filter(Boolean).join(' ').trim()
        : 'Psychologist';

      return {
        id: s.id,
        client_id: s.client_id,
        psychologist_id: s.psychologist_id,
        scheduled_date: s.scheduled_date,
        scheduled_time: s.scheduled_time,
        status: s.status,
        summary: summary && summary.trim() ? summary.trim() : null,
        report: report && report.trim() ? report.trim() : null,
        has_private_notes: isOwnSession && Boolean(privateNotesOf(s)),
        psychologist_name: psychologistName,
        psychologist: s.psychologist
      };
    });

    await logClinicalRead(req, AUDIT.CLIENT_SESSION_HISTORY_READ, 'client', clientId, { sessions: list.length });
    res.json(successResponse({ sessions: list }, 'Session history retrieved'));
  } catch (err) {
    logger.error({ event: 'psychologists.history-failed', err }, 'getClientSessionHistory failed');
    res.status(500).json(errorResponse('Internal server error while fetching session history'));
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Private Note Password — per-therapist password that gates access to
// sessions.summary_notes (private clinical notes). Distinct from login password.
// Backed by psychologists.private_note_password_hash (bcrypt).
// ─────────────────────────────────────────────────────────────────────────────
const passwordHash = require('../utils/passwordHash');
const { answeredBusy } = passwordHash;
const passwords = require('../services/accountPasswords');
const limits = require('../utils/accountLockout');

/** A password on the list of those koott-b does not accept is no new one, also not for the private notes (story 5.10). */
async function tooCommon(psychologistId, password) {
  const account = await passwords.accountById('psychologists', psychologistId);
  return Boolean(account) && passwords.madeByRule(account, password);
}
const TOO_COMMON = (res) => res.status(400).json(errorResponse('Password is too common. Please choose a more unique password'));

// Column may not exist yet — wrap reads so we return a clear message.
async function fetchPsychologistPasswordRow(psychologistId) {
  const { data, error } = await supabaseAdmin
    .from('psychologists')
    .select('id, private_note_password_hash')
    .eq('id', psychologistId)
    .single();
  if (error) {
    if (error.code === '42703' || saysInOrder(error.message, 'column ', ' does not exist')) {
      const e = new Error('Private note password column missing. Apply migration 20260603_psychologist_private_note_password.sql in Supabase.');
      e.code = 'MIGRATION_REQUIRED';
      throw e;
    }
    throw error;
  }
  return data;
}

/** GET /psychologists/private-notes/status → { hasPassword } */
const getPrivateNotePasswordStatus = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const row = await fetchPsychologistPasswordRow(psychologistId);
    res.json(successResponse({ hasPassword: !!row.private_note_password_hash }));
  } catch (err) {
    if (err.code === 'MIGRATION_REQUIRED') {
      return res.status(503).json({ ...errorResponse('Private notes are not available yet.'), code: 'NOT_MIGRATED' });
    }
    console.error('getPrivateNotePasswordStatus error:', err);
    res.status(500).json(errorResponse('Failed to read private note password status'));
  }
};

/** POST /psychologists/private-notes/setup  body:{ password } — first-time set */
const setupPrivateNotePassword = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const password = String(req.body?.password || '');
    if (password.length < 6) {
      return res.status(400).json(errorResponse('Password must be at least 6 characters'));
    }
    const row = await fetchPsychologistPasswordRow(psychologistId);
    if (row.private_note_password_hash) {
      return res.status(400).json(errorResponse('Password already set. Use change endpoint.'));
    }
    if (await tooCommon(psychologistId, password)) return TOO_COMMON(res);
    const hash = await passwordHash.hash(password);
    const { error: updErr } = await supabaseAdmin
      .from('psychologists')
      .update({ private_note_password_hash: hash, updated_at: new Date().toISOString() })
      .eq('id', psychologistId);
    if (updErr) throw updErr;
    res.json(successResponse({ hasPassword: true }, 'Private note password set'));
  } catch (err) {
    if (answeredBusy(err, res)) return undefined;
    if (err.code === 'MIGRATION_REQUIRED') {
      return res.status(503).json({ ...errorResponse('Private notes are not available yet.'), code: 'NOT_MIGRATED' });
    }
    console.error('setupPrivateNotePassword error:', err);
    res.status(500).json(errorResponse('Failed to set private note password'));
  }
};

/** POST /psychologists/private-notes/change  body:{ currentPassword, newPassword } */
const changePrivateNotePassword = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 6) {
      return res.status(400).json(errorResponse('New password must be at least 6 characters'));
    }
    const row = await fetchPsychologistPasswordRow(psychologistId);
    if (!row.private_note_password_hash) {
      return res.status(400).json(errorResponse('No password set. Use setup endpoint.'));
    }
    const place = passwordHash.takePlace(res); // for both passwords
    const ok = await passwordHash.compare(currentPassword, row.private_note_password_hash, place);
    if (!ok) {
      return res.status(400).json(errorResponse('Current password is incorrect'));
    }
    if (await tooCommon(psychologistId, newPassword)) return TOO_COMMON(res);
    const hash = await passwordHash.hash(newPassword, place);
    const { error: updErr } = await supabaseAdmin
      .from('psychologists')
      .update({ private_note_password_hash: hash, updated_at: new Date().toISOString() })
      .eq('id', psychologistId);
    if (updErr) throw updErr;
    res.json(successResponse({ hasPassword: true }, 'Private note password changed'));
  } catch (err) {
    if (answeredBusy(err, res)) return undefined;
    if (err.code === 'MIGRATION_REQUIRED') {
      return res.status(503).json({ ...errorResponse('Private notes are not available yet.'), code: 'NOT_MIGRATED' });
    }
    console.error('changePrivateNotePassword error:', err);
    res.status(500).json(errorResponse('Failed to change private note password'));
  }
};

/** POST /psychologists/private-notes/verify  body:{ password } → { valid } */
const verifyPrivateNotePassword = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const password = String(req.body?.password || '');
    const row = await fetchPsychologistPasswordRow(psychologistId);
    if (!row.private_note_password_hash) {
      return res.status(400).json(errorResponse('No password set'));
    }
    const ok = await passwordHash.compare(password, row.private_note_password_hash);
    if (!ok) {
      return res.status(400).json(errorResponse('Incorrect password'));
    }
    // The unlock (story 11.1, requirement 6): an httpOnly cookie for this therapist and this
    // login, 15 minutes; nothing in the body (utils/notesUnlock). Audited (requirement 9).
    const until = notesUnlock.issueNotesUnlock(req, res, psychologistId);
    await logClinicalRead(req, AUDIT.PRIVATE_NOTES_UNLOCKED, 'psychologist', psychologistId, {});
    res.json(successResponse({ valid: true, unlocked_until: new Date(until).toISOString() }));
  } catch (err) {
    if (answeredBusy(err, res)) return undefined;
    if (err.code === 'MIGRATION_REQUIRED') {
      return res.status(503).json({ ...errorResponse('Private notes are not available yet.'), code: 'NOT_MIGRATED' });
    }
    console.error('verifyPrivateNotePassword error:', err);
    res.status(500).json(errorResponse('Failed to verify password'));
  }
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /psychologists/sessions/:sessionId/private-notes → { private_notes } (story 11.1,
 * requirement 6; SB-16). The only answer that carries a therapist's private notes: for the
 * caller's own session (another's is 404) with a valid unlock from this login (else 403
 * NOTES_LOCKED: none, expired, another therapist's, or from a login since ended). private_notes
 * is null when the session has none. Each read is audited (requirement 9), never its text.
 */
const getSessionPrivateNotes = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const { sessionId } = req.params;
    if (!UUID_RE.test(String(sessionId || ''))) return fail(res, 404, 'Session not found', 'NOT_FOUND');

    const { data: session, error } = await supabaseAdmin
      .from('sessions')
      .select('id, psychologist_id, status, session_notes, summary_notes, report')
      .eq('id', sessionId)
      .eq('psychologist_id', psychologistId)
      .maybeSingle();
    if (error) {
      logger.error({ event: 'psychologists.private-notes-failed', err: error }, 'Private notes could not be read');
      return res.status(500).json(errorResponse('Failed to read private notes'));
    }
    if (!session) return fail(res, 404, 'Session not found', 'NOT_FOUND');

    if (!notesUnlock.hasValidNotesUnlock(req, psychologistId)) {
      return fail(res, 403, 'Enter your private notes password to see these notes.', 'NOTES_LOCKED');
    }

    await logClinicalRead(req, AUDIT.PRIVATE_NOTES_READ, 'session', sessionId, {});
    return res.json(successResponse({ private_notes: privateNotesOf(session) }, 'Private notes'));
  } catch (err) {
    logger.error({ event: 'psychologists.private-notes-failed', err }, 'Private notes could not be read');
    return res.status(500).json(errorResponse('Failed to read private notes'));
  }
};

/** POST /psychologists/private-notes/reset  body:{ loginPassword, newPassword }
 *  Reset using the therapist's login password as proof of identity.
 */
const resetPrivateNotePassword = async (req, res) => {
  try {
    const psychologistId = req.user.id;
    const loginPassword = String(req.body?.loginPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 6) {
      return res.status(400).json(errorResponse('New password must be at least 6 characters'));
    }
    const account = await passwords.accountById('psychologists', psychologistId);
    if (!account) {
      return res.status(404).json(errorResponse('Therapist not found'));
    }
    // The login password, so its limits and its refusal of a known password (story 5.10).
    const place = passwordHash.takePlace(res); // first: a full line is no wrong password, and not counted
    const limitKey = limits.changeKey(psychologistId);
    const limit = await limits.begin(limitKey);
    if (limit.blocked) {
      return res.status(429).json(errorResponse(`Too many wrong passwords. Please try again in ${limits.minutesUntil(limit.until)} minute(s).`, null, 429));
    }
    const check = await passwords.checkPassword(account, loginPassword, place);
    if (check.known) passwords.afterAnswer(res, () => passwords.refusedKnownPassword(account));
    if (!check.ok) {
      return res.status(400).json(errorResponse('Login password is incorrect'));
    }
    limits.succeeded(limitKey);
    if (await passwords.madeByRule(account, newPassword)) return TOO_COMMON(res);
    const hash = await passwordHash.hash(newPassword, place);
    const { error: updErr } = await supabaseAdmin
      .from('psychologists')
      .update({ private_note_password_hash: hash, updated_at: new Date().toISOString() })
      .eq('id', psychologistId);
    if (updErr) {
      if (updErr.code === '42703' || saysInOrder(updErr.message, 'column ', ' does not exist')) {
        return res.status(503).json(errorResponse('Private note password column missing. Apply migration 20260603_psychologist_private_note_password.sql in Supabase.'));
      }
      throw updErr;
    }
    res.json(successResponse({ hasPassword: true }, 'Private note password reset'));
  } catch (err) {
    if (answeredBusy(err, res)) return undefined;
    console.error('resetPrivateNotePassword error:', err);
    res.status(500).json(errorResponse('Failed to reset private note password'));
  }
};

module.exports = {
  getProfile,
  updateProfile,
  getSessions,
  updateSession,
  completeSession,
  scheduleAssessmentSession,
  getAvailability,
  addAvailability,
  updateAvailability,
  deleteAvailability,
  getRecurringBlocks,
  addRecurringBlock,
  deleteRecurringBlock,
  deleteSession,
  deleteAssessmentSession,
  getMonthlyStats,
  getClientSessionHistory,
  // Private note password
  getPrivateNotePasswordStatus,
  setupPrivateNotePassword,
  changePrivateNotePassword,
  verifyPrivateNotePassword,
  resetPrivateNotePassword,
  getSessionPrivateNotes,
};
