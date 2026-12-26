#!/usr/bin/env node
/**
 * The live site's content into the new database (parallel AWS story 8.3, criteria 2 to 4): posts,
 * categories, authors, events, jobs, the therapists' addresses with their search text, and their voice
 * intros. The rows are those of load.js and live-therapists/load.js; every picture is our own copy
 * (data/wix-files.json, import-files.js, uploaded before).
 *
 *   node scripts/wix-backup/new-load.js report --target local | staging | production
 *   node scripts/wix-backup/new-load.js write  --target … --code <the report's code>
 *   node scripts/wix-backup/new-load.js undo   --target …
 *   node scripts/wix-backup/new-load.js tell   --target …
 *     production also needs  --approve LOAD-NEW-PRODUCTION
 *     --therapist <live address>=<id>   says who it is where the report could not (as often as needed)
 *     --dir, --therapists, --list       other files than the newest in data/
 *
 * report  does the whole load and takes it back, so what it shows is what will happen. Nothing stays.
 * write   does the same, and keeps it only when it comes to the code of the report.
 * undo    puts the two tables that the old system has too (event_pages, psychologists) back as they were
 *         before the first write: earlier values into changed rows, added rows out. For going back to the
 *         old system before the new one opens (story 2.3). A row somebody changed since stops it.
 * tell    only the last step of write and undo: the API forgets the public answers it keeps for ten
 *         minutes, and then the site reads its pages again. The API is asked at the address that
 *         setListingWebhook.js saved, so that command comes before the load.
 *
 * Exit code 0: done. 1: nothing was written. 2: written, but the API or the site could not be told, so
 * the pages still show what was there before; the last lines say what to do.
 *
 * What happens to rows that are there:
 *   posts, categories, authors, jobs, events   one with the same live address is replaced in place and
 *         keeps its id (the live site's text wins); any other stays. Of an event's `content`, only the
 *         keys wix_event, seo_title and seo_description.
 *   therapists   address, search title and search description only where empty, and shown on the site.
 *         Found by the address, else by exactly the same name. Two of one name, or a name that only
 *         begins the same, are listed and not guessed. A live page with nobody here gets a row that cannot
 *         be booked, for the people match.js names. A voice intro only where there is none.
 *   Every other table: nothing. The database's own count of writes is looked at before it is kept.
 *
 * From the first look to the end nobody else can write in those tables (they can be read): a save by staff
 * waits its second and then goes on top. If somebody is writing already for 5 seconds, the load stops.
 *
 * It stops, and keeps nothing, when: a production Supabase project is named where it could write (target.js); the target is not
 * the one the settings say; the copy from the old database is running (copyState); a picture is not in the
 * list or not in the store; a therapist is not decided; a row holds a Wix or Supabase address that koott-b
 * does not turn into the site's own when it reads it (leftovers). All of it is one transaction.
 *
 * A picture of Wix's own library is left out of its post, or the replacement stands there (library.js). The
 * report names the open ones; into production nothing is loaded while there is one.
 *
 * Connects as the owner of the database (DATABASE_URL). Prints public addresses, ids and counts.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readBundle, plan, writeRows } = require('./load');
const { wixFilesIn, cellsWith, OUTSIDE } = require('./addresses');
const { PICTURES, stateOf, faultsOf, placesIn } = require('./library');
const { targetOf, besideTheOld, valueOf } = require('./target');
const { matchProfiles, addIfMissing } = require('../live-therapists/match');
const { newRowFor, fillsFor, isOwnRow, isEmpty } = require('../live-therapists/load');
const { INTROS, objectPathOf } = require('../seedLiveVoiceIntros');
const { loadProduction, readColumn } = require('../production-upgrade/structure');

const DATA = path.join(__dirname, '..', '..', 'data');
/** What the load writes; the first two the old system has as well. */
const SHARED = Object.freeze(['event_pages', 'psychologists']);
const WRITTEN = Object.freeze([...SHARED, 'blog_authors', 'blog_categories', 'blog_post_categories', 'blogs', 'careers']);
/** Tables a trigger of those writes in: the site's therapist list is made again (0059). */
const BY_TRIGGER = Object.freeze(['listing_changes']);
/** Records that are kept as they came and that no page shows: what other systems sent, and the logs. */
const NOT_SHOWN = Object.freeze(['sessions.wix_payload', 'wix_bookings.payload', 'audit_logs.details', 'security_logs.details', 'user_interaction_logs.details']);

