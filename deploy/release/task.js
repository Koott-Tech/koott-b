#!/usr/bin/env node
/**
 * Starts one command of this list inside Amazon AFTER a release, as a one-off task, and shows what it says.
 * Before the first release it is once.js. Runs on a Mac, with the sign-in of the person who works.
 *
 *   node deploy/release/task.js <word> --target staging|production [--allow-production]
 *
 *   times                       is every time in the old database one that can be copied whole? Reads only
 *   copy status                 how the copy is. Reads only
 *   copy start                  starts the copy *
 *   copy fill-in                gives the copied rows the values only the new system has *
 *   copy compare                are both databases the same? Notes its answer in the new one, and changes nothing else
 *   copy history                every comparison, on how many days, and whether all since the copy started are clean. Reads only
 *   copy remove [--leave=<n>|--leave=all]   takes the copy away on both sides *
 *   opened                      was the site ever opened to clients on this database? Reads only
 *   shown                       does the site show therapists and posts? Only once the web addresses have moved. Reads only
 *   knows <table.column | table | function:name>   does the database API know it? Reads only. A function also as
 *                               'name()', in quotes: without them the Terminal stops at the brackets
 *   staff-list                  is everybody of the old staff list in the new database? The list is read out of this repo's
 *                               git history here; the task gets employee ids and short digests, no name, no address. Reads only
 *   reports-waiting             which assessment reports go to staff once the jobs run? Reads only
 *   tied-logins                 how many therapists are tied to a login of another role? Reads only
 *   last                        how the one that was started last from here goes on, or ended
 *
 *   * In production it says what will happen and asks a person for a word, in the Terminal. Nothing else can answer.
 *
 * On the beta only, each copy command also with --next: INTO koott_next, while the beta stays on koott
 * (scripts/copy-trial/on-next.js). And with it alone:
 *   copy again --next           empties koott_next and copies everything again, also after copy remove --next
 *   copy migrate --next         after a release with a new migration, and after copy remove --next: brings it into koott_next too
 *
 * It runs in the task definition of the last good release, with its image, settings and rights, and makes no
 * definition. Never beside a release, once.js or another one-off task. The look every five minutes does not count.
 *
 * Ctrl-C, a closed lid or the limit of waiting end only the watching, never the task: `last` goes on with it. For
 * that each start is noted beside the records of the releases (tasks/<number>.json): word, commit, the task's number,
 * its exit code. AWS itself forgets a task about an hour after its end; the log stays.
 *
 * Exit code: the one of the command. Else 8: nothing ran. 9: it still runs, or how it ended is not known.
 * 130: stopped watching.
 */
const path = require('path');
const names = require('./names');
const { mask, records } = require('./record');
const { storedAt } = require('./settings');
const aws = require('./targets/aws');
const { AGAIN } = require('../../scripts/settings/signIn');

const MINUTE = 60 * 1000;
const [NOTHING_RAN, NOT_KNOWN, STOPPED_WATCHING] = [8, 9, 130];
const OLD = 'OLD_DATABASE_URL';
const INTO_NEXT = 'INTO koott_next, the beta stays on koott.';
const none = (words) => (words.length ? null : []);
const COPY = { 0: 'It is done.', 1: 'It did not finish. The lines above say why.', 2: 'It refused: a setting is missing or wrong. Nothing was changed.' };
const copy = (name, more) => ({ command: ['node', 'scripts/database-copy/copy.js', name], next: ['node', 'scripts/copy-trial/on-next.js', name], allow: true, form: none, limit: 10 * MINUTE, codes: COPY, ...more });
const ask = (what, more) => ({ command: ['node', 'scripts/release-task.js', what], form: none, limit: 10 * MINUTE, ...more });
/** One of the questions of ask-database.js. */
const asking = (word, more) => ({ command: ['node', 'scripts/ask-database.js', word], allow: true, form: none, needs: ['DATABASE_URL'], limit: 10 * MINUTE, ...more });
const NO_ANSWER = 'IT COULD NOT LOOK, so nothing is known.';
/** An image without the command ends with 1 too. */
const OLDER = 'If they say "Cannot find module", the last release is older than this command: release once more.';
const TAKEN_AWAY = 'This takes the copy away: its list of tables, its mark and its login leave the old database, and what changes there no longer reaches the new one. Before the opening that means: new bookings no longer arrive there.';
const BOTH = [OLD, 'DATABASE_URL'];
const TO_START = [...BOTH, 'COPY_LOGIN_URL', 'FRESH_DATABASE_URL'];

