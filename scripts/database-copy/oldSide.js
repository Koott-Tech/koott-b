/**
 * Closing the old database for writing, and opening it again with the same rights (story 2.3).
 *
 * `alter database … set default_transaction_read_only = on` alone does not close it: Supabase's API (PostgREST)
 * begins every request that writes with READ WRITE, so a booking through the old system's service key is written
 * all the same. So closed means both:
 *   1  every new session is read-only until it says otherwise: of the whole database, or (`files`) of the two logins
 *      that could write in public, the one that owns the tables and the API's
 *   2  nobody but the owner of the tables has a right to write in schema public: not PUBLIC, not the API's
 *      roles, and no other login, by a right of its own, of a column, of a role it can take on, or through a
 *      function that writes as its owner (security definer). Nor through something in another schema that the API's
 *      roles can use and that writes in public with its owner's rights: a view, a routine, a trigger
 * The second works at once, also in sessions that are open and in connections a pool keeps: Postgres asks for the
 * right at every statement. Only what a transaction wrote before is still completed; stillOpen names such a session,
 * and what it wrote waits in the copy's slot, where copy.js open finds it.
 *
 * Not taken away: the owner's right (`postgres`), with which the return feed writes, that of our own sender's login, and that of a
 * superuser (Supabase itself). Sequences stay: a number alone is no booking.
 *
 * auth and storage are not public tables, and no booking stands there. The first lock on the whole database also stops
 * Supabase Storage, whose list of files is in this database: with STORAGE_MODE=both every new file then waits for
 * repair, and a return lacks it. `postgres` may not leave Storage's login out of it (a reserved role). So with `files`
 * the lock is put on the two logins instead: for the tables of public it is the same, and files still arrive.
 *
 *   stillOpen(old, runs)    { why, how, whole, locks, sender }   why it is not closed, or null; how that was found out; whether the
 *                                            first lock is on the whole database; which of the two is on
 *   lasting(old, state)     [in words]       what would keep it open although the lines were pasted. Can be asked days before
 *   openAgain(old, saved)   { why, without } why its rights are not those of the saved state, or null when they are, and
 *                                            what was dropped since then and so has none
 *   readState(old)          what linesOf() makes the two blocks from, as the database says it at this moment
 *   allowed(old, state)     [lines] what this database lets us know beforehand about versions, owners and rights
 *   neither(old)            is neither of the two locks on, as on every day before the closing?
 *   command(words, run)     a command of old-side.js as it is typed, whole. run: { production, keep }
 *   linesOf(state)          { close, open, cannot, later }
 *   fileOf(state), readFile(text)            the state and the block that opens again, in one file
 *
 * Nothing here changes a right. The blocks are for a person to paste (scripts/switch/old-side.js).
 */
const { NAME, BACK, SENDER, Say, q, literal } = require('./sides');
const { holds, tooMuch, MAKE } = require('./senderLogin');

/** Whom the old system's API writes as. */
const API = ['anon', 'authenticated', 'service_role'];
/** The login of the API itself, from which it becomes one of those. */
const GATE = 'authenticator';
const STORAGE = 'supabase_storage_admin';
const RIGHTS = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];
/**
 * koott_copy may only read there; with koott_back a return feed may write what the new side sends (back.js), and with
 * koott_sender our own sender does. That one keeps its rights when the database is closed, is no part of the saved
 * state, and is looked at by itself (senders, below).
 */
const OURS = [NAME, BACK, SENDER];
const SETTING = 'default_transaction_read_only';
const EVERYBODY = 'PUBLIC';

const inPublic = "c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'f')";
/** A function that writes with its owner's rights, and that somebody could call by its name. */
const WRITES = `p.prosecdef and p.provolatile = 'v' and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
  and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')`;
const DEFINER = `p.pronamespace = 'public'::regnamespace and ${WRITES}`;
const who = (column) => `case when ${column} = 0 then '${EVERYBODY}' else pg_get_userbyid(${column})::text end`;
/** Every right somebody has from one list (acl) of an object that belongs to `owner`, but for the owner's own. */
const given = (kind, { name, col = 'null::text', owner, from, when, rights = RIGHTS }) => `select '${kind}' as kind, ${name} as name, ${col} as col, ${owner}::regrole::text as owner,
    ${who('a.grantee')} as to, ${who('a.grantor')} as by, a.privilege_type as right, a.is_grantable as option
  from ${from} a where ${when} and a.grantee <> ${owner} and a.grantee is distinct from to_regrole('${SENDER}')::oid and a.privilege_type in (${rights.map(literal).join(', ')})`;
const GIVEN = [
  given('table', { name: "format('%I.%I', 'public', c.relname)", owner: 'c.relowner', from: 'pg_class c cross join lateral aclexplode(c.relacl)', when: inPublic }),
  given('column', { name: "format('%I.%I', 'public', c.relname)", col: 't.attname::text', owner: 'c.relowner', rights: ['INSERT', 'UPDATE'], when: `${inPublic} and not t.attisdropped`,
    from: 'pg_class c join pg_attribute t on t.attrelid = c.oid and t.attnum > 0 cross join lateral aclexplode(t.attacl)' }),
  // Without a list of its own a function may be called by everybody.
  given('function', { name: "format('public.%I(%s)', p.proname, pg_get_function_identity_arguments(p.oid))", owner: 'p.proowner', from: "pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))", when: DEFINER, rights: ['EXECUTE'] }),
  given('later tables', { name: "coalesce('in schema ' || quote_ident(n.nspname), '')", owner: 'd.defaclrole', from: 'pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace cross join lateral aclexplode(d.defaclacl)', when: "d.defaclobjtype = 'r' and (d.defaclnamespace = 0 or n.nspname = 'public')" }),
];

