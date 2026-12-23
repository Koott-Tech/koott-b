/**
 * Parallel AWS story 3.1, criterion 8, through utils/storage.js as callers use it: with STORAGE_MODE=both
 * no folder is ever made in production's Supabase. S3 is a stand-in: nothing here can reach Amazon.
 */
const mockMade = [];
jest.mock('../utils/s3Client', () => ({
  createS3Client: (settings) => { mockMade.push(settings); return require('./support/fakeS3.cjs').createFakeS3(['koott-private', 'koott-public']); },
}));

const KEPT = { ...process.env };
const REF = 'abcdefghijklmnopqrst';
const BASE = {
  STORAGE_MODE: 'both', S3_REGION: ' ap-south-1 ', S3_PRIVATE_BUCKET: 'koott-private ', S3_PUBLIC_BUCKET: ' koott-public', MEDIA_URL: 'https://media.example.test',
  SUPABASE_ANON_KEY: 'x', SUPABASE_SERVICE_ROLE_KEY: 'x', PRODUCTION_SUPABASE_REFS: REF, LOG_LEVEL: 'silent',
};
let asked;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => {
  jest.resetModules();
  mockMade.length = 0;
  asked = [];
  global.fetch = jest.fn(async (url, o = {}) => {
    const { pathname } = new URL(String(url));
    asked.push(`${o.method || 'GET'} ${pathname}`);
    if (/file_change_begin/.test(pathname)) return json(200, { ok: true, change_id: 'c', before: null });
    if (/\/rpc\//.test(pathname)) return json(200, true);
    if (/\/bucket$/.test(pathname)) return json(200, { name: 'x' });
    return json(400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
  });
});
afterEach(() => { process.env = { ...KEPT }; delete global.fetch; });

const run = async (vars) => {
  process.env = { ...KEPT, ...BASE, ...vars };
  const storage = require('../utils/storage');
  const saved = await storage.put('static', 'a.png', Buffer.from('x'), { contentType: 'image/png', create: { public: false } });
  const made = await storage.ensureBucket('manual-bookings', {});
  return { saved, made, folders: asked.filter((a) => /\/bucket$/.test(a)) };
};

test.each([
  ['KOOTT_ENV is production', { NODE_ENV: 'production', KOOTT_ENV: 'production', SUPABASE_URL: 'https://files.example.test' }],
  ['only the address is production’s', { NODE_ENV: 'production', KOOTT_ENV: 'demo', SUPABASE_URL: 'https://db.example.test', STORAGE_URL: `https://${REF}.supabase.co`, STORAGE_KEY: 'x' }],
])('no folder is made: %s', async (what, vars) => {
  const { saved, made, folders } = await run(vars);
  expect(saved.error).toBeNull(); // S3 has it; the repair waits for the folder
  expect(asked.some((a) => a.includes('/object/static/'))).toBe(true); // Supabase was asked, and has no such folder
  expect(made.error).toMatchObject({ statusCode: '403' });
  expect(folders).toEqual([]);
});

test('elsewhere the missing folder is made, and a space around a setting does not reach S3', async () => {
  const { saved, folders } = await run({ NODE_ENV: 'production', KOOTT_ENV: 'demo', SUPABASE_URL: 'https://db.example.test' });
  expect(folders.length).toBeGreaterThan(0);
  expect(saved.error).toBeNull(); // the stand-in knows only the two names without spaces
  expect(mockMade).toEqual([{ region: 'ap-south-1', endpoint: undefined, credentials: undefined }]);
});
