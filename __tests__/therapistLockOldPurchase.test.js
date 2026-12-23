/**
 * utils/therapistLock.js: a booking from a package waits for the therapist's other bookings, also
 * when the purchase was copied from the old system and names its therapist only through its package.
 */
const { EventEmitter } = require('events');

let mockRows;
jest.mock('../config/supabase', () => ({
  supabaseAdmin: {
    from: (table) => {
      let id;
      const q = {
        select: () => q,
        eq: (_, value) => { id = value; return q; },
        maybeSingle: async () => ({ data: (mockRows[table] || []).find((r) => r.id === id) || null, error: null }),
      };
      return q;
    },
  },
}));
const { serializeByTherapist, withTherapistLock } = require('../utils/therapistLock');

const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test.each([
  ['a purchase that names the therapist', 'purchase-new'],
  ['a purchase copied from the old system', 'purchase-old'],
  ['a package of the catalogue (staff)', 'package-1'],
])('%s waits its turn', async (_, packageId) => {
  mockRows = {
    client_packages: [
      { id: 'purchase-new', psychologist_id: 'therapist-1', package_id: 'package-1' },
      { id: 'purchase-old', psychologist_id: null, package_id: 'package-1' },
    ],
    packages: [{ id: 'package-1', psychologist_id: 'therapist-1' }],
  };
  let finishOther;
  const other = withTherapistLock('therapist-1', () => new Promise((resolve) => { finishOther = resolve; }));
  await later(5);
  const res = new EventEmitter();
  const next = jest.fn();
  serializeByTherapist({ body: { package_id: packageId }, params: {} }, res, next);
  await later(30);
  expect(next).not.toHaveBeenCalled();
  finishOther();
  await other;
  await later(10);
  expect(next).toHaveBeenCalledTimes(1);
  res.emit('finish');
});