const plainWord = (w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);
/** One place for every command that is printed, so that each runs as it stands. */
const command = (words, { production, keep } = {}) => ['node scripts/switch/old-side.js', words, keep && plainWord(`--keep=${keep}`), production && '--allow-production'].filter(Boolean).join(' ');

/** All that closing changes, as the database says it now. For the login that will paste the lines. `run`: how the commands in the blocks are typed. */
async function readState(old, { files = false, run = {} } = {}) {
  const all = async (sql) => (await old.query(sql)).rows;
  const [is] = await all(`select current_database()::text as database, current_user::text as "user", (select system_identifier::text from pg_control_system()) as server,
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as at`);
  const rights = [];
  for (const sql of GIVEN) rights.push(...await all(sql));
  rights.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  // Whose setting it is: 'database', or a login's own. null: none.
  const readOnly = Object.fromEntries((await all(`select 'database' as of, null as value union all select rolname::text, null from pg_roles where rolname in (current_user, '${GATE}')
    union all select coalesce(r.rolname::text, 'database'), split_part(c, '=', 2) from pg_db_role_setting s left join pg_roles r on r.oid = s.setrole cross join lateral unnest(s.setconfig) c
      where split_part(c, '=', 1) = '${SETTING}' and ((s.setrole = 0 and s.setdatabase = (select oid from pg_database where datname = current_database())) or (s.setdatabase = 0 and r.rolname in (current_user, '${GATE}')))
    order by 2 nulls first`)).map((r) => [r.of, r.value]));
  const roles = [...new Set(rights.map((r) => r.by))].filter((r) => r !== EVERYBODY);
  const mayActAs = (await all(`select rolname::text as r from pg_roles where rolname in (${[...roles, ''].map(literal).join(', ')}) and pg_has_role(current_user, oid, 'SET')`)).map((r) => r.r);
  return { ...is, files, run, rights, readOnly, mayActAs };
}

/** One right in one line: what two states are compared by. */
const key = (r) => `${r.kind} ${r.name}${r.col ? ` (${r.col})` : ''}: ${r.right} for ${r.to}, given by ${r.by}${r.option ? ', with grant option' : ''}`;

/** How many hands a right went through from the owner: the last one must be taken away first. */
function depth(r, all, seen = []) {
  if (r.by === r.owner || seen.includes(r)) return 0;
  const from = all.filter((x) => x.option && x.to === r.by && x.right === r.right && x.name === r.name && ((x.kind === r.kind && x.col === r.col) || (r.kind === 'column' && x.kind === 'table')));
  return from.length ? 1 + Math.max(...from.map((x) => depth(x, all, [...seen, r]))) : 0;
}

/** Rows with the same `by(row)` together, in the order they came. */
const together = (rows, by) => [...rows.reduce((m, r) => m.set(by(r), [...(m.get(by(r)) || []), r]), new Map()).values()];
const role = (name) => (name === EVERYBODY ? 'public' : q(name));
/** A long list goes over several lines, so that a person can read it. */
const listOf = (names) => names.reduce((text, n) => `${text},${text.length - text.lastIndexOf('\n') + n.length > 110 ? '\n   ' : ''} ${n}`);
/** What a block goes past: something that was dropped since the lines were made. */
const GONE = 'undefined_table or undefined_column or undefined_function or undefined_object or invalid_schema_name or invalid_parameter_value';
const ON = { table: 'on table ', column: 'on table ', function: 'on routine ' };

