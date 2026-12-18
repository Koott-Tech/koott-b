/**
 * H148: a search term can't change a PostgREST `.or()` filter.
 *
 * GET /api/blogs?search= (public) put the raw text into
 * `title.ilike.%<search>%,content.ilike.%<search>%,excerpt.ilike.%<search>%`, so a comma or
 * bracket added or closed filters, and `%` / `_` were wildcards. utils/searchTerm builds the
 * filter from a cleaned term as quoted LIKE literals; every request-input `.or()` search in
 * koott-b uses it (blogs, careers, event pages, parenting / counselling / assessment pages,
 * finance assessments, leads, booking leads, event registrations, staff user and session search).
 *
 * The fake Supabase ignores `.or()`, so the route tests record the string the controller sends
 * and parse it with PostgREST's rules (top-level commas split filters; a double-quoted value
 * keeps commas, dots, colons and brackets; `\` escapes inside quotes). The same strings were
 * checked once by hand against the local PostgREST (127.0.0.1): an injected
 * `,status.eq.draft` matched nothing extra, `_` and `%` matched only themselves.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { searchTerm, ilikeAny, ilikeValue, MAX_SEARCH_LENGTH } = require('../utils/searchTerm');
const { globalCache } = require('../utils/cache');

/** PostgREST's split of an or-filter: top-level filters, each { column, op, value } (unquoted). */
function parseOr(str) {
  const filters = [];
  let cur = '';
  let inQuotes = false;
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const c = str[i];
    if (inQuotes) {
      if (c === '\\') { cur += c + str[i + 1]; i += 1; continue; }
      if (c === '"') inQuotes = false;
      cur += c;
      continue;
    }
    if (c === '"') { inQuotes = true; cur += c; continue; }
    if (c === '(') depth += 1;
    if (c === ')') depth -= 1;
    if (c === ',' && depth === 0) { filters.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (inQuotes || depth !== 0) throw new Error(`unbalanced filter: ${str}`);
  filters.push(cur);
  return filters.map((f) => {
    const m = /^(\w+)\.(\w+)\.(.*)$/s.exec(f);
    if (!m) return { raw: f };
    let value = m[3];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    return { column: m[1], op: m[2], value };
  });
}

/** The LIKE literal back to the text it matches (`\%` → `%`). */
const likeText = (pattern) => pattern.replace(/^%|%$/g, '').replace(/\\(.)/g, '$1');

describe('utils/searchTerm', () => {
  it('cleans the term: trims, collapses spaces, drops control characters and *', () => {
    expect(searchTerm('  calm   days ')).toBe('calm days');
    expect(searchTerm('a\u0000b\nc')).toBe('a b c');
    expect(searchTerm('***')).toBe('');
    expect(searchTerm('')).toBe('');
    expect(searchTerm('   ')).toBe('');
    expect(searchTerm(undefined)).toBe('');
    expect(searchTerm(null)).toBe('');
    expect(searchTerm({ a: 1 })).toBe('');
    expect(searchTerm(['first', 'second'])).toBe('first');
  });

  it(`caps the term at ${MAX_SEARCH_LENGTH} characters (or a given max)`, () => {
    expect(searchTerm('x'.repeat(300))).toHaveLength(100);
    expect(searchTerm('x'.repeat(300), { max: 60 })).toHaveLength(60);
  });

  it('a plain word builds the plain pattern', () => {
    expect(ilikeAny(['title', 'excerpt'], 'anxiety')).toBe('title.ilike."%anxiety%",excerpt.ilike."%anxiety%"');
  });

  it.each([
    'a,status.eq.draft',
    'x%,id.not.is.null',
    'a)',
    '(b',
    'and(status.eq.draft)',
    'a.b:c',
    'say "hi"',
    'back\\slash',
    '100%',
    'snake_case',
  ])('%p stays one value per column: no filter added or closed', (raw) => {
    const term = searchTerm(raw);
    const parsed = parseOr(ilikeAny(['title', 'content', 'excerpt'], term));
    expect(parsed.map((f) => [f.column, f.op])).toEqual([['title', 'ilike'], ['content', 'ilike'], ['excerpt', 'ilike']]);
    parsed.forEach((f) => expect(likeText(f.value)).toBe(term));
  });

  it('% and _ are LIKE literals, not wildcards', () => {
    const [f] = parseOr(ilikeAny(['title'], '5_0%'));
    expect(f.value).toBe('%5\\_0\\%%');
  });

  it('ilikeValue quotes a value for hand-built and() filters', () => {
    const parsed = parseOr(`and(first_name.ilike.${ilikeValue('a,b')},last_name.ilike.${ilikeValue('c)')})`);
    expect(parsed).toHaveLength(1);
  });
});

describe('GET /api/blogs?search= sends a safe filter', () => {
  const app = journey.buildApp({ '/api/blogs': require('../routes/blogs') });
  const { supabaseAdmin } = require('../config/supabase');
  const orCalls = [];
  const realFrom = supabaseAdmin.from.bind(supabaseAdmin);

  beforeAll(() => {
    supabaseAdmin.from = (table) => {
      const q = realFrom(table);
      const realOr = q.or;
      q.or = (filter, ...rest) => { orCalls.push({ table, filter }); return realOr.call(q, filter, ...rest); };
      return q;
    };
  });
  afterAll(() => { supabaseAdmin.from = realFrom; });

  beforeEach(() => {
    orCalls.length = 0;
    globalCache.clear();
    fake.reset({
      blogs: [
        { id: 'b1', slug: 'calm', title: 'Calm days', excerpt: 'x', content: 'y', status: 'published', created_at: '2026-12-01T00:00:00Z' },
        { id: 'b2', slug: 'draft', title: 'Draft', excerpt: 'x', content: 'y', status: 'draft', created_at: '2026-12-02T00:00:00Z' },
      ],
    });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const blogOr = () => orCalls.filter((c) => c.table === 'blogs').map((c) => c.filter);

  it('normal words: one quoted pattern per column', async () => {
    const res = await request(app).get('/api/blogs').query({ search: 'calm days' });
    expect(res.status).toBe(200);
    expect(blogOr()).toEqual(['title.ilike."%calm days%",content.ilike."%calm days%",excerpt.ilike."%calm days%"']);
  });

  it('a comma or brackets in the search do not change the filter', async () => {
    const raw = 'x%,status.eq.draft),(id.not.is.null';
    const res = await request(app).get('/api/blogs').query({ search: raw });
    expect(res.status).toBe(200);
    const [filter] = blogOr();
    const parsed = parseOr(filter);
    expect(parsed.map((f) => [f.column, f.op])).toEqual([['title', 'ilike'], ['content', 'ilike'], ['excerpt', 'ilike']]);
    parsed.forEach((f) => expect(likeText(f.value)).toBe(raw));
    // The public list still shows published posts only.
    expect(res.body.data.blogs.map((b) => b.id)).toEqual(['b1']);
  });

  it.each(['', '   ', '***'])('an empty search after cleaning (%p) is the normal list', async (search) => {
    const res = await request(app).get('/api/blogs').query({ search });
    expect(res.status).toBe(200);
    expect(blogOr()).toEqual([]);
    expect(res.body.data.blogs.map((b) => b.id)).toEqual(['b1']);
  });

  it('a long search is cut to 100 characters', async () => {
    await request(app).get('/api/blogs').query({ search: 'q'.repeat(400) });
    const [title] = parseOr(blogOr()[0]);
    expect(likeText(title.value)).toHaveLength(100);
  });
});
