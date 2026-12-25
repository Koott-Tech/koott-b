/**
 * Parallel AWS story 3.1: utils/s3Files.js (koott-b's files in S3) and utils/s3Client.js (Amazon's
 * library, here with a stand-in for it).
 */
const { createFakeS3, awsError } = require('./support/fakeS3.cjs');
const { createS3Files, LIMITS_MS, ASK_MS } = require('../utils/s3Files');
const { createS3Client } = require('../utils/s3Client');
const storage = require('../utils/storage');

function setUp(s3 = createFakeS3(['private', 'public'])) {
  const files = createS3Files({ s3, privateBucket: 'private', publicBucket: 'public', mediaUrl: 'https://media.example.test/', isPrivate: storage.isPrivateBucket, limitsOf: storage.limitsOf, maxLinkSeconds: 300 });
  return { s3, files };
}
const put = (files, folder, key, text = 'x', more = {}) => files.put(folder, key, Buffer.from(text), { contentType: 'image/png', ...more });

describe('names', () => {
  test.each(['a b.png', 'മലയാളം പേര്.png', 'a+b.png', '100%.png', '2027/01/a.png', '%2e%2e/a.png'])('%s is saved, opened, linked and listed under its own name', async (key) => {
    const { s3, files } = setUp();
    expect((await put(files, 'profile-pictures', key)).data).toEqual({ path: key, fullPath: `profile-pictures/${key}` });
    expect([...s3.files('public').keys()]).toEqual([`profile-pictures/${key}`]);
    expect(Buffer.from(await (await files.download('profile-pictures', key)).data.arrayBuffer()).toString()).toBe('x');
    expect(s3.open((await files.signedUrl('profile-pictures', key, 60)).url).status).toBe(200);
    const cut = key.lastIndexOf('/');
    expect((await files.list('profile-pictures', key.slice(0, Math.max(0, cut)))).data.map((f) => f.name)).toEqual([key.slice(cut + 1)]);
    const url = new URL(files.publicUrl('profile-pictures', key).url);
    expect(decodeURIComponent(url.pathname.slice(1))).toBe(`profile-pictures/${key}`);
    expect(url.search + url.hash).toBe('');
  });
});

describe('answers', () => {
  test('not there, there already, refused, broken and silent are five different things', async () => {
    const { s3, files } = setUp();
    expect((await files.download('manual-bookings', 'a')).error).toMatchObject({ statusCode: '404' });
    await put(files, 'manual-bookings', 'a');
    expect((await put(files, 'manual-bookings', 'a')).error).toMatchObject({ statusCode: '409', message: 'The resource already exists' });
    expect((await put(files, 'manual-bookings', 'a', 'y', { upsert: true })).error).toBeNull();
    s3.state.mode = 'refuse';
    expect((await files.look('manual-bookings', 'a')).error).toMatchObject({ statusCode: '403' });
    s3.state.mode = 'dead';
    const { error } = await files.look('manual-bookings', 'a');
    expect(error.statusCode).toBeUndefined();
    s3.state.mode = null;
    s3.send = async () => { throw awsError('InternalError', 500); };
    expect((await files.look('manual-bookings', 'a')).error).toMatchObject({ statusCode: '500' });
  });

  test('a bucket that is not there is a fault, not a missing file', async () => {
    const { files } = setUp(createFakeS3(['public']));
    for (const res of [await files.look('manual-bookings', 'a'), await files.download('manual-bookings', 'a'), await files.remove('manual-bookings', ['a']), await files.list('manual-bookings', ''), await files.signedUrl('manual-bookings', 'a', 60)]) {
      expect(res.error).toMatchObject({ statusCode: '403' });
    }
  });

  test('no error holds a file’s name', async () => {
    const { s3, files } = setUp();
    for (const mode of [null, 'refuse', 'dead']) {
      s3.state.mode = mode;
      const { error } = await files.download('manual-bookings', 'a-secret-file-name.png'); // eslint-disable-line no-await-in-loop
      expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain('a-secret-file-name');
    }
  });

  test('deleting says what was there, as Supabase does, and is content when nothing was', async () => {
    const { files } = setUp();
    await put(files, 'manual-bookings', 'a');
    expect(await files.remove('manual-bookings', ['a', 'b'])).toEqual({ data: [{ name: 'a', bucket_id: 'manual-bookings' }], error: null });
    expect((await files.remove('manual-bookings', ['a'])).error).toBeNull();
  });
});

