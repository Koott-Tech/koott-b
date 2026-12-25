/**
 * Cases written by hand: what the parsed code cannot give (RESOLVE), and behaviours where plain
 * Postgres and Supabase could differ (cases).
 */
const seed = require('./seed.js');
const { uuid, row, TABLES, pk, col, FIRST } = seed;

/**
 * What the code walk could not work out, read from the code by hand: in this file, the calls of this
 * method whose first argument is not known, and the values it can have.
 */
const POST_CARD = 'id, slug, title, excerpt, featured_image_url, author_name, author_slug, tags, categories, read_time_minutes, published_at, modified_at, created_at, seo_title, seo_description';
const RESOLVE = [
  { at: 'controllers/blogContentController.js', m: 'select', values: [`${POST_CARD}, is_editors_pick`, POST_CARD] },
  { at: 'controllers/clientController.js', m: 'contains', values: ['area_of_expertise', 'languages', 'therapy_methods', 'session_modes'] },
];
/** The same for calls whose table and column go together: one variant for each pair. */
const PAIRS = [
  { at: 'scripts/clearAnalyticsData.js', rows: [['analytics_identities', 'linked_at'], ['booking_attribution', 'created_at'], ['lead_attribution', 'created_at']] },
];

const open = (o) => /"u":|⟦/.test(JSON.stringify(o.args[0] ?? null));
function resolve(inventory) {
  const used = new Set();
  for (const c of inventory.calls) {
    const file = c.at.replace(/:\d+$/, '');
    for (const r of RESOLVE) if (r.at === file) for (const v of c.variants) for (const o of v.ops) if (o.m === r.m && open(o)) { o.args[0] = r.values; used.add(r.at); }
    for (const r of PAIRS) if (r.at === file && c.variants.some((v) => open(v.ops[0]))) {
      used.add(r.at);
      c.variants = c.variants.flatMap((v) => r.rows.map(([table, name]) => ({ ...v, ops: v.ops.map((o) => (o.m === 'from' ? { ...o, args: [[table]] } : o.m === 'gte' ? { ...o, args: [[name], o.args[1]] } : o)) })));
    }
  }
  const lost = [...RESOLVE, ...PAIRS].filter((r) => !used.has(r.at)).map((r) => r.at);
  if (lost.length) throw new Error(`hand.js fills in calls that are no longer there, or are known now; take them out: ${lost.join(', ')}`);
  return inventory;
}

const cases = [];
const add = (group, name, run, opts = {}) => cases.push({ group, name: `${group}: ${name}`, run, ...opts });
const read = (group, name, run) => add(group, name, run);
const write = (group, name, run) => add(group, name, run, { write: true });
const S = (n) => uuid('sessions', n);
const missing = 'c0de0000-0000-4000-8000-00000000dead';

