/**
 * Starting the copy, stopping it, going on, starting again from empty, and removing it
 * (story 2.1). Each says what it did on `out` and answers an exit code; a second run does no harm.
 *
 * start refuses until everything before it was done, and looks for itself instead of asking:
 *   the new database is production's structure, upgraded, every migration applied, all five rules
 *   off, and scripts/production-upgrade/check.js passes with the fresh database beside it;
 *   the old one keeps change records, has production's structure and only whole times (times.js).
 * Then: the login, tried on every table with row security set to raise an error; writes closed on
 * the new side; the publication; the slot; the subscription.
 *
 * What it adds to the old database is one publication, one slot and one login, and during the
 * first load a slot for each table being loaded, which Postgres removes itself.
 */
const { Query } = require('pg');
const { NAME, BACK, TABLES, PRODUCTION_COLUMNS, Say, q, literal, pause, login, connectionText, oldAsCopy, connect, leave, safeError } = require('./sides');
const { appliedTo } = require('./stuck');
const { readOld, readNew } = require('./state');
const { close, gate, inOne } = require('./writes');
const { noted, note, forget, opening, forgetOpening, keptAside, loaded } = require('./notes');
const { notArrived, listed } = require('./waiting');
const { waitingUpTo } = require('./changes');
const { isUpgraded } = require('../production-upgrade/command');
const { scramVerifier } = require('../bootstrap-database');
const migrate = require('../migrate');
const times = require('../production-upgrade/times');
const structureCheck = require('../production-upgrade/check');
const rules = require('../production-upgrade/rules');
const { serviceAddresses } = require('../../config/env');

/** Runs one of the other scripts; its own words only when it does not pass. */
async function must(run, what, out) {
  const lines = [];
  const code = await run((line) => lines.push(line));
  if (code !== 0) {
    lines.slice(-12).forEach((line) => out(`  ${line}`));
    throw new Say(`${what}. Nothing was started.`);
  }
}

/**
 * The site reaches its database through PostgREST, which has an address of its own (rest/PGRST_DB_URI). After another
 * database was stored (nextDatabase.js) both must name the same one, or the site would open on the earlier one. The
 * moment a migration was applied tells two databases apart. Not asked where no address of the database API is given.
 */
