/**
 * Personal data and secrets out of log lines (story 13.3, AD-21; finding SB-14).
 *
 * redactValue(v)  a copy of any value with every sensitive key's value replaced by
 *                 '[redacted]' (the key stays), at any depth, and every string run through
 *                 redactText. Errors become { name, message, stack, code } first.
 * redactText(s)   email addresses, phone numbers, meeting links, Bearer tokens and JWTs in free text; an
 *                 address also as a web address writes it (name%40example.com).
 *                 The keys of a value are texts too: an address used as a field's name is hidden.
 *                 And the row that Postgres repeats in an error: see hideRow.
 *
 * Sensitive keys (any case, camelCase or snake_case): passwords, tokens, secrets, API keys,
 * credentials, the authorization / cookie headers, OTP codes, phone / mobile / WhatsApp
 * numbers, email addresses, person names and request bodies. Booleans are kept
 * (has_password: true says nothing), so are null and undefined.
 *
 * Used by utils/logger.js for every line it writes; nothing here writes anything.
 *
 * Bounded work (story 5.9). A visitor can put a long value in a log line (an address, an
 * order id), and Node answers nobody else while a line is made, so:
 *   - every pattern here takes time in step with the text's length, never with its square;
 *   - LIMITS caps one text, one key and one whole value. What is over is left out, never
 *     passed on unchecked, and '[cut: ...]' stands in its place. cutText() cuts before an
 *     email address, phone number or token that stands across the cut.
 *   - a line over the limits keeps its short facts: the long values get less room.
 * __tests__/redactLongText.test.js times every pattern in this file and utils/auditLogger.js,
 * and fails on one it does not know.
 */

const REDACTED = '[redacted]';

const LIMITS = Object.freeze({
  text: 20000, // characters of one text
  key: 256, // characters of one key
  totalText: 60000, // characters of all keys and texts in one value
  totalItems: 3000, // fields and list items in one value, at any depth
});
const CUT_ITEMS = '[cut: too many values to check]';
const CUT_KEY = '[cut]';
// A line over the limits is made again with less room (redactValue, fitText):
const LESS_ROOM = { items: 1000, fair: true };
const ROOMS = [{ text: 9000, items: 500 }, { text: 4000, items: 200 }, { text: 1000, items: 50 }];
const SHORT_TEXT = 200; // characters of a text that counts as a short fact
const MAX_SHARES = 8; // long values that share what is left at one time
const SEAM = 64; // characters of a long part of a message read next to the parts beside it
const LEFT_OUT = '\u0001'; // stands between them (joinsSecret)
const BLANK = /\s/; // given one character: the signs that trim() takes off
const PLACEHOLDER = /%[sdifjoOc]/; // of util.format

