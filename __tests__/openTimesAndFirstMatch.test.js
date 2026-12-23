/**
 * Story 5.6, criteria 4, 6 and 7: a booked time is never offered, however many sessions the
 * therapist has; where the code takes "the first" of several rows it is always the same, right one;
 * and a failed read never becomes a free time. Rows: support/manyRows.cjs, answered as PostgREST
 * does (support/pagedDatabase.cjs).
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, people, call } = require('./support/manyRows.cjs');
const availability = require('../controllers/availabilityController');
const psychologist = require('../controllers/psychologistController');
const calendar = require('../utils/availabilityCalendarService');
const { clientTimeZoneByPhone } = require('../utils/clientTimeZone');
const { getRecurringBlocksForPsychologist } = require('../utils/recurringBlocksHelper');
const { calculateAndRecordCommission } = require('../services/commissionCalculationService');
const crawler = require('../services/overbookingCrawlerService');

jest.setTimeout(30000);
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

const ASHA = THERAPIST.Asha;
const DAY = '2026-12-15';
const day = (date, times, more = {}) => ({ id: uuid(`day ${date} ${times}`), psychologist_id: ASHA, date, time_slots: times, is_available: true, created_at: '2026-10-01T00:00:00+00:00', ...more });
const booked = (id, date, time, more = {}) => ({
  id, psychologist_id: ASHA, client_id: uuid('client'), package_id: null, status: 'booked', scheduled_date: date, scheduled_time: time, price: 1000, session_type: 'Individual Session', created_at: '2026-10-01T00:00:00+00:00', ...more,
});
/** 1,100 booked sessions, `special` among them with the id that sorts last. */
const LAST = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const busy = (special = booked(LAST, DAY, '10:00:00')) => [
  ...Array.from({ length: 1099 }, (_, i) => booked(uuid(`busy ${i}`), `2027-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, `${String(9 + (i % 8)).padStart(2, '0')}:00:00`)),
  special,
];
const seedTimes = (more = {}) => db.load({
  psychologists: people(), availability: [day(DAY, ['09:00', '10:00', '11:00'])], sessions: busy(), assessment_sessions: [], psychologist_recurring_blocks: [], ...more,
});
const daysOf = (res) => res.body.data.availability || res.body.data; // the two addresses differ
const slotsOn = (res) => daysOf(res).find((d) => d.date === DAY).time_slots;
const publicTimes = () => call(availability.getAvailability, { query: { psychologist_id: ASHA } });
const ownTimes = () => call(psychologist.getAvailability, { user: { id: ASHA, role: 'psychologist' } });

describe('criterion 4: 15 December at 10:00 is not offered', () => {
  test.each([['the address clients use', publicTimes], ['the therapist\'s own', ownTimes]])('%s, without dates', async (_name, read) => {
    for (let i = 0; i < 40; i += 1) { // rows without an order come in another one each time
      seedTimes();
      const res = await read();
      expect(res.statusCode).toBe(200);
      expect(slotsOn(res)).toEqual(['09:00', '11:00']);
    }
  });

  test('nor when an assessment holds it', async () => {
    seedTimes({ sessions: [], assessment_sessions: busy(booked(LAST, DAY, '10:00:00', { status: 'reserved' })) });
    expect(slotsOn(await publicTimes())).toEqual(['09:00', '11:00']);
  });

  test('a therapist with more than 1,000 days gets them all', async () => {
    const days = Array.from({ length: 1200 }, (_, i) => day(new Date(Date.UTC(2026, 11, 15) + i * 864e5).toISOString().slice(0, 10), ['09:00']));
    seedTimes({ availability: days, sessions: [] });
    const dates = daysOf(await publicTimes()).map((d) => d.date);
    expect(dates).toEqual(days.map((d) => d.date));
  });
});

describe('criterion 7: a failed read is an error, never a free time', () => {
  test.each([
    ['sessions', 1], ['sessions', 2], ['assessment_sessions', 1], ['availability', 1], ['psychologist_recurring_blocks', 1],
  ])('%s, request %i', async (table, on) => {
    for (const [name, read] of [['public', publicTimes], ['own', ownTimes]]) {
      seedTimes();
      db.fail({ table, on });
      const res = await read();
      if (db.requests.some((r) => r.table === table)) expect([name, res.statusCode, res.body.success]).toEqual([name, 500, false]);
      await new Promise((done) => { setTimeout(done, 30); }); // the requests still under way
    }
  });

  test.each(['sessions', 'assessment_sessions', 'availability', 'psychologist_recurring_blocks'])('the booking page\'s times: %s', async (table) => {
    seedTimes();
    const days = await calendar.getPsychologistAvailabilityRange(ASHA, DAY, DAY);
    expect(JSON.stringify(days)).toContain('09:00');
    seedTimes();
    db.fail({ table, on: 1 });
    await expect(calendar.getPsychologistAvailabilityRange(ASHA, DAY, DAY)).rejects.toMatchObject({ code: '57014' });
  });

  test('one time asked for', async () => {
    seedTimes({ availability: [day(DAY, ['9:00 AM'])] });
    expect(await calendar.isTimeSlotAvailable(ASHA, DAY, '09:00')).toBe(true);
    db.fail({ table: 'availability' });
    await expect(calendar.isTimeSlotAvailable(ASHA, DAY, '09:00')).rejects.toMatchObject({ code: '57014' });
  });

  test('blocked hours; a table that is not there yet has none', async () => {
    seedTimes();
    db.fail({ table: 'psychologist_recurring_blocks' });
    await expect(getRecurringBlocksForPsychologist(ASHA)).rejects.toMatchObject({ code: '57014' });
    seedTimes();
    db.missingTables.add('psychologist_recurring_blocks');
    expect(await getRecurringBlocksForPsychologist(ASHA)).toEqual([]);
  });

  test('the scan for double bookings sees past 1,000 sessions, and fails when a page does', async () => {
    const twice = [booked(LAST, '2031-01-06', '10:00:00'), booked('ffffffff-ffff-4fff-8fff-fffffffffffe', '2031-01-06', '10:00:00')];
    const many = Array.from({ length: 1100 }, (_, i) => booked(uuid(`later ${i}`), new Date(Date.UTC(2031, 1, 1) + i * 864e5).toISOString().slice(0, 10), '10:00:00'));
    db.load({ psychologists: people(), clients: [], packages: [], sessions: [...many, ...twice] });
    const { clashes } = await crawler.findOverbookings();
    expect(clashes).toHaveLength(1);
    db.fail({ table: 'sessions', on: 2 });
    await expect(crawler.findOverbookings()).rejects.toThrow('Overbooking query failed');
  });
});

describe('criterion 6: the first of several rows is always the right one', () => {
  /** Both orders of storage, several times: the answer may not depend on either. */
  const eachWay = async (rows, check) => {
    for (const order of [rows, [...rows].reverse()]) {
      for (let i = 0; i < 4; i += 1) await check(order.map((r) => ({ ...r })));
    }
  };

  test('two clients with one phone number: the time zone of the one changed last', async () => {
    const client = (id, zone, at) => ({ id: uuid(id), phone_number: '+910000000001', time_zone: zone, updated_at: at });
    const rows = [client('a', 'Asia/Dubai', '2026-10-01T00:00:00+00:00'), client('b', 'Europe/London', '2026-11-01T00:00:00+00:00'), client('c', 'Asia/Kolkata', '2026-09-01T00:00:00+00:00')];
    await eachWay(rows, async (clients) => {
      db.load({ clients });
      expect(await clientTimeZoneByPhone('+910000000001')).toBe('Europe/London');
    });
  });

  test('two rates: the one that starts last', async () => {
    const rate = (id, from, percent) => ({ id: uuid(id), psychologist_id: ASHA, is_active: true, effective_from: from, commission_amount_individual: percent, commission_amounts: { individual: percent }, created_at: `${from}T00:00:00+00:00` });
    await eachWay([rate('old', '2026-01-01', 300), rate('new', '2026-10-01', 400)], async (doctor_commissions) => {
      db.load({ psychologists: people(), sessions: [booked(uuid('done'), '2026-11-02', '10:00:00', { status: 'completed' })], doctor_commissions, commission_history: [] });
      await calculateAndRecordCommission(uuid('done'));
      expect(Number(db.rows('commission_history')[0].commission_amount)).toBe(400);
    });
  });

  test('a day with two rows of times: the oldest', async () => {
    const rows = [day(DAY, ['2:00 PM'], { created_at: '2026-10-05T00:00:00+00:00' }), day(DAY, ['9:00 AM'], { created_at: '2026-10-01T00:00:00+00:00' })];
    await eachWay(rows, async (availabilityRows) => {
      db.load({ psychologists: people(), availability: availabilityRows, sessions: [], assessment_sessions: [] });
      const res = await call(availability.getAvailableTimeSlots, { query: { psychologist_id: ASHA, date: DAY }, params: { psychologist_id: ASHA, date: DAY } });
      expect(JSON.stringify(res.body.data.available_slots)).toBe('["9:00 AM"]');
      expect(await calendar.isTimeSlotAvailable(ASHA, DAY, '14:00')).toBe(false);
    });
  });
});
