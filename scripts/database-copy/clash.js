/**
 * Why the copy stopped, from the new database's own log (story 2.1, criterion 6): for when stuck.js finds
 * nothing, and for the proofs, which compare the two.
 *
 * Postgres writes the reason only there: the line, the column and the value, which can be an
 * email. So the log is read here and nothing of it is printed: only the table, the kind of
 * trouble, and names of columns and rules. The row's id comes from the old database (rowOf).
 *
 *   readLog(where)         the last part of the log, as text
 *   troubles(text)         the copy's errors in it, oldest first
 */
const fs = require('fs');
const { spawnSync } = require('child_process');
const { Say, q, TABLES, keyColumn } = require('./sides');

const MOST = 32 * 1024 * 1024;
function command(name, args, what) {
  const r = spawnSync(name, args, { encoding: 'utf8', timeout: 60000, maxBuffer: MOST });
  if (r.error?.code === 'ENOENT') throw new Say(`the server log could not be read: this machine does not have the ${name} command. ANSWERS.md, 10, says how to read it from another one`);
  // What the command said is not passed on: it may be part of the log.
  if (r.error || r.status !== 0) throw new Say(`the server log could not be read (${what}${r.error ? `, ${r.error.code}` : `, exit code ${r.status}`})`);
  return r;
}

/** COPY_LOG → text. container: a container on this machine; rds: AWS's own command; file: a downloaded log. */
function readLog(where) {
  const [, kind, name] = /^(container|rds|file):(.+)$/.exec(where || '') || [];
  if (!kind) throw new Say('COPY_LOG is not set, or is not container:<name>, rds:<instance> or file:<path>');
  if (kind === 'file') {
    try { return fs.readFileSync(name, 'utf8').slice(-MOST); } catch (err) { throw new Say(`the server log could not be read (${err.code})`); }
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Say('the name in COPY_LOG is not a name');
  if (kind === 'container') {
    const r = command('docker', ['logs', '--tail', '4000', name], 'docker logs');
    return `${r.stdout}\n${r.stderr}`;
  }
  // The newest two files: RDS begins a new one every hour. Without a starting token AWS answers
  // the last part of a file (docs: "Downloading a database log file", Amazon RDS User Guide).
  const listed = command('aws', ['rds', 'describe-db-log-files', '--db-instance-identifier', name, '--output', 'json'], 'aws rds describe-db-log-files');
  let files;
  try { files = JSON.parse(listed.stdout).DescribeDBLogFiles; } catch (_) { throw new Say('the server log could not be read (the list of files is not readable)'); }
  return files.filter((f) => /postgresql\.log/.test(f.LogFileName) && !/\.(csv|json)$/.test(f.LogFileName)).sort((a, b) => a.LastWritten - b.LastWritten).slice(-2)
    .map((f) => command('aws', ['rds', 'download-db-log-file-portion', '--db-instance-identifier', name, '--log-file-name', f.LogFileName, '--output', 'text'], 'aws rds download-db-log-file-portion').stdout).join('\n');
}

/**
 * The log's messages: [{ at, level, message, DETAIL, CONTEXT }]. A message that has more than one
 * line goes on with a tab. Any log_line_prefix with the process number works: the container's
 * "2026-12-23 10:00:00.000 UTC [123] " and RDS's "2026-12-23 10:00:00 UTC::@:[123]:".
 */
function entries(text) {
  const open = new Map();
  const out = [];
  let last = null;
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\S* ?.*?\[(\d+)\]:?\S*? ?(LOG|ERROR|FATAL|PANIC|WARNING|DETAIL|HINT|CONTEXT|STATEMENT|QUERY|LOCATION|NOTICE|INFO|DEBUG\d?): {1,2}(.*)$/.exec(line);
    if (!m) {
      if (last && line.startsWith('\t')) last.entry[last.part] += `\n${line.slice(1)}`;
      else last = null;
      continue;
    }
    const [, at, pid, word, rest] = m;
    if (/^(DETAIL|HINT|CONTEXT|STATEMENT|QUERY|LOCATION)$/.test(word)) {
      const entry = open.get(pid);
      if (entry) { entry[word] = rest; last = { entry, part: word }; } else last = null;
    } else {
      const entry = { at, pid, level: word, message: rest };
      open.set(pid, entry);
      out.push(entry);
      last = { entry, part: 'message' };
    }
  }
  return out;
}

const NAMES = '"?([a-z_][a-z0-9_]*)"?';
/** Kinds of trouble. `in` finds one; `also` keeps names it holds, never a value. */
const KINDS = [
  { kind: 'rule', in: new RegExp(`^duplicate key value violates unique constraint ${NAMES}`), also: ['rule'] },
  { kind: 'value', in: /^invalid (?:input syntax for|byte sequence|value for)|^date\/time field value out of range|^time zone |^malformed /, type: /type ([a-z ]+)/ },
  { kind: 'column', in: /is missing replicated columns?: (.+)$/, also: ['columns'] },
  { kind: 'table', in: /^logical replication target relation .* does not exist/ },
  { kind: 'empty', in: new RegExp(`^null value in column ${NAMES}`), also: ['column'] },
  { kind: 'check', in: /violates check constraint "?([a-z0-9_]+)"?/, also: ['rule'] },
  { kind: 'size', in: /^value too long|^numeric field overflow|^index row (?:size|requires)|out of range/ },
  { kind: 'emptied', in: /^cannot truncate a table referenced in a foreign key/ },
  { kind: 'lost', in: /can no longer (?:get changes|access) (?:from )?replication slot|replication slot "koott_copy" does not exist|slot .* has been invalidated/ },
  { kind: 'login', in: /password authentication failed|no pg_hba\.conf entry|must be (?:superuser|a role) .*replication|permission denied/ },
  { kind: 'hidden', in: /query would be affected by row-level security/ },
  { kind: 'away', in: /could not connect to the publisher|could not receive data from WAL stream|terminating logical replication|could not send data to WAL stream|connection .*(?:closed|refused|reset)|timeout|replication slot .* is active/ },
];

