/**
 * Who a session is for when the client books for someone else (story 3.14, requirement 4; B4).
 * Stored as one jsonb on the payment and copied to the session (migration 0049); null when the
 * client books for themself ("Myself"). It is a third person's name and age: never logged
 * (utils/redact.js redacts the key), and only the client's own reads answer it (staff and
 * therapist answers drop it: utils/privateNotes.js; held, see the story's Notes).
 *
 *   parseBookingFor(input)   { value } with value null (no bookingFor) or { name, relationship,
 *                            age }, trimmed; or { error } for anything else:
 *                              name          text, 1–80 characters after trimming
 *                              relationship  text, 1–40 characters after trimming (free text;
 *                                            the choices a client picks from are koott-f's copy)
 *                              age           a whole number 0–120 (a number, or digits as text)
 *   bookingForAnswer(stored) { name, relationship, age } or null, for an answer
 *   INVALID_MESSAGE, INVALID_CODE
 */
const INVALID_CODE = 'BOOKING_FOR_INVALID';
const INVALID_MESSAGE = 'Check the name, relationship and age, then try again.';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Characters as a person counts them (code points), so a Malayalam name is not cut short. */
const length = (s) => [...s].length;

function text(v, max) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return length(t) >= 1 && length(t) <= max ? t : null;
}

function wholeAge(v) {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\s*\d{1,3}\s*$/.test(v)) n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 120 ? n : null;
}

function parseBookingFor(input) {
  if (input === undefined || input === null) return { value: null };
  if (!isPlainObject(input)) return { error: INVALID_MESSAGE };
  const name = text(input.name, 80);
  const relationship = text(input.relationship, 40);
  const age = wholeAge(input.age);
  if (name === null || relationship === null || age === null) return { error: INVALID_MESSAGE };
  return { value: { name, relationship, age } };
}

/** What an answer carries: the three fields, or null (nothing stored, or not an object). */
function bookingForAnswer(stored) {
  if (!isPlainObject(stored)) return null;
  const age = Number.isInteger(stored.age) ? stored.age : wholeAge(stored.age);
  return {
    name: typeof stored.name === 'string' ? stored.name : null,
    relationship: typeof stored.relationship === 'string' ? stored.relationship : null,
    age,
  };
}

module.exports = { INVALID_CODE, INVALID_MESSAGE, parseBookingFor, bookingForAnswer };
