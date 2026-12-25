#!/usr/bin/env node
/**
 * Every existing file is copied and checked (parallel AWS story 3.2). See command.js for the arguments and
 * the exit codes.
 *
 *   STORAGE_MODE=both node scripts/file-copy/run.js copy --from supabase --to s3 --expect blog-images=0,counselling-images=0
 *   STORAGE_MODE=both node scripts/file-copy/run.js check --from supabase --to s3 --expect …
 *
 * STORAGE_MODE=both is for this command alone: koott-b keeps its own mode. It can be stopped at any time and
 * run again. One runs at a time (a lock in the database of DATABASE_URL). It deletes nothing, in neither
 * store. File contents stay in memory. The screen shows folders and numbers; names go to the report only.
 *
 * On AWS the task's disk is gone afterwards: --reports s3:file-copy-reports/<name> keeps the papers in S3's
 * private bucket. koott-b shows them to nobody. A person reads and answers them with their own AWS sign-in:
 *   aws s3 cp s3://<private bucket>/file-copy-reports/<name>/ <a folder of your own> --recursive
 *   To accept a difference: write accepted.json (papers.js has its form; a file's sha256 and type, and a row's
 *   table, id, column and address, stand in the report), then
 *   aws s3 cp accepted.json s3://<private bucket>/file-copy-reports/<name>/accepted.json     and run the check again
 * They hold file names. After the switch somebody deletes them, in S3 and in that folder of their own:
 *   aws s3 rm s3://<private bucket>/file-copy-reports/ --recursive     (and the older versions, when the bucket keeps them)
 */
const path = require('path');
const { parseArgs, refusals, productionFiles, bucketOf, EXIT, USAGE } = require('./command');
const { readStage, mayCopy } = require('./stage');
const { openPapers } = require('./papers');

const LOCK = 'koott file copy';
const NOT_COPIED = {
  newer: 'the written side has a newer file: a person decides', waiting: 'on the repair list of koott-b: the repair goes first', busy: 'someone is changing the file',
  file: 'the written side does not take the file (its name, size or type)', large: 'larger than this command reads', changing: 'it kept changing', silent: 'a store does not answer',
  refused: 'a store refuses or fails', 'not tried': 'not tried', noList: 'the folder could not be listed', gone: 'it stands in the list and does not open',
};
/** For the database: one that takes the connection and then says nothing must not hold the run for ever. */
const LIMITS = Object.freeze({ connectionTimeoutMillis: 10000, query_timeout: 90000, keepAlive: true });
const SAY_EVERY = 60; // seconds
const KEEP_EVERY = 15; // seconds: what a killed run leaves is at most so old
/** A copy that finds a file no list had copies it and compares again, at most so often. */
const COMPARES = 3;

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The same lines once, with how many there are. */
function counted(lines) {
  const n = new Map();
  lines.forEach((l) => n.set(l, (n.get(l) || 0) + 1));
  return [...n].map(([line, times]) => (times > 1 ? `${line} (${times} times)` : line));
}

function show(out, args, check, rows) {
  const { HEADINGS } = require('./checking');
  const { OLD_SYSTEM_BUCKETS } = require('../../utils/storage');
  Object.entries(check.folders).forEach(([folder, c]) => out(`  ${folder.padEnd(20)} ${bucketOf(folder).padEnd(7)} bucket   ${c.compared
    ? [args.from, args.to].map((s) => `${s} ${c[s].files} files, ${c[s].bytes} bytes`).join('   ') : 'could not be listed'}`));
  check.leftOut.forEach((l) => out(`  left out, not a folder of the old system: ${l.folder} in ${l.side}, ${l.files} files, ${l.bytes} bytes`));
  Object.entries(HEADINGS).forEach(([h, text]) => counted(check.differences[h].map((d) => `  DIFFERENT ${h}: ${d.folder}: ${text}`)).forEach(out));
  counted(check.accepted.map((d) => `  accepted by a person, still only on the written side: ${d.folder}`)).forEach(out);
  if (check.unused) out(`  ${check.unused} entries of accepted.json fit no file any more`);
  if (rows) {
    out(`  rows that point to a file: ${rows.fine} fine, ${rows.onlyFrom.length} whose file is only in ${args.from}, ${rows.onlyTo.length} only in ${args.to}, ${rows.nowhere.length} not found, ${rows.accepted.length} accepted`);
    counted(rows.nowhere.map((r) => `  DIFFERENT row: ${r.table}.${r.column}: its file is ${OLD_SYSTEM_BUCKETS.includes(r.folder) ? 'in neither store' : 'not in S3, the only place koott-b looks for it'}`)).forEach(out);
    counted(rows.unlisted.map((r) => `  DIFFERENT row: ${r.table}.${r.column}: its file was in no list, and is not the same on both sides`)).forEach(out);
  }
  counted(check.faults.map((f) => `  COULD NOT COMPARE ${[f.side, f.folder || f.table].filter(Boolean).join(', ')}: ${f.what}`)).forEach(out);
}

