/**
 * The notes: how a change must go out (story 9.2, criteria 3 and 5a). One JSON file each in
 * deploy/release/notes, written with the change and committed beside it: <date>-<name>.json.
 *
 *   story, why       which story, and in plain words why it needs care. Shown on the approval page
 *   migrations       the files it is about, without .sql
 *   swap             "stop old first" (old and new must never run together) | "may run side by side"
 *   backIsSafe       true, or false with backWhy and decides (who says what happens then)
 *   site             { needs: a koott-f commit or null, order: "together" | "site first" | "api first" }.
 *                    needs: null with needsWhy means "not known yet", and nothing goes out until it is
 *   settings         names that must be set first; "site:NAME" for one of the site's
 *   before, after    what a person does. Shown on the approval page
 *   oldWorks         why the version now running goes on working, when a migration drops, renames or
 *                    retypes something; without it, pause: true stops the old version before the
 *                    database is changed
 *
 * A note whose swap is "stop old first" also forbids any later way of releasing without a pause.
 */
const SWAPS = ['stop old first', 'may run side by side'];
const ORDERS = ['together', 'site first', 'api first'];
const FOLDER = 'deploy/release/notes/';

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isList = (v) => Array.isArray(v) && v.every(isText);

/** What is wrong with the form of one note, in words. */
function wrongWith(note) {
  const out = [];
  const need = (ok, what) => { if (!ok) out.push(what); };
  need(isText(note.story) && isText(note.why), 'story and why must be written');
  need(SWAPS.includes(note.swap), `swap must be one of: ${SWAPS.join(', ')}`);
  need(typeof note.backIsSafe === 'boolean', 'backIsSafe must be true or false');
  need(note.backIsSafe !== false || (isText(note.backWhy) && isText(note.decides)), 'backIsSafe: false needs backWhy and decides');
  for (const f of ['migrations', 'settings', 'before', 'after']) need(note[f] === undefined || isList(note[f]), `${f} must be a list of texts`);
  if (note.site !== undefined) {
    need(ORDERS.includes(note.site?.order), `site.order must be one of: ${ORDERS.join(', ')}`);
    need(note.site?.needs === null ? isText(note.site.needsWhy) : /^[0-9a-f]{7,40}$/.test(note.site?.needs || ''), 'site.needs must be a commit, or null with needsWhy');
  }
  need(note.oldWorks === undefined || isText(note.oldWorks), 'oldWorks must say why');
  need(note.pause === undefined || note.pause === true, 'pause is true or left out');
  const unknown = Object.keys(note).filter((k) => !['story', 'why', 'migrations', 'swap', 'backIsSafe', 'backWhy', 'decides', 'site', 'settings', 'before', 'after', 'oldWorks', 'pause'].includes(k));
  need(!unknown.length, `not a field of a note: ${unknown.join(', ')}`);
  return out;
}

/** SQL without its comments. The way back is often written in one. */
const bare = (sql) => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--.*$/gm, ' ');

/** What in a migration can break the version that is still running. */
const RISKY = [
  [/\bdrop\s+(table|column|view)\b/i, 'takes something away'],
  [/\brename\s+(to|column|constraint)\b/i, 'renames something'],
  [/\balter\s+(column\s+)?\w+\s+(set\s+data\s+)?type\b/i, 'changes the type of a column'],
  [/\bset\s+not\s+null\b/i, 'makes a column required'],
];
const risksOf = (sql) => RISKY.filter(([re]) => re.test(bare(sql))).map(([, what]) => what);

/** One new column, table or function of these files, newest first: what PostgREST is asked for. Null: nothing new. */
function newThing(files) {
  for (const { sql } of [...files].reverse()) {
    const text = bare(sql);
    for (const [, table, rest] of text.matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?(\w+)([^;]*)/gi)) {
      const column = /\badd\s+column\s+(?:if\s+not\s+exists\s+)?(\w+)/i.exec(rest);
      if (column) return `${table}.${column[1]}`;
    }
    const table = /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(\w+)/i.exec(text);
    if (table) return table[1];
    for (const [, name, returns] of text.matchAll(/\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(\w+)\s*\([^)]*(?:\([^)]*\)[^)]*)*\)\s*returns\s+(\w+)/gi)) {
      if (returns.toLowerCase() !== 'trigger') return `${name}()`;
    }
  }
  return null;
}

