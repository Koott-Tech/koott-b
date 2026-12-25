/**
 * The check (parallel AWS story 3.2, criteria 3 and 4): every file of the seven folders, read whole on both
 * sides. It writes in no store.
 *
 * Two kinds of answer, never mixed up: `differences` were compared, `faults` could not be. "Clean" needs
 * neither. While it runs people save files, so both sides are listed again until nothing has moved since a
 * file was read. A list is not believed either: a file it leaves out is asked for by its name.
 */
const { kindOf } = require('../../utils/filesInBoth');
const { PUBLIC_BUCKETS, LARGE_FILE_BUCKETS, OLD_SYSTEM_BUCKETS } = require('../../utils/storage');
const { eachOf, again, LARGEST, IN_A_ROW, SLOW } = require('./pool');

const ROUNDS = 6;
const HEADINGS = Object.freeze({
  missing: 'copied once, and gone from the written side',
  new: 'not copied yet',
  damaged: 'changed on the written side since the copy',
  changed: 'changed on the read side since the copy',
  different: 'not the same content, and nothing is known of an earlier copy',
  type: 'same content, another type',
  extra: 'only on the written side',
  held: 'on the repair list of koott-b: the repair decides',
});
const WHY = Object.freeze({
  missing: 'it is not there, or this key may not see it', refused: 'the store refuses or fails', silent: 'the store does not answer', changing: 'it kept changing while it was read',
  file: 'the store does not take this name', large: 'larger than this command reads', exists: 'the store refuses or fails',
});
const NO_LIST = 'this Supabase does not know listV2, the only list call that hides no file, so nothing here can be compared. Ask Supabase for an update of the project’s file storage, and do not switch before a check says CLEAN';
const whyList = (error) => (error.code === 'NoListV2' ? NO_LIST : WHY[kindOf(error)]);
/** Folders only the new system has. They are counted and left out. */
const NEW_KINDS = [...new Set([...PUBLIC_BUCKETS, ...LARGE_FILE_BUCKETS])].filter((b) => !OLD_SYSTEM_BUCKETS.includes(b));

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
const same = (a, b) => a.sha256 === b.sha256 && a.size === b.size;

/**
 * expected: Map(folder or 'total' → number); state: papers.state(); accepted: papers.accepted().files.
 * → { folders, faults, differences, accepted, unused, leftOut, others, equal, at, stopped, named, has(folder, name) }
 */
