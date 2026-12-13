/**
 * Story 13.6, requirement 5: a password hash stored before the bcryptjs upgrade still signs
 * the person in after it. The hashes below were made on 2026-12-10, before the upgrade:
 * the $2a$ ones by bcryptjs 2.4.3 (what utils/helpers.hashPassword stored, cost 12, and the
 * cost 10 some older rows use), the $2b$ one by the native `bcrypt` package, and $2y$ the
 * same hash with the prefix PHP-style tools write. Password: "Stored-Before-13.6!".
 */
const bcrypt = require('bcryptjs');
const { hashPassword, comparePassword } = require('../utils/helpers');

// Every test here hashes or compares at the stored cost (12 or 10) in bcryptjs, which is pure JS:
// up to six cost-12 rounds in one test, ~1-2 s on an idle laptop but past Jest's 5 s default under
// a loaded coverage run (npm run test:money). The cost is what this file checks, so it stays; the
// tests get the 30 s the suite's other slow files use. Nothing checked is weakened.
jest.setTimeout(30_000);

const PASSWORD = 'Stored-Before-13.6!';
const STORED = {
  'bcryptjs 2.4.3, cost 12 ($2a$)': '$2a$12$kBhJmkhqmET7cZdoaQg9QOCOI3dZymIqmfTvvr/3KsYKVmbBY/jvi',
  'bcryptjs 2.4.3, cost 10 ($2a$)': '$2a$10$U.1u.P9NiUPaXVAgGbZRxucgrgOJmZhTYAOfwkr3OkNITRTjH7mXK',
  'native bcrypt 6, cost 10 ($2b$)': '$2b$10$2tsDeMlZcpKB.kKD3iCLu.1UAilPnE36B/wp4D/JdT.w97nz3qC/y',
  'same, $2y$ prefix': '$2y$10$2tsDeMlZcpKB.kKD3iCLu.1UAilPnE36B/wp4D/JdT.w97nz3qC/y',
};

describe('password hashes stored before the bcryptjs upgrade', () => {
  it.each(Object.entries(STORED))('%s: the right password is accepted, a wrong one refused', async (_label, hash) => {
    await expect(comparePassword(PASSWORD, hash)).resolves.toBe(true);
    await expect(comparePassword('stored-before-13.6!', hash)).resolves.toBe(false);
    await expect(comparePassword('', hash)).resolves.toBe(false);
  });

  it('a hash made now still verifies, at cost 12', async () => {
    const hash = await hashPassword(PASSWORD);
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    await expect(comparePassword(PASSWORD, hash)).resolves.toBe(true);
    expect(bcrypt.compareSync(PASSWORD, hash)).toBe(true);
  });
});
