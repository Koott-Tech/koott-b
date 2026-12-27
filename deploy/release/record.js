/**
 * What a release writes down, and the rule that only one runs at a time (story 9.2, criteria 1, 4 and 7).
 *
 * A store keeps JSON under names: get(name), put(name, value), list(folder), and create(name, value),
 * which answers false when the name is taken. Everything here rests on create being one step for
 * everybody (a hard link on a Mac, If-None-Match on S3).
 *
 *   releases/<id>   one release: who approved it, what ran and when, how it ended
 *   images/<fingerprint>   an image that `build` made, with its name and commit
 *   turns/<number>  who may change the environment. Only the highest number may. A turn is never
 *                   taken back: whoever goes on after a release that died makes the next number, and
 *                   the old one, should it wake up again, sees that and stops (Lost)
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** A living release says so every BEAT_MS. Silent for ALIVE_MS: it has died. */
const BEAT_MS = 15 * 1000;
const ALIVE_MS = 90 * 1000;

class Lost extends Error {}
/** Said to the person as it is. Nothing was changed. */
class Refused extends Error {}

/** Everybody can read the output and the records while the repositories are public. */
function mask(text) {
  return String(text)
    .replace(/\b[a-z][a-z0-9+]*:\/\/[^\s/@]+@/gi, (m) => `${m.slice(0, m.indexOf('//') + 2)}***@`)
    .replace(/\b\d{12}\.dkr\.ecr\.[\w-]+\.amazonaws\.com(\.cn)?/g, '<image store>')
    .replace(/\b[\w.-]+\.(rds|cache|elb|compute)\.amazonaws\.com\b/g, '<private address>')
    .replace(/\b[\w.-]+\.(internal|local)\b/g, '<private address>')
    .replace(/\b(10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})\b/g, '<private address>')
    .replace(/\b\d{12}\b/g, '<account>');
}
const masked = (value) => (typeof value === 'string' ? mask(value)
  : Array.isArray(value) ? value.map(masked)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v)])) : value);

function fileStore(folder) {
  const at = (name) => path.join(folder, `${name}.json`);
  /** Written whole first, so nobody reads a half. */
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    const whole = `${at(name)}.${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(whole, `${JSON.stringify(value, null, 2)}\n`);
    return whole;
  };
  return {
    async get(name) { try { return JSON.parse(fs.readFileSync(at(name), 'utf8')); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } },
    async put(name, value) { fs.renameSync(write(name, value), at(name)); },
    async create(name, value) {
      const whole = write(name, value);
      try { fs.linkSync(whole, at(name)); return true; } catch (err) { if (err.code === 'EEXIST') return false; throw err; } finally { fs.rmSync(whole, { force: true }); }
    },
    async list(sub) { return fs.existsSync(path.join(folder, sub)) ? fs.readdirSync(path.join(folder, sub)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort() : []; },
  };
}

function records(store, { now = Date.now, every = (ms, fn) => { const t = setInterval(fn, ms); t.unref(); return () => clearInterval(t); } } = {}) {
  const nameOf = (n) => `turns/${String(n).padStart(6, '0')}`;
  async function lastTurn() {
    const name = (await store.list('turns')).at(-1);
    return name ? { n: Number(name), ...(await store.get(`turns/${name}`)) } : { n: 0, over: true };
  }
  const release = (id) => store.get(`releases/${id}`);

  /** All releases that changed something, newest first. */
  async function history() {
    const ids = (await store.list('releases')).reverse();
    return Promise.all(ids.map(release));
  }

  /** Whether another release is at work or stopped half way: null, or { id, alive }. */
  async function unfinished() {
    const turn = await lastTurn();
    return turn.over ? null : { id: turn.release, alive: now() - turn.seen < ALIVE_MS, turn: turn.n };
  }

  /** The right to change the environment, for one release. `after`: the number this was decided on. */
  async function take(id, after) {
    const n = after + 1;
    const mine = { release: id, seen: now(), over: false };
    if (!(await store.create(nameOf(n), mine))) throw new Refused('Another release began at the same moment. Nothing was changed by this one.');
    let beat; // the last one: one that is still on its way must not write over what end() says
    const stopBeat = every(BEAT_MS, () => { mine.seen = now(); if (!mine.over) beat = store.put(nameOf(n), mine).catch(() => {}); });
    return {
      n,
      /** Before every change. */
      async check() {
        if ((await lastTurn()).n !== n) { stopBeat(); throw new Lost('Another run has taken over this release. This one stops here and changes nothing more.'); }
      },
      async end() { stopBeat(); await beat; mine.over = true; await store.put(nameOf(n), mine); },
      /** Not over, and nobody is at it: `finish` may take it up at once. */
      async leave() { stopBeat(); await beat; mine.seen = 0; await store.put(nameOf(n), mine); },
    };
  }
  const save = (r) => store.put(`releases/${r.id}`, masked(r));

  const imageName = (ref, id) => `images/${`${id}-${ref}`.replace(/[^0-9a-z]/gi, '-')}`;
  /** Only when it is not there: whoever may write one down cannot change what an earlier plan wrote. */
  const madeImage = ({ ref, id, commit }) => store.create(imageName(ref, id), { ref, commit, at: new Date(now()).toISOString() });
  /** Whether this name and this fingerprint belong together, by an earlier build or a release. */
  const knowsImage = async (ref, id) => (await store.get(imageName(ref, id)))?.ref === ref
    || (await history()).some((r) => Object.values(r.images || {}).some((i) => i.ref === ref && i.id === id));
  /** The same, for the records of staging: only what a person approved there and what ended good. */
  const wasGood = async (ref, id) => (await history()).some((r) => r.state === 'good' && Object.values(r.images || {}).some((i) => i.ref === ref && i.id === id));
  return { lastTurn, unfinished, take, history, wasGood, release, save, madeImage, knowsImage };
}

module.exports = { records, fileStore, mask, masked, Lost, Refused, BEAT_MS, ALIVE_MS };
