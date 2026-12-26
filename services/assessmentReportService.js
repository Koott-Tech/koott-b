/**
 * Submissions of the three public assessments, and their reports to staff (story 5.1; AD-15,
 * AD-19). HEALTH DATA: answers, scores, names, phones and emails are never logged. A log line here
 * has the row's id, a short reason and a code; never a caught error's own text, because Postgres,
 * the PDF library and mail servers all quote what they were given.
 *
 *   saveSubmission(row)     { saved: true } | { repeat: true } | { changed: true }; throws when not stored
 *   sendWaitingReports()    the worker job `assessment-reports`: every minute, one at a time
 *   reportSetup()           at start: says when reports will not go out, and why
 *
 * The request only stores the row; the job makes the PDFs and sends the email. So one process sends,
 * a slow mail server never holds the client, and nothing goes out where LIVE_JOBS is off.
 *
 * WHO GETS IT: the addresses in ASSESSMENT_REPORT_EMAIL, and nobody else. The client's own address is
 * printed on the report and is never a recipient (user, 22 Dec 2026; production since ce392ff).
 *
 * ONCE EACH. `email_due_at` is the whole queue: set when the row is stored, emptied when the email is
 * recorded as sent. Before each try the job takes the row by moving email_due_at LEASE_MS ahead and
 * adding one to email_attempts, which only one taker can do. A try that fails sets the next time.
 *
 * EACH ADDRESS. A mail server can take one address and refuse another. email_sent_to keeps who has the
 * report, as a hash, so the next try writes only to the others. The row is done when nobody is owed.
 *
 * THIS NEEDS THE MAIL LIBRARY'S `accepted` LIST: the addresses the server took, in what sendMail returns.
 * nodemailer's SMTP connection always gives it. A sender that returns without naming an address as
 * accepted or rejected may well have delivered, so that address is never written to again: trying
 * again would send everybody a copy at every try, for ever. The row leaves the queue with email_error
 * `not-confirmed` and no emailed_at, and the log and error tracking say so.
 *
 * LONG FAILURES. A report still waiting after a day becomes a staff task for Operations, with a count
 * and a reason only: no client, no answer.
 *
 * A CRASH between the mail server's yes and `emailed_at` leaves the row due again after LEASE_MS, and
 * the report goes out a second time: mail has no way to ask whether it went. That is one extra copy
 * per such crash, never a lost report. Both copies carry the same Message-ID and reference.
 */
const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { captureException } = require('../utils/observability');
const { escapeHtml } = require('../utils/escapeHtml');
const { fmtIstStamp } = require('../utils/istDate');
const { sameSubmission, SAME } = require('../utils/assessments/submission');
const reports = require('../utils/assessments/reports');

