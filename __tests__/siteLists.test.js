/** @jest-environment node */
/**
 * utils/siteLists.js, ROWS: a release asks the database itself whether it holds therapists and posts that the site
 * should list. Its conditions have to be those of the API's two answers, or a version that lists nothing by mistake
 * could pass. Here the API's own functions are run, and every condition they put on their table is written down.
 */
const mockAsked = [];
jest.mock('../config/supabase', () => {
  const from = (table) => {
    const query = new Proxy({}, { get: (_, name) => {
      if (name === 'then') return (done) => done({ data: [], error: null, count: 0 });
      return (...args) => { mockAsked.push([table, name, ...args]); return query; };
    } });
    return query;
  };
  return { supabase: { from }, supabaseAdmin: { from } };
});
const { LISTS, ROWS } = require('../utils/siteLists');

/** What does not narrow a list down. Any other word that a query uses counts as a condition. */
const HARMLESS = ['select', 'order', 'range', 'limit'];
it.each([
  ['therapists', () => require('../controllers/publicPsychologistsController').list],
  ['posts', () => require('../controllers/blogController').getAllBlogs],
])('%s: the same conditions as the API', async (name, handler) => {
  mockAsked.length = 0;
  const res = { set: () => res, setHeader: () => res, status: () => res, json: () => res };
  await handler()({ query: Object.fromEntries(new URL(LISTS[name].api, 'http://x').searchParams), headers: {} }, res);
  const { table, is, not } = ROWS[name];
  const said = new Set(mockAsked.filter(([t, how]) => t === table && !HARMLESS.includes(how)).map(([, ...condition]) => JSON.stringify(condition)));
  expect([...said].sort()).toEqual([...Object.entries(is).map((c) => ['eq', ...c]), ...Object.entries(not()).map((c) => ['neq', ...c])].map((c) => JSON.stringify(c)).sort());
});
