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
 *   wayBack          asked while the database copy runs in either direction: does this write a value the old
 *                    system does not know (a new status, a new kind), and what does it do with that? No rule
 *                    of a database would refuse one: the old side takes any word in such a column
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
  need(note.wayBack === undefined || isText(note.wayBack), 'wayBack must say what the old system does with what this writes');
  need(note.pause === undefined || note.pause === true, 'pause is true or left out');
  const unknown = Object.keys(note).filter((k) => !['story', 'why', 'migrations', 'swap', 'backIsSafe', 'backWhy', 'decides', 'site', 'settings', 'before', 'after', 'oldWorks', 'pause', 'wayBack'].includes(k));
  need(!unknown.length, `not a field of a note: ${unknown.join(', ')}`);
  return out;
}

const QUOTED = /(?<![\w$])e'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|(?<![\w$])\$([a-z_]\w*)?\$[\s\S]*?\$\1\$/iy;
/**
 * SQL without its comments (the way back is often written in one) and with its quoted texts empty: a `;` or `--` in one
 * would hide what stands behind it. A quoted name stays, without its marks. What stands between $$ runs too, and so may
 * a text that begins with alter or drop (execute '…'): each follows at the end, as a statement of its own.
 */
function bare(sql) {
  let out = '';
  const more = [];
  for (let i = 0; i < sql.length;) {
    const two = sql.slice(i, i + 2);
    QUOTED.lastIndex = i;
    const quoted = QUOTED.exec(sql)?.[0];
    if (two === '--') { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end; } else if (two === '/*') {
      let depth = 0; // Postgres lets one comment stand in another
      do {
        const mark = sql.slice(i, i + 2);
        const step = { '/*': 1, '*/': -1 }[mark] || 0;
        depth += step;
        i += step ? 2 : 1;
      } while (depth && i < sql.length);
      out += ' ';
    } else if (quoted) {
      i += quoted.length;
      const inside = quoted.replace(/^(\$\w*\$|e?['"])/i, '').replace(/(\$\w*\$|['"])$/, '');
      if (quoted[0] === '"') out += /^\w+$/.test(inside) ? inside : '_';
      else {
        out += "''";
        if (quoted[0] === '$') more.push(bare(inside));
        else if (/^\s*(alter|drop)\b/i.test(inside)) more.push(bare(inside.replaceAll("''", "'")));
      }
    } else { out += sql[i]; i += 1; }
  }
  return [out, ...more].join(' ; ');
}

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
 * What the return feed (scripts/database-copy/backRules.js) could not carry any more: a table, a column or a rule that
 * the old side has and the new one would lose. No answer elsewhere allows it: between() asks for the same when the feed
 * begins, and a release comes later. Its own names only, so what only the new side has may still change. What an SQL
 * text puts together while it runs is not seen here.
 *   old    { table: [columns] } of the old side; `rules`: the names of its rules and unique indexes
 */
function refusedByTheWayBack(files, { old, rules }) {
  const has = (table, column) => Object.hasOwn(old, table) && (!column || old[table].includes(column));
  return files.flatMap(({ name, sql }) => {
    const text = bare(sql).toLowerCase();
    const out = [];
    const no = (what) => out.push(`${name} ${what}`);
    for (const [, tables] of text.matchAll(/\bdrop\s+table\s+(?:if\s+exists\s+)?([^;]*)/g)) tables.split(',').map((t) => t.trim().split(/\s/)[0].replace(/^public\./, '')).filter((t) => has(t)).forEach((t) => no(`takes the table ${t} away`));
    for (const [, dropped] of text.matchAll(/\bdrop\s+index\s+(?:concurrently\s+)?(?:if\s+exists\s+)?([^;]*)/g)) dropped.split(',').map((i) => i.trim().split(/\s/)[0].replace(/^public\./, '')).filter((i) => rules.includes(i)).forEach((i) => no(`takes the rule ${i} away`));
    for (const [, table, rest] of text.matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?(\w+)([^;]*)/g)) {
      if (!has(table)) continue;
      if (/\brename\s+to\b/.test(rest)) no(`gives the table ${table} another name`);
      if (/^\s*set\s+schema\b/.test(rest)) no(`moves the table ${table} to another schema`);
      if (/\breplica\s+identity\b/.test(rest)) no(`changes by what the feed finds a row of ${table}`);
      for (const [, c] of rest.matchAll(/\brename\s+(?:column\s+)?(?!to\b|constraint\b|column\b)(\w+)\s+to\b/g)) if (has(table, c)) no(`gives ${table}.${c} another name`);
      for (const [, c] of rest.matchAll(/\bdrop\s+(?:column\s+)?(?:if\s+exists\s+)?(?!constraint\b|column\b|if\b)(\w+)/g)) if (has(table, c)) no(`takes ${table}.${c} away`);
      for (const [, c, how] of rest.matchAll(/\balter\s+(?:column\s+)?(?!column\b)(\w+)\s+((?:set\s+data\s+)?type|drop\s+not\s+null)\b/g)) if (has(table, c)) no(how.startsWith('drop') ? `lets ${table}.${c} be empty` : `changes the type of ${table}.${c}`);
      for (const [, c] of rest.matchAll(/\bdrop\s+constraint\s+(?:if\s+exists\s+)?(\w+)/g)) if (rules.includes(c)) no(`takes the rule ${c} of ${table} away`);
    }
    return [...new Set(out)];
  });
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

module.exports = { FOLDER, SWAPS, ORDERS, wrongWith, risksOf, newThing, unansweredForTheCopy, refusedByTheWayBack, together, runs };
