const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const meetLinkService = require('../utils/meetLinkService');
const emailService = require('../utils/emailService');
const { getMeetEventDurationMinutes } = require('../utils/sessionMeetDuration');
const whatsapp = require('../utils/whatsapp');
const { getClientDisplayName } = require('../utils/sessionTitleFormatter');
const {
  formatDate,
  formatTime,
  addMinutesToTime
} = require('../utils/helpers');

/**
 * Fetch assessment session with related entities.
 * @param {string|number} sessionId
 * @returns {Promise<{ session: Object|null, error?: any }>}
 */
async function fetchAssessmentSession(sessionId) {
  const { data, error } = await supabaseAdmin
    .from('assessment_sessions')
    .select(`
      *,
      assessment:assessments(hero_title, seo_title),
      client:clients(
        id,
        first_name,
        last_name,
        child_name,
        phone_number,
        user:users(email)
      ),
      psychologist:psychologists(
        id,
        first_name,
        last_name,
        email,
        phone
      )
    `)
    .eq('id', sessionId)
    .single();

  return { session: data, error };
}

function buildDisplayName(firstName, lastName) {
  return `${firstName || ''} ${lastName || ''}`.trim();
}

/**
 * Ensure Meet link is stored on the assessment session row.
 * @param {number|string} sessionId
 * @param {Object} meetData
 */
async function persistMeetDetails(sessionId, meetData) {
  if (!meetData) return;

  const payload = {
    google_meet_link: meetData.meetLink || null,
    google_calendar_event_id: meetData.eventId || null,
    google_calendar_link: meetData.calendarLink || null,
    google_meet_method: meetData.method || null,
    updated_at: new Date().toISOString()
  };

  try {
    const { error } = await supabaseAdmin
      .from('assessment_sessions')
      .update(payload)
      .eq('id', sessionId);
    if (error) throw error;
  } catch (error) {
    console.warn('⚠️ Failed to persist assessment session Meet details:', error?.message || error);
  }
}

/**
 * Send email notifications for assessment session booking.
 */
async function sendAssessmentEmails({ session, clientName, psychologistName, meetLink }) {
  const clientEmail = session.client?.user?.email || null;
  const psychologistEmail = session.psychologist?.email || null;

  if (!clientEmail && !psychologistEmail) {
    console.log('ℹ️ Skipping assessment emails - no recipient emails found');
    return;
  }

  try {
    await emailService.sendSessionConfirmation({
      clientEmail: clientEmail || 'client@placeholder.com',
      psychologistEmail: psychologistEmail || 'psychologist@placeholder.com',
      clientName,
      psychologistName,
      sessionId: session.id,
      scheduledDate: session.scheduled_date,
      scheduledTime: session.scheduled_time,
      meetLink,
      googleCalendarEventId: session.google_calendar_event_id,
      price: session.amount || 0
    });
    console.log('✅ Assessment session emails dispatched');
  } catch (error) {
    console.error('❌ Failed to send assessment session emails:', error?.message || error);
  }
}

/**
 * Send WhatsApp notifications for assessment session booking.
 */
