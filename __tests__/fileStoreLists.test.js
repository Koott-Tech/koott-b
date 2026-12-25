/**
 * Parallel AWS story 3.2, criterion 4, for the two stores' own lists (walk and folders of utils/storage.js
 * and utils/s3Files.js): every file, inner folders too, or an error. Never a list that only looks whole.
 */
const { createFakeS3 } = require('./support/fakeS3.cjs');
const { createS3Files } = require('../utils/s3Files');
const storage = require('../utils/storage');

const names = (res) => res.data.files.map((f) => f.key).sort();

describe('S3', () => {
  const setUp = () => {
    const s3 = createFakeS3(['private', 'public']);
    const files = createS3Files({ s3, privateBucket: 'private', publicBucket: 'public', isPrivate: storage.isPrivateBucket, limitsOf: storage.limitsOf, maxLinkSeconds: 300 });
    const place = (bucket, key, text = 'x') => s3.files(bucket).set(key, { body: Buffer.from(text), type: 'image/png', at: new Date() });
    return { s3, files, place };
  };

  test('every page and every inner folder; a console’s empty mark is no file, an odd name is named', async () => {
    const { s3, files, place } = setUp();
    s3.state.pageSize = 2;
    ['a.png', '2027/a.png', '2027/01/മ 100%+.png', 'b.png', 'c.png'].forEach((k) => place('private', `manual-bookings/${k}`));
    place('private', 'manual-bookings-old/z.png');
    place('private', 'manual-bookings/2028/', '');
    place('private', 'manual-bookings/x//y.png');
    place('private', 'manual-bookings/x/../y.png');
    const res = await files.walk('manual-bookings');
    expect(names(res)).toEqual(['2027/01/മ 100%+.png', '2027/a.png', 'a.png', 'b.png', 'c.png']);
    expect(res.data.odd.sort()).toEqual(['x/../y.png', 'x//y.png']);
  });

  test('a list that goes on without saying where is an error, in list() too', async () => {
    const { s3, files, place } = setUp();
    place('private', 'manual-bookings/a.png');
    const send = s3.send;
    s3.send = async (...args) => ({ ...(await send(...args)), IsTruncated: true, NextContinuationToken: undefined });
    expect((await files.walk('manual-bookings')).error).toMatchObject({ statusCode: '500' });
    expect((await files.list('manual-bookings', '')).error).toMatchObject({ statusCode: '500' });
  });

  test('a file that changes has another stamp; a private folder in the public bucket shows', async () => {
    const { files, place } = setUp();
    place('private', 'static/a.txt', 'one');
    const before = (await files.walk('static')).data.files[0].stamp;
    place('private', 'static/a.txt', 'two');
    expect((await files.walk('static')).data.files[0].stamp).not.toBe(before);
    place('public', 'manual-bookings/a.png');
    place('public', 'alone.png');
    const { data } = await files.folders();
    expect(data.loose).toBe(1);
    expect(data.folders).toEqual([{ name: 'static', bucket: 'private', misplaced: false }, { name: 'manual-bookings', bucket: 'public', misplaced: true }]);
  });
});

describe('Supabase', () => {
  /** listV2 as Supabase's: whole names, sorted, by page. `change(page, from)` alters what a page answers. */
  const client = (keys, { change = (p) => p, bucket = { data: { name: 'x' }, error: null }, size = 1000 } = {}) => {
    const all = [...keys].sort();
    let asked = 0;
    const listV2 = async ({ cursor }) => {
      asked += 1;
      if (asked > 100) throw new Error('asked without an end');
      const from = Number(cursor || 0);
      const hasNext = all.length > from + size;
      return { data: change({ folders: [], objects: all.slice(from, from + size).map((name) => ({ name, id: name, metadata: { size: 1 } })), hasNext, ...(hasNext && { nextCursor: String(from + size) }) }, from), error: null };
    };
    return storage.withClient({ storage: { getBucket: async () => bucket, from: () => ({ listV2 }) } });
  };
  const many = Array.from({ length: 2300 }, (_, i) => `f${String(i).padStart(4, '0')}.png`);

  test('every page, whatever its length, inner folders that differ only in capitals, and odd names by name', async () => {
    expect(names(await client([...many, '2027/01/a.png', 'a_b/1.png', 'A_B/2.png']).walk('manual-bookings'))).toEqual(['2027/01/a.png', 'A_B/2.png', 'a_b/1.png', ...many]);
    expect(names(await client(many, { size: 100 }).walk('manual-bookings'))).toHaveLength(2300);
    const res = await client(['a.png', 'b//c.png']).walk('manual-bookings');
    expect([names(res), res.data.odd]).toEqual([['a.png'], ['b//c.png']]);
  });

  test.each([
    ['stops at its first page', (page, from) => (from ? {} : page)],
    ['says there is more and not where', (page) => ({ ...page, nextCursor: undefined })],
    ['does not say whether there is more', ({ objects }) => ({ objects })],
    ['gives the same place again', (page) => ({ ...page, objects: [], hasNext: true, nextCursor: '1000' })],
    ['goes on for ever with nothing in it', (page, from) => ({ ...page, objects: [], hasNext: true, nextCursor: String(from + 1) })],
    ['gives the first page again', (page) => ({ ...page, objects: [{ name: 'f0000.png' }] })],
  ])('a list that %s is an error', async (what, change) => {
    expect((await client(many, { change }).walk('manual-bookings')).error).toMatchObject({ statusCode: '500' });
  });

  test('a folder that is not there, or that the key may not see, is an error and not "no files"', async () => {
    const bucket = { data: null, error: { message: 'Bucket not found', statusCode: '404' } };
    expect((await client([], { bucket }).walk('static')).error).toMatchObject({ statusCode: '404' });
  });
});
