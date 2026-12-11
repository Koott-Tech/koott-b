#!/usr/bin/env node
/**
 * `npm run check:migrations` (story 13.4c; AD-14, AD-16): the migrations folder's own CI gate.
 * Reads files only; needs no database.
 *
 *   node scripts/check-migrations.js [dir]     dir defaults to supabase/migrations
 *
 * It fails (exit 1, one line per problem) when:
 *   - anything in the folder is not a file named NNNN_snake_name.sql (a stray file, a folder,
 *     a query kept beside the migrations: those go in supabase/snippets/);
 *   - two files share a number, except the 0003 pair that predates the ledger and keeps its
 *     names (renaming either would look like a new file to every database that has it);
 *   - a file numbered after RLS_CHECK_AFTER creates a table without enabling row level
 *     security on it in the same file (AD-14). Files up to RLS_CHECK_AFTER are not read for
 *     this: 0001 turns RLS on in a loop a scan cannot follow, and RLS on every existing table
 *     is story 11.2's (SB-25).
 */
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const NAME = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;
/** The one shared number allowed: both files exist on databases under these names. */
const ALLOWED_SHARED = Object.freeze({ '0003': ['0003_discount_coupons.sql', '0003_psychologist_card_intro.sql'] });
/** The last file present when the check started (story 13.4c); later files get the RLS check. */
const RLS_CHECK_AFTER = 43;

/** SQL without comments or string literals, lower-cased, whitespace collapsed. */
function normalise(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gi, ' ') // function bodies and other dollar quotes
    .replace(/'(?:[^']|'')*'/g, "''")
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

const IDENT = '(?:"[^"]+"|[a-z_][a-z0-9_$]*)';
const QUALIFIED = `(${IDENT}(?:\\s*\\.\\s*${IDENT})?)`;

/** schema.table, with public for an unqualified name and quotes removed. */
function tableKey(raw) {
  const parts = raw.split('.').map((p) => p.trim().replace(/^"|"$/g, ''));
  return parts.length === 1 ? `public.${parts[0]}` : `${parts[0]}.${parts[1]}`;
}

/** Tables a file creates (temporary tables excluded: they vanish with the session). */
function createdTables(sql) {
  const text = normalise(sql);
  const re = new RegExp(`\\bcreate\\s+(?:(?:global|local)\\s+)?(temp|temporary|unlogged)?\\s*table\\s+(?:if\\s+not\\s+exists\\s+)?${QUALIFIED}`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    if (m[1] === 'temp' || m[1] === 'temporary') continue;
    out.push(tableKey(m[2]));
  }
  return [...new Set(out)];
}

/** Tables a file enables row level security on. */
function rlsEnabled(sql) {
  const text = normalise(sql);
  const re = new RegExp(`\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${QUALIFIED}\\s+(?:force|enable)\\s+row\\s+level\\s+security`, 'g');
  const out = new Set();
  let m;
  while ((m = re.exec(text))) out.add(tableKey(m[1]));
  return out;
}

/** Every problem in a migrations folder: [string]. Empty means it passes. */
function checkMigrations(dir = MIGRATIONS_DIR) {
  const problems = [];
  const byNumber = new Map();
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));

  entries.forEach((entry) => {
    const m = NAME.exec(entry.name);
    if (!entry.isFile() || !m) {
      problems.push(`${entry.name}: not a migration (NNNN_snake_name.sql); queries and notes go in supabase/snippets/`);
      return;
    }
    const list = byNumber.get(m[1]) || [];
    list.push(entry.name);
    byNumber.set(m[1], list);

    if (Number(m[1]) > RLS_CHECK_AFTER) {
      const sql = fs.readFileSync(path.join(dir, entry.name), 'utf8');
      const enabled = rlsEnabled(sql);
      createdTables(sql).filter((t) => !enabled.has(t)).forEach((t) => {
        problems.push(`${entry.name}: creates ${t} without "alter table ${t} enable row level security" in the same file (AD-14)`);
      });
    }
  });

  byNumber.forEach((names, number) => {
    if (names.length < 2) return;
    const allowed = ALLOWED_SHARED[number];
    const sorted = [...names].sort();
    if (allowed && sorted.length === allowed.length && sorted.every((n, i) => n === allowed[i])) return;
    problems.push(`number ${number} is used by ${names.length} files: ${names.join(', ')} (new numbers are unique, AD-16)`);
  });
  return problems;
}

module.exports = { checkMigrations, createdTables, rlsEnabled, RLS_CHECK_AFTER, ALLOWED_SHARED };

if (require.main === module) {
  const dir = process.argv[2] ? path.resolve(process.argv[2]) : MIGRATIONS_DIR;
  const problems = checkMigrations(dir);
  if (problems.length) {
    problems.forEach((p) => console.log(`FAIL ${p}`));
    console.log(`check:migrations failed: ${problems.length} problem(s) in ${path.relative(process.cwd(), dir) || dir}`);
    process.exit(1);
  }
  const count = fs.readdirSync(dir).length;
  console.log(`check:migrations ok: ${count} files, numbers unique (0003 pair allowed), new tables have RLS (after ${String(RLS_CHECK_AFTER).padStart(4, '0')})`);
}
