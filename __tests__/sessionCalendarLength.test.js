/**
 * "Add to calendar" ends when the session ends: the .ics file and the Google link both take the
 * length from the one table (utils/sessionMeetDuration.js, by package type). A session without a
 * package goes by its session_type: 80 minutes for a couple, else 50.
 *
 * No network: Supabase is in memory, side effects are stubbed.
 */
const path = require('path');

jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn() } })));
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const SESSION = '0e2e0000-0000-4000-8000-0000000005c1';
const PACKAGE = '0e2e0000-0000-4000-8000-0000000005c2';

const seed = ({ packageType, sessionType = 'Individual Session', time = '10:00:00', packages } = {}) => fake.reset({
  ...journey.seedPeople(),
  sessions: [{
    id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked',
    scheduled_date: '2027-01-15', scheduled_time: time, session_type: sessionType,
    package_id: packageType === undefined ? null : PACKAGE,
  }],
  packages: packages || (packageType === undefined ? [] : [{ id: PACKAGE, package_type: packageType }]),
});

const get = (url) => request(app).get(`/api/clients/sessions/${SESSION}/${url}`)
  .set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);

/** Start and end as each of the two gives them, as UTC stamps. */
const inFile = async () => {
  const res = await get('calendar.ics');
  expect(res.status).toBe(200);
  return [/\r\nDTSTART:(\S+)\r\n/.exec(res.text)[1], /\r\nDTEND:(\S+)\r\n/.exec(res.text)[1]];
};
const inLink = async () => {
  const res = await get('calendar');
  expect(res.status).toBe(200);
  return new URL(res.body.data.google).searchParams.get('dates').split('/');
};

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

// 10:00 in India is 04:30 UTC.
const LENGTHS = [
  [15, 'psychiatry_15', '20270115T044500Z'],
  [30, 'psychiatry_30_package_3', '20270115T050000Z'],
  [50, 'individual', '20270115T052000Z'],
  [60, 'cs_init_1_parent', '20270115T053000Z'],
  [80, 'couple_package_3', '20270115T055000Z'],
  [90, 'cs_init_1_child', '20270115T060000Z'],
  [120, 'cs_init_1_family', '20270115T063000Z'],
];

describe.each([['the .ics file', inFile], ['the Google link', inLink]])('%s', (_name, times) => {
  it.each(LENGTHS)('%i minutes for %s', async (_minutes, packageType, end) => {
    seed({ packageType });
    expect(await times()).toEqual(['20270115T043000Z', end]);
  });

  it('goes by the package, not by session_type, when they differ', async () => {
    seed({ packageType: 'psychiatry_15', sessionType: 'couple' });
    expect(await times()).toEqual(['20270115T043000Z', '20270115T044500Z']);
  });

  it('ends on the next UTC day when the session runs past midnight there', async () => {
    seed({ packageType: 'cs_init_1_family', time: '05:00:00' });
    expect(await times()).toEqual(['20270114T233000Z', '20270115T013000Z']);
  });

  it.each([
    ['couple', '20270115T055000Z'],
    ['Marital Therapy', '20270115T055000Z'],
    ['relationship', '20270115T055000Z'],
    ['Individual Session', '20270115T052000Z'],
    [null, '20270115T052000Z'],
  ])('without a package, session_type %s decides', async (sessionType, end) => {
    seed({ sessionType });
    expect(await times()).toEqual(['20270115T043000Z', end]);
  });

  it('goes by session_type when the package row is gone or has no type', async () => {
    seed({ packageType: 'x', packages: [], sessionType: 'couple' });
    expect(await times()).toEqual(['20270115T043000Z', '20270115T055000Z']);
    seed({ packageType: null, sessionType: 'couple' });
    expect(await times()).toEqual(['20270115T043000Z', '20270115T055000Z']);
  });
});

describe('a failed read sends no calendar, never a wrong length', () => {
  const error = { code: '57014', message: 'canceling statement due to statement timeout' };
  it.each(['packages', 'sessions'])('of %s', async (table) => {
    for (const [url, message] of [
      ['calendar.ics', 'Could not build that calendar file.'],
      ['calendar', 'Could not build those calendar links.'],
    ]) {
      seed({ packageType: 'psychiatry_15' });
      fake.failNext(table, 'select', error);
      const res = await get(url);
      expect(res.status).toBe(500);
      expect(res.body.message).toBe(message);
      expect(JSON.stringify(res.body)).not.toMatch(/2027|timeout/);
    }
  });

  it('another client\'s session is still 404, and its package is not read', async () => {
    fake.reset({ ...journey.seedPeople(), sessions: [{ id: SESSION, client_id: 'someone-else', package_id: PACKAGE }], packages: [] });
    expect((await get('calendar.ics')).status).toBe(404);
    expect((await get('calendar')).status).toBe(404);
    expect(fake.log.some((e) => e.table === 'packages')).toBe(false);
  });
});
