/**
 * A therapist's private notes on a session, and the answers that must not carry them
 * (story 11.1, requirements 3 and 6; SB-05, SB-16; AD-14).
 *
 * "Private notes" are (Assumed 2026-12-11, as the therapist completion stores them and
 * koott-f's getSessionCompletionFields reads them):
 *   - sessions.summary_notes, or else
 *   - the part of sessions.session_notes before the last REPORT_SEPARATOR (notes saved before
 *     story 5.2 can hold that line themselves), or else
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
 *       opts.staff: true                staff answers: session_notes is not left out but
 *                                       answered as staffSessionNotes(row), i.e. what a staff
 *                                       member saw before minus the private notes (the SB-05
 *                                       hold keeps today's Edit session form minus private notes)
 *       opts.client: true               client answers: no part of the report (null; story 5.2) and
 *                                       none of CARE_TEAM_ONLY; session_notes only while it is the
 *                                       note of an open booking, else ''
 *       opts.answers: false             leaves out CARE_TEAM_ONLY alone (staff who do not run sessions)
 *       opts.flag: true                 adds has_private_notes: true|false (therapist answers)
 *       opts.finance: true              also leaves out FINANCE_HIDDEN and CARE_TEAM_ONLY, and ends the
 *                                       report before the first heading for the team (story 5.2)
 *       (every option but client)       also leaves out booking_for (story 3.14: who a session is
 *                                       for is answered to the client only)
 *   staffSessionNotes(row)              session_notes minus the private part: the report part
 *                                       after the separator ('' when none)
 *   staffEditedSessionNotes(stored, text) what a staff edit of session_notes stores: the
 *                                       stored private notes untouched + separator + new text
 *   deepWithoutPrivateNotes(body, opts) the same for every session-like object in a body
 *   answersWithoutPrivateNotes(opts)    Express middleware: every res.json body of the router. A
 *                                       finance login gets finance's answers wherever it asks.
 *   answersByReader()                   the same for the routers that clients share with others: by who
 *                                       asks; nobody signed in gets what a client gets
 *   composeSessionNotes(notes, report)  what the therapist completion stores
 *   asNotesPart(text)                   a text as it stands inside session_notes: a line that reads as
 *                                       the separator is changed, so only koott-b's own one splits it
 *   keepPrivate(row)                    what to store as well when a session leaves "completed" (utils/bookingGuard.js does)
 *   reportForOthers(row)                what another therapist reads of the report: the message to
 *                                       other therapists alone (the user, 23 December 2026)
 *   REPORT_SEPARATOR, FINANCE_HIDDEN, CARE_TEAM_ONLY
 */
const { visiblePart, hasTeamPart } = require('./sessionReport');

const REPORT_SEPARATOR = '\n\n--- Report ---\n';

/**
 * No finance screen shows these (story 11.1, requirement 3). `summary`, `session_summary` and
 * `report` stay: finance's Edit session form (koott-f AdminEditSessionModal) shows and sends
 * them back, so leaving them out would show blank fields and the save would wipe them.
 */
const FINANCE_HIDDEN = ['feedback', 'client_feedback'];

/**
 * The answers of a completion and the facts about the person (story 5.2): for the therapist and the
 * staff who work with sessions, not for the client and not for finance.
 */
const CARE_TEAM_ONLY = {
  session: ['client_status', 'condition', 'concern_duration', 'therapy_trigger', 'therapy_awareness', 'tried_therapy_before',
    'therapy_hesitation', 'client_opening_statement', 'to_operation', 'therapist_session_sequence', 'sheet_synced_at'],
  client: ['sex', 'pronouns', 'age', 'age_group', 'location', 'partner_sex', 'partner_age_group', 'partner_location'],
};

/** Keys that make an object a session row (or a row carrying a session's clinical fields). */
const NOTE_KEYS = ['summary_notes', 'session_notes'];
const SESSION_MARKERS = [...NOTE_KEYS, 'session_summary', 'scheduled_date', 'client_feedback', 'to_operation', 'therapist_session_sequence'];
/** Keys that only a row of `clients` has. */
const CLIENT_MARKERS = ['pronouns', 'partner_sex', 'partner_age_group', 'partner_location'];

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const textOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const asNotesPart = (text) => (typeof text === 'string' ? text.replace(/^--- Report ---[ \t]*$/gm, '- Report -') : text);

/** session_notes split at the last separator: { hasSeparator, before, after } (trimmed, or null). */
function splitSessionNotes(sessionNotes) {
  if (typeof sessionNotes !== 'string' || !sessionNotes) return { hasSeparator: false, before: null, after: null };
  const idx = sessionNotes.lastIndexOf(REPORT_SEPARATOR);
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
  return [textOrNull(row.report), textOrNull(asNotesPart(row.report))].includes(before) ? null : before;
}

/** The session's private notes, or null. */
function privateNotesOf(row) {
  if (!row || typeof row !== 'object') return null;
  return textOrNull(row.summary_notes) || privatePartOfSessionNotes(row);
}

/** The session_notes a therapist completion stores: notes, the separator, the report. */
function composeSessionNotes(notes, report) {
  const n = textOrNull(asNotesPart(notes));
  const r = textOrNull(asNotesPart(report));
  if (n && r) return `${n}${REPORT_SEPARATOR}${r}`;
  return n || r || null;
}

