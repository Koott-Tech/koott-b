#!/usr/bin/env node
/**
 * How many sessions name a part of the report for Koott's team without a heading koott-b knows
 * (story 5.2)? Another therapist, finance and the sheets read a report up to its first heading, so
 * such a text would be shown whole.
 *
 * And how many sessions that are not completed hold a text alone in session_notes? There it is read
 * as a booking note, which staff and the client see. A session that left "completed" before story 5.2
 * may hold its therapist's private notes in this way, and nothing in the row tells the two apart. The
 * second number, those with a completion day, a summary or a report as well, are the likely ones.
 *
 * And how many completed sessions hold two different texts in summary and session_summary? Clients read
 * the first, and a correction on the live site changed only the second. Those whose first text is a title
 * of ours are counted apart; of the others some clients may read a text that was corrected since. And how
 * many hold a text only in summary? The staff form shows session_summary, so it is empty there, and what
 * staff type into it does not reach the client.
 *
 *   DATABASE_URL=… node scripts/count-odd-report-headings.js     read only: no text and no names
 *   --allow-production   needed for production
 *
 * Exit 1 when a report has no known heading: look at those by hand. The other counts change nothing.
 */
const { runCommand, start } = require('./production-upgrade/command');
const { splitSessionNotes } = require('../utils/privateNotes');
const { hasTeamPart } = require('../utils/sessionReport');

const WORDS = { operations: /message\s+to\s+operation/i, opening: /opening\s+statement/i, attachments: /operations?\s+attachment/i };

/** The parts a report names with no known heading anywhere in it. */
function oddParts(row) {
  const report = String(row.report || '').trim() || splitSessionNotes(row.session_notes).after || '';
  return hasTeamPart(report) ? [] : Object.keys(WORDS).filter((part) => WORDS[part].test(report));
}

/** to_jsonb: a database without one of these columns can be counted too. */
const ALONE = `select count(*)::int as alone, (count(*) filter (where concat_ws('', j ->> 'completion_date', btrim(j ->> 'summary'), btrim(j ->> 'session_summary'), btrim(j ->> 'report')) <> ''))::int as likely
  from (select to_jsonb(s) as j from public.sessions s
         where s.status is distinct from 'completed' and btrim(s.session_notes, E' \\t\\r\\n') <> ''
           and position(E'\\n\\n--- Report ---\\n' in s.session_notes) = 0
           and btrim(s.session_notes) is distinct from btrim(s.report)) x`;

/** Titles that koott-b and the live site give to a session or its calendar event: no summary by a person. */
const OUR_TITLE = /^(koott - [^\n]+ with [^\n]+|koott session( [\u2013\u2014-] [^\n]+)?|free assessment( session)?( - [^\n]+)?|\u{1F6AB} blocked[^\n]*)$/iu;
const isOurTitle = (text) => OUR_TITLE.test(String(text).trim());
const BLANKS = "E' \\t\\r\\n'";
const TWO_TEXTS = `select summary as first_text, session_summary as second_text from public.sessions
  where status = 'completed' and btrim(summary, ${BLANKS}) <> '' and btrim(session_summary, ${BLANKS}) <> ''
    and btrim(summary, ${BLANKS}) <> btrim(session_summary, ${BLANKS})`;
const ONLY_FIRST = `select count(*)::int as only_first from public.sessions
  where status = 'completed' and btrim(summary, ${BLANKS}) <> '' and btrim(coalesce(session_summary, ''), ${BLANKS}) = ''`;

const run = (options) => runCommand({ ...options, name: 'count-odd-report-headings' }, async (client) => {
  const { out } = options;
  await client.query('begin transaction read only');
  const { rows } = await client.query("select id, report, session_notes from public.sessions where concat_ws(' ', report, session_notes) ~* 'operation|opening' order by id");
  const odd = rows.map((r) => ({ id: r.id, parts: oddParts(r) })).filter((r) => r.parts.length);
  odd.forEach((r) => out(`${r.id}: ${r.parts.join(', ')}`));
  out(`${odd.length} of ${rows.length} reports with these words have no heading that koott-b knows.`);
  const { rows: [notes] } = await client.query(ALONE);
  out(`${notes.alone} sessions that are not completed hold a text alone in session_notes; ${notes.likely} of them also have a completion day, a summary or a report, so theirs may be private notes.`);
  const { rows: two } = await client.query(TWO_TEXTS);
  const titles = two.filter((r) => isOurTitle(r.first_text) || isOurTitle(r.second_text)).length;
  out(`${two.length} completed sessions hold two different texts as the client's summary: in ${titles} one of them is a title of ours, in ${two.length - titles} both look written by a person.`);
  const { rows: [{ only_first: onlyFirst }] } = await client.query(ONLY_FIRST);
  out(`${onlyFirst} completed sessions hold the client's summary only in summary, where the staff form does not show it.`);
  await client.query('rollback');
  return odd.length ? 1 : 0;
});

module.exports = { run, oddParts, isOurTitle };

if (require.main === module) start(run);
