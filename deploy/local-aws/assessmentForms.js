/**
 * The made-up forms of assessmentFlow.js, and the search for their values in what koott-b leaves
 * behind (story 5.1, requirement 7). Checked by __tests__/assessmentForms.test.js.
 *
 *   makeForm(n, slug)       form n, with words and numbers that stand nowhere else
 *   valuesOf(n, slug, form) what to look for: { form, kind, ... }, one for each thing that was sent
 *   PHRASES                 what every written answer holds beside its form's own word
 *   find(text, values)      the values that `text` holds: [{ form, kind, line }]. Never the value
 *
 * It looks for values, never for the names of fields: "answers" and "scores" are column names, and
 * Postgres writes those. One answer to a scored form is a single digit and proves nothing, so the
 * whole sheet is looked for, in each way it could be written down. `sex` is one of four options of
 * the page and is not looked for.
 */
const crypto = require('crypto');
const { KR_DOMAINS, BFI_ITEMS, DASS_ITEMS, scoreBigFive, scoreDass21 } = require('../../utils/assessments/instruments');
const { fmtIst } = require('../../utils/istDate');

const WORDS = ['Abelmosca', 'Brindlewick', 'Calabashine', 'Dromedarine', 'Elderquilla', 'Fennimorel', 'Gossamyle', 'Hollyhawken', 'Ixoriandra', 'Jessamynth', 'Kestrelow', 'Larkspurna'];
const PHRASE = 'quokkaberry';
const MALAYALAM = 'നിലാവ്';
const SCORED = { 'big-five': [BFI_ITEMS.length, 1, 5, scoreBigFive], 'dass-21': [DASS_ITEMS.length, 0, 3, scoreDass21] };

/** The nth sheet: every answer allowed, no two sheets alike, the same in every run. */
const sheet = (n, [items, low, high]) => Object.fromEntries(Array.from({ length: items }, (_, i) => [i + 1, low + (crypto.createHash('sha256').update(`${n}.${i}`).digest()[0] % (high - low + 1))]));

function makeForm(n, slug) {
  const word = WORDS[n];
  const nn = String(n).padStart(2, '0');
  return {
    request_key: crypto.randomUUID(),
    name: `${word} O'${word}son`,
    email: `${word.toLowerCase()}@quokka-mail.example`,
    phone: `+91 01230 456${nn}`, // no mobile number starts with 0
    dob: `${1931 + n}-03-${11 + n}`,
    sex: 'Prefer not to say',
    consent: { agreed: true, agreedAt: `2026-01-${11 + n}T03:17:41.4${nn}Z` },
    answers: SCORED[slug] ? sheet(n, SCORED[slug])
      // Lines that look like a log's own, which a filter could let through.
      : KR_DOMAINS.map((d, area) => d.questions.map((_, q) => `${PHRASE} ${word} ${MALAYALAM} ${area}.${q}\n    at ${word} (/app/server.js:10:30)\nvery low since ${word} left`)),
    ...(slug === 'kalyana-raman' && { partner: 'A' }),
  };
}

/** As Postgres's jsonb orders the keys: shorter ones first, then by letter. */
const asJsonb = (v) => (Array.isArray(v) ? v.map(asJsonb) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map((k) => [k, asJsonb(v[k])])) : v);
const escaped = (s) => s.replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
/** Without spaces, quotes and backslashes, a sheet reads the same in JSON, in jsonb and in console.log. */
const packed = (s) => s.toLowerCase().replace(/\\+[nrt]|[\s"'\\]/g, '');
const inside = (v) => packed(JSON.stringify(v)).slice(1, -1);

function valuesOf(n, slug, form) {
  const value = (kind, how) => ({ form: n, kind, ...how });
  const digits = form.phone.replace(/\D/g, '');
  const [year, month, day] = form.dob.split('-');
  const scale = SCORED[slug];
  return [
    // The word is in the name, the email address and every written answer: this finds a part of them too.
    value('name', { texts: [WORDS[n]] }),
    value('email address', { texts: [form.email] }),
    value('phone number', { texts: [form.phone, digits, digits.slice(2), form.phone.slice(4)] }),
    value('birth date', { texts: [form.dob, fmtIst(form.dob), `${day}/${month}/${year}`, `${day}-${month}-${year}`, `${year}${month}${day}`] }),
    value('time of consent', { texts: [form.consent.agreedAt, form.consent.agreedAt.slice(0, -1)] }),
    ...(scale ? [
      value('whole set of answers', { packed: [inside(form.answers), Object.values(form.answers).join(), Object.values(form.answers).join('')] }),
      value('whole set of scores', { packed: [inside(scale[3](form.answers)), inside(asJsonb(scale[3](form.answers)))] }),
    ] : [value('written answers', { texts: [`${PHRASE} ${WORDS[n]}`, `since ${WORDS[n]} left`] })]),
  ];
}
const PHRASES = { form: null, kind: 'a phrase of the written answers', texts: [PHRASE, MALAYALAM, escaped(MALAYALAM), 'very low since'] };
/** koott-b makes this one: six capitals and digits, so only as a word of its own. */
const coupleCode = (n, code) => ({ form: n, kind: 'couple code', word: code });

/** `%2B91%20…` in an address, as it was before. */
const unquoted = (s) => s.replace(/(?:%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });

function find(text, values) {
  const plain = unquoted(text);
  const lower = plain.toLowerCase();
  const tight = packed(plain);
  return values.flatMap((v) => {
    const at = v.word ? plain.search(new RegExp(`\\b${v.word}\\b`)) : Math.max(-1, ...(v.texts || []).map((t) => lower.indexOf(t.toLowerCase())));
    if (at < 0 && !(v.packed || []).some((p) => tight.includes(p))) return [];
    return [{ form: v.form, kind: v.kind, ...(at >= 0 && { line: lower.slice(0, at).split('\n').length }) }];
  });
}

module.exports = { makeForm, valuesOf, PHRASES, coupleCode, find };
