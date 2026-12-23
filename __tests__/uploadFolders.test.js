/**
 * Story 5.9, files up to 15 MB: the storage folders the four addresses write to take 15 MB as well.
 *   - whoever creates one of them gives it 15 MB, the blog and counselling uploads included
 *   - scripts/check-upload-limits.js names the ones that exist with a lower limit
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const { loadServer } = require('./support/serverApp.cjs');
const app = loadServer(require);
const storage = require('../utils/storage');
const { SIGNED_IN_ROUTES } = require('../middleware/bodyLimits');
const { checkLimits } = require('../scripts/check-upload-limits');

const MB = 1024 * 1024;
const ADMIN = '05090000-0000-4000-8000-000000000001';
const THERAPIST = '05090000-0000-4000-8000-000000000003';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

beforeAll(() => ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => fake.reset({
  users: [{ id: ADMIN, email: 'admin@body.test', role: 'admin', is_active: true }],
  psychologists: [{ id: THERAPIST, email: 't@body.test', first_name: 'T', last_name: 'T', is_active: true }],
  tasks: [{ id: THERAPIST, title: 'A task', status: 'open', created_by: ADMIN }],
}));
const send = (url, fields = {}, [id, role] = [ADMIN, 'admin']) => {
  const req = request(app).post(url).set('Authorization', `Bearer ${journey.tokenFor(id, role)}`).set('Origin', 'http://localhost:3000');
  Object.entries(fields).forEach(([k, v]) => req.field(k, v));
  return req.attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
};

const UPLOADS = [
  ...storage.IMAGE_UPLOAD_BUCKETS.map((bucket) => ['/api/admin/upload/image', bucket, { bucket }, undefined]),
  ['/api/psychologists/upload/file', 'session-attachments', {}, [THERAPIST, 'psychologist']],
  ['/api/tasks/:id/attachments', 'task-files', {}, undefined],
  ['/api/documents', 'staff-documents', { title: 'ID', kind: 'other' }, undefined],
];

it.each(UPLOADS)('%s creates a missing %s with 15 MB', async (path, bucket, fields, who) => {
  const res = await send(path.replace(':id', THERAPIST), fields, who);
  expect([200, 201]).toContain(res.status);
  expect(fake.bucket(bucket).objects.size).toBe(1);
  expect(fake.bucket(bucket).file_size_limit).toBe(15 * MB);
});

it('the list holds the folders of every address for files up to 15 MB', () => {
  expect([...new Set(UPLOADS.map(([path]) => path))].sort()).toEqual(SIGNED_IN_ROUTES.filter((r) => r.max > 15 * 1024 * 1024).map((r) => r.path).sort());
  expect([...new Set(UPLOADS.map(([, bucket]) => bucket))].sort()).toEqual([...storage.LARGE_FILE_BUCKETS].sort());
});

it('the blog and the counselling uploads create theirs with 15 MB too', async () => {
  await storage.uploadBlogImage(PNG, 'a.png', 'image/png');
  await storage.uploadCounsellingImage(PNG, 'a.png', 'image/png');
  expect(['blog-images', 'counselling-images'].map((b) => fake.bucket(b).file_size_limit)).toEqual([15 * MB, 15 * MB]);
});

it('a folder that exists keeps its limit', async () => {
  fake.seedStorage({ 'profile-pictures': { public: true, file_size_limit: 10 * MB } });
  expect((await send('/api/admin/upload/image')).status).toBe(200);
  expect(fake.bucket('profile-pictures').file_size_limit).toBe(10 * MB);
});

describe('scripts/check-upload-limits.js', () => {
  it('names the folders under 15 MB, and only their names and limits', async () => {
    const all = Object.fromEntries(storage.LARGE_FILE_BUCKETS.map((b) => [b, { file_size_limit: 15 * MB }]));
    fake.seedStorage({ ...all, 'profile-pictures': { file_size_limit: 10 * MB }, 'manual-bookings': { file_size_limit: 15 * MB - 1 }, 'blog-images': {} });
    const { ok, lines } = await checkLimits();
    expect(ok).toBe(false);
    expect(lines).toHaveLength(9);
    expect(lines.filter((l) => /TOO LOW/.test(l))).toEqual(['profile-pictures: TOO LOW, 10 MB', 'manual-bookings: TOO LOW, 14.9 MB']);
    expect(lines).toContain('blog-images: no limit of its own');
    expect(lines).toContain('task-files: 15 MB');
  });

  it('names a private folder that refuses what staff attach', async () => {
    const all = Object.fromEntries(storage.LARGE_FILE_BUCKETS.map((b) => [b, { file_size_limit: 15 * MB }]));
    fake.seedStorage({ ...all, 'manual-bookings': { file_size_limit: 15 * MB, allowed_mime_types: ['image/png'] }, 'session-attachments': { file_size_limit: 15 * MB, allowed_mime_types: [...storage.ATTACHMENT_MIME_TYPES] }, 'blog-images': { allowed_mime_types: ['image/png'] } });
    const { ok, lines } = await checkLimits();
    expect([ok, lines.filter((l) => /DOES NOT/.test(l))]).toEqual([false, ['manual-bookings: DOES NOT TAKE every kind of file that staff attach']]);
  });

  it('missing folders are fine; one that cannot be read is not', async () => {
    const missing = await checkLimits();
    expect([missing.ok, missing.lines[0]]).toEqual([true, 'profile-pictures: missing, the first upload creates it with 15 MB']);
    const unread = await checkLimits(async () => ({ data: null, error: { statusCode: '400', message: 'secret address' } }));
    expect([unread.ok, unread.lines[0]]).toEqual([false, 'profile-pictures: COULD NOT BE READ']);
  });
});