/**
 * The copy's own errors: { at, kind, table, column, rule, columns, does, lsn, first, key }.
 *   lsn     where the old side's transaction ends; first: it stopped during the first load
 *   key     { columns, values } or { column, value }: for finding the row. NEVER to be printed
 */
function troubles(text) {
  return entries(text).filter((e) => ['ERROR', 'FATAL'].includes(e.level)).map((e) => {
    const context = e.CONTEXT || '';
    const live = /processing remote data for replication origin "pg_\d+" during message type "([A-Z ]+)"(?: for replication target relation "public\.([a-z0-9_]+)"(?: column "([a-z0-9_]+)")?)?(?: in transaction \d+,? finished at ([0-9A-F]+\/[0-9A-F]+))?/.exec(context);
    const load = /^COPY ([a-z0-9_]+), line \d+(?:, column ([a-z0-9_]+))?/m.exec(context);
    const found = KINDS.map((k) => [k, k.in.exec(e.message)]).find(([, m]) => m);
    // Everything else in the log is somebody else's: an app's own mistake, a wrong password.
    const ours = live || (load && TABLES.includes(load[1])) || (found && ['lost', 'away', 'hidden', 'column', 'table'].includes(found[0].kind) && !e.STATEMENT)
      || (found && found[0].kind === 'login' && /publisher/.test(e.message));
    if (!ours) return null;
    const [k, m] = found || [{ kind: 'other' }, []];
    const named = /relation "public\.([a-z0-9_]+)"/.exec(e.message);
    const t = { at: e.at, kind: k.kind, table: live?.[2] || load?.[1] || named?.[1] || null, column: live?.[3] || load?.[2] || null, lsn: live?.[4] || null, first: Boolean(load), does: live?.[1] || null };
    if (k.also?.[0] === 'rule') [, t.rule] = m;
    if (k.also?.[0] === 'column') [, t.column] = m;
    if (k.also?.[0] === 'columns') t.columns = [...m[1].matchAll(/"([^"]+)"/g)].map((c) => c[1]);
    const key = /^Key \((.+?)\)=\(([\s\S]*)\) (?:already exists|is duplicated)/.exec(e.DETAIL || '');
    if (key) t.key = { columns: key[1].split(', ').map((c) => c.replace(/"/g, '')), text: key[2] };
    const value = /^invalid input syntax for type [a-z ]+: "([\s\S]*)"$/.exec(e.message);
    if (value && t.column) t.key = { columns: [t.column], text: value[1] };
    return t;
  }).filter(Boolean);
}

/** Does this row of the old side hold the values the log named? */
const holds = (row, key) => key.columns.every((c) => c in row) && key.columns.map((c) => row[c] ?? 'null').join(', ') === key.text;

/**
 * The id of the old side's row the trouble is about, or null when it cannot be said for sure.
 * `transaction` is the waiting one (changes.js); without it, in the first load, the old table is asked.
 */
async function rowOf(trouble, transaction, old) {
  if (transaction) {
    const does = { INSERT: 'added', UPDATE: 'changed', DELETE: 'deleted', TRUNCATE: 'emptied' }[trouble.does];
    const there = transaction.changes.filter((c) => c.table === trouble.table && (!does || c.does === does));
    const same = trouble.key ? there.filter((c) => holds(c.row, trouble.key)) : [];
    const ids = [...new Set((same.length ? same : there).map((c) => c.id))];
    // A new column or a missing table stops at the first row of the table.
    return ids.length === 1 || ['column', 'table'].includes(trouble.kind) ? ids[0] ?? null : null;
  }
  if (!trouble.key || !TABLES.includes(trouble.table)) return null;
  const { rows } = await old.query(`select ${q(keyColumn(trouble.table))}::text as id from public.${q(trouble.table)}
    where concat_ws(', ', ${trouble.key.columns.map((c) => `coalesce(${q(c)}::text, 'null')`).join(', ')}) = $1 limit 2`, [trouble.key.text]);
  return rows.length === 1 ? rows[0].id : null;
}

/** The new side's rows in the way of a unique rule: ids only. */
async function inTheWay(trouble, fresh) {
  if (trouble.kind !== 'rule' || !trouble.key) return [];
  const { rows } = await fresh.query(`select ${q(keyColumn(trouble.table))}::text as id from public.${q(trouble.table)}
    where concat_ws(', ', ${trouble.key.columns.map((c) => `coalesce(${q(c)}::text, 'null')`).join(', ')}) = $1 limit 5`, [trouble.key.text]);
  return rows.map((r) => r.id);
}

module.exports = { readLog, entries, troubles, rowOf, inTheWay };