/** Its rights in as few steps as they fit into: [{ by, depth, later, take, give }], each a loop over what and whom. */
function statements(rights) {
  const words = (rows) => (rows[0].kind === 'column' ? `${rows[0].right.toLowerCase()} (${q(rows[0].col)})` : [...RIGHTS, 'EXECUTE'].filter((w) => rows.some((r) => r.right === w)).map((w) => w.toLowerCase()).join(', '));
  // First what one object gives to one role, then the objects that give the same, then the roles that get the same.
  const each = together(rights.map((r) => ({ ...r, depth: depth(r, rights) })), (r) => JSON.stringify([r.kind, r.name, r.kind === 'column' && [r.col, r.right], r.to, r.by, r.option, r.depth]))
    .map((rows) => ({ ...rows[0], words: words(rows) }));
  const objects = together(each, (r) => JSON.stringify([r.kind, r.words, r.to, r.by, r.option, r.depth, r.kind === 'later tables' && r.name]))
    .map((rows) => ({ ...rows[0], names: rows.map((r) => r.name) }));
  return together(objects, (r) => JSON.stringify([r.kind, r.words, r.names, r.by, r.option, r.depth])).map((rows) => {
    const [r] = rows;
    const later = r.kind === 'later tables';
    const roles = rows.map((x) => role(x.to));
    const option = r.option ? ' with grant option' : '';
    // The role named in default privileges gives them, so nobody has to act as it: being its member is enough.
    const start = later ? `alter default privileges for role ${role(r.by)}${r.name ? ` ${r.name}` : ''} ` : '';
    /** Each thing for each role by itself: what is gone since then stops nothing else. */
    const step = (verb, user) => {
      const run = later ? `execute ${literal(`${start}${verb} ${r.words} on tables ${verb === 'grant' ? 'to' : 'from'} `)} || whom`
        : `execute ${literal(`${verb} ${r.words} ${ON[r.kind]}`)} || thing || ${literal(verb === 'grant' ? ' to ' : ' from ')} || whom`;
      const act = `${run}${verb === 'grant' && option ? ` || ${literal(option)}` : ''};`;
      const body = [`foreach whom in array array[${roles.map(literal).join(', ')}] loop begin`,
        `  ${later || r.by === user ? act : `set local role ${role(r.by)}; ${act} set local role none;`}`,
        `exception when ${GONE} then gone := gone || ${later ? '' : 'thing || '}' for ' || whom || '; '; end; end loop;`];
      return later ? body.join('\n') : [`foreach thing in array array[${listOf(r.names.map(literal))}] loop`, ...body, 'end loop;'].join('\n');
    };
    return { by: r.by, depth: r.depth, later, take: (user) => step('revoke', user), give: (user) => step('grant', user),
      says: later ? `${start}grant ${r.words} on tables to ${roles.join(', ')}` : `${r.words} ${ON[r.kind]}${r.names.join(', ')} to ${roles.join(', ')}` };
  });
}

const setting = (what, value) => (value === null ? `${what} reset ${SETTING};` : `${what} set ${SETTING} = ${literal(value)};`);

/** One block. The work is one statement between two marks, so a part of it, pasted alone, is an error and changes nothing. */
function block(state, { first, last, steps }) {
  const guard = (not, what) => `if ${not} then raise exception ${literal(what.replace(/%/g, '%%'))}; end if;`;
  const body = [
    "declare gone text := ''; thing text; whom text;",
    'begin',
    guard(`current_user <> ${literal(state.user)}`, `these lines are for the login ${state.user}`),
    guard(`(select system_identifier::text from pg_control_system()) <> ${literal(state.server)} or current_database() <> ${literal(state.database)}`, 'this is another database than the one these lines were made for'),
    "set local lock_timeout = '10s';",
    ...steps,
    "perform set_config('koott.gone', gone, false);",
  ].join('\n');
  let mark = '$koott$';
  while (body.includes(mark)) mark = mark.replace(/\$$/, 'x$');
  return [`-- ${first}`, 'begin read write;', `do ${mark}`, body, `end ${mark};`, 'commit;', `select ${literal(last)} as next, current_setting('koott.gone', true) as "gone since, left out";`].join('\n');
}

/**
 * The two blocks. Each is one transaction: all of it or nothing.
 * `cannot`: rights this login cannot take away, in words. Then the lines do not close the database.
 */
function linesOf(state) {
  const mine = (s) => s.by === state.user || state.mayActAs.includes(s.by);
  const made = statements(state.rights);
  const deepLast = made.filter(mine).sort((a, b) => a.depth - b.depth);
  const locked = Object.entries(state.readOnly).filter(([of]) => (of === 'database') !== state.files)
    .map(([of, was]) => [of === 'database' ? `alter database ${q(state.database)}` : `alter role ${q(of)}`, was]);
  return {
    close: block(state, {
      first: 'CLOSES the old database for writing. "Success" in this window proves nothing: only look does.',
      last: `Nothing is proved yet. Now run: ${command('look', { production: state.run?.production })}`,
      steps: [...[...deepLast].reverse().map((s) => s.take(state.user)), ...locked.map(([what]) => setting(what, 'on'))],
    }),
    open: block(state, {
      first: 'OPENS the old database for writing again. "Success" in this window proves nothing: only same does.',
      last: `Nothing is proved yet. Now run: ${command('same', state.run)}`,
      steps: [...deepLast.map((s) => s.give(state.user)), ...locked.map(([what, was]) => setting(what, was))],
    }),
    cannot: made.filter((s) => !mine(s) && !s.later).map((s) => `${s.by} gave ${s.says}`),
    later: made.filter((s) => !mine(s) && s.later).map((s) => s.says),
  };
}

// ── The file ─────────────────────────────────────────────────────────────────────────────────
const MARK = { state: '-- KOOTT OLD SIDE, STATE ', open: '-- KOOTT OLD SIDE, OPEN AGAIN ', end: '-- KOOTT OLD SIDE, END' };

/**
 * What must be kept: the state and the block that opens again. Names of tables, roles and rights, and no secret.
 * The block that closes is not in it, so that nobody can paste both at once.
 */
const fileOf = (state) => [
  `-- Made by scripts/switch/old-side.js on ${state.at} (UTC), before the old database was closed. It says what the`,
  '-- rights were, so it cannot be made again once it is closed. Pasted as it is, it OPENS the old database again.',
  `${MARK.state}${JSON.stringify(state)}`,
  '', `${MARK.open}${'-'.repeat(60)}`, linesOf(state).open,
  '', MARK.end, '',
].join('\n');

