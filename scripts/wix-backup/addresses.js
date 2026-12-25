/**
 * The addresses of story 8.3 in a text and in a database.
 *
 *   wixFilesIn(text)          the Wix files a text names: Map of Wix file name → { name, kind, address }
 *   cellsWith(client, re)     every value of the database's tables whose text matches (Postgres regex)
 *   OUTSIDE                   that regex for a Wix or Supabase address, or a picture of Wix's library (library.js)
 */
// A name, percent signs for the rest. Not the `${file}` of a template or the dots of a comment.
const END = '(?=[.~%+@-]*\\w)[\\w.~%+@-]+(?![\\w${<])';
const NAMED = new RegExp([
  `static\\.wixstatic\\.com/(?<folder>media|mp3|ugd|shapes)/(?<file>${END})`,
  `video\\.wixstatic\\.com/video/(?<video>${END})`,
  `wix:(?<scheme>image|audio|video|document)://v1/(?<uri>${END})`,
  // How the site names a picture once it no longer holds the address (koott-f, src/lib/sitePictures.js)
  `\\bsitePicture\\(\\s*["'\`](?<own>[^"'\`]+)["'\`]`,
].join('|'), 'gi');
const FOLDER = { image: 'media', audio: 'mp3', document: 'ugd' };
const OUTSIDE = '11062b_|wixstatic\\.com|wix:(image|audio|video|document)://|\\.supabase\\.(co|in)\\M';

const decoded = (v) => { try { return decodeURIComponent(v); } catch { return v; } };

function wixFilesIn(text) {
  const found = new Map();
  for (const { groups: g } of String(text).matchAll(NAMED)) {
    const video = g.video || (g.scheme?.toLowerCase() === 'video' && g.uri);
    const name = decoded(video || g.file || g.uri || g.own);
    const folder = (g.folder || FOLDER[g.scheme?.toLowerCase()] || 'media').toLowerCase();
    if (!found.has(name)) found.set(name, video ? { name, kind: 'video' } : { name, kind: folder });
  }
  return found;
}

/** Where Wix gives a file as it was uploaded; a video only as copies, so the largest first. */
function addressesOf({ name, kind }) {
  const n = encodeURIComponent(name);
  if (kind !== 'video') return [`https://static.wixstatic.com/${kind}/${n}`];
  return ['1080p', '720p', '480p', '360p'].map((size) => `https://video.wixstatic.com/video/${n}/${size}/mp4/file.mp4`);
}

const quoted = (name) => `"${name.replace(/"/g, '""')}"`;

/** Every text, list and JSON column of the tables in `public`. */
async function textColumns(client) {
  const { rows } = await client.query(`select c.table_name as "table", array_agg(c.column_name::text order by c.ordinal_position) as columns
    from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and (c.data_type in ('text', 'character varying', 'character', 'json', 'jsonb') or c.udt_name in ('_text', '_varchar', '_json', '_jsonb'))
    group by 1 order by 1`);
  return rows;
}

/** [{ table, column, row (its id, or its place), text }], one per value that matches. Reads only. */
async function cellsWith(client, pattern = OUTSIDE) {
  const cells = [];
  for (const { table, columns } of await textColumns(client)) {
    const { rows } = await client.query(`select v.col as "column", coalesce(to_jsonb(t)->>'id', t.ctid::text) as row, v.val as text
      from public.${quoted(table)} t cross join lateral (values ${columns.map((c) => `('${c.replace(/'/g, "''")}', t.${quoted(c)}::text)`).join(', ')}) v(col, val)
      where v.val ~* $1`, [pattern]);
    rows.forEach((r) => cells.push({ table, ...r }));
  }
  return cells;
}

module.exports = { wixFilesIn, addressesOf, cellsWith, textColumns, OUTSIDE };
