/**
 * Story 5.1, requirement 7: the search that deploy/local-aws/assessmentFlow.js makes in the logs finds
 * a client's values however they are written, and says nothing of field names or of the value itself.
 */
const { inspect } = require('util');
const { makeForm, valuesOf, PHRASES, coupleCode, find } = require('../deploy/local-aws/assessmentForms');
const { readSubmission, SLUGS } = require('../utils/assessments/submission');

const FORMS = Array.from({ length: 12 }, (_, n) => [n, SLUGS[n % 3], makeForm(n, SLUGS[n % 3])]);
const all = FORMS.flatMap((f) => valuesOf(...f));
const kinds = (text) => find(text, all).map((v) => `${v.form} ${v.kind}`);

it('koott-b takes every made-up form', () => {
  for (const [, slug, form] of FORMS) expect(readSubmission(slug, form).errors).toBeUndefined();
});

describe.each(FORMS)('form %i, %s', (n, slug, form) => {
  const { row } = readSubmission(slug, form);
  const own = valuesOf(n, slug, form).map((v) => `${n} ${v.kind}`);
  it.each([
    ['JSON', JSON.stringify(row)],
    ['JSON inside a line of JSON', JSON.stringify({ msg: JSON.stringify(row) })],
    ['console.log', inspect(row, { depth: 9 })],
    ['console.log inside a line of JSON', JSON.stringify({ msg: inspect(row, { depth: 9 }) })],
    ['an address', `GET /x?row=${encodeURIComponent(JSON.stringify(row))}`],
  ])('is found whole in %s', (_, text) => {
    // And no other form's values are.
    expect(kinds(`before\n${text}\nafter`)).toEqual(own);
    expect(find(text, [PHRASES])).toHaveLength(slug === 'kalyana-raman' ? 1 : 0);
  });

  it('its phone number and birth date are found in other shapes', () => {
    const digits = form.phone.replace(/\D/g, '');
    for (const text of [digits, digits.slice(2), `(${form.phone})`]) expect(kinds(text)).toEqual([`${n} phone number`]);
    const [y, m, d] = form.dob.split('-');
    for (const text of [`${d}/${m}/${y}`, `${y}${m}${d}`, row.dob]) expect(kinds(text)).toEqual([`${n} birth date`]);
  });
});

it('a whole sheet is found as a list and as digits, one answer is not', () => {
  const sheet = Object.values(FORMS[1][2].answers);
  for (const text of [JSON.stringify(sheet), inspect(sheet), sheet.join('')]) expect(kinds(text)).toEqual(['1 whole set of answers']);
  expect(kinds('{"1": 0, "2": 3} 5')).toEqual([]);
});

it('says where, and never what', () => {
  const [, , form] = FORMS[0];
  expect(find(`one\ntwo ${form.name}\n`, all)).toEqual([{ form: 0, kind: 'name', line: 2 }]);
});

it('field and column names are nobody\'s values', () => {
  expect(kinds('INSERT INTO assessment_submissions("address", "answers", "assessment", "consent", "couple_code", "dob", "email", "name", "partner", "phone", "request_key", "scores", "sex") SELECT $1; {"answers":null,"scores":"[redacted]"}')).toEqual([]);
});

it('a couple code counts only as a word of its own', () => {
  const values = [coupleCode(2, 'K7QMZ4')];
  expect(find('code K7QMZ4.', values)).toEqual([{ form: 2, kind: 'couple code', line: 1 }]);
  expect(find('XK7QMZ4X k7qmz4', values)).toEqual([]);
});
