/**
 * Every WhatsApp message koott-b sends leaves through here. Each function makes the values of one
 * message, in the order of its template; the texts are in templates.json beside this file. Which
 * sender takes it, how often it is tried and what is recorded: deliver.js, types.js, record.js.
 *
 * `event` in the details says what the message is about, so that one event gives one message:
 *   { session: id }            a row of sessions; or { assessment: id }, of assessment_sessions
 *   therapist: id              the session's therapist now
 *   change: true               the time or the therapist changed. Without it, a session has one
 *                              message of each type, ever
 *   from: updated_at           with change: the session's updated_at as read before the change. It
 *                              names the change: the same one is told once, however late or often
 *   again: id of the press     staff send it again on purpose: one more goes out for each press (true: always)
 *   retried: true              the caller tries again by itself what certainly did not go: no task for staff
 * Without an event each call is an event of its own.
 */
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { clientSessionTime, clientTimeZoneByPhone } = require('../clientTimeZone');
const { deliver } = require('./deliver');
const { startOf } = require('./record');
const { TYPES } = require('./types');

const NO_LINK = 'Link will be shared shortly';

// Explicit zone (browser at checkout) wins; otherwise the zone saved on the client row.
const zoneFor = async (clientTimeZone, toPhone) => clientTimeZone || (await clientTimeZoneByPhone(toPhone));

/**
 * A phone number as { countryCode: '+91', phoneNumber }, or null. Ten digits without a country code
 * are an Indian number.
 */
function parsePhone(phone) {
  if (!phone || typeof phone !== 'string') return null;
  const cleaned = phone.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  if (/^\d{10}$/.test(cleaned)) return { countryCode: '+91', phoneNumber: cleaned };
  const parsed = parsePhoneNumberFromString(cleaned.startsWith('+') ? cleaned : `+${cleaned}`);
  if (!parsed || !parsed.isValid()) return null;
  return { countryCode: `+${parsed.countryCallingCode}`, phoneNumber: parsed.nationalNumber };
}

/** Which event this is, for the record: ids and the session's start, nothing personal. */
function about(type, { event = {}, date, time } = {}, recipient = TYPES[type].to) {
  const kind = ['session', 'assessment', 'code', 'alert'].find((k) => event[k]);
  return {
    type,
    recipient,
    subject: kind ? `${kind}:${event[kind]}` : null,
    therapist_id: event.therapist ? String(event.therapist) : null,
    starts_at: startOf({ date, time }),
    change: Boolean(event.change),
    from: event.from || null,
    again: event.again || null,
    retried: Boolean(event.retried),
  };
}

const send = (what, toPhone, values, code) => deliver({ ...what, to: parsePhone(toPhone), values, code });

/** "Mon, 12 Jan 2026" of a YYYY-MM-DD in India's time. */
function dayText(date) {
  try {
    if (!date) return '';
    return new Date(`${date}T00:00:00+05:30`).toLocaleDateString('en-IN', {
      weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
    });
  } catch { return date; }
}

/** "4:00 PM" of an HH:MM. */
function timeText(time) {
  try {
    if (!time) return '';
    const [h, m] = time.split(':');
    const hours = parseInt(h, 10);
    const minutes = parseInt(m || '0', 10);
    const displayH = hours === 0 ? 12 : hours > 12 ? hours - 12 : hours;
    return `${displayH}:${minutes.toString().padStart(2, '0')} ${hours >= 12 ? 'PM' : 'AM'}`;
  } catch { return time; }
}

/** The two texts of a session's start: in the client's own zone, labelled, or as India's. */
async function startTexts({ date, time, clientTimeZone }, toPhone, forClient) {
  const when = forClient && clientSessionTime({ date, time, timeZone: await zoneFor(clientTimeZone, toPhone), phone: toPhone });
  return when ? [when.dateShort, when.combinedLabel] : [dayText(date), timeText(time)];
}

const nameOr = (name, other) => (name || '').trim() || other;

/**
 * The login code. The same code goes on the "Copy code" button, as Meta asks. verificationId: the
 * row of phone_verifications.
 */