/** { state, close, open } of such a file. */
function readFile(text) {
  const lines = String(text).split(/\r?\n/);
  const at = Object.fromEntries(Object.entries(MARK).map(([k, m]) => [k, lines.findIndex((l) => l.startsWith(m.trim()))]));
  let state;
  try { state = JSON.parse(lines[at.state].slice(MARK.state.length)); } catch { /* said below */ }
  if (!Array.isArray(state?.rights) || !(at.open > at.state && at.end > at.open)) throw new Say('the file with the lines is not whole, or not one of old-side.js. Nothing was done');
  return { state, close: linesOf(state).close, open: lines.slice(at.open + 1, at.end).join('\n').trim() };
}

// ── Open or closed ───────────────────────────────────────────────────────────────────────────
/** Whoever may act as one of these may write everything: the login that owns the tables, and a superuser. */
const CHIEF = '(s.rolsuper or s.rolname = current_user)';
/** Every login that may write in a table, view or column of public, but for superusers, this login and our own two. */
const WRITERS = `with t as (select c.oid, c.relname from pg_class c where ${inPublic}),
  r as (select oid, rolname, rolcanlogin from pg_roles where not rolsuper and rolname <> current_user and rolname not in (${OURS.map(literal).join(', ')})),
  w as (select r.oid, r.rolname, r.rolcanlogin, count(*)::int as n, min(t.relname) as such from r join t
    on has_table_privilege(r.oid, t.oid, '${RIGHTS.join(', ')}') or has_any_column_privilege(r.oid, t.oid, 'INSERT, UPDATE') group by 1, 2, 3)
  select rolname::text as role, n, such::text from w
    where rolcanlogin or rolname in (${API.map(literal).join(', ')}) or exists (select 1 from r l where l.rolcanlogin and pg_has_role(l.oid, w.oid, 'member'))
  union all select r.rolname::text, 0, min(s.rolname)::text from r join pg_roles s on ${CHIEF} and pg_has_role(r.oid, s.oid, 'member') where r.rolcanlogin and r.oid not in (select oid from w) group by 1
  order by 2 desc, 1`;
const FUNCTIONS = `select p.oid::regprocedure::text as name, array_agg(r.rolname::text order by r.rolname) as roles from pg_proc p join pg_roles r on r.rolname in (${API.map(literal).join(', ')}) and has_function_privilege(r.oid, p.oid, 'EXECUTE')
  where ${DEFINER} group by 1 order by 1`;
const OUTER = "n.nspname not in ('public', 'pg_catalog', 'information_schema') and n.nspname !~ '^pg_'";
/** Supabase's own logins that write outside public for the outside world: a file, a sign-in. A trigger there may go on into public. */
const DOORS = [...API, STORAGE, 'supabase_auth_admin'];
/**
 * What lies in another schema, can be used by the API's roles, and writes in public with its owner's rights: a view (or
 * a table with a rule, or with a part in public), a routine, a trigger. Not what belongs to Supabase's own superuser.
 * `lasting`: also when every right that was given in public is gone.
 */
const outside = (lasting) => `with t as (select c.oid, c.relowner from pg_class c where ${inPublic}),
  own as (select o.oid from pg_roles o where o.rolname <> 'supabase_admin' and exists (select 1 from t where ${lasting
    ? "pg_has_role(o.oid, t.relowner, 'USAGE') or exists (select 1 from pg_roles a where a.rolname = 'pg_write_all_data' and pg_has_role(o.oid, a.oid, 'USAGE'))"
    : `has_table_privilege(o.oid, t.oid, '${RIGHTS.join(', ')}') or has_any_column_privilege(o.oid, t.oid, 'INSERT, UPDATE')`})),
  d as (select oid, rolname from pg_roles where rolname in (${DOORS.map(literal).join(', ')})),
  rel as (select c.oid, c.relkind, c.relowner, c.relhasrules, c.reloptions, d.rolname from pg_class c join pg_namespace n on n.oid = c.relnamespace join d
    on has_schema_privilege(d.oid, n.oid, 'USAGE') and (has_table_privilege(d.oid, c.oid, '${RIGHTS.join(', ')}') or has_any_column_privilege(d.oid, c.oid, 'INSERT, UPDATE')) where c.relkind in ('r', 'p', 'v', 'f') and ${OUTER})
  select case rel.relkind when 'v' then 'view ' else 'table ' end || rel.oid::regclass as is, array_agg(rel.rolname::text order by rel.rolname) as roles from rel
    where rel.rolname in (${API.map(literal).join(', ')}) and rel.relowner in (select oid from own) and case when rel.relkind = 'v'
      then (pg_relation_is_updatable(rel.oid, true) & 28) <> 0 and not exists (select 1 from unnest(rel.reloptions) x where x ~* '^security_invoker=(true|on|yes|1)$')
      else rel.relhasrules or exists (select 1 from pg_inherits i join t on t.oid = i.inhrelid where i.inhparent = rel.oid) end group by rel.oid, rel.relkind
  union all select 'routine ' || p.oid::regprocedure, array_agg(d.rolname::text order by d.rolname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace join d on d.rolname in (${API.map(literal).join(', ')})
      and has_schema_privilege(d.oid, n.oid, 'USAGE') and has_function_privilege(d.oid, p.oid, 'EXECUTE')
    where ${WRITES} and ${OUTER} and p.proowner in (select oid from own) group by p.oid
  union all select 'trigger ' || quote_ident(g.tgname) || ' on ' || rel.oid::regclass, array_agg(rel.rolname::text order by rel.rolname) from pg_trigger g join pg_proc p on p.oid = g.tgfoid join rel on rel.oid = g.tgrelid
    where not g.tgisinternal and g.tgenabled <> 'D' and p.prosecdef and p.proowner in (select oid from own) group by g.tgname, rel.oid
  order by 1`;
