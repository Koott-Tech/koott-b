/**
 * The steps of switch night and of the way back (story 2.3), in their order. night.js runs them, one per command.
 *
 *   name, way    'there'; 'back': the return after the opening; 'again': the new system once more, after a return
 *   what         one line for a tired person
 *   hand         what somebody does by hand BEFORE typing it: lines, or a function of the context
 *   needs        words the command must have: { name: { form, show, why } }; `may`: those it may have
 *   yes          the step cannot simply be taken back: the word it needs behind --yes=
 *   also         (facts): which of `may` it must have as things stand
 *   repeat       may be typed again when it is done
 *   withoutOld   it needs nothing of the old database, so it runs also when that cannot be reached
 *   holds        (facts, row, rows): do the databases still show that it is done?
 *   run(c)       0 done, 1 not done, 2 cannot tell
 *
 * No check is made twice here: each step calls the program that has it (c.call) and goes by its exit code. What a
 * step may leave when it is cut off, its next run finds: every program called here may be run again.
 *
 * At Amazon each command is a one-off task of its own. It has the settings that were stored under `api` and `task` when
 * the last release was made; one that was stored later is not there before the next release.
 */
const { TABLES } = require('../database-copy/sides');
const waiting = require('../database-copy/waiting');
const { openedToAll, wasOpened, openedByStep, differedTonight, last, setStage } = require('./nightState');

const { takesWrites, listed } = waiting;

const MINUTE = 60e3;
const DAY = 24 * 60 * MINUTE;
const DONE = 0;
const NOT = 1;
const UNKNOWN = 2;
/** Gates are looked at in the evening. The next evening they are looked at again. */
const GATES_HOLD = 12 * 60 * MINUTE;
const NIGHT = 12 * 60 * MINUTE;

const by = { form: /^[A-Za-z]{2,4}$/, show: 'AB' };
/** Who decides, as guide 3.02 says: a role, never a name. */
const decided = (what, standIn = true) => ({ form: standIn ? /^(ceo-and-founder|stand-in)$/ : /^ceo-and-founder$/, show: 'ceo-and-founder', why: `the CEO and founder have said "${what}" aloud${standIn ? '. stand-in: only when they could not be reached for 15 minutes' : '. If either of them cannot be reached, nothing is opened, and nobody says it for them'}` });
const CLOSED_BY = { ...by, why: 'nobody may open a site whose guessable passwords still work' };
/** Where a command of tonight is typed, and by whom. */
const at = (c) => (c.isHosted ? 'as a one-off task at AWS (the clicks: guide, 1.06), by whoever runs tonight\'s commands' : 'on this Mac, by whoever runs tonight\'s commands');
const TO_ZERO = 'at AWS the jobs and the API of the new system to 0 tasks';
/** Each program asks for the doors every 2 seconds (utils/switchDoors.js), so a refusal right after the opening ends by itself. */
const A_MOMENT = 'For some seconds a booking may still be refused; that is normal. Try again after 10 seconds.';
const address = { form: /^https?:\/\/[^\s/]+\/?$/, show: '<address of the old API, https://…>' };
const tasks = { form: /^[1-9]\d?$/, show: '<how many API tasks run>' };
/** On the way back the new system may be the thing that is broken, so none of its programs is a number too. */
const anyTasks = { form: /^\d{1,2}$/, show: '<how many API tasks run, 0 when none does>', why: 'as many as AWS shows as running. With another number one runs that does not know of the doors, and could still take a booking' };
const NEW_NUMBER = 'If AWS shows another number of API tasks by now, type this again with that number';

// ── What several steps share ─────────────────────────────────────────────────────────────────
/** Asks a program again until it ends with 0. `again(code, text)`: may waiting help? */
async function until(c, ms, ask, again, what, note = '') {
  const began = c.now();
  let said = 0;
  for (const end = began + ms; ;) {
    const r = await ask();
    if (r.code === 0 || !again(r.code, r.text)) { c.show(r); return r; }
    if (c.now() > end) { c.show(r); c.out(`Waited ${minutes(ms)} for ${what}.`); return r; }
    // So that nobody takes a wait for a standstill, and stops it.
    const s = Math.round((c.now() - began) / 1000);
    if (!said || s >= said + 10) { said = s || 1; c.out(`  Waiting for ${what}: ${s} s, at most ${Math.round(ms / 1000)} s. ${note || 'This is as it should be.'} Leave it running.`); }
    await c.sleep(c.times.again);
  }
}
/**
 * Does the site show therapists and posts, asked as a visitor asks (release-task.js shown)? Never remembered: the steps
 * that open ask it anew, and only its 0 is good. `back`: how it goes to the old system from here.
 */
async function siteShows(c, back) {
  const r = isBeta(c.env) ? await apiLists(c) : await c.call('shown', []);
  if (r.code === 0) return DONE;
  c.out(`${r.code === 1 ? 'The site lacks what stands above, so nobody could book there.' : 'Nobody knows what the site shows. That is not good enough to open it.'} Nothing was opened.`);
  c.out(r.code === 1 ? 'To repair: is the content loaded (the step content), and is a therapist marked as shown (node scripts/shown-therapists.js)? Then, at AWS as a one-off task: node scripts/release-task.js refresh. And type this again.'
    : 'To repair: do the web addresses lead to the new site by now, and are the API and the site healthy? A moved address can take some minutes. Then type this again.');
  c.out(`When it cannot be put right tonight, back to the old system: ${back === 'go-back' ? `first ${TO_ZERO}, then ` : ''}night.js ${back}`);
  return r.code === 1 ? NOT : UNKNOWN;
}
/**
 * The rehearsal: the beta has one address for the site, so SITE_ADDRESSES stays empty there and release-task.js cannot look.
 * Exactly this word: elsewhere (c.target) an unset KOOTT_ENV counts as local, and production must never come here.
 */
const isBeta = (env) => env.KOOTT_ENV === 'staging' && !String(env.SITE_ADDRESSES ?? '').trim();
async function apiLists(c) {
  c.out('ATTENTION, ONLY ON THE BETA: WHAT VISITORS SEE WAS NOT CHECKED, because SITE_ADDRESSES is empty there. Open the site yourself: does it show therapists and posts? In production this step looks itself, and refuses without that setting.');
  const { LISTS, rowsIn, slugsIn } = require('../../utils/siteLists');
  const { rows: [hook] } = await c.fresh.query("select url from public.internal_webhooks where name = 'listing_changed'");
  let code = DONE;
  for (const l of Object.values(LISTS)) {
    const text = hook ? await c.fetch(new URL(l.api, hook.url), { redirect: 'manual', signal: AbortSignal.timeout(15000) }).then((r) => (r.status === 200 ? r.text() : ''), () => '') : '';
    if (!rowsIn(text, l.key)) { c.out(`COULD NOT LOOK: the API's list of ${l.one}s could not be read.`); code = UNKNOWN; } else if (!slugsIn(text, l.key).length) { c.out(`MISSING: the API lists no ${l.one}.`); code ||= NOT; }
  }
  if (!code) c.out('The API gives therapists and posts. Only that was looked at.');
  return { code };
}
/** Doors: nothing is under way behind them, and exactly `n` API programs are heard of. */
const quiet = (c, n, what, more = null) => until(c, c.times.quiet, async () => {
  const r = await c.ask('doors', ['status', `--programs=${n}`]);
  // A booking whose links and messages wait is finished by a job, while the jobs door is open.
  if (r.code === 0 && more?.(JSON.parse(r.lines.at(-1)))) return { ...r, code: 1, only: true };
  return r;
}, (code) => code === 1, what, n === 0 ? 'A program that was stopped counts for up to 2 minutes more. If AWS still shows a task of the jobs or the API, set it to 0 now.' : '');
/** 0 only for ARRIVED, and that needs somebody who carries the changes: Postgres here, the sender's service between hosted databases. */
async function arrived(c) {
  const r = await until(c, c.times.arrive, () => c.ask('back', ['status']), (code, text) => code === 1 && /^(BEHIND|NOT CONNECTED)/m.test(text) && !/NO SENDER RUNS/.test(text), 'the return feed');
  if (/NO SENDER RUNS/.test(r.text)) c.out(`At Amazon nobody starts it by hand. ${SENDER}`);
  return r;
}
/** It is a service since infra/README.md, returnFeed: a second one beside it would only end by itself. */
const SENDER = 'ECS, the service koott-<environment>-sender: 1 task is running. If the service is not there: in infra, the setting returnFeed true and the value SenderImage, then deploy services (infra/README.md, "returnFeed"). If its task stopped: "Events" there says why; then Update, "Force new deployment".';

/** Between hosted databases the sender writes into the old side with a login of its own (senderLogin.js). */
const sends = (c) => Boolean(c.isHosted || c.env.SENDER_LOGIN_URL);
const SENDER_LOGIN = 'node scripts/database-copy/senderLogin.js';
/** Is the login koott_sender there, with what it needs and no more, and does it sign in? As the sender will do it. */
async function senderCanSignIn(c) {
  if (!sends(c)) return DONE;
  const { connect, leave, Say, safeError } = require('../database-copy/sides');
  const how = `Make it, at AWS as a one-off task: ${SENDER_LOGIN}. Then type this again. SENDER_LOGIN_URL has to be stored before the last release.`;
  if (!c.env.SENDER_LOGIN_URL) { c.out(`SENDER_LOGIN_URL is not set, so the sender has no login. ${how}`); return NOT; }
  let own = null;
  try {
    const wrong = await require('../database-copy/senderLogin').wrongWith(c.old);
    if (wrong.length) { c.out(`${wrong.join('; ')}. ${how}`); return NOT; }
    own = await connect(c.env.SENDER_LOGIN_URL, { Client: c.Client });
    await require('../database-copy/backSend').ready(own);
    c.out('The login koott_sender is there, and signs in.');
    return DONE;
  } catch (err) {
    const no = err instanceof Say || ['28P01', '28000'].includes(err.code);
    c.out(`The login koott_sender ${no ? 'cannot be used' : 'could not be tried'}: ${safeError(err)}. ${how}`);
    return no ? NOT : UNKNOWN;
  } finally { if (own) await leave(own); }
}
/** After the end of the feed: that login may write on the old side also while it is closed, so it must be gone. */
async function senderIsGone(c) {
  if (!sends(c)) return DONE;
  const is = await require('../database-copy/senderLogin').holds(c.old);
  if (!is) { c.out('Looked up: the login koott_sender is gone from the old side.'); return DONE; }
  if (!is.login) { c.out('The login koott_sender still stands on the old side, and can no longer sign in. That holds nothing up. The builder takes it away tomorrow, with the lines above.'); return DONE; }
  if (c.words['sender-login-seen-by']) { c.out(`The login koott_sender may still sign in on the old side, and ${c.words['sender-login-seen-by']} knows it. Take it away tomorrow: ${SENDER_LOGIN} --away --also-open`); return DONE; }
  c.out(`THE LOGIN koott_sender MAY STILL SIGN IN on the old side, and write there. The feed itself is ended. Take the login away, at AWS as a one-off task: ${SENDER_LOGIN} --away --also-open. Then type this again.`);
  c.out('When that fails: whoever has its password can change bookings in the old system until it is gone. To go on all the same, with your initials for AB: --sender-login-seen-by=AB');
  return NOT;
}
/** back.js end. Its 1 can also mean that only that login is left; the feed is gone then, and senderIsGone() says the rest. */
async function endFeed(c, leave) {
  const r = await c.call('back', ['end', '--going-back', ...(leave ? ['--leave'] : [])]);
  if (r.code !== 1 || !sends(c)) return r;
  const now = await require('../database-copy/backSlot').readNew(c.fresh);
  const noted = await require('../database-copy/notes').noted(c.fresh);
  // After the opening the end is noted before anything is taken away, so without that note it was refused.
  const ended = !now.slot && !now.publication && !noted.back_marked && Boolean(noted.returned || !c.facts.opening);
  return ended ? { ...r, code: 0 } : r;
}