const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const newest = (start) => path.join(DATA, fs.readdirSync(DATA).filter((n) => n.startsWith(start)).sort().at(-1) || start);
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** The list of our own files; it is made once the files are fetched. */
function listOf(file) {
  if (!fs.existsSync(file)) throw new Error(`${file} is not there yet: import-files.js fetch makes it`);
  return json(file);
}

/**
 * The copy from the old database (story 2.1, scripts/database-copy/): 'none', 'stopped' or 'running'. It
 * reads what Postgres itself knows of a subscription in this database; 2.1's own name for it is koott_copy.
 */
async function copyState(client) {
  const { rows } = await client.query(`select s.subenabled as on, exists (select 1 from pg_stat_subscription w where w.subid = s.oid and w.pid is not null) as working
    from pg_subscription s where s.subdbid = (select oid from pg_database where datname = current_database())`);
  if (!rows.length) return 'none';
  return rows.some((r) => r.on || r.working) ? 'running' : 'stopped';
}

/** Where our copy of a Wix picture is; `missing` collects the names that the list lacks. */
function ownCopies(list, library = PICTURES) {
  const missing = new Set();
  const used = new Set();
  const of = (image) => {
    if (!image) return null;
    const address = typeof image === 'string' ? image : image.src;
    const name = [...wixFilesIn(address || '').keys()][0] || image.uri;
    if (!name || ['open', 'left out'].includes(stateOf(name, library))) return null;
    if (!list[name]?.path) { missing.add(name); return null; }
    used.add(list[name].path);
    return list[name].path;
  };
  return { of, missing, used };
}

/** A number that JavaScript would change (1.50, twenty digits) as the text it is. */
const exact = (text) => JSON.parse(text, (_, v, at) => (typeof v === 'number' && String(v) !== at.source ? at.source : v));

/** The table as it is, by id. */
async function snapshot(client, tables) {
  const all = {};
  for (const t of tables) {
    const key = t === 'blog_post_categories' ? "(r->>'blog_id') || ' ' || (r->>'category_id')" : "r->>'id'";
    all[t] = new Map((await client.query(`select ${key} as id, r::text as row from (select to_jsonb(t) as r from public.${t} t) x`)).rows.map((r) => [r.id, exact(r.row)]));
  }
  return all;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b); // both from to_jsonb, so with the keys in one order

/** [{ table, id, how: 'added' | 'changed' | 'removed', was, is }]; was and is hold the changed columns. */
function differences(before, after) {
  const out = [];
  Object.keys(before).forEach((table) => {
    after[table].forEach((row, id) => {
      const old = before[table].get(id);
      if (!old) { out.push({ table, id, how: 'added', was: null, is: row }); return; }
      const columns = Object.keys(row).filter((c) => !same(row[c], old[c]));
      if (columns.length) out.push({ table, id, how: 'changed', was: Object.fromEntries(columns.map((c) => [c, old[c]])), is: Object.fromEntries(columns.map((c) => [c, row[c]])) });
    });
    before[table].forEach((old, id) => { if (!after[table].has(id)) out.push({ table, id, how: 'removed', was: old, is: null }); });
  });
  return out;
}

