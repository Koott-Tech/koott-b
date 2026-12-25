/**
 * The health line of `copy.js status` (story 2.2, criterion 6), for a check that runs every five minutes:
 *
 *   Health: healthy                 also while a few changes are on their way, and in a night without any
 *   Health: problem: <the cause>    with the table and the row of a clash
 *   Health: first load, 3 table(s) to go
 *
 * Two limits, as flags of status: --behind-minutes=5 and --held-percent=50 (of the most the old side
 * may keep for the copy). ACT NOW (waiting.js) comes from limits of its own, which are not set here.
 *
 *   limitsOf(argv)                        the two limits, or an error in words
 *   secondsBehind({ old, fresh, s })      as waiting.js, behind(); while the copy is at work on its slot,
 *                                         which nobody else can read then, from what status saw before
 *   health({ s, seconds, limits, attention })   { word, cause }, or null: there is no copy to speak of
 */
const { Say } = require('./sides');
const { behind } = require('./waiting');
const { readOld } = require('./state');
const { lsnNumber } = require('./changes');
const { size } = require('./words');
const notes = require('./notes');

const LIMITS = Object.freeze({ behindMinutes: 5, heldPercent: 50 });
const FLAGS = /^--(behind-minutes|held-percent)=\d+$/;

function limitsOf(argv) {
  const given = (flag, least, most, usual) => {
    const word = argv.find((a) => a.startsWith(`--${flag}=`));
    if (!word) return usual;
    const n = Number(word.split('=')[1]);
    if (!Number.isInteger(n) || n < least || n > most) throw new Say(`--${flag} takes a whole number from ${least} to ${most}`);
    return n;
  };
  return { behindMinutes: given('behind-minutes', 1, 1440, LIMITS.behindMinutes), heldPercent: given('held-percent', 1, 100, LIMITS.heldPercent) };
}

const SEEN = 'seen';
const MOST = 200;
/**
 * Where the old side was at each look, until the copy has passed it. The oldest one it has not passed
 * says for how long it has been behind at least: never too much, and too little by the time between two
 * runs of status at most, so by five minutes when it runs every five.
 */
async function fromLooks(old, fresh) {
  const { slot, now } = await readOld(old);
  if (!slot?.confirmed) return null;
  const { looks = [] } = (await notes.noted(fresh))[SEEN] || {};
  const { rows: [{ ms }] } = await old.query('select round(extract(epoch from clock_timestamp()) * 1000)::text as ms');
  const passed = lsnNumber(slot.confirmed);
  const ahead = looks.filter((l) => lsnNumber(l.lsn) > passed);
  // The oldest stay: they are what counts.
  await notes.note(fresh, SEEN, { looks: [...ahead, { ms: Number(ms), lsn: now }].slice(0, MOST) });
  return ahead.length ? Math.max(1, Math.floor((Number(ms) - ahead[0].ms) / 1000)) : null;
}

async function secondsBehind({ old, fresh, s }) {
  const known = await behind({ old, s });
  if (s.state === 'healthy' && fresh) await notes.forget(fresh, SEEN).catch(() => {}); // no table for notes yet, or a login that only reads
  if (known !== null || s.state !== 'behind' || !old || !fresh || s.opening) return known;
  try { return await fromLooks(old, fresh); } catch { return null; }
}

function health({ s, seconds, limits = LIMITS, attention = false }) {
  if (s.opening || (s.state === 'none' && !attention)) return null;
  const problem = (cause) => ({ word: 'problem', cause });
  const t = s.trouble;
  if (s.state === 'clash') return problem(`stopped at a clash, table ${t.table || 'not named'}, row ${t.id || 'not known'}`);
  if (s.state === 'lost') return problem(s.noSlot ? "the old side's slot is gone" : "the old side's slot is lost");
  if (s.state === 'apart') return problem(s.missing ? `the ${s.missing} database could not be reached` : t?.kind === 'login' ? 'the old database does not let the copy in' : 'the new database does not reach the old one');
  if (s.state === 'stopped') return problem(s.byHand ? 'the copy was stopped by hand' : 'the copy has stopped, and the reason is not known');
  if (s.state === 'partly') return problem('only a part of the copy is there');
  const share = s.held !== null && s.keep ? (s.held / s.keep) * 100 : 0;
  // What a healthy copy leaves behind for a moment is not waiting.
  if (s.state !== 'healthy' && share >= limits.heldPercent) return problem(`the old side holds ${size(s.held)} of changes, ${Math.round(share)} percent of what it may, and ${limits.heldPercent} is the limit`);
  if (seconds !== null && seconds >= limits.behindMinutes * 60) return problem(`the new side is ${Math.floor(seconds / 60)} minute(s) behind, and ${limits.behindMinutes} is the limit`);
  if (s.warning) return problem('the changes that wait are too many or too old');
  if (attention) return problem('the copy works, but something above has to be looked at');
  if (s.state === 'loading') return { word: 'first load', cause: `${s.loading.length} table(s) to go` };
  return { word: 'healthy', cause: null };
}

module.exports = { health, secondsBehind, limitsOf, LIMITS, FLAGS };