test('a second try after a lost answer is not "exists already"; someone else’s file is', async () => {
  const { s3, files } = setUp();
  const send = s3.send;
  s3.send = async (name, input, o) => {
    if (name === 'PutObject') await send(name, input, o); // the first try lands, its answer is lost
    return send(name, input, o);
  };
  expect((await put(files, 'manual-bookings', 'a')).error).toBeNull();
  s3.send = send;
  expect((await put(files, 'manual-bookings', 'a')).error).toMatchObject({ statusCode: '409' });
});

test.each([['no answer', undefined], ['a refusal', '403']])('whose file it is, S3 does not say (%s): that is not "exists already"', async (what, statusCode) => {
  const { s3, files } = setUp();
  const send = s3.send; let saved = false;
  s3.send = async (name, input, o) => {
    if (name === 'HeadObject' && saved) throw Object.assign(new Error('made up'), statusCode ? { statusCode, $metadata: { httpStatusCode: 403 } } : {});
    if (name === 'PutObject') { await send(name, input, o); saved = true; }
    return send(name, input, o);
  };
  const { error } = await put(files, 'manual-bookings', 'a');
  expect(error).toBeTruthy();
  expect(error.statusCode).toBeUndefined(); // a caller with two stores then writes the file down as a miss
});

test('a list goes on past one page, sorts and cuts as asked, and shows inner folders', async () => {
  const { s3, files } = setUp();
  s3.state.pageSize = 2;
  for (const n of [3, 1, 2, 5, 4]) await put(files, 'manual-bookings', `f/${n}.png`, 'x', { createdAt: `2027-01-0${6 - n}T00:00:00.000Z` }); // eslint-disable-line no-await-in-loop
  await put(files, 'manual-bookings', 'f/inner/x.png');
  await put(files, 'manual-bookings', 'fx/other.png');
  const names = async (o) => (await files.list('manual-bookings', 'f', o)).data.map((f) => f.name);
  expect(await names()).toEqual(['1.png', '2.png', '3.png', '4.png', '5.png', 'inner']);
  expect(await names({ limit: 2, offset: 1 })).toEqual(['2.png', '3.png']);
  expect(await names({ sortBy: { column: 'name', order: 'desc' }, limit: 2 })).toEqual(['inner', '5.png']);
  const { data } = await files.list('manual-bookings', 'f', { sortBy: { column: 'created_at', order: 'asc' } });
  expect(data.filter((f) => f.id).map((f) => f.name)).toEqual(['5.png', '4.png', '3.png', '2.png', '1.png']);
  expect(data.find((f) => !f.id)).toMatchObject({ name: 'inner', metadata: null });
});

test('private is the rule: only a listed folder is public', async () => {
  const { s3, files } = setUp();
  for (const folder of ['static', 'logs', 'a-new-folder', 'Blog-Images', 'blog-images ', 'session-attachments', 'constructor', '']) {
    await put(files, folder, 'a', 'x', { create: { public: true } }); // eslint-disable-line no-await-in-loop
    expect(s3.files('public').size).toBe(0);
    expect(() => files.publicUrl(folder, 'a')).toThrow(/no public URL/);
    await expect(files.signedUrl(folder, 'a', 301)).rejects.toThrow(/at most 300/); // eslint-disable-line no-await-in-loop
  }
  expect([...storage.PUBLIC_BUCKETS].sort()).toEqual(['blog-images', 'certificate-templates', 'counselling-images', 'event-materials', 'events-poster', 'profile-pictures', 'static-files', 'therapist-voice']);
  expect(s3.files('private').get('static/a').cacheControl).toBe('private, no-store');
});

test('a link is made only for a file that is there', async () => {
  const { files } = setUp();
  expect(await files.signedUrl('manual-bookings', 'none', 60)).toMatchObject({ url: null, error: { statusCode: '404' } });
  await expect(files.signedUrl('manual-bookings', 'none', 0)).rejects.toThrow(RangeError);
});