async function sendAssessmentWhatsapps({ session, clientName, meetLink }) {
  if (!meetLink) {
    console.log('ℹ️ Skipping WhatsApp notifications - missing Meet link');
    return;
  }

  const clientPhone = session.client?.phone_number || null;
  const psychologistPhone = session.psychologist?.phone || null;
  const scheduledDate = session.scheduled_date;
  const scheduledTime = session.scheduled_time;

  const psychologistName = session.psychologist?.first_name && session.psychologist?.last_name
    ? `${session.psychologist.first_name} ${session.psychologist.last_name}`.trim()
    : 'our specialist';

  // Client → booking_confirmation_v1
  if (clientPhone) {
    try {
      const r = await whatsapp.sendBookingConfirmation(clientPhone, { event: { assessment: session.id, therapist: session.psychologist_id, change: true },
        clientName: getClientDisplayName(session.client, clientName || 'Client'),
        psychologistName,
        date: scheduledDate, time: scheduledTime, meetLink,
      });
      if (r?.success) console.log('✅ booking_confirmation_v1 sent to client (assessment)');
      else console.warn('⚠️ booking_confirmation_v1 (assessment) failed:', r?.error || r?.reason);
    } catch (error) {
      console.error('❌ Failed to send client WhatsApp for assessment session:', error?.message || error);
    }
  } else {
    console.log('ℹ️ No client phone found; skipping client WhatsApp');
  }

  // Therapist → therapistconfirmation
  if (psychologistPhone) {
    try {
      const r = await whatsapp.sendSessionNotificationPsychologist(psychologistPhone, { event: { assessment: session.id, therapist: session.psychologist_id, change: true },
        therapistName: psychologistName,
        clientName, date: scheduledDate, time: scheduledTime,
        meetLink,
      });
      if (r?.success) console.log('✅ therapistconfirmation sent to therapist (assessment)');
      else console.warn('⚠️ therapistconfirmation (assessment) failed:', r?.error || r?.reason);
    } catch (error) {
      console.error('❌ Failed to send psychologist WhatsApp for assessment session:', error?.message || error);
    }
  } else {
    console.log('ℹ️ No psychologist phone found; skipping psychologist WhatsApp');
  }
}

/** Title and text of an assessment's calendar entry; utils/calendarEntry.js knows it again by them. */
const entryOf = ({ assessment, clientName, psychologistName }) => ({
  summary: `${assessment?.hero_title || assessment?.seo_title || 'Assessment Session'} - ${clientName}`,
  description: `Assessment session for ${clientName} with ${psychologistName}.`,
});

/**
 * Finalize assessment session booking by creating a Meet link and sending notifications.
 * Safe to call multiple times; Meet creation and notifications are best-effort.
 * @param {number|string} sessionId
 * @param {Object} options
 * @returns {Promise<{ session: Object|null, meetData: Object|null }>}
 */
async function finalizeAssessmentSessionBooking(sessionId, options = {}) {
  const result = { session: null, meetData: null };

  const { session, error } = await fetchAssessmentSession(sessionId);
  if (error || !session) {
    console.error('❌ Assessment session fetch failed:', error?.message || error);
    return result;
  }

  // Ensure session has schedule info
  if (!session.scheduled_date || !session.scheduled_time) {
    console.warn('⚠️ Assessment session missing schedule details; skipping Meet creation.');
    result.session = session;
    return result;
  }

  const scheduledDate = formatDate(session.scheduled_date);
  const scheduledTime = formatTime(session.scheduled_time);
  const endTime = addMinutesToTime(
    scheduledTime,
    typeof options.durationMinutes === 'number' ? options.durationMinutes : getMeetEventDurationMinutes()
  );

  const clientName = getClientDisplayName(session.client, 'Client');
  const psychologistName = buildDisplayName(
    session.psychologist?.first_name,
    session.psychologist?.last_name
  ) || 'Psychologist';
  const entry = entryOf({ assessment: session.assessment, clientName, psychologistName });

  let meetData = null;
  try {
    meetData = await meetLinkService.generateSessionMeetLink({
      id: session.id,
      summary: options.summary || entry.summary,
      description: options.description || entry.description,
      startDate: scheduledDate,
      startTime: scheduledTime,
      endTime
    }, options.userAuth || null);
  } catch (error) {
    console.error('❌ Failed to generate assessment Google Meet link:', error?.message || error);
  }

  const meetLink = meetData?.meetLink || 'https://meet.google.com/new?hs=122&authuser=0';

  await persistMeetDetails(session.id, meetData || { meetLink });

  // Email + WhatsApp (best effort)
  await sendAssessmentEmails({ session, clientName, psychologistName, meetLink });
  await sendAssessmentWhatsapps({ session, clientName, meetLink });

  result.session = {
    ...session,
    google_meet_link: meetLink,
    google_calendar_event_id: meetData?.eventId || null,
    google_calendar_link: meetData?.calendarLink || null,
    google_meet_method: meetData?.method || null
  };
  result.meetData = meetData;
  return result;
}

