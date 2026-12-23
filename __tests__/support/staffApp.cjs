/**
 * The staff's booking and session calls over HTTP with everything that leaves koott-b counted
 * (story 5.3). Use after the jest.mock lines of a test:
 *
 *   jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
 *   jest.mock('../utils/emailService', () => require('./support/staffApp.cjs').told('email'));   // the same for the three others
 *   const staff = require('./support/staffApp.cjs');
 *   staff.start(require);
 *
 *   staff.post(path, body) / put / get    as Operations; `as` ('finance', 'client') for another
 *   staff.sent()                          ['meet generateSessionMeetLink', 'email sendSessionConfirmation', ...]
 *   staff.calls(name)                     the arguments of each such call
 */
const journey = require('./journeyApp.cjs');
const fake = require('./fakeSupabase.cjs');

const { IDS } = journey;
const FINANCE = '0e2e0000-0000-4000-8000-000000000005';
const T2 = '0e2e0000-0000-4000-8000-000000000006';
const log = (global.__staffTold = global.__staffTold || { calls: [], answers: {} });

let made = 0;
const ANSWERS = {
  generateSessionMeetLink: () => { made += 1; return { success: true, meetLink: `https://meet.google.com/abc-defg-h${made}`, eventId: `evt_${made}`, eventLink: `https://calendar.google.com/event?eid=${made}` }; },
  updateCalendarEvent: (id) => ({ success: true, eventId: id, meetLink: 'https://meet.google.com/abc-old' }),
  sendSessionConfirmation: () => ({ clientEmailSent: true, psychologistEmailSent: true }),
};

/** A module whose every function notes the call. log.answers[name] answers in its place. */
const told = (who) => new Proxy({}, {
  get: (_, name) => (name === 'then' || name === '__esModule' || typeof name === 'symbol' ? undefined : async (...args) => {
    log.calls.push({ name: `${who} ${name}`, args });
    const answer = log.answers[name] || ANSWERS[name];
    return answer ? answer(...args) : { success: true };
  }),
});

let app;
function start(jestRequire) {
  const path = require('path');
  journey.setTestEnv();
  ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  app = journey.buildApp({
    '/api/admin': jestRequire('../routes/admin'),
    '/api/finance': jestRequire('../routes/finance'),
    '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../../routes/clients.js'), jestRequire, [path.join(__dirname, '../../controllers/clientController.js')]),
  });
}

function seed(tables = {}) {
  const people = journey.seedPeople();
  log.calls.length = 0;
  log.answers = {};
  const google = { access_token: 'a', refresh_token: 'r', expiry_date: 1 };
  fake.reset({
    users: [...people.users, { id: FINANCE, email: 'finance@e2e.test', role: 'finance', is_active: true }],
    clients: people.clients,
    psychologists: [
      { ...people.psychologists[0], phone: '+910000000001', google_calendar_credentials: google },
      { ...people.psychologists[0], id: T2, first_name: 'Other', email: 'other@e2e.test', phone: '+910000000002', google_calendar_credentials: google },
    ],
    packages: [], sessions: [], payments: [], client_packages: [], slot_locks: [], assessment_sessions: [], refund_requests: [], manual_booking_requests: [], audit_logs: [],
    ...tables,
  });
}

const WHO = { operations: IDS.ops, finance: FINANCE, client: IDS.user };
let asked = 0; // each request from its own address: the rate limits are not what is tested
const call = (method) => async (url, body, as = 'operations') => {
  asked += 1;
  const res = await require('supertest')(app)[method](url).timeout(20000)
    .set('Authorization', `Bearer ${journey.tokenFor(WHO[as], as)}`).set('X-Forwarded-For', `10.1.${asked >> 8}.${asked & 255}`).send(body);
  return res;
};
/** Until the messages that no answer waits for are out. */
const settle = async () => { for (let i = 0; i < 8; i += 1) await journey.settle(); };

module.exports = {
  IDS, FINANCE, T2, fake, told, start, seed, settle,
  post: call('post'), put: call('put'), get: call('get'),
  sent: () => log.calls.map((c) => c.name).filter((n) => !/reminder|Availab|isConfigured/i.test(n)),
  calls: (name) => log.calls.filter((c) => c.name.endsWith(` ${name}`)).map((c) => c.args),
  answer: (name, fn) => { log.answers[name] = fn; },
  day: journey.istDate,
};
