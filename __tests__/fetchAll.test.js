/**
 * utils/fetchAll.js (story 5.5): whole reads of any length, or an error; never fewer rows.
 * The database stand-in answers at most 1,000 rows and shuffles rows that tie.
 */
const db = require('./support/pagedDatabase.cjs');
const { fetchAll, fetchAllByIds, fetchWindow } = require('../utils/fetchAll');

const { supabaseAdmin } = db.mockModule();
const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: `row-${String(i).padStart(5, '0')}`, day: '2026-10-15' }));
const read = (counted) => () => supabaseAdmin.from('things').select('id', counted ? { count: 'exact' } : {}).order('day').order('id');
const unique = (list) => new Set(list.map((r) => r.id)).size;

test.each([0, 1, 999, 1000, 1001, 2000, 2001])('%i rows: each one once', async (n) => {
  db.load({ things: rows(n) });
  const all = await fetchAll(read());
  expect([all.length, unique(all)]).toEqual([n, n]);
});

test('a failed page fails the read, whichever it is', async () => {
  for (const on of [1, 2, 3]) {
    db.load({ things: rows(2500) });
    db.fail({ table: 'things', on });
    await expect(fetchAll(read())).rejects.toMatchObject({ code: '57014' });
  }
});

test('more rows than allowed is an error, not a shorter answer', async () => {
  db.load({ things: rows(1500) });
  await expect(fetchAll(read(), { max: 1200 })).rejects.toThrow('more than 1200 rows');
  expect(await fetchAll(read(), { max: 1500 })).toHaveLength(1500);
});

test('a long id list goes in parts of 100, repeats and blanks left out; a failed part fails it', async () => {
  const seed = rows(1050);
  const ids = [...seed.map((r) => r.id), seed[0].id, null];
  const byIds = () => fetchAllByIds(ids, (part) => supabaseAdmin.from('things').select('id').in('id', part).order('id'));
  db.load({ things: seed });
  const all = await byIds();
  expect([all.length, unique(all)]).toEqual([1050, 1050]);
  expect(Math.max(...db.requests.map((r) => r.filters[0].value.length))).toBe(100);
  db.load({ things: seed });
  db.fail({ table: 'things', on: 7 });
  await expect(byIds()).rejects.toMatchObject({ code: '57014' });
});

test('a page of a list may be longer than one request', async () => {
  db.load({ things: rows(3000) });
  const window = await fetchWindow(read(true), 500, 2000);
  expect([window.count, window.rows.length, window.rows[0].id, window.rows[1999].id]).toEqual([3000, 2000, 'row-00500', 'row-02499']);
  db.load({ things: rows(1000) });
  expect(await fetchWindow(read(true), 0, 2000)).toMatchObject({ count: 1000 });
  db.load({ things: rows(1500) });
  db.fail({ table: 'things', on: 2 });
  await expect(fetchWindow(read(true), 0, 2000)).rejects.toMatchObject({ code: '57014' });
});
