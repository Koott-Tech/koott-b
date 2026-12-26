#!/usr/bin/env node
/**
 * Our own copy of every file the site has at Wix (parallel AWS story 8.3, criterion 1).
 *
 *   node scripts/wix-backup/import-files.js fetch [--from <file or folder>]… [--database --target local]
 *   node scripts/wix-backup/import-files.js upload --target local | staging | production
 *
 * fetch   finds the Wix addresses in data/ (content backup, therapist backup, wix-more-files.txt), in every
 *         --from (koott-f/src and koott-f/public; tests in there are left out) and, with --database, in
 *         every text column of the database at DATABASE_URL (only read). Each file is fetched once, as
 *         it was uploaded to Wix, into data/wix-files/ (not in git) and listed in data/wix-files.json:
 *           { "<file name in Wix, with ~>": { path, width, height, bytes, type, sha256 } }
 *         which koott-f reads too (scripts/own-pictures.mjs). Size and type are read from the file itself.
 *         A file that is there and as listed is not fetched again. One that the list has and the folder
 *         lacks has to be the same as before.
 *         Pictures of Wix's own library are never fetched (library.js). The list has { "replace": true } for
 *         one that is open or left out, and the replacement's entry, under the old name, for one that has it.
 * upload  puts the listed files into the public bucket static-files, folder site/, and the therapists'
 *         voice intros (scripts/seedLiveVoiceIntros.js) into therapist-voice, wherever STORAGE_MODE says: with both, too,
 *         they go to S3 alone, because the old system does not have these two folders. One that is there already, byte for byte, is left alone. No row is written.
 *
 *   --dry-run   says what it would do; --dir <folder> and --list <file> stand for the two in data/
 *
 * Exit 1 when a file cannot be had, each named, or when two names would become the same path (then
 * nothing is fetched). GET only, from Wix's two file hosts (fetch.js).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool, get } = require('./fetch');
const { mediaOf } = require('./media');
const { wixFilesIn, addressesOf, cellsWith } = require('./addresses');
const { targetOf, besideTheOld } = require('./target');
const { PICTURES, isLibrary, stateOf, faultsOf } = require('./library');
const { INTROS, fileOf, objectPathOf } = require('../seedLiveVoiceIntros');

const DATA = path.join(__dirname, '..', '..', 'data');
const BUCKET = 'static-files';
const FOLDER = 'site';
const HOSTS = Object.freeze(['static.wixstatic.com', 'video.wixstatic.com']);
const NOT_READ = /^(node_modules|\.next|\.git|__tests__|__fixtures__|wix-files)$/;
const READ = /\.(m?[jt]sx?|cjs|json|css|scss|html|md|txt|svg|xml)$/i;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
/** The file's name with us. A video has no ending in Wix. */
const fileName = ({ name, kind }) => `${name.replace(/[^\w.-]/g, '-')}${kind === 'video' ? '.mp4' : ''}`;
const pathOf = (file) => `/api/images/${BUCKET}/${FOLDER}/${fileName(file)}`;
const nameInPath = (entry) => entry.path.slice(entry.path.lastIndexOf('/') + 1);

const defaultPlaces = () => fs.readdirSync(DATA).filter((n) => /^((wix-backup|live-therapists)-|wix-more-files\.txt$)/.test(n)).map((n) => path.join(DATA, n));

/** Every file under a place, or the place itself. */
function filesUnder(place) {
  if (!fs.statSync(place).isDirectory()) return [place];
  return fs.readdirSync(place, { withFileTypes: true }).flatMap((e) => {
    if (NOT_READ.test(e.name)) return [];
    const at = path.join(place, e.name);
    if (e.isDirectory()) return filesUnder(at);
    return e.isFile() && READ.test(e.name) && !/\.(test|spec)\.\w+$/.test(e.name) ? [at] : [];
  });
}

