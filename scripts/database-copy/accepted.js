/**
 * Differences a person has accepted: by table, id and column, with a reason, a date and initials
 * (story 2.2, criterion 5). They stay on every report, apart from the others.
 *
 *   standing(fresh, table)      those that still count: [{ table, id, column, reason, by, day, … }]
 *   holds(one, pair)            is this still the difference that was accepted?
 *   accept(fresh, { … })        writes one down
 *   end(fresh, one, why)        it counts no more, for good, also when the old value comes back
 *
 * `column` is * for a whole row: one that only one side has, or one of a skipped transaction.
 *
 * To notice that a value changed again, something of both values must be kept, and a plain
 * fingerprint will not do: whoever has it can try every phone number. So what is kept is one slow
 * fingerprint (scrypt) of both sides' values together, salted for each. It is in copy_notes, which only
 * the owner of the new database can read, and who can read that can read the row itself.
 */
const { randomBytes, scryptSync } = require('crypto');
const { Say } = require('./sides');
const { beginning, note } = require('./notes');

const WORD = 'accepted';
const nameOf = ({ table, id, column }) => `${WORD} ${table} ${id} ${column}`;
const proofOf = (salt, pair) => scryptSync(pair.join(' '), Buffer.from(salt, 'hex'), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');

const standing = async (fresh, table = null) => (await beginning(fresh, WORD)).filter((a) => !a.void && (!table || a.table === table));
const holds = (one, pair) => proofOf(one.salt, pair) === one.proof;

/** The reason is printed on every report, so nothing of a person belongs in it. */
function reasonOf(argv) {
  const reason = (argv.find((a) => a.startsWith('--reason=')) || '').slice(9).trim();
  if (!/^[^\n\r\t]{5,200}$/.test(reason)) throw new Say('say why, in 5 to 200 characters: --reason="…"');
  if (reason.includes('@') || /(?:\d[ ()-]{0,2}){7}/.test(reason.replace(/\b\d{4}-\d\d-\d\d\b/g, ''))) throw new Say('the reason is printed on every report. Write it without an address, a phone number or any other long number');
  return reason;
}

async function accept(fresh, { table, id, column, reason, by, pair }) {
  const salt = randomBytes(16).toString('hex');
  await note(fresh, nameOf({ table, id, column }), { table, id, column, reason, by, salt, proof: proofOf(salt, pair) });
}
/** What is kept of the values goes; that it was accepted, by whom and why stays. The date stays too. */
const end = (fresh, one, why) => fresh.query("update production_upgrade.copy_notes set details = details - 'salt' - 'proof' || jsonb_build_object('void', $2::text) where what = $1", [one.what, why]);

module.exports = { standing, holds, accept, end, reasonOf };
