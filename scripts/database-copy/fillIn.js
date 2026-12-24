/**
 * Fills what copied rows lack because only the new system has it (story 2.1, criterion 5). The
 * migrations filled these columns while the tables were still empty.
 *
 *   node scripts/database-copy/copy.js fill-in            after the first load; again whenever rows came
 *   … fill-in --last      after the old system stopped: also the payments that were still open
 *   … fill-in --file <p>  the saved live pages, in place of data/live-therapists-2026-12-09.json
 *
 * Which columns, and why the others are not: scripts/production-upgrade/newColumns.js.
 *
 * It writes only into an empty value, only in columns production does not have, and a second run
 * with nothing new changes nothing. How it tells a real value from a default the copy left: there is
 * none to tell. A column to fill has no default, or one that is no value ('{}', no), or none for a
 * copied row (0078); check.js holds newColumns.js to that. So what is there was put there by
 * somebody, and stays. And it runs only while the tables are closed (writes.js), when no row and no
 * value in them can be koott-b's own. No trigger runs, so "last changed" keeps the old side's time;
 * the therapist list on the site is refreshed once for a run that changed a therapist.
 * Each statement is the one of the migration it names. It prints counts and ids.
 *
 * Not filled, and listed for staff: languages (0020 gave everybody two of them, which clients see);
 * a word in `sex` the profile does not offer; a receipt whose file is no web address; a therapist
 * whose name only begins like a live page's; and the pairs whose second column production owns.
 */
const fs = require('fs');
const { TABLES, PRODUCTION_COLUMNS, Say, q } = require('./sides');
const { readNew } = require('./state');
const { quietly, inOne, gate } = require('./writes');
const { SAME_VALUE } = require('../production-upgrade/answers');
const { matchProfiles } = require('../live-therapists/match');
const { LIVE_FILE, addressesOf } = require('../shown-therapists');

const split = (at) => at.split('.');
const PAIRS = SAME_VALUE.map(({ from, to }) => ({ table: split(from)[0], from: split(from)[1], to: split(to)[1] }));
const owned = (p) => PRODUCTION_COLUMNS[p.table].includes(p.to);
/** Which values of a pair may be copied; every other pair takes any. */
const ONLY = {
  'payments.razorpay_payment_id': "provider_payment_id like 'pay\\_%'",
  'payments.razorpay_order_id': "provider_order_id like 'order\\_%'",
  'receipts.file_url': "pdf_url ~* '^https?://'",
  'clients.gender': "lower(btrim(sex)) in ('female', 'male', 'other', 'prefer not to say')",
};
/** The words the profile offers (utils/assessments/submission.js). */
const VALUE = { 'clients.gender': "case lower(btrim(sex)) when 'female' then 'Female' when 'male' then 'Male' when 'other' then 'Other' else 'Prefer not to say' end" };
const allowed = (p) => `${q(p.from)} is not null${ONLY[`${p.table}.${p.to}`] ? ` and ${ONLY[`${p.table}.${p.to}`]}` : ''}`;

const RAZORPAY = `(razorpay_payment_id is not null or razorpay_order_id is not null or coalesce(provider_order_id, '') like 'order\\_%'
  or lower(coalesce(provider, '')) = 'razorpay' or lower(coalesce(payment_method, '')) in ('razorpay', 'razorpay_link', 'payment_link'))`;

