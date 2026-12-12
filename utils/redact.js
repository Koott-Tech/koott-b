/**
 * Personal data and secrets out of log lines (story 13.3, AD-21; finding SB-14).
 *
 * redactValue(v)  a copy of any value with every sensitive key's value replaced by
 *                 '[redacted]' (the key stays), at any depth, and every string run through
 *                 redactText. Errors become { name, message, stack, code } first.
 * redactText(s)   email addresses, phone numbers, Bearer tokens and JWTs in free text.
 *
 * Sensitive keys (any case, camelCase or snake_case): passwords, tokens, secrets, API keys,
 * credentials, the authorization / cookie headers, OTP codes, phone / mobile / WhatsApp
 * numbers, email addresses, person names and request bodies. Booleans are kept
 * (has_password: true says nothing), so are null and undefined.
 *
 * Used by utils/logger.js for every line it writes; nothing here writes anything.
 */

const REDACTED = '[redacted]';

// Words that make a key sensitive wherever they appear in it (otp_code, clientPhone,
// x-koott-relay is matched whole below).
const SENSITIVE_WORDS = new Set([
  'password', 'passwords', 'passwd', 'pwd', 'secret', 'secrets', 'token', 'tokens',
  'authorization', 'cookie', 'cookies', 'otp', 'phone', 'phones', 'mobile', 'whatsapp',
  'email', 'emails', 'credential', 'credentials', 'apikey', 'signature',
]);
// Whole keys (letters and digits only, lower case) that are sensitive.
const SENSITIVE_KEYS = new Set([
  'body', 'reqbody', 'requestbody', 'rawbody', 'payload', 'setcookie', 'xkoottrelay',
  'firstname', 'lastname', 'fullname', 'clientname', 'name', 'displayname', 'guardianname',
  'patientname', 'contactname', 'username', 'address', 'dob', 'dateofbirth', 'idtoken',
  'bookingfor', // who a session is for when not the client: a name, relationship and age (story 3.14)
]);
// Keys that look sensitive by the rules above but hold no personal data and are needed to
// read a log line: an error's name ('TypeError'), a job's or event's name.
const SAFE_KEYS = new Set(['errname', 'errorname', 'jobname', 'eventname']);

function keyWords(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveKey(key, parentKey) {
  const flat = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SAFE_KEYS.has(flat)) return false;
  // An error's own name stays readable ({ err: { name: 'TypeError' } }); a `name` anywhere
  // else (a person's name) does not.
  if (flat === 'name' && /^(err|error|cause)$/i.test(String(parentKey || ''))) return false;
  if (SENSITIVE_KEYS.has(flat)) return true;
  return keyWords(key).some((w) => SENSITIVE_WORDS.has(w));
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
// 10 to 15 digits, optionally with a leading + and single spaces / hyphens between groups
// (+91 98765 43210, 98765-43210, 919876543210). Not part of a longer word, id, decimal or
// date-time: "2026-12-11 10:00" has a ':' after it, a UUID's groups have hex letters.
const PHONE = /(?<![\w.:/-])\+?\d(?:[ -]?\d){9,14}(?![\w:]|[./-]\w)/g;

function redactText(s) {
  if (typeof s !== 'string' || s === '') return s;
  return s
    .replace(BEARER, (m, scheme) => `${scheme} ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(EMAIL, REDACTED)
    .replace(PHONE, REDACTED);
}

function errorToObject(err) {
  const out = { name: err.name, message: err.message, stack: err.stack };
  if (err.code !== undefined) out.code = err.code;
  if (err.status !== undefined) out.status = err.status;
  if (err.statusCode !== undefined) out.statusCode = err.statusCode;
  if (err.cause instanceof Error) out.cause = { name: err.cause.name, message: err.cause.message };
  return out;
}

function redactValue(value, parentKey, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (depth > 10) return '[depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Error) return redactValue(errorToObject(value), 'err', depth + 1, seen);
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, parentKey, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k, parentKey) && v !== null && v !== undefined && typeof v !== 'boolean') {
      out[k] = REDACTED;
    } else {
      out[k] = redactValue(v, k, depth + 1, seen);
    }
  }
  return out;
}

module.exports = { REDACTED, redactText, redactValue, isSensitiveKey, errorToObject };
