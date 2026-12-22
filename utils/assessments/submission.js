/**
 * One submission of a public assessment page (story 5.1): what koott-b accepts, and the row it
 * becomes. Nothing here logs, and no message repeats a value the client sent.
 *
 *   readSubmission(slug, body)   { ok: true, row } | { ok: false, errors: { field: message } }
 *   sameSubmission(row, stored)  the same person and answers? (a retry of one attempt)
 *   SLUGS                        'big-five' | 'dass-21' | 'kalyana-raman'
 *
 * `errors` is keyed by field. An answer's key is `answers.<question>`, with the page's own question
 * keys: '1'..'44', '1'..'21', and '<area>.<question>' from 0 ('0.0'..'9.2') for Kalyana Raman.
 *
 * The rules are production's page (AssessmentFlow.js) and its controller, held more strictly:
 * production's API took null, '' and 2.5 as answers, and any field.
 *
 * Every text's length is checked before anything reads through it, and every pattern is linear: a
 * body may hold one value of 512 KB, and a slow pattern stops the whole API for everyone.
 */
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { BFI_ITEMS, DASS_ITEMS, KR_DOMAINS, scoreBigFive, scoreDass21 } = require('./instruments');
const { isValidEmail } = require('../helpers');
const { todayIst, fmtIst } = require('../istDate');

const MAX_LINE = 120; // name and email, as production's report cuts them
const MAX_PHONE = 40;
const MAX_ANSWER = 5000;
const MAX_ANSWER_LINES = 100;

const FIELDS = ['request_key', 'name', 'email', 'phone', 'dob', 'sex', 'consent', 'answers'];
const SEXES = ['Female', 'Male', 'Other', 'Prefer not to say'];
/** What koott-f's newRequestKey() makes: a UUID, or 32 hex digits. */
const REQUEST_KEY = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})$/i;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Text to store and print: no control character but tab and line break, no half of a surrogate pair. */
const isPlainText = (v) => v.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(v);
const isOneLine = (v) => isPlainText(v) && !/[\t\r\n\u2028\u2029]/.test(v);

/** Whole numbers from min to max, one for every item: { '1': 3, … }. */
function readScale(items, min, max) {
  return (given, errors) => {
    if (!isObject(given)) { errors.answers = 'Please answer every question.'; return null; }
    const keys = new Set(items.map((i) => String(i.n)));
    if (Object.keys(given).some((k) => !keys.has(k))) errors.answers = 'These are not the questions of this assessment.';
    const answers = {};
    keys.forEach((k) => {
      const v = Object.hasOwn(given, k) ? given[k] : undefined;
      if (Number.isInteger(v) && v >= min && v <= max) answers[k] = v;
      else errors[`answers.${k}`] = 'Please answer this question.';
    });
    return answers;
  };
}

/** Kalyana Raman: ten areas of three written answers, kept as typed. */
function readWritten(given, errors) {
  if (!Array.isArray(given) || given.length !== KR_DOMAINS.length
    || given.some((d, i) => !Array.isArray(d) || d.length !== KR_DOMAINS[i].questions.length)) {
    errors.answers = 'Please answer every question.';
    return null;
  }
  return given.map((area, d) => area.map((v, q) => {
    const key = `answers.${d}.${q}`;
    if (typeof v !== 'string') errors[key] = 'Please answer this question.';
    else if (v.length > MAX_ANSWER) errors[key] = `Please shorten this answer to ${MAX_ANSWER} characters.`;
    else if (!v.trim()) errors[key] = 'Please answer this question.';
    else if (!isPlainText(v)) errors[key] = 'This answer has characters we cannot store.';
    else if (v.split(/\r\n|\r|\n/).length > MAX_ANSWER_LINES) errors[key] = `Please shorten this answer to ${MAX_ANSWER_LINES} lines.`;
    return v;
  }));
}

/** Six characters without 0 O 1 I, which one partner reads out to the other. As production's. */
function makeCoupleCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
}

/** `stored`: the name production's rows have. `choiceSection`: the consent form's section on anonymised use. */
const KINDS = Object.freeze({
  'big-five': { stored: 'big_five', choiceSection: 6, answers: readScale(BFI_ITEMS, 1, 5), score: scoreBigFive },
  'dass-21': { stored: 'dass21', choiceSection: 7, answers: readScale(DASS_ITEMS, 0, 3), score: scoreDass21 },
  'kalyana-raman': { stored: 'kalyana_raman', choiceSection: 8, answers: readWritten, partner: true },
});
const SLUGS = Object.freeze(Object.keys(KINDS));

