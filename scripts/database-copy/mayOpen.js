/**
 * May the new side take the site's writes? This file alone decides it (story 2.3): copy.js open does what it says, and
 * back.js mark and the switch scripts ask the same question. The danger is one: a booking or payment only the old
 * system has, while the new side goes on without it.
 *
 * All that is known goes in as `facts`, and nothing here asks a database:
 *
 *   first      the new side was never opened
 *   returned   null, or { old_was, missing } since a way back ended here (back.js end --going-back). It stands from before the
 *              feed is taken away until this side is opened again, whatever is done in between. old_was: the
 *              fingerprint of the old side at that moment (look.js, wholeOf); 'open': it took writes already;
 *              'unsure': rows were left behind of which nobody knows who wrote them; none: nobody looked. missing: rows the old side did not have
 *              then, and nobody could tell whether it had deleted them
 *   old        'here'; 'silent': no database answered; 'answers': a server did, and did not let us in
 *   writes     here: why it still takes writes, in words, or null when it is closed
 *   same       here, after a return: is its fingerprint still old_was? Looked at after `writes`
 *   feed       of the return feed: 'none' is marked, 'waiting', 'running'
 *   word       'gone' or 'destroyed', given by a person, with `by` and `seen`
 *   there      here, open before and no return noted: { rows, why, blind } of onlyThere.js, the rows that may be the old
 *              system's, and why; a `why` without a row counts too. null: nobody looked
 *   lookedAt   how many such rows a person says they looked at, or null
 *   notes      are the notes of a return still there at all? Without them nobody knows whether one ended
 *   missing    [what else is missing, in words]: the rules, the comparison, what came since
 *
 * __tests__/mayOpen.test.js has every state in one table.
 */
/** Loaded when it is needed: waiting.js and writes.js need each other, and writes.js needs this file. */
const listed = (rows) => require('./waiting').listed(rows);
/** Not shortened: a person says that they looked at so many. */
const every = (rows) => rows.map((r) => `${r.table} ${r.id}`).join(', ');

const SEEN = '--by=<initials> --seen="<what you saw>"';
const CLOSE = 'Close it with the lines of scripts/switch/old-side.js, and run this again';
const UNSEEN = 'A row it deleted or a password it changed is not in this list; look for those too.';
const WAS = { open: 'the old side took writes already when the way back ended', unsure: 'when the way back ended the old side had rows that were not the same as here, or had lost some, and nobody knows which system did that' };
const IN_USE = 'So the old system is the one in use';

/** After a return: why this side may not go on, as { kind, why }, or null when the old system took nothing and is closed. */
function sinceReturn({ returned, old, writes, same, feed, there }) {
  const named = there?.rows.length ? `: ${listed(there.rows)}` : '';
  if (old === 'answers') return { kind: 'unknown', why: 'the server of the old database answered and did not let this command in (above), and only that database can say whether the old system took a booking since', next: 'Put OLD_DATABASE_URL right and run it again' };
  if (old !== 'here') return { kind: 'unknown', why: 'the old database could not be reached, and only it can say whether the old system took a booking since', next: 'Run it again when it can be reached. Only when it was destroyed for good, and a person decided so: copy.js open --old-side-destroyed --by=<initials> --seen="<what you saw, such as: Supabase\'s page says the project is deleted>"' };
  if (!returned.old_was) return { kind: 'unknown', why: 'when the way back ended nobody looked at the old side, so nothing says whether the old system took a booking since', next: 'For another try: a freshly made database' };
  if (WAS[returned.old_was]) return { kind: 'took', why: `${WAS[returned.old_was]}. ${IN_USE}, and what it took may not be here${named}`, next: 'For another try: a freshly made database' };
  if (!same) return { kind: 'took', why: `the old system took writes since. ${IN_USE}, and what it took is not here${named}`, next: `For another try: a freshly made database${feed && feed !== 'none' ? '. Only if the content load ran here since the second mark, and reached the old side: node scripts/wix-backup/new-load.js undo, back.js status until it says ARRIVED, then open, and the load after it' : ''}` };
  if (writes) return { kind: 'writes', why: writes, next: CLOSE };
  return null;
}

