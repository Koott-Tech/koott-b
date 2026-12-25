/**
 * Parallel AWS story 3.1, criteria 1, 2 and 7: koott-b's own addresses in the three modes.
 *   - without STORAGE_MODE no S3 code is loaded and no new setting is asked for
 *   - each upload answers the same address in every mode, and its file opens from there
 *   - nobody without the right opens a private file: not through koott-b, the image address, the media
 *     address or S3 itself; a link for an allowed person ends within 5 minutes
 *   - no code path puts a private kind, or a folder nobody listed, in the public bucket
 * The real server.js app, with stand-ins for S3, Supabase and the table file_repairs.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/s3Client', () => {
  const s3 = require('./support/fakeS3.cjs').createFakeS3(['koott-private', 'koott-public']);
  return { createS3Client: jest.fn(() => s3), s3 };
});
jest.mock('../utils/fileRepairs', () => require('./support/fakeFileRepairs.cjs').createFakeRepairs());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
const storage = require('../utils/storage');

const S3_SETTINGS = {
  S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
  S3_ENDPOINT: 'http://127.0.0.1:55999', S3_ACCESS_KEY_ID: 'stand-in', S3_SECRET_ACCESS_KEY: 'stand-in',
};
const setMode = (mode) => {
  [...Object.keys(S3_SETTINGS), 'STORAGE_MODE'].forEach((k) => { delete process.env[k]; });
  if (mode !== 'supabase') Object.assign(process.env, S3_SETTINGS, { STORAGE_MODE: mode });
};
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(async () => { setMode('supabase'); await close(srv); });

const id = (n) => `0e2e3100-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROLES = { client: 1, psychologist: 2, admin: 3, operations: 4, hr: 5, marketing: 6, finance: 7 };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const PDF = Buffer.from('%PDF-1.4 PRIVATE-BYTES');
const MP3 = Buffer.from('ID3 sound');
const TASK = id(21);

beforeEach(() => fake.reset({
  users: Object.entries(ROLES).filter(([r]) => r !== 'psychologist').map(([role, n]) => ({ id: id(n), email: `${role}@files.test`, role, is_active: true })),
  psychologists: [{ id: id(2), first_name: 'T', last_name: 'One', email: 't@files.test', is_active: true }],
  clients: [{ id: id(11), user_id: id(1), first_name: 'C', last_name: 'One' }],
  tasks: [{ id: TASK, title: 'Task', created_by_type: 'user', created_by_id: id(3), creator_type: 'user', creator_id: id(3), assignee_type: 'user', assignee_id: id(3), status: 'todo' }],
  staff_documents: [],
}));

let ip = 10;
const as = (method, path, role) => {
  let r = request(srv)[method](path).timeout(5000).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `198.51.100.${(ip = ip >= 250 ? 10 : ip + 1)}`);
  if (role) r = r.set('Authorization', `Bearer ${jwt.sign({ userId: id(ROLES[role]), role, iat_ms: Date.now(), jti: `${role}-modes` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
  return r.redirects(0);
};
const { s3 } = require('../utils/s3Client');
const inPrivate = () => [...s3.files('koott-private').keys()];
const inPublic = () => [...s3.files('koott-public').keys()];

test('without the setting no S3 code is loaded, and none is when files are used', async () => {
  setMode('supabase');
  await storage.put('blog-images', 'a.png', PNG, { contentType: 'image/png', create: { public: true } });
  await storage.download('blog-images', 'a.png');
  await storage.list('blog-images', '');
  await storage.signedUrl('blog-images', 'a.png', 60);
  await storage.remove('blog-images', ['a.png']);
  expect(await require('../jobs/fileRepairJob').runFileRepair()).toEqual({ idle: true });
  expect(storage.inBoth()).toBeNull();
  expect(require('../utils/s3Client').createS3Client).not.toHaveBeenCalled();
  expect(s3.state.calls).toEqual([]);
  expect(require('../utils/fileRepairs').state.calls).toEqual([]);
});

test('in a process of its own: Supabase gets the calls it always got, and nothing of S3 is loaded', () => {
  const script = `
    const asked = [];
    global.fetch = async (url, o) => { asked.push(o.method + ' ' + new URL(url).pathname + (o.headers.get ? ' upsert=' + o.headers.get('x-upsert') : '')); return new Response('{"Key":"k","signedURL":"/x"}', { status: 200, headers: { 'content-type': 'application/json' } }); };
    const storage = require('./utils/storage');
    (async () => {
      await storage.put('manual-bookings', 'a b.png', Buffer.from('x'), { contentType: 'image/png' });
      await storage.download('manual-bookings', 'a b.png');
      await storage.signedUrl('manual-bookings', 'a b.png', 60);
      await storage.list('manual-bookings', '2027');
      await storage.remove('manual-bookings', ['a b.png']);
      require('./jobs/registry').byName('file-repair').handler().then((r) => {
        process.stdout.write(JSON.stringify({ asked, r, loaded: Object.keys(require.cache).filter((f) => /s3Client|s3Files|filesInBoth|fileRepairs|aws-sdk/.test(f)) }));
      });
    })();`;
  const { status, stdout, stderr } = require('child_process').spawnSync(process.execPath, ['-e', script], {
    cwd: require('path').join(__dirname, '..'), encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, NODE_ENV: 'test', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'x', SUPABASE_SERVICE_ROLE_KEY: 'x' },
  });
  expect(stderr).toBe('');
  expect(status).toBe(0);
  const { asked, r, loaded } = JSON.parse(stdout);
  expect(loaded).toEqual([]);
  expect(r).toEqual({ idle: true });
  expect(asked.map((a) => a.replace(/ upsert=null$/, ''))).toEqual([
    'POST /storage/v1/object/manual-bookings/a%20b.png upsert=false',
    'GET /storage/v1/object/manual-bookings/a%20b.png',
    'POST /storage/v1/object/sign/manual-bookings/a%20b.png',
    'POST /storage/v1/object/list/manual-bookings',
    'DELETE /storage/v1/object/manual-bookings',
  ]);
});

describe.each(['supabase', 'both', 's3'])('%s: the reports of the file copy are there for nobody', (mode) => {
  const CLOSED = 'file-copy-reports';
  const KEY = 'move/report-1.json';
  let from;
  beforeEach(() => {
    setMode(mode);
    s3.files('koott-private').set(`${CLOSED}/${KEY}`, { body: Buffer.from('NAMES'), type: 'application/json', at: new Date() });
    from = jest.spyOn(require('../config/supabase').supabaseAdmin.storage, 'from');
  });
  afterEach(() => { s3.files('koott-private').delete(`${CLOSED}/${KEY}`); jest.restoreAllMocks(); });

  test('no call of utils/storage.js reaches them, reads or changes them, or makes a folder for them', async () => {
    const before = s3.state.calls.length;
    for (const folder of [CLOSED, `${CLOSED}/move`]) {
      const key = folder === CLOSED ? KEY : 'report-1.json';
      const answers = {
        download: await storage.download(folder, key), parts: await storage.parts(folder, key), look: await storage.look(folder, key), list: await storage.list(folder, ''), signedUrl: await storage.signedUrl(folder, key, 60),
        put: await storage.put(folder, key, PNG, { upsert: true, create: {} }), remove: await storage.remove(folder, [key]), ensureBucket: await storage.ensureBucket(folder), getBucket: await storage.getBucket(folder), setBucketPrivate: await storage.setBucketPrivate(folder),
      };
      Object.entries(answers).forEach(([call, a]) => expect([call, a.data ?? a.url ?? null, a.error?.statusCode]).toEqual([call, null, '404']));
      expect(() => storage.publicUrl(folder, key)).toThrow(/no public URL/);
    }
    expect(s3.state.calls.length).toBe(before);
    expect(from).not.toHaveBeenCalled();
    expect(s3.files('koott-private').get(`${CLOSED}/${KEY}`).body.toString()).toBe('NAMES');
  });

  test('no address opens them, for no role, and no upload lands there', async () => {
    for (const role of [undefined, ...Object.keys(ROLES)]) {
      const file = await as('get', `/api/files/${CLOSED}/${KEY}`, role);
      expect([401, 404]).toContain(file.status);
      const image = await as('get', `/api/images/${CLOSED}/${KEY}`, role);
      expect(image.status).toBe(403);
      const climbing = await as('get', `/api/files/manual-bookings/..%2F${CLOSED}%2F${KEY}`, role);
      expect([401, 403, 404]).toContain(climbing.status);
      [file, image, climbing].forEach((r) => { expect(r.headers.location).toBeUndefined(); expect(r.text).not.toContain('NAMES'); });
    }
    const upload = await as('post', '/api/admin/upload/image', 'admin').field('bucket', CLOSED).attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(upload.body.bucket ?? upload.body.data?.bucket).toBe('profile-pictures'); // what that address does with a folder it does not know
    expect(inPrivate().filter((k) => k.startsWith(CLOSED))).toEqual([`${CLOSED}/${KEY}`]);
  });
});

test('S3 itself, asked for one store: the reports are no folder and no file there, but a public copy of them is a fault', async () => {
  setMode('both');
  s3.files('koott-private').set('file-copy-reports/move/r.json', { body: PNG, type: 'x', at: new Date() });
  s3.files('koott-public').set('file-copy-reports/move/r.json', { body: PNG, type: 'x', at: new Date() });
  const side = storage.inBoth().side('s3');
  expect((await side.folders()).data.folders.filter((f) => f.name === 'file-copy-reports')).toEqual([{ name: 'file-copy-reports', bucket: 'public', misplaced: true }]);
  expect((await side.walk('file-copy-reports')).error.statusCode).toBe('404');
  expect((await side.look('file-copy-reports', 'move/r.json')).error.statusCode).toBe('404');
  ['koott-private', 'koott-public'].forEach((b) => s3.files(b).delete('file-copy-reports/move/r.json'));
});

/** What each address answers, and who may open the file after it. */
const UPLOADS = [
  ['profile picture', 'hr', '/api/admin/upload/image', { bucket: 'profile-pictures' }, PNG, 'a.png', 'image/png', /^\/api\/images\/profile-pictures\/[0-9a-f-]{36}\.png$/],
  ['blog picture', 'marketing', '/api/admin/upload/image', { bucket: 'blog-images' }, PNG, 'a.png', 'image/png', /^\/api\/images\/blog-images\/[0-9a-f-]{36}\.png$/],
  ['counselling picture', 'marketing', '/api/admin/upload/image', { bucket: 'counselling-images' }, PNG, 'a.png', 'image/png', /^\/api\/images\/counselling-images\/[0-9a-f-]{36}\.png$/],
  ['event material', 'marketing', '/api/admin/upload/document', {}, PDF, 'a.pdf', 'application/pdf', /^\/api\/images\/event-materials\/[0-9a-f-]{36}\.pdf$/],
  ['payment proof', 'operations', '/api/admin/upload/image', { bucket: 'manual-bookings' }, PNG, 'a.png', 'image/png', /^\/api\/files\/manual-bookings\/[0-9a-f-]{36}\.png$/],
  ['session attachment', 'psychologist', '/api/psychologists/upload/file', {}, PDF, 'കുറിപ്പ് 100% + a.pdf', 'application/pdf', /^\/api\/files\/session-attachments\/[0-9a-f-]{36}\.pdf$/],
];
describe.each(['supabase', 'both', 's3'])('STORAGE_MODE=%s', (mode) => {
  beforeEach(() => setMode(mode));

  test.each(UPLOADS)('%s: the same address, and it opens', async (kind, role, path, fields, bytes, filename, contentType, address) => {
    const req = as('post', path, role);
    Object.entries(fields).forEach(([k, v]) => req.field(k, v));
    const res = await req.attach('file', bytes, { filename, contentType });
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(address);
    const isPrivate = res.body.url.startsWith('/api/files/');
    // A therapist opens a file that stands in the report of a session of their own (story 5.2).
    if (role === 'psychologist') {
      expect((await as('get', res.body.url, role)).status).toBe(404);
      fake.table('sessions').push({ id: id(41), psychologist_id: id(ROLES.psychologist), report: `--- Attachments for operations ---\n${res.body.url}` });
    }
    const open = await as('get', res.body.url, isPrivate ? role : null);
    if (isPrivate) {
      expect(open.status).toBe(302);
      if (mode !== 'supabase') {
        expect(s3.open(open.headers.location)).toMatchObject({ status: 200, body: bytes, type: contentType });
        expect(s3.open(open.headers.location, Date.now() + 301 * 1000).status).toBe(403);
      }
    } else {
      expect(open.status).toBe(200);
      expect(open.headers['content-type']).toContain(contentType);
      expect(Buffer.from(open.body)).toEqual(bytes);
    }
    // Where it lies: by the list, and nowhere else.
    const key = `${res.body.bucket}/${res.body.path}`;
    if (mode !== 'supabase') {
      expect((isPrivate ? inPrivate() : inPublic())).toContain(key);
      expect((isPrivate ? inPublic() : inPrivate())).not.toContain(key);
    }
    if (mode !== 's3') expect(fake.bucket(res.body.bucket).objects.has(res.body.path)).toBe(true);
  });

  test('voice intro: a public address that a browser can play', async () => {
    const res = await as('post', '/api/admin/upload/audio', 'hr').attach('file', MP3, { filename: 'a.mp3', contentType: 'audio/mpeg' });
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^\/api\/images\/therapist-voice\/[0-9a-f-]{36}\.mp3$/);
    if (mode !== 'supabase') {
      expect(inPublic()).toContain(`therapist-voice/${res.body.path}`);
      expect(fake.bucket('therapist-voice')).toBeUndefined();
    }
  });

  test('a private file of every kind opens for nobody without the right', async () => {
    const up = async (path, role, fields = {}) => {
      const req = as('post', path, role);
      Object.entries(fields).forEach(([k, v]) => req.field(k, v));
      return req.attach('file', PDF, { filename: 'a.pdf', contentType: 'application/pdf' });
    };
    const attachment = (await up('/api/psychologists/upload/file', 'psychologist')).body;
    const proof = (await as('post', '/api/admin/upload/image', 'operations').field('bucket', 'manual-bookings').attach('file', PNG, { filename: 'a.png', contentType: 'image/png' })).body;
    const taskFile = (await up(`/api/tasks/${TASK}/attachments`, 'admin')).body.data.attachments[0];
    const doc = (await up('/api/documents', 'hr', { title: 'Licence', kind: 'other' })).body.data.document;
    await storage.put('logs', 'a.log', Buffer.from('log'), { contentType: 'text/plain', create: { public: true } });
    await storage.put('static', 'a.txt', Buffer.from('old'), { contentType: 'text/plain', create: { public: true } });
    await storage.put('a-new-folder', 'a.txt', Buffer.from('new'), { contentType: 'text/plain', create: { public: true } });
    const own = [
      [`/api/files/session-attachments/${attachment.path}`, ['client', 'hr', 'marketing', 'finance']],
      [`/api/files/manual-bookings/${proof.path}`, ['client', 'psychologist', 'hr', 'marketing']],
      [`/api/tasks/${TASK}/attachments/${encodeURIComponent(taskFile.id)}`, ['client', 'psychologist', 'marketing']],
      [`/api/documents/${doc.id}/file`, ['client', 'psychologist', 'marketing']],
    ];
    for (const [url, roles] of own) {
      for (const role of [null, ...roles]) {
        const res = await as('get', url, role); // eslint-disable-line no-await-in-loop
        expect([401, 403, 404]).toContain(res.status);
        expect(res.headers.location).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toMatch(/signature|token=|PRIVATE-BYTES/);
      }
    }
    const everything = [['session-attachments', attachment.path], ['manual-bookings', proof.path], ['task-files', `${TASK}/${taskFile.id}`], ['staff-documents', doc.file_path], ['logs', 'a.log'], ['static', 'a.txt'], ['a-new-folder', 'a.txt']];
    for (const [folder, key] of everything) {
      const image = await as('get', `/api/images/${folder}/${encodeURIComponent(key)}`); // eslint-disable-line no-await-in-loop
      expect([308, 403]).toContain(image.status);
      expect(() => storage.publicUrl(folder, key)).toThrow(/no public URL/);
      await expect((async () => storage.signedUrl(folder, key, 301))()).rejects.toThrow(/at most 300/); // eslint-disable-line no-await-in-loop
      if (mode === 'supabase') {
        expect(fake.bucket(folder).public).toBe(false);
      } else {
        expect(inPrivate()).toContain(`${folder}/${key}`);
        expect(inPublic()).not.toContain(`${folder}/${key}`); // so the media address has no such file
        expect(s3.open(`http://127.0.0.1:55999/koott-private/${folder}/${encodeURIComponent(key)}`).status).toBe(403);
      }
    }
  });
});