function readText(body, field, errors, { max, empty, wrong, valid = () => true }) {
  const given = typeof body[field] === 'string' ? body[field] : '';
  if (given.length > max) {
    errors[field] = `Please use at most ${max} characters.`;
    return '';
  }
  const v = given.trim();
  if (!v) errors[field] = empty;
  else if (!isOneLine(v) || !valid(v)) errors[field] = wrong;
  return v;
}

function isPhone(v) {
  const digits = v.replace(/\D/g, '').length;
  return /^[+\d(][\d\s().-]*$/.test(v) && digits >= 10 && digits <= 13;
}

function dobError(dob) {
  if (typeof dob !== 'string' || !dob) return 'Please enter your date of birth.';
  const day = dob.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(dob) ? new Date(`${dob}T00:00:00Z`) : new Date(NaN);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== dob) return 'Please enter a valid date of birth.';
  if (dob > todayIst()) return 'Your date of birth cannot be in the future.';
  return dob < '1900-01-01' ? 'Please check your date of birth.' : null;
}

/** As production stores it. Not asked on the page, so anonymised use reads 'decline' unless sent. */
function readConsent(given, choiceSection, errors) {
  const known = isObject(given) && Object.keys(given).every((k) => ['agreed', 'agreedAt', 'anonymisedUse'].includes(k));
  const at = known && typeof given.agreedAt === 'string' && given.agreedAt.length <= 40 && ISO_INSTANT.test(given.agreedAt) ? new Date(given.agreedAt) : null;
  if (!known || given.agreed !== true || !at || Number.isNaN(at.getTime())
    || ![undefined, 'agree', 'decline'].includes(given.anonymisedUse)) {
    errors.consent = 'Please tick the box to confirm you have read the informed consent.';
    return null;
  }
  return { agreed: true, choiceSection, agreedAt: at.toISOString(), anonymisedUse: given.anonymisedUse || 'decline' };
}

function readSubmission(slug, body) {
  const kind = KINDS[slug];
  if (!isObject(body)) return { ok: false, errors: { form: 'Nothing readable was sent.' } };
  const errors = {};
  if (Object.keys(body).some((k) => !FIELDS.includes(k) && !(kind.partner && k === 'partner'))) {
    errors.form = 'This form sent something koott-b does not take.';
  }
  if (typeof body.request_key !== 'string' || body.request_key.length > 36 || !REQUEST_KEY.test(body.request_key)) errors.request_key = 'The request key is missing or not valid.';

  const name = readText(body, 'name', errors, { max: MAX_LINE, empty: 'Please enter your name.', wrong: 'Please enter a valid name.' });
  const notEmail = 'Please enter a valid email address so your psychologist can reach you about this assessment.';
  const email = readText(body, 'email', errors, { max: MAX_LINE, empty: notEmail, valid: (v) => isValidEmail(v, MAX_LINE), wrong: notEmail });
  const phone = readText(body, 'phone', errors, { max: MAX_PHONE, empty: 'Please enter your mobile number.', valid: isPhone, wrong: 'Please enter a valid mobile number.' });
  const dob = dobError(body.dob);
  if (dob) errors.dob = dob;
  if (!SEXES.includes(body.sex)) errors.sex = 'Please select an option for sex.';
  if (kind.partner && !['A', 'B'].includes(body.partner)) errors.partner = 'Please choose Partner A or Partner B.';
  const consent = readConsent(body.consent, kind.choiceSection, errors);
  const answers = kind.answers(body.answers, errors);
  if (Object.keys(errors).length) return { ok: false, errors };

  return {
    ok: true,
    row: {
      request_key: body.request_key.toLowerCase(),
      assessment: kind.stored,
      partner: kind.partner ? body.partner : null,
      couple_code: kind.partner ? makeCoupleCode() : null,
      name,
      email,
      phone,
      // Dates as the report prints them, in India: '3 May 1990'. Production stores them so.
      dob: fmtIst(body.dob),
      sex: body.sex,
      address: null,
      assessment_date: fmtIst(new Date()),
      answers,
      scores: kind.score ? kind.score(answers) : null,
      consent,
    },
  };
}

/** What makes two submissions the same one. The page stamps the consent and the day anew on a retry. */
const SAME = ['assessment', 'partner', 'name', 'email', 'phone', 'dob', 'sex', 'answers'];
const sameSubmission = (row, stored) => SAME.every((k) => isDeepStrictEqual(row[k] ?? null, stored[k] ?? null));

module.exports = { readSubmission, sameSubmission, SAME, SLUGS, MAX_ANSWER, MAX_ANSWER_LINES };
