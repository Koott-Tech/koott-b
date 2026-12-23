/**
 * Story 5.6: the reads that are small today, each with 2,400 rows it has to see. They answered
 * 1,000 (or their own limit) before. Rows as PostgREST answers them (support/pagedDatabase.cjs).
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, people, call, mostIds } = require('./support/manyRows.cjs');
const admin = require('../controllers/adminController');
const { workDone } = require('../utils/therapistStats');
const blog = require('../controllers/blogContentController');

jest.setTimeout(60000);
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

const NOW = new Date().toISOString();
const later = (i) => new Date(Date.UTC(2031, 0, 1) + i * 864e5).toISOString().slice(0, 10);
const many = (make) => Array.from({ length: 2400 }, (_, i) => ({ id: uuid(`row ${i}`), created_at: NOW, updated_at: NOW, ...make(i) }));
const session = (i) => ({ psychologist_id: THERAPIST.Asha, client_id: uuid(`c ${i}`), scheduled_time: '10:00:00', session_type: 'Individual Session' });
const data = async (handler, options) => (await call(handler, options)).body.data;

/** [the read, its rows, how many of them it saw] */
const READS = [
  ['a therapist\'s completed sessions', () => ({ sessions: many((i) => ({ ...session(i), status: 'completed' })) }), async () => (await workDone(THERAPIST.Asha)).sessions],
  ['requests to reschedule', () => ({ notifications: many((i) => ({ type: 'warning', title: 'Reschedule Request', message: 'x', related_type: 'session', related_id: uuid(`s ${i}`), is_read: false })), sessions: many((i) => ({ ...session(i), id: uuid(`s ${i}`) })) }),
    async () => (await data(admin.getRescheduleRequests)).filter((r) => r.session).length],
  ['event registrations', () => ({ event_registrations: many((i) => ({ event_slug: 'talk', full_name: `P ${i}` })), event_pages: [], cms: [] }), async () => (await data(admin.getEventRegistrations)).events.find((e) => e.event_slug === 'talk').registrations.length],
  ['booking leads, counted', () => ({ booking_leads: many(() => ({ status: 'booked' })) }), async () => (await data(require('../controllers/bookingLeadsController').list)).counts.booked],
  ['the scan for overlapping bookings', () => ({ psychologists: people(), clients: [], packages: [], sessions: many((i) => ({ ...session(i), status: 'booked', scheduled_date: later(Math.floor(i / 2)) })) }),
    async () => (await require('../services/overbookingCrawlerService').findOverbookings()).clashes.flat().length],
  ['the nightly check for double bookings', () => ({ psychologists: people(), clients: [], sessions: many((i) => ({ ...session(i), status: 'booked', scheduled_date: later(Math.floor(i / 2)) })) }),
    async () => 2 * await require('../services/dailyCalendarConflictAlert').checkSameSlotDoubleBookings()],
  ['therapists with open days', () => ({ psychologists: many((i) => ({ first_name: `T ${i}`, is_active: true })).slice(0, 800), packages: [], availability: many((i) => ({ psychologist_id: uuid(`row ${i % 800}`), date: later(i), is_available: true })) }),
    async () => (await call(require('../controllers/peopleController').therapistOnboarding)) && db.requests.filter((r) => r.table === 'availability').reduce((n, r) => n + r.rows, 0)],
  ['people on the site now', () => ({ analytics_events: many((i) => ({ environment: 'production', is_bot: false, event_name: 'other', anonymous_id: `a${i}`, occurred_at: NOW })) }), async () => (await data(require('../controllers/marketingController').live)).activeNow],
  ['blocked addresses', () => ({ security_logs: many((i) => ({ event_type: 'BLOCKED_REQUEST', ip_address: `203.0.${i >> 8}.${i % 256}`, timestamp: NOW })) }),
    async () => {
      Object.assign(process.env, { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'x' }); // else it reads nothing
      const monitor = require('../utils/securityMonitor');
      await monitor.loadMetrics();
      return monitor.metrics.suspiciousIPs.size;
    }],
  ['published posts', () => ({ blogs: many((i) => ({ slug: `b${i}`, status: 'published', published_at: NOW })) }), async () => (await blog.publishedPosts((q) => q)).length],
  ['posts of a category', () => ({ blogs: many((i) => ({ slug: `b${i}`, status: 'published', published_at: NOW })), blog_categories: [{ id: uuid('cat'), slug: 'cat', label: 'Cat' }], blog_post_categories: many((i) => ({ blog_id: uuid(`row ${i}`), category_id: uuid('cat') })) }),
    async () => (await data(blog.listCategories)).categories[0].post_count],
  ['messages of a conversation', () => ({ conversations: [{ id: uuid('talk'), client_id: uuid('c'), psychologist_id: THERAPIST.Asha }], messages: many(() => ({ conversation_id: uuid('talk') })) }),
    async () => (await call(require('../controllers/messageController').getMessages, { params: { conversationId: uuid('talk') }, user: { id: THERAPIST.Asha, role: 'psychologist' } })).body.message.messages.length],
];

test.each(READS)('%s: all 2,400', async (_name, rows, read) => {
  db.load(rows());
  expect(await read()).toBe(2400);
  expect(mostIds(db.requests)).toBeLessThanOrEqual(100);
});

test('booking leads: a count that fails is an error, a missing table still says so', async () => {
  const { list } = require('../controllers/bookingLeadsController');
  db.load({ booking_leads: [] });
  db.fail({ table: 'booking_leads', on: 3 });
  expect((await call(list)).statusCode).toBe(500);
  db.missingTables.add('booking_leads');
  expect((await call(list)).statusCode).toBe(503);
});