/** Who may write also when every right that was given is gone, and how. Usable logins and the API's roles. */
const STAYS = `with t as (select c.relname, c.relowner from pg_class c where ${inPublic}),
  r as (select oid, rolname, rolcanlogin from pg_roles where not rolsuper and rolname <> current_user and rolname not in (${OURS.map(literal).join(', ')}) and (rolcanlogin or rolname in (${API.map(literal).join(', ')})))
  select r.rolname::text as role, 'may act as ' || min(s.rolname) as how from r join pg_roles s on ${CHIEF} and pg_has_role(r.oid, s.oid, 'member') group by 1
  union all select r.rolname::text, 'owns ' || count(*) || ' table(s) there, or may act as the owner, such as ' || min(t.relname) from r join t on t.relowner <> current_user::regrole and pg_has_role(r.oid, t.relowner, 'member') group by 1
  union all select r.rolname::text, 'may write in every table (pg_write_all_data)' from r join pg_roles a on a.rolname = 'pg_write_all_data' and pg_has_role(r.oid, a.oid, 'member')
  order by 1, 2`;
/** Other sessions of the login that owns the tables. Whether one began before the first lock, Postgres does not say. */
const OWNERS = `select 'session ' || pid || ' (' || coalesce(nullif(left(application_name, 40), ''), 'no name') || ', since ' || to_char(backend_start at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' India)' as is
  from pg_stat_activity where usename = current_user and pid <> pg_backend_pid() and datname = current_database() and backend_type = 'client backend' and application_name <> 'koott-database-copy' order by backend_start`;
/** Sessions that wrote in public and are not done. The feed's own writers are none of them. */
const WRITING = `select distinct coalesce('session ' || l.pid, 'a prepared transaction') as is from pg_locks l join pg_class c on c.oid = l.relation and ${inPublic}
  where l.locktype = 'relation' and l.database = (select oid from pg_database where datname = current_database()) and l.pid is distinct from pg_backend_pid()
    and l.mode in ('RowExclusiveLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock') and l.granted
    and not exists (select 1 from pg_stat_activity a where a.pid = l.pid and (a.backend_type like 'logical replication%' or a.backend_type = 'autovacuum worker' or a.usename = '${SENDER}' or (a.usename = current_user and a.application_name = 'koott-database-copy'))) order by 1`;

/**
 * Tries to write in every table as one of the API's roles: { open, odd }, or null when this login may not act as it.
 * Each statement names no row, and all of it is rolled back. READ WRITE, as the API begins: else the
 * first lock would refuse, and hide that the second is missing.
 */
async function tryAs(old, name) {
  await old.query('begin read write');
  try {
    // row_security: our own sessions have it off, and then a table with such rules refuses whoever is held by them.
    await old.query("set local lock_timeout = '3s'; set local statement_timeout = '60s'; set local row_security = on; set local koott.tried = ''");
    try { await old.query(`set local role ${q(name)}`); } catch (err) { if (err.code === '42501') return null; throw err; }
    await old.query(`do $try$
      declare t record; act text; open text := ''; odd text := '';
      begin
        for t in select c.oid, c.relname, c.relkind, format('public.%I', c.relname) as name,
            (select quote_ident(a.attname) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity = '' order by a.attnum limit 1) as col
          from pg_class c where ${inPublic} order by c.relname
        loop
          foreach act in array array['insert', 'update', 'delete'] loop
            begin
              execute case act when 'insert' then format('insert into %s (%s) select null where false', t.name, t.col)
                when 'update' then format('update %s set %s = null where false', t.name, t.col)
                else format('delete from %s where false', t.name) end;
              open := open || chr(10) || t.relname;
              exit;
            exception
              when insufficient_privilege then null;
              when others then
                if not (t.relkind = 'v' and sqlstate = '55000') then odd := odd || chr(10) || t.relname || ':' || sqlstate; end if;
            end;
          end loop;
        end loop;
        perform set_config('koott.tried', json_build_object('open', open, 'odd', odd)::text, true);
      end $try$`);
    const { rows: [{ tried }] } = await old.query("select current_setting('koott.tried') as tried");
    const names = (text) => [...new Set(text.split('\n').filter(Boolean))];
    const { open, odd } = JSON.parse(tried);
    return { open: names(open), odd: names(odd).map((o) => o.replace(/:(\w{5})$/, (_, code) => ` (${UNKNOWN[code] || 'Postgres answered something else'}, code ${code})`)) };
  } finally { await old.query('rollback'); }
}

