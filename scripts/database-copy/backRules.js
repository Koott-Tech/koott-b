/**
 * What the return feed (story 2.3, back.js) may bring to the old side, and what keeps it from ever
 * stopping there. Only rules: nothing here opens a connection, or knows how the rows travel (backWay.js says
 * who carries them). What each part asks of whatever does:
 *
 *   SENT, NOT_SENT      only these columns of each table. A password column is never written on the
 *                       old side, neither on a new row nor on a changed one
 *   ROLES, SENT_ROWS    only users with these six roles
 *   IDENTITY            a change is read by this key (for users the role is in it), and the row on the old
 *                       side is found by its primary key alone
 *   goes(change)        the three above for one change: what is written on the old side, or why nothing is.
 *                       A row the other direction brought is not sent back. Values are text, as the
 *                       database writes them, so no amount passes through a floating number and no date
 *                       through a time zone
 *   heldBack, asOld, razorpayNumber    parts of goes(), each for one row or value by itself
 *   between()           the two structures, before the start: every rule the old side has, the new
 *                       one keeps too, so no value can arrive that the old side refuses. Amounts have
 *                       the same type on both sides; a date is a date on both
 *   GUARD, UNGUARD      what the new database itself does while the feed exists: it refuses what the old
 *                       side could not follow, and writes a Razorpay number where the old side looks for it
 *   namedAs()           how `held` names a column that is not sent. null is a fault: returnFeed.test.js asks it
 *                       for every column of both structures
 *   meant()             which differences are no fault
 *   and always          one transaction of the new side is one of the old, in the same order; links
 *                       and triggers of the old side are not set off; every row the feed writes there
 *                       is marked, so that the copy from old to new can leave it out; the old side gets
 *                       no table, column or trigger of the sender's own
 *
 * What is done with these in the two databases, whatever carries the rows, is in backSides.js.
 */
const { TABLES, PRODUCTION_COLUMNS, Say, q, literal, keyColumn } = require('./sides');
const { TIME_COLUMNS } = require('../production-upgrade/times');
const { factsOf, NONE } = require('../production-upgrade/facts');
const { NEW_COLUMNS } = require('../production-upgrade/newColumns');

/** The roles production's users_role_check allows. between() compares them with the rule itself. */
const ROLES = Object.freeze(['superadmin', 'admin', 'finance', 'psychologist', 'client', 'event_organizer']);
const KNOWN = `(${ROLES.map(literal).join(', ')})`;
/** Closed or changed passwords stay on the new side: the user decided that they are closed there only. */
const NOT_SENT = Object.freeze({ users: ['password_hash'], psychologists: ['password_hash', 'private_note_password_hash'] });
const SENT = Object.freeze(Object.fromEntries(TABLES.map((t) => [t, PRODUCTION_COLUMNS[t].filter((c) => !(NOT_SENT[t] || []).includes(c))])));
/** table → condition a row must meet to be sent. It may use only columns of the row's identity. */
const SENT_ROWS = Object.freeze({ users: `role in ${KNOWN}` });
const IDENTITY = Object.freeze({ users: ['id', 'role'] });
const IDENTITY_INDEX = 'koott_back_identity';
/** The error of the role that may not change. koott-b knows it too: utils/staffRoles.js. */
const ROLE_REFUSED = 'KB023';
/** The tables the content load writes and the old side has (new-load.js, SHARED). */
const KEPT = Object.freeze(['event_pages', 'psychologists']);

/**
 * Columns only the new side has, where a value means that the old system does something Koott stopped here, or
 * lacks something staff need: these rows are named one by one. `when` is SQL, asked on the new side.
 */
const BY_ID = Object.freeze({
  'psychologists.is_active': { when: 'is_active is false', why: 'this therapist is switched off here, and the old system has no such mark: a password that opens it still does. ANSWERS.md, 21' },
  'clients.reminder_whatsapp': { when: 'reminder_whatsapp is false and erased_at is null', why: 'wants no reminders by WhatsApp. The old system reminds everybody' },
  'clients.reminder_email': { when: 'reminder_email is false and erased_at is null', why: 'wants no reminders by email. The old system reminds everybody' },
  'payments.razorpay_payment_id': { when: 'razorpay_payment_id is not null and provider_payment_id is distinct from razorpay_payment_id', why: 'the Razorpay number is not in provider_payment_id, because something else stands there. A refund needs it' },
});
/**
 * How a column of the new side is answered for: 'sent'; 'password' (held names each row that differs); 'table' (the
 * old system has none, or keeps its own: held counts its rows); and for one only the new side has: 'by id' (BY_ID),
 * 'filled' (worked out from the old row at first), 'any value' or 'not the default' (held counts such rows).
 * null: nobody has said, so check.js fails, and held counts its values.
 */
