/**
 * The rows that point to a file (parallel AWS story 3.2, criterion 5): do their files exist?
 *
 * Every text and JSON column of schema public is searched for an address of a stored file, so a column nobody
 * thought of is not missed. ADDRESS_COLUMNS are those known to hold one: each has to be in the database. A
 * column with a bare file name says in which folder it lies. __tests__/fileCopyAddresses.test.js fails when a
 * migration adds a column that sounds like a file and stands in neither list here.
 */
const env = require('../../config/env');

/** table.column → what it holds: 'address', or the folder of a bare file name. */
const ADDRESS_COLUMNS = Object.freeze({
  'assessments.benefits_image_url': 'address', 'assessments.cover_image_url': 'address', 'assessments.hero_image_url': 'address', 'assessments.mobile_image_url': 'address',
  'assessments.og_image': 'address', 'assessments.right_image_url': 'address', 'assessments.content': 'address',
  'better_parenting.cover_image_url': 'address', 'better_parenting.content': 'address',
  'blog_authors.avatar_url': 'address', 'blog_categories.cover_image_url': 'address',
  'blogs.content': 'address', 'blogs.structured_content': 'address', 'blogs.content_images': 'address', 'blogs.featured_image_url': 'address',
  'careers.content': 'address',
  'counselling_services.benefits_image_url': 'address', 'counselling_services.cover_image_url': 'address', 'counselling_services.hero_image_url': 'address', 'counselling_services.left_image_url': 'address',
  'counselling_services.mobile_image_url': 'address', 'counselling_services.og_image': 'address', 'counselling_services.right_image_url': 'address', 'counselling_services.content': 'address',
  'event_pages.content': 'address',
  'expenses.receipt_url': 'address', 'messages.content': 'address', 'payments.receipt_url': 'address',
  'psychologists.cover_image_url': 'address', 'psychologists.intro_video_url': 'address', 'psychologists.intro_video_thumb': 'address', 'psychologists.profile_media': 'address', 'psychologists.profile_picture_url': 'address',
  'psychologists.profile_videos': 'address', 'psychologists.voice_intro_url': 'address',
  'receipts.file_path': 'receipts', 'receipts.file_url': 'address', 'receipts.receipt_url': 'address',
  'sessions.report': 'address', 'sessions.session_notes': 'address',
  'staff_documents.file_path': 'staff-documents',
  'users.profile_picture_url': 'address',
});
/** They sound like a file and are none. If one ever holds an address, the search finds it all the same. */
const NO_FILES = Object.freeze({
  'an address of a page, a form or a call': [
    'analytics_events.page_path', 'assessments.canonical_url', 'blog_authors.source_url', 'blog_categories.source_url', 'blogs.canonical_url', 'blogs.source_url', 'careers.application_url', 'careers.source_url',
    'counselling_services.canonical_url', 'event_pages.canonical_url', 'event_pages.source_url', 'event_registrations.session_join_url', 'internal_webhooks.url', 'job_applications.linkedin_url', 'job_applications.resume_url',
    'page_meta.path', 'psychologists.office_maps_url', 'redirects.from_path', 'redirects.to_path', 'security_logs.url', 'sessions.google_meet_join_url', 'sessions.google_meet_start_url', 'tasks.link_url',
    'training_lessons.resource_url', 'training_lessons.video_url',
  ],
  'a number, a name or a word': ['payments.receipt', 'receipts.receipt_details', 'receipts.receipt_number', 'receipts.receipt_number_long', 'receipts.short_receipt_number', 'staff_documents.file_name', 'job_applications.cover_note'],
  'videos elsewhere': ['assessments.videos', 'counselling_services.videos', 'counselling_services.videos_heading', 'counselling_services.videos_subheading'],
});
/** A log says what was once asked for, not where a file is. */
const LOGS = Object.freeze(['analytics_events', 'analytics_outbox', 'audit_logs', 'file_repairs', 'listing_changes', 'redirects', 'security_logs', 'user_interaction_logs']);

/** An address in SQL: koott-b's own, Supabase's, or the public media address; also as part of another address. */
const inSql = (media) => ['api[\\\\/]+(images|files)[\\\\/]', 'storage[\\\\/]+v1[\\\\/]', 'api%2F(images|files)%2F', ...(media ? [media.replace(/[^\w]/g, '.')] : [])].join('|');

/**
 * Every address in a text: [{ folder, names, address }]. A text does not say where a name with spaces ends, so
 * names are the possible ones, longest first; address is the likely one, as it is written, for a person.
 */
function addressesIn(value, media) {
  const text = String(value).replace(/\\\//g, '/');
  const plain = /%2Fapi%2F/i.test(text) ? `${text}\n${text.replace(/%2F/gi, '/')}` : text;
  const starts = ['/api/images/', '/api/files/', ...['object/public', 'object/sign', 'object/authenticated', 'render/image/public'].map((kind) => `/storage/v1/${kind}/`), ...(media ? [`${media}/`] : [])];
  const found = new Map();
  starts.forEach((start) => {
    for (let at = plain.indexOf(start); at >= 0; at = plain.indexOf(start, at + 1)) {
      const from = at + start.length;
      const line = plain.slice(from, from + 1500).split(/["'<>\n\r\t\\]/, 1)[0].split(/[?#]/, 1)[0];
      const slash = line.indexOf('/');
      if (slash > 0) {
        const folder = line.slice(0, slash);
        const rest = line.slice(slash + 1);
        const word = rest.split(/[\s&]/, 1)[0];
        const bare = word.replace(/[).,;:\]}!*]{1,5}$/, '');
        const ends = [...rest.matchAll(/\.\w{2,5}(?=$|[\s).,;:\]}!*&])/g)].map((m) => rest.slice(0, m.index + m[0].length));
        const names = [...new Set([rest, rest.trim(), ...ends.reverse(), word, bare].flatMap((n) => { try { return [decodeURIComponent(n), n]; } catch (_) { return [n]; } }))].filter(Boolean);
        if (/^[\w.-]+$/.test(folder) && names.length) found.set(`${folder}/${rest}`, { folder, names, address: ends.at(-1) || bare, whole: rest.trim() });
      }
    }
  });
  // Two in one text never share a name: a person accepts one, not both.
  const all = [...found.values()];
  const twice = (a) => all.filter((b) => b.folder === a.folder && b.address === a.address).length > 1;
  return all.map(({ whole, ...a }) => (twice({ ...a }) ? { ...a, address: whole } : a));
}