// Words that make a key sensitive wherever they appear in it (otp_code, clientPhone,
// x-koott-relay is matched whole below).
const SENSITIVE_WORDS = new Set([
  'password', 'passwords', 'passwd', 'pwd', 'secret', 'secrets', 'token', 'tokens',
  'authorization', 'cookie', 'cookies', 'otp', 'phone', 'phones', 'mobile', 'whatsapp',
  'email', 'emails', 'credential', 'credentials', 'apikey', 'signature',
]);
// The same words, found anywhere: a key without one is not split into words at all. Most keys
// have none, and splitting is most of the work. A test keeps the two lists the same.
const MAY_HOLD_WORD = /password|passwd|pwd|secret|token|authorization|cookie|otp|phone|mobile|whatsapp|email|credential|apikey|signature/;
// Whole keys (letters and digits only, lower case) that are sensitive.
const SENSITIVE_KEYS = new Set([
  'body', 'reqbody', 'requestbody', 'rawbody', 'payload', 'setcookie', 'xkoottrelay',
  'firstname', 'lastname', 'fullname', 'clientname', 'name', 'displayname', 'guardianname',
  'patientname', 'contactname', 'username', 'address', 'dob', 'dateofbirth', 'idtoken',
  'emergencycontact', // whom to call for a client (story 5.3)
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
  return MAY_HOLD_WORD.test(flat) && keyWords(key).some((w) => SENSITIVE_WORDS.has(w));
}

// EMAIL and JWT take a whole run of letters in one step, with or without the rest of an
// address or token after it; only a run that has the rest is replaced. Looking for the rest
// from every letter of the run is what made a long run slow.
const EMAIL = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}(\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*)?/g;
// 10 to 15 digits, optionally with a leading + and single spaces / hyphens between groups
// (+91 98765 43210, 98765-43210, 919876543210). Not part of a longer word, id, decimal or
// date-time: "2026-12-11 10:00" has a ':' after it, a UUID's groups have hex letters.
const PHONE = /(?<![\w.:/-])\+?\d(?:[ -]?\d){9,14}(?![\w:]|[./-]\w)/g;
// A meeting link lets whoever has it into the session.
const MEET_LINK = /(meet\.google\.com\/)[a-z0-9-]+/gi;
// An @ as a web address writes it, once (%40) or more often (%2540).
const WRITTEN_AT = /(%(?:25)*40)/;
const DOMAIN = /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

// Every character an email address or a token is made of, and those of a phone number.
const WORD_CHAR = /[A-Za-z0-9._%+\-@~/=]/;
const PHONE_CHAR = /[\d\s+-]/;

/**
 * A text over `max` characters: its start, less whatever may be the first part of an email
 * address, a phone number or a token that goes on after the cut, then the mark. Walks back
 * one character at a time: a pattern ending in $ would be slow here.
 */
function cutText(s, max = LIMITS.text) {
  if (s.length <= max) return s;
  let end = max;
  while (end > 0 && WORD_CHAR.test(s[end - 1])) end -= 1;
  while (end > 0 && PHONE_CHAR.test(s[end - 1])) end -= 1;
  return `${s.slice(0, end)}[cut: ${s.length} characters, too long to check]`;
}

/** `name%40example.com` in a run of letters without an @: hidden up to the end of the domain. */
function hideWrittenAt(run) {
  const parts = run.split(WRITTEN_AT); // text, %40, text, %40, text
  let out = '';
  let open = parts[0];
  for (let i = 1; i < parts.length; i += 2) {
    const domain = open && DOMAIN.exec(parts[i + 1]);
    if (domain) { out += REDACTED; open = parts[i + 1].slice(domain[0].length); } else open += parts[i] + parts[i + 1];
  }
  return out + open;
}

const ROW = 'Failing row contains (';
const KEY = 'ey ('; // "Key (a, b)=(x, y) already exists." and "... conflicts with existing key (a, b)=(x, y)."
const KEY_VALUES = ')=(';
const KEY_NAMES_MAX = 1000; // characters of a list of columns
// What stands behind the values of a key.
const KEY_ENDS = [') already exists', ') is not present in table', ') is still referenced from table', ') is duplicated', ') conflicts with '];

/**
 * A database error can repeat the row it refused: "Failing row contains (1, Meera, ...)." and
 * "Key (email)=(...) already exists.". The values go; the names of the columns and the rest stay.
 * A value is a text somebody typed and may hold any sign, also `).`, so the last possible end
 * counts and never the first; with no end (a text that was cut) all of it goes. No pattern and one
 * way through the text: each place is looked for from where the last one was found.
 */
