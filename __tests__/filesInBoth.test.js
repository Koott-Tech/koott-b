/**
 * Parallel AWS story 3.1, criteria 2 to 6 and 8, on stand-ins for S3, Supabase's storage and the table
 * file_repairs. The steps are in deploy/local-aws/fileScenarios.js; filesFlow.js runs the same ones on
 * a real Postgres and a real Supabase storage.
 */
const crypto = require('crypto');
const { createFakeS3 } = require('./support/fakeS3.cjs');
const { createFakeRepairs } = require('./support/fakeFileRepairs.cjs');
const { createFakeSupabaseStorage } = require('./support/fakeSupabaseStorage.cjs');
const storage = require('../utils/storage');
const { createS3Files } = require('../utils/s3Files');
const { createFilesInBoth, kindOf, TIMES, PAUSES, MAX_FAILURES, LATE_SECONDS } = require('../utils/filesInBoth');
const { SCENARIOS } = require('../deploy/local-aws/fileScenarios');

const FAST = { look: 60, grace: 80, save: 1000, remove: 200, repair: 300, busy: 600, busyStep: 10, again: 5 };
const quiet = () => ({ warn: () => {}, error: () => {} });

function setUp() {
  const s3Fake = createFakeS3(['private', 'public']);
  const supabaseFake = createFakeSupabaseStorage();
  const rows = createFakeRepairs();
  const s3 = createS3Files({ s3: s3Fake, privateBucket: 'private', publicBucket: 'public', mediaUrl: 'https://media.example.test', isPrivate: storage.isPrivateBucket, limitsOf: storage.limitsOf, maxLinkSeconds: 300 });
  const supabase = storage.withClient(supabaseFake.client);
  const at = (folder) => s3Fake.files(storage.isPrivateBucket(folder) ? 'private' : 'public');
  const type = (t) => t;
  return {
    files: (mode) => ({ supabase: () => supabase, s3: () => s3, both: () => createFilesInBoth({ s3, supabase, rows, mirrored: (b) => storage.OLD_SYSTEM_BUCKETS.includes(b), mayCreate: () => true, log: quiet, times: FAST }) })[mode](),
    isPrivate: storage.isPrivateBucket,
    fault: (store, how) => {
      if (store === 's3') Object.assign(s3Fake.state, { mode: how === 'late' ? null : how, afterSave: how === 'late' ? 'hang' : null }); else supabaseFake.state.mode = how;
    },
    stored: async (store, folder, key) => {
      const f = store === 's3' ? at(folder).get(`${folder}/${key}`) : supabaseFake.file(folder, key);
      return f ? { text: f.body.toString(), type: type(f.type) } : null;
    },
    place: async (store, folder, key, text, t) => {
      if (store === 'supabase') return supabaseFake.place(folder, key, text, t);
      if (text === null) return at(folder).delete(`${folder}/${key}`);
      return at(folder).set(`${folder}/${key}`, { body: Buffer.from(text), type: t, metadata: {}, at: new Date() });
    },
    rows,
    list: async () => rows.all(),
    skip: async (seconds) => rows.clock.skip(seconds),
    dropRows: (name) => { rows.state.dead = name ? (n) => n === name : false; },
    id: () => crypto.randomUUID(),
    visit: async (url) => (url.startsWith('http://127.0.0.1:55999/') ? s3Fake.open(url) : supabaseFake.open(url)),
    extra: 400,
    s3Fake,
    supabaseFake,
  };
}

test.each(SCENARIOS.map((s) => [s.name, s.run]))('%s', async (name, run) => {
  await run(setUp());
}, 10000);

test('a person waits at most 5 seconds more for a store that is down', () => {
  expect(TIMES.look + TIMES.grace).toBeLessThan(5000);
  expect(TIMES.look + TIMES.save).toBeLessThan(require('../utils/s3Files').LIMIT_MS);
});