// The page limit ------------------------------------------------------------------------------
read('page limit', 'a select with no limit', (db) => db.from('sessions').select('id').order('id'));
read('page limit', 'a select with no limit and no order', (db) => db.from('clients').select('id'));
read('page limit', 'a limit above it', (db) => db.from('sessions').select('id').order('id').limit(5000));
read('page limit', 'a range past it', (db) => db.from('sessions').select('id').order('id').range(0, 1999));
read('page limit', 'the second page', (db) => db.from('sessions').select('id').order('id').range(1000, 1999));
read('page limit', 'exact count beside a capped read', (db) => db.from('sessions').select('id', { count: 'exact' }).order('id'));
read('page limit', 'exact count beside a range past it', (db) => db.from('sessions').select('id', { count: 'exact' }).order('id').range(500, 3000));
read('page limit', 'exact count, no rows asked', (db) => db.from('sessions').select('*', { count: 'exact', head: true }));
read('page limit', 'count of a filtered read', (db) => db.from('sessions').select('id', { count: 'exact', head: true }).eq('psychologist_id', uuid('psychologists', 0)));
read('page limit', 'more than 1,000 embedded rows, no order', (db) => db.from('psychologists').select('id, sessions!sessions_psychologist_id_fkey(id)').eq('id', uuid('psychologists', 0)).single());
read('page limit', 'more than 1,000 embedded rows, ordered', (db) => db.from('psychologists').select('id, sessions!sessions_psychologist_id_fkey(id)').eq('id', uuid('psychologists', 0)).order('id', { referencedTable: 'sessions' }).single());
read('page limit', 'how many embedded rows', (db) => db.from('psychologists').select('id, sessions!sessions_psychologist_id_fkey(count)').eq('id', uuid('psychologists', 0)).single());
read('page limit', 'more than 1,000 embedded rows, ordered and limited', (db) => db.from('psychologists').select('id, sessions!sessions_psychologist_id_fkey(id, scheduled_date)').eq('id', uuid('psychologists', 0)).order('scheduled_date', { referencedTable: 'sessions', ascending: false }).limit(1100, { referencedTable: 'sessions' }));
read('page limit', 'a function that returns more than 1,000 rows', (db) => db.rpc('mkt_event_counts', { p_from: '2021-01-01', p_to: '2021-12-31', p_env: 'production', p_dims: ['page_path', 'hour'], p_limit: 5000 }));
read('page limit', 'a function result with a range past 1,000', (db) => db.rpc('mkt_event_counts', { p_from: '2021-01-01', p_to: '2021-12-31', p_env: 'production', p_dims: ['page_path', 'event_name', 'hour'], p_limit: 5000 }, { count: 'exact' }).range(0, 1999));
write('page limit', 'an update that returns more than 1,000 rows', (db) => db.from('payments').update({ provider: 'made-up' }).gte('created_at', '2021-01-01').lt('created_at', '2022-01-01').select('id'));
write('page limit', 'an insert that returns more than 1,000 rows', (db) => db.from('redirects').insert(Array.from({ length: 1100 }, (_, i) => row('redirects', 9000 + i))).select('id'));
read('page limit', 'a page past the end, with a count', (db) => db.from('sessions').select('id', { count: 'exact' }).order('id').range(50000, 50049));
read('page limit', 'a page past the end, no count', (db) => db.from('sessions').select('id').order('id').range(50000, 50049));
read('page limit', 'a page past the end of no rows', (db) => db.from('sessions').select('id', { count: 'exact' }).eq('id', missing).range(0, 19));

// Long lists of ids: the address gets long, and each server has its own limit.
for (const n of [100, 150, 200, 300, 400, 500, 1000]) read('long id lists', `${n} ids in one filter`, (db) => db.from('sessions').select('id').in('id', Array.from({ length: n }, (_, i) => S(i))).order('id'));

write('long id lists', 'an update with 400 ids', (db) => db.from('sessions').update({ price: 1 }).in('id', Array.from({ length: 400 }, (_, i) => S(9000 + i))).select('id'));
write('long id lists', 'an update with 500 ids', (db) => db.from('sessions').update({ price: 1 }).in('id', Array.from({ length: 500 }, (_, i) => S(9000 + i))));
write('long id lists', 'a delete with 500 ids', (db) => db.from('sessions').delete().in('id', Array.from({ length: 500 }, (_, i) => S(9000 + i))));