function namedAs(table, column) {
  if (!TABLES.includes(table)) return 'table';
  if (SENT[table].includes(column)) return 'sent';
  if ((NOT_SENT[table] || []).includes(column)) return 'password';
  const name = `${table}.${column}`;
  if (Object.hasOwn(BY_ID, name)) return 'by id';
  return { empty: 'any value', 'default fits': 'not the default', filled: 'filled' }[Object.hasOwn(NEW_COLUMNS, name) && NEW_COLUMNS[name].answer] || null;
}

/** Why the old side does not get this row at all, or null. */
function heldBack(table, row) {
  if (!TABLES.includes(table)) return 'the old system has no such table';
  return table === 'users' && !ROLES.includes(row.role) ? `the old system does not know the role ${row.role}` : null;
}

const TIMES = new Set(TIME_COLUMNS.map(([t, c]) => `${t}.${c}`));
/**
 * One value as the old side keeps it. A time of day is text there, always with seconds: koott-backend looks for
 * 10:30:00 before it lets a client book or move a session (clientController.js), so 10:30 would be overlooked and
 * booked twice. Everything else is the text the database wrote.
 */
function asOld(table, column, value) {
  if (value !== null && typeof value !== 'string') throw new Error(`${table}.${column} must be read as text, or an amount or a time could change`);
  return value !== null && TIMES.has(`${table}.${column}`) && /^\d\d:\d\d$/.test(value) ? `${value}:00` : value;
}

/**
 * What stands in provider_payment_id on the old side, the only place where staff find a payment's Razorpay number for
 * a refund. The new side keeps that in razorpay_payment_id. A number of staff's own stays; `before` is the row's
 * earlier state, for a corrected number. koott_back_number (GUARD) does the same inside the new database.
 */
function razorpayNumber(row, before = null) {
  const own = row.provider_payment_id ?? null;
  const number = row.razorpay_payment_id;
  const ours = !own?.trim() || (before && before.razorpay_payment_id === own);
  return number?.startsWith('pay_') && ours ? number : own;
}

/**
 * What one change of the new side becomes on the old one.
 *
 * @param {object} change  { does: 'added' | 'changed' | 'deleted' | 'emptied', table, id, row, before, was, fromOld }
 *     row      the values, as text or null. Of a deleted row its identity is enough; of a changed one those
 *              that a sender does not know as changed may be left out
 *     before   the identity it had, when that changed (users: { id, role }); `was`: its earlier id
 *     fromOld  true when the other direction brought it
 * @returns {{ does: 'add' | 'change' | 'delete' | 'nothing', key?: string, values?: object, why?: string }}
 */
function goes({ does, table, id, row = {}, before = null, was, fromOld = false }) {
  const nothing = (why) => ({ does: 'nothing', why });
  if (fromOld) return nothing('it came from the old side');
  if (!TABLES.includes(table)) return nothing(heldBack(table, row));
  if (does === 'emptied') throw new Say(`${table} was emptied in one go on the new side, which its guard refuses. Nothing of that is done on the old side`);
  const key = was ?? id;
  let as = does;
  if (table === 'users') {
    const [why, then] = [heldBack(table, row), !heldBack(table, before || row)];
    if (does === 'deleted' ? !then : why) return nothing(why || heldBack(table, before)); // also when it knew the one before: its account is never taken away by this
    if (does === 'changed' && !then) as = 'added';
  }
  if (as === 'deleted') return { does: 'delete', key };
  const columns = SENT[table].filter((c) => c in row);
  if (as === 'added' && columns.length < SENT[table].length) throw new Error(`a new row of ${table} must be whole: ${SENT[table].filter((c) => !(c in row)).join(', ')}`);
  const values = Object.fromEntries(columns.map((c) => [c, asOld(table, c, row[c])]));
  if (table === 'payments' && 'razorpay_payment_id' in row && 'provider_payment_id' in row) values.provider_payment_id = razorpayNumber(row, before);
  return { does: as === 'added' ? 'add' : 'change', key: as === 'added' ? row[keyColumn(table)] : key, values };
}

/**
 * Why a change of the new side could be refused on the old one, in words; [] when none can. Every type,
 * required value, allowed list and unique rule of the old side must be there on the new side too.
 */
