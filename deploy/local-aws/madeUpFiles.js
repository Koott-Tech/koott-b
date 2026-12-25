/**
 * Made-up files with production's spread over its seven folders (parallel AWS story 3.2): the same ones for
 * the same seed, made in memory, from nobody's file. Used by copyFlow.js and __tests__/fileCopy.test.js.
 */
const crypto = require('crypto');

const SPREAD = Object.freeze({ 'manual-bookings': 1500, 'session-attachments': 90, 'event-materials': 8, 'profile-pictures': 4, static: 1, 'blog-images': 0, 'counselling-images': 0 });
const TYPES = [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'], ['pdf', 'application/pdf']];
const LARGE = 15 * 1024 * 1024;

/** [{ folder, name, type, size, body() }]. share: a part of the spread; large: how many of 15 MB. */
function madeUpFiles({ seed = 'koott-3.2', share = 1, large = 6 } = {}) {
  const bytes = (what, n) => crypto.createHash('shake256', { outputLength: n }).update(`${seed} ${what}`).digest();
  const files = Object.entries(SPREAD).flatMap(([folder, n]) => Array.from({ length: Math.ceil(n * share) }, (_, i) => {
    const r = bytes(`${folder} ${i}`, 12);
    const [end, type] = TYPES[r[0] % TYPES.length];
    const plain = `${r.toString('hex')}.${end}`;
    const name = [`2026/${1 + (i % 12)}/${plain}`, `receipt ${plain}`, `a+b ${i}+${plain}`, `(copy) ${i} & more, ${plain}`][i % 7] || plain;
    return { folder, name, type, size: 200 + r.readUInt16BE(4) * (r[6] % 8) };
  }));
  const add = (folder, name, type, size) => files.push({ folder, name, type, size });
  add('manual-bookings', 'twice.png', 'image/png', 900);
  add('session-attachments', 'twice.png', 'image/png', 901);
  add('manual-bookings', 'a_b/one.png', 'image/png', 11); // an underline and capitals, where a list may mix up folders
  add('manual-bookings', 'aXb/two.png', 'image/png', 12);
  add('manual-bookings', 'A_B/three.png', 'image/png', 13);
  add('session-attachments', 'empty.pdf', 'application/pdf', 0);
  for (let i = 0; i < large; i += 1) add('manual-bookings', `2026/large/${i}.pdf`, 'application/pdf', LARGE - i);
  return files.map((f) => ({ ...f, body: () => (f.size ? bytes(`${f.folder}/${f.name}`, f.size) : Buffer.alloc(0)) }));
}

/** Names Supabase's own address refuses today, and an old row may hold. */
const REFUSED_NAMES = Object.freeze(['രസീത് മലയാളം.png', '2026/100% paid.png', '50%25 off.png']);

module.exports = { madeUpFiles, SPREAD, REFUSED_NAMES, LARGE };
