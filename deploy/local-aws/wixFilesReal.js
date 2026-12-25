#!/usr/bin/env node
/**
 * The real files of the old site through the whole way (parallel AWS story 8.3): upload twice, load with
 * the list of data/wix-files.json, then every picture, sound and video that a row names, and every other
 * file of the list, asked for at /api/images and compared with the list.
 *
 *   node deploy/local-aws/wixFilesReal.js <folder with the files>        only read; about 2 minutes
 *
 * On a Postgres and a LocalStack of its own, removed at the end, pass or fail. Nothing is fetched.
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
const run = ownRun('koott-wix-real', { plain: [55698, 55699], supabase: [55703, 55704], ports: { s3: 55700 } });
const { ports } = run;
const DATA = path.join(__dirname, '..', '..', 'data');
const docker = (args) => { const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120000 }); if (r.status !== 0) throw new Error(`docker ${args[0]}: ${r.stderr}`); return r.stdout; };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function main() {
  const folder = path.resolve(process.argv[2] || '');
  if (!process.argv[2] || !fs.existsSync(folder)) throw new Error('Name the folder with the files.');
  Object.keys(process.env).filter((k) => /^AWS_|URL$|^S3_|SUPABASE/.test(k)).forEach((k) => { delete process.env[k]; });
  let failed = 0;
  const say = (ok, what, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); };
  let server; let client;
  try {
    const db = stack.start(run.plain, { stdio: 'ignore' });
    const S3 = `${run.supabase.name}-s3`;
    onFreePorts(ports, ['s3'], () => docker(['run', '-d', '--pull', 'never', '--label', `${LABEL}=${run.supabase.name}`, '--name', S3, '--memory', '1g', '-p', `127.0.0.1:${ports.s3}:4566`,
      '-e', 'SERVICES=s3', '-e', 'DISABLE_EVENTS=1', '-e', 'SKIP_SSL_CERT_DOWNLOAD=1', S3_IMAGE]), () => spawnSync('docker', ['rm', '-f', '-v', S3], { stdio: 'ignore' }));
    for (const end = Date.now() + 90000; !(await fetch(`http://127.0.0.1:${ports.s3}/_localstack/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false));) {
      if (Date.now() > end) throw new Error('LocalStack did not start');
      await new Promise((r) => { setTimeout(r, 500); });
    }
    Object.assign(process.env, {
      NODE_ENV: 'development', KOOTT_ENV: 'local', DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
      STORAGE_URL: 'http://127.0.0.1:9', STORAGE_KEY: 'none', AUTH_URL: 'http://127.0.0.1:9', AUTH_KEY: 'none', LOG_LEVEL: 'silent', STORAGE_MODE: 's3',
      S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
      S3_ENDPOINT: `http://127.0.0.1:${ports.s3}`, S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
      AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
    });
    const s3 = require('../../utils/s3Client').createS3Client({ region: 'ap-south-1', endpoint: process.env.S3_ENDPOINT, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    for (const Bucket of ['koott-private', 'koott-public']) await s3.send('CreateBucket', { Bucket, CreateBucketConfiguration: { LocationConstraint: 'ap-south-1' } });

    // ── upload, twice ──
    const { uploadAll, listed, intros, readList } = require('../../scripts/wix-backup/import-files');
    const storage = require('../../utils/storage');
    const list = readList(path.join(DATA, 'wix-files.json'));
    const ours = Object.entries(list).filter(([, e]) => e.path);
    const files = [...listed(list, folder), ...intros(folder)];
    let at = Date.now();
    const first = await uploadAll({ files, storage });
    say(first.uploaded === files.length && !first.problems.length, `${ours.length} files and ${files.length - ours.length} voice intros uploaded in ${((Date.now() - at) / 1000).toFixed(1)} s (${(ours.reduce((n, [, e]) => n + e.bytes, 0) / 1e6).toFixed(0)} MB)`, first);
    at = Date.now();
    const second = await uploadAll({ files, storage });
    say(second.present === files.length && !second.uploaded && !second.problems.length, `a second upload has nothing to do (${((Date.now() - at) / 1000).toFixed(1)} s)`, second);

    // ── load ──
    client = new Client({ connectionString: db.DATABASE_URL });
    client.on('error', () => {});
    await client.connect();
    const { REFERENCE, splitName, addIfMissing } = require('../../scripts/live-therapists/match');
    const pages = JSON.parse(fs.readFileSync(path.join(DATA, fs.readdirSync(DATA).filter((n) => n.startsWith('live-therapists-')).sort().at(-1)), 'utf8')).therapists;
    for (const p of pages.filter((x) => !addIfMissing(x))) { const n = splitName(REFERENCE[p.slug] || p.name); await client.query('insert into public.psychologists (first_name, last_name, email) values ($1, $2, $3)', [n.first_name, n.last_name, `${p.slug}@example.invalid`]); }
    const { run: loadContent } = require('../../scripts/wix-backup/new-load');
    const go = async (...argv) => { const said = []; const code = await loadContent({ argv, env: process.env, out: (l) => said.push(l), refresh: async () => ({ status: 200 }) }); return { code, text: said.join('\n') }; };
    const report = await go('report', '--target', 'local');
    const wrote = await go('write', '--target', 'local', '--code', /write --code (\w+)/.exec(report.text)?.[1] || 'none');
    // Exit code 2: written, but no API runs here to be told of it. contentLoadFlow.js proves the telling.
    say(report.code === 0 && wrote.code === 2 && /Written\./.test(wrote.text) && /NOT FINISHED: the API was not told \(the database has no address for it\)/.test(wrote.text), 'the load with the real list and the real store is written', `${report.text}\n${wrote.text}`);

    // ── what the site asks for ──
    const app = require('express')();
    app.use('/api/images', require('../../routes/imageProxy'));
    server = http.createServer(app);
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const ask = async (where, headers = {}) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${where}`, { headers, signal: AbortSignal.timeout(30000) }); return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()), range: res.headers.get('content-range') }; };
    const byPath = new Map(ours.map(([name, e]) => [e.path, { name, ...e }]));
    const wrong = [];
    for (const [where, e] of byPath) {
      const got = await ask(where);
      if (got.status !== 200 || got.type !== e.type || sha256(got.body) !== e.sha256) wrong.push([e.name, got.status, got.type]);
    }
    const kinds = ours.reduce((all, [, e]) => ({ ...all, [e.type]: (all[e.type] || 0) + 1 }), {});
    const misnamed = ours.filter(([, e]) => e.type === 'image/webp' && /\.jpe?g$/.test(e.path)).length;
    say(!wrong.length, `all ${byPath.size} come back at /api/images as listed, byte for byte, with their real kind (${JSON.stringify(kinds)}; ${misnamed} WebP files named .jpg)`, wrong);
    const { rows } = await client.query("select to_jsonb(b)::text as r from public.blogs b union all select to_jsonb(b)::text from public.blog_authors b union all select to_jsonb(b)::text from public.blog_categories b union all select to_jsonb(b)::text from public.event_pages b union all select to_jsonb(b)::text from public.careers b union all select to_jsonb(b)::text from public.psychologists b");
    const named = new Set(rows.flatMap((r) => r.r.match(/\/api\/images\/[^\s"'<>()\\]+/g) || []));
    const missing = [];
    for (const where of named) if (!byPath.has(where) && (await ask(where)).status !== 200) missing.push(where);
    say(named.size > 300 && !missing.length, `each of the ${named.size} addresses that the loaded rows name is there`, missing);
    const voices = (await client.query("select slug, voice_intro_url as at from public.psychologists where voice_intro_url is not null order by slug")).rows;
    const mute = [];
    for (const v of voices) {
      const [all, part, end] = [await ask(v.at), await ask(v.at, { Range: 'bytes=0-1' }), await ask(v.at, { Range: 'bytes=-500' })];
      if (all.status !== 200 || !/^audio\//.test(all.type) || part.status !== 206 || part.range !== `bytes 0-1/${all.body.length}` || end.status !== 206 || !end.body.equals(all.body.subarray(-500))) mute.push([v.slug, all.status, all.type, part.status, end.status]);
    }
    say(voices.length === 14 && !mute.length, `the ${voices.length} voice intros play from there, whole and in parts`, mute);
  } finally {
    if (server) { server.close(); server.closeAllConnections(); }
    if (client) await client.end().catch(() => {});
  }
  return failed;
}

main().then((failed) => { console.log(failed ? `${failed} failed` : 'All passed'); process.exit(failed ? 1 : 0); }, (e) => { console.error(e.stack); process.exit(1); });
