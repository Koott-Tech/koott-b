/**
 * Parallel AWS story 8.3, criterion 5: sound and video from /api/images in parts, as an iPhone asks
 * for them, in the three modes of STORAGE_MODE; and the addresses of voice intros. The real server.js
 * app on stand-ins for S3 and Supabase.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/s3Client', () => {
  const s3 = require('./support/fakeS3.cjs').createFakeS3(['koott-private', 'koott-public']);
  return { createS3Client: () => s3, s3 };
});
jest.mock('../utils/fileRepairs', () => require('./support/fakeFileRepairs.cjs').createFakeRepairs());

const http = require('http');
const crypto = require('crypto');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
const storage = require('../utils/storage');
const { s3 } = require('../utils/s3Client');
const { sitePathOf } = require('../utils/imageUrlConverter');
const { voiceIntroAddress, voiceIntroUrlInput } = require('../utils/voiceIntro');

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
beforeEach(() => { fake.reset({}); s3.state.mode = null; s3.state.calls.length = 0; });
afterEach(() => jest.restoreAllMocks());

/** As it stands, with its raw answer. */
const get = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: srv.address().port, path, method, headers, timeout: 5000, agent: false }, (res) => {
    const got = [];
    res.on('data', (d) => got.push(d));
    res.on('error', () => resolve({ cut: true }));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(got) }));
  });
  req.on('error', reject).on('timeout', () => req.destroy(new Error('no answer'))).end();
});

const MB = 1024 * 1024;
const SOUND = crypto.randomBytes(2 * MB + 500);
const place = async (bucket, key, body, contentType) => {
  const { error } = await storage.put(bucket, key, body, { contentType, create: { public: true } });
  expect(error).toBeNull();
};