async function checkAll({ files, from, to, expected, state, accepted, stopped, wait = pause, slow = SLOW, tell = () => {} }) {
  const faults = [];
  const unsure = new Set(); // folders with a fault: their numbers say nothing
  const fault = (what, more = {}) => { faults.push({ what, ...more }); if (more.folder) unsure.add(more.folder); };
  const sides = { [from]: files.side(from), [to]: files.side(to) };
  const read = new Map(); // folder → Map(name → { stamp, listed: [bool, bool], a, b })
  let at;
  /** For a run that is killed: what was read, and is not the same or could not be read. */
  tell(() => ({
    faults,
    notTheSame: [...read.values()].flatMap((m) => [...m.values()]).filter((f) => f.error || ('a' in f && !(f.a && f.b && same(f.a, f.b) && f.a.type === f.b.type)))
      .map(({ folder, name, error, a, b }) => ({ folder, name, ...(error ? { could: 'not be read', ...error } : { [from]: a && facts(a), [to]: b && facts(b) }) })),
  }));

  // A side that takes calls and never answers costs a minute a call: from then on it is not asked any more.
  const silent = new Set();
  const inARow = { [from]: 0, [to]: 0 };

  const listed = async (folder) => {
    const out = {};
    for (const s of [from, to]) {
      if (silent.has(s)) return { broken: { side: s, why: WHY.silent } };
      const began = Date.now();
      let asks = 0;
      const res = await again(() => { asks += 1; return sides[s].walk(folder); }, wait, () => asks === 2 && Date.now() - began >= slow); // eslint-disable-line no-await-in-loop, no-loop-func
      if (res.error && kindOf(res.error) === 'silent' && Date.now() - began >= slow) silent.add(s);
      if (res.error) return { broken: { side: s, why: whyList(res.error) } };
      out[s] = res.data;
    }
    return out;
  };
  const printOf = (s, folder, name) => again(async () => {
    if (silent.has(s)) return { data: null, error: { reason: 'silent' } };
    const res = await sides[s].fingerprint(folder, name);
    inARow[s] = res.error?.reason === 'silent' ? inARow[s] + 1 : 0;
    if (inARow[s] >= IN_A_ROW) silent.add(s);
    return res;
  }, wait, () => silent.has(s));

  // ── Reading, until nothing moves ─────────────────────────────────────────────────────────────
  let moving = [];
  const broken = new Map();
  const odd = new Map();
  for (let round = 0; round < ROUNDS && !stopped(); round += 1) {
    const now = new Date().toISOString();
    moving = [];
    for (const folder of OLD_SYSTEM_BUCKETS) {
      const lists = await listed(folder); // eslint-disable-line no-await-in-loop
      if (lists.broken) { broken.set(folder, lists.broken); read.delete(folder); } else {
        broken.delete(folder);
        odd.set(folder, [from, to].flatMap((s) => lists[s].odd.map((name) => ({ side: s, name }))));
        const by = [from, to].map((s) => new Map(lists[s].files.map((f) => [f.key, f])));
        const before = read.get(folder) || new Map();
        const after = new Map();
        new Set([...by[0].keys(), ...by[1].keys()]).forEach((name) => {
          const [x, y] = by.map((m) => m.get(name));
          const stamp = JSON.stringify([x?.stamp ?? null, y?.stamp ?? null]);
          if (before.get(name)?.stamp === stamp) { after.set(name, before.get(name)); return; }
          const file = { folder, name, stamp, listed: [Boolean(x), Boolean(y)], size: x || y ? Math.max(x?.size ?? 0, y?.size ?? 0) : null };
          after.set(name, file);
          moving.push(file);
        });
        read.set(folder, after);
      }
    }
    if (!moving.length) { at = now; break; }
    await eachOf(moving, (f) => f.size, async (f) => { // eslint-disable-line no-await-in-loop
      if (f.size > LARGEST) { f.error = { side: from, why: WHY.large }; return; }
      const a = await printOf(from, f.folder, f.name);
      const b = await printOf(to, f.folder, f.name);
      if (a.error || b.error) f.error = { side: a.error ? from : to, why: WHY[(a.error || b.error).reason] || WHY.refused };
      Object.assign(f, { a: a.data, b: b.data });
    }, stopped);
  }
  moving.forEach((f) => { f.error = f.error || { side: from, why: WHY.changing }; });

  // ── What the repair list holds ───────────────────────────────────────────────────────────────
  const held = new Map();
  try {
    // An upload that goes on right now stands there for a moment too.
    for (let i = 0; ; i += 1) {
      const rows = (await files.waitingRepairs()).filter((r) => OLD_SYSTEM_BUCKETS.includes(r.bucket)); // eslint-disable-line no-await-in-loop
      if (i === 5 || !rows.some((r) => Date.now() - Date.parse(r.created_at) < 15000)) { rows.forEach((r) => held.set(`${r.bucket}/${r.key}`, r)); break; }
      await wait(2000); // eslint-disable-line no-await-in-loop
    }
  } catch (_) { fault('the repair list of koott-b could not be read'); }

  // ── Comparing ────────────────────────────────────────────────────────────────────────────────
  const differences = Object.fromEntries(Object.keys(HEADINGS).map((h) => [h, []]));
  held.forEach((r) => differences.held.push({ folder: r.bucket, name: r.key, action: r.action, needsPerson: Boolean(r.needs_person), reason: r.reason || null }));
  const taken = [];
  const equal = [];
  const folders = {};
  for (const folder of OLD_SYSTEM_BUCKETS) {
    const count = { [from]: { files: 0, bytes: 0 }, [to]: { files: 0, bytes: 0 }, compared: !broken.has(folder) };
    folders[folder] = count;
    if (broken.has(folder)) fault(`the folder could not be listed: ${broken.get(folder).why}`, { folder, side: broken.get(folder).side });
    (odd.get(folder) || []).forEach(({ side, name }) => fault('a name that no store call reaches as it is', { folder, side, name }));
    for (const f of (read.get(folder) || new Map()).values()) {
      const { name, a, b } = f;
      [[from, a], [to, b]].forEach(([s, x]) => { if (x) { count[s].files += 1; count[s].bytes += x.size; } });
      const copied = state.files[`${folder}/${name}`];
      const was = (x) => Boolean(copied && x && copied[0] === x.sha256 && copied[1] === x.type);
      if (f.error) fault(`a file could not be compared: ${f.error.why}`, { folder, side: f.error.side, name });
      else if (f.listed[0] !== Boolean(a) || f.listed[1] !== Boolean(b)) {
        const i = f.listed[0] !== Boolean(a) ? 0 : 1;
        fault(f.listed[i] ? 'a file stands in the list and does not open' : 'the list leaves out a file that is there', { folder, side: [from, to][i], name });
      } else if (held.has(`${folder}/${name}`)) { /* named already */ } else if (!b) differences[copied ? 'missing' : 'new'].push({ folder, name, ...facts(a) });
      else if (!a) {
        const entry = accepted.find((e) => e.folder === folder && e.name === name);
        if (entry && entry.sha256 === b.sha256 && entry.type === b.type) taken.push({ ...entry, size: b.size });
        else differences.extra.push({ folder, name, ...facts(b), ...(entry && { note: 'accepted once, and changed since' }) });
      } else if (same(a, b) && a.type === b.type) equal.push({ folder, name, ...facts(a) });
      else {
        const heading = same(a, b) ? 'type' : was(a) && !was(b) ? 'damaged' : was(b) && !was(a) ? 'changed' : 'different';
        differences[heading].push({ folder, name, [from]: facts(a), [to]: facts(b) });
      }
    }
  }

  // ── Numbers: what looks the same may be the same half ────────────────────────────────────────
  const total = OLD_SYSTEM_BUCKETS.reduce((n, f) => n + folders[f][from].files, 0);
  const allSure = !unsure.size;
  const goodTotal = allSure && expected.get('total') === total;
  for (const folder of OLD_SYSTEM_BUCKETS.filter((f) => !unsure.has(f))) {
    const [n, m] = [folders[folder][from].files, folders[folder][to].files];
    // A file that is gone here and still there is named above; one that is gone from both sides is not.
    const last = state.counts[from]?.[folder];
    if (expected.has(folder) && expected.get(folder) !== n) fault(`${n} files, and ${expected.get(folder)} were expected`, { folder, side: from });
    else if (!expected.has(folder) && last > read.get(folder).size && !goodTotal) fault(`${n} files, and ${last} at the last good run. If that is right: --expect ${folder}=${n}`, { folder, side: from });
    if (!n && expected.get(folder) !== 0) fault(`no files. If that is right: --expect ${folder}=0`, { folder, side: from });
    if (n && !m) fault('no files at all here: never copied, or not the right store', { folder, side: to });
  }
  if (allSure && expected.has('total') && !goodTotal) fault(`${total} files in all, and ${expected.get('total')} were expected`, { side: from });
  if (allSure && !total) fault('not one file in all seven folders: this cannot be the right store', { side: from });

  // ── Everything beside the seven folders ──────────────────────────────────────────────────────
  const leftOut = [];
  const others = new Map(); // folder → Set(names) in S3, the only place koott-b looks for them
  for (const s of [from, to]) {
    const { data, error } = silent.has(s) ? { error: { message: 'timeout', late: true } } : await again(() => sides[s].folders(), wait); // eslint-disable-line no-await-in-loop
    if (error) fault(`its folders could not be listed: ${WHY[kindOf(error)]}`, { side: s });
    else {
      if (data.loose) fault(`${data.loose} files lie in no folder`, { side: s });
      data.folders.filter((f) => f.misplaced).forEach((f) => fault(`this folder is in the ${f.bucket} bucket, and does not belong there`, { folder: f.name, side: s }));
      for (const { name } of data.folders.filter((f) => !OLD_SYSTEM_BUCKETS.includes(f.name) && !f.misplaced)) {
        const list = await again(() => sides[s].walk(name), wait); // eslint-disable-line no-await-in-loop
        if (list.error) fault(`the folder could not be listed: ${whyList(list.error)}`, { folder: name, side: s });
        else {
          if (s === 's3') list.data.files.forEach((f) => others.set(name, (others.get(name) || new Set()).add(f.key)));
          leftOut.push({ folder: name, side: s, files: list.data.files.length, bytes: list.data.files.reduce((n, f) => n + (f.size || 0), 0) });
          if (s === 'supabase' && !NEW_KINDS.includes(name)) fault('a folder this command does not know: nothing of it is copied', { folder: name, side: s });
          else if (s === 'supabase' && from === s && list.data.files.length) fault(`${list.data.files.length} files here, and koott-b looks for this folder only in S3: they are not copied`, { folder: name, side: s });
        }
      }
    }
  }

  /** What this check already says of a file by its name. */
  const named = new Set([...Object.values(differences).flat(), ...taken, ...faults.filter((f) => f.name)].map((f) => `${f.folder}/${f.name}`));
  const has = (folder, name) => {
    if (!OLD_SYSTEM_BUCKETS.includes(folder)) { const there = Boolean(others.get(folder)?.has(name)); return { from: there, to: there }; } // it needs one store only
    const f = read.get(folder)?.get(name);
    return { from: Boolean(f?.a), to: Boolean(f?.b) };
  };
  return { folders, faults, differences, accepted: taken, unused: accepted.length - taken.length, leftOut, equal, at, stopped: stopped(), silent: silent.size > 0, named, has };
}

const facts = (x) => ({ sha256: x.sha256, size: x.size, type: x.type });

module.exports = { checkAll, whyList, NO_LIST, HEADINGS, WHY, NEW_KINDS };
