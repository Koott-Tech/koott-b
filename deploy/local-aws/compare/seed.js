/**
 * Made-up rows for the comparison (story 1.2, criterion 3). The same input always gives the same
 * rows: ids, dates and text come from the row's number, never from the clock or a random source.
 * No real names, emails or phone numbers.
 */
const schema = require('./schema.json');

const T = schema.tables;
// The ledger, and a table koott-b may only read (0081): neither can be loaded through the API.
const NOT_LOADED = ['schema_migrations', 'old_system_handover'];
const TABLES = Object.keys(T).filter((n) => !NOT_LOADED.includes(n));
const cols = Object.fromEntries(TABLES.map((n) => [n, T[n].columns]));
const col = (table, name) => (cols[table] || []).find((c) => c.name === name);
const pk = Object.fromEntries(TABLES.map((n) => [n, T[n].constraints.find((k) => k.type === 'p').def.match(/\((.*)\)/)[1].split(', ')]));
const fks = Object.fromEntries(TABLES.map((n) => [n, Object.fromEntries(T[n].constraints.filter((k) => k.type === 'f').map((k) => { const m = k.def.match(/\((\w+)\) REFERENCES (\w+)\((\w+)\)/); return [m[1], { table: m[2], column: m[3] }]; }))]));
const allowed = {}; // table.column -> values its CHECK allows
for (const n of TABLES) for (const k of T[n].constraints) {
  const m = k.type === 'c' && k.def.match(/\((\w+) = ANY \(ARRAY\[(.*?)\]\)/);
  if (m) allowed[`${n}.${m[1]}`] = [...m[2].matchAll(/'([^']*)'::text/g)].map((x) => x[1]);
}

/** Tables with more than 1,000 rows, so the page limit is met. The rest get SMALL rows. */
const BIG = { users: 1400, clients: 1100, sessions: 1450, payments: 1150, availability: 1050, analytics_events: 1100 };
const SMALL = 30;
const LIMITS = { google_oauth_tokens: 2, psychologists: 72 }; // every made-up first name, with and without gaps
/** One therapist (number 0) owns sessions 100 to 1249: an embedded list longer than a page. */
const ownsMany = (i) => i >= 100 && i < 1250;

/** c0deTTTT-0000-4000-8000-NNNNNNNNNNNN: table and row number. */
const uuid = (table, i) => `c0de${(TABLES.indexOf(table) + 1).toString(16).padStart(4, '0')}-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
const OURS = /^c0de[0-9a-f]{4}-0000-4000-8000-/;
const p2 = (n) => String(n).padStart(2, '0');
const DAY = 86400000; const BASE = Date.UTC(2021, 0, 1);
const day = (i) => new Date(BASE + i * DAY).toISOString().slice(0, 10);
/** Different for each row, with 0 to 6 decimals, as the database prints them. */
const stamp = (i, j = 0) => {
  const d = new Date(BASE + i * 7 * 3600000 + j * 61000 + i * 1000).toISOString().slice(0, 19);
  return `${d}${['', '.5', '.123', '.120000', '.123456', '.000001'][i % 6]}+00:00`;
};
const FIRST = ['Asha', 'asha', 'ASHA', 'Élodie', 'Elodie', 'elodie', 'Zoë', 'Zoe', 'zoe', 'അനു', 'ആശ', 'മീര', 'Ñandu', 'Nandu', 'Øyvind', 'Oyvind', "D'Souza", 'DSouza', 'De Souza', 'de souza', 'de-souza', 'Mary Ann', 'Mary-Ann', 'Maryann', '_under', '10 Ten', '9 Nine', 'Ünal', 'Unal', 'İpek', 'ipek', 'ßeta', 'सीता', '李', ' leading', 'आशा'];
const LAST = ['Tester', 'tester', 'Sample', 'Example', 'Démo', 'demo', 'പരീക്ഷ', "O'Test", 'Test-Case', 'Test Case', ''];
const WORDS = ['Quiet mind', 'quiet Mind', 'Sleep & rest', '50% calmer', 'under_score', 'back\\slash', 'comma, and (brackets)', '"quoted"', 'മനസ്സ്', 'Café visit', 'cafe visit', 'line\nbreak'];
const EVENTS = ['page_view', 'page_view', 'ui_click', 'counsellor_list_view', 'counsellor_profile_view', 'booking_started', 'slot_selected', 'checkout_started', 'booking_completed', 'web_vital', 'page_engaged', 'contact_clicked'];
const NUMS = [0, 1500, 0.1, 999.99, 2500.5, 12345678.9, 600, 1000, 0.01, 99999999.99];

/** Words koott-b filters a text column by; filled by auto.js so status columns hold real states. */
const pools = {};

function byName(table, c, i) { // columns whose text has a form
  const n = c.name;
  if (/email/.test(n) && !/error|sent|verified/.test(n)) return i % 7 === 3 ? `Person.${table}.${i}@Example.invalid` : `person.${table}.${i}@example.invalid`;
  if (/^phone|phone_number|^whatsapp$|_phone$/.test(n)) return `+9190${String(TABLES.indexOf(table)).padStart(2, '0')}${String(i).padStart(6, '0')}`;
  if (n === 'first_name') return FIRST[i % FIRST.length];
  if (n === 'last_name') return LAST[(i * 3) % LAST.length];
  if (/slug$/.test(n)) return `row-${table.replace(/_/g, '-')}-${i}`;
  if (/_url$|^url$|link$/.test(n)) return `https://example.invalid/${table}/${i}?a=1&b=2`;
  if (/path$/.test(n)) return `/made-up/${table}/${n}/${i}`;
  if (/time_zone/.test(n)) return ['Asia/Kolkata', 'Europe/London', 'Asia/Dubai'][i % 3];
  if (/currency/.test(n)) return 'INR';
  return null;
}
function json(table, c, i) {
  const n = c.name;
  if (table === 'analytics_events') return { metric: ['LCP', 'cls', 'INP'][Math.floor(i / 36) % 3], value: String(i), rating: ['good', 'poor', 'needs-improvement'][Math.floor(i / 12) % 3], seconds: String(i % 90), element: WORDS[i % 12] };
  if (n === 'time_slots') return ['09:00', '10:30', i % 2 ? '18:15' : '9:05 AM'];
  if (n === 'qualifications') return { roles: ['Clinical Psychologist'], degrees: ['MPhil'], registration: null };
  if (n === 'demo_reviews') return [{ rating: 5, quote: WORDS[i % 12] }];
  if (n === 'booking_for') return { zeta: 1, name: FIRST[i % FIRST.length], a: [3, 1, 2] };
  if (/^'\[\]'/.test(c.default || '')) return [{ b: 1, a: i }, 'text', null, 1.5];
  // Keys out of order, a repeated scale, a number past JavaScript's range left as text.
  return { zebra: i, apple: { d: null, c: [1, 2.5, -0.001] }, B: 'മലയാളം', aa: 1e3, campaign: `c-${i % 5}`, name: WORDS[i % 12], page_path: '/' };
}
const REQ = (c) => c.notNull;