/** Why a try gave no answer. */
const UNKNOWN = { '55P03': 'another session holds this table just now', 57014: 'it took too long', 25006: 'this session may only read' };
const LOCKS = `select
    (select setting = 'on' and source in ('database', 'configuration file') from pg_settings where name = '${SETTING}') as closed,
    (select bool_and(exists (select 1 from pg_db_role_setting s cross join lateral unnest(s.setconfig) c where s.setrole = r.oid and s.setdatabase = 0 and c ~* '^${SETTING}=(on|true|yes|1)$'))
      from pg_roles r where r.rolname in (current_user, '${GATE}')) as logins,
    (select coalesce(array_agg(distinct r.rolname::text), '{}') from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
      where r.rolcanlogin and s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
        and exists (select 1 from unnest(s.setconfig) c where c ~* '^${SETTING}=(off|false|no|0)$')) as still,
    (select array_agg(rolname::text order by rolname) from pg_roles where rolname in (${API.map(literal).join(', ')})) as api`;
const some = (names, n = 5) => `${names.slice(0, n).join(', ')}${names.length > n ? ` and ${names.length - n} more` : ''}`;
const FIRST = 'the old side still takes writes';

/** Logins with an exception of their own from the first lock, but for our two and Storage's while it can write no row here. */
const excepted = (still, writers) => still.filter((l) => !OURS.includes(l) && (l !== STORAGE || writers.some((w) => w.role === l)));
const named = (list) => some(list.map((x) => `${x.is} (${x.roles.join(', ')})`));

/** What keeps it open although the lines were pasted, as it can be seen before: [in words]. */
async function lasting(old, state) {
  const { cannot } = linesOf(state);
  const { rows: stays } = await old.query(STAYS);
  const { rows: [is] } = await old.query(LOCKS);
  const others = excepted(is.still, stays).filter((l) => !(state.files && l in state.readOnly));
  const { rows: beside } = await old.query(outside(true));
  return [
    ...stays.map((s) => `the login ${s.role} ${s.how}`),
    ...others.map((l) => `the login ${l} may write without being asked (${SETTING} is off for it)`),
    ...cannot.map((c) => `${state.user} may not take away what ${c}`),
    ...beside.map((b) => `in another schema, and it writes in public with its owner's rights: ${named([b])}`),
  ];
}

/** [first, second]: which of the two is on. */
const locksOf = (is, writers) => [Boolean(is.closed || is.logins), !writers.some((w) => w.n && API.includes(w.role))];
async function neither(old) {
  const { rows: [is] } = await old.query(LOCKS);
  return !locksOf(is, (await old.query(WRITERS)).rows).some(Boolean);
}

// ── What it lets us know beforehand ──────────────────────────────────────────────────────────
/** A hosted Supabase of this version was asked by tryRights.js on 26 December 2026. */
const ASKED = '17.12';
const SUPABASE = ['supautils.privileged_role', 'supautils.privileged_role_allowed_configs', 'supautils.reserved_roles', 'supautils.reserved_memberships'];
/** Every login that may write in public by itself or as a role it can take on, but for this one, our own two, the API's and Supabase's superuser. */
const LOGINS = `with t as (select c.oid from pg_class c where ${inPublic}), m as (select r.oid from pg_roles r)
  select l.rolname::text as role, l.rolsuper as super, count(distinct t.oid)::int as n from pg_roles l join m on pg_has_role(l.oid, m.oid, 'member') join t
    on has_table_privilege(m.oid, t.oid, '${RIGHTS.join(', ')}') or has_any_column_privilege(m.oid, t.oid, 'INSERT, UPDATE')
    where l.rolcanlogin and l.rolname <> current_user and l.rolname not in (${[...OURS, GATE, 'supabase_admin'].map(literal).join(', ')}) group by 1, 2 order by 1`;

/** How the rights differ from Supabase's usual ones, which the lines in ANSWERS.md, 22, give back: [in words]. `total`: tables and views in public. */
function unusual(state, total) {
  const full = (rows) => RIGHTS.every((w) => rows.some((r) => r.right === w && !r.option));
  const out = API.map((name) => {
    const its = together(state.rights.filter((r) => r.kind === 'table' && r.to === name), (r) => r.name).filter(full).length;
    return its !== total && `${name} may write in ${its} of ${total}`;
  });
  if (!API.every((name) => full(state.rights.filter((r) => r.kind === 'later tables' && r.to === name && r.by === state.user)))) out.push('tables made later do not get them');
  const more = state.rights.filter((r) => r.option || r.kind === 'column' || r.kind === 'function' || (r.kind === 'table' && !API.includes(r.to)));
  if (more.length) out.push(`${more.length} right(s) more, such as ${key(more[0])}`);
  return out.filter(Boolean);
}

/**
 * For a day before the closing, inside a transaction. Only reads. What cannot be read is UNKNOWN, and is never
 * taken for good; what is read is a rule or a setting, and only doing it proves it.
 */