// Error codes koott-b looks at, and others a query can give ------------------------------------
read('errors', 'single with no row (PGRST116)', (db) => db.from('clients').select('id').eq('id', missing).single());
read('errors', 'single with many rows (PGRST116)', (db) => db.from('clients').select('id').limit(3).single());
read('errors', 'maybeSingle with no row', (db) => db.from('clients').select('id').eq('id', missing).maybeSingle());
read('errors', 'maybeSingle with many rows', (db) => db.from('clients').select('id').limit(3).maybeSingle());
read('errors', 'not a uuid (22P02)', (db) => db.from('clients').select('id').eq('id', 'not-a-uuid'));
read('errors', 'undefined as an id (22P02)', (db) => db.from('clients').select('id').eq('id', undefined));
read('errors', 'null as an id', (db) => db.from('clients').select('id').eq('id', null));
read('errors', 'not a number (22P02)', (db) => db.from('sessions').select('id').eq('session_count', 'many'));
read('errors', 'not a date (22007)', (db) => db.from('sessions').select('id').eq('scheduled_date', 'tomorrowish'));
read('errors', 'no such day (22008)', (db) => db.from('sessions').select('id').eq('scheduled_date', '2021-02-30'));
read('errors', 'number too large (22003)', (db) => db.from('sessions').select('id').eq('session_count', 99999999999));
read('errors', 'column not there, in a select (42703)', (db) => db.from('sessions').select('id, not_a_column'));
read('errors', 'column not there, in a filter (42703)', (db) => db.from('sessions').select('id').eq('not_a_column', 1));
read('errors', 'column not there, in an order (42703)', (db) => db.from('sessions').select('id').order('not_a_column'));
read('errors', 'column not there, in an or (42703)', (db) => db.from('sessions').select('id').or('not_a_column.eq.1,status.eq.booked'));
read('errors', 'column not there, embedded (42703)', (db) => db.from('sessions').select('id, clients(not_a_column)').limit(1));
write('errors', 'column not there, in an insert (PGRST204)', (db) => db.from('clients').insert({ not_a_column: 1 }));
write('errors', 'column not there, in an update (PGRST204)', (db) => db.from('clients').update({ not_a_column: 1 }).eq('id', missing));
read('errors', 'table not there (PGRST205)', (db) => db.from('not_a_table').select('*'));
read('errors', 'table not there, near a real name (PGRST205)', (db) => db.from('income').select('*'));
write('errors', 'table not there, insert (PGRST205)', (db) => db.from('not_a_table').insert({ a: 1 }));
read('errors', 'function not there (PGRST202)', (db) => db.rpc('not_a_function', { a: 1 }));
read('errors', 'function with a wrong argument (PGRST202)', (db) => db.rpc('mkt_sales', { p_from: '2021-01-01', p_too: '2021-01-02' }));
read('errors', 'function that raises (P0001)', (db) => db.rpc('mkt_event_counts', { p_from: '2021-01-01', p_to: '2021-02-01', p_env: 'production', p_dims: ['city; drop'] }));
read('errors', 'trigger function called directly', (db) => db.rpc('set_updated_at'));
read('errors', 'no link between two tables (PGRST200)', (db) => db.from('sessions').select('id, plans(id)').limit(1));
read('errors', 'two links between two tables (PGRST201)', (db) => db.from('sessions').select('id, psychologists(id)').limit(1));
read('errors', 'a select that cannot be read (PGRST100)', (db) => db.from('sessions').select('id, clients(id').limit(1));
read('errors', 'an or that cannot be read (PGRST100)', (db) => db.from('sessions').select('id').or('status.eq.booked,,'));
read('errors', 'comparing text with a list (operator, 42883)', (db) => db.from('sessions').select('id').contains('status', ['x']));
write('errors', 'a repeated unique value (23505)', (db) => db.from('users').insert({ email: row('users', 5).email }));
write('errors', 'a repeated unique value in an update (23505)', (db) => db.from('users').update({ email: row('users', 5).email }).eq('id', uuid('users', 6)));
write('errors', 'a second session in a slot (23505)', (db) => { const s = row('sessions', 1); return db.from('sessions').insert([{ psychologist_id: s.psychologist_id, scheduled_date: '2020-01-01', scheduled_time: '10:00', status: 'booked' }, { psychologist_id: s.psychologist_id, scheduled_date: '2020-01-01', scheduled_time: '10:00:00', status: 'rescheduled' }]); });
write('errors', 'a link to no row (23503)', (db) => db.from('sessions').insert({ client_id: missing }));
write('errors', 'removing a row others need (23503)', (db) => db.from('plans').delete().eq('id', row('payments', 0).plan_id || row('payments', 1).plan_id));
write('errors', 'a value the rules refuse (23514)', (db) => db.from('leads').insert({ source: 'event', stage: 'not-a-stage' }));
write('errors', 'a required value left out (23502)', (db) => db.from('blogs').insert({ slug: 'no-title' }));
write('errors', 'no such unique rule in an upsert (42P10)', (db) => db.from('leads').upsert({ source: 'event' }, { onConflict: 'name' }));
write('errors', 'one row twice in an upsert (21000)', (db) => db.from('newsletter_subscribers').upsert([{ email: 'twice@example.invalid' }, { email: 'twice@example.invalid' }], { onConflict: 'email' }));
write('errors', 'text into a number (22P02)', (db) => db.from('sessions').update({ price: 'free' }).eq('id', S(1)));
write('errors', 'a number too large (22003)', (db) => db.from('sessions').update({ price: 1e9 }).eq('id', S(1)));
write('errors', 'setting an id the database gives (428C9)', (db) => db.from('task_events').insert({ id: 1, task_id: uuid('tasks', 1), actor_type: 'user', action: 'x' }));
write('errors', 'an empty insert', (db) => db.from('users').insert([]));
write('errors', 'an empty update', (db) => db.from('users').update({}).eq('id', uuid('users', 3)).select('id'));
write('errors', 'an update that matches nothing, single (PGRST116)', (db) => db.from('users').update({ role: 'client' }).eq('id', missing).select().single());
write('errors', 'an update that matches nothing', (db) => db.from('users').update({ role: 'client' }).eq('id', missing).select());
write('errors', 'a delete that matches nothing', (db) => db.from('users').delete().eq('id', missing).select());
// Supabase's database refuses these. On a database with its own address koott-b does it itself
// (utils/unfilteredWrite.js), so both sides answer from there: sql.js asks Supabase's own database.
add('last', 'an update with no filter', (db) => db.from('internal_webhooks').update({ url: 'https://example.invalid/none' }), { write: true, last: true });
add('last', 'a delete with no filter', (db) => db.from('internal_webhooks').delete(), { write: true, last: true });

