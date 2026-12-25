/**
 * Parallel AWS story 3.2, criterion 5: which columns hold the address of a file, and how an address is read
 * out of a text. Red when a migration adds a column that sounds like a file and nobody said what it is.
 */
const fs = require('fs');
const path = require('path');
const { ADDRESS_COLUMNS, NO_FILES, LOGS, addressesIn } = require('../scripts/file-copy/addresses');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const SOUNDS = /url|image|path|file(?!_)|_file|attach|receipt|media|photo|picture|avatar|video|cover|resume/;

/** Every text or JSON column that a migration makes in schema public, and that no later one drops. */
function columnsOfMigrations(sql) {
  const found = new Set();
  const clean = sql.replace(/--.*$/gm, '').replace(/"/g, '').toLowerCase();
  const typed = (rest) => /^(text|varchar|character varying|jsonb?|citext)/.test(rest);
  for (const [, table, body] of clean.matchAll(/create table (?:if not exists )?(?:public\.)?(\w+)\s*\(([\s\S]*?)\n\s*\)\s*(?:;|partition)/g)) {
    body.split('\n').forEach((line) => { const [, c, rest] = /^\s*(\w+)\s+(.*)/.exec(line) || []; if (c && typed(rest)) found.add(`${table}.${c}`); });
  }
  for (const [, table, body] of clean.matchAll(/alter table (?:if exists )?(?:only )?(?:public\.)?(\w+)([^;]*);/g)) {
    for (const [, c, rest] of body.matchAll(/add column (?:if not exists )?(\w+)\s+([^,]*)/g)) if (typed(rest)) found.add(`${table}.${c}`);
    for (const [, c] of body.matchAll(/drop column (?:if exists )?(\w+)/g)) found.delete(`${table}.${c}`);
  }
  return found;
}
const migrations = () => fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(DIR, f), 'utf8')).join('\n');
const unnamed = (sql) => [...columnsOfMigrations(sql)].filter((c) => SOUNDS.test(c.split('.')[1]) && !LOGS.includes(c.split('.')[0]) && !ADDRESS_COLUMNS[c] && !Object.values(NO_FILES).flat().includes(c)).sort();

test('every column that sounds like a file is in one of the two lists, and each listed one exists', () => {
  const all = columnsOfMigrations(migrations());
  expect(all.size).toBeGreaterThan(200);
  expect(unnamed(migrations())).toEqual([]);
  expect([...Object.keys(ADDRESS_COLUMNS), ...Object.values(NO_FILES).flat()].filter((c) => !all.has(c)).sort()).toEqual([]);
  expect(unnamed(`${migrations()}\nalter table public.tasks add column if not exists photo_url text;\ncreate table public.notes (\n  id uuid,\n  scan_path text not null\n);`)).toEqual(['notes.scan_path', 'tasks.photo_url']);
});

const first = (value, media) => addressesIn(value, media).map((a) => [a.folder, a.address]);
test.each([
  ['/api/files/manual-bookings/2026/1/a.png', [['manual-bookings', '2026/1/a.png']]],
  ['https://api.example.test/api/images/blog-images/a.png?w=20#x', [['blog-images', 'a.png']]],
  ['https://x.supabase.co/storage/v1/object/public/static/a.png', [['static', 'a.png']]],
  ['https://x.supabase.co/storage/v1/object/sign/static/a.png?token=abc', [['static', 'a.png']]],
  ['<img src="/api/images/blog-images/a.png"><img src=\'/api/images/blog-images/b.png\'>', [['blog-images', 'a.png'], ['blog-images', 'b.png']]],
  ['{"img":"\\/api\\/images\\/blog-images\\/a.png"}', [['blog-images', 'a.png']]],
  ['/_next/image?url=%2Fapi%2Fimages%2Fblog-images%2Fa.png&w=64', [['blog-images', 'a.png']]],
  ['see /api/files/session-attachments/a.pdf, and (/api/files/session-attachments/b.pdf).', [['session-attachments', 'a.pdf'], ['session-attachments', 'b.pdf']]],
  ['https://media.example.test/therapist-voice/a.mp3', [['therapist-voice', 'a.mp3']]],
  ['["/api/files/s/Image 1.png","/api/files/s/Image 2.png"]', [['s', 'Image 1.png'], ['s', 'Image 2.png']]],
  ['/api/files/s/a.v2 one.pdf\n/api/files/s/a.v2 two.pdf', [['s', 'a.v2 one.pdf'], ['s', 'a.v2 two.pdf']]],
  ['/api/files/s/Image 1.png and more', [['s', 'Image 1.png']]],
  ['https://example.com/a.png', []], ['/api/files/', []], ['nothing', []],
])('%s', (value, expected) => expect(first(value, 'https://media.example.test')).toEqual(expected));

test('a name with spaces, brackets, a percent sign or Malayalam is among the possible names', () => {
  const has = (value, name) => expect(addressesIn(value)[0].names).toContain(name);
  has('/api/files/manual-bookings/a (1) b.png', 'a (1) b.png');
  has('/api/files/manual-bookings/a%20(1).png', 'a (1).png');
  has('/api/files/manual-bookings/100% paid.png', '100% paid.png');
  has('/api/files/manual-bookings/50%25 off.png', '50%25 off.png');
  has('/api/files/manual-bookings/രസീത്.png', 'രസീത്.png');
  has('/api/files/manual-bookings/a.png)', 'a.png');
});
