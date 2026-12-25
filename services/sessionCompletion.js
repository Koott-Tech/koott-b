/**
 * Completing a session, by its therapist or by an admin (story 5.2): both routes save by the same
 * rules here, and the forms are filled from here.
 *
 *   readCompletion(body)               { day, unchanged } or { refused: { message, ...extra } } (400)
 *   saveCompletion(session, body, { day, unchanged, by, reread, patch })
 *       → { ok: true, row } | { ok: false, already: true } | { ok: false, gone: true } | a refusal
 *         of utils/bookingGuard.js
 *       by: 'therapist' or 'admin' (only how private notes are stored differs)
 *       reread: () => the session as it is now, or null. It is read again when somebody changed it
 *         meanwhile, so their text is joined and not overwritten, and only one completion is saved
 *   saveClientDetails(clientId, body, unchanged)   → the names of details that stayed as stored
 *   clientDetailsOf(client)            the eight details as every form gets them
 *   prefillFor(session)                the answer of GET …/completion-prefill
 *   storedParts(session)               { message, operations, opening, attachments } as stored
 *   editedTexts(session, { report, session_notes }, { finance, therapistNotes })
 *                                      what Edit booking writes for these two: there an empty report
 *                                      is on purpose, but finance replaces only the part it sees
 *
 *   summaryInBoth(session, patch)      an edit of the client's summary, for both columns that hold it
 *   replacesTexts(session, patch)      a staff edit would replace a completed session's text
 *   changesStoredText(session, patch)  it would change a text that is there, whatever the status
 *   holdsTherapistTexts(session)       it holds private notes or answers: it keeps its therapist
 *
 * Nothing here blanks a stored value: missing, empty and spaces are the same, "not answered".
 * Logs carry ids and codes only.
 */
const { supabaseAdmin } = require('../config/supabase');
const { todayIst, istDayOf, isYmd } = require('../utils/istDate');
const { changeSession } = require('../utils/bookingGuard');
const { nextStamp } = require('../utils/settledSession');
const { REPORT_SEPARATOR, splitSessionNotes, composeSessionNotes, asNotesPart, privateNotesOf, staffSessionNotes, staffEditedSessionNotes } = require('../utils/privateNotes');
const { readReport, writeReport, joinReports, attachmentsOf, visiblePart, withVisiblePart } = require('../utils/sessionReport');

const INTAKE = ['condition', 'concern_duration', 'therapy_trigger', 'therapy_awareness', 'tried_therapy_before',
  'therapy_hesitation', 'client_opening_statement'];
/** The name in the request → the column of clients. */
const DETAILS = {
  client_sex: 'sex',
  client_pronouns: 'pronouns',
  client_age: 'age',
  client_age_group: 'age_group',
  client_location: 'location',
  partner_sex: 'partner_sex',
  partner_age_group: 'partner_age_group',
  partner_location: 'partner_location',
};
const DETAIL_COLUMNS = `${Object.values(DETAILS).join(', ')}, gender`;
const MAX_TRIES = 6;

/** A sent or stored value as text; '' for nothing, spaces, and anything that is no text or number. */
const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const orNull = (v) => text(v) || null;

function completionDay(value) {
  if (value === undefined || value === null || value === '') return { day: todayIst() };
  if (!isYmd(value)) return { code: 'COMPLETION_DATE_INVALID', message: 'Please give the completion date as a day, such as 2027-01-31.' };
  if (value > todayIst()) return { code: 'COMPLETION_DATE_IN_FUTURE', message: 'The completion date cannot be after today.' };
  return { day: value };
}

function readCompletion(body) {
  const { day, code, message } = completionDay(body.completion_date);
  if (!day) return { refused: { message, code, errors: { completion_date: message } } };
  const list = body.unchanged ?? [];
  if (!Array.isArray(list) || !list.every((v) => typeof v === 'string')) return { refused: { message: 'unchanged must be a list of names.', code: 'UNCHANGED_INVALID' } };
  return { day, unchanged: new Set(list) };
}

/** The stored report: an older session may hold it, or a part of it, only in session_notes. */
const reportText = (s) => text(s.report) || splitSessionNotes(s.session_notes).after || '';
const storedReport = (s) => joinReports(readReport(splitSessionNotes(s.session_notes).after || ''), readReport(text(s.report)));

/** The stored parts, with the columns where the report has no such part. */
function storedParts(s) {
  const parts = storedReport(s);
  return { ...parts, operations: parts.operations || text(s.to_operation), opening: parts.opening || text(s.client_opening_statement) };
}

