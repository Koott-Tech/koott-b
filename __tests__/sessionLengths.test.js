/**
 * Story 5.8, criterion 14: there is one table of session lengths, utils/sessionMeetDuration.js.
 * Free times, clashes, calendars, emails and receipts read it; the source check below refuses a
 * second one.
 */
const fs = require('fs');
const path = require('path');
const fake = require('./support/fakeSupabase.cjs');
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const { getMeetEventDurationMinutes, bookedMinutes } = require('../utils/sessionMeetDuration');

describe('the lengths', () => {
  it.each([
    ['individual', 50], ['package_3', 50], [null, 50], ['couple', 80], ['couple_package_6', 80],
    ['psychiatry_15', 15], ['psychiatry_15_package_3', 15], ['psychiatry_30', 30],
    ['cs_init_parent', 60], ['cs_init_child', 90], ['cs_init_family', 120], ['cs_fu_basic_parent', 60], ['cs_fu_basic_child', 60], ['cs_fu_basic_family', 90],
    [' Couple ', 80],
  ])('%s: %d minutes', (type, minutes) => expect(getMeetEventDurationMinutes(type)).toBe(minutes));
  it('as booked: what staff typed, else its package, else its own type', () => {
    expect(bookedMinutes({ packageType: 'couple', durationMinutes: 100 })).toBe(100);
    expect(bookedMinutes({ packageType: 'psychiatry_15', sessionType: 'Couple Session', durationMinutes: 0 })).toBe(15);
    expect(bookedMinutes({ sessionType: 'Couple Session' })).toBe(80);
    expect(bookedMinutes({ sessionType: 'free_assessment' })).toBe(20);
    expect(bookedMinutes({})).toBe(50);
  });
});

it('a therapist’s hours count each session at its own length', async () => {
  const type = (id, package_type) => ({ id, package_type });
  const done = (id, package_id) => ({ id, psychologist_id: 't', client_id: 'c', status: 'completed', session_type: 'Individual Session', package_id });
  fake.reset({ packages: [type('a', 'psychiatry_15'), type('b', 'cs_init_family')], sessions: [done('1', 'a'), done('2', 'a'), done('3', 'b'), done('4', null)] });
  expect((await require('../utils/therapistStats').workDone('t')).hours).toBe(3); // 15 + 15 + 120 + 50 minutes
});

describe('no second table', () => {
  const ROOT = path.join(__dirname, '..');
  const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return files(path.join(dir, e.name));
    return e.name.endsWith('.js') ? [path.join(dir, e.name)] : [];
  });
  const N = '(?:15|20|30|50|80|90|120)';
  const RULES = [
    new RegExp(`['"\`]?(?:individual|couple\\w*|psychiatry_\\w+|cs_\\w+)['"\`]?\\s*:\\s*${N}\\b`, 'g'), // { couple: 80 }
    new RegExp(`(?:couple|psychiatry|cs_)[^\\n;]{0,60}\\?\\s*${N}\\s*:\\s*${N}\\b`, 'gi'), // isCouple ? 80 : 50
    new RegExp(`\\b(?:session|slot|meet|booked)?(?:duration|minutes)(?:Minutes)?\\s*[:=]\\s*${N}\\s*[,;}\\n]`, 'gi'), // durationMinutes: 50
    new RegExp(`addMinutesToTime\\([^()]*,\\s*${N}\\)`, 'g'),
    new RegExp(`\\.add\\(\\s*${N}\\s*,\\s*['"]min`, 'g'), // start.add(50, 'minute')
  ];
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  const lengthsIn = (src) => RULES.flatMap((re) => [...strip(src).matchAll(re)].map((m) => m[0].trim()));
  const ALLOWED = { 'utils/sessionMeetDuration.js': /./, 'utils/meetEventHelper.js': /^minutes: 15 }$/ }; // the table; Google's reminder before a session

  it('finds the ones this story removed', () => {
    ['const SESSION_MINUTES = { individual: 50, couple: 80 };', 'const m = isCouple ? 80 : 50;', 'finalize(id, { durationMinutes: 50 })', 'endTime: addMinutesToTime(time, 20)', "start.add(50, 'minute')"]
      .forEach((line) => expect([line, lengthsIn(line).length > 0]).toEqual([line, true]));
  });
  it('and finds none now', () => {
    const found = Object.fromEntries(['controllers', 'services', 'utils', 'jobs', 'routes'].flatMap(files)
      .map((f) => [f, lengthsIn(fs.readFileSync(path.join(ROOT, f), 'utf8')).filter((hit) => !ALLOWED[f]?.test(hit))])
      .filter(([, hits]) => hits.length));
    expect(found).toEqual({});
  });
});