async function allowed(old, state) {
  const ask = async (sql) => {
    await old.query('savepoint asked');
    try { return (await old.query(sql)).rows; } catch (err) {
      if (!/^[0-9A-Z]{5}$/.test(err.code || '')) throw err;
      await old.query('rollback to savepoint asked');
      return null;
    }
  };
  const lines = [];
  const say = (what, is) => lines.push(`${what}: ${is ?? 'UNKNOWN, it could not be read'}`);
  const version = (await ask("select current_setting('server_version') as is"))?.[0]?.is;
  const major = parseInt(version, 10) || 0;
  say('Postgres', version && `${version}. ${major === parseInt(ASKED, 10) ? `A hosted Supabase of the same main version (${ASKED}) was tried` : `UNKNOWN what it allows: only ${ASKED} was tried`}`);
  const set = {};
  for (const name of SUPABASE) {
    set[name] = (await ask(`select current_setting(${literal(name)}, true) as is`))?.[0]?.is;
    say(`Supabase's setting ${name}`, set[name] === '' ? 'empty' : set[name]);
  }
  const owners = await ask(`select pg_get_userbyid(c.relowner)::text as is, count(*)::int as n from pg_class c where ${inPublic} group by 1 order by 2 desc, 1`);
  say('The tables and views of public belong to', owners && (owners.map((o) => `${o.is} (${o.n})`).join(', ') || 'nobody, there is none'));
  const me = (await ask(`select rolsuper as super, rolcreaterole as makes, rolbypassrls as past, ${major >= 15 ? "has_parameter_privilege(current_user, 'session_replication_role', 'SET')" : 'false'} as may from pg_roles where rolname = current_user`))?.[0];
  // It names a group on a hosted project, and `postgres` is a member of it.
  const chosen = set[SUPABASE[0]] && (await ask(`select exists (select 1 from pg_roles where rolname = ${literal(set[SUPABASE[0]])} and pg_has_role(current_user, oid, 'member')) as is`))?.[0]?.is;
  const theirs = (set[SUPABASE[2]] || '').split(',').map((x) => x.trim().replace(/\*$/, ''));
  const listed = (set[SUPABASE[1]] || '').split(',').map((x) => x.trim()).includes('session_replication_role');
  say(`May ${state.user} make a login that goes past the row rules (bypassrls)`, me && (me.super ? 'yes, it is a superuser' : !me.makes ? 'NO, it may not make a login' : major >= 16 && me.past ? 'yes, by Postgres\'s rules' : 'UNKNOWN, the rights do not say it'));
  say(`May ${state.user} switch off links and triggers for such a login (alter role … set session_replication_role)`, me && (me.super || me.may ? 'yes, by its rights' : chosen && listed ? 'yes, by Supabase\'s settings' : 'UNKNOWN, neither the rights nor the settings say it'));
  const logins = await ask(LOGINS);
  say(`Logins that may write in public, beside ${state.user}, the API's and Supabase's superuser`, logins && (logins.map((l) => `${l.role} (${l.super ? 'a SUPERUSER, which no line closes' : `${l.n} table(s), ${theirs.includes(l.role) ? 'one of Supabase\'s own' : 'NOT KNOWN: find out whose it is'}`})`).join(', ') || 'none'));
  const other = owners && unusual(state, owners.reduce((n, o) => n + o.n, 0));
  say('The lines for a lost file (ANSWERS.md, 22) would give back', other && (other.length ? `NOT what is there now: ${other.join('; ')}. Take good care of the file and the snippet` : 'the rights that are there now'));
  return lines;
}

/** Who is signed in as the sender. Where Postgres does not show us an address or a time, it says so. */
const SIGNED_IN = `select 'session ' || pid || ' (from ' || coalesce(host(client_addr), 'an address that is not shown') || ', program ' || coalesce(nullif(left(application_name, 40), ''), 'without a name')
    || ', since ' || coalesce(to_char(backend_start at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' India', 'a time that is not shown') || ')' as is from pg_stat_activity where usename = '${SENDER}' order by pid`;
/**
 * The sender's login on this side: { how, why }, in words, or null when there is none. Who is signed in with it can write
 * in the closed database, and Postgres cannot tell the sender from a stranger with its password. So its sessions are
 * printed, and they count as right only while a way back runs. `runs()`: true, false, or null when nobody can say.
 */
async function senders(old, runs) {
  const its = await holds(old);
  if (!its) return null;
  const why = its.more.length ? [tooMuch(its.more)] : [];
  const { rows: open } = await old.query(SIGNED_IN);
  if (!open.length) {
    return { why, how: its.login ? `LEFT OVER? The login ${SENDER} of the way back's sender may still write, and nobody is signed in with it. That is right only before back.js start, or while the sender stands still (node scripts/database-copy/back.js status). Otherwise: ${MAKE} --away`
      : `The login ${SENDER} is still there, and can no longer sign in. What keeps it: ${MAKE} --away` };
  }
  const on = await runs();
  if (!on) why.push(`${SENDER} is signed in, and ${on === false ? 'no way back runs' : 'whether a way back runs is not known'}`);
  return { why, how: `Signed in as ${SENDER}, and may write: ${some(open.map((o) => o.is))}. That is right only while a way back runs, and only for the sender itself: one session, for a moment two. ${on ? 'A way back runs. Is each of them the sender?' : on === false ? 'NO WAY BACK RUNS.' : 'Whether one runs is NOT KNOWN here: DATABASE_URL, the new database, is not set or did not answer.'} If one is not yours, shut the login out: ${MAKE} --away --also-open` };
}