function editedTexts(session, { report, session_notes: notes }, { finance = false, therapistNotes = false } = {}) {
  const patch = {};
  const { hasSeparator, before, after } = splitSessionNotes(session.session_notes);
  const old = reportText(session);
  if (notes !== undefined) {
    if (!therapistNotes) patch.session_notes = (finance ? withVisiblePart(session.session_notes, notes) : notes) || null;
    else if (text(notes)) {
      const edited = staffEditedSessionNotes(session, finance ? withVisiblePart(staffSessionNotes(session), notes) : notes);
      if (edited !== session.session_notes) patch.session_notes = edited;
    }
  }
  if (report === undefined) return patch;
  patch.report = (finance ? withVisiblePart(old, report) : report) || null;
  // The same texts stand in two columns, and in session_notes: they follow what was changed here.
  const [was, now] = [readReport(old), readReport(patch.report)];
  if (was.operations !== now.operations) patch.to_operation = now.operations || null;
  if (was.opening !== now.opening) patch.client_opening_statement = now.opening || null;
  if (!('session_notes' in patch) && old && text(patch.report) !== old) {
    const inNotes = asNotesPart(old);
    if (hasSeparator && [old, inNotes].includes(after)) patch.session_notes = `${asNotesPart(before || '')}${REPORT_SEPARATOR}${asNotesPart(text(patch.report))}`;
    else if (!hasSeparator && [old, inNotes].includes(before)) patch.session_notes = asNotesPart(patch.report);
  }
  return patch;
}

/**
 * A completion writes the client's summary to `summary` and to `session_summary`, and clients are shown
 * `summary` first. While both hold the same text, an edit of one is an edit of both, emptying included.
 * Two different texts (`summary` can be the calendar title) stay apart.
 */
function summaryInBoth(session, patch) {
  const stored = text(session.summary);
  if (!stored || stored !== text(session.session_summary)) return patch;
  const edited = ['summary', 'session_summary'].filter((c) => c in patch && text(patch[c]) !== stored);
  return edited.length === 1 ? { ...patch, summary: patch[edited[0]], session_summary: patch[edited[0]] } : patch;
}

const TEXTS = ['summary', 'session_summary', 'report', 'session_notes'];
/**
 * True when a staff edit would replace or empty a text that a completed session holds. Without the
 * status its form was loaded with, that text may be the therapist's, saved while the form was open.
 */
const replacesTexts = (session, patch) => session.status === 'completed'
  && TEXTS.some((c) => c in patch && text(session[c]) && text(patch[c]) !== text(session[c]));

/**
 * The same for finance, on every session. A text counts as there wherever it is read from. What finance
 * is not shown (private notes, the parts for Koott's team) does not count: it stays as it is.
 */
function changesStoredText(session, patch) {
  const stored = {
    summary: text(session.summary) || text(session.session_summary), session_summary: text(session.session_summary) || text(session.summary),
    report: visiblePart(reportText(session)), session_notes: visiblePart(text(staffSessionNotes(session))),
  };
  const next = {
    ...patch, report: visiblePart(text(patch.report)),
    session_notes: visiblePart(text(staffSessionNotes({ ...session, ...patch, status: session.status }))),
  };
  return TEXTS.some((c) => c in patch && stored[c] && text(next[c]) !== stored[c]);
}

/** The answers, texts and private notes a completion leaves in a session. */
const HELD = ['client_status', ...INTAKE, 'to_operation', 'therapist_session_sequence', 'summary', 'session_summary', 'report'];
/** True when the session holds what its therapist wrote: it is not given to another one. */
const holdsTherapistTexts = (session) => Boolean(privateNotesOf(session)) || splitSessionNotes(session.session_notes).hasSeparator
  || HELD.some((c) => text(session[c]));

const REPORT_NAMES = { message: 'message_to_therapists', operations: 'message_to_operations', opening: 'client_opening_statement' };

/** What the completion writes for the answers, the summary and the report. */
function answersPatch(session, body, unchanged, by) {
  const patch = {};
  const put = (column, sent, stored, name = column) => {
    const value = text(stored) && (!sent || unchanged.has(name)) ? text(stored) : sent;
    if (value) patch[column] = value;
    return value;
  };
  put('client_status', text(body.client_status), session.client_status);
  if (patch.client_status) patch.therapist_session_sequence = /^new$/i.test(patch.client_status) ? 'first' : 'followup';
  INTAKE.filter((f) => f !== 'client_opening_statement').forEach((f) => put(f, text(body[f]), session[f]));

  const summary = put('summary', text(body.summary) || text(body.session_summary), text(session.summary) || session.session_summary);
  if (summary) patch.session_summary = summary;

  const sent = readReport(text(body.report));
  sent.operations = text(body.message_to_operations) || text(body.to_operation) || sent.operations;
  sent.opening = text(body.client_opening_statement) || sent.opening;
  const parts = joinReports(storedParts(session), sent, (part) => unchanged.has(REPORT_NAMES[part]));
  if (parts.operations) patch.to_operation = parts.operations;
  if (parts.opening) patch.client_opening_statement = parts.opening;
  // The admin's form has no report for a free assessment: its answers stay in their columns.
  if (by !== 'admin' || session.session_type !== 'free_assessment') {
    const report = writeReport(parts);
    if (report) patch.report = report;
  }
  return patch;
}

