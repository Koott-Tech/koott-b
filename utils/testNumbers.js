/**
 * The numbers that take a fixed code instead of a real one (PHONE_OTP_TEST_NUMBERS), and the range from which
 * scripts/beta/settings.js makes them for the beta.
 *
 * India keeps no range free for examples, as Britain does (+44 7700 900000 to 900999). Taken here:
 * +91 30 and eight more digits. Indian mobile numbers begin with 6, 7, 8 or 9, and no area code is 30:
 * Google's list of numbers knows no kind of line for it (libphonenumber-js, its full table), while the short
 * table, which koott-b asks, takes ten digits from 2 to 9. Nobody promises that it stays so; that is why
 * nothing is sent to them (utils/whatsapp).
 */
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const env = require('../config/env');

/** Any user-typed number -> E.164 ("+919876543210"), or null. Bare 10 digits = India. */
function normalizePhone(raw) {
  const cleaned = String(raw || '').trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  const candidate = /^\d{10}$/.test(cleaned) ? `+91${cleaned}` : (cleaned.startsWith('+') ? cleaned : `+${cleaned}`);
  const parsed = parsePhoneNumberFromString(candidate);
  return parsed && parsed.isValid() ? parsed.number : null;
}

const START = '+9130';
const isMadeUp = (phone) => /^\+9130\d{8}$/.test(String(phone));
const isTestNumber = (phone) => String(env.PHONE_OTP_TEST_NUMBERS || '').split(',').map(normalizePhone).filter(Boolean).includes(phone);
/** Nothing may be sent there. In production no number is listed, and every number is a person's. */
const sendsNothing = (phone) => env.KOOTT_ENV !== 'production' && (isMadeUp(phone) || isTestNumber(phone));

module.exports = { START, normalizePhone, isMadeUp, isTestNumber, sendsNothing };