// Numbers -------------------------------------------------------------------------------------
write('numbers', 'amounts are rounded the same', (db) => db.from('income_entries').insert([0.005, 0.015, 1.005, 2.675, -0.005, 1e7, 99999999.99, -1500.5, 0].map((amount, i) => ({ id: uuid('income_entries', 500 + i), date: '2021-01-01', amount }))).select('id, amount').order('id'));
write('numbers', 'amounts sent as text', (db) => db.from('income_entries').insert(['10', '10.0', '1e2', ' 7.5 ', '+3'].map((amount, i) => ({ id: uuid('income_entries', 520 + i), date: '2021-01-01', amount }))).select('id, amount').order('id'));
write('numbers', 'NaN sent as text', (db) => db.from('income_entries').insert({ id: uuid('income_entries', 530), date: '2021-01-01', amount: 'NaN' }).select('id, amount'));
read('numbers', 'amount filters', (db) => db.from('sessions').select('id, price').gt('price', 999.98).lte('price', 1500).order('price').order('id').limit(50));
read('numbers', 'order by amount', (db) => db.from('payments').select('id, amount').order('amount', { ascending: false }).order('id').limit(200));
write('numbers', 'numbers inside JSON', (db) => db.from('app_settings').insert({ key: 'numbers', value: JSON.parse('{"big": 12345678901234567890, "one": 1.0, "exp": 1e3, "small": 1e-7, "neg": -0, "z": 1, "a": 2, "aa": 3, "B": 4}') }).select('key, value').single());

// Dates and times -------------------------------------------------------------------------------
const TIMES = ['2021-06-01T10:00:00Z', '2021-06-01T10:00:00+05:30', '2021-06-01T10:00:00.1234567Z', '2021-06-01T10:00:00', '2021-06-01', '2021-06-01 10:00', 'June 1, 2021', '20210601T100000Z', '1969-12-31T23:59:59.999Z'];
write('dates', 'instants in several forms, as stored', (db) => db.from('income_entries').insert(TIMES.map((created_at, i) => ({ id: uuid('income_entries', 540 + i), date: '2021-01-01', created_at }))).select('id, created_at').order('id'));
for (const v of ['01/02/2021', '13/01/2021', '1-2-2021', '2021-1-5', 'epoch', 'infinity', '2021-06-01T23:30:00-08:00']) write('dates', `a day written as ${v}`, (db) => db.from('income_entries').insert({ date: v, notes: `day ${v}` }).select('date'));
for (const v of ['9:00', '09:00 AM', '9:05 PM', '24:00', '25:00', '10:00:00.5', '10:00+05:30', '10']) write('dates', `a time written as ${v}`, (db) => db.from('slot_locks').insert({ scheduled_date: '2020-03-01', scheduled_time: v }).select('scheduled_time'));
read('dates', 'an instant filter with no zone uses the session time zone', (db) => db.from('clients').select('id').gte('created_at', '2021-02-01').lt('created_at', '2021-02-02T00:00:00').order('id'));
read('dates', 'an instant filter in Indian time', (db) => db.from('clients').select('id').gte('created_at', '2021-02-01T00:00:00+05:30').lte('created_at', '2021-02-01T23:59:59.999+05:30').order('id'));
read('dates', 'a time filter', (db) => db.from('sessions').select('id, scheduled_time').eq('scheduled_time', '9:00').order('id').limit(20));
read('dates', 'an instant cast to a day', (db) => db.from('clients').select('id, day:created_at::date').order('id').limit(30));
read('dates', 'an instant cast to text', (db) => db.from('clients').select('id, text:created_at::text').order('id').limit(30));

