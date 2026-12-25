/**
 * Several files at once, within a bound of memory (parallel AWS story 3.2). A file is read whole, on both
 * sides, so what counts is the sum of the sizes under way: four of 15 MB, or eight small ones.
 */
const { kindOf } = require('../../utils/filesInBoth');

const kind = (error) => error.reason || kindOf(error);
const AT_ONCE = 8;
const MAX_BYTES = 60 * 1024 * 1024;
/** One alone may be larger than the bound, up to this. A larger one is named, not read. */
const LARGEST = 100 * 1024 * 1024;

/** So many files in a row without an answer: the store is down, and the rest is not asked for. */
const IN_A_ROW = 20;
/** No answer after so long (ms) is a store that takes calls and never answers. One that is down says so at once. */
const SLOW = 10000;

const TRIES = 3;
/** One slow or failed answer is no result: asks up to TRIES times. "Not there" and "not such a name" are answers. */
async function again(ask, wait = (ms) => new Promise((r) => { setTimeout(r, ms); }), enough = () => false) {
  for (let i = 1; ; i += 1) {
    const res = await ask(); // eslint-disable-line no-await-in-loop
    if (!res.error || i === TRIES || ['missing', 'file'].includes(kind(res.error)) || res.error.code === 'NoListV2' || enough(res)) return res;
    await wait(500); // eslint-disable-line no-await-in-loop
  }
}

/** Runs work(item) for each. sizeOf(item) in bytes, null when unknown. Starts no more once stopped() is true. */
async function eachOf(items, sizeOf, work, stopped = () => false) {
  let next = 0;
  let bytes = 0;
  const running = new Set();
  while (next < items.length || running.size) {
    while (next < items.length && !stopped()) {
      const cost = Math.min(sizeOf(items[next]) ?? MAX_BYTES, MAX_BYTES);
      if (running.size >= AT_ONCE || (running.size && bytes + cost > MAX_BYTES)) break;
      const item = items[next];
      next += 1;
      bytes += cost;
      const one = Promise.resolve(work(item)).finally(() => { bytes -= cost; running.delete(one); });
      running.add(one);
    }
    if (!running.size) return; // stopped
    await Promise.race(running); // eslint-disable-line no-await-in-loop
  }
}

module.exports = { eachOf, again, kind, TRIES, IN_A_ROW, SLOW, AT_ONCE, MAX_BYTES, LARGEST };
