/**
 * Story 13.6, requirement 5: `uuid` is gone; utils/helpers.generateUUID now uses
 * crypto.randomUUID() and keeps the uuid package's v4 format (lower-case, 8-4-4-4-12,
 * version 4, RFC 4122 variant).
 */
const { generateUUID } = require('../utils/helpers');

it('generateUUID gives distinct lower-case v4 UUIDs', () => {
  const ids = Array.from({ length: 200 }, () => generateUUID());
  ids.forEach((id) => expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
  expect(new Set(ids).size).toBe(ids.length);
});