/** The value of one column in row number i. */
function value(table, c, i, colIndex) {
  const key = `${table}.${c.name}`; const n = c.name; const ty = c.type;
  const fk = fks[table][n];
  if (c.identity || c.generated) return undefined;
  if (fk) {
    if (['commission_history.session_id', 'refund_requests.session_id', 'client_packages.payment_id', 'booking_attribution.payment_id', 'event_registrations.user_id', 'admin_inbox_seen.user_id', 'clients.user_id'].includes(key)) return ref(fk, i);
    if (key === 'psychologist_recurring_blocks.psychologist_id') return ref(fk, Math.floor(i / 7));
    if (key === 'sessions.psychologist_id') return ref(fk, ownsMany(i) ? 0 : 1 + (i % 12));
    if (key === 'blog_post_categories.category_id') return ref(fk, (i + Math.floor(i / 20)) % 20);
    if (key === 'sessions.client_id') return ref(fk, i % 40);
    if (key === 'payments.session_id' || key === 'sessions.payment_id') return i % 3 === 2 ? null : ref(fk, i % 900);
    if (!REQ(c) && (i + colIndex) % 6 === 0) return null;
    return ref(fk, (i * (key.endsWith('category_id') ? 7 : 1)) % 20);
  }
  if (pk[table].length === 1 && pk[table][0] === n) { if (ty === 'uuid') return uuid(table, i); if (key === 'google_oauth_tokens.account') return ['meet', 'calendar'][i]; if (key === 'finance_targets.month') return month(i); if (ty === 'text') return byName(table, c, i) || `key-${table}-${String(i).padStart(5, '0')}`; }
  switch (key) {
    case 'monthly_finance_dashboard.year': return 2000 + Math.floor(i / 12);
    case 'monthly_finance_dashboard.month': return 1 + (i % 12);
    case 'psychologist_recurring_blocks.day_of_week': return i % 7;
    case 'tds_deposits.period_month': return month(i);
    case 'fixed_assets.expense_id': case 'staff_profiles.person_id': case 'training_progress.person_id': case 'team_members.person_id': return uuid('users', i);
    case 'internal_webhooks.url': return `http://127.0.0.1:9/made-up/${i}`; // pg_net really calls it
    case 'fixed_assets.salvage_value': return 0;
    case 'fixed_assets.cost': case 'finance_targets.amount': case 'tds_deposits.amount': return 1000 + i;
    case 'payments.tax_rate': case 'plans.tax_rate': return i % 2 ? 18 : null;
    case 'curated_reviews.initials': return ['A. K.', 'AK', 'Z', 'B.'][i % 4];
    case 'curated_reviews.rating': return 1 + (i % 5);
    case 'psychologists.therapy_kinds': return ['individual', 'couple', 'sexual', 'child'].slice(0, i % 5);
    case 'psychologists.card_tags': return ['One', 'two', 'തീൻ'].slice(0, i % 4);
    case 'redirects.to_path': return `/made-up/to/${i}`;
    case 'coupons.code': return `CODE${i}`;
    case 'analytics_events.event_name': return EVENTS[i % EVENTS.length];
    case 'analytics_identities.anonymous_id': return uuid('visitor_attribution', i);
    case 'analytics_events.session_id': return uuid('user_sessions', i % 110);
    case 'analytics_events.anonymous_id': return uuid('visitor_attribution', i % 70);
    case 'analytics_events.is_bot': return i % 10 === 9;
    case 'analytics_events.page_path': return i % 13 ? `/made-up/${i}` : '/blog/one';
    case 'analytics_events.environment': return Math.floor(i / EVENTS.length) % 4 ? 'production' : 'development'; // every event name in both
    case 'availability.date': return day(i);
    case 'sessions.scheduled_date': return day(i);
    case 'sessions.scheduled_time': return `${p2(9 + (i % 9))}:${i % 2 ? '30' : '00'}:00`;
    case 'psychologists.is_active': return i % 5 !== 4;
    case 'price_suggestions.decided_at': case 'profile_changes.decided_at': return value(table, col(table, 'status'), i, 0) === 'open' ? null : stamp(i, colIndex); // a CHECK
    default:
  }
  if (allowed[key]) return !REQ(c) && i % 7 === 6 ? null : allowed[key][i % allowed[key].length];
  // Rows with missing values, spread so no row is all empty.
  const plainText = ty === 'text' && !byName(table, c, i);
  if (!REQ(c) && !(pools[key]) && (i * 7 + colIndex) % 5 === 0 && n !== 'created_at') return null;
  if (ty === 'uuid') return /client/.test(n) ? uuid('clients', i % 20) : /psychologist|doctor/.test(n) ? uuid('psychologists', i % 12) : uuid('users', i % 20);
  if (ty === 'text') {
    if (pools[key]) return !REQ(c) && i % 9 === 8 ? null : pools[key][i % pools[key].length];
    if (!plainText) return byName(table, c, i);
    if (inUnique(table, n) || /number|token|hash|_ref$|_key$|_id$|^event_name$/.test(n)) return `${n}-${String(i).padStart(5, '0')}`;
    return `${WORDS[i % WORDS.length]} ${Math.floor(i / 12) || ''}`.trimEnd();
  }
  if (/^timestamp/.test(ty)) return stamp(i, colIndex);
  if (ty === 'date') return day(i + colIndex);
  if (/^time /.test(ty)) return `${p2(i % 24)}:${p2((i * 7) % 60)}:${i % 4 ? '00' : '59.5'}`;
  if (ty === 'boolean') return (i + colIndex) % 3 !== 0;
  if (ty === 'integer') return /months|days|count|sessions|minutes|priority/.test(n) ? 1 + (i % 12) : i % 50;
  if (ty === 'bigint') return [9007199254740991, 0, i, 1700000000000][i % 4];
  const num = ty.match(/^numeric\((\d+),2\)/);
  if (num) return num[1] === '5' ? [0, 2.5, 10, 18, 99.99][i % 5] : NUMS[(i + colIndex) % NUMS.length];
  if (ty === 'jsonb') return json(table, c, i);
  if (ty === 'text[]') return [[], ['English', 'Malayalam'], ['comma, inside', 'quote " inside'], ['മലയാളം']][i % 4];
  if (ty === 'inet') return '203.0.113.7';
  if (/^character/.test(ty)) return 'INR';
  throw new Error(`No made-up value for ${key} (${ty}): add one to seed.js`);
}
const month = (i) => `${2010 + Math.floor(i / 12)}-${p2(1 + (i % 12))}-01`;
const inUnique = (table, name) => (T[table].unique || []).some((d) => !/_pkey /.test(d) && new RegExp(`\\(.*\\b${name}\\b.*\\)`).test(d.split(' USING ')[1]));
function ref(fk, i) { const c = col(fk.table, fk.column); return value(fk.table, c, i, 0); }