// Text: sorting, case and search -----------------------------------------------------------------
for (const [table, name] of [['psychologists', 'first_name'], ['psychologists', 'last_name'], ['clients', 'first_name'], ['clients', 'last_name'], ['users', 'email'], ['blogs', 'slug'], ['blogs', 'title'], ['tag_options', 'label'], ['plans', 'name'], ['teams', 'name'], ['page_meta', 'path'], ['expense_categories', 'name']]) {
  for (const ascending of [true, false]) read('text order', `${table}.${name} ${ascending ? 'A to Z' : 'Z to A'}`, (db) => db.from(table).select(`${pk[table][0]}, ${name}`).order(name, { ascending }).order(pk[table][0]).limit(300));
}
read('text order', 'the first page by name', (db) => db.from('clients').select('id, first_name, last_name').order('first_name').order('last_name').order('id').range(0, 49));
for (const v of ['a', 'M', 'm', 'Z', 'അ', 'É', '_']) read('text order', `names from ${v}`, (db) => db.from('psychologists').select('id, first_name').gte('first_name', v).order('id'));
for (const v of [...new Set(FIRST.slice(0, 30)), 'É%', '%é%', '%മ%', 'a_ha', '%\\_%', '%50\\%%', 'ASH*', '%i%', '%İ%', '%SS%', '%ß%']) read('text search', `ilike ${v}`, (db) => db.from('psychologists').select('id, first_name').ilike('first_name', v).order('id'));
for (const v of ['%calm%', '%CAFÉ%', '%café%', '%back\\\\slash%', '%, and (%', '%"quoted"%', '%under\\_%', '%50\\%%', '%\\_%', '%മനസ്സ്%', '%line%break%']) read('text search', `ilike on longer text ${v}`, (db) => db.from('blogs').select('id, title').ilike('title', v).order('id'));
for (const v of ['"quoted"', 'comma, and (brackets)', '50% calmer', 'back\\slash', "D'Souza"]) {
  const q = `"${v.replace(/([\\"])/g, '\\$1')}"`;
  if (v === "D'Souza") { read('text search', 'or with an apostrophe', (db) => db.from('psychologists').select('id, first_name').or(`first_name.eq.${q},last_name.eq.${q}`).order('id')); read('text search', 'in with an apostrophe', (db) => db.from('psychologists').select('id, first_name').in('first_name', [v, 'x']).order('id')); continue; }
  read('text search', `or with quoted ${v}`, (db) => db.from('blogs').select('id, title').or(`title.eq.${q},author_name.eq.${q}`).order('id'));
  read('text search', `in with ${v}`, (db) => db.from('blogs').select('id, title').in('title', [v, 'x']).order('id'));
}
read('text search', 'like is case sensitive', (db) => db.from('users').select('id').like('email', 'person.%').order('id').limit(100));
write('text search', 'coupon codes differ only in case (23505)', (db) => db.from('coupons').insert([{ code: 'Same10', discount_value: 1 }, { code: 'SAME10', discount_value: 1 }]));
write('text search', 'coupon codes differ only in case, accented (23505)', (db) => db.from('coupons').insert([{ code: 'CAFÉ', discount_value: 1 }, { code: 'café', discount_value: 1 }]));
write('text search', 'coupon codes with a Turkish i', (db) => db.from('coupons').insert([{ code: 'İX', discount_value: 1 }, { code: 'ix', discount_value: 1 }]).select('code'));
write('text search', 'group names differ only in case (23505)', (db) => db.from('therapist_groups').insert([{ name: 'ÉCOLE' }, { name: 'école' }]));
write('text search', 'the same letters stored two ways are two values', (db) => db.from('income_sources').insert([{ name: 'Caf\u00e9 two' }, { name: 'Cafe\u0301 two' }]).select('name'));
write('text search', 'a slug the pattern refuses (23514)', (db) => db.from('plans').insert({ slug: 'Café', name: 'x', kind: 'package' }));
write('text search', 'a zero byte in text (22P05)', (db) => db.from('income_sources').insert({ name: 'a\u0000b' }));