/** The same work comes to the same code: what changes on its own from run to run is left out. */
const AT_RANDOM = new Set(['id', 'created_at', 'updated_at', 'blog_id', 'category_id']);
function codeOf(target, changes) {
  const plain = (row) => row && Object.fromEntries(Object.entries(row).filter(([c]) => !AT_RANDOM.has(c)));
  const lines = changes.map((c) => JSON.stringify([c.table, c.how === 'added' ? '' : c.id, c.how, plain(c.was), plain(c.is)])).sort();
  return sha([target, lines]).slice(0, 12);
}

/** Therapists: addresses, search text, shown, voice intros. → { lines, problems } */
async function therapists(client, { profiles, answers, copy, intros }) {
  const { rows } = await client.query('select * from public.psychologists order by id');
  const write = await therapistRows(client);
  const lines = []; const problems = [];
  const decided = new Map();
  for (const [slug, id] of answers) {
    const row = rows.find((r) => r.id === id);
    if (!row || !profiles.some((p) => p.slug === slug)) problems.push(`--therapist ${slug}=${id}: ${row ? 'no live page has this address' : 'no therapist has this id'}`);
    else if (row.slug && row.slug !== slug) problems.push(`--therapist ${slug}=${id}: this therapist has the address ${row.slug}`);
    else decided.set(slug, row);
  }
  const taken = new Set([...decided.values()].map((r) => r.id));
  const matches = matchProfiles(profiles.filter((p) => !decided.has(p.slug)), rows.filter((r) => !taken.has(r.id)));
  const at = new Map(profiles.map((p) => [p.slug, decided.get(p.slug) ? { row: decided.get(p.slug) } : matches.find((m) => m.slug === p.slug)]));

  for (const p of profiles) {
    const m = at.get(p.slug);
    const photo = copy.of(p.photo_url);
    if (m.several) { problems.push(`${p.slug}: ${m.several.length} therapists fit equally well (${m.several.map((r) => r.id).join(', ')}); say who with --therapist ${p.slug}=<id>`); continue; }
    if (m.how === 'prefix') { problems.push(`${p.slug}: the name of ${m.row.id} only begins the same; if it is the one, --therapist ${p.slug}=${m.row.id}`); continue; }
    if (!m.row) {
      if (!addIfMissing(p)) { problems.push(`${p.slug}: nobody here has this name; say who with --therapist ${p.slug}=<id>`); continue; }
      const { rows: [added] } = await write.insert({ ...newRowFor(p), profile_picture_url: photo, cover_image_url: photo, shown_on_site: true });
      m.row = added;
      lines.push(`  added, cannot be booked: ${p.slug}`);
    }
    const { row } = m;
    const want = { slug: p.slug, seo_title: p.title || null, seo_description: p.description || null };
    const set = Object.fromEntries(Object.entries(want).filter(([c, v]) => isEmpty(row[c]) && !isEmpty(v)));
    Object.entries(want).filter(([c, v]) => !isEmpty(row[c]) && row[c] !== v).forEach(([c]) => lines.push(`  kept, other than the live page: ${p.slug} ${c}`));
    if (!row.shown_on_site) set.shown_on_site = true;
    if (isOwnRow(row, p)) {
      Object.assign(set, fillsFor(row, p));
      ['profile_picture_url', 'cover_image_url'].forEach((c) => { if (row[c] === p.photo_url && photo) set[c] = photo; });
    }
    const intro = intros.get(p.slug);
    if (intro && isEmpty(row.voice_intro_url)) set.voice_intro_url = intro;
    if (Object.keys(set).length) await write.update(row.id, set);
  }
  return { lines, problems };
}

const q = (name) => { if (!/^[a-z_]+$/.test(name)) throw new Error(`not a column: ${name}`); return `"${name}"`; };
/**
 * Writes therapists. A list goes as one into a list column; into a text column as JSON, which a trigger
 * stores as the old system's text (0067: area_of_expertise in a database that began as production's).
 */
