/**
 * Parallel AWS story 3.1, criteria 2 to 6 and 8, on stand-ins for S3, Supabase's storage and the table
 * file_repairs. The steps are in deploy/local-aws/fileScenarios.js; filesFlow.js runs the same ones on
 * a real Postgres and a real Supabase storage.
 */
jest.mock('../config/supabase', () => ({ supabaseAdmin: {} })); // for utils/fileRepairs.js, of which only a number is read
const crypto = require('crypto');
const { createFakeS3 } = require('./support/fakeS3.cjs');
const { createFakeRepairs } = require('./support/fakeFileRepairs.cjs');
const { createFakeSupabaseStorage } = require('./support/fakeSupabaseStorage.cjs');
const storage = require('../utils/storage');
const { createS3Files } = require('../utils/s3Files');
const { createFilesInBoth, readable, kindOf, TIMES, PAUSES, MAX_FAILURES, LATE_SECONDS } = require('../utils/filesInBoth');
const { SCENARIOS } = require('../deploy/local-aws/fileScenarios');

const FAST = { look: 60, grace: 80, save: 1000, remove: 200, repair: 300, busy: 600, busyStep: 10, again: 5 };
const SUPABASE_FILE_MS = 120000; // config/supabase.js, for file storage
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
      if (store === 's3') Object.assign(s3Fake.state, { mode: ['late', 'cut'].includes(how) ? null : how, afterSave: { late: 'hang', cut: 'cut' }[how] || null }); else supabaseFake.state.mode = how;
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
  expect(TIMES.look + TIMES.save).toBeLessThan(SUPABASE_FILE_MS);
});