describe.each(['supabase', 'both', 's3'])('STORAGE_MODE %s', (mode) => {
  let url;
  beforeEach(async () => {
    setMode(mode);
    const key = `live/${crypto.randomUUID()}.mp3`;
    url = `/api/images/therapist-voice/${key}`;
    await place('therapist-voice', key, SOUND, 'audio/mpeg');
  });

  test.each([
    ['the first two bytes, as an iPhone begins', 'bytes=0-1', 0, 1],
    ['the middle', 'bytes=1000-2999', 1000, 2999],
    ['over the edge of a piece', `bytes=${MB - 10}-${MB + 10}`, MB - 10, MB + 10],
    ['from a place to the end', 'bytes=500-', 500, SOUND.length - 1],
    ['the last bytes', 'bytes=-500', SOUND.length - 500, SOUND.length - 1],
    ['more than there is', `bytes=100-${SOUND.length + 9999}`, 100, SOUND.length - 1],
    ['the last bytes, more than there are', `bytes=-${SOUND.length * 2}`, 0, SOUND.length - 1],
  ])('206: %s', async (what, range, start, end) => {
    const res = await get(url, { Range: range });
    expect(res.status).toBe(206);
    expect(res.headers).toMatchObject({ 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${SOUND.length}`, 'content-length': String(end - start + 1) });
    expect(res.body.equals(SOUND.subarray(start, end + 1))).toBe(true);
  });

  test('without Range, or with one that is not a single range: the whole file, and it says that it can be had in parts', async () => {
    for (const headers of [{}, { Range: 'bytes=0-1,5-6' }, { Range: 'bytes=9-3' }, { Range: 'pages=1-2' }, { Range: 'bytes=-' }, { Range: 'bytes=a-b' }]) {
      const res = await get(url, headers); // eslint-disable-line no-await-in-loop
      expect([res.status, res.headers['accept-ranges'], res.headers['content-range'], res.headers['content-length']]).toEqual([200, 'bytes', undefined, String(SOUND.length)]);
      expect(res.body.equals(SOUND)).toBe(true);
    }
  });

  test('behind the end: 416 with the size, and nothing keeps that answer', async () => {
    for (const range of [`bytes=${SOUND.length}-`, 'bytes=99999999-999999999', 'bytes=-0']) {
      const res = await get(url, { Range: range }); // eslint-disable-line no-await-in-loop
      expect([res.status, res.headers['content-range'], res.headers['cache-control'], res.body.length]).toEqual([416, `bytes */${SOUND.length}`, 'no-store', 0]);
    }
  });

  test('If-Range: the part when the file is still that one, else the whole; an unchanged file is not sent again', async () => {
    const { headers: { etag } } = await get(url, { Range: 'bytes=0-1' });
    expect(etag).toMatch(/^"/);
    expect((await get(url, { Range: 'bytes=0-1', 'If-Range': etag })).status).toBe(206);
    for (const other of ['"another"', `W/${etag}`, 'Wed, 23 Dec 2026 10:00:00 GMT']) {
      const res = await get(url, { Range: 'bytes=0-1', 'If-Range': other }); // eslint-disable-line no-await-in-loop
      expect([res.status, res.body.length]).toEqual([200, SOUND.length]);
    }
    const same = await get(url, { 'If-None-Match': etag });
    expect([same.status, same.body.length]).toEqual([304, 0]);
  });

  test('HEAD: size and type, and no content is read', async () => {
    const read = jest.spyOn(storage, 'download');
    const res = await get(url, { Range: 'bytes=0-1' }, 'HEAD');
    expect([res.status, res.headers['content-length'], res.headers['content-type'], res.headers['accept-ranges'], res.body.length]).toEqual([200, String(SOUND.length), 'audio/mpeg', 'bytes', 0]);
    expect(read).not.toHaveBeenCalled();
    expect(s3.state.calls.filter(([name]) => name === 'GetObject')).toEqual([]);
  });

  test('a picture in parts, and whole as before', async () => {
    const picture = crypto.randomBytes(5000);
    await place('blog-images', `${mode}.png`, picture, 'image/png');
    const part = await get(`/api/images/blog-images/${mode}.png`, { Range: 'bytes=10-19' });
    expect([part.status, part.headers['content-type']]).toEqual([206, 'image/png']);
    expect(part.body.equals(picture.subarray(10, 20))).toBe(true);
    const whole = await get(`/api/images/blog-images/${mode}.png`);
    expect([whole.status, whole.headers['cache-control'], whole.headers['accept-ranges']]).toEqual([200, 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400', 'bytes']);
    expect(whole.body.equals(picture)).toBe(true);
  });

  test('a text that would be compressed: a part of it is not', async () => {
    const svg = Buffer.from(`<svg>${'a'.repeat(9000)}</svg>`);
    await place('static-files', `${mode}.svg`, svg, 'image/svg+xml');
    const part = await get(`/api/images/static-files/${mode}.svg`, { Range: 'bytes=0-4999', 'Accept-Encoding': 'gzip' });
    expect([part.status, part.headers['content-encoding'], part.headers['content-length']]).toEqual([206, undefined, '5000']);
    expect(part.body.equals(svg.subarray(0, 5000))).toBe(true);
  });

  test('a picture goes out as what it is, whole, in parts and by HEAD, whatever its name says', async () => {
    const webp = Buffer.concat([Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1'), Buffer.alloc(40)]);
    await place('static-files', `site/${mode}.jpg`, webp, 'image/webp');
    await place('static-files', `site/${mode}-page.png`, Buffer.from('<script>1</script> not a picture'), 'image/png');
    await place('static-files', `site/${mode}.txt`, webp, 'text/plain');
    const types = async (key) => [await get(`/api/images/static-files/site/${key}`), await get(`/api/images/static-files/site/${key}`, { Range: 'bytes=20-29' }), await get(`/api/images/static-files/site/${key}`, {}, 'HEAD')]
      .map((r) => [r.status, r.headers['content-type']]);
    expect(await types(`${mode}.jpg`)).toEqual([[200, 'image/webp'], [206, 'image/webp'], [200, 'image/webp']]);
    expect(await types(`${mode}-page.png`)).toEqual([[200, 'image/png'], [206, 'image/png'], [200, 'image/png']]);
    expect((await types(`${mode}.txt`))[0][1]).toMatch(/^text\/plain/);
  });

  test('a range opens no private file, and none outside the list', async () => {
    await storage.put('manual-bookings', 'proof.png', Buffer.from('PRIVATE'), { contentType: 'image/png', create: {} });
    await storage.put('session-attachments', 'a.pdf', Buffer.from('PRIVATE'), { contentType: 'application/pdf', create: {} });
    await storage.put('task-files', 'a.mp3', Buffer.from('PRIVATE'), { contentType: 'audio/mpeg', create: {} });
    await storage.put('static', 'a.mp3', Buffer.from('PRIVATE'), { contentType: 'audio/mpeg', create: {} });
    for (const [path, status] of [
      ['manual-bookings/proof.png', 308], ['session-attachments/a.pdf', 308], ['task-files/a.mp3', 403], ['static/a.mp3', 403],
      ['therapist-voice/..%2Fmanual-bookings%2Fproof.png', 404], ['therapist-voice/%2e%2e/static/a.mp3', 404],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const res = await get(`/api/images/${path}`, { Range: 'bytes=0-3' }, method); // eslint-disable-line no-await-in-loop
        expect([path, res.status]).toEqual([path, status]);
        expect(res.body.toString()).not.toMatch(/PRIV/);
        expect(res.headers['content-range']).toBeUndefined();
      }
    }
  });

  test('missing: 404, and nothing keeps that answer', async () => {
    for (const [path, headers] of [['therapist-voice/none.mp3', {}], ['therapist-voice/none.mp3', { Range: 'bytes=0-1' }], ['blog-images/none.png', {}], ['static-files/site/none.mp4', { Range: 'bytes=0-' }]]) {
      const res = await get(`/api/images/${path}`, headers); // eslint-disable-line no-await-in-loop
      expect([res.status, res.headers['cache-control'], res.body.length]).toEqual([404, 'no-store', 0]);
    }
  });

  test('a small part does not read the whole file', async () => {
    const { data: file } = await storage.parts('therapist-voice', url.split('/therapist-voice/')[1]);
    const asked = [];
    jest.spyOn(storage, 'parts').mockResolvedValue({ data: { ...file, read: (a, b) => { asked.push([a, b]); return file.read(a, b); } }, error: null });
    await get(url, { Range: 'bytes=1500000-1500009' });
    await get(url);
    expect(asked).toEqual([[1500000, 1500009], [0, MB - 1], [MB, 2 * MB - 1], [2 * MB, SOUND.length - 1]]);
  });

  test('replaced while it is sent: the line is cut, two versions are never mixed', async () => {
    const key = url.split('/therapist-voice/')[1];
    const { data: file } = await storage.parts('therapist-voice', key);
    let pieces = 0;
    jest.spyOn(storage, 'parts').mockResolvedValue({
      data: { ...file, read: async (a, b) => { pieces += 1; if (pieces === 2) await storage.put('therapist-voice', key, crypto.randomBytes(SOUND.length), { contentType: 'audio/mpeg', upsert: true }); return file.read(a, b); } },
      error: null,
    });
    await expect(get(url)).resolves.toEqual({ cut: true });
    expect(pieces).toBe(2);
  });
});

test('HEAD is for public files only: everywhere else it is refused as before', async () => {
  for (const path of ['/api/public/psychologists', '/api/files/manual-bookings/a.png', '/api/imagesx/a']) expect((await get(path, {}, 'HEAD')).status).toBe(405); // eslint-disable-line no-await-in-loop
});

test('a visitor who leaves ends the reading', async () => {
  setMode('supabase');
  let reads = 0;
  jest.spyOn(storage, 'parts').mockResolvedValue({ data: { size: 200 * MB, etag: '"x"', read: async (a, b) => { reads += 1; return { data: Buffer.alloc(b - a + 1), error: null }; } }, error: null });
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: srv.address().port, path: '/api/images/static-files/site/a.mp4' }, (res) => { res.once('data', () => { req.destroy(); resolve(); }); res.on('error', () => {}); });
    req.on('error', reject);
  });
  await new Promise((r) => { setTimeout(r, 300); });
  const then = reads;
  expect(then).toBeLessThan(30);
  await new Promise((r) => { setTimeout(r, 200); });
  expect(reads).toBe(then);
});

test.each([['a.mp4', 'video/mp4'], ['a.webm', 'video/webm'], ['a.mov', 'video/quicktime'], ['a.m4a', 'audio/mp4'], ['a.ogg', 'audio/ogg'], ['a.aac', 'audio/aac'], ['a.wav', 'audio/wav']])('%s is %s', async (name, type) => {
  setMode('supabase');
  await place('static-files', `site/${name}`, Buffer.from('content'), type);
  expect((await get(`/api/images/static-files/site/${name}`)).headers['content-type']).toBe(type);
  await place('therapist-voice', name, Buffer.from('content'), type);
  expect((await get(`/api/images/therapist-voice/${name}`)).headers['content-type']).toBe(type.replace('video/', 'audio/'));
});

describe('the address of a public file on the site', () => {
  beforeEach(() => setMode('s3'));
  test.each([
    ['https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/therapist-voice/live/a.mp3', '/api/images/therapist-voice/live/a.mp3'],
    ['https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/profile-pictures/a%20b.png?width=20', '/api/images/profile-pictures/a%20b.png'],
    ['https://media.example.test/therapist-voice/a.mp3', '/api/images/therapist-voice/a.mp3'],
    ['/api/images/therapist-voice/a.mp3', '/api/images/therapist-voice/a.mp3'],
    ['https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/manual-bookings/a.png', null],
    ['https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/therapist-voice/a.mp3?token=x', null],
    ['https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/therapist-voice/..%2f..%2fx', null],
    ['https://evil.example/https://a.supabase.co/storage/v1/object/public/therapist-voice/a.mp3', null],
    ['https://a.supabase.co.evil.example/storage/v1/object/public/therapist-voice/a.mp3', null],
    ['https://cdn.example/a.mp3', null], ['', null], [null, null],
  ])('%s → %s', (address, path) => { expect(sitePathOf(address)).toBe(path); });

  test('a voice intro: a store’s address becomes the one on the site, saved and shown; another folder is no voice intro', () => {
    const old = 'https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/therapist-voice/live/a.mp3';
    expect([voiceIntroAddress(old), voiceIntroUrlInput(old).value]).toEqual(Array(2).fill('/api/images/therapist-voice/live/a.mp3'));
    expect([voiceIntroAddress(''), voiceIntroAddress(null), voiceIntroAddress(' https://cdn.example/a.mp3 ')]).toEqual([null, null, 'https://cdn.example/a.mp3']);
    expect(voiceIntroUrlInput('/api/images/profile-pictures/a.png').error).toBeTruthy();
  });
});