describe('nothing can be saved: each upload address answers its message of today (criterion 3)', () => {
  const rows = require('../utils/fileRepairs');
  const { supabaseAdmin } = require('../config/supabase');
  const AUDIO = 'The audio could not be uploaded. Please try again.';
  const file = [PNG, { filename: 'a.png', contentType: 'image/png' }];
  const pdf = [PDF, { filename: 'a.pdf', contentType: 'application/pdf' }];
  const SITE = { slug: 'made-up', imageType: 'hero' };
  /** name, role, address, fields, the form's field, the file, and the message */
  const TODAY = [
    ...['profile-pictures', 'blog-images', 'counselling-images', 'manual-bookings', 'session-attachments'].map((bucket) => [bucket, 'admin', '/api/admin/upload/image', { bucket }, 'file', file, { error: 'Failed to upload to storage' }]),
    ['event material', 'marketing', '/api/admin/upload/document', {}, 'file', pdf, { error: 'Failed to upload document' }],
    ['a therapist\'s attachment', 'psychologist', '/api/psychologists/upload/file', {}, 'file', pdf, { error: 'Failed to upload to storage' }],
    ['a picture of an article', 'marketing', '/api/blogs/admin/upload-image', { blogTitle: 'Made up' }, 'image', file, { message: 'Failed to upload image' }],
    ['a picture of a counselling page', 'admin', '/api/counselling/admin/upload-image', SITE, 'image', file, { message: 'Failed to upload image' }],
    ['a picture of an assessment', 'marketing', '/api/assessments/admin/upload-image', SITE, 'image', file, { message: 'Failed to upload image' }],
  ];
  const ELSEWHERE = [
    ['voice intro', 'hr', '/api/admin/upload/audio', {}, 'file', [MP3, { filename: 'a.mp3', contentType: 'audio/mpeg' }], { message: AUDIO }],
    ['task file', 'admin', `/api/tasks/${TASK}/attachments`, {}, 'file', pdf, { message: 'Could not upload the file.' }],
    ['staff document', 'hr', '/api/documents', { title: 'Licence', kind: 'other' }, 'file', pdf, { message: 'Could not upload the file.' }],
  ];
  const send = (role, path, fields, field, [bytes, how]) => {
    const req = as('post', path, role);
    Object.entries(fields).forEach(([k, v]) => req.field(k, v));
    return req.attach(field, bytes, how);
  };
  const supabaseDown = () => {
    const no = async () => ({ data: null, error: { statusCode: '503', message: 'Service Unavailable' } });
    jest.spyOn(supabaseAdmin.storage, 'from').mockImplementation(() => ({ upload: no, info: no, list: no, remove: no, download: no }));
  };
  const kept = () => [...inPrivate(), ...inPublic()].length;
  beforeEach(() => ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
  afterEach(() => { s3.state.mode = null; rows.state.dead = false; jest.restoreAllMocks(); setMode('supabase'); });

  const down = (mode) => { setMode(mode); s3.state.mode = 'dead'; supabaseDown(); };
  const cells = (list, modes) => modes.flatMap((mode) => list.map((line) => [mode, ...line]));
  test.each(cells([...TODAY, ...ELSEWHERE], ['supabase', 'both', 's3']))('STORAGE_MODE=%s, the stores are down: %s', async (mode, _, role, path, fields, field, bytes, message) => {
    down(mode);
    const [before, documents] = [kept(), fake.rows('staff_documents').length];
    const res = await send(role, path, fields, field, bytes);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ success: false, ...message });
    expect(res.body.url ?? res.body.data).toBeUndefined();
    expect([kept(), fake.rows('staff_documents').length, rows.all().length]).toEqual([before, documents, 0]);
  });

  test.each(TODAY)('both stores work, but the row cannot be written: %s', async (_, role, path, fields, field, bytes, message) => {
    setMode('both');
    rows.state.dead = true;
    const before = kept();
    const res = await send(role, path, fields, field, bytes);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ success: false, ...message });
    expect(res.body.url ?? res.body.data).toBeUndefined();
    expect(kept()).toBe(before);
  });

  test.each(ELSEWHERE)('what is in S3 only needs no row: %s', async (_, role, path, fields, field, bytes) => {
    setMode('both');
    rows.state.dead = true;
    expect([200, 201]).toContain((await send(role, path, fields, field, bytes)).status);
  });

  test.each([['supabase', down], ['both', down], ['s3', down], ['both, no row', () => { setMode('both'); rows.state.dead = true; }]])('several pictures of an article at once, %s: each is named as not saved', async (mode, cause) => {
    cause(mode);
    const res = await as('post', '/api/blogs/admin/upload-multiple-images', 'marketing').field('blogTitle', 'Made up').attach('images', ...file).attach('images', ...file);
    expect([res.status, res.body.success, res.body.message]).toEqual([200, false, 'Failed to upload images']); // 200, as today
    expect(res.body.data).toEqual({ uploadedImages: [], errors: [1, 2].map(() => ({ fileName: 'a.png', error: expect.any(String) })) });
  });
});