/**
 * A word that gives something up. It counts only when an earlier try of this step has said what is lost, and only for as
 * much as it said then. true: go on.
 */
function givesUp(c, word, lost = 0) {
  const told = c.position.rows.findLast((r) => r.step === c.step && r.said?.asked === word);
  if (c.words[word] && told && lost <= (told.said.lost || 0)) return true;
  if (c.words[word]) c.out(`--${word} counts only for what this step has said before. Read it now, above; then type it again.`);
  return false;
}
const asks = (c, word, lost = 0) => c.remember({ asked: word, lost });
const byTable = (rows) => [...new Set(rows.map((r) => r.table))].map((t) => `  ${t}: ${rows.filter((r) => r.table === t).map((r) => r.id).join(', ')}`);

/**
 * The feed does not say that all has arrived. Then every row tells what the old system would not have. null: go on and
 * leave that behind; else the code to end with. With no such row nothing is given up, and no word is needed.
 * `all`: everything had arrived, so a row that is missing there was deleted there (back.js end goes by the same).
 */
async function leftBehind(c, all) {
  let rows;
  try { rows = await require('../database-copy/backSides').notSame({ old: c.old, fresh: c.fresh }); } catch (err) { c.out(`CANNOT TELL what would be missing in the old system: ${require('../database-copy/sides').safeError(err)}.`); return UNKNOWN; }
  if (!rows.length) { c.out('Every row was looked at on both sides just now: the old system has all of them. So nothing is left behind.'); await c.remember({ left: 0 }); return null; }
  const gone = rows.filter((r) => r.how === 'missing on the old side');
  const other = rows.filter((r) => r.how !== 'missing on the old side');
  if (gone.length) { c.out(`THE OLD SYSTEM DOES NOT HAVE ${gone.length} row(s). Bookings, payments and clients among them are not known there:`); byTable(gone).forEach((l) => c.out(l)); }
  if (other.length) { c.out(`${other.length} row(s) are DIFFERENT there, or only there. The old system goes on with its own:`); byTable(other).forEach((l) => c.out(l)); }
  if (givesUp(c, 'leave-the-feed', rows.length)) { c.out(`Left behind, says ${c.words['leave-the-feed']}. Staff enter these rows in the old system by hand, from the list above. The new database keeps them.`); await c.remember({ left: rows.length }); return null; }
  await asks(c, 'leave-the-feed', rows.length);
  c.out('First try to let them arrive: ANSWERS.md, 21 (the sender, back.js skip, back.js repair), then type this again.');
  c.out('When that is not possible, the old system can be used without them. Known first:');
  c.out('  - These rows are missing in the old system, until staff enter each by hand. Save the list above now.');
  c.out(other.length || all ? `  - The new system can never open again on this database, also when the old program does not start${other.length ? '' : ': everything had arrived, so these rows were deleted there'}. Another try needs a freshly made database.`
    : '  - If the old program does not start after that, the new system can open again only without a way back.');
  c.out('Then the same command with the initials of the person who has the list, for AB: --leave-the-feed=AB');
  return NOT;
}
/**
 * Rows of the old side that may be the old system's, on a site that was open before. mayOpen.js alone says when a person
 * has to look first; copy.js open and these steps ask it the same question. The two words are said by a person, never here.
 */
const LOOKED = { 'looked-at': { form: /^\d+$/ }, by };
const looked = (c) => {
  if ((c.words['looked-at'] === undefined) === (c.words.by === undefined)) return true;
  c.out('--looked-at=<number> and --by=<initials> belong together. Nothing was done.');
  return false;
};
/** The refusal stands above. When a person may go on all the same, here is the whole line for it. */
function sayLooked(c, text) {
  const n = /--looked-at=(\d+)/.exec(text)?.[1];
  if (n === undefined) return;
  c.out('Look first, as it stands above. "copy.js open" is not typed by hand here: this step hands the two words on. Only when somebody has looked, with the initials of that person for AB:');
  c.out(`  ${c.line({ 'looked-at': n, by: c.words.by || 'AB' })}`);
}
async function oldRows(c) {
  const { lookAtRows } = require('../database-copy/onlyThere');
  const { old_side: left, back_marked: marked } = c.facts.notes;
  const feed = !marked ? 'none' : c.facts.feed?.active ? 'running' : 'waiting';
  const look = () => lookAtRows({ old: c.old, fresh: c.fresh, feed, was: left?.was, left: left?.left, unseen: left?.unseen, openedAt: c.facts.opening?.at });
  let there = await look();
  // A job may have been writing at that moment, so only what stands there twice counts.
  if (there.rows.length) {
    const again = await look();
    const rows = again.rows.filter((r) => there.rows.some((x) => x.table === r.table && x.id === r.id));
    there = { ...again, rows, why: rows.length || ['unknown', 'unseen'].includes(again.why) ? again.why : null };
  }
  const n = c.words['looked-at'];
  const { refuse, says } = require('../database-copy/mayOpen').mayOpen({ first: false, returned: null, old: 'here', writes: c.facts.oldWrites, feed, there, lookedAt: n === undefined ? null : Number(n) });
  if (refuse) { c.out(`${refuse}.`); sayLooked(c, refuse); return NOT; }
  if (!there.why) c.out('Every row was looked at: the old side has nothing of its own.');
  says.forEach((l) => c.out(l));
  return DONE;
}
/** copy.js open, with the words a person typed. Refused, the stage is again what it was `before`. */
async function giveTables(c, before, held = null) {
  const { 'looked-at': n, by: who } = c.words;
  // Before the first change of the new system: from here on no file goes from Supabase over a newer one.
  await stageIs(c, 'switched');
  const r = await c.call('copy', ['open', ...(held ? [`--razorpay-holds=${held}`] : []), ...(n === undefined ? [] : [`--looked-at=${n}`]), ...(who ? [`--by=${who}`] : [])]);
  if (r.code) {
    if ((await require('../database-copy/writes').gate(c.fresh)).on.length) await stageIs(c, before);
    sayLooked(c, r.text);
  }
  return answer(r);
}

/** Did the old side take anything since back.js end? */
async function untouched(c) {
  if (!c.facts.notes.returned && c.facts.opening) return oldRows(c); // the tables were given to the new system again since
  const took = await require('../database-copy/writes').tookSinceEnd({ old: c.old, fresh: c.fresh });
  if (took?.unknown) { c.out(`CANNOT TELL whether the old system took something since the return ended: ${took.unknown}. Nothing was opened.`); return UNKNOWN; }
  if (took) { c.out(`REFUSED FOR GOOD: ${took}. The new system would lose it. Only the old system can go on: open the old side, and get its program to start.`); return NOT; }
  c.out('The old side has taken nothing since the return ended.');
  const { missing } = c.facts.notes.returned || {};
  if (missing?.length) c.out(`${missing.length} row(s) were missing there when it ended, and stand here: ${listed(missing)}.`);
  return DONE;
}
/** The new system goes on after a return without a second way back: again-feed noted that a person said so. */
const unfed = (c) => Boolean(last(c.position.rows, 'again-feed')?.said.unfed);
const carried = async (c) => (unfed(c) ? { code: DONE } : arrived(c));
/**
 * Clients sign in with a code by WhatsApp and with nothing else, so the site opens only when a real one came the same
 * night. While bookings are shut the new site sends none: it comes from the test system, with the same template.
 */
const CODE = {
  repeat: true,
  hand: ['Meta and Interakt: the template of the login code says "approved" (guide, 1.18). koott-b cannot ask for that, only a person sees it there.', 'The test system: sign in with a real phone. The code arrives by WhatsApp and is accepted.'],
  needs: {
    'template-approved-seen-by': { ...by, why: 'without an approved template WhatsApp sends no code, and no client can sign in' },
    'code-came-at': { form: /^([01]\d|2[0-3]):[0-5]\d$/, show: '<hh:mm, India>', why: 'the moment a real code arrived on a phone, tonight' },
    'code-seen-by': { ...by, why: 'who held the phone' },
  },
  may: { 'phone-ends': { form: /^\d{2}$/ } }, // never more of the number
  async run(c) {
    const sender = c.env.WHATSAPP_SEND_OTP || 'interakt';
    c.out(`In this task's settings the login code goes by: ${sender}${sender === 'interakt' ? `, template ${c.env.INTERAKT_TPL_OTP || 'booking_otp'}` : ''}. The API's own settings have to say the same.`);
    if (sender === 'off') { c.out('WHATSAPP_SEND_OTP is off, so the new site sends no code and nobody could sign in.'); return NOT; }
    const came = momentOf(c.words['code-came-at'], c.now());
    if (c.now() - came > NIGHT) { c.out(`${c.words['code-came-at']} is not tonight: it was more than ${NIGHT / 60 / MINUTE} hours ago, or has not come yet. A code of an earlier day says nothing about this night.`); return NOT; }
    c.said.codeCame = new Date(came).toISOString();
    c.out(`Noted: ${codeSaid(came, c.now())}. The opening takes it until 12 hours after that moment.`);
    return DONE;
  },
};
/** The last time the clock in India said hh:mm. */
function momentOf(clock, now) {
  const [h, m] = clock.split(':').map(Number);
  const india = 330 * MINUTE;
  const today = Math.floor((now + india) / 864e5) * 864e5 + (h * 60 + m) * MINUTE - india;
  return today > now ? today - 864e5 : today;
}
const codeSaid = (came, now) => `the login code came at ${new Date(came).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })} (India), ${Math.floor((now - new Date(came)) / 36e5)} h ${Math.floor(((now - new Date(came)) % 36e5) / MINUTE)} min ago`;
/** Why nobody opens for want of a login code, or null. */
function noCode(c) {
  const came = c.facts.rows.findLast((r) => ['login-code', 'again-code'].includes(r.step) && r.code === 0)?.said.codeCame;
  if (came && c.now() - new Date(came) <= NIGHT) { c.out(`For the opening: ${codeSaid(came, c.now())}.`); return null; }
  return `NOT READY: ${came ? 'the login code that was seen is not from tonight' : 'nobody has seen a login code arrive'}. Clients could not sign in. Nothing was opened. See to it, and type the step ${c.position.way === 'again' ? 'again-code' : 'login-code'} again.`;
}
/** What a program of the copy, the feed or the rules answered: 1 is a no, 2 means that it could not look. */
const answer = (r) => (r.code === 0 ? DONE : r.code === 2 ? UNKNOWN : NOT);