const TABLE = 'assessment_submissions';
const LEASE_MS = 30 * 60 * 1000;
/** Rows in one run; the next run is a minute later. */
const BATCH = 10;
/** From this try on, a Kalyana Raman report goes without its two worksheets if they cannot be made. */
const WITHOUT_WORKSHEETS_FROM = 4;
/** While reports wait and cannot go out, say so this often, not every minute. */
const REMIND_MS = 60 * 60 * 1000;
/** A report older than this is a person's business (a staff task), not only a log line's. */
const LATE_MS = 24 * 60 * 60 * 1000;
/** A staff address: plain ASCII, so the mail server's answer names it as it is written here. */
const ADDRESS = /^[\w.+%-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/**
 * An error that holds a code and no text from elsewhere. It is all that reaches a log line, so it is
 * also short: utils/redact.js slows down with the square of a string's length (story 5.9).
 */
const CODE = /^(?:[A-Z\d]{5}|[A-Z][A-Z\d_]{1,39}|[A-Z][A-Za-z]{0,30}Error|\d{3}|\d{1,2}-of-\d{1,2})$/;
function codeOnly(what, err) {
  if (ours.has(err)) return err;
  const raw = String((err && (err.code || err.responseCode)) || (err && err.name) || 'unknown');
  const out = new Error(`assessment submissions: ${what} (${raw.length <= 40 && CODE.test(raw) ? raw : 'unknown'})`);
  out.stack = [out.message, ...framesOf(err)].join('\n');
  ours.add(out);
  return out;
}

/**
 * Where it happened, as `at <file>:<line>:<column>`. A message can quote an answer, and an answer can
 * look like a line of a stack. So the message goes first, and of what is left only the place is kept,
 * and only when it is a file this process has loaded: no text of the line itself is copied.
 */
const FRAME = /^ {4}at (?:.* \()?(\/[^()]+):(\d{1,6}):(\d{1,6})\)?$/;
function framesOf(err) {
  if (!err || typeof err.stack !== 'string') return [];
  const message = String(err.message ?? '');
  const lines = (message ? err.stack.split(message).join('') : err.stack).split('\n');
  return lines.flatMap((line) => {
    const [, file, row, column] = (line.length <= 300 && FRAME.exec(line)) || [];
    return file && require.cache[file] ? [`    at ${file}:${row}:${column}`] : [];
  }).slice(0, 8);
}
const ours = new WeakSet();
/** `fn`, whose every error leaves as codeOnly: also one that a library throws and nobody expected. */
const guarded = (what, fn) => async (...args) => { try { return await fn(...args); } catch (err) { throw codeOnly(what, err); } };

// ── Storing ─────────────────────────────────────────────────────────────────────
const saveSubmission = guarded('not stored', async (row) => {
  const { error } = await supabaseAdmin.from(TABLE).insert([{ ...row, email_due_at: new Date().toISOString() }]);
  if (!error) return { saved: true };
  if (error.code !== '23505') throw codeOnly('not stored', error);
  const { data: stored, error: readError } = await supabaseAdmin.from(TABLE)
    .select(SAME.join(', ')).eq('request_key', row.request_key).maybeSingle();
  if (readError || !stored) throw codeOnly('a repeat could not be compared', readError);
  return sameSubmission(row, stored) ? { repeat: true } : { changed: true };
});

// ── The settings ────────────────────────────────────────────────────────────────
function setup() {
  const listed = env.ASSESSMENT_REPORT_EMAIL || [];
  const recipients = [...new Set(listed.map((a) => a.toLowerCase()).filter((a) => ADDRESS.test(a)))];
  const problem = env.EMAILS_OFF ? 'EMAILS_OFF is on'
    : !listed.length ? 'ASSESSMENT_REPORT_EMAIL is not set'
      : !recipients.length ? 'ASSESSMENT_REPORT_EMAIL holds no email address' : null;
  return { recipients, unreadable: listed.filter((a) => !ADDRESS.test(a.toLowerCase())).length, problem };
}

function reportSetup() {
  const { problem, unreadable } = setup();
  const why = [env.LIVE_JOBS ? null : "LIVE_JOBS is off in this process's settings", problem].filter(Boolean).join('; ');
  if (why) logger.warn({ event: 'assessment-reports.not-sending' }, `${why}: assessment submissions are stored and their reports wait. Once reports can go, every waiting one goes to staff, test submissions included`);
  if (unreadable) logger.warn({ event: 'assessment-reports.recipient-unreadable', count: unreadable }, `ASSESSMENT_REPORT_EMAIL: ${unreadable} of its entries are not email addresses and get no report`);
  return why || null;
}

// ── The report, as production's assessmentReportsController sends it ────────────────
const fileName = (name) => name.replace(/[^\w]+/g, '-');
const pdf = (filename, content) => ({ filename, content, contentType: 'application/pdf' });

const COMPOSE = {
  async big_five({ participant, answers }) {
    return {
      subject: `Big Five (BFI-44) report - ${participant.name}`,
      intro: 'Big Five Personality Inventory - new submission',
      files: [pdf(`Big-Five-Report-${fileName(participant.name)}.pdf`, await reports.buildBigFiveReport({ participant, answers }))],
    };
  },
  async dass21({ participant, answers }) {
    return {
      subject: `DASS-21 report - ${participant.name}`,
      intro: 'DASS-21 - new submission',
      files: [pdf(`DASS-21-Report-${fileName(participant.name)}.pdf`, await reports.buildDass21Report({ participant, answers }))],
    };
  },
  async kalyana_raman({ participant, answers, partner, id, attempt }) {
    const main = await reports.buildKalyanaResponsesReport({ participant, answers });
    let worksheets = [];
    try {
      // The other partner's side stays empty: the page has no couple code (user, 22 Dec 2026).
      worksheets = [
        pdf(`Kalyana-Raman-Partner-${partner}-themes-worksheet.pdf`, await reports.buildKalyanaThemesReport({ participant, answers })),
        pdf(`Kalyana-Raman-couple-comparison-Partner-${partner}.pdf`, await reports.buildKalyanaComparisonSheet({ participant, partner })),
      ];
    } catch (err) {
      if (attempt < WITHOUT_WORKSHEETS_FROM) throw err;
      logger.error({ event: 'assessment-reports.without-worksheets', submissionId: id, err: codeOnly('worksheets failed', err) }, 'An assessment report goes to staff without its worksheets');
    }
    return {
      subject: `Kalyana Raman - Partner ${partner} responses - ${participant.name}`,
      intro: `Kalyana Raman - Partner ${partner} submission`,
      files: [pdf(`Kalyana-Raman-Partner-${partner}-${fileName(participant.name)}.pdf`, main), ...worksheets],
    };
  },
};

/** Production's email body; the name is escaped, which production's is not, and it ends with a reference. */
function emailHtml({ row, intro, withWorksheets }) {
  const { consent } = row;
  return `<div style="font-family:Arial,sans-serif;max-width:600px;color:#333;line-height:1.6">
             <h2 style="color:#025545;margin:0 0 10px">${escapeHtml(intro)}</h2>
             <p><b>Name:</b> ${escapeHtml(row.name)}<br/><b>Submitted:</b> ${escapeHtml(row.assessment_date)}</p>
             ${row.couple_code ? `<p><b>Couple code:</b> <code style="font-size:15px;letter-spacing:2px">${escapeHtml(row.couple_code)}</code><br/>
               <span style="font-size:13px;color:#666">The other partner enters this when they start, so the
               two sets of answers can be compared.</span></p>` : ''}
             ${consent ? `<p style="font-size:13px;color:#666"><b>Consent:</b> given online before the
               questionnaire was shown, ${escapeHtml(fmtIstStamp(consent.agreedAt) || 'time not recorded IST')}. Use of anonymised
               information (section ${escapeHtml(consent.choiceSection)}): <b>${consent.anonymisedUse === 'agree' ? 'agreed' : 'not agreed'}</b>.</p>` : ''}
             <p>${withWorksheets
    ? `Attached: the client's responses, plus the thematic coding worksheet and the couple
                  comparison sheet. The interpretive columns on those two are left for the psychologist,
                  and the comparison sheet carries only this partner's side.`
    : 'The report is attached as a PDF.'}</p>
             <p style="font-size:12px;color:#999">Reference: ${escapeHtml(row.id)}. If you get this twice, it is the same submission.</p>
           </div>`;
}

async function compose(row) {
  const participant = {
    name: row.name, date: row.assessment_date, address: row.address, email: row.email, phone: row.phone, sex: row.sex, dob: row.dob,
  };
  const { subject, intro, files } = await COMPOSE[row.assessment]({
    participant, answers: row.answers, partner: row.partner, id: row.id, attempt: row.email_attempts,
  });
  return { subject, html: emailHtml({ row, intro, withWorksheets: files.length > 1 }), attachments: files };
}

// ── Sending ─────────────────────────────────────────────────────────────────────
/** 2, 4, 8 … minutes after each failed try, then every 6 hours, until it goes. */
const waitAfter = (attempts) => Math.min(2 ** Math.min(attempts, 10), 360) * 60 * 1000;
const inMs = (ms) => new Date(Date.now() + ms).toISOString();
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Take a due row, or null when another process has it. Its answers are read only here. */
async function take({ id, email_attempts: attempts }) {
  const { data, error } = await supabaseAdmin.from(TABLE)
    .update({ email_due_at: inMs(LEASE_MS), email_attempts: attempts + 1, email_error: null })
    .eq('id', id).eq('email_attempts', attempts).lte('email_due_at', new Date().toISOString())
    .select('*');
  if (error) throw codeOnly('a waiting report could not be taken', error);
  return data[0] || null;
}

/** The mail server has it: record that, or a second copy goes out when the lease ends. */
async function record(id, change) {
  let error;
  for (let tries = 0; tries < 4; tries += 1) {
    if (tries) await pause(500 * 3 ** (tries - 1));
    ({ error } = await supabaseAdmin.from(TABLE).update(change).eq('id', id));
    if (!error) return;
  }
  throw codeOnly('sent, but not recorded', error);
}

/** One staff address in email_sent_to: comparable for this row, and not readable as an address. */
const markOf = (id, address) => crypto.createHash('sha256').update(`${id}:${address}`).digest('hex').slice(0, 16);

/** The addresses in a list from the mail library, as `recipients` has them. */
const named = (list) => new Set((Array.isArray(list) ? list : []).map((a) => String(a).toLowerCase()));

function failed(row, reason, err) {
  const safe = codeOnly(reason, err);
  logger.error({ event: `assessment-reports.${reason}`, submissionId: row.id, attempt: row.email_attempts, err: safe }, 'An assessment report did not reach staff');
  captureException(safe, { submissionId: row.id });
  return false;
}

async function sendOne(row, recipients) {
  const retry = async (reason, err) => {
    const { error } = await supabaseAdmin.from(TABLE)
      .update({ email_error: reason, email_due_at: inMs(waitAfter(row.email_attempts)) })
      .eq('id', row.id).eq('email_attempts', row.email_attempts);
    if (error) logger.error({ event: 'assessment-reports.retry-not-set', submissionId: row.id, code: error.code }, 'An assessment report is tried again when its lease ends');
    return failed(row, reason, err);
  };

  const have = row.email_sent_to || [];
  const owed = recipients.filter((a) => !have.includes(markOf(row.id, a)));
  let taken = [];
  let silent = [];
  if (owed.length) {
    let mail;
    try { mail = await compose(row); } catch (err) { return retry('pdf-failed', err); }
    try {
      const emailService = require('../utils/emailService');
      const info = await emailService.sendCustomEmail({
        to: owed.join(', '), ...mail, headers: { 'Message-ID': `<assessment-${row.id}@koott.com>` },
        about: { kind: 'Assessment report to staff', id: row.id, own: true },
      });
      const accepted = named(info && info.accepted);
      const rejected = named(info && info.rejected);
      taken = owed.filter((a) => accepted.has(a));
      silent = owed.filter((a) => !accepted.has(a) && !rejected.has(a));
    } catch (err) {
      // With nobody left who takes it, the library throws, and names the refused in `rejected`.
      const rejected = named(err && err.rejected);
      if (!(err && err.mayHaveLeft)) return retry(owed.every((a) => rejected.has(a)) ? 'recipient-refused' : 'email-failed', err);
      silent = owed; // the server had all of it and gave no answer: never sent a second time
    }
  }

  const refused = owed.length - taken.length - silent.length;
  const sentTo = [...have, ...[...taken, ...silent].map((a) => markOf(row.id, a))];
  try {
    await record(row.id, refused
      ? { email_sent_to: sentTo, email_error: 'recipient-refused', email_due_at: inMs(waitAfter(row.email_attempts)) }
      : { email_sent_to: sentTo, email_due_at: null, ...(silent.length ? { email_error: 'not-confirmed' } : { email_error: null, emailed_at: new Date().toISOString() }) });
  } catch (err) { return failed(row, 'sent-not-recorded', err); }
  if (silent.length) failed(row, 'not-confirmed', { code: `${silent.length}-of-${owed.length}` });
  if (refused) return failed(row, 'recipient-refused', { code: `${refused}-of-${owed.length}` });
  return !silent.length;
}

let remindedAt = 0;
async function remind(problem) {
  if (Date.now() - remindedAt < REMIND_MS) return { idle: true };
  const { count, error } = await supabaseAdmin.from(TABLE).select('id', { count: 'exact', head: true }).not('email_due_at', 'is', null);
  if (error) throw codeOnly('waiting reports could not be counted', error);
  if (!count) return { idle: true };
  remindedAt = Date.now();
  logger.error({ event: 'assessment-reports.waiting', waiting: count }, `${problem}: ${count} assessment report(s) wait for staff`);
  return { success: false, waiting: count };
}

const WHY = {
  'pdf-failed': 'the PDF could not be made',
  'email-failed': 'the mail server did not take the email',
  'recipient-refused': 'the mail server refused an address in the setting ASSESSMENT_REPORT_EMAIL',
};
let lateLookedAt = 0;
/** The Monday of this week in India, as a day: '2026-12-21'. */
const thisWeek = () => {
  const day = Math.floor((Date.now() + 5.5 * 60 * 60 * 1000) / LATE_MS);
  return new Date((day - ((day + 3) % 7)) * LATE_MS).toISOString().slice(0, 10);
};
/** One task a week for Operations while any report is more than a day late, however many are. */
async function tellStaff(problem) {
  if (Date.now() - lateLookedAt < REMIND_MS) return;
  lateLookedAt = Date.now();
  try {
    let late = supabaseAdmin.from(TABLE).select('email_error', { count: 'exact' })
      .not('email_due_at', 'is', null).lt('created_at', inMs(-LATE_MS)).order('created_at').limit(1);
    // Not a backlog that is only waiting for its first turn.
    if (!problem) late = late.gt('email_attempts', 0);
    const { data, count, error } = await late;
    if (error) throw error;
    if (!data.length) return;
    const [oldest] = data;
    const { teamByName } = require('../utils/people');
    const { createTask } = require('../controllers/tasksController');
    await createTask({
      title: `Assessment reports are not reaching staff: ${count} waiting for more than a day`,
      details: `Why: ${problem || WHY[oldest.email_error] || 'the last try stopped without a result'}. The submissions are safe in the database, and each report goes out by itself once this is fixed. Ask whoever looks after koott-b to check its log for "assessment-reports".`,
      assignee_type: 'team',
      assignee_id: (await teamByName('Operations')).id,
      priority: 'high',
      deadline: inMs(LATE_MS),
      auto_key: `assessment_reports_late:${thisWeek()}`,
    }, { type: 'system' });
  } catch (err) {
    logger.error({ event: 'assessment-reports.task-not-made', err: codeOnly('the staff task was not made', err) }, 'Late assessment reports could not be made a staff task');
  }
}

const sendWaitingReports = guarded('the run stopped', async () => {
  const { recipients, problem } = setup();
  const result = problem ? await remind(problem) : await sendDue(recipients);
  await tellStaff(problem);
  return result;
});

/** The reports that are due now, oldest first. */
async function sendDue(recipients) {
  const { data: due, error } = await supabaseAdmin.from(TABLE)
    .select('id, email_attempts, email_error').lte('email_due_at', new Date().toISOString())
    .order('email_due_at').limit(BATCH);
  if (error) throw codeOnly('waiting reports could not be read', error);
  if (!due.length) return { idle: true };

  let sent = 0;
  let missed = 0;
  for (const next of due) {
    const row = await take(next);
    if (!row) continue;
    // Its last try ended without a word: a crash, perhaps after the mail server took it.
    if (next.email_attempts > 0 && !next.email_error) logger.warn({ event: 'assessment-reports.maybe-twice', submissionId: row.id }, 'An assessment report may reach staff twice: its last try ended without a result');
    if (await sendOne(row, recipients)) sent += 1; else missed += 1;
  }
  return { success: missed === 0, sent, missed };
}

module.exports = { compose, COMPOSE, saveSubmission, sendWaitingReports, reportSetup, waitAfter, LEASE_MS, BATCH, WITHOUT_WORKSHEETS_FROM };
