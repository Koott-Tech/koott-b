/**
 * A test ends only when the work after its bookings is done (support/workAtRest.cjs), however busy
 * the computer is. The second and third test are red when nothing waits.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const { startWork, bookingQueue } = require('../services/sessionCreationService');

let done = 0;
beforeAll(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
afterAll(() => jest.restoreAllMocks());

test('one booking leaves work that takes a while', () => {
  jest.spyOn(bookingQueue, 'processJob').mockImplementation(() => new Promise((ok) => { setTimeout(() => { done += 1; ok('done'); }, 300); }));
  for (const id of ['a', 'b', 'c', 'd', 'e']) startWork({ id }, {}); // more than run at once
  expect(done).toBe(0);
});

test('and it is done before the next test; now one that starts late, under a clock of its own', () => {
  expect([done, bookingQueue.running]).toEqual([5, 0]);
  setImmediate(() => startWork({ id: 'f' }, {}));
  jest.useFakeTimers({ doNotFake: ['setTimeout', 'setImmediate'] });
});

test('that one is waited for too', () => {
  jest.useRealTimers();
  expect(done).toBe(6);
});
