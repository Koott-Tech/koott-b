/**
 * koott-b on production's rows (story 2.4): the parts that need no database. The rest is in
 * deploy/local-aws/proveUpgrade.js and upgradedFlow.js.
 *   - the rules left off while rows are copied are the ones the command puts back
 *   - a therapist's expertise, stored as text, reads as a list everywhere koott-b reads it
 *   - the day a session is completed is India's
 */
const fs = require('fs');
const path = require('path');
const { RULES } = require('../scripts/production-upgrade/rules');
const { withLists, readExpertiseAsList, hasExpertise } = require('../utils/expertiseText');
const { istNow } = require('../utils/istDate');

it('0067 takes off exactly the rules that rules.js puts back', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0067_ready_for_production_rows.sql'), 'utf8');
  const off = [...sql.matchAll(/drop (?:index|constraint) if exists (?:public\.)?(\w+);/g)].map((m) => m[1]).filter((n) => n !== 'psychologists_expertise_idx');
  expect(off.sort()).toEqual(RULES.map((r) => r.name).sort());
});

describe('expertise stored as text', () => {
  const answer = (rows) => new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
  const read = async (rows) => JSON.parse(await readExpertiseAsList(answer(rows)).text());

  it('reads as the list it would be; a list, nothing and other fields stay', async () => {
    expect(await read([{ area_of_expertise: 'Anxiety and stress, grief (loss)', description: 'a, b' }])).toEqual([{ area_of_expertise: ['Anxiety and stress', 'grief (loss)'], description: 'a, b' }]);
    expect(await read([{ area_of_expertise: ['a', 'b, c'] }, { area_of_expertise: null }, { area_of_expertise: '' }])).toEqual([{ area_of_expertise: ['a', 'b, c'] }, { area_of_expertise: null }, { area_of_expertise: [] }]);
  });

  it('inside another row, and with marks and line breaks in the text', async () => {
    expect(await read([{ id: 1, psychologist: { area_of_expertise: 'He said "x",\nകോപം, \\' } }])).toEqual([{ id: 1, psychologist: { area_of_expertise: ['He said "x"', 'കോപം', '\\'] } }]);
  });

  it('does not touch the same words written by a person in another field', () => {
    const said = JSON.stringify([{ note: '"area_of_expertise": "a, b"' }]);
    expect(withLists(said)).toBe(said);
  });

  it('a filter asks for every one of the values', () => {
    expect(hasExpertise({ area_of_expertise: ['a', 'b'] }, ['a', 'b'])).toBe(true);
    expect(hasExpertise({ area_of_expertise: ['a'] }, ['a', 'b'])).toBe(false);
    expect(hasExpertise({ area_of_expertise: null }, ['a'])).toBe(false);
  });
});

it('a session completed at 1 in the morning in India keeps India\'s day', () => {
  const at = new Date('2026-12-23T19:30:00.000Z');
  expect(istNow(at)).toBe('2026-12-24T01:00:00.000+05:30');
  expect(new Date(istNow(at)).getTime()).toBe(at.getTime());
  const code = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'psychologistController.js'), 'utf8');
  expect(code).not.toMatch(/completion_date\s*[:=]\s*new Date\(\)\.toISOString\(\)/);
});