async function therapistRows(client) {
  const { rows } = await client.query("select column_name as c, data_type as is from information_schema.columns where table_schema = 'public' and table_name = 'psychologists'");
  const is = new Map(rows.map((r) => [r.c, r.is]));
  const value = (c, v) => (v && typeof v === 'object' && is.get(c) !== 'ARRAY' ? JSON.stringify(v) : v);
  const values = (row) => Object.entries(row).map(([c, v]) => value(c, v));
  return {
    insert: (row) => client.query(`insert into public.psychologists (${Object.keys(row).map(q).join(', ')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')}) returning *`, values(row)),
    update: (id, set) => client.query(`update public.psychologists set ${Object.keys(set).map((c, i) => `${q(c)} = $${i + 2}`).join(', ')} where id = $1`, [id, ...values(set)]),
  };
}

const ADDRESS = /[^\s"'<>()\\]*11062b_[^\s"'<>()\\]*|(?:https?:)?\/\/[^\s"'<>()\\]*(?:wixstatic\.com|\.supabase\.(?:co|in))[^\s"'<>()\\]*|wix:(?:image|audio|video|document):\/\/[^\s"'<>()\\]*/gi;
/** Every row that still names Wix or Supabase: [{ at: table.column, how, count, rows }], how: turned | not shown | error. */
async function leftovers(client) {
  const { withOwnAddresses } = require('../../utils/imageUrlConverter');
  const outside = new RegExp(OUTSIDE.replace('\\M', '\\b'), 'i');
  const found = new Map();
  (await cellsWith(client)).forEach((cell) => {
    const at = `${cell.table}.${cell.column}`;
    const how = !outside.test(withOwnAddresses(cell.text)) ? 'turned' : NOT_SHOWN.includes(at) ? 'not shown' : 'error';
    const key = `${at} ${how}`;
    if (!found.has(key)) found.set(key, { at, how, count: 0, rows: [], kinds: new Set() });
    const f = found.get(key);
    f.count += 1;
    if (f.rows.length < 20) f.rows.push(cell.row);
    // Which kind, never the address: a private file's name can hold a person's.
    (cell.text.match(ADDRESS) || []).filter((a) => outside.test(withOwnAddresses(a))).forEach((a) => f.kinds.add(/11062b_/i.test(a) ? 'a picture of Wix\'s own library' : /wix/i.test(a) ? 'Wix' : /\/object\/(\w+)\/([\w-]+)\//.exec(a)?.slice(1).join(' ') || 'Supabase'));
  });
  return [...found.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
}

/** The earlier values, in a schema of the owner's own that the API does not offer. */
const KEPT = `create schema if not exists content_load;
  revoke all on schema content_load from public;
  create table if not exists content_load.kept (
    id bigint generated always as identity primary key, at timestamptz not null default now(),
    table_name text not null, row_id uuid not null, how text not null check (how in ('added', 'changed')), was jsonb, is_now jsonb not null);
  alter table content_load.kept enable row level security;`;

/** Everything in one transaction that waits at most 5 seconds for its tables and then has them for itself. `work` answers whether to keep it. */
async function whole(client, work) {
  await client.query('begin');
  try {
    await client.query("set local lock_timeout = '5s'; set local koott.allow_write = 'on'"); // 0077: the owner may write while the tables are closed
    await client.query("select pg_advisory_xact_lock(hashtextextended('koott content load', 0))");
    await client.query(`lock table ${WRITTEN.map((t) => `public.${t}`).join(', ')} in share row exclusive mode`)
      .catch((e) => { throw e.code === '55P03' ? new Error('somebody is writing in the tables of the load for more than 5 seconds. Try again') : e; });
    const keep = await work();
    await client.query(keep ? 'commit' : 'rollback');
    return keep;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  }
}

/** Tables this transaction wrote in, by Postgres's own count. */
const writtenIn = async (client) => (await client.query("select relname::text as t from pg_stat_xact_user_tables where schemaname = 'public' and n_tup_ins + n_tup_upd + n_tup_del > 0 order by 1")).rows.map((r) => r.t);

/** Which of the paths have no file in the store. */
async function notStored(storage, paths) {
  const { pool } = require('./fetch');
  const answers = await pool([...paths], async (at) => {
    const [, bucket, key] = /^\/api\/images\/([^/]+)\/(.+)$/.exec(at);
    const { data, error } = await storage.look(bucket, decodeURIComponent(key));
    return error || !data?.size ? at : null;
  }, { n: 16, pauseMs: 0 });
  return answers.filter(Boolean);
}

/** What stands where a picture of Wix's library stood: null, or our own with its size and description. */
const inPlaceOf = (list, library) => (name) => {
  if (stateOf(name, library) !== 'replaced') return null;
  const { by, alt } = library[name];
  return { uri: by, file: by, alt, width: list[name]?.width ?? null, height: list[name]?.height ?? null };
};

async function load(client, { target, bundle, profiles, list, answers, storage, code, out, library = PICTURES }) {
  const copy = ownCopies(list, library);
  const rows = plan(bundle, copy.of, inPlaceOf(list, library));
  const intros = new Map(INTROS.filter((i) => !i.wix || list[i.wix]).map((i) => [i.slug, `/api/images/therapist-voice/${objectPathOf(i)}`]));
  const problems = faultsOf(library);
  placesIn(bundle).forEach((pages, name) => {
    const state = stateOf(name, library);
    const line = `${name}, from Wix's own library, ${state === 'replaced' ? `replaced by ${library[name].by}` : state === 'left out' ? `left out (${library[name].leaveOut})` : 'to be replaced'}: ${pages.join(', ')}`;
    if (state === 'open' && target[0] === 'production') problems.push(line); else out(line);
  });
  const state = await copyState(client);
  if (state === 'running') {
    out('The copy from the old database is running.');
    if (code) throw new Error('refused while the copy from the old database is running. Stop it first (scripts/database-copy/copy.js stop)');
  }
  if (state === 'stopped') out('The copy from the old database is stopped. Do not let it go on after this load: a row of it could then clash.');

  let answer = null;
  const kept = await whole(client, async () => {
    const before = await snapshot(client, WRITTEN);
    await client.query(`create temp table before_load on commit drop as ${SHARED.map((t) => `select '${t}' as t, id, to_jsonb(x) as row from public.${t} x`).join(' union all ')}`);
    await writeRows(client, rows, () => {}, () => {});
    const people = await therapists(client, { profiles, answers, copy, intros });
    problems.push(...people.problems);
    const changes = differences(before, await snapshot(client, WRITTEN));
    out(`posts ${rows.posts.length}, categories ${rows.categories.length}, authors ${rows.authors.length}, events ${rows.events.length}, jobs ${rows.jobs.length}, links ${rows.links.reduce((n, l) => n + l.categories.length, 0)}, therapist pages ${profiles.length} in the backup`);
    WRITTEN.forEach((t) => {
      const of = (how) => changes.filter((c) => c.table === t && c.how === how);
      const columns = [...new Set(of('changed').flatMap((c) => Object.keys(c.is)))].sort();
      out(`${t.padEnd(21)} ${of('added').length} added, ${of('changed').length} changed${columns.length ? ` (${columns.join(', ')})` : ''}, ${of('removed').length} removed`);
    });
    SHARED.forEach((t) => changes.filter((c) => c.table === t).forEach((c) => out(`  ${t} ${c.how}: ${c.is.slug || c.id}${c.how === 'changed' ? ` [${c.id}]` : ''}`)));
    people.lines.forEach((l) => out(l));

    copy.missing.forEach((name) => problems.push(`${name}: not in the list of our own files`));
    const others = (await writtenIn(client)).filter((t) => !WRITTEN.includes(t) && !BY_TRIGGER.includes(t));
    if (others.length) problems.push(`the load would write in ${others.join(', ')}`);
    const left = await leftovers(client);
    left.forEach((l) => {
      const line = `${l.at}: ${l.count} row(s)`;
      if (l.how === 'turned') out(`${line} name a Supabase file; koott-b answers them with the site's own address`);
      else if (l.how === 'not shown') out(`${line} name Wix or Supabase; a record no page shows`);
      else problems.push(`${line} name ${[...l.kinds].sort().join(', ')}, and nothing turns that into the site's own address: ${l.rows.join(', ')}${l.count > l.rows.length ? ' …' : ''}`);
    });
    if (!left.length) out('No row names Wix or Supabase.');
    (await notStored(storage, new Set([...copy.used, ...intros.values()]))).forEach((at) => problems.push(`${at}: no such file in the store; run import-files.js upload`));

    answer = codeOf(target, changes);
    if (!changes.length) out('Everything is there already. No change.');
    if (problems.length || !code) return false;
    if (code !== answer) { problems.push(`the load comes to ${answer} now, not to ${code}: something changed since the report. Run the report again`); return false; }
    if (!changes.length) return false;
    await client.query(KEPT);
    for (const c of changes.filter((x) => SHARED.includes(x.table))) {
      if (c.how === 'removed') throw new Error(`${c.table} ${c.id} would be removed`);
      // The database takes the values from row to row: through JavaScript a number could change.
      await client.query(`insert into content_load.kept (table_name, row_id, how, was, is_now)
        select $1, x.id, $3, case when $3 = 'changed' then (select jsonb_object_agg(c, b.row -> c) from unnest($4::text[]) c) end, (select jsonb_object_agg(c, to_jsonb(x) -> c) from unnest($4::text[]) c)
        from public.${q(c.table)} x left join before_load b on b.t = $1 and b.id = x.id where x.id = $2`, [c.table, c.id, c.how, Object.keys(c.is)]);
    }
    return true;
  });
  return { problems, code: answer, kept };
}

/** Back to the values before the first write. The rows' own triggers stay off meanwhile, so "last changed" too is what it was. */
async function undo(client, out) {
  if (await copyState(client) === 'running') throw new Error('refused while the copy from the old database is running');
  const { rows: [{ there }] } = await client.query("select to_regclass('content_load.kept') is not null as there");
  const { rows: kept } = there ? await client.query('select id, table_name, row_id, how, array(select jsonb_object_keys(was)) as columns from content_load.kept order by id desc') : { rows: [] };
  if (!kept.length) { out('Nothing to put back.'); return []; }
  const problems = [];
  await whole(client, async () => {
    const names = [...new Set(kept.map((k) => k.table_name))].filter((t) => SHARED.includes(t));
    const triggers = [];
    for (const t of names) {
      const { rows } = await client.query("select tgname as name from pg_trigger where tgrelid = $1::regclass and not tgisinternal and tgenabled = 'O'", [`public.${t}`]);
      rows.forEach((r) => triggers.push([t, r.name.replace(/"/g, '""')]));
    }
    for (const [t, name] of triggers) await client.query(`alter table public.${q(t)} disable trigger "${name}"`);
    for (const k of kept) {
      const { rows: [now] } = await client.query(`select exists (select 1 from jsonb_each(k.is_now) e where to_jsonb(t) -> e.key is distinct from e.value) as other
        from content_load.kept k join public.${q(k.table_name)} t on t.id = k.row_id where k.id = $1`, [k.id]);
      const name = `${k.table_name} ${k.row_id}`;
      if (!now) { problems.push(`${name}: the row is gone`); continue; }
      if (now.other) { problems.push(`${name}: somebody changed it since the load`); continue; }
      if (k.how === 'changed') {
        const columns = k.columns.map(q);
        await client.query(`update public.${q(k.table_name)} t set (${columns.join(', ')}) = (select ${columns.map((c) => `p.${c}`).join(', ')}
          from content_load.kept k, jsonb_populate_record(null::public.${q(k.table_name)}, k.was) p where k.id = $2) where t.id = $1`, [k.row_id, k.id]);
        continue;
      }
      // A row that others point at would take them along.
      const { rows: links } = await client.query("select conrelid::regclass::text as t, (select attname from pg_attribute where attrelid = conrelid and attnum = conkey[1]) as c from pg_constraint where contype = 'f' and confrelid = $1::regclass", [`public.${k.table_name}`]);
      let used = false;
      for (const l of links) used = used || (await client.query(`select 1 from ${l.t} where ${q(l.c)} = $1 limit 1`, [k.row_id])).rowCount > 0;
      if (used) { problems.push(`${name}: other rows point at it by now`); continue; }
      await client.query(`delete from public.${q(k.table_name)} where id = $1`, [k.row_id]);
    }
    for (const [t, name] of triggers) await client.query(`alter table public.${q(t)} enable trigger "${name}"`);
    await client.query('delete from content_load.kept');
    if (!problems.length) out(`Put back: ${kept.filter((k) => k.how === 'changed').length} change(s), ${kept.filter((k) => k.how === 'added').length} added row(s) taken out. Posts, categories, authors and jobs stay: the old system does not have those tables.`);
    return !problems.length;
  });
  return problems;
}

/** The columns of the two shared tables that the old system has and the load can write (for story 2.3). */
function sharedColumns() {
  const writes = {
    event_pages: ['slug', 'title', 'content', 'is_published', 'seo_title', 'seo_description', 'starts_at', 'ends_at', 'source_url', 'updated_at'],
    psychologists: [...Object.keys(newRowFor({ name: 'A B', slug: 'a-b', languages: ['x'], approaches: ['x'], postgraduate: 'x', experience_years: 1 })), 'shown_on_site', 'voice_intro_url', 'updated_at'],
  };
  return Object.fromEntries(SHARED.map((t) => {
    const has = loadProduction().tables.find((x) => x.name === t).columns.map((c) => readColumn(c).name);
    return [t, [...new Set(writes[t])].filter((c) => has.includes(c)).sort()];
  }));
}

/** The API and then the site; the other way round the site would read the API's old answers again. → the exit code; never throws, the rows are saved by now. */
async function tell(client, refresh, out) {
  const { callHook, NO_API_FRONT } = require('../../utils/listingChanged');
  const { NO_FRONT } = require('../../utils/revalidate');
  const LAST = 'start this as a one-off task with the version that the last release made';
  const notTold = (who, why, first) => {
    out(`NOT FINISHED: ${who} was not told (${why}). What was written stays, but the pages show what was there before.`);
    out(`To do: ${first}, then run this command again with the word tell instead of write or undo.`);
    return 2;
  };
  const hook = await client.query("select url, secret from public.internal_webhooks where name = 'listing_changed'").then((r) => r.rows[0], () => null);
  if (!hook) return notTold('the API', 'the database has no address for it', 'run scripts/setListingWebhook.js');
  const why = await callHook(hook, { table: 'content load', op: '' });
  if (why === NO_API_FRONT) return notTold('the API', why, LAST);
  if (why) return notTold('the API', why, why === 'status 401' ? 'run scripts/setListingWebhook.js, the secret it saved is not the API\'s' : 'start the API again (if it runs, its address is wrong: scripts/setListingWebhook.js)');
  out('The API forgot the public answers it kept.');
  const told = await Promise.resolve().then(refresh).catch(() => null);
  if (told?.reason === NO_FRONT) return notTold('the site', NO_FRONT, LAST);
  if (told?.status !== 200) return notTold('the site', told?.status ? `status ${told.status}` : told?.reason || told?.error || 'no answer', 'see that the site runs and that FRONTEND_REVALIDATE_URL and its secret are right');
  out('The site was told to read its pages again.');
  return 0;
}

const FLAGS = ['--target', '--approve', '--code', '--therapist', '--dir', '--therapists', '--list'];

/** → the exit code. `storage` and `refresh` are given by a proof. */
async function run({ argv, env, out, Client = require('pg').Client, library = PICTURES, storage = require('../../utils/storage'), refresh = () => require('../../utils/revalidate').revalidateTags([...require('../../utils/revalidate').TAGS]) }) {
  const [what, ...rest] = argv;
  if (!['report', 'write', 'undo', 'tell'].includes(what)) { out('Say report, write, undo or tell (see the top of this file).'); return 1; }
  const wrong = rest.find((a, i) => i % 2 === 0 && !FLAGS.includes(a));
  if (wrong !== undefined || rest.length % 2) { out(`unknown argument ${wrong ?? rest.at(-1)}`); return 1; }
  // It writes to DATABASE_URL alone. In the file store it only looks whether a picture is there.
  const target = targetOf(rest, env, ['DATABASE_URL'], besideTheOld(env, []));
  if (!target.ok) { out(`Refusing: ${target.reason} Nothing done.`); return 1; }
  const code = valueOf(rest, '--code');
  if (what === 'write' && !code) { out('write needs --code, which the report gives. Nothing done.'); return 1; }
  const { describeTarget } = require('../migrate');
  out(`Target: ${target.target}, ${describeTarget(env.DATABASE_URL)}`);
  const client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-content-load' });
  client.on('error', () => {});
  const from = Date.now();
  try {
    await client.connect();
    // What the database itself says it is, beside the settings (utils/databaseMark.js). tell writes nothing.
    const { throughPg, whyNot } = require('../../utils/databaseMark');
    const says = what === 'tell' ? null : await throughPg(client).mark();
    const not = what === 'tell' ? null : target.target !== 'production' ? await whyNot(throughPg(client), { KOOTT_ENV: target.target })
      : says !== 'production' ? `This database ${says ? `says that it is ${says}` : 'does not say what it is'}, and --target is production.` : null;
    if (not) { out(`Refusing: ${not} Nothing done.`); return 1; }
    if (what === 'tell') return await tell(client, refresh, out);
    let problems;
    let kept = false;
    if (what === 'undo') problems = await undo(client, out);
    else {
      const dir = valueOf(rest, '--dir') || newest('wix-backup-');
      const file = valueOf(rest, '--therapists') || newest('live-therapists-');
      const answers = rest.flatMap((a, i) => (a === '--therapist' ? [rest[i + 1].split('=')] : []));
      const done = await load(client, {
        target: [target.target, describeTarget(env.DATABASE_URL)], bundle: readBundle(dir), profiles: json(file).therapists, list: listOf(valueOf(rest, '--list') || path.join(DATA, 'wix-files.json')),
        answers, storage, library, code: what === 'write' ? code : null, out,
      });
      ({ problems, kept } = done);
      if (!problems.length && what === 'report') out(`Nothing was written. To do it: write --code ${done.code}`);
    }
    problems.forEach((p) => out(`PROBLEM ${p}`));
    out(`${problems.length ? `${problems.length} problem(s). Nothing was written.` : what === 'write' ? (kept ? 'Written.' : 'Nothing to write.') : ''} ${((Date.now() - from) / 1000).toFixed(1)} s`.trim());
    if (problems.length) return 1;
    return kept || what === 'undo' ? await tell(client, refresh, out) : 0;
  } catch (err) {
    out(`Stopped, nothing written: ${err.message}`);
    return 1;
  } finally {
    await client.end().catch(() => {});
  }
}

module.exports = { run, load, undo, copyState, leftovers, snapshot, differences, codeOf, ownCopies, inPlaceOf, sharedColumns, WRITTEN, SHARED, NOT_SHOWN, KEPT };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
