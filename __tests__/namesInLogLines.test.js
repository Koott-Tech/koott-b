/**
 * Story 5.9, part g: a log line names a therapist or a client by id, never by name, email address or
 * phone number, and holds no whole profile, request body, title of a calendar entry or subject of an
 * email. utils/redact.js cannot know a name in the middle of a sentence.
 *
 * The first test reads every log call in FOLDERS and FILES, over as many lines as it takes; the last
 * runs the daily check of calendars, which wrote names and phone numbers.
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
const FOLDERS = ['controllers', 'services', 'utils', 'routes', 'jobs', 'middleware', 'config'];
const FILES = ['server.js', 'worker.js'];
/** Not read yet, and why. Take an entry away once its lines are clean. */
const TO_DO = {
  'services/calendarSyncService.js': 'its lines change with the calendar sync itself (story 5.12)',
  // Being changed in other work at the same time (story 5.9): read them once that is in.
  'utils/calendarEntry.js': 'other work',
  'services/sessionWork.js': 'other work',
  'services/sessionMoveWork.js': 'other work',
  'controllers/razorpayWebhookController.js': 'other work',
  'controllers/financeController.js': 'other work',
  'jobs/runner.js': 'other work',
  'worker.js': 'other work',
};

const filesIn = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? filesIn(`${dir}/${e.name}`) : /\.c?js$/.test(e.name) ? [`${dir}/${e.name}`] : []));
const PERSONAL = /^(?:(?:client|psychologist|therapist|psych|patient|user|full|first|last|child)_?name|(?:\w+_?)?(?:email|phone|phone_?number|mobile)|pName|summary|subject|\w*eventTitle|\w*recipients?|\w*attendees)$/i;
// A whole record or request body: fine as the source of an id, not as the value that is printed.
const WHOLE = /^(?:client|psychologist|therapist|patient|user|profile|session|body|\w*(?:user|client|psychologist|profile|update|event|session)(?:Data|Details|Payload))$/i;
const CONSTANT = /^[A-Z_]+$/; // ALERT_EMAIL: a setting of staff's, not a person's
const LOGS = /^(?:(?:console|logger|log)\.(?:log|info|warn|error|debug|fatal)|userInteractionLogger\.log\w+|log|logError)$/;
const isNode = (v) => v && typeof v === 'object' && (Array.isArray(v) || typeof v.type === 'string');

/** The name of what an expression ends in: `email` of client.email, `body` of req.body. */
const lastName = (n) => {
  if (n.type === 'Identifier') return n.name;
  return /^(?:Optional)?MemberExpression$/.test(n.type) && !n.computed ? n.property.name : '';
};

/** The expressions whose value itself is printed. */
function values(n) {
  if (!n) return [];
  if (Array.isArray(n)) return n.flatMap(values);
  switch (n.type) {
    case 'TemplateLiteral': return values(n.expressions);
    case 'ObjectExpression': return values(n.properties);
    case 'ObjectProperty': return values(n.value);
    case 'ArrayExpression': return values(n.elements);
    case 'SpreadElement': return values(n.argument);
    case 'ConditionalExpression': return values([n.consequent, n.alternate]);
    case 'LogicalExpression': return values([n.left, n.right]);
    case 'BinaryExpression': return n.operator === '+' ? values([n.left, n.right]) : [];
    case 'CallExpression': return n.callee.object?.name === 'JSON' ? values(n.arguments[0]) : [n];
    default: return [n];
  }
}

/** The lines of a source whose log call prints a person's name, address or number, or a whole record. */
function linesWithPeople(src) {
  const found = [];
  const each = (node, visit) => {
    if (Array.isArray(node)) { node.filter(Boolean).forEach((n) => each(n, visit)); return; }
    if (visit(node) === false) return;
    Object.values(node).filter(isNode).forEach((v) => each(v, visit));
  };
  const printed = (call) => {
    const look = (n) => {
      if (n.type === 'UnaryExpression' || lastName(n) === 'length') return false; // !!email prints no address
      if (n.type === 'ObjectProperty' && !n.computed) { each([n.value], look); return false; } // the value, not its key
      if (n.type === 'ConditionalExpression') { each([n.consequent, n.alternate], look); return false; }
      return note(n, call);
    };
    each(call.arguments, look);
    if (values(call.arguments).some((n) => WHOLE.test(lastName(n)))) found.push(call.loc.start.line);
  };
  const note = (n, call) => { if (n.type === 'Identifier' && PERSONAL.test(n.name) && !CONSTANT.test(n.name)) found.push(call.loc.start.line); };
  each(parse(src, { sourceType: 'unambiguous' }).program, (n) => {
    if (n.type === 'CallExpression' && LOGS.test(src.slice(n.callee.start, n.callee.end))) printed(n);
  });
  return [...new Set(found)];
}

it('no log line prints a name, an email address, a phone number, a title or a whole record', () => {
  const all = [...FOLDERS.flatMap(filesIn), ...FILES];
  expect(Object.keys(TO_DO).filter((f) => !all.includes(f))).toEqual([]);
  const files = all.filter((f) => !(f in TO_DO));
  expect(files.length).toBeGreaterThan(250);
  expect(files.flatMap((f) => linesWithPeople(fs.readFileSync(path.join(ROOT, f), 'utf8')).map((line) => `${f}:${line}`))).toEqual([]);
});

it.each([
  ['console.log(`for ${psychologist.first_name}`)', [1]],
  ["console.error('to', clientEmail)", [1]],
  ['logger.info({ phone: client.phone_number })', [1]],
  ['console.log(\'Final values:\', {\n  id,\n  clientName,\n});', [1]],
  ["userInteractionLogger.logInteraction({ details: { requestBody: req.body } })", [1]],
  ["console.log('Update data:', updateData)", [1]],
  ["console.error('failed', JSON.stringify(req.user, null, 2))", [1]],
  ['log(`made ${event.summary}`)', [1]],
  ['console.log(Object.keys(updateData), req.body.package_id, attendees.length, session.id)', []],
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