/**
 * `form`: the words after it → what the command gets, or null: refused. `allow`: it takes --allow-production.
 * `needs`: secrets without which it cannot work. `asks`: what a person in production reads and types; it is there for
 * all that changes something. `next`: the command with --next. `brings`: more words for the command, made on this Mac;
 * they are not shown and not noted.
 */
const LIST = {
  times: {
    command: ['node', 'scripts/production-upgrade/times.js', '--old-side'], allow: true, form: none, needs: [OLD], limit: 10 * MINUTE,
    good: '"All N times are kept whole.", N above 0', codes: { 0: 'All times can be copied whole.', 1: 'DO NOT COPY YET: a time would lose something, or it could not look. The lines above say which.' },
  },
  'copy status': copy('status', {
    needs: BOTH, good: '"NO COPY" before the start, then "HEALTHY"',
    codes: { 0: 'All is well.', 1: 'SOMEBODY MUST LOOK. The answer it names stands in scripts/database-copy/ANSWERS.md.', 2: 'IT COULD NOT LOOK, so nothing is known.', 3: 'On its way: it is still loading or catching up. Ask again in some minutes.', 4: 'ACT NOW: the live database holds too much for the copy. scripts/database-copy/ANSWERS.md, or take the copy away: copy remove.' },
  }),
  'copy start': copy('start', {
    needs: TO_START, copyOn: true, limit: 30 * MINUTE, good: '"The copy has started: N tables."',
    asks: () => ['This puts a list of tables, a mark and a login into the LIVE database.', 'START THE COPY'],
  }),
  'copy fill-in': copy('fill-in', {
    needs: ['DATABASE_URL'], limit: 180 * MINUTE, good: '"Filled in N value(s) or row(s)." or "Nothing was missing."',
    asks: () => ['This writes values into the copied rows of the NEW database. The live one is not touched.', 'FILL IN'],
  }),
  'copy compare': copy('compare', {
    needs: BOTH, limit: 180 * MINUTE, good: '"match: N rows in N table(s), every value."',
    codes: { 0: 'Both databases are the same.', 1: 'THEY DIFFER. The lines above name the table, the row and the column.', 2: 'IT COULD NOT COMPARE. That is no answer, neither good nor bad.' },
  }),
  'copy history': copy('history', { needs: ['DATABASE_URL'], good: '"For the switch: CLEAN. … on N day(s) …"', codes: { ...COPY, 0: 'It was read. Whether it is clean for the switch, and on how many days, stands above.' } }),
  'copy remove': copy('remove', {
    needs: BOTH, limit: 30 * MINUTE, good: '"Removed, and looked at again"',
    form: (words) => (!words.length || (words.length === 1 && /^--leave=(\d{1,9}|all)$/.test(words[0])) ? words : null), takes: '--leave=<how many> or --leave=all',
    asks: ([leave]) => (leave
      ? [`${TAKEN_AWAY} It also GIVES UP ${leave.slice(8) === 'all' ? 'ALL changes' : `up to ${leave.slice(8)} change(s)`} that never reached the new database. They stay in the old one. After the opening they can be bookings and payments that are missing in the new system. First run it without --leave: node deploy/release/task.js copy remove --target production --allow-production. When there are such changes it lists them and takes nothing away.`, `GIVE UP ${leave.slice(8).toUpperCase()}`]
      : [TAKEN_AWAY, 'REMOVE THE COPY']),
  }),
  'copy again': copy('again', {
    command: null, next: ['node', 'scripts/copy-trial/on-next.js', 'again', '--yes'], needs: TO_START, limit: 30 * MINUTE,
    good: '"Emptied: N rows of the new side." and "The copy has started: N tables."', asks: () => [],
  }),
  'copy migrate': copy('migrate', {
    command: null, needs: ['DATABASE_URL'], limit: 30 * MINUTE, good: '"koott_next has every migration of this release."', asks: () => [],
  }),
  opened: ask('opened', {
    good: 'in production before the opening "NEVER OPENED."; on the beta "NOT KNOWN", exit code 1',
    codes: { 0: 'It is known: the line above.', 1: 'It is not known, and a release counts that as opened.' }, staging: { 1: 'That is the right answer on the beta: only production knows an opening.' },
  }),
  shown: ask('shown', { good: '"The site shows therapists and posts."', codes: { 0: 'Visitors see therapists and posts.', 1: 'SOMETHING IS MISSING on the site: the lines above.', 2: 'IT COULD NOT LOOK. Before the web addresses have moved that is expected.' } }),
  knows: ask('knows', {
    form: (words) => (words.length === 1 && /^(function:[a-z_][a-z0-9_]{0,62}|[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,62}|\(\))?)$/.test(words[0]) ? [words[0].replace(/^function:(.*)$/, '$1()')] : null), takes: "one name: table.column, table, function:name or 'name()'",
    good: '"The database API knows …"', codes: { 0: 'It knows it.', 1: 'It does not know it, or does not answer.' },
  }),
  'staff-list': asking('staff-list', {
    brings: oldStaffList, good: '"present" with the number of all people, and 0 in the three lines below it',
    codes: { 0: 'Everybody of the old staff list is there.', 1: `SOMEBODY IS NOT THERE, or differs: the lines above, by employee id. Finance staff add or correct a person on the Receipts page. ${OLDER}`, 2: NO_ANSWER },
    staging: { 1: 'On the beta that is expected: its staff are made up.' },
  }),
  'reports-waiting': asking('reports-waiting', {
    good: '"0 with a due date."', codes: { 0: 'No report waits.', 1: `REPORTS WAIT, and go to staff once the jobs run. Are they tests? The lines above name each one. ${OLDER}`, 2: NO_ANSWER },
  }),
  'tied-logins': asking('tied-logins', {
    good: '"Therapists tied to a login of another role: N", any N', codes: { 0: 'It was counted: the lines above.', 1: `It was not counted. ${OLDER}`, 2: NO_ANSWER },
  }),
};