test('a file is held for longer than a change or a repair can write to it', () => {
  const HOLD_MS = require('../utils/fileRepairs').HOLD_SECONDS * 1000;
  expect(createFakeRepairs().HOLD_SECONDS * 1000).toBe(HOLD_MS);
  expect(TIMES.look + TIMES.save + TIMES.grace).toBeLessThan(HOLD_MS);
  expect(LATE_SECONDS * 1000).toBeGreaterThan(Math.max(SUPABASE_FILE_MS, ...Object.values(require('../utils/s3Files').LIMITS_MS)));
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

describe('what the review of story 3.1 found', () => {
  const PNG = { contentType: 'image/png' };
  const save = (files, key, text, more) => files.put('counselling-images', key, Buffer.from(text), { ...PNG, ...more });
  const open = async (files, key) => { const { data } = await files.download('counselling-images', key); return data && Buffer.from(await data.arrayBuffer()).toString(); };

  test('what is given up is cancelled: no call to S3 goes on behind it', async () => {
    const on = setUp();
    const signals = [];
    const { send } = on.s3Fake;
    on.s3Fake.send = (name, input, o) => { signals.push([name, o.signal]); return send(name, input, o); };
    on.fault('s3', 'hang');
    const files = on.files('both');
    await save(files, 'a.png', 'x');
    await open(files, 'a.png');
    await files.remove('counselling-images', ['b.png']);
    on.fault('s3', 'late');
    await save(files, 'c.png', 'x');
    expect(signals.length).toBeGreaterThan(3);
    // Only the last look was answered (not there: S3 then asks the bucket too).
    expect(signals.map(([name, s]) => `${name}${s.aborted ? '' : ' answered'}`)).toEqual(['HeadObject', 'HeadObject', 'HeadObject answered', 'ListObjectsV2 answered', 'PutObject']);
  });

  test('a new file that was taken back does not open and is not listed', async () => {
    const on = setUp();
    const files = on.files('both');
    on.fault('s3', 'late');
    on.fault('supabase', 'late');
    expect((await save(files, 'a.png', 'new')).error).toBeTruthy();
    on.fault('s3', null);
    on.fault('supabase', null);
    expect((await on.stored('s3', 'counselling-images', 'a.png')).text).toBe('new');
    expect(readable(on.rows.all()[0])).toEqual({ gone: true, stores: [] });
    expect(await open(files, 'a.png')).toBeNull();
    expect((await files.list('counselling-images', '')).data).toEqual([]);
  });

  test.each(['s3', 'supabase'])('a write to %s without an answer holds the repair back until it can no longer land', async (store) => {
    const on = setUp();
    const files = on.files('both');
    const lateOf = (key) => (on.rows.all().find((r) => r.key === key)[`${store}_late_until`] - Date.now()) / 1000;
    await save(files, 'deleted.png', 'x');
    on.fault(store, 'hang');
    await files.remove('counselling-images', ['deleted.png']); // a late delete
    expect(lateOf('deleted.png')).toBeGreaterThan(LATE_SECONDS - 5);
    on.fault(store, 'late');
    on.fault(store === 's3' ? 'supabase' : 's3', 'dead');
    expect((await save(files, 'undone.png', 'x')).error).toBeTruthy(); // an undo
    expect(on.rows.all().find((r) => r.key === 'undone.png').undo).toBe(true);
    expect(lateOf('undone.png')).toBeGreaterThan(LATE_SECONDS - 5);
  });

  test.each([
    ['s3', { statusCode: '504' }],
    ['supabase', { statusCode: '504' }],
    ['supabase', { statusCode: 'InternalError', status: 500 }], // Supabase's client, when the body has no number
  ])('a 5xx from %s says nothing about the file: it may have been saved all the same (%j)', async (store, codes) => {
    const on = setUp();
    const two = { s3: on.files('s3'), supabase: on.files('supabase') };
    const { put } = two[store];
    two[store] = { ...two[store], put: async (...a) => { await put(...a); return { data: null, error: Object.assign(new Error('gateway timeout'), codes) }; } };
    const files = createFilesInBoth({ ...two, rows: on.rows, mirrored: () => true, mayCreate: () => true, log: quiet, times: FAST });
    on.fault(store === 's3' ? 'supabase' : 's3', 'dead');
    expect((await save(files, 'a.png', 'x')).error).toBeTruthy();
    expect((await on.stored(store, 'counselling-images', 'a.png')).text).toBe('x');
    expect((on.rows.all()[0][`${store}_late_until`] - Date.now()) / 1000).toBeGreaterThan(LATE_SECONDS - 5);
    on.fault(store === 's3' ? 'supabase' : 's3', null);
    expect(await open(files, 'a.png')).toBeNull();
    await on.skip(200);
    expect(await files.repairDue(500)).toEqual({ repaired: 1, failed: 0 });
    expect(await on.stored(store, 'counselling-images', 'a.png')).toBeNull();
  });

  test('a version that was told "failed" does not open while the other store, with the old one, is silent', async () => {
    const on = setUp();
    const files = on.files('both');
    await save(files, 'a.png', 'old');
    on.fault('supabase', 'dead');
    on.fault('s3', 'cut');
    expect((await save(files, 'a.png', 'new', { upsert: true })).error).toBeTruthy();
    on.fault('s3', null);
    expect((await on.stored('s3', 'counselling-images', 'a.png')).text).toBe('new');
    const { data, error } = await files.download('counselling-images', 'a.png');
    expect(data).toBeNull();
    expect(kindOf(error)).toBe('silent'); // a fault, not "not there"
    on.fault('supabase', null);
    expect(await open(files, 'a.png')).toBe('old');
  });

  test.each([['copy', 's3'], ['copy', 'supabase'], ['delete', 's3'], ['delete', 'supabase']])('a repair’s %s without a clear answer from %s: no other try until it can no longer land', async (what, store) => {
    const on = setUp();
    const two = { s3: on.files('s3'), supabase: on.files('supabase') };
    const call = what === 'copy' ? 'put' : 'remove';
    const real = two[store][call];
    let lost = false;
    two[store] = { ...two[store], [call]: async (...a) => { const res = await real(...a); return lost ? { data: null, error: Object.assign(new Error('gateway timeout'), { statusCode: '504' }) } : res; } };
    const files = createFilesInBoth({ ...two, rows: on.rows, mirrored: () => true, mayCreate: () => true, log: quiet, times: FAST });
    if (what === 'delete') await save(files, 'a.png', 'x');
    on.fault(store, 'refuse');
    if (what === 'copy') await save(files, 'a.png', 'x'); else await files.remove('counselling-images', ['a.png']);
    on.fault(store, null);
    await on.skip(200);
    lost = true;
    expect(await files.repairDue(500)).toEqual({ repaired: 0, failed: 1 });
    expect((on.rows.all()[0][`${store}_late_until`] - Date.now()) / 1000).toBeGreaterThan(LATE_SECONDS - 5);
    lost = false;
    await on.skip(100); // the pause is over, the lost write may still land
    expect(await files.repairDue(500)).toEqual({ repaired: 0, failed: 0 });
    await on.skip(100);
    expect(await files.repairDue(500)).toEqual({ repaired: 1, failed: 0 });
    const kept = await on.stored(store, 'counselling-images', 'a.png');
    expect(kept && kept.text).toBe(what === 'copy' ? 'x' : null);
  });

  test('the repair looks whether its delete worked', async () => {
    const on = setUp();
    const files = on.files('both');
    await save(files, 'a.png', 'x');
    on.fault('supabase', 'refuse');
    await files.remove('counselling-images', ['a.png']);
    on.fault('supabase', null);
    on.supabaseFake.state.keeps = true;
    await on.skip(200);
    expect(await files.repairDue(500)).toEqual({ repaired: 0, failed: 1 });
    expect(on.rows.all()[0]).toMatchObject({ action: 'delete', reason: 'supabase: still there after the delete' });
    on.supabaseFake.state.keeps = false;
    await on.skip(4000);
    expect(await files.repairDue(500)).toEqual({ repaired: 1, failed: 0 });
    expect(await on.stored('supabase', 'counselling-images', 'a.png')).toBeNull();
  });

  test('what happened is written three times if need be', async () => {
    const on = setUp();
    let fails = 2;
    on.rows.state.dead = (name) => { if (name !== 'finish' || !fails) return false; fails -= 1; return true; };
    on.fault('supabase', 'refuse');
    expect((await save(on.files('both'), 'a.png', 'x')).error).toBeNull();
    expect(on.rows.all()[0]).toMatchObject({ s3: 'done', supabase: 'waiting' });
  });

  test('a lost answer of the database is not somebody else’s change: the upload stands, and the repair ends it', async () => {
    const on = setUp();
    const rows = { ...on.rows };
    const lose = { times: 0 };
    rows.finish = async (...a) => { const res = await on.rows.finish(...a); if (lose.times) { lose.times -= 1; throw new Error('fetch failed'); } return res; };
    const files = createFilesInBoth({ s3: on.files('s3'), supabase: on.files('supabase'), rows, mirrored: () => true, mayCreate: () => true, log: quiet, times: FAST });
    lose.times = 1;
    on.fault('supabase', 'dead');
    expect((await save(files, 'a.png', 'x')).error).toBeNull();
    expect((await on.stored('s3', 'counselling-images', 'a.png')).text).toBe('x');
    on.fault('supabase', null);
    await on.skip(200);
    lose.times = 1;
    expect(await files.repairDue(500)).toEqual({ repaired: 1, failed: 0 });
    expect(on.rows.all()).toEqual([]);
    expect((await on.stored('supabase', 'counselling-images', 'a.png')).text).toBe('x');
  });

  test('a file that is no longer ours is still not finished by us', async () => {
    const on = setUp();
    const rows = { ...on.rows, HOLD_SECONDS: 0, finish: async () => { if (rows.finish.lost) return false; rows.finish.lost = true; throw new Error('fetch failed'); } };
    const files = createFilesInBoth({ s3: on.files('s3'), supabase: on.files('supabase'), rows, mirrored: () => true, mayCreate: () => true, log: quiet, times: FAST });
    on.fault('supabase', 'refuse');
    expect((await save(files, 'a.png', 'x')).error).toMatchObject({ statusCode: '503' });
    expect(await on.stored('s3', 'counselling-images', 'a.png')).toBeNull();
  });

  test.each(['save', 'delete'])('a repair whose time is over writes nothing more (%s)', async (what) => {
    const on = setUp();
    if (what === 'delete') await save(on.files('both'), 'a.png', 'x');
    on.fault('supabase', 'refuse');
    await (what === 'save' ? save(on.files('both'), 'a.png', 'x') : on.files('both').remove('counselling-images', ['a.png']));
    on.fault('supabase', null);
    const was = await on.stored('supabase', 'counselling-images', 'a.png');
    await on.skip(200);
    // As if reading had taken the whole time the row was held.
    const files = createFilesInBoth({ s3: on.files('s3'), supabase: on.files('supabase'), rows: { ...on.rows, HOLD_SECONDS: 5 }, mirrored: () => true, mayCreate: () => true, log: quiet, times: FAST });
    expect(await files.repairDue(500)).toEqual({ repaired: 0, failed: 1 });
    expect(on.rows.all()[0].reason).toBe('took too long');
    expect(await on.stored('supabase', 'counselling-images', 'a.png')).toEqual(was);
  });

  test('size and type are checked before the row and before either store', async () => {
    const on = setUp();
    on.fault('supabase', 'dead'); // else its own refusal would hide a missing check
    const files = on.files('both');
    expect((await files.put('manual-bookings', 'a.zip', Buffer.from('x'), { contentType: 'application/zip' })).error).toMatchObject({ statusCode: '415' });
    expect((await files.put('manual-bookings', 'a.png', Buffer.alloc(15 * 1024 * 1024 + 1), PNG)).error).toMatchObject({ statusCode: '413' });
    expect(on.rows.state.calls).toEqual([]);
    expect(on.s3Fake.state.calls).toEqual([]);
  });
});

describe('the copy of story 3.2', () => {
  const way = { from: 'supabase', to: 's3' };

  test('a type or size that an upload may not have is no reason to leave an old file behind', async () => {
    const on = setUp();
    await on.place('supabase', 'manual-bookings', 'a.heic', 'x', 'image/heic');
    expect((await on.files('both').copyOne('manual-bookings', 'a.heic', way)).error).toBeNull();
    expect(await on.stored('s3', 'manual-bookings', 'a.heic')).toEqual({ text: 'x', type: 'image/heic' });
    expect((await on.files('s3').put('manual-bookings', 'b.heic', Buffer.from('x'), { contentType: 'image/heic' })).error).toMatchObject({ statusCode: '415' });
  });

  test('a file that is replaced while it is copied is copied again', async () => {
    const on = setUp();
    await on.place('supabase', 'manual-bookings', 'a.png', 'old', 'image/png');
    const send = on.s3Fake.send;
    on.s3Fake.send = async (name, ...rest) => {
      const answer = await send(name, ...rest);
      if (name === 'PutObject') { on.s3Fake.send = send; await new Promise((r) => { setTimeout(r, 5); }); await on.place('supabase', 'manual-bookings', 'a.png', 'new', 'image/png'); }
      return answer;
    };
    const { data } = await on.files('both').copyOne('manual-bookings', 'a.png', way);
    expect(data).toMatchObject({ copied: true, sha256: crypto.createHash('sha256').update('new').digest('hex') });
    expect((await on.stored('s3', 'manual-bookings', 'a.png')).text).toBe('new');
  });

  test('nothing is copied into production’s Supabase', async () => {
    const on = setUp();
    await on.place('s3', 'manual-bookings', 'a.png', 'x', 'image/png');
    const files = createFilesInBoth({ s3: on.files('s3'), supabase: on.files('supabase'), rows: on.rows, mirrored: () => true, mayCreate: () => false, log: quiet, times: FAST });
    expect((await files.copyOne('manual-bookings', 'a.png', { from: 's3', to: 'supabase' })).error.reason).toBe('refused');
    expect(await on.stored('supabase', 'manual-bookings', 'a.png')).toBeNull();
  });

  test('one side can only be read, and a file cut short on the way has no fingerprint', async () => {
    const on = setUp();
    await on.place('supabase', 'manual-bookings', 'a.png', 'whole', 'image/png');
    const files = on.files('both');
    const side = files.side('supabase');
    expect(Object.keys(side).sort()).toEqual(['fingerprint', 'folders', 'look', 'walk']);
    expect((await side.fingerprint('manual-bookings', 'a.png')).data).toMatchObject({ size: 5, sha256: crypto.createHash('sha256').update('whole').digest('hex') });
    expect(await side.fingerprint('manual-bookings', 'b.png')).toEqual({ data: null, error: null });
    on.fault('supabase', 'refuse');
    expect((await side.fingerprint('manual-bookings', 'a.png')).error.reason).toBe('refused');
    on.fault('supabase', null);
    await on.place('s3', 'manual-bookings', 'a.png', 'whole', 'image/png');
    const send = on.s3Fake.send;
    on.s3Fake.send = async (name, ...rest) => (name === 'GetObject' ? { ContentType: 'image/png', Body: { transformToByteArray: async () => new Uint8Array([1]) } } : send(name, ...rest));
    expect((await files.side('s3').fingerprint('manual-bookings', 'a.png')).error.reason).toBe('changing');
  });
});