// Empty values --------------------------------------------------------------------------------
for (const [table, name] of [['sessions', 'completion_date'], ['blogs', 'published_at'], ['psychologists', 'display_order'], ['clients', 'email']]) {
  for (const opts of [{ ascending: true }, { ascending: false }, { ascending: true, nullsFirst: true }, { ascending: false, nullsFirst: false }]) read('empty values', `${table}.${name} ${JSON.stringify(opts)}`, (db) => db.from(table).select(`id, ${name}`).order(name, opts).order('id').limit(1000));
}
read('empty values', 'neq leaves empty values out', (db) => db.from('clients').select('id', { count: 'exact', head: true }).neq('email', 'nobody'));
read('empty values', 'not in leaves empty values out', (db) => db.from('sessions').select('id', { count: 'exact', head: true }).not('no_show_by', 'in', '(client)'));

read('empty values', 'in an empty list', (db) => db.from('clients').select('id').in('id', []));

// JSON and lists --------------------------------------------------------------------------------
read('JSON and lists', 'key order and nesting', (db) => db.from('leads').select('id, meta').order('id'));
read('JSON and lists', 'a value inside JSON', (db) => db.from('leads').select('id, campaign:meta->>campaign, deep:meta->apple->c').order('id'));
read('JSON and lists', 'filter on a value inside JSON', (db) => db.from('leads').select('id').eq('meta->>campaign', 'c-1').order('id'));
read('JSON and lists', 'order by a value inside JSON', (db) => db.from('leads').select('id').order('meta->>name').order('id'));
read('JSON and lists', 'JSON contains', (db) => db.from('leads').select('id').contains('meta', { campaign: 'c-1' }).order('id'));
read('JSON and lists', 'list contains', (db) => db.from('psychologists').select('id, languages').contains('languages', ['Malayalam']).order('id'));
read('JSON and lists', 'list contains text with a comma', (db) => db.from('psychologists').select('id, languages').contains('languages', ['comma, inside']).order('id'));
read('JSON and lists', 'lists overlap', (db) => db.from('psychologists').select('id, languages').overlaps('languages', ['English', 'മലയാളം']).order('id'));

// Embeds ----------------------------------------------------------------------------------------
read('embeds', 'an inner join narrows the rows', (db) => db.from('sessions').select('id, clients!inner(id, first_name)', { count: 'exact' }).eq('clients.first_name', 'Asha').order('id').limit(50));
read('embeds', 'a filter on an outer embed keeps the rows', (db) => db.from('sessions').select('id, clients(id, first_name)').eq('clients.first_name', 'Asha').order('id').limit(50));
read('embeds', 'order by an embedded column', (db) => db.from('sessions').select('id, clients(first_name)').order('clients(first_name)').order('id').limit(100));
read('embeds', 'nested twice', (db) => db.from('sessions').select('id, client:clients(id, user:users(email)), psychologist:psychologists!sessions_psychologist_id_fkey(first_name)').order('id').limit(50));

// Defaults, triggers and ids: every table takes the least row it allows, and is changed and removed.
for (const table of TABLES) {
  const key = pk[table]; const at = table === 'google_oauth_tokens' ? 0 : ['users', 'analytics_events'].includes(table) ? 1990 : 700;
  if (table !== 'google_oauth_tokens') write('every table', `${table}: insert with defaults`, (db) => db.from(table).insert(seed.leastRow(table, at)).select('*'));
  const plain = seed.cols[table].find((c) => c.type === 'text' && !key.includes(c.name) && !seed.allowed[`${table}.${c.name}`] && !seed.inUnique(table, c.name) && !seed.fks[table][c.name] && !/slug|initials|key/.test(c.name));
  const touch = plain ? { [plain.name]: 'changed' } : null;
  const mine = (q, r) => key.reduce((x, k) => x.eq(k, r[k]), q);
  if (touch && !col(table, key[0]).identity) write('every table', `${table}: update`, (db) => mine(db.from(table).update(touch), row(table, 1)).select('*'));
}

