/** What `copy.js status` says, and which answer in ANSWERS.md goes with it (story 2.1). */
const { safeError } = require('./sides');

const size = (bytes) => (bytes === null ? 'an unknown amount' : bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : bytes < 1073741824 ? `${Math.round(bytes / 1048576)} MB` : `${(bytes / 1073741824).toFixed(1)} GB`);

/** kind → [what happened, the answer's number]. */
const CLASH = {
  sameId: ['a row with the same id is already on the new side', 1],
  rule: ['another row on the new side already has a value that may be there only once', 2],
  value: ['a value does not fit the new column', 3],
  size: ['a value is too long or too large for the new side', 3],
  empty: ['a value is empty that must be there on the new side', 3],
  check: ['a value is not one the new side allows', 3],
  column: ['the old side has a new column', 4],
  table: ['the new side does not have the table', 4],
  emptied: ['a table was emptied in one go on the old side', 5],
  other: ['Postgres refused it, for a reason this command does not know', 3],
};

/** Tables and columns the copy brings and the old side no longer has. */
const missingThere = (s) => (s.news ? [...s.news.gone, ...s.news.goneColumns.map((c) => `the column ${c}`)] : []);

function words(s) {
  const lines = [];
  const answer = (n) => { const line = `Answer: ${n} in scripts/database-copy/ANSWERS.md`; if (!lines.includes(line)) lines.push(line); };
  const t = s.trouble;
  if (s.opening) return opened(s);
  if (s.state === 'none') lines.push('NO COPY. Neither side has anything of it.');
  if (s.state === 'healthy') lines.push('HEALTHY. Everything the old side had at this moment has arrived.', 'This does not compare rows: copy.js compare');
  if (s.state === 'loading') lines.push(`FIRST LOAD. ${s.loading.length} table(s) are not done yet: ${s.loading.join(', ')}.`);
  if (s.state === 'behind') { lines.push('BEHIND. Changes are on their way, and the copy works. Look again in a minute.'); answer(9); }
  if (s.state === 'partly') { lines.push('PARTLY THERE. The old side still has something of a copy, and the new side has none.'); answer(8); }
  if (s.state === 'stopped' && s.byHand) { lines.push('STOPPED by hand (copy.js stop). The old side keeps every change until it goes on.'); answer(9); }
  if (s.state === 'stopped' && !s.byHand) {
    lines.push('STOPPED. The copy tries again and again and does not get on.');
    lines.push(t?.kind === 'unread' ? `The reason is not known: ${safeError(t.why)}.` : 'The reason is not known: no row that waits explains it.');
    if (s.at) lines.push(`It stands at the transaction ${s.at.lsn} of the old side: ${s.at.changes} change(s), in ${s.at.tables.join(', ')}.`);
    if (s.at?.passed) lines.push(`In front of it wait ${s.at.passed} transaction(s) that only change rows the new side does not have. The copy should pass over them.`);
    answer(10);
  }
  if (s.state === 'apart') {
    lines.push(s.missing ? `PROBLEM. The ${s.missing} database could not be reached.` : t?.kind === 'login' ? 'PROBLEM. The old database does not let the copy in.' : t?.unsure ? 'PROBLEM. The new database does not reach the old one, or is not let in.' : 'PROBLEM. The new database does not reach the old one.');
    lines.push('Nothing is lost while the old side has room for the waiting changes. The copy goes on by itself when both are there.');
    answer(6);
  }
  if (s.state === 'lost') {
    lines.push(s.noSlot ? 'LOST. The old side no longer has the slot, so changes are missing on the new side.' : 'LOST. The pause was too long: the old side threw waiting changes away, so they are missing on the new side.');
    answer(7);
  }
  if (s.state === 'clash') {
    const kind = t.kind === 'rule' && t.sameId ? 'sameId' : t.kind;
    const [what, n] = CLASH[kind] || CLASH.other;
    lines.push(`STOPPED AT A CLASH${t.first ? ', during the first load' : ''}.`);
    lines.push(`Table: ${t.table || 'not named'}. Row: ${t.id || 'not known'}. Kind: ${what}.`);
    if (t.columns) lines.push(`Column(s): ${t.columns.map((c) => `${t.table}.${c}`).join(', ')}`);
    else if (t.column) lines.push(`Column: ${t.table}.${t.column}`);
    if (t.rule && kind !== 'sameId') lines.push(`Rule: ${t.rule}`);
    if (kind === 'rule') lines.push(t.inTheWay?.length ? `In the way on the new side: ${t.table} ${t.inTheWay.join(', ')}` : 'No row in the way was found on the new side.');
    if (t.others) lines.push(`The same transaction of the old side holds ${t.others} more change(s).`);
    answer(n);
  }
  if (s.unrepaired.length) {
    lines.push(`NOT EQUAL: ${s.unrepaired.length} row(s) were skipped and not repaired yet: ${s.unrepaired.slice(0, 100).map((r) => `${r.table} ${r.id}`).join(', ')}${s.unrepaired.length > 100 ? ' and more' : ''}`);
    answer(3);
  }
  if (s.news?.tables.length) { lines.push(`NOT COPIED: the old side has ${s.news.tables.length} table(s) the copy does not send: ${s.news.tables.join(', ')}`); answer(11); }
  if (s.news?.columns.length && s.state !== 'none' && t?.kind !== 'column') { lines.push(`SOON: the copy stops at the first write to a new column of the old side: ${s.news.columns.join(', ')}`); answer(4); }
  const gone = missingThere(s);
  if (gone.length) { lines.push(`MISSING on the old side: ${gone.join(', ')}`); answer(11); }
  if (s.gate && !['none', 'partly'].includes(s.state) && s.gate.off.length) { lines.push(`OPEN: ${s.gate.off.length} table(s) the copy fills can be written by others on the new side: ${s.gate.off.slice(0, 5).join(', ')}${s.gate.off.length > 5 ? ' and more' : ''}`); answer(12); }
  if (s.held !== null) {
    const share = s.keep ? Math.round((s.held / s.keep) * 100) : null;
    lines.push(`The old side holds ${size(s.held)} of changes for the copy${s.keep ? `, ${share} percent of the ${size(s.keep)} it may` : ', and has no limit for it'}.${s.state === 'lost' ? ' Remove the slot: it is of no use any more.' : ''}`);
  }
  if (s.warning) {
    const { held, most, minutes } = s.warning;
    lines.push(`ACT NOW. ${held ? `The live database's own disk holds ${size(held)} for the copy, and ${size(most)} is the most agreed` : `The oldest change has waited ${minutes} minutes without getting on`}. It grows until the copy goes on or is taken away.`);
    lines.push('Taken away with:', `  copy.js remove ${s.missing === 'new' ? '--old-side-only ' : ''}--leave=all`, `While the old system leads, nothing is lost by that: the copy is started again later. After the switch: answer 15 first.`);
    answer(16);
  }
  return lines;
}

/** The site has its tables: nothing the copy could still do is wanted, only what came late counts. */
function opened(s) {
  const lines = [`OPENED. The site was opened on ${s.opening.moment} (India) and has its own rows since. Do not resume, repair or start the copy again.`];
  if (s.keptAside) lines.push(s.keptAside);
  if (s.state === 'none') return [...lines, 'NO COPY. Neither side has anything of it any more.'];
  if (s.on) lines.push('The copy is running all the same, and writes in the site\'s tables. At once: copy.js stop. Then call the builder.');
  if (s.missing) lines.push(`The ${s.missing} database could not be reached.`);
  if (s.state === 'lost') lines.push('The old side no longer has the list of what came late.');
  if (s.held !== null) lines.push(`The old side holds ${size(s.held)} of changes until the copy is taken away.`);
  if (s.warning) lines.push('ACT NOW. The live database\'s own disk holds too much, or for too long. It grows until the copy is taken away.');
  return [...lines, 'What is left to do: copy.js remove. It names first what came late on the old side.', 'Answer: 15 in scripts/database-copy/ANSWERS.md'];
}

/** 0 all is well; 1 somebody must look; 3 it is on its way (first load, behind); 4 act now (waiting.js, LIMIT). */
function exitCode(s) {
  if (s.warning) return 4;
  if (s.opening) return s.state === 'none' && !s.keptAside ? 0 : 1;
  const attention = s.unrepaired.length || s.news?.tables.length || missingThere(s).length || (s.news?.columns.length && s.state !== 'none') || (s.gate?.off.length && !['none', 'partly'].includes(s.state));
  if (['loading', 'behind'].includes(s.state)) return attention ? 1 : 3;
  return ['healthy', 'none'].includes(s.state) && !attention ? 0 : 1;
}

module.exports = { words, exitCode, size };