/** [{ what, table, where, set }]: in this order, because a later one reads what an earlier wrote. */
const steps = ({ last }) => [
  ...PAIRS.filter((p) => !owned(p)).map((p) => ({ what: `${p.table}.${p.to}`, table: p.table, where: `${q(p.to)} is null and ${allowed(p)}`, set: `${q(p.to)} = ${VALUE[`${p.table}.${p.to}`] || q(p.from)}` })),
  { what: 'payments.payment_channel razorpay (0026)', table: 'payments', where: `payment_channel is null and ${RAZORPAY}`, set: "payment_channel = 'razorpay'" },
  // A payment that is still open may yet get its Razorpay number; "direct" would then be wrong and stay.
  { what: 'payments.payment_channel direct, gateway_fee 0 (0026)', table: 'payments', where: `payment_channel is null and not ${RAZORPAY}${last ? '' : " and coalesce(status, 'pending') <> 'pending'"}`, set: "payment_channel = 'direct', gateway_fee = coalesce(gateway_fee, 0)" },
  // A purchase in the old system names only its package. Its day is when its row was made, which
  // production never leaves empty (created_at is "not null" there), so no payment has to be asked.
  { what: 'client_packages.purchased_at', table: 'client_packages', where: 'purchased_at is null', set: 'purchased_at = created_at' },
  { what: 'client_packages.psychologist_id', table: 'client_packages', where: `psychologist_id is null and exists (${PACKAGE} and p.psychologist_id in (select id from public.psychologists))`, set: 'psychologist_id = (select p.psychologist_id from public.packages p where p.id = package_id)' },
  { what: 'client_packages.package_type', table: 'client_packages', where: `package_type is null and exists (${PACKAGE} and p.package_type is not null)`, set: 'package_type = (select p.package_type from public.packages p where p.id = package_id)' },
  // A refund is a share of this number, so not where the purchase's own sessions name another one.
  { what: 'client_packages.session_count, total_sessions', table: 'client_packages', where: `session_count is null and total_sessions is null and exists (${PACKAGE} and p.session_count > 0) and not ${OTHER_COUNT}`, set: 'session_count = (select p.session_count from public.packages p where p.id = package_id), total_sessions = (select p.session_count from public.packages p where p.id = package_id)' },
  // A message may still come while the old system runs, and a filled value is never replaced.
  ...(last ? [{ what: 'conversations.last_message_at', table: 'conversations', where: 'last_message_at is null and exists (select 1 from public.messages m where m.conversation_id = conversations.id)', set: 'last_message_at = (select max(m.created_at) from public.messages m where m.conversation_id = conversations.id)' }] : []),
  { what: 'psychologists.specialist_category (0020)', table: 'psychologists', where: `specialist_category is null and ${CATEGORY} is not null`, set: `specialist_category = ${CATEGORY}` },
  { what: 'psychologists.session_modes (0020)', table: 'psychologists', where: 'session_modes is null or array_length(session_modes, 1) is null', set: "session_modes = array['online']" },
];
const CATEGORY = `(case
  when designation ilike '%psychiatrist%' then 'psychiatrist'
  when designation ilike '%child%' or designation ilike '%adolescent%' then 'child-psychologist'
  when designation ilike '%couple%' then 'couples-therapist'
  when designation ilike '%clinical%' then 'clinical-psychologist'
  when designation ilike '%counselling%' then 'counselling-psychologist'
  when designation ilike '%senior%' then 'senior-psychologist'
  when designation ilike '%consultant%' then 'consultant-psychologist' end)`;

const PACKAGE = 'select 1 from public.packages p where p.id = client_packages.package_id';
const OTHER_COUNT = `exists (select 1 from public.sessions s join public.packages p on p.id = client_packages.package_id
  where s.package_group_id = client_packages.id and s.session_count > 1 and s.session_count <> p.session_count)`;

/** 0054's statement, read from the migration, so that there is one of it. */
function qualificationsSql(dir) {
  const [file] = fs.readdirSync(dir).filter((f) => f.startsWith('0054_'));
  const text = fs.readFileSync(`${dir}/${file}`, 'utf8');
  const from = text.indexOf('with src as (');
  const to = text.indexOf(';', text.indexOf('and t.qualifications is null', from));
  if (from < 0 || to < 0) throw new Say('the statement of migration 0054 was not found');
  return text.slice(from, to);
}

const LEADS = `insert into public.leads (source, source_ref, source_detail, name, phone, email, created_at, updated_at)
  select 'event', er.id::text, coalesce(er.event_title, er.event_slug), coalesce(er.full_name, er.name), coalesce(er.whatsapp_e164, er.phone), er.email, er.created_at, er.updated_at
  from public.event_registrations er on conflict (source, source_ref) do nothing`;

const some = (ids) => (ids.length > 100 ? `${ids.slice(0, 100).join(', ')} and ${ids.length - 100} more` : ids.join(', '));