// Functions ---------------------------------------------------------------------------------------
const SPAN = { p_from: '2021-01-01', p_to: '2021-12-31' };
for (const p_group of ['total', 'day', 'psychologist', 'source', 'not-a-group']) { read('functions', `mkt_sales by ${p_group}`, (db) => db.rpc('mkt_sales', { ...SPAN, p_group })); read('functions', `mkt_bookings by ${p_group}`, (db) => db.rpc('mkt_bookings', { ...SPAN, p_group })); }
for (const p_dims of [['day'], ['hour'], ['dow'], ['event_name'], ['channel', 'utm_source'], ['device_class', 'region'], ['psychologist_id'], ['element'], ['landing_group', 'landing_topic'], ['page_group', 'page_topic']]) for (const p_model of ['last', 'first']) read('functions', `mkt_event_counts by ${p_dims} (${p_model})`, (db) => db.rpc('mkt_event_counts', { ...SPAN, p_env: 'production', p_dims, p_model }));
for (const p_model of ['last', 'first', 'last_non_direct', 'last_non_direct_facebook', 'last_non_direct_google']) read('functions', `mkt_source_stats ${p_model}`, (db) => db.rpc('mkt_source_stats', { ...SPAN, p_env: 'production', p_model }));
read('functions', 'mkt_visitor_split, some seen before', (db) => db.rpc('mkt_visitor_split', { ...SPAN, p_from: '2021-04-01', p_env: 'production' }));
for (const p_grain of ['day', 'week', 'month']) read('functions', `mkt_period_stats by ${p_grain}`, (db) => db.rpc('mkt_period_stats', { ...SPAN, p_env: 'production', p_grain }));
read('functions', 'mkt_path_stats, by path', (db) => db.rpc('mkt_path_stats', { ...SPAN, p_env: 'production', p_prefix: '' }).order('page_path'));
read('functions', 'mkt_event_counts by target', (db) => db.rpc('mkt_event_counts', { ...SPAN, p_env: 'production', p_dims: ['target'] }));
read('functions', 'mkt_path_visitors', (db) => db.rpc('mkt_path_visitors', { ...SPAN, p_env: 'production', p_paths: ['/', '/blog/one'] }));
read('functions', 'mkt_vitals', (db) => db.rpc('mkt_vitals', { ...SPAN, p_env: 'production' }));
read('functions', 'mkt_sessions, second page', (db) => db.rpc('mkt_sessions', { ...SPAN, p_env: 'production', p_limit: 20, p_offset: 20 }));
read('functions', 'slot_events_tracking_since', (db) => db.rpc('slot_events_tracking_since'));
write('functions', 'redeem_coupon: allowed', (db) => db.rpc('redeem_coupon', { p_coupon_id: uuid('coupons', 1), p_client_id: uuid('clients', 1), p_original_amount: 1500.5, p_discount_amount: 100.255, p_final_amount: 1400.25 }));
write('functions', 'redeem_coupon: no such coupon', (db) => db.rpc('redeem_coupon', { p_coupon_id: missing, p_client_id: null, p_original_amount: 1, p_discount_amount: 1, p_final_amount: 0 }));
write('functions', 'release_coupon_redemption: a real one', (db) => db.rpc('release_coupon_redemption', { p_redemption_id: uuid('coupon_redemptions', 2) }));
write('functions', 'release_coupon_redemption: none', (db) => db.rpc('release_coupon_redemption', { p_redemption_id: missing }));
write('functions', 'analytics_claim_outbox takes rows once', async (db) => { await db.rpc('analytics_claim_outbox', { batch: 5 }); return db.rpc('analytics_claim_outbox', { batch: 5 }); });

// Unknown to koott-b's own code but true of the database: a paid payment queues an event.
write('triggers', 'a payment that turns paid queues an event', async (db) => { await db.from('payments').update({ status: 'pending' }).eq('id', uuid('payments', 20)); await db.from('payments').update({ status: 'success' }).eq('id', uuid('payments', 20)); return db.from('analytics_outbox').select('event_name, provider, status, attempt_count, payload').order('id', { ascending: false }).limit(5); });
write('triggers', 'updated_at moves by itself', (db) => db.from('clients').update({ child_name: 'moved' }).eq('id', uuid('clients', 30)).select('id, child_name, created_at, updated_at').single());

module.exports = { resolve, cases, RESOLVE, PAIRS };
