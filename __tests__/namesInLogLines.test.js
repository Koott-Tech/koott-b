/**
 * Story 5.9, part g: a log line of a service or a job names a therapist or a client by id, never by
 * name, email address or phone number. utils/redact.js cannot know a name in the middle of a sentence.
 *
 * The first test reads every console.* and logger.* call in FOLDERS; the second runs the daily check
 * of calendars, which wrote both.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../services/calendarSyncService', () => ({ syncPsychologistCalendar: jest.fn() }));
jest.mock('../utils/googleCalendarService', () => ({}));

const fs = require('fs');
const path = require('path');
const util = require('util');
const { parse } = require('@babel/parser');
const fake = require('./support/fakeSupabase.cjs');

const ROOT = path.join(__dirname, '..');
const FOLDERS = ['services', 'jobs'];
/** Still to do, with the calendar sync itself. Take the entry away once its lines are clean. */
const TO_DO = ['services/calendarSyncService.js'];

const filesIn = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? filesIn(`${dir}/${e.name}`) : /\.c?js$/.test(e.name) ? [`${dir}/${e.name}`] : []));
const PERSONAL = /^(?:(?:client|psychologist|therapist|psych|patient|user|full|first|last|child)_?name|(?:\w+_?)?(?:email|phone|phone_?number|mobile)|pName)$/i;
const CONSTANT = /^[A-Z_]+$/; // ALERT_EMAIL: a setting of staff's, not a person's
const LOGS = /^(?:console|logger|log)\.(?:log|info|warn|error|debug)$/;
const isNode = (v) => v && typeof v === 'object' && (Array.isArray(v) || typeof v.type === 'string');

/** The lines of a source whose log call prints a value called a name, an email address or a phone number. */
function linesWithPeople(src) {
  const found = [];
  const each = (node, visit) => {
    if (Array.isArray(node)) { node.filter(Boolean).forEach((n) => each(n, visit)); return; }
    if (visit(node) === false) return;
    Object.values(node).filter(isNode).forEach((v) => each(v, visit));
  };
  const printed = (call) => {
    const look = (n) => {
      if (n.type === 'UnaryExpression') return false; // !!email prints no address
      if (n.type === 'ObjectProperty' && !n.computed) { each([n.value], look); return false; } // the value, not its key
      if (n.type === 'ConditionalExpression') { each([n.consequent, n.alternate], look); return false; }
      return note(n, call);
    };
    each(call.arguments, look);
  };
  const note = (n, call) => { if (n.type === 'Identifier' && PERSONAL.test(n.name) && !CONSTANT.test(n.name)) found.push(call.loc.start.line); };
  each(parse(src, { sourceType: 'unambiguous' }).program, (n) => {
    if (n.type === 'CallExpression' && LOGS.test(src.slice(n.callee.start, n.callee.end))) printed(n);
  });
  return [...new Set(found)];
}

it('no log line of a service or a job prints a name, an email address or a phone number', () => {
  const files = FOLDERS.flatMap(filesIn).filter((f) => !TO_DO.includes(f));
  expect(files.length).toBeGreaterThan(30);
  expect(files.flatMap((f) => linesWithPeople(fs.readFileSync(path.join(ROOT, f), 'utf8')).map((line) => `${f}:${line}`))).toEqual([]);
});

it.each([
  ['console.log(`for ${psychologist.first_name}`)', [1]],
  ["console.error('to', clientEmail)", [1]],
  ['logger.info({ phone: client.phone_number })', [1]],
  ['console.log(`for ${psychologist.id}`, !!clientEmail, job.name, { hasEmail: !!client.email })', []],
])('the check reads %s', (src, lines) => {
  expect(linesWithPeople(src)).toEqual(lines);
});

it('the daily check of calendars names therapists and clients by id', async () => {
  const lines = [];
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation((...args) => lines.push(util.format(...args))));
  const sync = require('../services/calendarSyncService').syncPsychologistCalendar;
  sync.mockRejectedValueOnce(new Error('no calendar'));
  const session = { psychologist_id: 'therapist-1', scheduled_date: '2099-01-05', scheduled_time: '10:00:00', status: 'booked' };
  fake.reset({
    psychologists: [{ id: 'therapist-1', first_name: 'Zebulon', last_name: 'Quillfeather', email: 'zebulon@example.test', google_calendar_credentials: { access_token: 'x' } }],
    clients: [{ id: 'client-1', first_name: 'Quokka', last_name: 'Berry', phone_number: '9876543210' }],
    sessions: [{ id: 's1', client_id: 'client-1', ...session }, { id: 's2', client_id: null, ...session }],
  });
  await require('../services/dailyCalendarConflictAlert').checkForConflicts();
  jest.restoreAllMocks();
  const text = lines.join('\n');
  expect(text).toMatch(/DOUBLE-BOOKED: psychologist therapist-1 on 2099-01-05 10:00:00/);
  expect(text).toMatch(/client=client-1 .*sid=s1/);
  expect(text).toMatch(/Error syncing calendar for psychologist therapist-1/);
  expect(text).toMatch(/Error checking psychologist therapist-1/); // the stand-in for Google has no events to give
  expect(text).not.toMatch(/Zebulon|Quillfeather|zebulon@|Quokka|Berry|9876543210/);
});