const sendOtp = (toPhone, code, verificationId) => send(about('OTP', { event: { code: verificationId } }), toPhone, [code], code);

/** A booked session, to the client. date and time are India's. */
async function sendBookingConfirmation(toPhone, details) {
  const d = details || {};
  return send(about('BOOKING_CONFIRMATION', d), toPhone, [
    (d.clientName || '').trim(), nameOr(d.psychologistName, 'our specialist'), ...(await startTexts(d, toPhone, true)), d.meetLink || NO_LINK,
  ]);
}

/** A booked session, to the therapist, in India's time. */
async function sendSessionNotificationPsychologist(toPhone, details) {
  const d = details || {};
  return send(about('SESSION_NOTIFICATION', d), toPhone, [
    nameOr(d.therapistName, 'there'), nameOr(d.clientName, 'your client'), ...(await startTexts(d, toPhone, false)), d.meetLink || NO_LINK,
  ]);
}

/** A moved session, to the client (recipientRole: 'client') or the therapist. Always a change. */
async function sendRescheduleNotification(toPhone, details) {
  const d = details || {};
  const client = d.recipientRole === 'client';
  const what = about('RESCHEDULED', d, client ? 'client' : 'therapist');
  return send({ ...what, change: true }, toPhone, [
    nameOr(d.recipientName, 'there'), nameOr(d.otherPartyName, 'our team'), ...(await startTexts(d, toPhone, client)), d.meetLink || NO_LINK,
  ]);
}

/** After a completed session, to the client. */
async function sendSessionFollowUp(toPhone, details) {
  const d = details || {};
  let day;
  try {
    const src = d.completedAt || new Date().toISOString();
    day = new Date(src.length === 10 ? `${src}T00:00:00+05:30` : src).toLocaleDateString('en-IN', {
      weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
    });
  } catch { day = String(d.completedAt || '').slice(0, 10); }
  // A value of a WhatsApp template cannot have line breaks.
  let note = String(d.therapistNote || '').replace(/\s+/g, ' ').trim() || 'No additional notes from your therapist for this session.';
  if (note.length > 250) note = `${note.slice(0, 247)}...`;
  return send(about('SESSION_FOLLOW_UP', d), toPhone, [nameOr(d.clientName, 'there'), nameOr(d.psychologistName, 'your therapist'), day, note]);
}

/**
 * The reminder, to the client. With date and time (India's) the time is given in the client's zone;
 * else scheduledTime as it is. A session moved to another time has a reminder of its own.
 */
async function sendSessionReminder(toPhone, details) {
  const d = details || {};
  const when = d.date && d.time
    ? clientSessionTime({ date: d.date, time: d.time, timeZone: await zoneFor(d.clientTimeZone, toPhone), phone: toPhone })
    : null;
  return send({ ...about('SESSION_REMINDER', d), change: true }, toPhone, [
    nameOr(d.clientName, 'there'), when ? when.combinedLabel : nameOr(d.scheduledTime, ''), nameOr(d.psychologistName, 'our team'), d.meetLink || NO_LINK,
  ]);
}

/** An urgent safety concern, to the clinical lead. */
const sendSafetyAlert = (toPhone, { from, clientRef, alertId }) => send(about('SAFETY_ALERT', { event: { alert: alertId } }), toPhone, [from, clientRef || 'not given']);

/** An urgent task, to the staff member who got it. Assigned to the same person again, it is sent again. */
const sendUrgentTask = (toPhone, { title, due }) => send(about('URGENT_TASK'), toPhone, [String(title).slice(0, 120), due]);

/** After a workshop sign-up. Off: there is no text for it yet. */
const sendWorkshopSignUp = (toPhone) => send(about('WORKSHOP_SIGN_UP'), toPhone, []);

module.exports = {
  parsePhone,
  sendOtp,
  sendBookingConfirmation,
  sendSessionNotificationPsychologist,
  sendRescheduleNotification,
  sendSessionFollowUp,
  sendSessionReminder,
  sendSafetyAlert,
  sendUrgentTask,
  sendWorkshopSignUp,
};