/** { files: Map name → file, counts: [{ place, files }] } from the places and, if given, a database. */
async function collect(places, client = null) {
  const files = new Map();
  const counts = [];
  const add = (place, texts) => {
    const here = new Map(texts.flatMap((t) => [...wixFilesIn(t)]));
    here.forEach((file, name) => { if (!files.has(name)) files.set(name, file); });
    counts.push({ place, files: here.size });
  };
  places.forEach((place) => add(place, filesUnder(place).map((f) => fs.readFileSync(f, 'utf8'))));
  if (client) add('database', (await cellsWith(client, 'wixstatic\\.com|wix:(image|audio|video|document)://')).map((c) => c.text));
  return { files, counts };
}

/** Pairs of names that would be saved over each other; a Mac folder does not tell a from A either. */
function clashes(files) {
  const seen = new Map();
  const bad = [];
  files.forEach((file) => {
    const as = fileName(file).toLowerCase();
    if (seen.has(as)) bad.push(`${seen.get(as)} and ${file.name}`); else seen.set(as, file.name);
  });
  return bad;
}

const readList = (at) => (fs.existsSync(at) ? JSON.parse(fs.readFileSync(at, 'utf8')) : {});

/** Whole or not at all: a run cut off leaves no half file behind under the real name. */
function save(at, content) {
  fs.writeFileSync(`${at}.part`, content);
  fs.renameSync(`${at}.part`, at);
}

/** The file as uploaded to Wix. An address that does not have it: the next one. */
async function fetchFile(file, fetcher) {
  if (isLibrary(file.name)) throw new Error('from Wix\'s own library: never fetched');
  let last;
  for (const address of addressesOf(file)) {
    const res = await fetcher(address, { as: 'buffer', accept: '*/*', hosts: HOSTS });
    if (res.status === 200) return res.body;
    last = `HTTP ${res.status}`;
  }
  throw new Error(last);
}