async function sameForTheSite(fresh, env) {
  const { own, url, key } = serviceAddresses(env).database;
  if (!own) return;
  let row;
  try {
    const res = await fetch(`${url}/schema_migrations?select=file_name,applied_at&order=applied_at.desc&limit=1`, { headers: { apikey: key, authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
    [row] = res.ok ? await res.json() : [];
  } catch { /* said below */ }
  if (!row) throw new Say('the database API (PostgREST) did not say which database it reads. It has to run and to have the service key');
  const { rowCount } = await fresh.query('select 1 from public.schema_migrations where file_name = $1 and applied_at = $2::timestamptz', [row.file_name, row.applied_at]);
  if (!rowCount) throw new Say('the database API (PostgREST) reads another database than DATABASE_URL names, so the site would open on that one. Store the same database\'s name in rest/PGRST_DB_URI, start the database API again, then this command. infra/README.md, "Another try after a return"');
}

async function newSideReady({ fresh, env, argv, out }) {
  if (!(await isUpgraded(fresh))) throw new Say('the new database is not production\'s structure, upgraded. First: scripts/production-upgrade/rebuild.js, upgrade.js, then scripts/migrate.js');
  const pass = argv.includes('--allow-production') ? ['--allow-production'] : [];
  await must(async (say) => {
    const lines = [];
    const code = await migrate.run({ argv: ['--status', ...pass], connectionString: env.DATABASE_URL, out: (l) => { lines.push(l); say(l); } });
    return code || (/\b0 pending/.test(lines.join('\n')) ? 0 : 1);
  }, 'the new database does not have every migration. Run scripts/migrate.js (koott_next on the beta: node deploy/release/task.js copy migrate --next --target staging)', out);
  const on = (await rules.state(fresh)).filter((r) => r.on || r.other);
  if (on.length) throw new Say(`${on.length} rule(s) that a production row may break are on, such as ${on[0].rule.name}. First: scripts/production-upgrade/rules.js --off`);
  if (!env.FRESH_DATABASE_URL) throw new Say('FRESH_DATABASE_URL is not set. scripts/production-upgrade/check.js needs a database made by the migrations alone');
  await must((say) => structureCheck.run({ argv: pass, env, out: say }), 'scripts/production-upgrade/check.js does not pass', out);
  const { rows: [may] } = await fresh.query("select pg_has_role(current_user, 'pg_create_subscription', 'usage') as yes, has_database_privilege(current_database(), 'create') as here");
  if (!may.yes || !may.here) throw new Say('this login may not make a subscription. The new server\'s admin runs once: node scripts/database-copy/rights.js');
  await appliedTo(fresh); // refused now, not on the day the copy stops
  await sameForTheSite(fresh, env);
}

async function oldSideReady({ old, env, argv, out }) {
  const { rows: [is] } = await old.query(`select current_setting('wal_level') as wal, current_setting('max_replication_slots')::int - (select count(*)::int from pg_replication_slots) as free,
    current_setting('max_wal_senders')::int - (select count(*)::int from pg_stat_replication) as senders, pg_is_in_recovery() as replica`);
  if (is.replica) throw new Say('the old address is a read-only replica. Use the main database');
  if (is.wal !== 'logical') throw new Say(`the old database does not keep change records in the needed form (wal_level is ${is.wal}, not logical)`);
  if (is.free < 4 || is.senders < 4) throw new Say(`the old database has ${is.free} free slots and ${is.senders} free senders; the first load needs 4`);
  const { rows } = await old.query(`select c.relname::text as t, array_agg(a.attname::text) as columns, bool_or(coalesce(i.indisprimary, false)) as key, c.relreplident = 'd' as plain
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      left join pg_index i on i.indrelid = c.oid and i.indisprimary
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname = any($1) group by c.relname, c.relreplident`, [TABLES]);
  const found = new Map(rows.map((r) => [r.t, r]));
  for (const t of TABLES) {
    const at = found.get(t);
    if (!at) throw new Say(`the old database has no table ${t}`);
    if (!at.key || !at.plain) throw new Say(`the old table ${t} has no primary key, or sends another key than that`);
    const other = [...at.columns.filter((c) => !PRODUCTION_COLUMNS[t].includes(c)), ...PRODUCTION_COLUMNS[t].filter((c) => !at.columns.includes(c))];
    if (other.length) throw new Say(`the old table ${t} is not as scripts/production-upgrade/production.json says: ${other.join(', ')}. Read production's structure again first`);
  }
  const pass = argv.includes('--allow-production') ? ['--allow-production'] : [];
  await must((say) => times.run({ argv: pass, env: { ...env, DATABASE_URL: env.OLD_DATABASE_URL }, out: say }), 'some times of the old database would lose something', out);
}

/** The login: may read the copied tables past row security and stream changes, and nothing else. */
async function makeLogin(old, env) {
  const { password } = login(env.COPY_LOGIN_URL);
  const { rows: [there] } = await old.query('select 1 from pg_roles where rolname = $1', [NAME]);
  // A verifier, not the password: neither the server's log nor its statistics can hold it.
  const verifier = literal(scramVerifier(password));
  try {
    if (!there) await old.query(`create role ${NAME} login replication bypassrls connection limit 20 password ${verifier}`);
    else await old.query(`alter role ${NAME} password ${verifier}`);
  } catch (err) {
    if (err.code === '42501' && there) throw new Say(`the login ${NAME} is there already, and this login may not change it. Whoever made it takes it away first: drop role ${NAME}`);
    if (err.code === '42501') throw new Say('the old database\'s admin may not make a login that streams changes and reads past row security. It needs CREATEROLE, REPLICATION and BYPASSRLS itself');
    throw err;
  }
  return !there;
}

/** Reads one row of every table as the copy's login, with an error where row security would hide any. */
async function tryLogin(env, Client) {
  let as;
  try { as = await connect(oldAsCopy(env), { Client }); } catch (err) { throw new Say(`the copy's login could not sign in to the old database: ${safeError(err)}`); }
  try {
    const { rows: [is] } = await as.query('select rolreplication as streams, rolbypassrls as past, rolsuper as super from pg_roles where rolname = current_user');
    if (!is.streams) throw new Say(`the login ${NAME} may not stream changes. In the old database: alter role ${NAME} replication`);
    for (const t of TABLES) {
      try { await as.query(`select 1 from public.${q(t)} limit 1`); } catch (err) {
        if (err.code !== '42501') throw err;
        const { rows: [right] } = await as.query('select has_table_privilege($1, \'select\') as may', [`public.${q(t)}`]);
        throw new Say(right.may ? `row security hides the rows of ${t} from the login ${NAME}, so the copy would be empty and look finished. In the old database: alter role ${NAME} bypassrls` : `the login ${NAME} may not read ${t}`);
      }
      const { rows: [can] } = await as.query("select has_table_privilege($1, 'insert') or has_table_privilege($1, 'update') or has_table_privilege($1, 'delete') or has_table_privilege($1, 'truncate') as write", [`public.${q(t)}`]);
      if (can.write || is.super) throw new Say(`the login ${NAME} may write in ${t}. It must only read`);
    }
  } finally { await leave(as); }
}

async function makePublication(old) {
  const { rows: [there] } = await old.query('select 1 from pg_publication where pubname = $1', [NAME]);
  if (!there) await old.query(`create publication ${NAME} for table ${TABLES.map((t) => `only public.${q(t)}`).join(', ')} with (publish = 'insert, update, delete, truncate')`);
  const { rows } = await old.query('select tablename::text as t, rowfilter is null as whole, attnames::text[] as columns from pg_publication_tables where pubname = $1 order by 1', [NAME]);
  const wrong = TABLES.filter((t) => !rows.some((r) => r.t === t && r.whole && r.columns.length === PRODUCTION_COLUMNS[t].length));
  if (wrong.length || rows.length !== TABLES.length) throw new Say(`the publication ${NAME} does not send exactly the agreed tables, whole. Remove it with copy.js remove and start again`);
}

/**
 * The subscription. Its address holds the password, and a server may be set to log every statement
 * and its parameters (log_statement, log_min_duration_statement). So the address goes in as the data
 * of a COPY, which Postgres never logs, into a table of this transaction only; the statement is put
 * together from that inside the database, and an error is raised again without its text.
 * origin = none: a row the return feed (back.js) brought to the old side is not sent back here.
 */
const SUBSCRIBE = `do $$ begin
  execute format('create subscription ${NAME} connection %L publication ${NAME} with (create_slot = false, slot_name = ${NAME}, copy_data = true, enabled = true, disable_on_error = false, streaming = off, origin = none)', (select address from pg_temp.koott_copy_address));
exception when others then
  raise exception using errcode = sqlstate, message = 'the subscription could not be made';
end $$`;
/** One value through COPY … FROM STDIN. */
async function sendRows(client, sql, value) {
  const copy = new Query(sql);
  copy.handleCopyInResponse = (connection) => {
    connection.sendCopyFromChunk(Buffer.from(`${value.replace(/\\/g, '\\\\')}\n`));
    connection.endCopyFrom();
  };
  const done = new Promise((resolve, reject) => { copy.callback = (err) => (err ? reject(err) : resolve()); });
  client.query(copy);
  await done;
}
const subscribe = (fresh, env) => inOne(fresh, async () => {
  await fresh.query('create temp table koott_copy_address (address text) on commit drop');
  await sendRows(fresh, 'copy pg_temp.koott_copy_address from stdin', connectionText(env.COPY_LOGIN_URL));
  await fresh.query(SUBSCRIBE);
});

/**
 * Postgres makes a slot only when every transaction that was open at that moment has ended. The
 * server itself gives up in time (not only this command), so that no slot comes into being after
 * everybody has gone and then keeps every change of the old side.
 */
async function makeSlot(old, ms = SLOT_MS) {
  await old.query(`set statement_timeout = ${Number(ms)}`);
  try { await old.query('select pg_create_logical_replication_slot($1, \'pgoutput\')', [NAME]); } catch (err) {
    if (err.code !== '57014') throw err;
    throw new Say(`somebody's long transaction on the old side did not end within ${Math.round(ms / 1000)} seconds, and the copy can only begin after it. No slot was made. Run start again at a quieter moment, or copy.js remove`);
  } finally { await old.query('reset statement_timeout').catch(() => {}); }
}
const SLOT_MS = 5 * 60 * 1000;

/** Two directions at once would each stop at the other's setup: a user's identity here has the role in it. */
async function noFeed(fresh) {
  const { rowCount } = await fresh.query('select 1 from pg_publication where pubname = $1', [BACK]);
  if (rowCount) throw new Say('the return feed (new to old) is still set up, and only one direction runs at a time. Nothing was changed. First: node scripts/database-copy/back.js end');
}

async function start(ctx) {
  const { old, fresh, env, out, Client } = ctx;
  await noFeed(fresh);
  const there = await readNew(fresh);
  const is = await readOld(old);
  if (there && is.slot && is.publication && is.login) {
    out(there.on ? 'The copy is already there and running. Nothing was changed.' : 'The copy is already there, and stopped. To go on: copy.js resume. Nothing was changed.');
    return 0;
  }
  if (there || is.slot) throw new Say('something of an earlier copy is left, on one side or both. Look with copy.js status; then copy.js remove, or copy.js again');
  await newSideReady(ctx);
  await oldSideReady(ctx);
  const filled = [];
  for (const t of TABLES) if ((await fresh.query(`select 1 from public.${q(t)} limit 1`)).rowCount) filled.push(t);
  if (filled.length) throw new Say(`the new side already holds rows in ${filled.length} table(s): ${filled.join(', ')}. To empty them and begin: copy.js again`);

  const made = await makeLogin(old, env);
  try {
    await old.query(`grant usage on schema public to ${NAME}`);
    await old.query(`grant select on ${TABLES.map((t) => `public.${q(t)}`).join(', ')} to ${NAME}`);
    await tryLogin(env, Client);
  } catch (err) {
    if (made) await dropLogin(old);
    throw err;
  }
  await forget(fresh, 'stopped', 'compared');
  await oldLeads(ctx);
  await close(fresh);
  out(`Writes closed: ${TABLES.length} tables of the new side take rows from the copy only.`);
  await makePublication(old);
  await makeSlot(old, ctx.slotMs);
  try { await subscribe(fresh, env); } catch (err) {
    // Without a subscription the slot would only fill the old side's disk.
    await old.query('select pg_drop_replication_slot($1)', [NAME]);
    throw err.code === '08006' || err.code === '08001' ? new Say('the new database\'s server could not reach the old one at COPY_LOGIN_URL. The slot was taken away again; the publication and the login are left: correct the address and start again, or copy.js remove') : err;
  }
  await note(fresh, 'copy_started'); // history.js: which comparisons count for the switch
  await begun(ctx);
  out(`The copy has started: ${TABLES.length} tables. The old side now has the publication, the slot and the login ${NAME}, and keeps every change until the new side has it.`);
  return 0;
}

/**
 * The new server really is connected to this old one, and not to another. When the first change that waits
 * is refused at once, it is there for a moment only: then the count of errors tells, which grows only
 * after it has connected.
 */
async function begun({ old, fresh, out }, ms = 40000) {
  const before = (await readNew(fresh))?.errors || 0;
  for (const end = Date.now() + ms; Date.now() < end; await pause(300)) {
    if ((await readOld(old)).slot?.active) return;
    if (((await readNew(fresh))?.errors || 0) > before) { out('It is connected, but the first change that waits was refused. Look with copy.js status'); return; }
  }
  throw new Say('the copy was set up, but the new server did not connect to the old one within 40 seconds. Look with copy.js status');
}

async function quietSlot(old, ms = 40000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(300)) if (!(await readOld(old)).slot?.active) return true;
  return false;
}

async function stop({ old, fresh, out }) {
  const there = await readNew(fresh);
  if (!there) throw new Say('there is no copy to stop');
  if (there.on) await fresh.query(`alter subscription ${NAME} disable`);
  if (old && !(await quietSlot(old))) throw new Say('the copy was switched off, but the old side still shows it at work after 40 seconds. Look with copy.js status');
  // Only now is nothing on its way any more: copy.js open wants a comparison from after this.
  if (there.on || !(await noted(fresh)).stopped) await note(fresh, 'stopped');
  out(`${there.on ? 'Stopped.' : 'It was stopped already. Nothing was changed.'} The old side keeps every change until the copy goes on or is removed: do not forget it.`);
  return 0;
}

async function oldLeads({ fresh, out }) {
  const was = await opening(fresh);
  if (!was) return;
  await note(fresh, 'was_opened', { moment: was.moment }); // stays: a release asks whether the site was ever opened
  await forgetOpening(fresh);
  out(`The old system leads again. Forgotten: the site was opened on ${was.moment} (India), and ${was.held === null ? 'what Razorpay held then was not written down' : `Razorpay held ${was.held} rupees then (${was.by})`}.`);
}

/** Before the opening: what the content load wrote in the old side's own tables would be overwritten in part by the copy. */
async function noLoad(fresh) {
  if (await opening(fresh)) return;
  const stands = await loaded(fresh, TABLES);
  if (stands.length) throw new Say(`the content load still stands in ${stands.join(' and ')} here, so the copy does not go on. Nothing was changed. First: node scripts/wix-backup/new-load.js undo. If that stops: this database is not used any more, copy.js remove --leave=all, and another try begins with a freshly made one. ANSWERS.md, 18`);
}

/**
 * What the return feed's own sender wrote on the old side came from here, and the copy cannot tell it from the old
 * system's rows: Postgres lets only a superuser mark them. So it is passed over before the copy goes on. What was
 * written by hand after it (back.js put-back) still comes.
 */
async function passFeed(old) {
  const waiting = await waitingUpTo(old, null, { byFeed: true });
  const last = waiting.findLastIndex((t) => t.byFeed);
  if (last < 0) return;
  const between = waiting.slice(0, last).filter((t) => !t.byFeed);
  if (between.length) throw new Say(`the return feed wrote on the old side, and so did others in between: ${listed(between.flatMap((t) => t.changes))}. The copy would bring both, and what the feed wrote is older than what stands here. Nothing was changed. This database is not used any more: copy.js remove --leave=all, and another try begins with a freshly made one. ANSWERS.md, 18`);
  await old.query('select pg_replication_slot_advance($1, $2::pg_lsn)', [NAME, waiting[last].end]);
}

async function resume({ old, fresh, out }) {
  await noFeed(fresh);
  await noLoad(fresh);
  const there = await readNew(fresh);
  if (!there) throw new Say('there is no copy to go on with. To begin: copy.js start');
  const slot = (await readOld(old)).slot;
  if (!slot || slot.wal_status === 'lost') throw new Say('the old side no longer has the waiting changes, so going on would leave some out. Only copy.js again helps');
  const { off } = await gate(fresh);
  if (off.length) throw new Say(`${off.length} table(s) of the new side have been open to other writes, such as ${off[0]}, so the two sides may no longer be equal. Close them (copy.js close), compare (copy.js compare), then resume`);
  if (there.on) { out('It is running already. Nothing was changed.'); return 0; }
  if ((await noted(fresh)).back_sent) await passFeed(old);
  await forget(fresh, 'stopped', 'compared');
  await oldLeads({ fresh, out });
  // Its slot also holds what the return feed wrote on the old side since. That came from here (back.js).
  await fresh.query(`alter subscription ${NAME} set (origin = none)`);
  await fresh.query(`alter subscription ${NAME} enable`);
  await begun({ old, fresh, out });
  out('It goes on from where it stopped.');
  return 0;
}

async function dropLogin(old) {
  const { rows: [there] } = await old.query('select 1 from pg_roles where rolname = $1', [NAME]);
  if (!there) return;
  // By what it may read now, not by our list: a table may have another name since, or be gone.
  const { rows } = await old.query(`select distinct n.nspname as s, c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
    where a.grantee = (select oid from pg_roles where rolname = $1)`, [NAME]);
  for (const { s, t } of rows) await old.query(`revoke all on ${q(s)}.${q(t)} from ${NAME}`);
  await old.query(`revoke all on schema public from ${NAME}`);
  await old.query(`drop role ${NAME}`);
}

async function dropSubscription(fresh) {
  const there = await readNew(fresh);
  if (!there) return;
  await fresh.query(`alter subscription ${NAME} disable`);
  await fresh.query(`alter subscription ${NAME} set (slot_name = none)`); // the slot is taken away below, and checked
  await fresh.query(`drop subscription ${NAME}`);
  // What it had not loaded is known only as long as it is there.
  if (there.on || there.loading.length || !(await noted(fresh)).stopped) await note(fresh, 'stopped', { unfinished: there.loading });
}

/** The slots a first load that was cut short leaves: pg_<subscription>_sync_<table>_<system>. */
const LOAD_SLOTS = "select slot_name::text as name from pg_replication_slots where slot_name ~ '^pg_[0-9]+_sync_[0-9]+_[0-9]+$' and database = current_database()";

async function dropSlots(old, subscription) {
  if (!(await quietSlot(old))) throw new Say('the slot is still in use, so it could not be removed. It goes on filling the old side\'s disk: stop the new server or its copy, then run this again');
  await old.query('select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = $1', [NAME]);
  if (!subscription) return;
  const { rows } = await old.query(LOAD_SLOTS);
  for (const { name } of rows.filter((r) => r.name.startsWith(`pg_${subscription}_sync_`))) {
    await old.query('select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = $1 and not active', [name]);
  }
}

/** The slot is the only list of what never arrived. It is thrown away only when a person says how much. */
async function nothingLost({ old, fresh, argv, out }, there) {
  if (!(await readOld(old)).slot) return;
  if (there?.on) await fresh.query(`alter subscription ${NAME} disable`);
  const allowed = (argv.find((a) => a.startsWith('--leave=')) || '').slice(8);
  try {
    if (!(await quietSlot(old))) throw new Say('the slot is still in use, so nobody can say what waits in it. Nothing was removed. Stop the new server or its copy, then run this again');
    // Before the switch the old side has every row itself. Afterwards this list is all there is.
    const after = !fresh || Boolean(await opening(fresh));
    if (allowed === 'all' && !after) { out('Whatever waits on the old side is given up, uncounted. The old system still has it.'); return; }
    const { rows, unknown } = await notArrived({ old, fresh });
    if (allowed === 'all') {
      if (rows && !rows.length) return;
      out(`GIVEN UP. ${fresh ? 'The site was opened, so' : 'If the site was already opened,'} these can be bookings and payments that nobody has entered in the new system: ${rows ? `${rows.length} row(s): ${listed(rows)}` : `which ones cannot be said, because ${unknown}`}. Look them up in the old system. ANSWERS.md, 15`);
      return;
    }
    if (unknown) throw new Say(`${unknown}, so what never reached the new side is not known. Nothing was removed. If the new side is not in use, or copy.js compare says match: copy.js remove --leave=all`);
    if (rows?.length > (Number(allowed) || 0)) throw new Say(`${rows.length} row(s) changed on the old side and never reached the new one: ${listed(rows)}. Nothing was removed. ANSWERS.md, 15. Only if they may be lost: copy.js remove --leave=${rows.length}`);
    if (rows?.length) out(`Left behind on the old side: ${listed(rows)}`);
  } catch (err) {
    if (there?.on) await fresh.query(`alter subscription ${NAME} enable`); // as it was
    throw err;
  }
}

/** The word for remove while going back is still short. */
const END = '--end-short-way-back';

/** `fresh` may be null, with --old-side-only: when the new database is gone for good. */
async function remove(ctx) {
  const { old, fresh, argv, out } = ctx;
  await old.query('set default_transaction_read_only = off'); // of this session: the old side may be closed by now
  const there = fresh ? await readNew(fresh) : null;
  // Until the opening the way back is short: the first copy goes on. Without it everything is loaded again.
  if (fresh && !argv.includes(END) && (await noted(fresh)).back_marked && !(await opening(fresh))) {
    throw new Say(`the site was not opened yet, and a return feed is marked. Going back is short now only because this copy can go on (copy.js resume). Without it the new side has to be loaded anew. Nothing was removed. To go back: ANSWERS.md, 18. Only if the copy shall go all the same: copy.js remove ${[...argv.filter((a) => a.startsWith('--leave=')), END].join(' ')}`);
  }
  await nothingLost(ctx, there);
  if (fresh) await dropSubscription(fresh);
  await dropSlots(old, there?.oid);
  await old.query(`drop publication if exists ${NAME}`);
  await dropLogin(old);
  const left = await readOld(old);
  const { rows: slots } = await old.query(LOAD_SLOTS);
  if (left.slot || left.publication || left.login) throw new Say(`NOT removed: the old side still has ${[left.slot && 'the slot', left.publication && 'the publication', left.login && 'the login'].filter(Boolean).join(', ')} ${NAME}`);
  if (slots.length) throw new Say(`the old side still has ${slots.length} slot(s) of a first load: ${slots.map((s) => s.name).join(', ')}. If no other copy runs there, remove each: select pg_drop_replication_slot('<name>')`);
  out(`Removed, and looked at again: the old side has no slot, no publication and no login ${NAME}.${fresh ? ` The rows on the new side stay, and its tables ${(await gate(fresh)).on.length ? 'stay closed to other writes (copy.js open)' : 'are open to other writes, as before'}.` : ''}`);
  const aside = fresh && await keptAside(fresh);
  if (aside) out(aside);
  return 0;
}

/** Links from tables the copy does not fill, taken off and put back unchecked while those it fills are empty. */
const LINKS_IN = `select conrelid::regclass::text as t, conname as name, pg_get_constraintdef(oid) as is from pg_constraint
  where contype = 'f' and confrelid = any($1::regclass[]) and conrelid <> all($1::regclass[]) order by 1, 2`;

/** Starts again from an empty new side: after a pause that was too long. */
async function again(ctx) {
  const { old, fresh, argv, out } = ctx;
  await noFeed(fresh);
  if (!(await isUpgraded(fresh))) throw new Say('the new database is not production\'s structure, upgraded');
  if ((await gate(fresh)).off.length === TABLES.length && !argv.includes('--yes')) {
    out('The new side is open to other writes, so rows only it has may be among them.');
  }
  const held = [];
  for (const t of TABLES) held.push([t, Number((await fresh.query(`select count(*) as n from public.${q(t)}`)).rows[0].n)]);
  const rows = held.reduce((n, [, c]) => n + c, 0);
  if (!argv.includes('--yes')) {
    out(`This empties the ${TABLES.length} copied tables of the NEW side (${rows} rows) and copies everything again. The old side's rows are only read. Tables only the new side has keep their rows.`);
    out('To do it:');
    out('  copy.js again --yes');
    return 1;
  }
  // What start would refuse is looked at before anything is taken away.
  await newSideReady(ctx);
  await oldSideReady(ctx);
  const there = await readNew(fresh);
  await dropSubscription(fresh);
  await dropSlots(old, there?.oid);
  await close(fresh);
  await inOne(fresh, async () => {
    const { rows: links } = await fresh.query(LINKS_IN, [TABLES.map((t) => `public.${q(t)}`)]);
    for (const l of links) await fresh.query(`alter table ${l.t} drop constraint ${q(l.name)}`);
    await fresh.query("select set_config('koott.allow_write', 'on', true)");
    await fresh.query(`truncate ${TABLES.map((t) => `public.${q(t)}`).join(', ')}`);
    await forget(fresh, 'stopped', 'compared'); // whatever they said, it was about the rows that are gone
    await oldLeads(ctx); // with them, or open would give the site empty tables
    // Unchecked until the rows are back: copy.js fill-in checks them (fillIn.js).
    for (const l of links) await fresh.query(`alter table ${l.t} add constraint ${q(l.name)} ${l.is.replace(/ NOT VALID$/, '')} not valid`);
    await fresh.query('update production_upgrade.skipped_rows set repaired_at = now() where repaired_at is null');
  });
  out(`Emptied: ${rows} rows of the new side.`);
  return start(ctx);
}

module.exports = { start, stop, resume, passFeed, remove, again, sendRows, sameForTheSite, newSideReady };