/** The old staff list as words without a readable name or address. An error of readList names the folder and a commit only. */
function oldStaffList({ repo, say }) {
  const { readList, KOOTT_B_FILE } = require('../../scripts/staff-list/oldList');
  let list;
  try { list = readList({ repo, file: KOOTT_B_FILE }); } catch (err) { return refuse(`The old staff list could not be read on this Mac: ${err.message}. It needs koott-b with its whole git history.`); }
  say(`The old staff list, from git at ${list.commit.slice(0, 7)}: ${list.people.length} people. The task gets their employee ids and short digests, no name and no address.`);
  return require('../../scripts/ask-database').wordsFor(list.people);
}
/** AWS takes 8192 characters for all that a task is told differently, brackets and quotes too. Some are left for how it writes them. */
const MOST_TOLD = 8000;

/** With these the start was refused, or never reached AWS. After every other error, and after silence, the task may run. */
const REFUSALS = ['SignInEnded', 'NotInstalled', 'AccessDenied', 'AccessDeniedException', 'ClientException', 'InvalidParameterException', 'ClusterNotFoundException', 'UnsupportedFeatureException',
  'PlatformUnknownException', 'PlatformTaskDefinitionIncompatibilityException', 'BlockedException'];
/** What went wrong, for a person, and what to do when they can put it right. */
const wrong = (err) => (err.code === 'NotInstalled' ? `The program aws is not on this computer. Install Amazon's command line (AWS CLI) and sign in. ${AGAIN}`
  : err.code === 'SignInEnded' ? `${err.message}. ${AGAIN}` : hidden(err.message));

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