function hideRow(s, cutAt = -1) {
  if (!s.includes(ROW) && !s.includes(KEY)) return s;
  const last = (sign) => (cutAt < 0 ? s.lastIndexOf(sign) : -1);
  const rowEnd = last(').');
  const keyEnd = Math.max(...KEY_ENDS.map(last));
  const stop = cutAt < 0 ? s.length : cutAt;
  let out = '';
  let done = 0;
  let row = s.indexOf(ROW);
  let key = s.indexOf(KEY);
  let values = 0;
  while (row >= 0 || key >= 0) {
    const isRow = row >= 0 && (key < 0 || row < key);
    let from;
    if (isRow) {
      from = row + ROW.length;
      row = s.indexOf(ROW, from);
    } else {
      const names = key + KEY.length;
      key = s.indexOf(KEY, names);
      if (values >= 0 && values < names) values = s.indexOf(KEY_VALUES, names);
      if (values < 0 || values - names > KEY_NAMES_MAX) continue;
      from = values + KEY_VALUES.length;
    }
    // Behind the end of the values before, or hidden already.
    if (from < done || from > stop || s.startsWith(`${REDACTED})`, from) || s.startsWith(`${REDACTED}[cut`, from)) continue;
    const end = [isRow ? rowEnd : keyEnd, rowEnd].find((at) => at >= from) ?? stop;
    out += s.slice(done, from) + REDACTED;
    done = end;
  }
  return out + s.slice(done);
}

const replaceAll = (s, cutAt) => hideRow(s, cutAt)
  .replace(BEARER, (m, scheme) => `${scheme} ${REDACTED}`)
  .replace(JWT, (m, rest) => (rest ? REDACTED : m))
  .replace(EMAIL, (m, rest) => (rest ? REDACTED : m.includes('40') ? hideWrittenAt(m) : m))
  .replace(MEET_LINK, `$1${REDACTED}`)
  .replace(PHONE, REDACTED);

function redactText(s, max = LIMITS.text) {
  if (typeof s !== 'string' || s === '') return s;
  const text = cutText(s, max);
  return replaceAll(text, text === s ? -1 : text.lastIndexOf('[cut: '));
}

function errorToObject(err) {
  const out = { name: err.name, message: err.message, stack: err.stack };
  if (err.code !== undefined) out.code = err.code;
  if (err.status !== undefined) out.status = err.status;
  if (err.statusCode !== undefined) out.statusCode = err.statusCode;
  if (err.cause instanceof Error) out.cause = { name: err.cause.name, message: err.cause.message };
  return out;
}

/**
 * What one whole value may still use of LIMITS.totalText and LIMITS.totalItems. `over` says
 * that something was left out for it. `fair` shares it out (copyShared below). `names` keeps the
 * names of the fields already read: with 20,000 of them, reading them twice is most of the work.
 */
const newBudget = ({ text = LIMITS.totalText, items = LIMITS.totalItems, fair = false, names = new Map() } = {}) => ({ text, items, fair, names, over: false });

function namesOf(value, { names }) {
  if (!names.has(value)) names.set(value, Object.keys(value));
  return names.get(value);
}

/** How much of `s` may be checked; takes that off the budget. */
function takeText(s, budget) {
  const max = Math.min(LIMITS.text, budget.text);
  if (s.length > max && max < LIMITS.text) budget.over = true;
  budget.text -= Math.min(s.length, max);
  return max;
}

function chargeKey(k, budget) {
  const length = Math.min(k.length, LIMITS.key);
  if (length > budget.text) budget.over = true;
  budget.text = Math.max(0, budget.text - length);
}
// Most keys are plain words; only one that can hold an address, a number or a token is read as a
// text. "Bearer x" has a blank, and so has a number written with blanks.
const MAY_HOLD_PERSONAL = /[@%\s]|\d(?:-?\d){9}|eyJ/;
const keyToShow = (k) => (k.length > LIMITS.key || MAY_HOLD_PERSONAL.test(k) ? redactText(k, LIMITS.key) : k);

/** Sets fields of `out` under the key to show. Hidden keys read the same: a second one gets a number. */
function fieldSetter(out) {
  let times = null; // the hidden names in use; most values have none
  return (k, v) => {
    const shown = keyToShow(k);
    if (shown === k && !(times && times.has(k))) { out[k] = v; return; }
    times = times || new Map();
    const n = (times.get(shown) ?? (Object.hasOwn(out, shown) ? 1 : 0)) + 1;
    const name = n > 1 ? `${shown} ${n}` : shown;
    times.set(shown, n).set(name, n);
    out[name] = v;
  };
}

