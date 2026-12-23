/**
 * The list of passwords koott-b does not accept (story 5.10): fixed ones, and ones that hold a part
 * of the person's own email. The list is a secret setting, KNOWN_PASSWORD_RULES, never a line in this
 * repo; the sign-in and scripts/closeKnownPasswords.js read the same one.
 *
 *   ["example-one", "example:{email}"]
 *
 * (made up) counts for everyone; { "therapists": [], "clients": [], "staff": [], "everyone": [] }
 * keeps a list for each kind of account. A rule is a text with places for a part of the account's
 * email: {local} what is before the @, {local:N} its first N characters, {email} all of it. {{ and }}
 * stand for one brace.
 *
 * The sign-in tries every rule on every account. The script tries each kind's own rules and
 * everyone's, because each of its tries is slow on purpose.
 *
 *   parseRules(raw)                  { rules: { therapists, clients, staff, everyone } } or { problem }
 *                                    (never a value in the problem)
 *   followsRule(typed, emails, rules) does this typed password follow a rule for these emails?
 *   madeBy(rule, email)              the passwords the rule gives, in each letter case: as the
 *                                    email is, lower, upper, first letter upper
 *   isClosed(hash), closedHash()     the mark of an account whose listed password was closed. It is
 *                                    no bcrypt hash, so no password can match it
 */
const KINDS = Object.freeze(['therapists', 'clients', 'staff', 'everyone']);
const BCRYPT_BYTES = 72; // bcrypt reads no further

/** A rule as pieces: { text } or { part: 'local' | 'email', length }; null when it is malformed. */
function parseRule(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return null;
  const pieces = [];
  const token = /\{\{|\}\}|\{(local|email)(?::([1-9]\d?))?\}|[{}]|[^{}]+/g;
  for (const [all, part, length] of rule.matchAll(token)) {
    if (part) pieces.push({ part, length: length ? Number(length) : null });
    else if (all === '{' || all === '}') return null;
    else pieces.push({ text: all === '{{' || all === '}}' ? all[0] : all });
  }
  return pieces;
}

function parseRules(raw) {
  let given;
  try { given = JSON.parse(raw); } catch (_) { return { problem: 'not valid JSON' }; }
  const lists = Array.isArray(given) ? { everyone: given } : given;
  if (!lists || typeof lists !== 'object' || !Object.keys(lists).every((k) => KINDS.includes(k))
    || !Object.values(lists).every(Array.isArray)) {
    return { problem: `must be a list of rules, or lists of rules under ${KINDS.join(', ')}` };
  }
  const rules = Object.fromEntries(KINDS.map((k) => [k, (lists[k] || []).map(parseRule)]));
  const all = Object.values(rules).flat();
  if (!all.length) return { problem: 'holds no rule' };
  if (all.includes(null)) return { problem: 'holds a rule that is empty or has a wrong { }' };
  return { rules };
}

const allRules = (rules) => KINDS.flatMap((k) => rules[k]);
const cleanEmail = (email) => (typeof email === 'string' ? email.trim() : '');

/** The part of the email a piece stands for. */
function partOf(piece, email) {
  const from = piece.part === 'email' ? email : email.split('@')[0];
  return piece.length ? from.slice(0, piece.length) : from;
}

/** What bcrypt really reads of a password: its bytes and a zero, over and over, 72 in all. */
function keyOf(bytes) {
  const once = Buffer.concat([bytes, Buffer.from([0])]);
  const key = Buffer.alloc(BCRYPT_BYTES);
  for (let i = 0; i < BCRYPT_BYTES; i += 1) key[i] = once[i % once.length];
  return key;
}
const lower = (byte) => (byte >= 65 && byte <= 90 ? byte + 32 : byte);

/**
 * Compared as bcrypt reads them, so nothing typed can open an account and still look different here
 * (more characters after the 72nd byte, or the password twice with a zero character between).
 * The email's part counts in any letter case, the rule's own text only as it is written.
 */
function followsRule(typed, emails, rules) {
  if (typeof typed !== 'string' || !typed) return false;
  const key = keyOf(Buffer.from(typed, 'utf8'));
  let found = false;
  [...new Set(emails.map(cleanEmail).filter(Boolean))].forEach((email) => {
    allRules(rules).forEach((pieces) => {
      const texts = pieces.map((p) => Buffer.from(p.part ? partOf(p, email) : p.text, 'utf8'));
      const made = keyOf(Buffer.concat(texts));
      const loose = keyOf(Buffer.concat(texts.map((b, i) => Buffer.alloc(b.length, pieces[i].part ? 1 : 2))));
      if (key.every((byte, i) => byte === made[i] || (loose[i] === 1 && lower(byte) === lower(made[i])))) found = true;
    });
  });
  return found;
}

const CASES = [(s) => s.toLowerCase(), (s) => s, (s) => s.toUpperCase(), (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()];

function madeBy(pieces, email) {
  const from = cleanEmail(email);
  if (!from && pieces.some((p) => p.part)) return [];
  return [...new Set(CASES.map((turn) => pieces.map((p) => (p.part ? turn(partOf(p, from)) : p.text)).join('')))];
}

const CLOSED = '!closed:known-password:';
const isClosed = (hash) => typeof hash === 'string' && hash.startsWith(CLOSED);
const closedHash = (now = new Date()) => `${CLOSED}${now.toISOString().slice(0, 10)}`;

/** The rules now (empty lists when the setting is unset, on a laptop or the demo). */
let read = { raw: null, rules: null };
const NONE = Object.freeze(Object.fromEntries(KINDS.map((k) => [k, []])));
function currentRules() {
  const raw = require('../config/env').KNOWN_PASSWORD_RULES;
  if (!raw) return NONE;
  if (read.raw !== raw) read = { raw, rules: parseRules(raw).rules || NONE };
  return read.rules;
}

module.exports = { KINDS, parseRules, followsRule, madeBy, isClosed, closedHash, currentRules };