/** One line of a task as it may be shown: no address with a login, no value of a secret, no control characters. */
function hidden(line) {
  return mask(String(line)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    // To the last @: a password can hold one, or a /.
    .replace(/[a-z][\w+.-]*:\/\/\S*@\S*/gi, '<address with a login>')
    .replace(/\b(\w*(?:password|passwd|pwd|secret|token|api_?key|_key))("?\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2<hidden>')
    .replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, '<hidden>')
    .replace(/\bAQICAH[\w+/=-]+/g, '<hidden>'));
}

function wordsOf(argv) {
  const rest = [...argv];
  const v = { words: [] };
  v.word = rest.shift();
  if (v.word === 'copy') v.word = `copy ${rest.shift()}`;
  if (v.word !== 'last' && !Object.hasOwn(LIST, v.word || '')) refuse(`That is not on the list. One of: ${Object.keys(LIST).join(', ')}, last.`);
  while (rest.length) {
    const w = rest.shift();
    if (w === '--allow-production') v.allowed = true;
    else if (w === '--next') v.next = true;
    else if (w === '--target' && rest.length) v.target = rest.shift();
    else v.words.push(w);
  }
  if (!['staging', 'production'].includes(v.target)) refuse('--target is staging or production.');
  const entry = LIST[v.word];
  if (v.next && v.target === 'production') refuse('--next is for the trial on the beta, never for production.');
  if (v.next && !entry?.next) refuse(`--next is for the copy commands. ${v.word} does not take it.`);
  if (entry && !v.next && !entry.command) refuse(`${v.word} is here only for the trial on the beta, with --next.`);
  const given = entry ? entry.form(v.words) : none(v.words);
  if (!given) refuse(`${v.word} takes ${entry?.takes || 'no more words'}.`);
  if (v.target === 'production' && !v.allowed) refuse('In production everything here needs --allow-production.');
  v.command = entry && [...(v.next ? entry.next : entry.command), ...given, ...(entry.allow && v.target === 'production' ? ['--allow-production'] : [])];
  return v;
}

/** What a person types, or null when there is none. A pipe or a script has no terminal on both ends. */
function askPerson(text, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY || !output.isTTY) return null;
  // Not as a "terminal" of readline: then Ctrl-C stays the one of the whole program.
  const lines = require('readline').createInterface({ input, output, terminal: false });
  return new Promise((resolve) => { lines.question(text, (said) => { resolve(said); lines.close(); }); lines.once('close', () => resolve('')); });
}

const nameOf = (number) => `tasks/${String(number).padStart(6, '0')}`;
const ends = (target) => `--target ${target}${target === 'production' ? ' --allow-production' : ''}`;
const again = (target) => `node deploy/release/task.js last ${ends(target)}`;
const short = (arn) => arn.split('/').at(-1);
const called = ({ word, next }) => `${word}${next ? ' --next' : ''}`;

/** What a stop with Ctrl-C has to say. `started` is 'no', 'maybe' or 'yes'. */
const stoppedSays = ({ started, target }) => (started === 'no' ? 'Stopped. Nothing was started.'
  : `Stopped watching. ${started === 'maybe' ? 'Whether the task began is not known yet' : 'The task itself goes on'}. To see it: ${again(target)}`);

