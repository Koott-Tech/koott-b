/**
 * The types of WhatsApp message. The setting WHATSAPP_SEND_<type> says who sends one: interakt, aws
 * or off (config/env.js). A type has one sender at a time; a message is never handed to the other.
 *
 *   to       who gets it; RESCHEDULED goes to the client and to the therapist
 *   tries    how often a message that certainly was not taken is tried
 *   optional no template yet: off until INTERAKT_TPL_<type> or the type's own setting is set
 *   internal no setting: always off
 *   always   sent even when its line in the record cannot be written: nobody can wait for it
 */
const env = require('../../config/env');

const TYPES = Object.freeze({
  BOOKING_CONFIRMATION: { to: 'client', tries: 3, callbackData: 'booking_confirmation' },
  SESSION_NOTIFICATION: { to: 'therapist', tries: 3, callbackData: 'session_notification_therapist' },
  RESCHEDULED: { to: 'client', tries: 3, callbackData: 'session_reschedule' },
  SESSION_FOLLOW_UP: { to: 'client', tries: 3, callbackData: 'session_completed_followup' },
  SESSION_REMINDER: { to: 'client', tries: 3, callbackData: 'session_reminder' },
  OTP: { to: 'person', tries: 1, always: true, callbackData: 'phone_otp' },
  SAFETY_ALERT: { to: 'staff', tries: 1, always: true, optional: true },
  URGENT_TASK: { to: 'staff', tries: 1, always: true, optional: true },
  // The message after a workshop sign-up was only ever Meta's test message "hello_world".
  WORKSHOP_SIGN_UP: { to: 'person', tries: 1, internal: true },
});

function senderOf(type) {
  const { internal, optional } = TYPES[type];
  if (internal) return 'off';
  return env[`WHATSAPP_SEND_${type}`] || (optional && !env[`INTERAKT_TPL_${type}`] ? 'off' : 'interakt');
}

module.exports = { TYPES, senderOf };