/**
 * A copy of a list or an object's own fields, each value made by each(value, key, budget). A
 * key over LIMITS.key is redacted and cut. Stops as soon as the budget cannot hold it all:
 * `over` is then set, and the caller makes the whole copy again with a fair budget.
 */
function copyWithin(value, budget, each) {
  if (budget.fair) return copyShared(value, budget, each);
  const isList = Array.isArray(value);
  const keys = isList ? null : namesOf(value, budget);
  const size = isList ? value.length : keys.length;
  const out = isList ? [] : {};
  const set = isList ? null : fieldSetter(out);
  budget.items -= size;
  if (budget.items < 0) budget.over = true;
  for (let i = 0; i < size && !budget.over; i += 1) {
    if (!isList) {
      const k = keys[i];
      chargeKey(k, budget);
      set(k, each(value[k], k, budget));
    } else if (i in value) out[i] = each(value[i], undefined, budget);
    else out.length = i + 1; // a gap stays a gap
  }
  return out;
}

/**
 * The same copy for a value that is over the limits, so that a long value does not push the
 * short facts beside it (a status, a code, a time) out of the line: these come first, then
 * each long text, list and object gets a share of what is left. The order stays as it was.
 */
function copyShared(value, budget, each) {
  const isList = Array.isArray(value);
  const keys = isList ? null : namesOf(value, budget);
  const size = isList ? value.length : keys.length;
  const looked = Math.min(size, budget.items);
  const copies = new Array(looked); // by place; a place that got no room stays a gap
  const copy = (i, room) => {
    const k = isList ? undefined : keys[i];
    room.items -= 1;
    if (!isList) chargeKey(k, room);
    copies[i] = each(value[isList ? i : k], k, room);
  };
  const short = [];
  const long = [];
  for (let i = 0; i < looked; i += 1) {
    const v = value[isList ? i : keys[i]];
    const isLong = typeof v === 'string' ? v.length > SHORT_TEXT : v !== null && typeof v === 'object';
    (isLong ? long : short).push(i);
  }
  const kept = long.length ? { text: budget.text / 2, items: budget.items / 2 } : { text: 0, items: 0 };
  for (const i of short) {
    if (budget.text <= kept.text || budget.items <= kept.items) break;
    copy(i, budget);
  }
  long.forEach((i, n) => {
    const shares = Math.min(long.length - n, MAX_SHARES);
    const room = { ...budget, text: Math.floor(budget.text / shares), items: Math.floor(budget.items / shares) };
    if (room.text <= 0 || room.items <= 0) return;
    budget.text -= room.text;
    budget.items -= room.items;
    copy(i, room);
    budget.text += room.text; // what it did not use
    budget.items += room.items;
  });
  let left = size;
  const list = [];
  const out = {};
  const set = fieldSetter(out);
  copies.forEach((v, i) => { // steps over the gaps
    left -= 1;
    if (isList) list.push(v); else set(keys[i], v);
  });
  if (left && isList) list.push(CUT_ITEMS);
  if (left && !isList) out[CUT_KEY] = CUT_ITEMS;
  return isList ? list : out;
}

function redactWithin(value, budget, parentKey, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, takeText(value, budget));
  if (typeof value !== 'object') return value;
  if (depth > 10) return '[depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Error) return redactWithin(errorToObject(value), budget, 'err', depth + 1, seen);
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;
  if (Array.isArray(value)) return copyWithin(value, budget, (v, _, room) => redactWithin(v, room, parentKey, depth + 1, seen));
  return copyWithin(value, budget, (v, k, room) => {
    // Nobody reads a key over the limit in full, so its value is not trusted to be harmless.
    const sensitive = k.length > LIMITS.key || isSensitiveKey(k, parentKey);
    if (sensitive && v !== null && v !== undefined && typeof v !== 'boolean') return REDACTED;
    return redactWithin(v, room, k, depth + 1, seen);
  });
}