/**
 * What a staff member sees of session_notes: everything except the private part. On a session
 * whose notes hold the separator, the report part after it ('' when none); on a completed
 * session without one, '' when the text is private notes, the text itself when it is the
 * report (a report-only completion); booking notes on an open session as they are.
 */
function staffSessionNotes(row) {
  if (!row || typeof row.session_notes !== 'string') return row ? row.session_notes : row;
  const { hasSeparator, after } = splitSessionNotes(row.session_notes);
  if (hasSeparator) return after || '';
  if (row.status !== 'completed') return row.session_notes;
  return privatePartOfSessionNotes(row) ? '' : row.session_notes;
}

/**
 * The session_notes a staff edit stores on a session whose notes are the therapist's: the
 * stored private notes, untouched, then the separator and the staff text (which replaces only
 * the report part). An empty text keeps what is stored (returns undefined: write nothing).
 */
function staffEditedSessionNotes(stored, text) {
  if (!textOrNull(text)) return undefined;
  return composeSessionNotes(privatePartOfSessionNotes(stored), text);
}

/** For a session that leaves "completed": { session_notes } when its private notes would now read as a booking note, else {}. */
function keepPrivate(row) {
  const alone = !splitSessionNotes(row?.session_notes).hasSeparator && privatePartOfSessionNotes(row);
  return alone ? { session_notes: `${alone}${REPORT_SEPARATOR}` } : {};
}

/** Private notes that stand in front of the report, in whatever spelling, are cut as well. */
function reportForOthers(row) {
  const text = textOrNull(row?.report) || splitSessionNotes(row?.session_notes).after || '';
  return textOrNull(visiblePart(text.split(/^[ \t]*-{2,}[ \t]*Report[ \t]*-{2,}[ \t]*$/im).pop()));
}

/** The note of an open booking, or '': once there is a report, no part of session_notes is the client's. */
function clientSessionNotes(row) {
  const { hasSeparator } = splitSessionNotes(row.session_notes);
  return hasSeparator || row.status === 'completed' || textOrNull(row.report) || hasTeamPart(row.session_notes) ? '' : row.session_notes;
}

function withoutPrivateNotes(row, { flag = false, finance = false, staff = false, client = false, answers = true } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = { ...row };
  if (NOTE_KEYS.some((k) => has(row, k))) {
    if (flag) out.has_private_notes = Boolean(privateNotesOf(row));
    delete out.summary_notes;
    if (has(row, 'session_notes') && typeof row.session_notes === 'string') {
      const { hasSeparator, after } = splitSessionNotes(row.session_notes);
      if (hasSeparator && !textOrNull(out.report) && after) out.report = after;
      if (client) out.session_notes = clientSessionNotes(row);
      else if (staff) out.session_notes = staffSessionNotes(row);
      else if (hasSeparator || row.status === 'completed') delete out.session_notes;
    }
  }
  const isSession = SESSION_MARKERS.some((k) => has(row, k));
  if (finance && isSession) FINANCE_HIDDEN.forEach((k) => { delete out[k]; });
  if (client || finance || !answers) {
    if (isSession) CARE_TEAM_ONLY.session.forEach((k) => { delete out[k]; });
    if (CLIENT_MARKERS.some((k) => has(row, k))) CARE_TEAM_ONLY.client.forEach((k) => { delete out[k]; });
  }
  if (client || finance) {
    const seen = client ? () => null : visiblePart;
    ['report', 'session_report', ...(client ? [] : ['session_notes'])].forEach((k) => { if (typeof out[k] === 'string') out[k] = seen(out[k]); });
  }
  // Who a session is for (a third person's name and age, story 3.14): only the client's own
  // answers carry it; staff and therapist answers leave it out (held: the story's Notes).
  if (!client && has(row, 'booking_for')) delete out.booking_for;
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
const answering = (optsFor) => (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(deepWithoutPrivateNotes(body, optsFor(String(req.user?.role || '').toLowerCase())));
  next();
};
/** Who works with the answers of a completion. Other staff (HR, marketing) see sessions as before, without them. */
const CARE_TEAM = ['psychologist', 'operations', 'admin', 'superadmin'];
const forStaff = (role) => (role === 'finance' ? { finance: true } : { answers: CARE_TEAM.includes(role) });
const answersWithoutPrivateNotes = (opts = {}) => answering((role) => (role ? { ...opts, ...forStaff(role), finance: Boolean(opts.finance) || role === 'finance' } : opts));
const answersByReader = () => answering((role) => {
  if (!role || role === 'client') return { client: true };
  return role === 'psychologist' ? { flag: true } : { staff: true, ...forStaff(role) };
});

module.exports = {
  REPORT_SEPARATOR,
  FINANCE_HIDDEN,
  CARE_TEAM_ONLY,
  splitSessionNotes,
  asNotesPart,
  keepPrivate,
  reportForOthers,
  privatePartOfSessionNotes,
  privateNotesOf,
  composeSessionNotes,
  staffSessionNotes,
  staffEditedSessionNotes,
  withoutPrivateNotes,
  deepWithoutPrivateNotes,
  answersWithoutPrivateNotes,
  answersByReader,
};
