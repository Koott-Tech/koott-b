/**
 * The files this command keeps beside the stores (parallel AWS story 3.2), in the --reports folder: on disk, or
 * in S3's private bucket for a task whose disk is gone afterwards. They hold file names, which are personal data:
 * on disk readable by their owner only, left out of the repository and the image, and never on the screen; in S3
 * under a first part of the key that koott-b opens for nobody (utils/storage.js, REPORTS_FOLDER).
 *
 *   report-<time>-<action>.json   one run: every difference and every fault by name. While it runs, and when it was
 *                                 killed, what it had found so far, with "unfinished": true
 *   state-<stores>.json           what both sides held when they were last the same: { files, counts }
 *   accepted.json                 written by a person: what may stay different
 *     { "files": [{ "folder", "name", "sha256", "type", "reason", "date", "by" }],
 *       "rows":  [{ "table", "id", "column", "address", "reason", "date", "by" }] }
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { REPORTS_FOLDER, reportsInS3 } = require('../../utils/storage');

const APP = path.join(__dirname, '..', '..');
const HERE = path.join(APP, 'file-copy-reports');

const FIELDS = { files: ['folder', 'name', 'sha256', 'type', 'reason', 'date', 'by'], rows: ['table', 'id', 'column', 'address', 'reason', 'date', 'by'] };

/** In S3: s3:file-copy-reports/<name>. The name is the same for all runs of one move, so that they find each other's numbers. */
const IN_S3 = new RegExp(`^s3:${REPORTS_FOLDER}/([\\w-]{1,60})$`);
const S3_MS = 30000;
const S3_TRIES = 3;

function onDisk(dir, inImage) {
  const folder = path.resolve(dir || HERE);
  if (inImage && !path.relative(APP, folder).startsWith('..')) throw new Error('--reports must be outside the app’s own folder');
  return {
    /** Before anything is copied: a report that cannot be written is found out now. */
    async ready() {
      try {
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        fs.accessSync(folder, fs.constants.W_OK);
      } catch (err) { throw new Error(`the --reports folder cannot be written to (${err.code})`); }
    },
    async read(name) {
      try { return fs.readFileSync(path.join(folder, name), 'utf8'); } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw new Error(`${name} in the --reports folder cannot be read (${err.code})`);
      }
    },
    /** Whole or not at all: a stop in the middle leaves the old one. */
    async write(name, text) {
      const draft = path.join(folder, `.${name}.${process.pid}`);
      fs.writeFileSync(draft, text, { mode: 0o600 });
      fs.renameSync(draft, path.join(folder, name));
      return path.join(folder, name);
    },
  };
}

/** S3 saves a file whole or not at all. Its own text of an error is not passed on: it can hold a name. */
function inS3(place, { s3, Bucket, folder }) {
  const Key = (name) => `${folder}/${IN_S3.exec(place)[1]}/${name}`;
  const why = (err) => (err?.$metadata?.httpStatusCode ? `${err.name}, ${err.$metadata.httpStatusCode}` : 'no answer');
  const send = async (name, input, doing) => {
    for (let i = 1; ; i += 1) {
      try {
        const signal = AbortSignal.timeout(S3_MS);
        const late = new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
        late.catch(() => {}); // it may come when nobody waits any more
        const whole = async () => {
          const res = await s3.send(name, { Bucket, ...input }, { signal });
          return res.Body ? Buffer.from(await res.Body.transformToByteArray()).toString('utf8') : null;
        };
        return await Promise.race([whole(), late]); // eslint-disable-line no-await-in-loop
      } catch (err) {
        if (err?.name === 'NoSuchKey') return null;
        const status = err?.$metadata?.httpStatusCode;
        if (i === S3_TRIES || (status >= 400 && status < 500)) throw new Error(`${doing} in S3 (${why(err)})`);
      }
    }
  };
  return {
    async ready() {}, // the first report is written before anything is copied
    read: (name) => send('GetObject', { Key: Key(name) }, `${name} cannot be read`),
    async write(name, text) {
      const Body = Buffer.from(text);
      await send('PutObject', { Key: Key(name), Body, ContentType: 'application/json', CacheControl: 'private, no-store', ChecksumSHA256: crypto.createHash('sha256').update(Body).digest('base64') }, 'the report cannot be written');
      return `s3:${Key(name)} in the private bucket`;
    },
  };
}

/** The place itself: { ready, read(name), write(name, text) }. Also for scripts/switch/old-side.js. */
const openStore = ({ dir, inImage }) => (IN_S3.test(dir || '') ? inS3(dir, reportsInS3()) : onDisk(dir, inImage));

function openPapers({ dir, stores, inImage }) {
  const store = openStore({ dir, inImage });
  const stateFile = `state-${crypto.createHash('sha256').update(stores).digest('hex').slice(0, 8)}.json`;
  const read = async (name, none) => {
    const text = await store.read(name);
    if (text === null) return none;
    try { return JSON.parse(text); } catch (_) { throw new Error(`${name} of --reports is not JSON`); }
  };
  const write = (name, content) => store.write(name, JSON.stringify(content, null, 1));

  async function accepted() {
    const given = await read('accepted.json', {});
    const out = {};
    Object.entries(FIELDS).forEach(([kind, fields]) => {
      out[kind] = given?.[kind] ?? [];
      if (!Array.isArray(out[kind])) throw new Error(`accepted.json: "${kind}" is not a list`);
      out[kind].forEach((entry, i) => {
        const missing = fields.filter((f) => typeof entry?.[f] !== 'string' || !entry[f].trim());
        if (missing.length) throw new Error(`accepted.json: entry ${i + 1} of "${kind}" lacks ${missing.join(', ')}`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date) || Number.isNaN(Date.parse(entry.date))) throw new Error(`accepted.json: entry ${i + 1} of "${kind}" needs a date like 2027-01-31`);
      });
    });
    return out;
  }

  return {
    ready: store.ready,
    named: (name) => read(name, null), // one report, for scripts/switch/night.js
    state: async () => ({ files: {}, counts: {}, ...await read(stateFile, {}) }),
    saveState: (state) => write(stateFile, state),
    accepted,
    report: (action, at, content) => write(`report-${at.replace(/[:.]/g, '-')}-${action}.json`, content),
  };
}

module.exports = { openPapers, openStore, IN_S3 };