describe('utils/s3Client.js', () => {
  function library() {
    const seen = { clients: [], sent: [], signed: [] };
    class S3Client {
      constructor(config) { seen.clients.push(config); }

      async send(command, options) { seen.sent.push([command.constructor.name, command.input, options]); return { ok: true }; }
    }
    const command = (name) => ({ [name]: class { constructor(input) { this.input = input; } } })[name];
    const lib = { S3Client, getSignedUrl: async (client, c, o) => { seen.signed.push([c.constructor.name, c.input, o]); return 'https://signed.example.test'; } };
    ['PutObject', 'GetObject', 'HeadObject', 'DeleteObject', 'ListObjectsV2'].forEach((n) => { lib[`${n}Command`] = command(`${n}Command`); });
    return { lib, seen };
  }

  test('on AWS it is given a region and nothing to sign in with', async () => {
    const { lib, seen } = library();
    const s3 = createS3Client({ region: 'ap-south-1' }, lib);
    const { signal } = new AbortController();
    await s3.send('HeadObject', { Bucket: 'b', Key: 'k' }, { signal });
    expect(await s3.signedGet({ Bucket: 'b', Key: 'k' }, 300)).toBe('https://signed.example.test');
    expect(seen.clients).toEqual([{ region: 'ap-south-1' }]);
    expect(seen.sent).toEqual([['HeadObjectCommand', { Bucket: 'b', Key: 'k' }, { abortSignal: signal }]]);
    expect(seen.signed).toEqual([['GetObjectCommand', { Bucket: 'b', Key: 'k' }, { expiresIn: 300 }]]);
  });

  test('the stand-in has an address and keys', () => {
    const { lib, seen } = library();
    createS3Client({ region: 'x', endpoint: 'http://127.0.0.1:1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } }, lib);
    expect(seen.clients[0]).toEqual({ region: 'x', endpoint: 'http://127.0.0.1:1', forcePathStyle: true, credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
  });

  describe('with Amazon’s own library, against a small server here', () => {
    // Made-up keys, and no look-up of others: a mistake cannot reach a real account from a laptop.
    const NO_ACCOUNT = { AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true' };
    const kept = { ...process.env };
    let server;
    let s3;
    let asked;
    let answer;
    beforeAll(async () => {
      Object.keys(process.env).filter((k) => k.startsWith('AWS_')).forEach((k) => { delete process.env[k]; });
      Object.assign(process.env, NO_ACCOUNT);
      server = require('http').createServer((req, res) => {
        asked.push(req);
        req.resume().on('end', () => { const [status, code] = answer(req); res.writeHead(status, { 'content-type': 'application/xml' }).end(code && req.method !== 'HEAD' ? `<Error><Code>${code}</Code><Message>m</Message></Error>` : ''); });
      });
      await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
      s3 = createS3Client({ region: 'ap-south-1', endpoint: `http://127.0.0.1:${server.address().port}`, credentials: { accessKeyId: 'made-up-key', secretAccessKey: 'made-up-secret' } });
    });
    beforeEach(() => { asked = []; answer = () => [200]; });
    afterAll(async () => {
      server.closeAllConnections();
      await new Promise((r) => { server.close(r); });
      process.env = kept;
    });

    test('a save is signed with the given keys, carries its checksum and refuses to replace', async () => {
      const { files } = setUp(s3);
      expect((await put(files, 'manual-bookings', '2027/a b+1.png')).error).toBeNull();
      expect(asked.map((r) => `${r.method} ${new URL(r.url, 'http://x').pathname}`)).toEqual(['HEAD', 'PUT'].map((m) => `${m} /private/manual-bookings/2027/a%20b%2B1.png`));
      expect(asked[1].headers).toMatchObject({
        authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=made-up-key\/\d{8}\/ap-south-1\/s3\//),
        'if-none-match': '*', 'content-type': 'image/png', 'cache-control': 'private, no-store',
        'x-amz-checksum-sha256': require('crypto').createHash('sha256').update('x').digest('base64'),
      });
    });

    test('its errors are read as they should be', async () => {
      const { files } = setUp(s3);
      const code = async (status, name) => { answer = () => [status, name]; return (await files.download('manual-bookings', 'a')).error.statusCode; };
      expect(await code(404, 'NoSuchKey')).toBe('404');
      expect(await code(404, 'NoSuchBucket')).toBe('403');
      expect(await code(403, 'AccessDenied')).toBe('403');
      answer = (req) => (req.method === 'PUT' ? [412, 'PreconditionFailed'] : [200]);
      expect((await put(files, 'manual-bookings', 'a')).error.statusCode).toBe('409');
      answer = () => [404, 'NoSuchBucket'];
      expect((await files.look('manual-bookings', 'a')).error.statusCode).toBe('403');
    });

    // The library has 50 connections. 60 calls that nobody waits for any more must leave them free.
    test.each([
      ['an answer that never begins', () => {}],
      ['a content that stops half-way', (req, res) => { res.writeHead(200, { 'content-length': '100' }).write('half'); }],
    ])('%s: given up, it holds no connection, and the next calls are answered at once', async (what, stall) => {
      const { files } = setUp(s3);
      const [usual] = server.listeners('request');
      server.removeAllListeners('request').on('request', stall);
      try {
        const giveUp = new AbortController();
        const all = Promise.all(Array.from({ length: 60 }, () => files.download('manual-bookings', 'a', { signal: giveUp.signal })));
        await new Promise((x) => { setTimeout(x, 300); });
        giveUp.abort();
        const answers = await all;
        expect(answers.map((res) => [res.data, res.error.statusCode])).toEqual(answers.map(() => [null, undefined]));
      } finally {
        server.removeAllListeners('request').on('request', usual);
      }
      const from = Date.now();
      const next = await Promise.all(Array.from({ length: 60 }, () => files.download('manual-bookings', 'a')));
      expect(next.filter((res) => res.error)).toEqual([]);
      expect(Date.now() - from).toBeLessThan(2000);
    });

    test('a link is for this server, this file and at most the time asked for', async () => {
      const { files } = setUp(s3);
      const url = new URL((await files.signedUrl('manual-bookings', 'a b.png', 300)).url);
      expect(url.host).toBe(`127.0.0.1:${server.address().port}`);
      expect(url.pathname).toBe('/private/manual-bookings/a%20b.png');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
      expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^made-up-key\//);
    });
  });

  test('no other file names the library; Amazon\'s one for WhatsApp has its own place (story 7.1)', () => {
    const { runtimeFiles, read } = require('./support/envTestKit.cjs');
    const naming = (text) => runtimeFiles().filter((f) => read(f).includes(text)).map((f) => f.split(require('path').sep).join('/')).sort();
    expect(naming('@aws-sdk/')).toEqual(['utils/s3Client.js', 'utils/whatsapp/senders/aws.js']);
    for (const s3 of ['@aws-sdk/client-s3', '@aws-sdk/s3-']) expect(naming(s3)).toEqual(['utils/s3Client.js']);
  });
});

test('a silent S3 refuses an upload within a few seconds, and is sent no file', async () => {
  const { s3, files } = setUp();
  s3.state.mode = 'hang';
  const from = Date.now();
  const { error } = await put(files, 'task-files', 'a');
  expect(Date.now() - from).toBeLessThan(ASK_MS + 1000);
  expect(error).toMatchObject({ message: expect.stringMatching(/try again/) });
  expect(error.statusCode).toBeUndefined();
  expect(s3.state.calls.map(([name]) => name)).toEqual(['HeadObject']);
  // Ten files of one person go one after the other; each may wait 60 seconds for its turn (middleware/bodyLimits.js).
  expect(9 * ASK_MS).toBeLessThan(60000);
  expect(Math.max(...Object.values(LIMITS_MS))).toBeLessThanOrEqual(30000);
}, 10000);

describe('how long a file may take to open', () => {
  /** An S3 whose answer begins after `begins` ms and whose content is there `lasts` ms later (null: never). */
  const slowS3 = (begins, lasts) => {
    const after = (ms, value) => new Promise((resolve) => { if (ms !== null) setTimeout(() => resolve(value), ms); });
    const seen = {};
    const s3 = { send: (name, input, { signal }) => { seen.signal = signal; return after(begins, { ContentType: 'image/png', Body: { transformToByteArray: () => after(lasts, Buffer.from('x')) } }); } };
    return { seen, files: createS3Files({ s3, privateBucket: 'p', publicBucket: 'q', mediaUrl: 'https://media.example.test', isPrivate: () => true, limitsOf: () => ({}), maxLinkSeconds: 300 }) };
  };
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  test.each([
    ['a large file on a slow line opens', 4000, 25000, 30000, true],
    ['an answer that never begins is given up', null, 0, LIMITS_MS.GetObject, false],
    ['a content that stops half-way is given up', 100, null, 30200, false],
  ])('%s', async (what, begins, lasts, ms, opens) => {
    const { seen, files } = slowS3(begins, lasts);
    const asked = files.download('manual-bookings', 'a.png');
    await jest.advanceTimersByTimeAsync(ms);
    const { data, error } = await asked;
    expect(Boolean(data)).toBe(opens);
    expect(Boolean(error)).toBe(!opens);
    expect(seen.signal.aborted).toBe(!opens); // given up: the call itself is ended too
    expect(jest.getTimerCount()).toBe(0);
  });
});