/** → { total, present, fetched, wouldFetch, problems }. Writes the folder and the list, nothing else. */
async function fetchAll({ files: named, dir, listFile, fetcher = get, dry = false, pauseMs, library = PICTURES }) {
  const files = new Map([...named].filter(([name]) => !isLibrary(name, library)));
  const replaced = Object.entries(library).filter(([, p]) => p.by);
  const list = readList(listFile);
  const isListed = (name) => files.has(name) || Boolean(list[name]?.path);
  const problems = clashes(new Map([...replaced.filter(([, p]) => !isListed(p.by)).map(([, p]) => [`${p.by} (a replacement)`, { name: p.by, kind: 'media' }]), ...Object.entries(list).filter(([name, e]) => e.path && !isLibrary(name, library)).map(([name, e]) => [name, { name, kind: /\.mp4$/.test(e.path) && !/\.mp4$/i.test(name) ? 'video' : 'media' }]), ...files]))
    .map((pair) => `${pair} would become the same file`);
  problems.push(...faultsOf(library));
  const out = { total: files.size, present: 0, fetched: 0, wouldFetch: [], problems, open: Object.keys(library).filter((n) => stateOf(n, library) === 'open') };
  if (problems.length) return out;
  if (!dry) fs.mkdirSync(dir, { recursive: true });
  const before = JSON.stringify(list);
  named.forEach((_, name) => { if (isLibrary(name, library) && !library[name]) problems.push(`${name}: from Wix's own library, and not in data/wix-library-pictures.json. Add it there`); });
  Object.keys(library).forEach((name) => { if (!library[name].by) list[name] = { replace: true }; });
  replaced.filter(([, p]) => !isListed(p.by)).forEach(([name, { by }]) => {
    const at = path.join(dir, by);
    const body = fs.existsSync(at) ? fs.readFileSync(at) : null;
    const media = body && mediaOf(body);
    if (!media) { problems.push(`${name}: its replacement ${at} is ${body ? 'not a picture we know' : 'not there'}`); return; }
    list[name] = { path: pathOf({ name: by }), width: media.width, height: media.height, bytes: body.length, type: media.type, sha256: sha256(body) };
  });
  await pool([...files.values()], async (file) => {
    const at = path.join(dir, fileName(file));
    const known = list[file.name];
    try {
      let body = fs.existsSync(at) ? fs.readFileSync(at) : null;
      if (body && known && sha256(body) !== known.sha256) throw new Error(`${at} is not the listed file (move it away and run again)`);
      const had = Boolean(body);
      if (!had && dry) { out.wouldFetch.push(file.name); return; }
      body = body || await fetchFile(file, fetcher);
      const media = mediaOf(body);
      if (!media) throw new Error('not a picture, sound or video we know, or only half of one');
      const entry = { path: pathOf(file), width: media.width, height: media.height, bytes: body.length, type: media.type, sha256: sha256(body) };
      if (known && known.sha256 !== entry.sha256) throw new Error('Wix gives another file than the listed one');
      if (!had) save(at, body);
      list[file.name] = entry;
      out[had ? 'present' : 'fetched'] += 1;
    } catch (e) { problems.push(`${file.name}: ${e.message}`); }
  }, pauseMs === undefined ? {} : { pauseMs });
  replaced.filter(([, p]) => isListed(p.by)).forEach(([name, { by }]) => { if (list[by]) list[name] = { ...list[by] }; });
  const sorted = Object.fromEntries(Object.entries(list).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (!dry && (JSON.stringify(sorted) !== before || !fs.existsSync(listFile))) save(listFile, `${JSON.stringify(sorted, null, 2)}\n`);
  return out;
}

/** The store has exactly this content. The store's own fingerprint is an md5 in most cases; else it is read. */
async function isThere(storage, bucket, key, body) {
  const { data, error } = await storage.parts(bucket, key);
  if (error) {
    if (['404', 'NoSuchKey'].includes(String(error.statusCode)) || /not found/i.test(error.message || '')) return null;
    throw new Error(error.message || 'the store does not answer');
  }
  if (data.size !== body.length) return false;
  const md5 = /^"?([0-9a-f]{32})"?$/.exec(data.etag || '')?.[1];
  if (md5) return md5 === crypto.createHash('md5').update(body).digest('hex');
  const all = await storage.download(bucket, key);
  if (all.error) throw new Error(all.error.message);
  return sha256(Buffer.from(await all.data.arrayBuffer())) === sha256(body);
}

/** What the upload puts where: the listed files, and the voice intros under their therapist's name. */
const listed = (list, dir) => [...new Map(Object.entries(list).filter(([, e]) => e.path).map((e) => [e[1].path, e])).values()].map(([name, e]) => ({ name, at: path.join(dir, nameInPath(e)), bucket: BUCKET, key: `${FOLDER}/${nameInPath(e)}`, type: e.type, sha256: e.sha256, create: { public: true } }));
function intros(dir) {
  const { VOICE_BUCKET, AUDIO_TYPES, MAX_AUDIO_BYTES } = require('../../utils/voiceIntro');
  return INTROS.map((i) => ({
    name: `voice intro of ${i.slug}`, at: i.wix ? path.join(dir, i.wix) : fileOf(i), bucket: VOICE_BUCKET, key: objectPathOf(i),
    create: { public: true, allowedMimeTypes: Object.keys(AUDIO_TYPES), fileSizeLimit: MAX_AUDIO_BYTES },
  }));
}

/** → { total, present, uploaded, problems }. `storage`: utils/storage.js. */
async function uploadAll({ files, storage, dry = false }) {
  const out = { total: files.length, present: 0, uploaded: 0, problems: [] };
  await pool(files, async (f) => {
    try {
      if (!fs.existsSync(f.at)) throw new Error('not in the folder; run fetch first');
      const body = fs.readFileSync(f.at);
      if (f.sha256 && sha256(body) !== f.sha256) throw new Error('the file in the folder is not the listed one');
      const type = f.type || mediaOf(body)?.type;
      if (!type) throw new Error('not a sound we know');
      const there = await isThere(storage, f.bucket, f.key, body);
      if (there) { out.present += 1; return; }
      if (!dry) {
        const { error } = await storage.put(f.bucket, f.key, body, { contentType: type, cacheControl: '3600', upsert: there === false, create: f.create });
        if (error) throw new Error(error.message);
      }
      out.uploaded += 1;
    } catch (e) { out.problems.push(`${f.name}: ${e.message}`); }
  }, { pauseMs: 0 });
  return out;
}

const allOf = (argv, name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));