function desk({ target, call, say, sleep, now, at, repo }) {
  const n = names.aws(target);
  const store = aws.bucketStore(call, n.records);
  const book = records(store, { now });
  const stored = async (place) => Object.fromEntries(((await call('ssm', 'get-parameters-by-path', { Path: storedAt(target, place, '').slice(0, -1), WithDecryption: false })).Parameters || []).map((p) => [p.Name.split('/').at(-1), p.Value]));
  const containerOf = (d) => d.containerDefinitions.find((c) => c.name === n.containers.task);
  const lastNote = async () => { const number = Number((await store.list('tasks')).at(-1) || 0); return { number, note: number ? await store.get(nameOf(number)) : null }; };

  /** The definition of the last good release. A later one that went back, or a deploy of the set-up, leaves newer ones. */
  async function ofLastRelease() {
    if (((await stored(n.running)).api || 'none') === 'none') refuse('There was no release here yet. Before the first one: node deploy/release/once.js (its top says how).');
    const history = await book.history();
    if (['waiting for a decision', 'nothing runs'].includes(history[0]?.state)) refuse(`The last release, ${history[0].id}, ended with "${history[0].state}". That comes first.`);
    const release = history.find((r) => r.state === 'good') || refuse('No release was good here yet.');
    const { id, commit } = release.images.api;
    const { taskDefinition: newest } = await call('ecs', 'describe-task-definition', { taskDefinition: n.task });
    for (let revision = newest.revision; revision > Math.max(0, newest.revision - 60); revision -= 1) {
      const d = revision === newest.revision ? newest
        : (await call('ecs', 'describe-task-definition', { taskDefinition: `${n.task}:${revision}` }).catch((err) => { if (err.code === 'ClientException') return {}; throw err; })).taskDefinition;
      const c = d && containerOf(d);
      if (c?.dockerLabels?.['koott.release'] && c.image.split('@')[1] === id) return { release, commit, d, c, older: revision !== newest.revision };
    }
    return refuse(`The task definition of the release ${release.id} was not found. Release once more.`);
  }

  /** The number of a noted task. One whose start got no answer is known by its mark alone. */
  const idOf = async (note) => note.task || (await Promise.all(['RUNNING', 'STOPPED'].map((desiredStatus) => call('ecs', 'list-tasks', { cluster: n.cluster, startedBy: note.startedBy, desiredStatus })))).flatMap((x) => x.taskArns).map(short)[0];

  /** Whatever stands in the way, by the rules of once.js. → the number of the last start, which the next one follows. */
  async function nobodyElse() {
    const { number, note } = await lastNote();
    const open = await book.unfinished();
    if (open) refuse(`The release ${open.id} has not ended.`);
    // The one that was noted last is asked for directly: AWS's own list can lag.
    if (note && !note.over) {
      const id = await idOf(note);
      const [task] = id ? (await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: [id] })).tasks : [];
      if (!task && now() - Date.parse(note.at) < 2 * MINUTE) refuse(`Somebody is starting ${called(note)} at this moment.`);
      if (task && task.lastStatus !== 'STOPPED') refuse(`${called(note)} still runs, started ${note.at}. To see it: ${again(target)}.`);
    }
    for (const family of [n.once, n.task]) {
      const { taskArns } = await call('ecs', 'list-tasks', { cluster: n.cluster, family, desiredStatus: 'RUNNING' });
      if (!taskArns.length) continue;
      const { tasks } = await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: taskArns });
      const other = tasks.find((t) => t.group !== n.copyLook && t.lastStatus !== 'STOPPED');
      if (other) refuse(`A task of ${family} still runs${other.group === n.copyCompare ? ': the comparison of each night' : ''}. Its log is in CloudWatch, /koott/${target}/task.`);
    }
    return number;
  }

  /** Shows the log as it comes, until the task has ended → its exit code. */
  async function watch({ number, note, limit }) {
    const { word, task: id } = note;
    const { taskDefinition } = await call('ecs', 'describe-task-definition', { taskDefinition: note.definition });
    const c = containerOf(taskDefinition);
    const { 'awslogs-group': logGroupName, 'awslogs-stream-prefix': prefix } = c.logConfiguration.options;
    const seen = new Set();
    let newest;
    let hint = false;
    const show = async () => {
      const { events = [] } = await call('logs', 'filter-log-events', { logGroupName, logStreamNames: [`${prefix}/${c.name}/${id}`], ...(newest && { startTime: newest - MINUTE }) }).catch((err) => { if (err.code === 'ResourceNotFoundException') return {}; throw err; });
      const fresh = events.map((e, i) => ({ ...e, key: e.eventId || `line ${i}` })).filter((e) => !seen.has(e.key));
      for (const e of fresh) {
        seen.add(e.key);
        if (e.timestamp) newest = Math.max(newest || 0, e.timestamp);
        String(e.message).split('\n').forEach((l) => say(`  ${hidden(l)}`));
        hint ||= /scripts\/database-copy\/copy\.js /.test(e.message);
      }
      return fresh.length;
    };
    const began = now();
    let failed = 0;
    let task;
    for (;;) {
      try {
        [task] = (await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: [id] })).tasks;
        // Just started, AWS may not know it yet; long ended, not any more.
        if (!task && (note.code !== undefined || now() - Date.parse(note.at) > 5 * MINUTE)) break;
        if (task?.lastStatus === 'STOPPED') break;
        await show();
        failed = 0;
      } catch (err) {
        // The network after the lid was opened again, or a sign-in that has run out.
        failed += 1;
        if (err.code === 'SignInEnded') { say(`It cannot be watched any more. The task was not stopped. The${err.message.slice(3)}. Then: ${again(target)}`); return NOT_KNOWN; }
        if (failed >= 12) { say(`It cannot be watched any more: ${hidden(err.message)}. The task was not stopped. When AWS answers again: ${again(target)}`); return NOT_KNOWN; }
      }
      if (now() - began >= limit) { say(`It runs longer than ${limit / MINUTE} minutes. It was NOT stopped. To go on watching: ${again(target)}`); return NOT_KNOWN; }
      await sleep(5000);
    }
    // The log arrives a little after the end.
    for (let i = 0, quiet = 0; i < 10 && quiet < 2; i += 1) {
      const more = await show().catch((err) => { say(`The log cannot be read: ${hidden(err.message)}.`); return 0; });
      quiet = more || !seen.size ? 0 : quiet + 1;
      if (quiet < 2) await sleep(2000);
    }
    const entry = LIST[word];
    if (hint) say(`Where a line above says node scripts/database-copy/copy.js <word>, type here: node deploy/release/task.js copy <word> ${note.next ? '--next ' : ''}${ends(target)}. What is not on the list of this file is started in Amazon's console.`);
    const code = task ? task.containers?.find((x) => x.name === c.name)?.exitCode ?? null : note.code;
    const ran = note.ran || Boolean(task?.startedAt);
    const why = note.why || hidden(task?.stoppedReason || 'AWS gives no reason');
    if (task && note.code === undefined) await store.put(nameOf(number), { ...note, over: true, code, ...(code === null && { ran, why }) }).catch(() => say('Its exit code could not be noted down: remember it.'));
    if (code === undefined) { say(`${called(note)} has ended, but AWS no longer knows with which exit code: it forgets that after about an hour. The last lines above say how it went.`); return NOT_KNOWN; }
    if (code === null && ran) {
      say(`NOT KNOWN what ${called(note)} did: it began, and stopped without an exit code (${why}). It can have done a part. Look before anything else: the lines above${word.startsWith('copy') ? `, and node deploy/release/task.js copy status ${note.next ? '--next ' : ''}${ends(target)}` : ''}.`);
      return NOT_KNOWN;
    }
    if (code === null) { say(`It never ran: ${why}`); return NOTHING_RAN; }
    say(`${called(note)} ended with exit code ${code}. ${entry?.codes[code] || 'That is none of its own: it was stopped or broke off.'}${target === 'staging' && entry?.staging?.[code] ? ` ${entry.staging[code]}` : ''}`);
    return code;
  }

  async function start({ word, words, next, command, question }) {
    const entry = LIST[word];
    if (next) say(INTO_NEXT);
    const overrides = { containerOverrides: [{ name: n.containers.task, command: [...command, ...(entry.brings ? entry.brings({ repo, say }) : [])] }] };
    const told = JSON.stringify(overrides).length;
    if (told > MOST_TOLD) refuse(`What the task has to be told is ${told} characters long, and AWS takes about ${MOST_TOLD}.`);
    await nobodyElse();
    const { release, commit, d, c, older } = await ofLastRelease();
    say(`${called({ word, next })}, on ${target}, in the release ${release.id}: koott-b ${commit}.`);
    if (older) say('A later release went back, or the set-up was changed since. This takes the task definition of the release named above.');
    const has = new Set((c.secrets || []).map((s) => s.name));
    const gone = (entry.needs || []).filter((name) => !has.has(name));
    // The beta has no old side but for a trial. What only reads may show there that this way works.
    if (gone.length && (target === 'production' || entry.asks)) refuse(`The last release did not know ${gone.join(', ')}. Store what is missing (${gone.map((name) => storedAt(target, name === 'DATABASE_URL' ? 'api' : 'task', name)).join(', ')}), then release once more.`);
    if (gone.length) say(`The last release did not know ${gone.join(', ')}, so it will say that and end with another exit code than 0. On the beta that is expected until an old side for the trial is stored and released.`);
    const values = await stored('release');
    if (entry.copyOn && !next && values['database-copy'] !== 'on') refuse(`${storedAt(target, 'release', 'database-copy')} is not "on". Store that first: with it a release knows of the copy.`);
    const [, subnet, group, assignPublicIp] = /^(subnet-\w+) (sg-\w+) (ENABLED|DISABLED)$/.exec(values['task-network'] || '') || refuse(`${storedAt(target, 'release', 'task-network')} is not what the set-up writes there.`);

    if (target === 'production' && entry.asks) {
      const [what, must] = entry.asks(words);
      say(what);
      const typed = await question(`To do it, type ${must} and press Enter: `);
      if (typed === null) refuse('A person has to answer this in a Terminal. A script or a pipe cannot.');
      if (typed.trim() !== must) refuse('That was another word.');
    }
    // Once more: a person may have thought about it for long.
    const number = await nobodyElse() + 1;
    if ((await ofLastRelease()).d.taskDefinitionArn !== d.taskDefinitionArn) refuse('There was another release in the meantime. Begin again.');

    const startedBy = `koott-starter-${number}`;
    const note = { word, ...(next && { next }), commit, definition: `${d.family}:${d.revision}`, startedBy, at: new Date(now()).toISOString() };
    if (!await store.create(nameOf(number), note)) refuse('Somebody else started one at the same moment.');
    at.started = 'maybe';
    const unanswered = (why) => { say(`NOT KNOWN whether it started: ${why}. Look before you try again: ${again(target)}`); return NOT_KNOWN; };
    let said;
    try {
      said = await call('ecs', 'run-task', {
        cluster: n.cluster, taskDefinition: d.taskDefinitionArn, count: 1, launchType: 'FARGATE', startedBy,
        networkConfiguration: { awsvpcConfiguration: { subnets: [subnet], securityGroups: [group], assignPublicIp } },
        overrides,
      });
    } catch (err) {
      if (!REFUSALS.includes(err.code)) return unanswered(hidden(err.message));
      said = { failures: [{ reason: wrong(err) }] };
    }
    if (!said.tasks?.length) {
      if (!said.failures?.length) return unanswered('AWS gave an empty answer');
      at.started = 'no';
      await store.put(nameOf(number), { ...note, over: true, code: null });
      refuse(`AWS did not start it (${said.failures[0].reason || 'no reason given'}).`);
    }
    at.started = 'yes';
    note.task = short(said.tasks[0].taskArn);
    await store.put(nameOf(number), note).catch(() => {}); // `last` finds it by startedBy too
    say(`Started. It goes on when this window is closed; then: ${again(target)}`);
    say(`A good answer: ${entry.good}.`);
    return watch({ number, note, limit: entry.limit });
  }

  async function last() {
    const { number, note } = await lastNote();
    if (!note) refuse('Nothing was started from here yet.');
    if (note.next) say(INTO_NEXT);
    if (!note.task && !note.over) {
      note.task = await idOf(note);
      if (!note.task) { say(`${called(note)} was to start at ${note.at}. AWS names no such task: it did not begin, or AWS does not list it yet (look again in some minutes), or it ended more than an hour ago. Its log would be in CloudWatch, /koott/${target}/task.`); return NOT_KNOWN; }
    }
    say(`${called(note)}, on ${target}, started ${note.at}, koott-b ${note.commit}.`);
    if (!note.task) { say('AWS did not start it.'); return NOTHING_RAN; }
    at.started = 'yes';
    return watch({ number, note, limit: LIST[note.word]?.limit || 10 * MINUTE });
  }
  return { start, last };
}