function redactValue(value, parentKey) {
  const budget = newBudget();
  const out = redactWithin(value, budget, parentKey);
  return budget.over ? redactWithin(value, newBudget({ ...LESS_ROOM, names: budget.names }), parentKey) : out;
}

/**
 * A finished text that came out over `max`: made again by render(budget) with less and less
 * room, shared fairly, until it fits.
 */
function fitText(render, max = LIMITS.text) {
  let text = '';
  for (const room of ROOMS) {
    text = render(newBudget({ ...room, fair: true }));
    if (text.length <= max) break;
  }
  return text;
}

/** The parts of a message (console.log's arguments), redacted within a fair budget. */
function redactParts(parts, budget) {
  const copies = redactWithin(parts, budget);
  return copies.length === parts.length ? copies : [CUT_ITEMS];
}

/** The two ends of a text, all that can read as one with what stands beside it. */
function endsOf(s) {
  if (s.length <= 2 * SEAM) return s;
  const bare = s.trim();
  const ends = bare.length <= 2 * SEAM ? bare : bare.slice(0, SEAM) + LEFT_OUT + bare.slice(-SEAM);
  return `${BLANK.test(s[0]) ? ' ' : ''}${ends}${BLANK.test(s[s.length - 1]) ? ' ' : ''}`;
}

const isOneWord = (s) => s.length > SEAM && [...s].every((c) => WORD_CHAR.test(c));

/**
 * Whether an email address, a phone number or a token may stand across two parts of a message, as
 * in console.log('tel 98765', '43210'). Redacted one by one the parts would show it, so such a
 * message is redacted whole and cut at its end. In doubt the answer is yes, and always when a
 * placeholder ('Bearer %s') puts a part inside the text: what then stands beside it is not looked at.
 */
function joinsSecret(parts, format) {
  if (parts.length < 2) return false;
  if (typeof parts[0] === 'string' && PLACEHOLDER.test(parts[0])) return true;
  const short = parts.map((p) => {
    if (typeof p === 'string') return endsOf(p);
    return p !== null && typeof p === 'object' && !(p instanceof Date) ? {} : p;
  });
  const joined = format(short);
  if (joined.length > LIMITS.text) return true;
  // A long word that goes on in the next part: too long to see here what it is.
  for (let at = joined.indexOf(LEFT_OUT); at >= 0; at = joined.indexOf(LEFT_OUT, at + 1)) {
    if (isOneWord(joined.slice(at + 1, at + 2 + SEAM)) || isOneWord(joined.slice(Math.max(0, at - 1 - SEAM), at))) return true;
  }
  const apart = short.map((p) => (typeof p === 'string' || typeof p === 'number' ? replaceAll(String(p)) : p));
  return replaceAll(joined) !== format(apart);
}

/**
 * The web address and the browser's name, as a row in the database may keep them (audit_logs and
 * security_logs): what somebody typed there (?email=..., ?search=...) is hidden, and they are cut.
 */
const hiddenUpTo = (max) => (v) => (typeof v === 'string' ? redactText(v, max) : v);
const webAddress = hiddenUpTo(2000);
const browserName = hiddenUpTo(1000);

/** An address without the words somebody searched for: they can be a person's name, which no rule recognises. */
const withoutSearch = (address) => String(address).replace(/([?&](?:search|query|q|name|term)=)[^&#]*/gi, `$1${REDACTED}`);

module.exports = {
  REDACTED, LIMITS, SENSITIVE_WORDS, redactText, redactValue, isSensitiveKey, errorToObject,
  newBudget, takeText, copyWithin, fitText, redactParts, joinsSecret, webAddress, browserName, withoutSearch, // utils/auditLogger.js and logger.js keep to the same limits
};