/** { refuse: null or a sentence, says: [what a person must know when it opens], noWayBack }. */
function mayOpen(facts) {
  const { first, returned, old, writes, feed, word, by, seen, there, lookedAt = null, notes = true, missing = [] } = facts;
  const no = (refuse) => ({ refuse, says: [], noWayBack: false });
  if (word && old === 'answers') return no(`the server of the old database answered, so it is there: --old-side-${word} is not the word. Put OLD_DATABASE_URL right (above). Nothing was changed`);
  if (word === 'destroyed') {
    if (old === 'here') return no('the old database answers, so it is not destroyed. Nothing was changed');
    if (!returned && (first || notes)) return no('no way back ended here, so --old-side-gone is the word. Nothing was changed');
    if (!by || !seen) return no('--old-side-destroyed is a person\'s decision: it needs --by=<initials>, and --seen="<what you saw>", such as "Supabase\'s page says the project is deleted". No answer alone may be a fault of the network. Nothing was changed');
  }
  if (returned && word !== 'destroyed') {
    const stop = sinceReturn(facts);
    if (stop) return no(`a way back to the old system ended here, and this database is not opened: ${stop.why}. Nothing was changed. ${stop.next}. ANSWERS.md, 18`);
  }
  // Open before, and no return is noted. Somebody may have gone back without back.js end, so the rows have the last word.
  if (!first && !returned) {
    const no2 = (why, next) => no(`the site was open here before, and this database is not opened again: ${why}. Nothing was changed. ${next}. ANSWERS.md, 18`);
    if (old === 'answers' || (old === 'silent' && !word)) return no2('the old database did not let this command look, and only it can say whether the old system took a booking since', `Run it again when it can be reached. Only when it is gone for good: copy.js open --old-side-gone ${SEEN}`);
    if (old === 'silent' && !notes && word !== 'destroyed') return no2('the old database could not be reached, and the notes here were dropped, so nobody knows whether a way back ended here', `Only when the old database was destroyed for good, and a person decided so: copy.js open --old-side-destroyed ${SEEN}`);
    if (old === 'here' && !there) return no2('nobody looked at the rows of the old side', 'Run it again');
    const n = there?.rows.length || 0;
    if (old === 'here' && there.why && lookedAt !== n) {
      const back = 'If the old system is the one in use: back.js end --going-back';
      const those = n ? `${n} row(s) are not the same here, and the old system may have written each of them: ${every(there.rows)}` : 'Every row it has is the same here';
      const [why, first1] = {
        took: [`${n} row(s) were written or deleted by the old system, or may have been, and are not the same on both sides: ${every(there.rows)}. So the old system was in use, and what it took is not here`, 'If it is the one in use: back.js end --going-back'],
        behind: [`the return feed has not brought everything, so for ${n} row(s) it is not known whether the old system wrote or deleted them: ${every(there.rows)}`, 'back.js status, until it says ARRIVED, and this again'],
        passed: [`${n} row(s) were passed over with back.js skip and are not the same on the old side, and nobody knows whether the old system changed them since: ${every(there.rows)}`, back],
        left: [`${n} row(s) were not the same when the way back was given up, are not the same now, and may be the old system's: ${every(there.rows)}`, back],
        untold: [`${n} row(s) on the old side are not the same here, and nobody noted whether that was done here or there: ${every(there.rows)}`, back],
        unknown: [`the old side is not what it was, so the old system wrote there. ${those}`, back],
        unseen: [`when the way back was given up, the old side could not be reached or took writes, or not everything had arrived, so nobody knows what the old system did there. ${those}`, back],
      }[there.why];
      const look = n ? 'staff look at each of them in the old system' : 'staff look in the old system for what was done there';
      return no2(`${why}${there.blind ? `. ${UNSEEN.slice(0, -1)}` : ''}`, `${first1}. If Koott stays here: ${look} and write down what is missing here, then copy.js open --looked-at=${n} --by=<initials>, and they enter it`);
    }
  }
  if (first && old !== 'here' && !word) return no(`the old database ${old === 'answers' ? 'answered and did not let this command in' : 'could not be reached'} (above), and only it can say whether it is closed, and whether anything came there since the comparison. Nothing was changed. Put OLD_DATABASE_URL right, or run it again when it can be reached. Only when it is gone for good: copy.js open --old-side-gone ${SEEN}`);
  // No answer can also be a fault of the network or of the address, so a person says what they saw.
  if (word === 'gone' && old !== 'here' && (!by || !seen)) return no(`--old-side-gone is a person's decision: it needs ${SEEN}, such as "Supabase's page says the project is deleted". No answer alone may be a wrong address or a fault of the network. Nothing was changed`);
  const all = [...missing];
  if (first && old === 'here' && writes) all.unshift(`${writes}. ${CLOSE}`);
  // No booking before the way back carries it. Later the feed may stand still for a while: its slot keeps all.
  if ((first || returned) && old === 'here' && feed === 'waiting') all.push('the return feed is marked and does not run, so what the site takes would not reach the old side: back.js start, then back.js status until it says ARRIVED');
  if (all.length) return no(`the site cannot have these tables yet. Missing: ${all.map((m, i) => `(${i + 1}) ${m}`).join('; ')}. ANSWERS.md, 14`);
  const says = [];
  if (returned?.missing?.length) says.push(`${returned.missing.length} row(s) were missing there when the way back ended; the old system may have deleted some; look: ${every(returned.missing)}`);
  if (!first && !returned && old === 'here' && there.why) says.push(there.rows.length ? `Opened although ${there.rows.length} row(s) of the old side are not the same here, because a person looked at them. Enter now what is missing here: ${every(there.rows)}` : 'Opened although nobody knows what the old system did on the old side, because a person looked there. Enter now what is missing here.');
  if (!first && !returned && old === 'here' && there.blind) says.push(there.rows.length ? UNSEEN : 'A row the old system deleted or a password it changed cannot be seen here; look for those too.');
  if (old !== 'here') says.push('The old side was not looked at: nobody checked that it is closed, or that nothing came there since the comparison.');
  // The site must not stand still for this: nothing says that the old system is in use.
  if (!first && !returned && old === 'here' && writes) says.push(`LOOK AT THE OLD SIDE: ${writes}. ${CLOSE.split(',')[0]}.`);
  return { refuse: null, says, noWayBack: Boolean((first || returned) && feed === 'none') };
}

const SILENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN'];
/**
 * What Supabase's pooler says when it knows no such project: "Tenant or user not found", or in its later form
 * "(ENOTFOUND) tenant/user <name> not found", both with code XX000. It answers for a deleted project too, so that is no
 * answer of the database. A mistyped address gets the same one: therefore a person must say what they saw.
 */
const NO_TENANT = /^(\(ENOTFOUND\) )?tenant(\/| or )user (\S+ )?not found\.?$/i;
/** Of a connection that failed: did no database answer? Everything that is not surely silence counts as an answer. */
const isSilent = (err) => SILENT.includes(err?.code) || /^(timeout expired|Connection terminated due to connection timeout)$/.test(err?.message || '') || (err?.code === 'XX000' && NO_TENANT.test(err.message || ''));

module.exports = { mayOpen, sinceReturn, isSilent };