/** → the exit code. Everything it touches can be given by the tests. `at`: for whoever stops it. */
async function run({ argv, say, call, question = askPerson, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), now = Date.now, at = {}, repo = path.join(__dirname, '..', '..') }) {
  at.started = 'no';
  try {
    const v = wordsOf(argv);
    at.target = v.target;
    const d = desk({ target: v.target, call: call || aws.cli(names.aws(v.target).region), say, sleep, now, at, repo });
    return await (v.word === 'last' ? d.last() : d.start({ ...v, question }));
  } catch (err) {
    if (err instanceof Refused) { say(`Refused: ${err.message}${argv[0] === 'last' ? '' : ' Nothing was started.'}`); return NOTHING_RAN; }
    const last = argv[0] === 'last';
    say(`Stopped: ${wrong(err)}.${last ? '' : at.started === 'no' ? ' Nothing was started.' : ` To see the task: ${again(at.target)}`}`);
    return at.started === 'no' && !last ? NOTHING_RAN : NOT_KNOWN;
  }
}

module.exports = { run, LIST, MOST_TOLD, hidden, stoppedSays, askPerson };

if (require.main === module) {
  const at = { started: 'no' };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { console.log(`\n${stoppedSays(at)}`); process.exit(STOPPED_WATCHING); });
  run({ argv: process.argv.slice(2), say: (l) => console.log(l), at }).then((code) => { process.exitCode = code; });
}