const COLUMNS_SQL = `
select c.relname::text as table, c.oid::regclass::text as name, array_agg(a.attname::text order by a.attnum) as columns,
  has_table_privilege(c.oid, 'select') as readable, row_security_active(c.oid) as limited,
  (select array_agg(quote_ident(k.attname) order by k.attnum) from pg_index i join pg_attribute k on k.attrelid = i.indrelid and k.attnum = any(i.indkey)
    where i.indrelid = c.oid and i.indisprimary) as key
from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relispartition
  and format_type(a.atttypid, null) ~ '^(text|character varying|character|json|jsonb|citext)(\\[\\])?$'
group by c.oid, c.relname order by c.relname`;

const quoted = (name) => `"${name.replace(/"/g, '""')}"`;

/** → { addresses: [{ table, id, column, folder, names }], faults: [{ what, table }], tables }. It only reads. */
async function readAddresses(client, media = env.MEDIA_URL?.trim().replace(/\/$/, '')) {
  const addresses = [];
  const faults = [];
  let tables = [];
  try {
    await client.query('begin transaction read only');
    // With a login that row security limits, Postgres now answers with an error and not with fewer rows.
    await client.query('set local row_security = off');
    await client.query("set local statement_timeout = '60s'");
    tables = (await client.query(COLUMNS_SQL)).rows.filter((t) => !LOGS.includes(t.table));
    const there = new Set(tables.flatMap((t) => t.columns.map((c) => `${t.table}.${c}`)));
    Object.keys(ADDRESS_COLUMNS).filter((c) => !there.has(c)).forEach((c) => faults.push({ what: `the column ${c} is not in this database, or this login may not see it`, table: c.split('.')[0] }));
    for (const t of tables) {
      if (!t.readable || t.limited) faults.push({ what: 'could not read: this login may not see every row', table: t.table });
      else {
        const pattern = inSql(media);
        const wanted = t.columns.map((c) => ({ c, folder: ADDRESS_COLUMNS[`${t.table}.${c}`] })).map((x) => ({ ...x, bare: x.folder && x.folder !== 'address' }));
        const hit = ({ c, bare }) => (bare ? `nullif(${quoted(c)}::text, '') is not null` : `${quoted(c)}::text ~* $1`);
        const sql = `select concat_ws(' ', ${(t.key || ['ctid']).map((k) => `${k}::text`).join(', ')}) as id, ${wanted.map((x, i) => `case when ${hit(x)} then ${quoted(x.c)}::text end as c${i}`).join(', ')}
          from ${t.name} where $1::text is not null and (${wanted.map(hit).join(' or ')})`;
        const { rows } = await client.query(sql, [pattern]); // eslint-disable-line no-await-in-loop
        rows.forEach((row) => wanted.forEach(({ c, folder, bare }, i) => {
          const value = row[`c${i}`];
          if (!value) return;
          const found = addressesIn(value, media);
          if (bare && !found.length) found.push({ folder, names: [value], address: value });
          found.forEach((f) => addresses.push({ table: t.table, id: row.id, column: c, ...f }));
        }));
      }
    }
  } catch (err) {
    faults.push({ what: `the database could not be read (${err.code || 'no answer'})`, table: null }); // never its text: it can hold a value
  } finally {
    await client.query('rollback').catch(() => {});
  }
  return { addresses, faults, tables: tables.length };
}

/**
 * Sorts the addresses by where their file is: { nowhere, onlyFrom, onlyTo, differs, fine, accepted, unclear }.
 * `has` is checkAll's; ask(folder, name) looks in the stores at this moment, for a file no list had:
 * null, or { from, to, unclear, differs, size }.
 */
async function judge(addresses, { has, ask, accepted }) {
  const out = { nowhere: [], onlyFrom: [], onlyTo: [], differs: [], fine: 0, accepted: [], unclear: [] };
  for (const { names, ...row } of addresses) {
    let name = names.find((n) => { const w = has(row.folder, n); return w.from || w.to; });
    let where = name === undefined ? null : has(row.folder, name);
    for (const n of where ? [] : names) if (!where) { where = await ask(row.folder, n); name = n; } // eslint-disable-line no-await-in-loop
    if (where?.unclear) out.unclear.push(row);
    else if (!where) {
      const entry = accepted.find((e) => ['table', 'id', 'column', 'address'].every((k) => e[k] === row[k]));
      out[entry ? 'accepted' : 'nowhere'].push(entry || row);
    } else {
      const one = { ...row, name, size: where.size ?? null };
      const kind = where.differs ? 'differs' : where.from && !where.to ? 'onlyFrom' : !where.from ? 'onlyTo' : null;
      if (kind) out[kind].push(one); else out.fine += 1;
    }
  }
  return out;
}

module.exports = { ADDRESS_COLUMNS, NO_FILES, LOGS, addressesIn, readAddresses, judge };