/**
 * Does the old program answer? 'answers', 'silent', or 'unknown'. Silent is only what proves it: nobody at that
 * port, or Render's own page for a service that was suspended. No answer at all can be our own network.
 */
async function oldProgram(c, url) {
  try {
    const res = await c.fetch(new URL('/health', url), { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const text = (await res.text()).slice(0, 5000);
    if (res.status === 200 && /"status"\s*:\s*"ok"/i.test(text)) return 'answers';
    if (res.status === 503 && (/suspend/i.test(res.headers.get('x-render-routing') || '') || /service (has been )?suspended/i.test(text))) return 'silent';
    return 'unknown';
  } catch (err) { return err?.cause?.code === 'ECONNREFUSED' ? 'silent' : 'unknown'; }
}
const oldApi = (c) => c.words['old-api'] || c.facts.rows.findLast((r) => r.said?.oldApi)?.said.oldApi;

/** Is the old program stopped? A code to end with, or null to go on. */
async function mustBeSilent(c) {
  if (c.words['old-api']) c.said.oldApi = c.words['old-api'];
  if (!oldApi(c)) { c.out('Nobody has said where the old program answers. Add its address: --old-api=https://…'); return NOT; }
  const is = await oldProgram(c, oldApi(c));
  if (is === 'answers') { c.out(`The old program still answers at ${oldApi(c)}. Two systems would take bookings. Stop it at Render, then type this again.`); return NOT; }
  if (is === 'unknown' && !c.words['old-stopped-seen-by']) {
    c.out(`CANNOT TELL whether the old program is stopped: ${oldApi(c)} gives an answer nobody knows, or none.`);
    c.out('Look yourself: Render says "Suspended", and the old portal cannot save. Only then add, with your initials for AB: --old-stopped-seen-by=AB');
    return UNKNOWN;
  }
  c.out(is === 'silent' ? 'The old program is stopped.' : `The old program was seen stopped by ${c.words['old-stopped-seen-by']}.`);
  return null;
}
/** And does it work again? */
async function mustAnswer(c) {
  if (!oldApi(c)) { c.out('Nobody has said where the old program answers. Add its address: --old-api=https://…'); return NOT; }
  const is = await oldProgram(c, oldApi(c));
  if (is === 'answers') { c.out('The old program answers. The old system takes bookings again.'); return DONE; }
  if (is === 'unknown' && c.words['old-runs-seen-by']) { c.out(`The old program was seen at work by ${c.words['old-runs-seen-by']}.`); return DONE; }
  c.out('Everything in the databases is done, and the old database takes writes. The old program does not answer yet.');
  c.out('Render, the old service: "Resume". Wait until it runs, then type the same command again.');
  if (is === 'unknown') c.out('If it runs and is not seen from here, sign in to the old portal as staff; then add, with your initials for AB: --old-runs-seen-by=AB');
  return is === 'silent' ? NOT : UNKNOWN;
}

/**
 * The old side is closed and opened by a person, who pastes lines at Supabase. old-side.js makes them, keeps them in
 * one file, and looks: closed means that the rights are gone too, because "read only" alone does not stop the old
 * system. Nothing here changes a setting or a right of the old database.
 */
const PASTE = 'Supabase, the old project, SQL editor: this step prints the lines when you type it. Paste them there, and type it again.';
const HOW_TO_CLOSE = [`Closing: ${PASTE}`];
const HOW_TO_OPEN = [`Opening: ${PASTE}`];
/** Where the lines are: of the last night that saved some, also when that step was cut off. */
const keepOf = (c) => c.facts.rows.findLast((r) => r.step === 'old-lines' && r.said.keep)?.said.keep || null;
async function show(c, block) {
  const keep = keepOf(c);
  if (!keep) { c.out(`These steps saved no lines. Somebody else did: node scripts/switch/old-side.js show ${block} --keep=<place>`); return; }
  await c.call('oldSide', ['show', block, `--keep=${keep}`]);
  c.out('By hand now: paste the lines above into the SQL editor of the old project at Supabase. Then type the same command again.');
}

async function closedByHand(c) {
  const r = await c.ask('oldSide', ['look']);
  // Before anybody has pasted its lines, what is missing is no news and no alarm.
  const before = r.code === 1 && !c.facts.rows.slice(c.facts.rows.findLastIndex((x) => x.step === 'back-pause') + 1).some((x) => x.step === c.step && x.said?.toPaste);
  if (before) {
    c.out('Not closed yet, as expected. Paste this.');
    r.lines.filter((l) => l.startsWith('WILL STAND IN THE WAY')).forEach((l) => c.out(l));
    await c.remember({ toPaste: true });
  } else c.show(r);
  if (r.code === 1) await show(c, 'close');
  return answer(r);
}
async function openedByHand(c) {
  const keep = keepOf(c);
  const writes = await takesWrites(c.old, undefined, c.fresh);
  // Not one attempt was made to close it, so there is nothing to give back.
  if (writes && !c.facts.rows.some((r) => ['close-old', 'again-look'].includes(r.step))) { c.out('The old side was not closed tonight.'); return DONE; }
  const r = keep ? await c.call('oldSide', ['same', `--keep=${keep}`]) : { code: 2 };
  if (!r.code) { c.out('The old side takes writes again, with the rights it had.'); return DONE; }
  if (!writes) { c.out('The old side is still closed. Everything before that is done.'); await show(c, 'open'); return NOT; }
  if (c.words['rights-seen-by']) { c.out(`The old side takes writes. ${c.words['rights-seen-by']} has seen what differs, and goes on.`); return DONE; }
  c.out('The old side takes writes, but nobody can say that all rights are back (above). What is missing stops a part of the old system.');
  await show(c, 'open');
  c.out('Only when a person has looked at each line that differs, and the old system can do without it: --rights-seen-by=AB');
  return answer(r);
}

/**
 * Payments still open. On the way back a person may go on with exactly the number that was printed. At the switch
 * nobody may: once both databases are closed an open one cannot be settled any more, and the step counts would stop there.
 */
async function openPayments(c, argv) {
  const wait = argv.includes('--wait') ? parseInt(argv[argv.indexOf('--wait') + 1], 10) : 0;
  if (wait) c.out(`This waits for payments that somebody is making right now. It ends as soon as none is under way, at the latest after ${wait} minute(s). Until then this screen may stand still.`);
  const r = await c.call('payments', ['open', ...argv]);
  if (r.code !== 1) return answer(r);
  if (argv.includes('--old')) { c.out('Payments are still open. Nobody can settle them once the old database is closed. So settle each in the old system now, by what Razorpay says, or wait: the old system closes its own after 10 minutes. Then type this again.'); return NOT; }
  const n = r.lines.map((l) => /Open payments: (\d+)/.exec(l)?.[1]).findLast(Boolean);
  const { rows } = await c.fresh.query("select id::text as id, razorpay_order_id as order from public.payments where lower(status) = 'pending' and razorpay_order_id is not null order by created_at");
  c.out('For Finance, each open payment (its row, and its order at Razorpay):');
  rows.forEach((p) => c.out(`  ${p.id}  ${p.order}`));
  // The very number: one more that began meanwhile is not on the list Finance took.
  if (n && c.words['go-on-with-open'] === n && rows.length === Number(n)) { c.out(`Going on with ${n} open payment(s), as you said. The step back-list asks Razorpay about each one again.`); return DONE; }
  c.out(`${n} payment(s) are still open. Look each one up at Razorpay. Then type this again${n ? `, or go on with them: --go-on-with-open=${n}` : ''}`);
  return NOT;
}
/** Both stores have every file only when each upload went to both, and none waits for its repair: { code, n: how many wait }. */
async function lookAtFiles(c) {
  const { rows } = await c.fresh.query("select bucket, left(md5(key), 8) as mark, action, s3, supabase, needs_person as person, created_at::text as at from public.file_repairs order by created_at");
  if (c.env.STORAGE_MODE !== 'both') { c.out(`STORAGE_MODE is ${c.env.STORAGE_MODE || 'not set'} and must be both: without it new files are missing in the old store after a way back.`); return { code: NOT, n: rows.length }; }
  if (rows.length) {
    c.out(`${rows.length} file(s) wait for repair, so one of the two stores lacks them. The job file-repairs does it every minute while the jobs run.`);
    rows.slice(0, 100).forEach((r) => c.out(`  ${r.bucket}  ${r.mark}  ${r.action}, missing in ${[r.s3 === 'waiting' && 'the new store', r.supabase === 'waiting' && 'the old store'].filter(Boolean).join(' and ')}, since ${r.at}${r.person ? ', NEEDS A PERSON' : ''}`));
    // A file's name can be a person's name, so it is not printed here.
    c.out("Their names, in the new database: select bucket, key, reason from public.file_repairs where left(md5(key), 8) = '<the mark above>';");
    return { code: NOT, n: rows.length };
  }
  c.out('Files go to both stores, and none waits for repair.');
  return { code: DONE, n: 0 };
}
const filesInBoth = async (c) => (await lookAtFiles(c)).code;

const STILL_OPEN = 'Payment still open';
const byKind = (all) => [...new Set(all.map((x) => x.what))].map((w) => { const ids = all.filter((x) => x.what === w).map((x) => x.id); return `${w}: ${ids.length}: ${ids.join(', ')}`; });
/** Money of the new system whose end nobody knows: [{ what, id }]. The old system knows none of the three as they are here. */
async function unsettled(c) {
  const ask = async (what, sql) => (await c.fresh.query(sql)).rows.map((r) => ({ what, id: r.id }));
  return [
    ...await ask(STILL_OPEN, "select id::text as id from public.payments where lower(status) = 'pending' and razorpay_order_id is not null order by created_at"),
    // The old system has neither of these lists, and could send a refund a second time.
    ...await ask('Paid, and without a place', 'select razorpay_payment_id as id from public.unknown_payments where ended_at is null and is_ours is not false order by first_seen_at'),
    ...await ask('Refund sent to Razorpay without a known end', "select id::text as id from public.refund_requests where status = 'processing' order by created_at"),
  ];
}
const isUndone = async (c) => !(await require('../database-copy/notes').loaded(c.fresh, TABLES)).length;
/** The content load taken back. 1: it stopped, changed nothing, and named the row; back.js put-back does it then. */
async function undoContent(c) {
  if (await isUndone(c)) { c.out('No loaded content stands in the tables both systems have.'); return true; }
  await c.call('newLoad', ['undo']); // 2 is right while no API runs: only the telling failed
  if (await isUndone(c)) return true;
  c.out('The content load was NOT taken back. The way back goes on; the old side gets its own texts back by back.js put-back at the end.');
  return false;
}
/** Everything the new system's payments list of a pause needs: from a day before it began. */
const dayBefore = (at) => new Date(new Date(at).getTime() - DAY).toISOString().replace(/\.\d+/, '');
async function paymentList(c, argv) {
  const r = await c.call('payments', ['check', ...argv]);
  if (r.code !== 1) return answer(r);
  if (c.words['staff-has-the-list']) { c.out(`The list is with staff (${c.words['staff-has-the-list']}). Run it once more tomorrow: this step may be repeated.`); return DONE; }
  c.out('Staff finish each payment above by its number. Tonight somebody has to take the list. When somebody has taken the list, with their initials for AB: --staff-has-the-list=AB');
  return NOT;
}
const beganAt = (rows, step) => rows.find((r) => r.step === step)?.began_at;

// ── The switch ───────────────────────────────────────────────────────────────────────────────
const THERE = [
  {
    name: 'prepare', what: 'Shut both doors of the new system, before its first program starts', repeat: true,
    hand: (c) => ['Tonight\'s version is not released yet, or its tasks (API and jobs) stand at 0.',
      // Nothing here can see that setting.
      ...(c.isHosted ? [`AWS must not compare by itself tonight: "databaseCopy": false in infra/settings/${c.env.KOOTT_ENV}.json, and koott-${c.env.KOOTT_ENV}-watch deployed (infra/README.md). Else it does so at 03:30 in India. From then on no alarm watches the copy: look at copy.js status yourself. After a go-back: on again, and deployed.`] : [])],
    // A job that worked although its door is shut: again, because a program is running that should not.
    holds: (f) => f.doors?.bookings === 'shut' && f.doors.jobs === 'shut' && (Boolean(f.opening) || !f.doors.first_job_at),
    async run(c) {
      if (c.facts.opening) { c.out('The tables of this database were given to the new system already. Another night needs a freshly made database.'); return NOT; }
      for (const door of ['jobs', 'bookings']) { const r = await c.call('doors', [door, 'shut']); if (r.code) return answer(r); }
      // The doors note the first job since bookings were opened, and here they never were. Left there, a job of a quiet
      // day (doors.js, MAKE THE ROW EARLY) would count tonight as one that worked behind the shut door.
      if (c.facts.doors?.first_job_at) {
        await c.fresh.query('update public.switch_doors set first_job_at = null, first_job = null');
        c.out(`A job had worked here before: ${c.facts.doors.first_job}, ${new Date(c.facts.doors.first_job_at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false })} (India). Forgotten now. If that was tonight, a program of the jobs still runs: AWS, the jobs to 0 tasks.`);
      }
      if (!c.facts.stage) await stageIs(c, 'before'); // typed again in the middle of the night it changes no stage
      return DONE;
    },
  },
  {
    name: 'gates', what: 'Everything that must be right before the pause. Reads only; the old system goes on',
    hand: (c) => ['Tonight\'s version is released and quiet. API and jobs: 0 tasks at AWS, also on no Mac.',
      ...(c.isHosted ? ['All addresses of tonight were stored before that release: a one-off task has only what was there then.', `The login of the sender was made, on any day before: ${SENDER_LOGIN}`, `The sender of the way back waits already, and says "No feed is set up yet". ${SENDER}`] : [])],
    needs: { 'old-api': { ...address, why: 'later steps ask there whether the old program is stopped, so it must answer now' } },
    holds: (f, row) => new Date(f.now) - new Date(row.ended_at) < GATES_HOLD || f.oldWrites === null,
    async run(c) {
      c.said.oldApi = c.words['old-api'];
      let red = 0;
      let blind = 0;
      const gate = async (what, look) => { c.out(''); c.out(`GATE ${what}`); const code = await look(); if (code === UNKNOWN) blind += 1; if (code) red += 1; c.out(`${code === 0 ? 'green' : code === 2 ? 'RED, it could not be looked at' : 'RED'}: ${what}`); };
      const piece = (name, argv, more) => async () => answer(await c.call(name, argv, more));
      await gate('1. the copy is healthy', piece('copy', ['status']));
      await gate('2. both databases are the same, compared just now', piece('copy', ['compare']));
      await gate('3. every whole comparison since the copy started is clean, and no day is without one', () => cleanSinceStart(c));
      await gate('4. no row breaks one of the five rules', piece('rules', []));
      await gate('5. the structure is the known one', () => structure(c));
      await gate('6. the old times are whole', piece('times', ['--old-side']));
      await gate('7. files go to both stores', () => filesInBoth(c));
      await gate('8. no program of the new system runs, and both doors are shut', async () => {
        const q = await quiet(c, 0, 'the last program to be gone');
        if (q.code) return answer(q);
        const { firstJobAt, firstJob } = JSON.parse(q.lines.at(-1) || '{}');
        if (firstJobAt) c.out(`The job ${firstJob} worked although its door is shut. AWS: the jobs to 0 tasks. Then the step prepare again.`);
        return firstJobAt ? NOT : DONE;
      });
      await gate('9. the return feed can sign in, and nothing is left of an earlier one', async () => {
        const r = await c.call('back', ['status']);
        if (r.code === 2 || !/NO FEED/.test(r.text)) return r.code === 2 ? UNKNOWN : NOT;
        return feedCanSignIn(c); // without a feed back.js status never tries it
      });
      await gate('10. the old program answers at the address you gave', async () => ((await oldProgram(c, c.words['old-api'])) === 'answers' ? DONE : NOT));
      if (sends(c)) await gate('11. the login of the sender is there on the old side, and signs in', () => senderCanSignIn(c));
      c.out('');
      c.out(red ? `${red} gate(s) are red. The pause does not begin. The old system works on, nobody notices.` : 'All of them are green.');
      return !red ? DONE : blind === red ? UNKNOWN : NOT;
    },
  },
  { ...CODE, name: 'login-code', what: 'A login code by WhatsApp arrived on a phone tonight. Without it nobody opens' },
  {
    name: 'old-lines', what: 'The lines that close the old side and open it again are made and saved. Nothing is closed yet', hand: [],
    needs: { keep: { form: /^\S+$/, show: '<s3:file-copy-reports/a-name-for-tonight>', why: 'the place of that file. Without it nobody knows which rights to give back' } },
    async run(c) {
      const place = `--keep=${c.words.keep}`;
      await c.remember({ keep: c.words.keep });
      // New files must still arrive at Supabase while its tables are closed (STORAGE_MODE=both).
      const r = await c.ask('oldSide', ['lines', '--files-go-on', place]);
      // What it says for a night without these steps would be done too early here, or stands under NEXT.
      const i = r.lines.findIndex((l) => l.startsWith('To close, paste everything below'));
      c.show({ ...r, lines: r.lines.flatMap((l, n) => [...(n === i ? ['Do not paste this now; the step close-old asks for it.'] : []), l.replace(/ Before you close: .*$/, '')]) });
      if (r.code !== 1 || !/there is a file already/.test(r.text)) return answer(r);
      // Cut off before, or a second try of the same night: good as long as the rights are still the ones in it.
      return answer(await c.call('oldSide', ['same', place]));
    },
  },
  {
    name: 'payments', what: 'Wait for payments somebody is making right now, 15 minutes at most',
    hand: (c) => [...(keepOf(c) ? [`Print the block that opens the old side again, and keep it in Supabase's SQL window as a snippet of its own: ${require('../database-copy/oldSide').command('show open', { keep: keepOf(c), production: c.production })}`] : []),
      'Wix: online booking off for every service, plans off sale. Write the last order down, and see that it arrived in the old system.'],
    may: { wait: { form: /^\d{1,2}m$/ } },
    run: (c) => openPayments(c, ['--old', '--wait', c.words.wait || '15m']),
  },
  {
    name: 'close-old', what: 'The old side is closed. NOBODY CAN BOOK from here on',
    hand: ['Render, the old service: "Suspend", within a minute after the payments step. Its jobs stop with it.', 'Type this once before the next line: it looks for a payment begun in the last minute.', ...HOW_TO_CLOSE],
    may: { 'old-stopped-seen-by': by, 'old-api': address },
    holds: (f) => f.oldWrites === null,
    async run(c) {
      const stop = await mustBeSilent(c);
      if (stop !== null) return stop;
      // One may have been begun after the last look. Now it can still be settled in the old system.
      const open = await openPayments(c, ['--old']);
      if (open) { c.out('Do not go on. To let the old system finish them: open the old side if it is closed, "Resume" at Render, and the step payments once more.'); return open; }
      await stageIs(c, 'paused');
      return closedByHand(c);
    },
  },
  {
    name: 'times', what: 'The old system\'s times once more', hand: [],
    run: async (c) => answer(await c.call('times', ['--old-side'])),
  },
  {
    name: 'stop-copy', what: 'Let the last changes arrive, stop the copy, fill in the new system\'s own values', hand: [],
    holds: (f) => Boolean(f.notes.stopped) && !f.copy?.on,
    async run(c) {
      if (c.facts.copy?.on || !c.facts.notes.stopped) {
        const r = await until(c, c.times.arrive, () => c.ask('copy', ['status']), (code) => code === 3, 'the last changes');
        if (r.code) return answer(r);
        const s = await c.call('copy', ['stop']);
        if (s.code) return answer(s);
      } else c.out('The copy stands still already.');
      return answer(await c.call('copy', ['fill-in', '--last']));
    },
  },
  {
    name: 'compare', what: 'Compare every row and every value of both databases', hand: [],
    may: { 'decided-by': decided('go on', false) },
    holds: (f, row) => differedTonight(f).every((r) => row.said?.differed?.includes(r.what)) && Boolean(f.notes.compared?.equal && f.notes.stopped && f.notes.compared.at >= f.notes.stopped.at),
    async run(c) {
      const r = await c.call('copy', ['compare']);
      if (r.code === 1) c.out('Nothing is on its way any more, so this is real. ANSWERS.md, 13. If it takes longer than 15 minutes: night.js go-back');
      if (r.code === 1) c.out('It is written down that a comparison of this night differed. After the repair type this step again: the new comparison must be clean, and then the CEO and founder decide whether the night goes on.');
      return r.code ? answer(r) : afterADifference(c);
    },
  },
  { name: 'check', what: 'The structure of the new database, as the migrations make it', hand: [], run: (c) => structure(c) },
  {
    name: 'files', what: 'The last files are copied and compared',
    hand: (c) => ['Supabase\'s page, the old project, SQL editor, by whoever is signed in there: select bucket_id, count(*) from storage.objects group by bucket_id order by bucket_id;   The sum is <n> (guide, 2.15).',
      `Then copy them, ${at(c)}, with STORAGE_MODE=both for this command alone. The name of the report stands in its last line:`,
      `  STORAGE_MODE=both node scripts/file-copy/run.js copy --from supabase --to s3 --expect total=<n> --reports ${c.isHosted ? 's3:file-copy-reports/switch' : '<folder>'}${c.production ? ' --allow-production --read-production-files <short name of the live project>' : ''}`],
    needs: { 'file-report': { form: /^\S+\.json$/, show: '<report it named, …/report-….json>', why: 'it must be clean, and begun after the old database was closed' } },
    run: fileReport,
  },
  {
    name: 'mark', what: 'Fix the point where the way back begins', hand: [],
    holds: (f) => Boolean(f.notes.back_marked),
    run: async (c) => answer(await c.call('back', ['mark'])),
  },
  {
    name: 'content', what: 'The pages, posts and therapists of koott.in are loaded: is everything there?',
    hand: (c) => [`Load them (guide, 2.17). Each line ${at(c)}, one after the other:`,
      '  node scripts/setListingWebhook.js', `  node scripts/wix-backup/new-load.js report ${c.target}`, `  node scripts/wix-backup/new-load.js write --code <code of the report> ${c.target}`,
      '  Exit code 2 of the write is right: no API runs yet that could be told.'],
    may: { therapist: { form: /^[^=\s]+=\S+$/, many: true } },
    async run(c) {
      // The report does the whole load and takes it back. "No change" is the proof that it is finished. Which settings may
      // name the old system beside it, the load says itself (wix-backup/target.js).
      const r = await c.call('newLoad', ['report', ...[c.words.therapist || []].flat().flatMap((t) => ['--therapist', t])]);
      if (r.code) return answer(r);
      if (/Everything is there already\. No change\./.test(r.text)) return DONE;
      c.out('The load is not finished: the report above still has something to write. Load it as written under "by hand", then type this again.');
      return NOT;
    },
  },
  {
    name: 'rules', what: 'Switch the five rules on, so that nobody is booked twice', hand: [],
    holds: (f) => f.rulesOn,
    async run(c) {
      const r = await c.call('rules', ['--on']);
      if (r.code) c.out('When rows break a rule: night.js go-back. Staff correct them in the old system, and the night is another day.');
      return answer(r);
    },
  },
  {
    name: 'feed', what: 'Turn the copy round: from here on the old database gets what the new one writes',
    hand: (c) => (c.isHosted ? [SENDER, 'Leave that service alone for the 14 days, and never start a sender by hand.'] : []),
    holds: (f) => Boolean(f.notes.back_started) && Boolean(f.feed?.active),
    async run(c) {
      const login = await senderCanSignIn(c);
      if (login) return login;
      const s = await c.call('back', ['start']);
      if (s.code) return answer(s);
      const a = await arrived(c);
      if (a.code) return answer(a);
      return answer(await c.call('back', ['compare']));
    },
  },
  {
    name: 'counts', what: 'No payment is left open that a job would book or send back by itself', hand: [],
    async run(c) {
      const r = await c.call('payments', ['counts']);
      if (r.code === 1) c.out('Both databases are closed now, so nobody can settle it here. Finance looks at Razorpay. Then ask the builder, or night.js go-back.');
      return answer(r);
    },
  },
  {
    name: 'tables', what: 'Give the tables to the new system. After this a second try needs a freshly made database', yes: 'the-first-copy-ends-here',
    hand: ['Finance reads at Razorpay what is collected and not paid out yet, before fees; a second person looks along (guide, 2.19).',
      'It cannot be found tonight: --razorpay-not-known in place of --razorpay-holds= and --by=. Never a guess.'],
    may: { 'razorpay-holds': { form: /^\d{1,9}(\.\d{1,2})?$/, show: '<rupees>' }, by, 'razorpay-not-known': {}, 'looked-at': LOOKED['looked-at'] },
    typed: ['razorpay-holds', 'by'],
    holds: (f) => Boolean(f.opening) && !f.gate.on.length,
    async run(c) {
      const { 'razorpay-holds': held, by: who, 'razorpay-not-known': unknown } = c.words;
      if (Boolean(held) === Boolean(unknown) || Boolean(who) !== Boolean(held || c.words['looked-at'])) { c.out('Say either --razorpay-holds=<rupees> --by=<initials>, or --razorpay-not-known. Nothing was done.'); return NOT; }
      // Whoever carries the changes must be at work now, or the site's first rows would not reach the old side.
      const a = await arrived(c);
      if (a.code) return answer(a);
      return giveTables(c, 'paused', held);
    },
  },
  {
    name: 'programs', what: 'The new system runs, with both doors shut: is it healthy?', repeat: true,
    hand: (c) => [`node scripts/closeKnownPasswords.js --apply${c.production ? ' --allow-production' : ''}   This one ${at(c)} (guide, 2.22). No way back undoes it; the step open asks who did it.`,
      'AWS\'s page, ECS, by whoever is signed in there: the service of the API back to its number of tasks. When they are healthy, the jobs too (guide, 2.24).'],
    needs: { programs: { ...tasks, why: 'another number means that one runs which does not know of the doors' } },
    async run(c) {
      const code = await healthy(c);
      if (code) return code;
      // Only now somebody can be told of the content: the API forgets its old answers, the site reads its pages again.
      return (await c.call('newLoad', ['tell'])).code ? NOT : DONE;
    },
  },
  {
    name: 'shown', what: 'The site as a visitor sees it: does it show therapists and posts?', repeat: true,
    hand: ['Route 53: the four names lead to the new site (guide, 2.29 and 2.30). Bookings are still shut there.'],
    run: (c) => siteShows(c, 'go-back'),
  },
  {
    name: 'open', what: 'OPEN TO EVERYBODY. The simple way back ends here', yes: 'open-for-everybody',
    hand: ['The team has tested, without booking (guide, 2.26 and 2.27).', 'Razorpay: the new webhook "Enabled", the old one "Disabled".', 'The CEO and founder say "open", after the first table of guide 3.02.'],
    needs: { 'decided-by': decided('open', false), 'passwords-closed-by': CLOSED_BY },
    holds: (f) => f.doors?.bookings === 'open',
    async run(c) {
      const { facts: f } = c;
      // Cut off after the door was opened: people book by now, and their open payments must not hold anything up.
      if (f.doors?.bookings === 'open' && !openedByStep(f) && !wasOpened(f)) { c.out(`Bookings were opened by hand, so nobody has asked what this step asks. First: node scripts/switch/doors.js bookings shut${c.production ? ' --allow-production' : ''}   Then type this again.`); return NOT; }
      if (f.doors?.bookings === 'open') { c.out('Bookings are open already.'); return DONE; }
      if (f.doors?.first_job_at) { c.out(`A job has worked before the opening (${f.doors.first_job}). ${JOB_WORKED}`); return NOT; }
      if (!f.rulesOn) { c.out('The five rules are not all on, so two people could get one place. Nothing was opened.'); return NOT; }
      const code = noCode(c);
      if (code) { c.out(code); return NOT; }
      const site = await siteShows(c, 'go-back');
      if (site) return site;
      const programs = last(f.rows, 'programs').said.programs;
      const q = await quiet(c, programs, `the ${programs} API program(s)`);
      if (q.code) { if (q.code === 1) c.out(`If AWS shows another number of API tasks by now, first the step ${c.position.way === 'again' ? 'again-' : ''}programs again, with that number.`); return answer(q); }
      const a = await arrived(c);
      if (a.code) return answer(a);
      // Closed is only the setting of new sessions: whoever wrote there all the same is found here.
      const late = await waiting.notArrived({ old: c.old, fresh: c.fresh });
      if (late.unknown) { c.out(`CANNOT TELL whether something came late on the old side: ${late.unknown}.`); return UNKNOWN; }
      if (late.rows.length) { c.out(`${late.rows.length} row(s) changed on the old side after the comparison and are not here: ${listed(late.rows)}. Nothing was opened. Only the old system has them, so back to it: first ${TO_ZERO}, then night.js go-back. The builder looks tomorrow who wrote there.`); return NOT; }
      const n = await c.call('payments', ['counts']);
      if (n.code) return answer(n);
      const r = await c.call('doors', ['bookings', 'open']);
      if (r.code) return answer(r);
      const began = beganAt(f.rows, 'close-old');
      c.out(`Nobody could book for ${minutes(c.now() - new Date(began))}, from the moment the step close-old began.`);
      c.out(A_MOMENT);
      return DONE;
    },
  },
  {
    name: 'jobs', what: 'Let the jobs work. From here on messages and refunds leave, and no way back recalls one', withoutOld: true, hand: ['LIVE_JOBS is on in the settings of the jobs.'],
    holds: (f) => f.doors?.jobs === 'open',
    run: async (c) => answer(await c.call('doors', ['jobs', 'open'])),
  },
  {
    name: 'list', what: 'Every payment around the pause, asked of Razorpay', repeat: true,
    hand: ['It can be typed at once, and again later: what the jobs have not booked yet stands in it too. 10 minutes after the step jobs they have booked what they can, and the list is shorter.', 'Book one real session meanwhile (guide, 2.32).'],
    may: { 'staff-has-the-list': by },
    run: (c) => paymentList(c, ['--from', dayBefore(beganAt(c.facts.rows, 'payments'))]),
  },
  {
    name: 'remove-copy', what: 'Take the first copy away: it can never go on again, and fills the old database\'s disk. Not to be undone. The return feed is another one and stays', hand: [],
    may: { leave: { form: /^(\d+|all)$/ } },
    run: removeCopy,
  },
];

const minutes = (ms) => `${Math.floor(ms / MINUTE)} min ${Math.round((ms % MINUTE) / 1000)} s`;

const JOB_WORKED = 'AWS: the jobs to 0 tasks. What it did is in the new system alone, so nothing is opened tonight. The way to the old system that loses nothing of it: night.js back-pause. The builder looks tomorrow why it worked.';
/** The API runs in the number that was said, knows of the shut doors and says that it is healthy; and no job has worked behind them. */
async function healthy(c) {
  c.said.programs = c.words.programs;
  const n = Number(c.words.programs);
  // Each writes every 2 seconds, so more than n in the last 6 are more than n now. Twice: one may just have ended.
  const heard = async () => (await c.fresh.query("select count(*)::int as n from public.switch_door_programs where turn is not null and seen_at > clock_timestamp() - interval '6 seconds'")).rows[0]?.n ?? n;
  let now = await heard();
  if (now > n) { await c.sleep(8000); now = await heard(); }
  if (now > n) { c.out(`${now} API programs are at work at this moment, and you said ${n}. Look at AWS how many tasks of the API run, and type this again with that number.`); return NOT; }
  if (now < n) c.out(`${now} API program(s) are heard of so far, and you said ${n}. One that is just starting is waited for, at most ${minutes(c.times.quiet)}. If AWS shows another number of tasks than ${n}, waiting does not help: type this again with that number.`);
  const q = await quiet(c, c.words.programs, 'every API program to say that it knows of the shut door');
  if (q.code) { if (q.code === 1) c.out(`${NEW_NUMBER}.`); return answer(q); }
  if (c.position.way === 'there' && c.facts.doors?.bookings === 'shut' && JSON.parse(q.lines.at(-1)).firstJobAt) { c.out(`A job HAS WORKED although its door is shut. ${JOB_WORKED}`); return NOT; }
  const { rows: [hook] } = await c.fresh.query("select url from public.internal_webhooks where name = 'listing_changed'");
  if (!hook) { c.out('The database has no address for the API: node scripts/setListingWebhook.js'); return NOT; }
  const well = await c.fetch(new URL('/health', hook.url), { redirect: 'manual', signal: AbortSignal.timeout(10000) }).then((r) => r.status === 200, () => false);
  if (!well) { c.out('The API does not say that it is healthy.'); return NOT; }
  c.out('The API says that it is healthy.');
  return DONE;
}

/** The comparison is clean now. When another of this night differed, the night goes on only when the CEO and founder say so, about just those. */
async function afterADifference(c) {
  const runs = differedTonight(c.facts);
  if (!runs.length) return DONE;
  const ids = runs.map((r) => r.what);
  const shown = c.position.rows.findLast((r) => r.step === c.step && r.said?.asked === 'decided-by')?.said.differed || [];
  c.out('');
  c.out(`ATTENTION: ${runs.length} WHOLE COMPARISON(S) OF THIS NIGHT DIFFERED. The one of just now is clean. What was not the same:`);
  runs.forEach((r) => (r.named || ['(not written down)']).forEach((l) => c.out(`  ${r.time}: ${l}`)));
  if (givesUp(c, 'decided-by', ids.every((x) => shown.includes(x)) ? ids.length : Infinity)) { c.out('The CEO and founder have decided that the night goes on.'); await c.remember({ differed: ids }); return DONE; }
  await c.remember({ asked: 'decided-by', lost: ids.length, differed: ids });
  c.out('The night does not go on by itself after that. Say to the CEO and founder what stands above, and whether it is known why it differed. Only when they say "go on" aloud; nobody says it for them:');
  c.out(`  ${c.line({ 'decided-by': 'ceo-and-founder' })}`);
  c.out('It compares once more. Else back to the old system: night.js go-back');
  return NOT;
}

/** The rule of the clean comparisons, asked by the step gates. */
async function cleanSinceStart(c) {
  const r = await c.call('copy', ['history']);
  if (r.code) return answer(r);
  const days = /^For the switch: CLEAN\..* on (\d+) day\(s\)/m.exec(r.text)?.[1];
  if (!days) return NOT;
  c.said.cleanDays = Number(days);
  c.out(`Clean on ${days} day(s), with the comparison of just now. No number of days is asked for: whoever decides about the switch knows this one.${/is not known here/.test(r.text) ? ' The day the copy started is NOT KNOWN: counted from the first comparison.' : ''}`);
  return DONE;
}

async function structure(c) {
  if (!c.env.FRESH_DATABASE_URL) { c.out('FRESH_DATABASE_URL is not set. Without the database made by the migrations alone a lost trigger or right is not seen.'); return UNKNOWN; }
  return answer(await c.call('check', []));
}

/** The stage, and a moment in which a kill finds it written and nothing else. */
async function stageIs(c, stage) { await setStage(c.fresh, stage); await c.moment(`stage ${stage}`); }

async function removeCopy(c) {
  const { leave } = c.words;
  const remove = (word) => c.call('copy', ['remove', ...(word ? [`--leave=${word}`] : [])]);
  // `all` is no number that somebody read. So copy.js says first what would be lost, now too.
  let r = await remove(leave === 'all' ? null : leave);
  if (r.code !== 1 || !/--leave=/.test(r.text)) return answer(r);
  const lost = Number(/(\d+) row\(s\) changed on the old side/.exec(r.text)?.[1] || 1e9); // it cannot say which: more than any number
  if (leave === 'all' && givesUp(c, 'leave', lost)) r = await remove('all');
  else await asks(c, 'leave', lost);
  if (r.code === 1) c.out('When each row it names is dealt with, type this again with the --leave= it said.');
  return answer(r);
}

/** The login koott_back as `back.js mark` and the sender will use it. */
async function feedCanSignIn(c) {
  const { Say, safeError } = require('../database-copy/sides');
  const RIGHTS = 'The admin of the new server runs once: node scripts/database-copy/backRights.js';
  try {
    const { rows: [may] } = await require('../database-copy/backSlot').asBack(c, (client) => client.query("select rolreplication or coalesce((select pg_has_role(current_user, oid, 'member') from pg_roles where rolname = 'rds_replication'), false) as streams from pg_roles where rolname = current_user"));
    c.out(may?.streams ? 'The login koott_back signs in, and may stream changes.' : `The login koott_back signs in, and may not stream changes. ${RIGHTS}`);
    return may?.streams ? DONE : NOT;
  } catch (err) { c.out(err instanceof Say ? `${err.message}.` : `The login koott_back could not be tried: ${safeError(err)}.`); return err instanceof Say ? NOT : UNKNOWN; }
}

/** The file copy's own paper: clean, whole, the right way, and begun after the old side was closed. */
async function fileReport(c) {
  const place = c.words['file-report'];
  const at = place.lastIndexOf('/');
  let paper;
  try { paper = await c.readReport(at < 0 ? '.' : place.slice(0, at), place.slice(at + 1)); } catch (err) { c.out(`CANNOT TELL: the report could not be read (${err.message}).`); return UNKNOWN; }
  if (!paper) { c.out(`There is no report ${place}.`); return NOT; }
  const closed = last(c.facts.rows, 'close-old').began_at;
  const wrong = [
    paper.unfinished && 'it was not finished', paper.clean !== true && 'it is not clean', !(paper.from === 'supabase' && paper.to === 's3') && 'it does not go from Supabase to S3',
    !(new Date(paper.startedAt) > new Date(closed)) && 'it was begun before the old database was closed, so a later file can be missing', c.production && !paper.productionRead && 'it did not read the live store',
  ].filter(Boolean);
  if (wrong.length) { c.out(`The file report does not count: ${wrong.join('; ')}. Copy again.`); return NOT; }
  c.out(`Clean: ${paper.equal} files are the same on both sides. Compare that with the number you counted.`);
  return filesInBoth(c);
}

// ── The return after the opening ─────────────────────────────────────────────────────────────
const lastPrograms = (c) => c.words.programs || c.position.rows.findLast((r) => r.said?.programs)?.said.programs;

/** The open lines of session_work: { code, n }. */
async function openWork(c) {
  const r = await c.call('repair', ['work']);
  return { code: answer(r), n: r.code === 1 ? Number(/Open lines of session_work: (\d+)/.exec(r.text)?.[1] || 0) : 0 };
}
/**
 * The jobs worked on after the looks of back-payments, back-work and back-files, and can have booked, sent back or left
 * something since. Now they stand still, so what is found here is the last word.
 */
async function leftByJobs(c) {
  c.out('');
  c.out('The three looks once more, now that no job works:');
  const seen = last(c.position.rows, 'back-payments')?.said.seen || [];
  const money = (await unsettled(c)).filter((x) => !seen.includes(x.id));
  byKind(money).forEach((l) => c.out(l));
  c.out(money.length ? 'These are new since the step back-payments. Finance looks each up at Razorpay: the old system knows nothing of them.' : 'Money: nothing new since the step back-payments.');
  const work = await openWork(c);
  if (work.code === UNKNOWN) return UNKNOWN;
  const files = await lookAtFiles(c);
  const n = money.length + work.n + files.n;
  if (!money.length && !work.code && !files.code) return DONE;
  if (givesUp(c, 'staff-has-the-list', n)) { c.out(`The list is with staff (${c.words['staff-has-the-list']}).`); return DONE; }
  await asks(c, 'staff-has-the-list', n);
  c.out('No job finishes these any more: the clients get no link and no message, the money is settled by nobody, the files are missing in the old system. Somebody does each by hand (work: node scripts/repair-bookings.js close <line> after it). When somebody has the whole list, with their initials for AB: --staff-has-the-list=AB');
  return NOT;
}

const BACK = [
  {
    name: 'back-pause', what: 'Bookings are paused on the new system. People can still read', first: true, withoutOld: true,
    hand: ({ facts: f }) => ['Pausing needs no decision: anybody who may type this pauses when something is wrong.', wasOpened(f) || openedByStep(f) ? 'Then the CEO and founder say "back" or "go on" (guide, 3.02). "Go on" is the step stay.'
      : 'The new system was never opened by the step open. So the step stay does not lead on after this, only the return to the old system does. It loses nothing.'],
    needs: { programs: anyTasks },
    holds: (f) => f.doors?.bookings === 'shut',
    async run(c) {
      const n = Number(c.words.programs);
      c.said.programs = c.words.programs;
      if (openedByStep(c.facts)) await c.remember({ wasOpen: true }); // before the door says otherwise
      const r = await c.call('doors', ['bookings', 'shut']);
      if (r.code) return answer(r);
      await stageIs(c, 'paused_back');
      // Without a program nobody finishes that work, so nobody waits for it.
      const q = await quiet(c, n, 'bookings under way, with their links and messages', n ? (s) => s.workLeft > 0 : null);
      if (q.only) { c.out('Nothing is under way any more, but the links and messages of some bookings were not finished by the jobs. The step back-work names each.'); return DONE; }
      if (q.code === 1) c.out(`Bookings are shut already. ${NEW_NUMBER}: --programs=0 when none runs at all.`);
      return answer(q);
    },
  },
  {
    name: 'back-payments', what: 'Payments and refunds whose end is not known yet', withoutOld: true,
    hand: ['Finance sits beside, signed in to Razorpay.'],
    may: { wait: { form: /^\d{1,2}m$/ }, 'go-on-with-open': { form: /^\d+$/ }, 'finance-has-the-list': by },
    async run(c) {
      const open = await openPayments(c, ['--wait', c.words.wait || '15m']);
      if (open) return open;
      const all = await unsettled(c);
      const shown = c.position.rows.findLast((r) => r.step === c.step && r.said?.seen)?.said.seen || [];
      c.said.seen = all.map((x) => x.id); // ids: what is new after the jobs have stopped is found by them
      const rest = all.filter((x) => x.what !== STILL_OPEN);
      if (!rest.length) { c.out('No payment without a place, no refund without its end.'); return DONE; }
      byKind(rest).forEach((l) => c.out(l));
      // One that this step has not shown before is on nobody's list, also when there are as many as then.
      if (givesUp(c, 'finance-has-the-list', rest.every((x) => shown.includes(x.id)) ? rest.length : Infinity)) { c.out(`Finance has the list (${c.words['finance-has-the-list']}).`); return DONE; }
      await asks(c, 'finance-has-the-list', rest.length);
      c.out('Finance looks each one up at Razorpay now: the old system knows nothing of them. When somebody has the list, with their initials for AB: --finance-has-the-list=AB');
      return NOT;
    },
  },
  {
    name: 'back-work', what: 'No booking still waits for its link or its messages', hand: [], withoutOld: true,
    may: { 'staff-has-the-list': by },
    async run(c) {
      const w = await openWork(c);
      if (w.code !== NOT) return w.code;
      c.out('Look at each of these sessions by hand, then close its line: node scripts/repair-bookings.js close <line>');
      if (givesUp(c, 'staff-has-the-list', w.n)) { c.out(`Staff have the list (${c.words['staff-has-the-list']}), and tell these clients themselves.`); return DONE; }
      await asks(c, 'staff-has-the-list', w.n);
      c.out('Or go on without: then their link and messages never leave by themselves, and nothing in the old system shows it. Staff tell each of these clients. When somebody has the list, with their initials for AB: --staff-has-the-list=AB');
      return NOT;
    },
  },
  {
    name: 'back-files', what: 'Every new file is in the old store too', hand: [], withoutOld: true,
    may: { 'staff-has-the-list': by },
    async run(c) {
      const files = await lookAtFiles(c);
      if (!files.code) return DONE;
      if (givesUp(c, 'staff-has-the-list', files.n)) { c.out(`Staff have the list (${c.words['staff-has-the-list']}), and bring these files to the old system by hand.`); return DONE; }
      await asks(c, 'staff-has-the-list', files.n);
      if (c.env.STORAGE_MODE !== 'both') c.out(`Copy them back, at AWS as a one-off task: STORAGE_MODE=both node scripts/file-copy/run.js copy --from s3 --to supabase --expect total=<files counted in S3> --reports ${c.isHosted ? 's3:file-copy-reports/back' : '<folder>'}${c.production ? ' --allow-production --read-production-files <short name of the live project>' : ''}`);
      c.out('Or go on without: then the old system does not find these files, and says so to whoever opens one. They stay in the new store. When somebody has the list, with their initials for AB: --staff-has-the-list=AB');
      return NOT;
    },
  },
  {
    name: 'back-stop', what: 'The new system\'s jobs stop, and what they left since the last looks is named', hand: [], withoutOld: true,
    may: { programs: anyTasks, 'staff-has-the-list': by },
    holds: (f) => f.doors?.jobs === 'shut',
    async run(c) {
      const r = await c.call('doors', ['jobs', 'shut']);
      if (r.code) return answer(r);
      const q = await quiet(c, lastPrograms(c), 'the jobs that still run');
      if (c.words.programs) c.said.programs = c.words.programs;
      if (q.code) { if (q.code === 1) c.out(`${NEW_NUMBER}: --programs=<number>, 0 when none runs.`); return answer(q); }
      return leftByJobs(c);
    },
  },
  {
    name: 'back-stopped', what: 'No program of the new system runs any more', withoutOld: true,
    hand: ['AWS: the jobs to 0 tasks, then the API to 0. Leave the sender and the site running.', 'It takes up to 2 minutes until a stopped program counts as gone.'],
    run: async (c) => answer(await quiet(c, 0, 'the last program to be gone')),
  },
  {
    name: 'back-close', what: 'Close the new system\'s tables, take koott.in\'s texts back, let everything arrive on the old side', hand: [],
    may: { 'leave-the-feed': by },
    holds: (f) => !f.gate.off.length,
    async run(c) {
      const { notes, feed } = c.facts;
      const r = await c.call('copy', ['close']);
      if (r.code) return answer(r);
      await undoContent(c);
      if (notes.returned && !notes.back_marked && !feed) c.out('The return feed was ended here already, so nothing is on its way.');
      else {
        const a = await arrived(c);
        const same = a.code ? a : await c.call('back', ['compare']);
        if (same.code) { const stop = await leftBehind(c, /^ARRIVED/m.test(a.text)); if (stop !== null) return stop; }
      }
      c.out('KEEP THIS LIST. It is what the old system does not get:');
      return answer(await c.call('back', ['held']));
    },
  },
  {
    name: 'back-end', what: 'End the return feed. AFTER THIS ONLY THE OLD SYSTEM CAN GO ON', yes: 'no-way-forward',
    hand: ({ facts: f }) => ['The list of the step before is saved.', 'Render, the old service: it says "Suspended", its last deploy is green, and nothing was changed there since the night. The old program is NOT started for a try: it would take bookings.', 'Say aloud: everything has arrived, or its list is with staff, and we go back.', ...(wasOpened(f) ? ['Until now the step stay leads forward again.'] : [])],
    needs: { 'decided-by': decided('back'), 'render-looked-at-by': { ...by, why: 'when the old program does not start after this step, both systems are down' } },
    may: { 'old-stopped-seen-by': by, 'old-api': address, 'leave-the-feed': by, 'leave-it-open': by, 'sender-login-seen-by': by },
    async run(c) {
      const stop = await mustBeSilent(c);
      if (stop !== null) return stop;
      if (c.facts.oldWrites !== null && !c.facts.notes.returned && !givesUp(c, 'leave-it-open')) {
        c.out(`The old side is open already: ${c.facts.oldWrites}. It is opened after this step, by back-open-old. Closed until then, the new system could still open again if the old program does not start.`);
        await show(c, 'close');
        await asks(c, 'leave-it-open');
        c.out('Only when it cannot be closed: that way forward is then lost, and this database never opens again. With your initials for AB: --leave-it-open=AB');
        return NOT;
      }
      const left = last(c.position.rows, 'back-close')?.said.left !== undefined;
      let r = await endFeed(c, left);
      if (r.code === 1 && !left) {
        const no = await leftBehind(c, /everything has arrived/.test(r.text));
        if (no !== null) return no;
        r = await endFeed(c, true);
      }
      return r.code ? answer(r) : senderIsGone(c);
    },
  },
  {
    name: 'back-remove', what: 'Take the first copy away, and the old texts back where the content load could not be undone', hand: [],
    may: { leave: { form: /^(\d+|all)$/ }, 'staff-has-the-list': by },
    async run(c) {
      const code = await removeCopy(c);
      if (code || await isUndone(c)) return code;
      const r = await c.call('back', ['put-back']);
      if (r.code !== 1 || c.words['staff-has-the-list']) return r.code === 1 ? DONE : answer(r);
      if (!/NOT put back, for staff/.test(r.text)) {
        c.out('The reason stands above. When the old side is open already, close it again:');
        await show(c, 'close');
        c.out('Or go on: then the old system shows texts of koott.in in its event pages and therapists.');
      }
      c.out('Staff correct these in the old system once it runs. When somebody has the list, with their initials for AB: --staff-has-the-list=AB');
      return NOT;
    },
  },
  {
    name: 'back-open-old', what: 'The old side is open again, and the old program runs',
    hand: ['Of the new system only the site still serves anybody at AWS: the API and the jobs stand at 0 tasks.', ...HOW_TO_OPEN, 'After that Render, the old service: "Resume".',
      'The first thing in the old system: staff shut out the therapists that the kept list names as switched off.'],
    may: { 'old-runs-seen-by': by, 'rights-seen-by': by, 'old-api': address },
    holds: (f) => f.oldWrites !== null,
    async run(c) {
      if (c.words['old-api']) c.said.oldApi = c.words['old-api'];
      const code = await openedByHand(c);
      if (code) return code;
      await stageIs(c, 'gone_back');
      const runs = await mustAnswer(c);
      if (!runs) c.out(`It took ${minutes(c.now() - new Date(beganAt(c.position.rows, 'back-pause')))} from the step back-pause to here. NOT FINISHED YET FOR CLIENTS: they reach the old system only when what stands under NEXT is done.`);
      return runs;
    },
  },
  {
    name: 'back-list', what: 'Every payment around this pause, asked of Razorpay and looked up in the old database', repeat: true,
    hand: ['Route 53: the web addresses lead to the old site again (guide, 3.07).', 'Razorpay: the old webhook "Enabled", the new one "Disabled" (guide, 3.07).', 'Wix: online booking and plans on again (guide, 3.08). From here on clients can book.'],
    may: { 'staff-has-the-list': by },
    run: (c) => paymentList(c, ['--old', '--from', dayBefore(beganAt(c.position.rows, 'back-pause'))]),
  },
];
/**
 * After back-end both sides are closed and equal, and then the old program does not start: the new system opens again.
 * Only as long as the old side has taken nothing since. Never the next step by itself: a person begins it by its name.
 * The old side stays closed, and gets a new feed from this moment on, so a later return is possible. When rows were left
 * behind for it no feed can begin (back.js mark); then the new system opens without a way back, when a person says so.
 */
const AGAIN = [
  {
    name: 'again-look', first: true, what: 'THE OLD PROGRAM DOES NOT START: may the new system open again?', yes: 'the-old-system-did-not-start',
    hand: ['Render, the old service: "Suspend", so that it cannot start later by itself.', ...HOW_TO_CLOSE],
    may: { 'old-stopped-seen-by': by, 'old-api': address, ...LOOKED },
    holds: (f) => f.oldWrites === null,
    async run(c) {
      if (!looked(c)) return NOT;
      const stop = await mustBeSilent(c);
      if (stop !== null) return stop;
      return (await closedByHand(c)) || untouched(c);
    },
  },
  {
    name: 'again-feed', what: 'A new way back begins here, where both sides are equal',
    hand: (c) => ['Only when the login koott_back was taken away since: the admin of the new server runs node scripts/database-copy/backRights.js', ...(c.isHosted ? [`The login of the sender was taken away by the return. Make it again, as a one-off task: ${SENDER_LOGIN}`, SENDER] : [])],
    may: { 'no-way-back-any-more': by },
    holds: (f, row) => Boolean(row.said.unfed) || (Boolean(f.notes.back_started) && Boolean(f.feed?.active)),
    async run(c) {
      // The end of the return took it away. Without a new way back nobody needs it.
      const login = c.words['no-way-back-any-more'] ? DONE : await senderCanSignIn(c);
      if (login) return login;
      if (!c.facts.notes.back_marked) {
        const m = await c.call('back', ['mark']);
        // It begins only where both sides are equal. copy.js open also goes on without it.
        if (m.code === 1) {
          if (givesUp(c, 'no-way-back-any-more')) { await c.remember({ unfed: true }); c.out('No new way back begins. The new system goes on without one.'); return DONE; }
          await asks(c, 'no-way-back-any-more');
          c.out('First put right what stands above, if that can be done, and type this again: it gives the new system a way back.');
          c.out('Rows that were left behind for the old system cannot be brought there any more. Then the new system can open without a way back. Known first: no booking and no payment reaches the old system from then on, and Koott could go back only with those entered by hand. The CEO and founder know that. With your initials for AB: --no-way-back-any-more=AB');
        }
        if (m.code) return answer(m);
      }
      const s = await c.call('back', ['start']);
      return s.code ? answer(s) : answer(await arrived(c));
    },
  },
  {
    name: 'again-tables', what: 'The tables go to the new system again', hand: [], may: LOOKED,
    holds: (f) => !f.gate.on.length,
    async run(c) {
      if (!looked(c)) return NOT;
      const a = await carried(c);
      return a.code ? answer(a) : giveTables(c, 'paused_back');
    },
  },
  { ...CODE, name: 'again-code', what: 'A login code by WhatsApp arrived on a phone tonight. Without it nobody opens' },
  { name: 'again-programs', what: 'The new system runs, with both doors shut: is it healthy?', repeat: true, hand: ['AWS: the service of the API back to its number of tasks. When they are healthy, the jobs too.'], needs: { programs: { ...tasks, why: 'another number means that one runs which does not know of the doors' } }, run: (c) => healthy(c) },
  {
    name: 'again-open', what: 'OPEN TO EVERYBODY, on the new system', yes: 'open-for-everybody',
    hand: ['Web addresses and Razorpay\'s webhook lead to the new system.', 'The CEO and founder say "open".'],
    needs: { 'decided-by': decided('open', false) },
    may: { ...LOOKED, 'passwords-closed-by': CLOSED_BY },
    also: (f) => (last(f.rows, 'open') ? [] : ['passwords-closed-by']), // the step open has not asked for it here
    holds: (f) => f.doors?.bookings === 'open' && f.doors.jobs === 'open',
    async run(c) {
      if (c.facts.doors?.bookings === 'open') { c.out('Bookings are open already.'); return answer(await c.call('doors', ['jobs', 'open'])); } // cut off between the two
      if (!looked(c)) return NOT;
      if (!c.facts.rulesOn) { c.out('The five rules are not all on, so two people could get one place. Nothing was opened.'); return NOT; }
      if (c.facts.oldWrites !== null) { c.out(`The old database is not closed: ${c.facts.oldWrites}. Two systems would take bookings. Nothing was opened.`); return NOT; }
      const code = noCode(c);
      if (code) { c.out(code); return NOT; }
      const site = await siteShows(c, 'back-pause');
      if (site) return site;
      const { programs } = last(c.position.rows, 'again-programs').said;
      const q = await quiet(c, programs, `the ${programs} API program(s)`);
      if (q.code) { if (q.code === 1) c.out(`If AWS shows another number of API tasks by now, first the step ${c.position.way === 'again' ? 'again-' : ''}programs again, with that number.`); return answer(q); }
      const a = await carried(c);
      if (a.code) return answer(a);
      // The old side was open between the two systems. A booking it took then is in no other place.
      if (await oldRows(c)) { c.out('Or back to the old system, which has them: night.js back-pause'); return NOT; }
      for (const door of ['bookings', 'jobs']) { const r = await c.call('doors', [door, 'open']); if (r.code) return answer(r); }
      c.out(A_MOMENT);
      return DONE;
    },
  },
  { ...THERE.find((s) => s.name === 'content'), name: 'again-content', what: 'The texts of koott.in were taken back for the return: are they loaded again?' },
  { name: 'again-list', repeat: true, what: 'Every payment around the pause, asked of Razorpay', hand: [], may: { 'staff-has-the-list': by }, run: (c) => paymentList(c, ['--from', dayBefore(c.facts.rows.findLast((r) => r.step === 'back-pause').began_at)]) },
];
AGAIN.forEach((s) => { s.way = 'again'; });
THERE.forEach((s) => { s.way = 'there'; });
BACK.forEach((s) => { s.way = 'back'; });

// ── Two that stand outside the order ─────────────────────────────────────────────────────────
/**
 * Before the opening, from wherever the night stands: the old system takes bookings again, and the first copy runs.
 * Cut off anywhere it is typed again. What the databases cannot say afterwards is remembered in its own row at once:
 *   carried   the feed had begun, so the old side may hold texts of koott.in
 *   put       back.js put-back was done
 *   texts     they were not taken back by the feed: back.js put-back
 *   ending    how the feed is being ended
 */
const WITHOUT_FEED = 'Only when that is not possible, the old system can open without the rest of the feed. No booking and no payment is lost, because nobody could book here. But the old system may still hold texts of koott.in in its event pages and therapists: this step then puts the earlier ones back, and names each row where that fails, for staff to correct by hand. With your initials for AB: --leave-the-feed=AB';
const GO_BACK = {
  name: 'go-back', what: 'Back to the old system, as long as nobody could book on the new one', yes: 'back-to-the-old-system',
  hand: ['AWS: the jobs and the API of the new system to 0 tasks.'],
  needs: { 'decided-by': decided('back') },
  may: { 'old-runs-seen-by': by, 'rights-seen-by': by, 'old-api': address, 'staff-has-the-list': by, 'leave-the-feed': by, 'give-the-copy-up': by, 'sender-login-seen-by': by },
  refuse(c) {
    if (['back', 'again'].includes(c.position.way)) return 'a return after the opening has begun; it goes on step by step';
    const why = openedToAll(c.facts);
    return why && `${why}. What was booked would be lost this way. The return that loses nothing begins with: night.js back-pause`;
  },
  async run(c) {
    const { facts: f } = c;
    if (c.words['old-api']) c.said.oldApi = c.words['old-api'];
    const known = Object.assign({}, ...f.rows.filter((r) => r.step === 'go-back').map((r) => r.said));
    const remember = async (what) => { Object.assign(known, what); await c.remember(what); };
    if (last(f.rows, 'prepare')) {
      c.out(`This goes on only when no program of the new system runs: ${TO_ZERO}.`);
      const q = await quiet(c, 0, 'the last program of the new system to be gone');
      if (q.code === 1) c.out(`THE CAUSE: a program of the new system still runs, or was stopped less than 2 minutes ago (the lines above). First ${TO_ZERO}. When AWS shows none any more, type this again.`);
      if (q.code) return answer(q);
    }
    if (f.notes.back_started || f.opening) await remember({ carried: true });
    if (f.opening && !known.over) { const r = await c.call('copy', ['close']); if (r.code) return answer(r); }

    const undone = await undoContent(c);
    if (!undone) await remember({ texts: true });
    if (f.notes.back_marked || f.feed) {
      if (!known.ending) {
        let leave = !known.carried || !undone;
        const a = leave ? null : await arrived(c);
        if (a?.code) {
          if (!givesUp(c, 'leave-the-feed')) { await asks(c, 'leave-the-feed'); c.out(`Look above why (ANSWERS.md, 21), put it right, and type this again. ${WITHOUT_FEED}`); return answer(a); }
          leave = true;
          await remember({ texts: true });
        }
        await remember({ ending: leave ? '--leave' : 'whole' });
      }
      if (known.ending === 'whole' && c.words['leave-the-feed'] && givesUp(c, 'leave-the-feed')) await remember({ ending: '--leave', texts: true });
      const r = await endFeed(c, known.ending === '--leave');
      if (r.code) { if (known.ending === 'whole') await asks(c, 'leave-the-feed'); c.out(`Type this again.${known.ending === 'whole' ? ` ${WITHOUT_FEED}` : ''}`); return answer(r); }
    }
    if (known.ending) { const login = await senderIsGone(c); if (login) return login; } // also when it is typed again after that
    if (known.texts && known.carried && !known.put) {
      if (f.oldWrites !== null) { c.out(`The old side was opened too early: ${f.oldWrites}. It may still hold texts of koott.in, and they are put back only while it is closed.`); HOW_TO_CLOSE.forEach((l) => c.out(l)); return NOT; }
      const r = await c.call('back', ['put-back']);
      if (r.code && !(c.words['staff-has-the-list'] && /NOT put back, for staff/.test(r.text))) { c.out('When it named rows, staff correct them in the old system. When somebody has the list: --staff-has-the-list=AB'); return answer(r); }
      await remember({ put: true });
    }

    if (undone && !f.opening && !known.over && !(c.words['give-the-copy-up'] && givesUp(c, 'give-the-copy-up'))) {
      const off = await c.call('rules', ['--off']);
      if (off.code) return answer(off);
      if (f.copy && !f.copy.on) {
        const r = await c.call('copy', ['resume']);
        if (r.code) {
          await asks(c, 'give-the-copy-up');
          c.out('When it says that this database is not used any more, or it cannot be put right tonight: the old system can open without the copy. Lost with it is the copy alone, no booking and no payment: another switch then needs a freshly made database, a new first load, and its clean days again. With your initials for AB: --give-the-copy-up=AB');
          return answer(r);
        }
      }
    } else {
      const r = await c.call('copy', ['remove', '--leave=all']);
      if (r.code) return answer(r);
      await remember({ over: 'a way back ended here, and the first copy could not go on. Another try begins with a freshly made database' });
    }
    // The last step of every way back.
    const open = await openedByHand(c);
    if (open) return open;
    await stageIs(c, 'before');
    if (!known.over) {
      const r = await until(c, c.times.arrive, () => c.ask('copy', ['status']), (code) => code === 3, 'the copy');
      if (r.code) { c.out('The old system may be used already. The copy to the new side is not well: ANSWERS.md.'); return answer(r); }
    }
    Object.assign(c.said, known);
    if (!oldApi(c)) { c.out('Nothing was closed tonight, so the old system was never away.'); return DONE; }
    const runs = await mustAnswer(c);
    if (!runs) c.out('Now by hand: Wix bookings and plans on again; Razorpay\'s old webhook and the web addresses, if they were moved (guide, 3.03 and 3.04).');
    return runs;
  },
};

/** The other way out of a pause after the opening: the new system goes on. Until back-end. */
const STAY = {
  name: 'stay', what: 'No return: the new system takes bookings again', yes: 'open-for-everybody',
  hand: ['If they were stopped: the API back to its number of tasks at AWS, then the jobs.'],
  needs: { 'decided-by': decided('go on'), programs: { ...tasks, why: 'another number means that one runs which does not know of the doors' } },
  may: { 'no-way-back-any-more': by, ...LOOKED },
  refuse(c) {
    if (c.position.way !== 'back') return 'no return has begun';
    // back.js end writes this before it takes anything away, and copy.js open takes it out again.
    if (c.facts.over || c.facts.notes.returned) return 'the return feed was ended, so nothing would reach the old side any more. Only the old system can go on. When its program does not start after the step back-end: night.js again-look';
    if (!wasOpened(c.facts)) return `the new system was never opened by the step open, so nobody has looked at the login code, the passwords, what the site shows and the open payments, and stay asks for none of them. Nothing was opened. The return leads on, and loses nothing that was taken here: night.js ${c.position.next?.name || 'back-pause'}`;
    return null;
  },
  async run(c) {
    if (!looked(c)) return NOT;
    if (c.facts.oldWrites !== null) { c.out(`The old database is not closed: ${c.facts.oldWrites}. Two systems would take bookings. Nothing was opened.`); return NOT; }
    const q = await quiet(c, c.words.programs, `the ${c.words.programs} API program(s)`);
    if (q.code) return answer(q);
    c.said.programs = c.words.programs;
    const a = await arrived(c);
    if (a.code === 2) return UNKNOWN;
    if (a.code && /^ARRIVED/m.test(a.text)) c.out('The rows named above are not right on the old side yet. The feed goes on; see to them tomorrow (ANSWERS.md, 21).');
    else if (a.code && !givesUp(c, 'no-way-back-any-more')) {
      await asks(c, 'no-way-back-any-more');
      c.out('First put the feed right (ANSWERS.md, 21), and type this again: it keeps the way back.');
      c.out('The new system can open without it. Known first: from then on no booking and no payment reaches the old system, and what is missing there now stays missing. Koott could go back only with those entered by hand. The CEO and founder know that. With your initials for AB: --no-way-back-any-more=AB');
      return NOT;
    }
    // The old side may have been open for a while. What it took is in no other place. With the tables closed copy.js open looks.
    const code = c.facts.gate.on.length ? await giveTables(c, 'paused_back') : await oldRows(c);
    if (code) { c.out('Nothing was opened. Or go on with the return.'); return code; }
    if (!c.facts.gate.on.length) await stageIs(c, 'switched');
    for (const door of ['bookings', 'jobs']) { const r = await c.call('doors', [door, 'open']); if (r.code) return answer(r); }
    c.out(A_MOMENT);
    if (c.facts.rows.some((r) => r.step === 'back-close')) c.out(`koott.in's texts were taken back. Load them again now: node scripts/wix-backup/new-load.js report ${c.target}, then write.`);
    return DONE;
  },
};

module.exports = { STEPS: [...THERE, ...BACK, ...AGAIN], ASIDE: [GO_BACK, STAY], TO_ZERO, closedByHand, openedByHand, oldProgram };