test('a file the old system saved, once copied to S3 (story 3.2), has the rights of its folder', async () => {
  setMode('both');
  const old = [['manual-bookings', 'old proof.png', PNG, 'image/png'], ['session-attachments', 'old.pdf', PDF, 'application/pdf'], ['static', 'old.png', PNG, 'image/png'], ['blog-images', 'old.png', PNG, 'image/png']];
  for (const [folder, key, bytes, contentType] of old) {
    await storage.withClient(require('../config/supabase').supabaseAdmin).put(folder, key, bytes, { contentType, create: { public: true } }); // eslint-disable-line no-await-in-loop
    expect(await storage.inBoth().copyOne(folder, key, { from: 'supabase', to: 's3' })).toMatchObject({ error: null, data: { copied: true } }); // eslint-disable-line no-await-in-loop
  }
  setMode('s3');
  expect(inPublic().filter((k) => /old/.test(k))).toEqual(['blog-images/old.png']);
  expect((await as('get', '/api/images/blog-images/old.png')).status).toBe(200);
  for (const [folder, key, allowed, others] of [['manual-bookings', 'old proof.png', 'operations', ['client', 'psychologist', 'hr', 'marketing']], ['session-attachments', 'old.pdf', 'operations', ['client', 'psychologist', 'hr', 'marketing', 'finance']]]) {
    const url = `/api/files/${folder}/${encodeURIComponent(key)}`;
    for (const role of [null, ...others]) {
      const res = await as('get', url, role); // eslint-disable-line no-await-in-loop
      expect([role, [401, 403, 404].includes(res.status), res.headers.location]).toEqual([role, true, undefined]);
    }
    const open = await as('get', url, allowed); // eslint-disable-line no-await-in-loop
    expect(open.status).toBe(302);
    expect(s3.open(open.headers.location)).toMatchObject({ status: 200 });
    expect(s3.open(open.headers.location, Date.now() + 301 * 1000).status).toBe(403);
    expect(s3.open(`http://127.0.0.1:55999/koott-private/${folder}/${encodeURIComponent(key)}`).status).toBe(403);
  }
  for (const role of [null, ...Object.keys(ROLES)]) {
    for (const at of ['images', 'files']) expect([308, 403, 404, 401]).toContain((await as('get', `/api/${at}/static/old.png`, role)).status); // eslint-disable-line no-await-in-loop
  }
  setMode('supabase');
});

test('an unknown mode stops the call: no file goes where nobody looks', async () => {
  setMode('supabase');
  process.env.STORAGE_MODE = 'aws';
  expect(() => storage.put('blog-images', 'x.png', PNG, {})).toThrow(/STORAGE_MODE \(not one of supabase, both, s3\)/);
  setMode('supabase');
});

test('withClient goes to its own Supabase client in every mode', async () => {
  setMode('s3');
  const seen = [];
  const client = { storage: { from: (b) => ({ list: async () => { seen.push(b); return { data: [], error: null }; } }) } };
  await storage.withClient(client).list('blog-images', 'x');
  expect(seen).toEqual(['blog-images']);
  setMode('supabase');
});