/** Added below what is stored, unless the same text stands there already. */
const below = (stored, added) => (!stored || `\n\n${stored}\n\n`.includes(`\n\n${added}\n\n`) ? stored || added : `${stored}\n\n${added}`);

/**
 * summary_notes and session_notes. Private notes stand in summary_notes, or else before the report in
 * session_notes (utils/privateNotes); they are written where they stand.
 */
function notesPatch(session, body, by, report) {
  const patch = {};
  const inSummaryNotes = text(session.summary_notes);
  const { hasSeparator, before, after } = splitSessionNotes(session.session_notes);
  const old = asNotesPart(text(session.report));
  // Text without the separator: the report alone, or a note from the booking (or undone private notes).
  const loose = !hasSeparator && before && before !== old ? before : null;
  const holdsReport = hasSeparator || Boolean(before && before === old);
  const newReport = report || after || (before === old ? before : null);

  if (by === 'admin') {
    const added = text(body.summary_notes);
    const inNotes = hasSeparator ? before : null;
    if (added && (inSummaryNotes || !inNotes)) patch.summary_notes = below(inSummaryNotes, added);
    const kept = added && !inSummaryNotes && inNotes ? below(inNotes, added) : inNotes;
    if (holdsReport) patch.session_notes = composeSessionNotes(kept, newReport);
  } else {
    const sent = text(body.summary_notes) || text(body.session_notes);
    let kept = hasSeparator ? before : loose;
    if (sent && inSummaryNotes) patch.summary_notes = sent;
    // A note from the booking is nobody's to lose: it stays above the therapist's own.
    else if (sent) kept = loose ? below(loose, sent) : sent;
    patch.session_notes = composeSessionNotes(kept, newReport);
  }
  // Notes that lost their report part would read as a booking note once the completion is undone.
  if (hasSeparator && patch.session_notes && !newReport) patch.session_notes += REPORT_SEPARATOR;
  if (!patch.session_notes) delete patch.session_notes;
  return patch;
}

async function saveCompletion(first, body, { day, unchanged = new Set(), by, reread, priceOnReturn = async () => null }) {
  let session = first;
  for (let i = 0; i < MAX_TRIES; i += 1) {
    if (!session) return { ok: false, gone: true };
    if (session.status === 'completed') return { ok: false, already: true };
    const answers = answersPatch(session, body, unchanged, by);
    const patch = {
      ...answers, ...notesPatch(session, body, by, answers.report),
      status: 'completed', completion_date: day, updated_at: nextStamp(session.updated_at),
    };
    const was = { status: session.status, psychologist_id: session.psychologist_id };
    if (session.updated_at) was.updated_at = session.updated_at;
    const priceBack = await priceOnReturn(session, patch); // staff complete a cancelled one (story 5.8)
    // Not one whose money went back or that has no place left in its package.
    const out = await changeSession(session, { ...patch, ...priceBack?.patch }, { was: { ...was, ...priceBack?.was } });
    if (out.ok) return { ...out, priceBack, before: session };
    if (out.reason !== 'session_changed') return out;
    session = await reread();
  }
  return { ok: false, reason: 'session_changed' };
}

// ── Facts about the person ───────────────────────────────────────────────────────────────────

const GENDER = { female: 'Female', male: 'Male', other: 'Other', prefer_not_to_say: 'Prefer not to say' };

/** The one place that says what is stored: the forms get this, and `prefilled` is compared with it. */
function clientDetailsOf(client) {
  const c = client || {};
  const out = Object.fromEntries(Object.values(DETAILS).map((column) => [column, orNull(c[column])]));
  const website = text(c.gender);
  if (!out.sex && website) out.sex = GENDER[website.toLowerCase()] || website;
  out.age = Number.isInteger(c.age) ? c.age : null;
  return out;
}

const readDetails = async (clientId) => {
  const { data, error } = await supabaseAdmin.from('clients').select(DETAIL_COLUMNS).eq('id', clientId).maybeSingle();
  if (error) throw error;
  return data;
};

