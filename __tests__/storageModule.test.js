/**
 * Story 11.2, requirement 3 (AD-17): koott-b reaches storage through utils/storage only.
 *
 *   - no `.storage` call and no `getPublicUrl` in koott-b's source outside utils/storage.js
 *     (app code and scripts; tests and node_modules aside)
 *   - utils/storageService.js is gone (folded into utils/storage)
 *   - signedUrl refuses more than 300 seconds for a private bucket
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '__tests__', 'coverage', '.git', '.next', 'tmp', 'logs', 'deploy']);
const OWNER = path.join('utils', 'storage.js');

function jsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(p));
    else if (/\.(c|m)?js$/.test(entry.name)) out.push(p);
  }
  return out;
}

/** Source without comments (a comment may name the rule). */
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

test('no `.storage` call or getPublicUrl outside utils/storage.js', () => {
  const hits = [];
  jsFiles(ROOT).forEach((file) => {
    const rel = path.relative(ROOT, file);
    if (rel === OWNER) return;
    code(fs.readFileSync(file, 'utf8')).split('\n').forEach((line, i) => {
      if (/\.storage\b(?!\s*:)/.test(line) || /\bgetPublicUrl\b/.test(line)) hits.push(`${rel}:${i + 1}  ${line.trim().slice(0, 100)}`);
    });
  });
  expect(hits).toEqual([]);
});

test('utils/storageService.js is folded into utils/storage', () => {
  expect(fs.existsSync(path.join(ROOT, 'utils', 'storageService.js'))).toBe(false);
  const storage = require('../utils/storage');
  ['put', 'remove', 'download', 'list', 'signedUrl', 'uploadBlogImage', 'getBlogImageUrl', 'uploadCounsellingImage', 'getCounsellingImageUrl', 'validateImageFile']
    .forEach((fn) => expect(typeof storage[fn]).toBe('function'));
});

describe('signedUrl', () => {
  const calls = [];
  const client = { storage: { from: (bucket) => ({ createSignedUrl: async (key, s) => { calls.push([bucket, key, s]); return { data: { signedUrl: `https://x/${bucket}/${key}?e=${s}` }, error: null }; } }) } };
  const storage = () => require('../utils/storage').withClient(client);

  test.each(['session-attachments', 'manual-bookings', 'task-files', 'staff-documents'])('%s: at most 300 seconds', async (bucket) => {
    await expect(storage().signedUrl(bucket, 'k', 301)).rejects.toThrow(/at most 300/);
    await expect(storage().signedUrl(bucket, 'k', 3600)).rejects.toThrow(/at most 300/);
    await expect(storage().signedUrl(bucket, 'k', 300)).resolves.toEqual({ url: `https://x/${bucket}/k?e=300`, error: null });
  });

  test('a public bucket may give a longer link', async () => {
    await expect(storage().signedUrl('blog-images', 'k', 3600)).resolves.toMatchObject({ url: 'https://x/blog-images/k?e=3600' });
  });

  test('an error or a missing object answers { url: null, error }', async () => {
    const bad = require('../utils/storage').withClient({ storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: { message: 'Object not found' } }) }) } });
    await expect(bad.signedUrl('manual-bookings', 'k', 60)).resolves.toEqual({ url: null, error: { message: 'Object not found' } });
  });
});

test('parseFileLink reads stored /api/images and /api/files links, refuses climbing out', () => {
  const { parseFileLink } = require('../utils/storage');
  expect(parseFileLink('/api/images/session-attachments/a.pdf')).toEqual({ bucket: 'session-attachments', key: 'a.pdf' });
  expect(parseFileLink('https://api.koott.in/api/files/manual-bookings/x/y.png?z=1')).toEqual({ bucket: 'manual-bookings', key: 'x/y.png' });
  expect(parseFileLink('/api/images/manual-bookings/..%2F..%2Fsecret')).toBeNull();
  expect(parseFileLink('https://example.com/a.png')).toBeNull();
});

test('a missing private bucket is created private, whatever the caller asked', async () => {
  const made = [];
  const client = { storage: { createBucket: async (name, opts) => { made.push([name, opts.public]); return { data: { name }, error: null }; } } };
  await require('../utils/storage').withClient(client).ensureBucket('session-attachments', { public: true });
  expect(made).toEqual([['session-attachments', false]]);
});
