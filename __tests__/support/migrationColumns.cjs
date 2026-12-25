/**
 * Every table and column the migrations make, read from their text: { table: [column, …] }.
 * Knows `create table`, `alter table … add / drop / rename column` and `drop table`, in capitals too and
 * inside a do-block. A column made only by text put together at run time is not seen here.
 */
const fs = require('fs');
const path = require('path');

const FOLDER = path.join(__dirname, '..', '..', 'supabase', 'migrations');
const NOT_COLUMNS = /^(constraint|primary|unique|foreign|check|exclude|like)\b/i;
const bare = (name) => name.replace(/^public\./i, '').replace(/"/g, '').toLowerCase();

/** Without comments, and with every quoted text emptied: a comma or a bracket in one means nothing. */
function plain(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'|--[^\n]*/g, (m) => (m.startsWith('--') ? ' ' : "''"));
}

/** The text up to the bracket that closes the one at `from`, or up to `end` outside brackets. */
function piece(sql, from, end) {
  let depth = 0;
  for (let i = from; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') { depth -= 1; if (depth === 0 && !end) return sql.slice(from + 1, i); } else if (end && depth === 0 && sql[i] === end) return sql.slice(from, i);
  }
  return sql.slice(from);
}

function parts(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  [...text].forEach((c, i) => {
    if (c === '(') depth += 1;
    if (c === ')') depth -= 1;
    if (c === ',' && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
  });
  return [...out, text.slice(from)].map((p) => p.trim()).filter(Boolean);
}

function readColumns(files) {
  const tables = {};
  for (const { sql: raw } of files) {
    const sql = plain(raw);
    const words = /\b(create\s+table|alter\s+table|drop\s+table)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?((?:"?public"?\.)?"?\w+"?)/gi;
    for (let m = words.exec(sql); m; m = words.exec(sql)) {
      const table = bare(m[2]);
      const kind = m[1].toLowerCase().split(/\s+/)[0];
      const after = m.index + m[0].length;
      if (kind === 'drop') delete tables[table];
      else if (kind === 'create') {
        const open = sql.indexOf('(', after);
        if (/\S/.test(sql.slice(after, open)) || tables[table]) continue; // `create table x as …`, or there already
        tables[table] = parts(piece(sql, open)).filter((p) => !NOT_COLUMNS.test(p)).map((p) => bare(p.split(/\s+/)[0]));
      } else {
        for (const p of parts(piece(sql, after, ';'))) {
          const add = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?("?\w+"?)\s+/i.exec(p);
          const drop = /^drop\s+column\s+(?:if\s+exists\s+)?("?\w+"?)/i.exec(p);
          const rename = /^rename\s+(?:column\s+)?("?\w+"?)\s+to\s+("?\w+"?)/i.exec(p);
          const list = tables[table] || (tables[table] = []);
          if (add && !NOT_COLUMNS.test(add[1]) && !list.includes(bare(add[1]))) list.push(bare(add[1]));
          if (drop) tables[table] = list.filter((c) => c !== bare(drop[1]));
          if (rename && !/^(constraint|to)$/i.test(rename[1])) tables[table] = list.map((c) => (c === bare(rename[1]) ? bare(rename[2]) : c));
        }
      }
    }
  }
  return tables;
}

const migrationFiles = () => fs.readdirSync(FOLDER).filter((f) => f.endsWith('.sql')).sort()
  .map((name) => ({ name, sql: fs.readFileSync(path.join(FOLDER, name), 'utf8') }));

module.exports = { migrationFiles, readColumns };
