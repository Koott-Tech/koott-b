#!/usr/bin/env node
/**
 * Proves the import of the Wix files (parallel AWS story 8.3, criterion 1) on a real Postgres and a real
 * S3 server: the addresses from the backups, from --from places and from the database's rows; every file
 * once in the folder and in the bucket; a second run that asks for nothing and changes nothing.
 *
 *   node deploy/local-aws/wixFilesFlow.js [--from <file or folder>]… [--pictures <folder>]
 *
 * Wix is a stand-in on this machine. It gives the real pictures of --pictures (the backup's images folder,
 * the largest copy of each) and a made-up picture for the other names. Nothing is asked of Wix itself.
 * It starts a Postgres and a LocalStack of its own and removes them at the end, pass or fail.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { LABEL } = require('./supabaseCopy');
const { ownRun, onFreePorts } = require('./ownRun');

const S3_IMAGE = 'localstack/localstack:4.14.0@sha256:3ebc37595918b8accb852f8048fef2aff047d465167edd655528065b07bc364a';
// The S3 server carries the label of a Supabase copy that is never started: the run's end takes it away too.
const run = ownRun('koott-wix-files', { plain: [55691, 55692], supabase: [55701, 55702], ports: { s3: 55693 } });
const { ports } = run;
const docker = (args) => { const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120000 }); if (r.status !== 0) throw new Error(`docker ${args[0]}: ${r.stderr}`); return r.stdout; };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const all = (name) => process.argv.flatMap((a, i) => (a === name ? [process.argv[i + 1]] : []));

/** A picture of a size of its own per name. */
function madeUp(name) {
  const n = crypto.createHash('md5').update(name).digest();
  const b = Buffer.alloc(45);
  b.write('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 0, 'latin1');
  b.writeUInt32BE(100 + n[0], 16); b.writeUInt32BE(100 + n[1], 20);
  n.copy(b, 24, 0, 13);
  b.write('IEND', 37, 'latin1');
  return b;
}

async function main() {
  Object.keys(process.env).filter((k) => /^AWS_|URL$|^S3_|SUPABASE/.test(k)).forEach((k) => { delete process.env[k]; });
  let failed = 0;
  const say = (ok, what, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${detail}`}`); };
  const work = path.join(run.folder, 'files');
  fs.mkdirSync(work);
  let wix;
  try {
    const db = stack.start(run.plain, { stdio: 'ignore' });
    const S3 = `${run.supabase.name}-s3`;
    onFreePorts(ports, ['s3'], () => docker(['run', '-d', '--pull', 'never', '--label', `${LABEL}=${run.supabase.name}`, '--name', S3, '--memory', '768m', '-p', `127.0.0.1:${ports.s3}:4566`,
      '-e', 'SERVICES=s3', '-e', 'DISABLE_EVENTS=1', '-e', 'SKIP_SSL_CERT_DOWNLOAD=1', S3_IMAGE]), () => spawnSync('docker', ['rm', '-f', '-v', S3], { stdio: 'ignore' }));
    for (const end = Date.now() + 90000; !(await fetch(`http://127.0.0.1:${ports.s3}/_localstack/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false));) {
      if (Date.now() > end) throw new Error('LocalStack did not start');
      await new Promise((r) => { setTimeout(r, 500); });
    }
    const settings = {
      NODE_ENV: 'development', KOOTT_ENV: 'local', DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
      STORAGE_URL: 'http://127.0.0.1:9', STORAGE_KEY: 'none', AUTH_URL: 'http://127.0.0.1:9', AUTH_KEY: 'none', LOG_LEVEL: 'silent', STORAGE_MODE: 's3',
      S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
      S3_ENDPOINT: `http://127.0.0.1:${ports.s3}`, S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
      AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
    };
    Object.assign(process.env, settings);
    const s3 = require('../../utils/s3Client').createS3Client({ region: 'ap-south-1', endpoint: settings.S3_ENDPOINT, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    for (const Bucket of ['koott-private', 'koott-public']) await s3.send('CreateBucket', { Bucket, CreateBucketConfiguration: { LocationConstraint: 'ap-south-1' } });

    // Rows that name files nobody else names: in a text, a list and a JSON column.
    const client = new Client({ connectionString: db.DATABASE_URL });
    await client.connect();
    await client.query(`insert into public.psychologists (email, first_name, last_name, cover_image_url) values ('made-up@example.invalid', 'Made', 'Up', 'https://static.wixstatic.com/media/row_1~mv2.png/v1/fill/w_10/x.png')`);
    await client.query(`insert into public.event_pages (slug, title, content) values ('made-up', 'Made up', '{"image":"wix:image://v1/row_2~mv2.png/x.png#originWidth=1"}')`);
    await client.query(`insert into public.blogs (slug, title, content, tags) values ('made-up', 'Made up', '<img src="https://static.wixstatic.com/media/row_3%7Emv2.png">', '["https://static.wixstatic.com/media/row_4~mv2.png"]')`);
    const rowsOf = async () => sha256(Buffer.from(JSON.stringify((await client.query('select to_jsonb(p) from public.psychologists p union all select to_jsonb(e) from public.event_pages e union all select to_jsonb(b) from public.blogs b')).rows)));
    const rowsBefore = await rowsOf();

    const [pictures] = all('--pictures');
    const real = new Map();
    if (pictures) {
      fs.readdirSync(pictures).forEach((f) => {
        const at = path.join(pictures, f);
        const name = f.replace(/(-w\d+)?(\.\w+)$/, '$2');
        const size = fs.statSync(at).size;
        if (!(real.get(name)?.size > size)) real.set(name, { at, size });
      });
    }
    let asked = 0; let gave = 0; const library = [];
    const gone = new Set();
    wix = http.createServer((req, res) => {
      asked += 1;
      const name = decodeURIComponent(req.url.split('/').pop());
      if (/^11062b_/.test(name)) library.push(name);
      if (gone.has(name)) { res.writeHead(404).end(); return; }
      const own = real.get(name.replace(/[^\w.-]/g, '-'));
      if (own) gave += 1;
      if (name.endsWith('.mp3')) { res.end(`ID3\x04 made-up sound of ${name}`); return; }
      res.end(own ? fs.readFileSync(own.at) : madeUp(name));
    });
    await new Promise((r) => { wix.listen(0, '127.0.0.1', r); });
    const fetcher = async (address) => {
      const res = await fetch(`http://127.0.0.1:${wix.address().port}${new URL(address).pathname}`, { signal: AbortSignal.timeout(20000) });
      return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
    };

    const { main: importFiles, readList } = require('../../scripts/wix-backup/import-files');
    const place = ['--dir', path.join(work, 'files'), '--list', path.join(work, 'list.json')];
    const fetchArgs = ['fetch', '--database', '--target', 'local', ...all('--from').flatMap((p) => ['--from', p]), ...place];
    const times = async (what) => { const at = Date.now(); const code = await what(); return { code, ms: Date.now() - at }; };

    gone.add('row_3~mv2.png');
    const partly = await times(() => importFiles(fetchArgs, process.env, fetcher));
    say(partly.code === 1 && !readList(place[3])['row_3~mv2.png'] && readList(place[3])['row_1~mv2.png'], 'a file that Wix does not have ends the run with an error, and the others are kept', JSON.stringify(partly));
    gone.clear();
    asked = 0;
    const rest = await times(() => importFiles(fetchArgs, process.env, fetcher));
    const list = readList(place[3]);
    say(rest.code === 0 && asked === 1, 'the next run fetches only that one', `${JSON.stringify(rest)}, ${asked} requests`);
    const names = Object.keys(list).filter((n) => list[n].path);
    const { PICTURES } = require('../../scripts/wix-backup/library');
    const theirs = Object.entries(PICTURES);
    say(theirs.length === 11 && theirs.every(([n, { by }]) => list[n].path && JSON.stringify(list[n]) === JSON.stringify(list[by])) && !library.length, 'the 11 pictures of Wix\'s own library are listed as our replacements, and none was asked for', [theirs, library].join());
    say(['row_1~mv2.png', 'row_2~mv2.png', 'row_3~mv2.png', 'row_4~mv2.png'].every((n) => names.includes(n)), 'files named only in a text, a list or a JSON column of the database are found');
    say(names.every((n) => { const b = fs.readFileSync(path.join(place[1], list[n].path.split('/').pop())); return b.length === list[n].bytes && sha256(b) === list[n].sha256 && (list[n].width > 0 || list[n].type === 'audio/mpeg'); }),
      `${names.length} files in the folder, each as listed, each picture with its size (${gave} real pictures)`);
    const text = fs.readFileSync(place[3], 'utf8');
    asked = 0;
    const again = await times(() => importFiles(fetchArgs, process.env, fetcher));
    say(again.code === 0 && asked === 0 && fs.readFileSync(place[3], 'utf8') === text, 'one more run asks for nothing and leaves the list as it is', `${asked} requests`);
    say(await rowsOf() === rowsBefore, 'and no row was changed');

        // The three voice intros nobody has yet: made-up sound under their names, for this run only.
    const voices = names.filter((n) => n.endsWith('.mp3'));
    say(voices.length === 3, 'the three voice intros that are missing here are among the files to fetch', voices.join(', '));
    const stored = new Set(names.map((n) => list[n].path)).size; // a replacement is listed under two names
    const up = await times(() => importFiles(['upload', '--target', 'local', ...place]));
    const objects = async () => { let token; const out = []; do { const r = await s3.send('ListObjectsV2', { Bucket: 'koott-public', Prefix: 'static-files/site/', ContinuationToken: token }); out.push(...(r.Contents || [])); token = r.NextContinuationToken; } while (token); return out; };
    const saved = await objects();
    say(up.code === 0 && saved.length === stored, `all ${stored} are in the public bucket (${(saved.reduce((n, o) => n + o.Size, 0) / 1e6).toFixed(1)} MB in ${up.ms} ms)`, `${saved.length} there, exit ${up.code}`);
    const twice = await times(() => importFiles(['upload', '--target', 'local', ...place]));
    say(twice.code === 0 && JSON.stringify(await objects()) === JSON.stringify(saved), `a second upload changes nothing (${twice.ms} ms)`);
    const spoken = await s3.send('ListObjectsV2', { Bucket: 'koott-public', Prefix: 'therapist-voice/live/' });
    say(spoken.Contents?.length === 14, 'the 14 voice intros are in their folder, under their therapists\' names', JSON.stringify(spoken.Contents?.map((o) => o.Key)));
    const storage = require('../../utils/storage');
    const one = await storage.look('static-files', 'site/row_2-mv2.png');
    say(one.data?.type === 'image/png' && one.data.size === 45, 'and one is read back with its kind and size', JSON.stringify(one));
    const nothing = await new Promise((resolve) => { importFiles(['upload', '--target', 'production', '--approve', 'LOAD-NEW-PRODUCTION', ...place]).then(() => resolve('it ran'), (e) => resolve(e.message)); });
    say(/^Refusing to run/.test(nothing), 'the approval word does not make this machine production', nothing);
    await client.end();
  } finally {
    if (wix) { wix.close(); wix.closeAllConnections(); }
  }
  return failed;
}

main().then((failed) => { console.log(failed ? `${failed} failed` : 'All passed'); process.exit(failed ? 1 : 0); }, (e) => { console.error(e.stack); process.exit(1); });