/** The same id every time for the 2nd and 3rd session of a payment, so that they are written once. */
const sessionIdOf = (paymentRowId, number) => {
  const h = crypto.createHash('sha256').update(`assessment:${paymentRowId}:${number}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** Two more sessions, without a therapist or a time: any psychologist schedules them. A failure is logged, as before. */
async function addSessionsToSchedule(session, paymentRowId) {
  try {
    const { data: there, error: readError } = await supabaseAdmin.from('assessment_sessions').select('id').eq('payment_id', paymentRowId).neq('id', session.id);
    if (readError) throw readError;
    if (there.length >= 2) return;
    const { data: client } = await supabaseAdmin.from('clients').select('user_id, id').eq('id', session.client_id).maybeSingle();
    await supabaseAdmin.from('assessment_sessions').update({ session_number: 1 }).eq('id', session.id);
    const { error } = await supabaseAdmin.from('assessment_sessions').upsert([2, 3].map((number) => ({
      id: sessionIdOf(paymentRowId, number),
      user_id: client?.user_id || session.user_id,
      client_id: session.client_id,
      assessment_id: session.assessment_id,
      assessment_slug: session.assessment_slug,
      psychologist_id: null,
      scheduled_date: null,
      scheduled_time: null,
      amount: session.amount, // what was paid, whatever the price is by now
      currency: 'INR',
      status: 'pending',
      payment_id: paymentRowId,
      created_at: new Date().toISOString()
    })), { onConflict: 'id', ignoreDuplicates: true });
    if (error) throw error;
  } catch (error) {
    console.error('❌ Error creating additional assessment sessions:', error?.message || error);
  }
}

/**
 * Books the reserved time an online payment is for (createPaymentOrder's notes), adds the two sessions
 * to be scheduled, and marks the payment as paid. Safe to run again and at the same moment in two
 * programs: only one of them turns `reserved` into `booked`, and it is `first`.
 *
 * @returns {Promise<{ session, first } | { paidAlready: object } | { details: string }>}
 *   paidAlready: booked with another online payment of this client; details: nothing was booked, and
 *   why, for the task
 */
async function bookPaidAssessment({ payment, razorpayPaymentId, held }) {
  const { withoutOnlinePayment, hasPassed } = require('../utils/paidForStaff');
  const id = payment.razorpay_params?.notes?.assessmentSessionId || payment.assessment_session_id || null;
  const read = async () => {
    const all = supabaseAdmin.from('assessment_sessions').select('*');
    const { data, error } = await (id ? all.eq('id', id) : all.eq('payment_id', payment.id).not('scheduled_date', 'is', null)).limit(1);
    if (error) throw error;
    return (data || [])[0] || null;
  };

  let session = await read();
  let first = false;
  if (session?.status === 'reserved') {
    const late = held ? null : hasPassed(session.scheduled_date, session.scheduled_time);
    if (late) return { details: late };
    const { data, error } = await supabaseAdmin.from('assessment_sessions')
      .update({ status: 'booked', payment_id: payment.id, updated_at: new Date().toISOString() })
      .eq('id', session.id).eq('status', 'reserved').select('*');
    if (error) throw error;
    first = data.length > 0;
    session = first ? data[0] : await read();
  }
  if (session?.payment_id !== payment.id) {
    if (session?.payment_id && !['cancelled', 'canceled'].includes(session.status) && !(await withoutOnlinePayment([session])).length) return { paidAlready: session };
    return { details: `It was paid for an assessment${id ? ` (${id})` : ''} that ${session ? `koott-b has as "${session.status}", without this payment` : 'is not there any more'}. Nothing was booked for it. Please check with the client: book a time, or send the money back.` };
  }

  await addSessionsToSchedule(session, payment.id);
  const { error } = await supabaseAdmin.from('payments')
    .update({ status: 'success', razorpay_payment_id: razorpayPaymentId, completed_at: payment.completed_at || new Date().toISOString() })
    .eq('id', payment.id).neq('status', 'refunded');
  if (error) throw error;
  return { session, first };
}

module.exports = {
  finalizeAssessmentSessionBooking,
  entryOf,
  bookPaidAssessment
};