async function fillIn({ fresh, argv, out, migrationsDir = require('../migrate').MIGRATIONS_DIR }) {
  const at = argv.indexOf('--file');
  const file = at === -1 ? LIVE_FILE : argv[at + 1];
  if (!file || !fs.existsSync(file)) throw new Say('--file needs the saved live pages');
  const last = argv.includes('--last');
  const there = await readNew(fresh);
  if (there?.loading.length) throw new Say(`the first load is not done: ${there.loading.length} table(s) are missing. Run this after it`);
  if (last && there?.on) throw new Say('--last is for after the copy was stopped: copy.js stop');
  const { off } = await gate(fresh);
  if (off.length) throw new Say(`${off.length} copied table(s) are open to other writes, such as ${off[0]}, so what is empty there may be so on purpose. This runs before copy.js open`);
  let changed = 0;
  const say = (what, n) => { changed += n; if (n) out(`filled ${what}: ${n} row(s)`); };

  // One transaction for a table, taken only when something is to be filled: the copy waits for it.
  const all = steps({ last });
  for (const table of [...new Set(all.map((s) => s.table))].filter((t) => t !== 'psychologists')) {
    const own = all.filter((s) => s.table === table);
    const { rows: [{ any }] } = await fresh.query(`select exists (select 1 from public.${q(table)} where ${own.map((s) => `(${s.where})`).join(' or ')}) as any`);
    if (!any) continue;
    const done = await quietly(fresh, table, async () => {
      const counts = [];
      for (const s of own) counts.push([s.what, (await fresh.query(`update public.${q(table)} set ${s.set} where ${s.where}`)).rowCount]);
      return counts;
    });
    done.forEach(([what, n]) => say(what, n));
  }

  // Therapists, with their addresses. Only a name that is the same is taken for the same person.
  const pages = JSON.parse(fs.readFileSync(file, 'utf8')).therapists;
  const people = (await fresh.query('select id, first_name, last_name, email, slug, seo_title, seo_description, shown_on_site from public.psychologists')).rows;
  const matches = matchProfiles(pages, people);
  const page = new Map(pages.map((p) => [p.slug, p]));
  const sure = matches.filter((m) => m.row && m.how !== 'prefix');
  const addresses = sure.filter((m) => !m.row.slug || (m.row.seo_title === null && page.get(m.slug).title) || (m.row.seo_description === null && page.get(m.slug).description));
  const live = addressesOf(file);
  const unmarked = sure.filter((m) => !m.row.shown_on_site && live.includes(m.slug));
  const own = all.filter((s) => s.table === 'psychologists');
  const { rows: [{ any }] } = await fresh.query(`select exists (select 1 from public.psychologists where qualifications is null or ${own.map((s) => `(${s.where})`).join(' or ')}) as any`);
  if (any || addresses.length || unmarked.length) {
    const counts = await quietly(fresh, 'psychologists', async () => {
      const done = [];
      for (const s of own) done.push([s.what, (await fresh.query(`update public.psychologists set ${s.set} where ${s.where}`)).rowCount]);
      done.push(['psychologists.qualifications (0054)', (await fresh.query(qualificationsSql(migrationsDir))).rowCount]);
      for (const m of addresses) {
        await fresh.query('update public.psychologists set slug = coalesce(slug, $2), seo_title = coalesce(seo_title, $3), seo_description = coalesce(seo_description, $4) where id = $1', [m.row.id, m.slug, page.get(m.slug).title || null, page.get(m.slug).description || null]);
      }
      done.push(['psychologists.slug, seo_title, seo_description (0041)', addresses.length]);
      done.push(['psychologists.shown_on_site (0068)', (await fresh.query('update public.psychologists set shown_on_site = true where id = any($1) and not shown_on_site', [unmarked.map((m) => m.row.id)])).rowCount]);
      // What the table's own trigger would have left, once for all of it (0059).
      if (done.some(([, n]) => n)) await fresh.query("insert into public.listing_changes (table_name, op) select 'psychologists', 'UPDATE' from public.internal_webhooks where name = 'listing_changed'");
      return done;
    });
    counts.forEach(([what, n]) => say(what, n));
  }
  say('leads from event registrations (0021)', (await inOne(fresh, () => fresh.query(LEADS))).rowCount);
  await checkLinks(fresh, out);

  // For staff: ids and counts only.
  const list = async (what, table, where) => {
    const { rows } = await fresh.query(`select id::text as id from public.${q(table)} where ${where} order by 1`);
    if (rows.length) out(`for staff: ${rows.length} ${what}: ${some(rows.map((r) => r.id))}`);
  };
  await list('therapist(s) without a language; nobody is given one', 'psychologists', 'languages is null or array_length(languages, 1) is null');
  await list('client(s) whose word for sex is not one the profile offers', 'clients', `gender is null and btrim(coalesce(sex, '')) <> '' and not (${ONLY['clients.gender']})`);
  await list('receipt(s) whose file is no web address, so it cannot be opened', 'receipts', "file_url is null and btrim(coalesce(pdf_url, '')) <> '' and pdf_url !~* '^https?://'");
  await list('purchase(s) whose therapist is not known, because the package is gone or names none', 'client_packages', 'psychologist_id is null and plan_id is null');
  // The link would empty this when a therapist goes; a delete that comes by the copy sets nothing off.
  await list('purchase(s) that name a therapist who is no longer there', 'client_packages', 'psychologist_id is not null and not exists (select 1 from public.psychologists p where p.id = client_packages.psychologist_id)');
  await list('purchase(s) whose sessions name another number of sessions than the package does', 'client_packages', `total_sessions is null and ${OTHER_COUNT}`);
  await list('weekly block(s) with times, which block the whole day here until staff enter the hours', 'psychologist_recurring_blocks', 'block_entire_day and time_slots is null and start_time is not null');
  if (!last) await list('open payment(s) without a channel until they are settled, or until --last', 'payments', "payment_channel is null and coalesce(status, 'pending') = 'pending'");
  for (const p of PAIRS.filter((x) => !owned(x))) {
    const value = VALUE[`${p.table}.${p.to}`] || q(p.from);
    await list(`row(s) of ${p.table} where ${p.from} was changed after ${p.to} was filled; look at each`, p.table, `${q(p.to)} is not null and ${allowed(p)} and ${q(p.to)}::text is distinct from (${value})::text`);
  }
  for (const p of PAIRS.filter(owned)) {
    const { rows: [{ n }] } = await fresh.query(`select count(*)::int as n from public.${q(p.table)} where ${q(p.to)} is null and ${allowed(p)}`);
    if (n) out(`not filled: ${n} row(s) of ${p.table} have ${p.from} and no ${p.to}. Production owns both columns, so the copy leaves them as they are`);
  }
  matches.filter((m) => m.how === 'prefix').forEach((m) => out(`for staff: the live page ${m.slug} may be therapist ${m.row.id}, whose name only begins the same. Not filled`));
  const nobody = matches.filter((m) => !m.row).map((m) => m.slug);
  if (nobody.length) out(`for staff: ${nobody.length} live page(s) have the name of no therapist here: ${nobody.join(', ')}`);
  out(changed ? `Filled in ${changed} value(s) or row(s).` : 'Nothing was missing. Nothing was changed.');
  return 0;
}

/** Links that copy.js again put back unchecked: checked now that the rows are there. */
async function checkLinks(fresh, out) {
  const { rows } = await fresh.query(`select conrelid::regclass::text as t, conname as name from pg_constraint
    where contype = 'f' and not convalidated and confrelid = any($1::regclass[]) and conrelid <> all($1::regclass[]) and connamespace = 'public'::regnamespace
      and conrelid::regclass::text <> all($2)`, [TABLES.map((t) => `public.${q(t)}`), Object.keys(require('./sides').NOT_COPIED)]);
  for (const l of rows) {
    try { await fresh.query(`alter table ${l.t} validate constraint ${q(l.name)}`); } catch (err) {
      if (err.code !== '23503') throw err;
      out(`for staff: ${l.t} has row(s) that point at a deleted record (link ${l.name})`);
    }
  }
}

module.exports = { fillIn, steps, PAIRS, owned };
