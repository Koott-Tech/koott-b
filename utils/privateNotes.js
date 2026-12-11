/**
 * A therapist's private notes on a session, and the answers that must not carry them
 * (story 11.1, requirements 3 and 6; SB-05, SB-16; AD-14).
 *
 * "Private notes" are (Assumed 2026-12-11, as the therapist completion stores them and
 * koott-f's getSessionCompletionFields reads them):
 *   - sessions.summary_notes, or else
 *   - the part of sessions.session_notes before REPORT_SEPARATOR, or else
 *   - all of session_notes on a completed session that has no separator (unless that text
 *     is the session's report: a report-only completion stores it there).
 * The part after the separator is the report ("Message to Operations"), also in `report`.
 * On a session that is not completed, session_notes without a separator is booking notes
 * (admin and Operations bookings write their notes there) and is not private.
 *
 *   privateNotesOf(row)                 the private notes (trimmed) or null
 *   withoutPrivateNotes(row, opts)      a copy without summary_notes and without the private
 *                                       part of session_notes (session_notes is left out when
 *                                       it holds a separator or the session is completed; its
 *                                       report part still arrives as `report`)
 *       opts.flag: true                 adds has_private_notes: true|false (therapist answers)
 *       opts.finance: true              also leaves out FINANCE_HIDDEN (finance answers)
 *   deepWithoutPrivateNotes(body, opts) the same for every session-like object in a body
 *   answersWithoutPrivateNotes(opts)    Express middleware: every res.json body of the router
 *   composeSessionNotes(notes, report)  what the therapist completion stores
 *   REPORT_SEPARATOR, FINANCE_HIDDEN
 */
const REPORT_SEPARATOR = '\n\n--- Report ---\n';

/** No finance screen shows these (story 11.1, requirement 3). */
const FINANCE_HIDDEN = ['summary', 'session_summary', 'report', 'feedback', 'client_feedback'];

/** Keys that make an object a session row (or a row carrying a session's clinical fields). */
const NOTE_KEYS = ['summary_notes', 'session_notes'];
const SESSION_MARKERS = [...NOTE_KEYS, 'session_summary', 'scheduled_date', 'client_feedback'];

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const textOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** session_notes split at the separator: { hasSeparator, before, after } (trimmed, or null). */
function splitSessionNotes(sessionNotes) {
  if (typeof sessionNotes !== 'string' || !sessionNotes) return { hasSeparator: false, before: null, after: null };
  const idx = sessionNotes.indexOf(REPORT_SEPARATOR);
  if (idx < 0) return { hasSeparator: false, before: textOrNull(sessionNotes), after: null };
  return {
    hasSeparator: true,
    before: textOrNull(sessionNotes.slice(0, idx)),
    after: textOrNull(sessionNotes.slice(idx + REPORT_SEPARATOR.length)),
  };
}

/**
 * The private part of session_notes alone (not summary_notes), or null. A completion that
 * sent a report and no notes stored the report alone in session_notes (and in `report`):
 * that text is the report, not private notes.
 */
function privatePartOfSessionNotes(row) {
  if (!row) return null;
  const { hasSeparator, before } = splitSessionNotes(row.session_notes);
  if (hasSeparator) return before;
  if (row.status !== 'completed' || !before) return null;
  return before === textOrNull(row.report) ? null : before;
}

/** The session's private notes, or null. */
function privateNotesOf(row) {
  if (!row || typeof row !== 'object') return null;
  return textOrNull(row.summary_notes) || privatePartOfSessionNotes(row);
}

/** The session_notes a therapist completion stores: notes, the separator, the report. */
function composeSessionNotes(notes, report) {
  const n = textOrNull(notes);
  const r = textOrNull(report);
  if (n && r) return `${n}${REPORT_SEPARATOR}${r}`;
  return n || r || null;
}

function withoutPrivateNotes(row, { flag = false, finance = false } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = { ...row };
  if (NOTE_KEYS.some((k) => has(row, k))) {
    if (flag) out.has_private_notes = Boolean(privateNotesOf(row));
    delete out.summary_notes;
    if (has(row, 'session_notes') && typeof row.session_notes === 'string') {
      const { hasSeparator, after } = splitSessionNotes(row.session_notes);
      if (hasSeparator) {
        delete out.session_notes;
        if (!textOrNull(out.report) && after) out.report = after;
      } else if (row.status === 'completed') {
        delete out.session_notes;
      }
    }
  }
  if (finance && SESSION_MARKERS.some((k) => has(row, k))) FINANCE_HIDDEN.forEach((k) => { delete out[k]; });
  return out;
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && !(v instanceof Date) && !Buffer.isBuffer(v);

/** Every session-like object in a JSON body, at any depth (12 levels). */
function deepWithoutPrivateNotes(value, opts = {}, depth = 0) {
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((v) => deepWithoutPrivateNotes(v, opts, depth + 1));
  if (!isPlain(value)) return value;
  const walked = {};
  Object.entries(value).forEach(([k, v]) => { walked[k] = deepWithoutPrivateNotes(v, opts, depth + 1); });
  return withoutPrivateNotes(walked, opts);
}

/** Router middleware: every JSON answer leaves without private notes. */
const answersWithoutPrivateNotes = (opts = {}) => (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(deepWithoutPrivateNotes(body, opts));
  next();
};

module.exports = {
  REPORT_SEPARATOR,
  FINANCE_HIDDEN,
  splitSessionNotes,
  privatePartOfSessionNotes,
  privateNotesOf,
  composeSessionNotes,
  withoutPrivateNotes,
  deepWithoutPrivateNotes,
  answersWithoutPrivateNotes,
};