/** → the exit code. `fetcher`: a stand-in for Wix, for the proof (deploy/local-aws/wixFilesFlow.js). */
async function main(argv = process.argv.slice(2), env = process.env, fetcher = get) {
  const [what] = argv;
  const option = (name, or) => (argv.includes(name) ? path.resolve(allOf(argv, name)[0] || '') : or);
  const dir = option('--dir', path.join(DATA, 'wix-files'));
  const listFile = option('--list', path.join(DATA, 'wix-files.json'));
  const dry = argv.includes('--dry-run');
  if (!['fetch', 'upload'].includes(what)) throw new Error('Say fetch or upload (see the top of this file).');
  const database = what === 'fetch' && argv.includes('--database');
  if (what === 'upload' || database) {
    const { VOICE_BUCKET } = require('../../utils/voiceIntro');
    const target = targetOf(argv, env, database ? ['DATABASE_URL'] : [], besideTheOld(env, [BUCKET, VOICE_BUCKET]));
    if (!target.ok) throw new Error(`Refusing to run: ${target.reason} Nothing done.`);
  }
  let result;
  if (what === 'fetch') {
    const client = database ? new (require('pg').Client)({ connectionString: env.DATABASE_URL, options: '-c default_transaction_read_only=on' }) : null;
    if (client) await client.connect();
    let found;
    try { found = await collect([...defaultPlaces(), ...allOf(argv, '--from').map((p) => path.resolve(p))], client); } finally { if (client) await client.end(); }
    found.counts.forEach((c) => console.log(`${String(c.files).padStart(5)} files named in ${c.place}`));
    result = await fetchAll({ files: found.files, dir, listFile, dry, fetcher, ...(fetcher === get ? {} : { pauseMs: 0 }) });
    console.log(`${result.total} files: ${result.present} present, ${result.fetched} fetched${dry ? `, ${result.wouldFetch.length} would be fetched` : ''}, ${result.problems.length} problems`);
    console.log(`from Wix's own library, never fetched: ${Object.keys(PICTURES).length}, of these open: ${result.open.length}`);
    result.open.forEach((name) => console.log(`  to be replaced: ${name}`));
  } else {
    const list = readList(listFile);
    if (!Object.keys(list).length) throw new Error(`${listFile} lists no file; run fetch first.`);
    console.log(`into ${BUCKET}/${FOLDER} and the voice intros' folder, STORAGE_MODE ${env.STORAGE_MODE || 'supabase'}${env.S3_PUBLIC_BUCKET ? `, S3 bucket ${env.S3_PUBLIC_BUCKET}` : ''}`);
    result = await uploadAll({ files: [...listed(list, dir), ...intros(dir)], storage: require('../../utils/storage'), dry });
    console.log(`${result.total} files: ${result.present} there already, ${result.uploaded} ${dry ? 'would be uploaded' : 'uploaded'}, ${result.problems.length} problems`);
  }
  result.problems.sort().forEach((p) => console.error(`  ${p}`));
  return result.problems.length ? 1 : 0;
}

module.exports = { collect, fetchAll, uploadAll, listed, intros, clashes, pathOf, readList, main, BUCKET, FOLDER };

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  main().then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
