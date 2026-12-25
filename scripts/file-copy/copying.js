/**
 * The copy (parallel AWS story 3.2, criteria 1, 2 and 7). Each file goes through copyOne() of
 * utils/filesInBoth.js, which compares, copies, reads back, and never puts an older version over a newer
 * one. This file only chooses which, how often, and when to stop. It asks no store to delete anything.
 */
const { kindOf } = require('../../utils/filesInBoth');
const { eachOf, again, LARGEST, IN_A_ROW, SLOW } = require('./pool');

/** Before each new try, in seconds. Together longer than a killed copy holds a file (utils/fileRepairs.js). */
const WAITS = Object.freeze([1, 5, 15, 40, 60, 75]);
/** Worth another try. The others stay as they are until a person, the repair or a later run changes something. */
const AGAIN = ['not tried', 'busy', 'silent', 'refused', 'changing'];
/** A store that takes calls and never answers costs a minute a call: after so many rounds the copy ends. */
const SILENT_ROUNDS = 3;

const sleep = (seconds) => new Promise((r) => { setTimeout(r, seconds * 1000); });

/**
 * → { copied, same, left: [{ folder, name, reason }], lists: [{ folder, reason }], halt, stopped }
 * mayGoOn(): null, or why the copy has to end now. same(folder, name, { sha256, size, type }) is told of each
 * file that is now equal; tell(soFar) hands out a function that gives this answer at any moment. `wanted`: [{ folder, name, size }], files no list has; `folders` may then be empty.
 */
async function copyAll({ files, folders, wanted = [], from, to, mayGoOn, same, stopped, waits = WAITS, slow = SLOW, tell = () => {} }) {
  const seen = new Map(); // folder/name → { folder, name, stamp, reason: null when equal }
  const lists = new Map();
  const equal = { copied: new Set(), same: new Set() };
  let halt = null;
  let silent = 0;
  const ended = () => Boolean(halt) || stopped();
  const soFar = () => ({
    copied: equal.copied.size,
    same: equal.same.size,
    left: [...seen.values()].filter((f) => f.reason).map(({ folder, name, reason }) => ({ folder, name, reason })),
    lists: [...lists].map(([folder, reason]) => ({ folder, reason })),
    halt,
    stopped: stopped(),
  });
  tell(soFar);

  for (let round = 0; round <= waits.length && !ended() && silent < SILENT_ROUNDS; round += 1) {
    const todo = [];
    let quiet = false;
    const began = Date.now();
    for (const folder of folders) {
      if (quiet) { lists.set(folder, 'silent'); continue; } // eslint-disable-line no-continue
      const { data, error } = await files.side(from).walk(folder); // eslint-disable-line no-await-in-loop
      if (error) { lists.set(folder, error.code === 'NoListV2' ? 'noList' : kindOf(error)); quiet = kindOf(error) === 'silent' && Date.now() - began >= slow; }
      else {
        lists.delete(folder);
        const now = new Set(data.files.map((f) => f.key));
        // Deleted while the copy ran. One that is gone and still in the list stays, and is named.
        [...seen.values()].filter((f) => f.folder === folder && f.reason === 'gone' && !now.has(f.name)).forEach((f) => seen.delete(f.id));
        data.files.forEach((f) => {
          const id = `${folder}/${f.key}`;
          const before = seen.get(id);
          if (before && before.stamp === f.stamp && !AGAIN.includes(before.reason)) return;
          const file = { id, folder, name: f.key, stamp: f.stamp, size: f.size, reason: 'not tried' };
          seen.set(id, file);
          todo.push(file);
        });
      }
    }
    wanted.forEach((f) => {
      const id = `${f.folder}/${f.name}`;
      if (seen.has(id) && !AGAIN.includes(seen.get(id).reason)) return;
      const file = { ...f, id, stamp: null, reason: 'not tried' };
      seen.set(id, file);
      todo.push(file);
    });
    const listsAgain = [...lists.values()].some((reason) => reason !== 'noList');
    if (!todo.length && !listsAgain) break;

    let inARow = 0;
    await eachOf(todo, (f) => f.size, async (f) => { // eslint-disable-line no-await-in-loop, no-loop-func
      if (f.size > LARGEST) { f.reason = 'large'; return; }
      halt = halt || await mayGoOn();
      if (halt) return;
      const { data, error } = await files.copyOne(f.folder, f.name, { from, to });
      inARow = ['silent', 'refused'].includes(error?.reason) ? inARow + 1 : 0;
      f.reason = error ? error.reason : null;
      if (error) return;
      if (data.copied) equal.copied.add(f.id);
      if (!equal.copied.has(f.id)) equal.same.add(f.id); else equal.same.delete(f.id);
      same(f.folder, f.name, data);
    }, () => ended() || inARow >= IN_A_ROW); // eslint-disable-line no-loop-func
    silent = quiet || (inARow >= IN_A_ROW && Date.now() - began >= slow) ? silent + 1 : 0;

    if (round === waits.length) break;
    // Nothing to wait for: the next list only looks for what was saved meanwhile.
    const waiting = listsAgain || [...seen.values()].some((f) => AGAIN.includes(f.reason));
    for (let left = waiting ? waits[round] : 0; left > 0 && !ended(); left -= 1) await sleep(Math.min(left, 1)); // eslint-disable-line no-await-in-loop
  }
  return soFar();
}

/**
 * How many files the written side has in a newer version, for when nobody says whether the new system has
 * opened: { newer, unclear, noList }.
 */
async function newerThere({ files, folders, from, to, stopped }) {
  const out = { newer: 0, unclear: 0 };
  for (const folder of folders) {
    const [a, b] = await Promise.all([from, to].map((s) => again(() => files.side(s).walk(folder), undefined, (res) => res.late))); // eslint-disable-line no-await-in-loop
    if (a.error || b.error) return { ...out, unclear: out.unclear + 1, noList: [a, b].some((x) => x.error?.code === 'NoListV2') };
    const there = new Set(b.data.files.map((f) => f.key));
    await eachOf(a.data.files.filter((f) => there.has(f.key)), (f) => f.size, async ({ key }) => { // eslint-disable-line no-await-in-loop
      const [source, target] = await Promise.all([from, to].map((s) => again(() => files.side(s).look(folder, key))));
      if (source.error || target.error) { out.unclear += 1; return; }
      if (!files.maybeNewer(to, target.data, source.data)) return;
      const x = await again(() => files.side(from).fingerprint(folder, key));
      const y = await again(() => files.side(to).fingerprint(folder, key));
      if (x.error || y.error) out.unclear += 1;
      else if (x.data?.sha256 !== y.data?.sha256) out.newer += 1;
    }, () => stopped() || out.unclear >= IN_A_ROW);
    if (out.unclear >= IN_A_ROW) return out;
  }
  return out;
}

module.exports = { copyAll, newerThere, WAITS };