/** Runs the command; answers its exit code. Tests hand in their own Client, waits and stop. */
async function run({ argv, env: source = process.env, out, Client = require('pg').Client, waits, wait, slow, keepEvery = KEEP_EVERY, stop = { asked: false } }) {
  const args = parseArgs(argv);
  const refuse = (reasons) => { reasons.forEach((r) => out(`Refusing: ${r}`)); return EXIT.refused; };
  if (args.problems.length) { args.problems.forEach((p) => out(`Refusing: ${p}`)); out(USAGE); return EXIT.refused; }
  let papers;
  let state;
  let accepted;
  const settings = require('../../config/env');
  try {
    const reasons = refusals(args, source);
    if (reasons.length) return refuse(reasons);
    const files = settings.serviceAddresses(source).files.url;
    papers = openPapers({ dir: args.reports, inImage: ['staging', 'production'].includes(settings.koottEnv(source)), stores: [settings.hostsOf(files), source.S3_ENDPOINT, source.S3_PRIVATE_BUCKET, source.S3_PUBLIC_BUCKET].join('|') });
    await papers.ready();
    state = await papers.state();
    accepted = await papers.accepted();
  } catch (err) { return refuse([err.message]); }

  const startedAt = new Date();
  const client = new Client({ connectionString: source.DATABASE_URL, application_name: 'koott-file-copy', ...LIMITS });
  let lost = false;
  client.on('error', () => { lost = true; });
  const stopped = () => stop.asked || lost;
  let doing = 'begins';
  let done = 0;
  let saving = false; // the last report is being written
  let keeper;
  const sign = setInterval(() => out(`  still at work after ${Math.round((Date.now() - startedAt) / 1000)} s: ${doing}${done ? `, ${done} files copied or found the same` : ''}`), SAY_EVERY * 1000);
  try {
    try { await client.connect(); } catch (err) { return refuse([`the database does not answer (${err.code || 'no code'})`]); }
    if (!(await client.query('select pg_try_advisory_lock(hashtextextended($1, 0)) as ours', [LOCK])).rows[0].ours) return refuse(['another file copy or check is at work on this database.']);

    const { checkAll, NO_LIST } = require('./checking');
    const { again, kind } = require('./pool');
    const { plainKey } = require('../../utils/fileNames');
    const { copyAll, newerThere } = require('./copying');
    const { readAddresses, judge } = require('./addresses');
    const { OLD_SYSTEM_BUCKETS: folders, inBoth } = require('../../utils/storage');
    const files = inBoth();
    const { from, to } = args;
    let stage = await readStage(client);
    out(`${args.action}: ${from} to ${to}. Stage of the switch: ${stage}`);
    if (productionFiles(source)) out('Reading production’s files, with the approval named on the command line');

    /** What this run knows so far, for the case that it is killed. One at a time, and never after the last report. */
    const soFar = {};
    let kept = Promise.resolve();
    const keepNow = async () => {
      const found = Object.fromEntries(Object.entries(soFar).map(([k, f]) => [k, f()]));
      await papers.report(args.action, startedAt.toISOString(), { unfinished: true, clean: false, action: args.action, from, to, stage, startedAt, at: new Date(), doing, done, ...found });
      await papers.saveState(state);
    };
    const keep = () => { kept = kept.then(keepNow).catch(() => {}); return kept; }; // the last one says it aloud
    /** Before anything is copied or compared: papers that cannot be written are found out now. */
    const begin = async () => {
      try { await keepNow(); } catch (err) { throw Object.assign(err, { refuse: true }); }
      let busy = false;
      keeper = setInterval(async () => { if (busy) return; busy = true; await keep(); busy = false; }, keepEvery * 1000);
    };

    let copy = null;
    let copyMore = null;
    if (args.action === 'copy') {
      const may = mayCopy(stage, from);
      if (!may.ok) return refuse([may.why]);
      if (may.look) {
        const { newer, unclear, noList } = await newerThere({ files, folders, from, to, stopped });
        if (newer) return refuse([`nobody says whether the new system has opened, and ${to} has ${newer} newer files.`]);
        if (noList) return refuse([`${NO_LIST}.`]);
        if (unclear) return refuse([`nobody says whether the new system has opened, and for ${unclear} files or folders a store did not say which is newer.`]);
      }
      // The stage is read again before each file; files that begin at the same moment share one answer.
      let asking = null;
      const mayGoOn = () => {
        asking = asking || readStage(client).then((now) => { stage = now; const m = mayCopy(now, from); return m.ok ? null : m.why; }, () => 'the database does not answer any more').finally(() => { asking = null; });
        return asking;
      };
      await begin();
      doing = 'copying';
      copyMore = (what) => copyAll({ files, from, to, mayGoOn, stopped, waits, slow, tell: (f) => { soFar.copy = f; }, same: (folder, name, f) => { done += 1; state.files[`${folder}/${name}`] = [f.sha256, f.type]; }, ...what });
      copy = await copyMore({ folders });
      await keep();
      out(`Copied ${copy.copied}, the same already ${copy.same}, not copied ${copy.left.length}. ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
      counted(copy.left.map((l) => `  not copied: ${l.folder}: ${NOT_COPIED[l.reason] || l.reason}`)).forEach(out);
      counted(copy.lists.map((l) => `  not copied: ${l.folder}: the folder could not be listed`)).forEach(out);
      if (copy.halt) out(`  the copy ended early: ${copy.halt}`);
    }

    if (!keeper) await begin();
    let check = null;
    let rows = null;
    /** A file no list had, asked for by its name. A folder of the new system only is looked for in S3 alone. */
    let unanswered = 0; // in a row
    const ask = async (folder, name) => {
      if (!plainKey(name) || Buffer.byteLength(name) > 900) return null;
      if (check.silent || unanswered >= 5) return { unclear: true };
      const old = folders.includes(folder);
      const [a, b] = await Promise.all([from, to].map((s) => (old || s === 's3' ? again(() => files.side(s).look(folder, name), wait) : null)));
      const broken = [a, b].some((x) => x?.error && !['missing', 'file'].includes(kind(x.error)));
      unanswered = broken ? unanswered + 1 : 0;
      if (broken) return { unclear: true };
      const found = { from: Boolean(a && !a.error), to: Boolean(b && !b.error), size: a?.data?.size };
      if (!found.from && !found.to) return null;
      if (!old) return { from: true, to: true };
      if (!found.from || !found.to) return found;
      const [x, y] = await Promise.all([from, to].map((s) => again(() => files.side(s).fingerprint(folder, name), wait)));
      if (x.error || y.error || !x.data || !y.data) return { unclear: true };
      return { ...found, differs: x.data.sha256 !== y.data.sha256 || x.data.type !== y.data.type };
    };
    for (let compared = 1; !stopped(); compared += 1) {
      doing = 'checking';
      check = await checkAll({ files, from, to, expected: args.expected, state, accepted: accepted.files, stopped, wait, slow, tell: (f) => { soFar.check = f; } }); // eslint-disable-line no-await-in-loop
      const { addresses, faults } = await readAddresses(client); // eslint-disable-line no-await-in-loop
      rows = await judge(addresses, { has: check.has, ask, accepted: accepted.rows }); // eslint-disable-line no-await-in-loop
      // On one side only, or not the same, and the comparison knows nothing of it.
      rows.unlisted = [...rows.onlyFrom, ...rows.onlyTo, ...rows.differs].filter((r) => !check.named.has(`${r.folder}/${r.name}`));
      check.faults.push(...faults, ...rows.unclear.map((r) => ({ what: `a row’s file could not be looked for (${r.column})`, table: r.table })));
      const wanted = rows.unlisted.filter((r) => !rows.onlyTo.includes(r)).map(({ folder, name, size }) => ({ folder, name, size }));
      if (!copy || copy.halt || !wanted.length || compared === COMPARES || stopped()) break;
      doing = 'copying';
      const more = await copyMore({ folders: [], wanted }); // eslint-disable-line no-await-in-loop
      out(`Files that no list had, and a row points to: copied ${more.copied}, not copied ${more.left.length}. Comparing again`);
      copy = { ...copy, copied: copy.copied + more.copied, left: [...copy.left, ...more.left], halt: more.halt };
    }
    if (check && copy?.halt) check.faults.push({ what: `the copy ended early: ${copy.halt}` });
    if (lost) out('The connection to the database was lost, and the lock with it.');

    const different = check ? Object.values(check.differences).flat().length + rows.nowhere.length + rows.unlisted.length : 0;
    clearInterval(keeper);
    await kept;
    const exit = stop.asked ? EXIT.stopped : lost || !check || check.faults.length ? EXIT.notCompared : different ? EXIT.different : EXIT.clean;
    if (check && !stopped()) {
      show(out, args, check, rows);
      check.equal.forEach((f) => { state.files[`${f.folder}/${f.name}`] = [f.sha256, f.type]; });
      const known = state.counts[from];
      if (exit === EXIT.clean) {
        if (!known) out('  This is the first good run here: there was no earlier number of files to compare with');
        [from, to].forEach((s) => { state.counts[s] = Object.fromEntries(folders.map((f) => [f, check.folders[f][s].files])); });
      }
      saving = true;
      await papers.saveState(state);
    }
    saving = true;
    const seconds = (Date.now() - startedAt) / 1000;
    const memory = process.resourceUsage().maxRSS * 1024;
    const { equal, has, named, ...found } = check || {};
    const report = await papers.report(args.action, startedAt.toISOString(), {
      action: args.action, from, to, stage, clean: exit === EXIT.clean, exit, startedAt, endedAt: new Date(), trueAt: found.at || null, seconds, memory,
      productionRead: args.readProduction || null, expected: Object.fromEntries(args.expected), copy, equal: equal?.length ?? null, ...found, rows,
    });
    const n = check?.faults.length;
    out({
      [EXIT.clean]: `CLEAN: ${equal?.length} files are the same on both sides${check?.accepted.length || rows?.accepted.length ? `, apart from ${check.accepted.length} files and ${rows.accepted.length} rows a person accepted` : ''}.`,
      [EXIT.different]: `NOT CLEAN: ${different} differences.`,
      [EXIT.notCompared]: `COULD NOT COMPARE${n ? `: ${n} things could not be compared` : ''}, and ${different} differences.`,
      [EXIT.stopped]: 'STOPPED on request. Run it again: it goes on where it stopped.',
    }[exit]);
    out(`${seconds.toFixed(1)} s, at most ${megabytes(memory)} of memory. Report with names: ${report}`);
    return exit;
  } catch (err) {
    if (err.refuse) return refuse([err.message]);
    if (saving) { out(`COULD NOT COMPARE: ${err.message}. Run it again`); return EXIT.notCompared; }
    // Its text can hold a file's name.
    out(`COULD NOT COMPARE: ${lost ? 'the connection to the database was lost' : `an unexpected error (${err.code || err.name})`}`);
    return EXIT.notCompared;
  } finally {
    clearInterval(sign);
    clearInterval(keeper);
    let timer;
    await Promise.race([client.end().catch(() => {}), new Promise((r) => { timer = setTimeout(r, 5000); })]);
    clearTimeout(timer);
  }
}

module.exports = { run };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  const stop = { asked: false };
  ['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => { stop.asked = true; }));
  run({ argv: process.argv.slice(2), out: (line) => console.log(line), stop }).then((code) => process.exit(code));
}
