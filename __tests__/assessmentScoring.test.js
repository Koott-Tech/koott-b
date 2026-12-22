/**
 * Story 5.1, criteria 2 and 3: the public assessments score as production does, and their reports
 * keep their pages. fixtures/assessmentScores.json was made by production's own scorer.
 */
const golden = require('./fixtures/assessmentScores.json');
const { scoreBigFive, scoreDass21, KR_DOMAINS } = require('../utils/assessments/instruments');
const reports = require('../utils/assessments/reports');
const fs = require('fs');
const path = require('path');
const { PDFDocument, PDFDict, PDFName } = require('pdf-lib');

const answers = (sheet) => Object.fromEntries([...sheet].map((c, i) => [i + 1, Number(c)]));

it.each(Object.entries(golden.bigFive))('Big Five, %s', (_, [sheet, expected]) => {
  expect(scoreBigFive(answers(sheet)).map((t) => [t.mean, t.pct])).toEqual(expected);
});

it.each(Object.entries(golden.dass21))('DASS-21, %s', (_, [sheet, expected]) => {
  expect(scoreDass21(answers(sheet)).map((t) => [t.score, t.severity, t.pct])).toEqual(expected);
});

it('the fixture has every reverse item alone and every band', () => {
  expect(Object.keys(golden.bigFive).filter((k) => k.startsWith('reverse item'))).toHaveLength(16);
  expect(Object.keys(golden.dass21).filter((k) => /, (highest|lowest)$/.test(k))).toHaveLength(24);
});

describe('the reports', () => {
  const participant = { name: 'Test Person', date: '22 December 2026', email: 't@example.test', phone: '9876543210', sex: 'Female', dob: '3 May 1990' };
  const written = KR_DOMAINS.map((d) => d.questions.map(() => 'We talk about it.'));
  // Page counts of production's own output for the same answers.
  it.each([
    ['Big Five', 2, () => reports.buildBigFiveReport({ participant, answers: answers('3'.repeat(44)) })],
    ['DASS-21', 1, () => reports.buildDass21Report({ participant, answers: answers('1'.repeat(21)) })],
    ['Kalyana Raman themes', 1, () => reports.buildKalyanaThemesReport({ participant, answers: written })],
    ['Kalyana Raman comparison', 2, () => reports.buildKalyanaComparisonSheet({ participant, partner: 'B' })],
  ])('%s: %i page(s)', async (_, pages, build) => {
    expect((await PDFDocument.load(await build())).getPageCount()).toBe(pages);
  });
});

// The repo is public, and design tools write their user's name into a PDF.
const ASSETS = path.join(__dirname, '..', 'assets');
it.each(fs.readdirSync(ASSETS).filter((f) => f.endsWith('.pdf')))('assets/%s names no person as its author or creator', async (file) => {
  const { context } = await PDFDocument.load(fs.readFileSync(path.join(ASSETS, file)), { updateMetadata: false });
  const found = context.enumerateIndirectObjects().flatMap(([, o]) => {
    const dict = o instanceof PDFDict ? o : o.dict;
    if (!dict) return [];
    if (dict.get(PDFName.of('Type')) === PDFName.of('Metadata')) return ['XMP']; // it can hold names of its own
    return ['Author', 'Creator'].flatMap((k) => { const v = dict.lookup(PDFName.of(k)); return v && v.decodeText ? [v.decodeText()] : []; });
  });
  expect(found.filter((v) => !['(anonymous)', '(unspecified)'].includes(v))).toEqual([]);
});
