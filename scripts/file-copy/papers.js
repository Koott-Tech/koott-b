/**
 * The files this command keeps beside the stores (parallel AWS story 3.2), in the --reports folder. They
 * hold file names, which are personal data: readable by their owner only, left out of the repository and
 * the image, and never on the screen.
 *
 *   report-<time>-<action>.json   one run: every difference and every fault by name
 *   state-<stores>.json           what both sides held when they were last the same: { files, counts }
 *   accepted.json                 written by a person: what may stay different
 *     { "files": [{ "folder", "name", "sha256", "type", "reason", "date", "by" }],
 *       "rows":  [{ "table", "id", "column", "address", "reason", "date", "by" }] }
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..', '..');
const HERE = path.join(APP, 'file-copy-reports');

const FIELDS = { files: ['folder', 'name', 'sha256', 'type', 'reason', 'date', 'by'], rows: ['table', 'id', 'column', 'address', 'reason', 'date', 'by'] };

function openPapers({ dir, stores, inImage }) {
  const folder = path.resolve(dir || HERE);
  if (inImage && !path.relative(APP, folder).startsWith('..')) throw new Error('--reports must be outside the app’s own folder');
  const stateFile = `state-${crypto.createHash('sha256').update(stores).digest('hex').slice(0, 8)}.json`;

  const read = (name, none) => {
    let text;
    try { text = fs.readFileSync(path.join(folder, name), 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return none;
      throw new Error(`${name} in the --reports folder cannot be read (${err.code})`);
    }
    try { return JSON.parse(text); } catch (_) { throw new Error(`${name} in the --reports folder is not JSON`); }
  };
  /** Whole or not at all: a stop in the middle leaves the old one. */
  const write = (name, content) => {
    const draft = path.join(folder, `.${name}.${process.pid}`);
    fs.writeFileSync(draft, JSON.stringify(content, null, 1), { mode: 0o600 });
    fs.renameSync(draft, path.join(folder, name));
    return path.join(folder, name);
  };

  /** Before anything is copied: a report that cannot be written is found out now. */
  function ready() {
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.accessSync(folder, fs.constants.W_OK);
    } catch (err) { throw new Error(`the --reports folder cannot be written to (${err.code})`); }
  }

  function accepted() {
    const given = read('accepted.json', {});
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
    ready,
    state: () => ({ files: {}, counts: {}, ...read(stateFile, {}) }),
    saveState: (state) => write(stateFile, state),
    accepted,
    report: (action, at, content) => write(`report-${at.replace(/[:.]/g, '-')}-${action}.json`, content),
  };
}

module.exports = { openPapers };
