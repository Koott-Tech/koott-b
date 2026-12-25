/**
 * Every table and column of the database stands in the list of a client's data (story 5.8,
 * support/clientData.cjs): what stays, what is emptied, what is deleted when a client is. A migration
 * that adds a column has to say so there; a column that stays has to be in the database's list too.
 */
const { KEPT, DELETED, MIXED, NOT_CLIENT } = require('./support/clientData.cjs');
const { migrationFiles, readColumns } = require('./support/migrationColumns.cjs');

const split = (text) => String(text || '').split(' ').filter(Boolean);
const listed = {};
const put = (table, columns) => { (listed[table] = listed[table] || []).push(...columns); };
Object.entries(KEPT).forEach(([t, k]) => put(t, [...split(k.keep), ...split(k.empty), ...Object.keys(k.part || {})]));
Object.entries(DELETED).forEach(([t, k]) => put(t, split(k.columns)));
Object.entries(MIXED).forEach(([t, k]) => put(t, [...split(k.change), ...split(k.rest)]));
Object.entries(NOT_CLIENT).forEach(([t, columns]) => put(t, split(columns)));

/** What `tables` has and the list does not, as table.column. */
const missing = (tables) => Object.entries(tables).flatMap(([t, columns]) => columns.filter((c) => !(listed[t] || []).includes(c)).map((c) => `${t}.${c}`));

const files = migrationFiles();
const sql = files.find((f) => f.name.startsWith('0080_')).sql;
/** The function's own text, as the migrations have it last. */
const body = (name) => files.map((f) => f.sql).join('\n').split(`create or replace function public.${name}(`).pop().split('$$')[1];

test('every column the migrations make is in the list', () => {
  const tables = readColumns(files);
  expect(Object.keys(tables).length).toBeGreaterThan(100);
  expect(missing(tables)).toEqual([]);
});

test('every column that only production has is in the list', () => {
  const { tables } = require('../scripts/production-upgrade/production.json');
  const all = Array.isArray(tables) ? Object.fromEntries(tables.map((t) => [t.name, t])) : tables;
  expect(missing(Object.fromEntries(Object.entries(all).map(([t, v]) => [t, v.columns.map((c) => c.split(' ')[0])])))).toEqual([]);
});

test('no column stands in it twice', () => {
  expect(Object.entries(listed).flatMap(([t, columns]) => columns.filter((c, i) => columns.indexOf(c) !== i).map((c) => `${t}.${c}`))).toEqual([]);
});

test('a new column is noticed, wherever it is added', () => {
  const more = (text) => missing(readColumns([...files, { name: '9999_x.sql', sql: text }]));
  expect(more('alter table public.sessions add column if not exists mood text;')).toEqual(['sessions.mood']);
  expect(more('ALTER TABLE packages ADD COLUMN client_id uuid references clients(id), ADD COLUMN x numeric(10,2);')).toEqual(['packages.client_id', 'packages.x']);
  expect(more('create table public.diaries (id uuid primary key, client_id uuid, constraint a check (id is not null));')).toEqual(['diaries.id', 'diaries.client_id']);
  expect(more('do $$ begin alter table clients add column "Nick" text; end $$;')).toEqual(['clients.nick']);
});

test('the database keeps the columns that the list says, and no other', () => {
  const kept = Object.fromEntries([...body('client_kept_columns').matchAll(/'(\w+)', '([^']+)'/g)].map((m) => [m[1], m[2]]));
  expect(Object.keys(kept).sort()).toEqual(Object.keys(KEPT).sort());
  Object.entries(KEPT).forEach(([t, k]) => {
    const [keep, part = ''] = kept[t].split('|');
    expect([t, split(keep).sort(), split(part).sort()]).toEqual([t, split(k.keep).sort(), Object.keys(k.part || {}).sort()]);
  });
});

test('every table that is emptied of a client is named in the deletion', () => {
  const erase = body('erase_client');
  // They go with a row above them: the login or the task.
  const withAnother = ['users', 'user_sessions', 'task_events'];
  [...Object.keys(DELETED), ...Object.keys(MIXED).filter((t) => split(MIXED[t].change).length)].filter((t) => !withAnother.includes(t))
    .forEach((t) => expect(erase.includes(`public.${t}`) || body('client_text_columns').includes(`"${t}"`) ? t : `${t} is not in erase_client`).toBe(t));
  expect(erase).toMatch(/delete from public\.users where id = p_user/);
});

test('staff\'s texts that are searched are those of the list', () => {
  const searched = JSON.parse(body('client_text_columns').match(/\{[\s\S]*\}/)[0]);
  Object.entries(searched).forEach(([t, columns]) => expect(split(MIXED[t].change)).toEqual(expect.arrayContaining(split(columns))));
});

test('the new tables are closed to the site, and every function to everyone but koott-b', () => {
  ['client_erasures', 'client_erasure_work'].forEach((t) => expect(sql).toContain(`alter table public.${t} enable row level security`));
  const made = [...sql.matchAll(/create or replace function public\.(\w+)\(/g)].map((m) => m[1]);
  expect(made.length).toBeGreaterThan(10);
  made.forEach((f) => expect(sql.split('foreach f in array')[1]).toContain(`'${f}(`));
});