test('a file is held for longer than a change or a repair can write to it', () => {
  const HOLD_MS = 180 * 1000;
  expect(TIMES.look + TIMES.save + TIMES.grace).toBeLessThan(HOLD_MS);
  expect(LATE_SECONDS * 1000).toBeGreaterThan(require('../utils/s3Files').LIMIT_MS);
  expect(PAUSES).toHaveLength(MAX_FAILURES - 1);
});

test.each([
  ['missing', { statusCode: '404', message: 'Object not found' }], ['missing', { statusCode: 'NoSuchKey', status: 400, message: 'Object not found' }],
  ['exists', { statusCode: '409', message: 'The resource already exists' }], ['file', { statusCode: '413', message: 'too big' }],
  ['file', { statusCode: '400', code: 'InvalidKey', message: 'Invalid key: x' }], ['refused', { statusCode: '403', message: 'no' }],
  ['refused', { statusCode: '500', message: 'x' }], ['silent', { message: 'fetch failed' }], ['silent', undefined],
])('%s is what a store said with %j', (kind, error) => expect(kindOf(error)).toBe(kind));

test('the log names the folder and the fault, never the file', async () => {
  const lines = [];
  const on = setUp();
  const files = createFilesInBoth({ s3: on.files('s3'), supabase: on.files('supabase'), rows: on.rows, mirrored: () => true, mayCreate: () => true, times: FAST, log: () => ({ warn: (...a) => lines.push(JSON.stringify(a)) }) });
  on.fault('s3', 'refuse');
  await files.put('manual-bookings', '2027/a-secret-file-name.png', Buffer.from('x'), { contentType: 'image/png' });
  await on.skip(200);
  await files.repairDue(1000);
  on.fault('supabase', 'dead');
  await files.put('manual-bookings', '2027/a-secret-file-name2.png', Buffer.from('x'), { contentType: 'image/png' });
  expect(lines.length).toBeGreaterThan(2);
  expect(lines.join('\n')).not.toMatch(/a-secret|http|2027/);
});

test('a copy that is not the same as its source is no repair', async () => {
  const on = setUp();
  const files = on.files('both');
  on.fault('supabase', 'dead');
  await files.put('manual-bookings', 'a.png', Buffer.from('whole'), { contentType: 'image/png' });
  on.fault('supabase', null);
  await on.skip(200);
  on.supabaseFake.state.damage = true;
  expect(await files.repairDue(1000)).toEqual({ repaired: 0, failed: 1 });
  expect(on.rows.all()[0]).toMatchObject({ failures: 1, reason: 'supabase: the copy is not the same' });
  on.supabaseFake.state.damage = false;
  await on.skip(4000);
  expect(await files.repairDue(1000)).toEqual({ repaired: 1, failed: 0 });
  expect(await on.stored('supabase', 'manual-bookings', 'a.png')).toEqual({ text: 'whole', type: 'image/png' });
});

test('a file that Supabase does not accept is refused as today, and S3 does not keep it', async () => {
  const on = setUp();
  const files = on.files('both');
  on.supabaseFake.state.notAccepted = true; // its folder has a lower limit than koott-b knows
  const res = await files.put('profile-pictures', 'a.png', Buffer.from('new'), { contentType: 'image/png' });
  expect(res.error).toMatchObject({ statusCode: '413' });
  expect(await on.stored('s3', 'profile-pictures', 'a.png')).toBeNull();
  expect(on.rows.all()).toEqual([]);
});

test('no folder is made in Supabase when it is production; the file waits for one', async () => {
  const on = setUp();
  on.supabaseFake.state.noBuckets = true;
  const files = createFilesInBoth({ s3: on.files('s3'), supabase: on.files('supabase'), rows: on.rows, mirrored: () => true, mayCreate: () => false, times: FAST, log: quiet });
  const res = await files.put('manual-bookings', 'a.png', Buffer.from('x'), { contentType: 'image/png', create: { public: false } });
  expect(res.error).toBeNull();
  expect(on.supabaseFake.made).toEqual([]);
  expect(on.rows.all()[0]).toMatchObject({ s3: 'done', supabase: 'waiting' });
  expect((await files.ensureBucket('manual-bookings', {})).error).toBeTruthy();
  expect(on.supabaseFake.made).toEqual([]);
});