/** The columns to write now, and the names of the details that stay as they are. */
function decideDetails(client, sent, unchanged, prefilled) {
  const stored = clientDetailsOf(client);
  const patch = {};
  const kept = [];
  Object.entries(sent).forEach(([name, value]) => {
    const column = DETAILS[name];
    const now = text(stored[column]);
    if (now === value || (now && unchanged.has(name))) return;
    const seen = Object.prototype.hasOwnProperty.call(prefilled, name) && text(prefilled[name]) === now;
    const usable = column !== 'age' || (/^\d{1,3}$/.test(value) && Number(value) <= 130);
    if (usable && (!now || seen)) patch[column] = column === 'age' ? Number(value) : value;
    else kept.push(name);
  });
  return { patch, kept };
}

async function saveClientDetails(clientId, body, unchanged = new Set()) {
  const sent = Object.fromEntries(Object.keys(DETAILS).map((n) => [n, text(body[n])]).filter(([, v]) => v));
  if (!clientId || !Object.keys(sent).length) return [];
  const prefilled = body.prefilled && typeof body.prefilled === 'object' && !Array.isArray(body.prefilled) ? body.prefilled : {};
  try {
    for (let i = 0; i < MAX_TRIES; i += 1) {
      const client = await readDetails(clientId);
      if (!client) return Object.keys(sent);
      const { patch, kept } = decideDetails(client, sent, unchanged, prefilled);
      if (!Object.keys(patch).length) return kept;
      // Only while each of them is still what was read: somebody may be correcting it right now.
      let query = supabaseAdmin.from('clients').update(patch).eq('id', clientId);
      [...Object.keys(patch), ...('sex' in patch ? ['gender'] : [])].forEach((column) => {
        query = client[column] === null || client[column] === undefined ? query.is(column, null) : query.eq(column, client[column]);
      });
      const { data, error } = await query.select('id');
      if (error) throw error;
      if (data?.length) return kept;
    }
  } catch (error) {
    console.error('[sessionCompletion] client details not saved', { client_id: clientId, code: error?.code || error?.name });
  }
  return Object.keys(sent);
}

// ── What the forms are filled with ───────────────────────────────────────────────────────────

const intakeOf = (s) => Object.fromEntries(INTAKE.map((f) => [f, orNull(s[f]) || (f === 'client_opening_statement' ? storedReport(s).opening || null : null)]));
const hasAnswers = (s) => Object.values(intakeOf(s)).some(Boolean);

/** The session's own stored answers: only one that was completed before and undone has them. */
function ownOf(s) {
  if (s.status === 'completed') return null;
  const parts = storedParts(s);
  const own = {
    client_status: orNull(s.client_status),
    summary: orNull(s.summary) || orNull(s.session_summary),
    message_to_therapists: parts.message || null,
    message_to_operations: parts.operations || null,
    attachments: attachmentsOf(parts),
    intake: { ...intakeOf(s), client_opening_statement: parts.opening || null },
    has_private_notes: Boolean(privateNotesOf(s)),
  };
  const { attachments, intake, ...rest } = own;
  return parts.attachments || Object.values(intake).some(Boolean) || Object.values(rest).some(Boolean) ? own : null;
}

async function prefillFor(session) {
  const [client, { data: earlier, error }] = await Promise.all([
    session.client_id ? readDetails(session.client_id) : null,
    // Only this therapist's own sessions with this client.
    session.client_id ? supabaseAdmin.from('sessions')
      .select(`id, status, scheduled_date, completion_date, report, session_notes, ${INTAKE.join(', ')}`)
      .eq('client_id', session.client_id).eq('psychologist_id', session.psychologist_id).eq('status', 'completed').neq('id', session.id)
      .order('completion_date', { ascending: false, nullsFirst: false }).order('scheduled_date', { ascending: false }).order('id')
      .limit(200) : { data: [] },
  ]);
  if (error) throw error;
  // Sessions from before the questions hold no answers and must not hide older ones.
  const from = (earlier || []).find(hasAnswers) || earlier?.[0];
  return {
    session_id: session.id,
    client: clientDetailsOf(client),
    previous: from ? {
      session_id: from.id, date: istDayOf(from.completion_date) || from.scheduled_date || null, intake: hasAnswers(from) ? intakeOf(from) : null,
    } : null,
    own: ownOf(session),
    has_private_notes: Boolean(privateNotesOf(session)),
  };
}

module.exports = { TEXTS, summaryInBoth, replacesTexts, changesStoredText, holdsTherapistTexts,
  INTAKE, DETAILS, DETAIL_COLUMNS, readCompletion, saveCompletion, saveClientDetails, clientDetailsOf, prefillFor, editedTexts, storedParts,
};
