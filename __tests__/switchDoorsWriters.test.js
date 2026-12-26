/**
 * What gets past the bookings door on purpose, and nothing else (story 2.3, criterion 8). Every route that
 * is not a GET stands behind it (switchDoorsRoutes.test.js), every job behind the jobs door (jobLocks.test.js).
 * Left are GETs that also write, and jobs that a route starts. A new one of either turns this file red: put
 * it behind the door (utils/switchDoors.js, enter()), or name it below with the reason why it may write.
 */
const fs = require('fs');
const path = require('path');
const { getsThatWrite } = require('./support/getsThatWrite.cjs');
const { TABLES } = require('../scripts/database-copy/sides');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

/** Behind the door: the file that asks it, before anything is written. */
const ASKS = {
  'routes/payment.js /booking-status/:orderId': 'controllers/paymentStatusController.js',
  'routes/availability.js /psychologist/:id/range': 'routes/availability.js',
  'routes/clients.js /packages': 'controllers/clientController.js',
  'routes/oauth.js /oauth2/callback': 'utils/switchDoors.js', // CHANGING_GETS
};
/** From any GET. */
const EVERYWHERE = {
  'utils/lastActive.js update users': 'asks the door itself',
  'services/financeDashboard.js upsert monthly_finance_dashboard': 'asks the door itself',
  'utils/auditLogger.js insert audit_logs': 'who read what is written down also while the door is shut',
  'utils/securityMonitor.js insert security_logs': 'the same',
  'utils/googleTokenStore.js upsert TABLE': 'a fresh Google token must be kept, or Google is locked out; google_oauth_tokens is not copied',
};
/** Only from there. None is a copied table. */
const NOT_COPIED = {
  'routes/blogs.js /slug/:slug': ['controllers/blogController.js update blogs'],
  'routes/assessments.js /admin': ['controllers/assessmentsController.js insert assessments'],
  'routes/people.js /': ['controllers/peopleController.js delete team_members'],
  'routes/admin.js /price-suggestions': ['utils/priceSuggestions.js rpc price_suggestions_now'], // only reads: declared stable in 0096, so Postgres refuses a write in it
  'routes/marketing.js /saved': ['controllers/marketingController.js delete marketing_saved_reports'], // its DELETE
};
/** These only read: mkt_event_counts, mkt_sales, mkt_bookings and the like (0040). */
const READING = 'controllers/marketingController.js rpc fn';

const found = getsThatWrite();

it('reads every GET of the routes', () => {
  expect(found.gets).toBeGreaterThan(200);
  expect(found.lost.filter((at) => !/before its routes$/.test(at))).toEqual([]);
});

it('no GET writes that is not behind the door or named here with its reason', () => {
  const unnamed = [...found].filter(([at]) => !ASKS[at] && at !== 'server.js before its routes').flatMap(([at, writes]) => writes
    .filter((w) => !EVERYWHERE[w] && !NOT_COPIED[at]?.includes(w) && !(at.startsWith('routes/marketing.js') && w === READING)).map((w) => `${at}: ${w}`));
  expect(unnamed).toEqual([]);
  // What stands before all routes: the logs, and the staff task "Email is not going out" (new tables).
  const before = found.get('server.js before its routes').filter((w) => !EVERYWHERE[w]);
  expect(before.filter((w) => !/^(controllers\/tasksController|services\/emailDownTask|utils\/people|utils\/whatsapp\/record)\.js /.test(w))).toEqual([]);
});

it('what is named is still there, asks the door, and is not a copied table', () => {
  Object.entries(ASKS).forEach(([at, file]) => {
    expect([at, found.has(at)]).toEqual([at, true]);
    expect(read(file)).toMatch(/switchDoors'\)|CHANGING_GETS = new Set\(\['\/api\/oauth2\/callback'\]\)/);
  });
  ['utils/lastActive.js', 'services/financeDashboard.js', 'services/accountPasswords.js'].forEach((file) => expect(read(file)).toContain("require('../utils/switchDoors')".replace('../utils', file.startsWith('utils') ? '.' : '../utils')));
  Object.entries(NOT_COPIED).forEach(([at, writes]) => writes.forEach((w) => {
    expect([at, found.get(at)]).toEqual([at, expect.arrayContaining([w])]);
    expect(TABLES).not.toContain(w.split(' ').at(-1));
  }));
  expect(read('supabase/migrations/0096_price_suggestions.sql')).toMatch(/function public\.price_suggestions_now\([^)]*\) returns jsonb\nlanguage sql stable\n/);
  expect(TABLES).not.toContain('google_oauth_tokens');
  const functions = [...read('controllers/marketingController.js').matchAll(/rpc(?:All)?\('(\w+)'/g)].map((m) => m[1]);
  expect(functions.length).toBeGreaterThan(3);
  expect(functions.filter((f) => !/^mkt_/.test(f))).toEqual([]);
});

it('a route starts a job only behind the jobs door', () => {
  // The functions the registry runs, and those beside them that only call one (`triggerReminderCheck() { … this.x() }`).
  const starts = new Set();
  [...read('jobs/registry.js').matchAll(/require\('(\.\.?\/(?:services|utils|analytics)?\/?[^']+)'\)\.(\w+)\(/g)].forEach(([, from, fn]) => {
    starts.add(fn);
    const file = path.relative(path.join(__dirname, '..'), require.resolve(path.join(__dirname, '..', 'jobs', from)));
    [...read(file).matchAll(new RegExp(`(\\w+)\\([^)]*\\)\\s*\\{[^{}]*\\bthis\\.${fn}\\(`, 'g'))].forEach((m) => starts.add(m[1]));
  });
  expect([...starts]).toEqual(expect.arrayContaining(['runAutoTasks', 'triggerReminderCheck', 'triggerConflictCheck', 'trigger']));
  const by = [];
  ['routes', 'controllers'].forEach((dir) => fs.readdirSync(path.join(__dirname, '..', dir)).filter((f) => f.endsWith('.js')).forEach((f) => {
    [...read(`${dir}/${f}`).matchAll(/\.(\w+)\(/g)].filter((m) => starts.has(m[1]) && !['run', 'update', 'digest'].includes(m[1])).forEach((m) => by.push(`${dir}/${f} ${m[1]}`));
  }));
  // Each stands in JOBS_BY_HAND of utils/switchDoors.js, in this order.
  expect(by).toEqual(['routes/admin.js triggerReminderCheck', 'routes/admin.js triggerConflictCheck', 'routes/admin.js trigger', 'routes/tasks.js runAutoTasks']);
  expect([...require('../utils/switchDoors').JOBS_BY_HAND]).toHaveLength(by.length);
});