function between(old, fresh) {
  const [a, b] = [factsOf(old), factsOf(fresh)];
  const out = [];
  const times = TIME_COLUMNS.map(([t, c]) => `type ${t}.${c}`);
  const roles = [...a.keys()].filter((k) => k.startsWith('check users ') && /\brole\b/.test(k));
  const listed = roles.flatMap((k) => [...k.matchAll(/'([^']+)'/g)].map((m) => m[1])).sort();
  if (roles.length !== 1 || listed.join() !== [...ROLES].sort().join()) out.push('the roles the old side allows are not the six this feed sends');
  for (const t of TABLES) for (const c of PRODUCTION_COLUMNS[t]) if (!a.has(`column ${t}.${c}`)) out.push(`the old side has no column ${t}.${c}`);
  for (const [key, value] of a) {
    const [, kind, table, column] = /^(type|required|unique|check|primary key) ([^ .]+)(?:\.(\S+))?/.exec(key) || [];
    if (!kind || !TABLES.includes(table) || roles.includes(key)) continue;
    const here = b.get(key);
    if (kind === 'type' && !PRODUCTION_COLUMNS[table].includes(column)) out.push(`the old side has a column production.json does not know: ${table}.${column}`);
    else if (kind === 'required' && value === 'no') continue;
    else if (kind === 'required' && (NOT_SENT[table] || []).includes(column)) out.push(`the old side requires ${table}.${column}, and passwords are not sent`);
    else if (here !== value && !(times.includes(key) && value === 'text' && here === 'time without time zone')) out.push(`${key}: ${value} on the old side, ${here ?? NONE} on the new one`);
  }
  return out;
}

// ── What the new database does by itself while the feed exists ───────────────────────────────
const GUARD = [
  // Asked by the row's old and new role, so a user with a role only the new system has changes freely.
  `create or replace function production_upgrade.koott_back_role() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $f$
    begin
      raise exception 'The old system has this account and does not know the role %. While Koott can still go back, this account keeps its role. Make a separate account for the new one.', new.role using errcode = '${ROLE_REFUSED}';
    end $f$`,
  'drop trigger if exists koott_back_role on public.users',
  `create trigger koott_back_role before update of role on public.users for each row
    when (old.role in ${KNOWN} and new.role not in ${KNOWN}) execute function production_upgrade.koott_back_role()`,
  // koott-b keeps a payment's Razorpay number in razorpay_payment_id, which the old side does not have. There it
  // stands in provider_payment_id, the only place where staff find it for a refund. A number of staff's own stays.
  `create or replace function production_upgrade.koott_back_number() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $f$
    begin
      if new.razorpay_payment_id like 'pay\\_%' and (btrim(coalesce(new.provider_payment_id, '')) = '' or (tg_op = 'UPDATE' and new.provider_payment_id = old.razorpay_payment_id)) then
        new.provider_payment_id := new.razorpay_payment_id;
      end if;
      return new;
    end $f$`,
  'drop trigger if exists koott_back_number on public.payments',
  `create trigger koott_back_number before insert or update of razorpay_payment_id, provider_payment_id on public.payments
    for each row execute function production_upgrade.koott_back_number()`,
  // Emptied in one go: the old side would refuse it where tables are linked, and lose its rows where not.
  `create or replace function production_upgrade.koott_back_whole() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $f$
    begin
      raise exception 'While Koott can still go back to the old system, % is not emptied in one go. Delete its rows instead.', tg_table_name using errcode = '55000';
    end $f$`,
  ...TABLES.flatMap((t) => [`drop trigger if exists koott_back_whole on public.${q(t)}`,
    `create trigger koott_back_whole before truncate on public.${q(t)} for each statement execute function production_upgrade.koott_back_whole()`]),
  ...Object.entries(IDENTITY).flatMap(([t, columns]) => [
    `create unique index if not exists ${IDENTITY_INDEX} on public.${q(t)} (${columns.map(q).join(', ')})`,
    `alter table public.${q(t)} replica identity using index ${IDENTITY_INDEX}`]),
];
const UNGUARD = [
  ...Object.keys(IDENTITY).map((t) => `alter table public.${q(t)} replica identity default`),
  `drop index if exists public.${IDENTITY_INDEX}`,
  'drop trigger if exists koott_back_role on public.users',
  ...TABLES.map((t) => `drop trigger if exists koott_back_whole on public.${q(t)}`),
  'drop trigger if exists koott_back_number on public.payments',
  'drop function if exists production_upgrade.koott_back_number()',
  'drop function if exists production_upgrade.koott_back_role()',
  'drop function if exists production_upgrade.koott_back_whole()',
];

/** A difference the comparison found, or what is left of it, without what is meant to differ; null when nothing is. */
function meant({ found, users }) {
  if (found.table === 'users' && found.only === 'new' && users.has(found.id)) return null;
  const columns = found.columns.filter((c) => !(NOT_SENT[found.table] || []).includes(c));
  return found.only || columns.length ? { ...found, columns } : null;
}

module.exports = { ROLES, KNOWN, SENT, NOT_SENT, SENT_ROWS, IDENTITY, ROLE_REFUSED, KEPT, GUARD, UNGUARD, BY_ID, namedAs, heldBack, asOld, razorpayNumber, goes, between, meant };