async function stillOpen(old, runs = async () => null) {
  const { rows: [is] } = await old.query(LOCKS);
  const why = [];
  if (!is.closed && !is.logins) why.push(`${SETTING} is not on for the whole database, nor for the logins that could write`);
  const { rows: writers } = await old.query(WRITERS);
  const locks = locksOf(is, writers);
  const closing = locks.some(Boolean); // with neither on it is open by the rights alone: then nothing is tried, and this only reads
  const others = excepted(is.still, writers);
  if (others.length) why.push(`the login(s) ${others.join(', ')} may write without being asked`);
  if (writers.length) why.push(`${some(writers.map((w) => (w.n ? `${w.role} has the right to write in ${w.n} table(s), such as ${w.such}` : `${w.role} may act as ${w.such}`)))}`);
  const { rows: functions } = await old.query(FUNCTIONS);
  if (functions.length) why.push(`${functions.length} function(s) write with their owner's rights for whoever calls them: ${some(functions.map((f) => `${f.name} (${f.roles.join(', ')})`))}`);
  const { rows: beside } = await old.query(outside(false));
  if (beside.length) why.push(`${beside.length} thing(s) in another schema write in public with their owner's rights: ${named(beside)}`);
  const [tried, blind] = [[], []];
  for (const name of closing ? is.api || [] : []) {
    const got = await tryAs(old, name);
    if (!got) { blind.push(name); continue; }
    tried.push(name);
    if (got.open.length) why.push(`tried as ${name}: a write was let in, in ${got.open.length} table(s), such as ${got.open[0]}`);
    if (got.odd.length) why.push(`tried as ${name}, and it is not known for ${some(got.odd)}`);
  }
  const { rows: writing } = closing ? await old.query(WRITING) : { rows: [] };
  if (writing.length) why.push(`${some(writing.map((w) => w.is))} wrote before and is not done. It ends by itself, or a person ends it; then run this again`);
  const sender = await senders(old, runs);
  if (sender) why.push(...sender.why);
  const { rows: owners } = closing ? await old.query(OWNERS) : { rows: [] };
  const how = [!is.api ? 'This database has none of the API\'s roles, so only the rights were read.'
    : !closing ? 'Nothing was tried, only read: neither of the two locks is on.' : [tried.length && `TRIED as ${tried.join(', ')}: a write in every table of public, with no row and rolled back.`,
      blind.length && `NOT TRIED, only the rights were read, for ${blind.join(', ')}: this login may not act as it.`].filter(Boolean).join(' '),
  owners.length && `Open now with the login that may still write: ${some(owners.map((o) => o.is))}. One from before the closing writes without being asked. If it is not yours, end it: select pg_terminate_backend(<number>);`, sender?.how].filter(Boolean).join('\n');
  return { whole: is.closed, locks, sender: Boolean(sender), why: why.length ? `${FIRST} (${why.join('; ')}), so a booking there would be lost` : null, how };
}

/** What two states do not have in common: { gone, more }, each a right in words. */
function changed(saved, now) {
  const [was, is] = [saved, now].map((s) => new Set([...s.rights.map(key),
    ...Object.entries(s.readOnly).map(([of, value]) => `${SETTING} of ${of}: ${value ?? 'not set'}`)]));
  return { gone: [...was].filter((k) => !is.has(k)), more: [...is].filter((k) => !was.has(k)) };
}

/** Of these rights, what they were given on or to that is not there any more: [names]. */
async function dropped(old, rights) {
  const names = (list) => [...new Set(list)];
  const { rows } = await old.query({ text: `select n as is from unnest($1::text[]) n where to_regclass(n) is null
    union all select n from unnest($2::text[]) n where not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and format('public.%I(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) = n)
    union all select n from unnest($3::text[]) n where not exists (select 1 from pg_roles where rolname = n)`,
  values: [names(rights.filter((r) => ['table', 'column'].includes(r.kind)).map((r) => r.name)), names(rights.filter((r) => r.kind === 'function').map((r) => r.name)), names(rights.map((r) => r.to).filter((r) => r !== EVERYBODY))] });
  return rows.map((r) => r.is);
}

async function openAgain(old, saved) {
  const now = await readState(old);
  const { more } = changed(saved, now);
  let { gone } = changed(saved, now);
  const without = gone.length ? await dropped(old, saved.rights) : [];
  if (without.length) ({ gone } = changed({ ...saved, rights: saved.rights.filter((r) => !without.includes(r.name) && !without.includes(r.to)) }, now));
  if (!gone.length && !more.length) return { why: null, without };
  return { without, why: `the old side does not have the rights it had on ${saved.at} (UTC)${gone.length ? `. MISSING ${gone.length}: ${some(gone, 20)}` : ''}${more.length ? `. NOT THERE BEFORE ${more.length}: ${some(more, 20)}` : ''}` };
}

module.exports = { API, STORAGE, command, neither, allowed, unusual, readState, linesOf, fileOf, readFile, stillOpen, lasting, openAgain, changed };