/**
 * While the database copy runs, a change to a copied table could stop it or the way back, so
 * answers.js or newColumns.js in scripts/production-upgrade must have an answer for it.
 */
function unansweredForTheCopy(files, { copied, answers }) {
  const known = answers.flatMap((g) => g.differences);
  return files.flatMap(({ name, sql }) => [...bare(sql).matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?(\w+)([^;]*)/gi)]
    .filter(([, table]) => copied.includes(table))
    .flatMap(([, table, rest]) => {
      const columns = [...rest.matchAll(/\b(?:add|alter|drop)\s+column\s+(?:if\s+(?:not\s+)?exists\s+)?(\w+)/gi)].map((m) => `${table}.${m[1]}`);
      return (columns.length ? columns : [table]).filter((what) => !known.some((d) => new RegExp(`\\b${what.replace('.', '\\.')}\\b`).test(d)));
    })
    .map((what) => `${name} changes ${what}`));
}

/**
 * What the notes of one release mean together: { problems, order, pause, back, stopOldFirst }.
 *   notes     [{ file, note }] in force for this release
 *   named     the migrations that any note in the commit names
 *   waiting   [{ name, sql }] not yet in the database
 */
function together(notes, { waiting = [], named = new Set() } = {}) {
  const problems = notes.flatMap(({ file, note }) => wrongWith(note).map((w) => `The note ${file} is not right: ${w}.`));
  const all = notes.map((n) => n.note);
  waiting.filter((m) => !named.has(m.name)).forEach((m) => problems.push(`No note names the database change ${m.name}, so nobody has said how it must go out.`));
  for (const m of waiting) {
    const risks = risksOf(m.sql);
    const answered = all.some((n) => (n.migrations || []).includes(m.name) && (n.oldWorks || n.pause));
    if (risks.length && !answered) problems.push(`The database change ${m.name} ${risks.join(' and ')}, which can break the version now running. Its note must say why that goes on working (oldWorks), or accept a pause (pause: true).`);
  }
  all.filter((n) => n.site && n.site.needs === null).forEach((n) => problems.push(`${n.story}: the site's commit it needs is not known yet. ${n.site.needsWhy}`));
  const orders = new Set(all.map((n) => n.site?.order));
  const pause = all.some((n) => n.pause);
  if (orders.has('site first') && orders.has('api first')) problems.push('One note wants the site first and another the API first. They cannot go out in one release as they are.');
  if (orders.has('site first') && pause) problems.push('One note wants the site first, and another needs the old API stopped before the database is changed. They cannot go out in one release as they are.');
  const unsafe = all.filter((n) => n.backIsSafe === false);
  return {
    problems,
    order: orders.has('site first') ? 'site first' : 'api first',
    pause,
    stopOldFirst: all.some((n) => n.swap === 'stop old first'),
    back: unsafe.length ? { safe: false, why: unsafe.map((n) => n.backWhy).join(' '), decides: [...new Set(unsafe.map((n) => n.decides))].join(' and ') } : { safe: true },
  };
}

/** Files that are not in the image: a change to them alone needs no note. Anything else counts. */
const NOT_RUNNING = [/^__tests__\//, /^deploy\//, /^\.github\//, /^infra\//, /^scripts\/image-check\//, /\.md$/, /^nodemon\.json$/, /^\.gitignore$/];
const runs = (file) => !NOT_RUNNING.some((re) => re.test(file));

module.exports = { FOLDER, SWAPS, ORDERS, wrongWith, risksOf, newThing, unansweredForTheCopy, together, runs };