/** Row number i of a table. `set` overrides columns (used to match a query's fixed filters). */
function row(table, i, set = {}) {
  const out = {};
  cols[table].forEach((c, j) => { const v = value(table, c, i, j); if (v !== undefined) out[c.name] = v; });
  for (const [k, v] of Object.entries(set)) if (col(table, k) && !col(table, k).identity && v !== undefined) out[k] = v;
  return out;
}
/** A value for a column that row i leaves empty: from a row number no other row uses. */
function sure(table, name, i) {
  const from = fks[table][name] ? (k) => i + k : (k) => 50000 + i * 10 + k;
  for (let k = 1; k < 8; k += 1) { const v = row(table, from(k))[name]; if (v != null) return v; }
  return null;
}
/** Only what the table insists on: everything else is left to the database's defaults. */
function leastRow(table, i) {
  const full = row(table, i);
  return Object.fromEntries(cols[table].filter((c) => c.notNull && !c.default && !c.identity && full[c.name] !== undefined).map((c) => [c.name, full[c.name]]));
}

/** Parents before children. sessions and payments point at each other: see load() in compare.js. */
const LATE = { sessions: ['payment_id'] };
const order = (() => {
  const out = []; let left = [...TABLES];
  while (left.length) {
    const ok = left.filter((n) => Object.entries(fks[n]).every(([c, f]) => f.table === n || out.includes(f.table) || (LATE[n] || []).includes(c)));
    if (!ok.length) throw new Error(`Tables point at each other: ${left.join(', ')}`);
    out.push(...ok); left = left.filter((n) => !ok.includes(n));
  }
  return out;
})();
const size = (table) => LIMITS[table] ?? BIG[table] ?? SMALL;

module.exports = { TABLES, NOT_LOADED, BIG, cols, col, pk, fks, allowed, pools, row, sure, leastRow, uuid, OURS, order, LATE, size, day, stamp, FIRST, LAST, inUnique, schema };
