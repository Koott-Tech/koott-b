#!/usr/bin/env node
/**
 * Proves files in three modes on real servers (parallel AWS story 3.1): the steps of fileScenarios.js on
 * a real Supabase storage and the table file_repairs of a real Postgres.
 *
 *   node deploy/local-aws/filesFlow.js supabase    the rows in Supabase's Postgres
 *   node deploy/local-aws/filesFlow.js plain       the rows in plain Postgres 17, as on RDS
 *
 * It starts servers of its own (ownRun.js) and removes them at the end, pass or fail; no other container is
 * touched. S3 is Amazon's own library talking to LocalStack on this Mac, never to Amazon: made-up keys,
 * and the library may not look for others. Each store stands behind a small server here that refuses,
 * hangs or cuts the line when a step asks for it.
 *
 * Not proved here: that a private bucket refuses a visitor without a signed link. LocalStack's free
 * image checks signatures and their end, but not who may open a bucket.
 *
 * Needs the images the Supabase CLI pulled, and LocalStack's. Exit 0 when all pass.
 */
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const copy = require('./supabaseCopy');
const { ownRun, onFreePorts } = require('./ownRun');
const { SCENARIOS } = require('./fileScenarios');
const migrate = require('../../scripts/migrate');
const { scramVerifier } = require('../../scripts/bootstrap-database');

const STORAGE_IMAGE = 'public.ecr.aws/supabase/storage-api:v1.90.1@sha256:b2a04ca607b6cfdeafc47f5fa8cc22fc386d40cc25e7f11bbfda65954f3ae949';
const S3_IMAGE = 'localstack/localstack:4.14.0@sha256:3ebc37595918b8accb852f8048fef2aff047d465167edd655528065b07bc364a';
// copyFlow.js starts the same servers, with a run of its own.
const run = require.main === module ? ownRun('koott-files-flow', {
  supabase: [55673, 55671], ...(process.argv[2] === 'plain' && { plain: [55674, 55675] }), ports: { storage: 55676, front: 55677, s3: 55678, s3Front: 55679 },
}) : null;
const { supabase: SUPA, plain: PLAIN, ports } = run || {};
/** Shorter waits than koott-b's, so that the many steps with a silent store take minutes, not an hour. */
const TIMES = { look: 700, grace: 700, save: 4000, remove: 2500, repair: 2500, busy: 4000, busyStep: 50, again: 20 };

const { docker } = copy;
/** A container beside the Supabase copy, with the copy's label: copy.remove() takes it away too. */
function startBeside(part, inside, args, opts, { supabase: SUPA, ports }) {
  const name = `${SUPA.name}-${part}`;
  onFreePorts(ports, [part], () => docker(['run', '-d', '--pull', 'never', '--label', `${copy.LABEL}=${SUPA.name}`, '--name', name, '--network', SUPA.name, '-p', `127.0.0.1:${ports[part]}:${inside}`, ...args], opts), () => {
    const made = docker(['ps', '-aq', '--filter', `label=${copy.LABEL}=${SUPA.name}`, '--filter', `name=^/${name}$`]).trim();
    if (made) docker(['rm', '-f', '-v', made]);
  });
}
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ── Supabase's storage, and the server in front of it ────────────────────────────────────────
async function startStorage(settings, own = run) {
  const SUPA = own.supabase;
  const db = new Client({ connectionString: settings.DATABASE_URL });
  await db.connect();
  const password = decodeURIComponent(new URL(settings.DATABASE_URL).password);
  await db.end();
  docker(['exec', '-i', '-e', 'PGPASSWORD', `${SUPA.name}-db`, 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'supabase_admin', '-d', 'postgres'],
    { env: { ...process.env, PGPASSWORD: password }, input: `alter user supabase_storage_admin with password '${scramVerifier(password)}';` });
  const env = {
    ANON_KEY: settings.ANON_TOKEN,
    SERVICE_KEY: settings.DATABASE_API_KEY,
    AUTH_JWT_SECRET: settings.PGRST_JWT_SECRET,
    DATABASE_URL: `postgresql://supabase_storage_admin:${password}@${SUPA.name}-db:5432/postgres`,
    FILE_SIZE_LIMIT: '52428800', STORAGE_BACKEND: 'file', FILE_STORAGE_BACKEND_PATH: '/mnt', TENANT_ID: 'stub',
    REGION: 'local', STORAGE_S3_REGION: 'local', GLOBAL_S3_BUCKET: 'stub', ENABLE_IMAGE_TRANSFORMATION: 'false',
  };
  startBeside('storage', 5000, ['--memory', '512m', ...Object.keys(env).flatMap((k) => ['-e', k]), STORAGE_IMAGE], { env: { ...process.env, ...env } }, own);
  const end = Date.now() + 90000;
  while (!(await fetch(`http://127.0.0.1:${own.ports.storage}/status`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false))) {
    if (Date.now() > end) throw new Error('Supabase storage did not start');
    await sleep(500);
  }
}

/** The server in front of one store. How a save looks, and what `late` does, is the store's own. */
function frontOf({ own = run, to, isSave, path: pathOf = (u) => u, refusal, keepsLate }) {
  const front = { mode: null, saves: 0 };
  front.server = http.createServer((req, res) => {
    const save = isSave(req);
    if (front.mode === 'dead') { req.socket.destroy(); return; }
    if (front.mode === 'hang' || (save && (front.mode === 'lost' || (front.mode === 'late' && !keepsLate)))) { req.resume(); return; }
    if (front.mode === 'refuse') { req.resume(); res.writeHead(403, { 'content-type': refusal[0] }).end(req.method === 'HEAD' ? '' : refusal[1]); return; }
    const noAnswer = save && front.mode === 'late';
    const { expect, ...headers } = req.headers; // answered by this server already
    const on = http.request({ host: '127.0.0.1', port: own.ports[to], method: req.method, path: pathOf(req.url), headers }, (r) => {
      if (save && r.statusCode === 200) front.saves += 1;
      if (save && front.mode === 'cut') { r.resume().on('end', () => req.socket.destroy()); return; }
      if (noAnswer) { r.resume(); return; }
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    on.on('error', () => res.destroy());
    req.pipe(on);
  });
  return front;
}
const front = frontOf({
  to: 'storage',
  path: (u) => u.replace(/^\/storage\/v1/, ''),
  isSave: (req) => ['POST', 'PUT'].includes(req.method) && /^\/storage\/v1\/object\/(?!list|sign|info|copy|move)/.test(req.url),
  refusal: ['application/json', '{"statusCode":"403","error":"Unauthorized","message":"refused by the test"}'],
});
const s3Front = frontOf({
  to: 's3',
  isSave: (req) => req.method === 'PUT',
  refusal: ['application/xml', '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>refused by the test</Message></Error>'],
  keepsLate: true,
});

// ── S3: LocalStack, and Amazon's library with nothing of this Mac's own AWS account ──────────
const S3_KEYS = { accessKeyId: 'test', secretAccessKey: 'test' }; // LocalStack checks signatures against these
const NO_ACCOUNT = { AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true' };
async function startS3(own = run) {
  startBeside('s3', 4566, ['--memory', '768m', '-e', 'SERVICES=s3', '-e', 'S3_SKIP_SIGNATURE_VALIDATION=0', '-e', 'DISABLE_EVENTS=1', '-e', 'SKIP_SSL_CERT_DOWNLOAD=1', S3_IMAGE], undefined, own);
  const end = Date.now() + 90000;
  while (!(await fetch(`http://127.0.0.1:${own.ports.s3}/_localstack/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false))) {
    if (Date.now() > end) throw new Error('LocalStack did not start');
    await sleep(500);
  }
  const s3 = require('../../utils/s3Client').createS3Client({ region: 'ap-south-1', endpoint: `http://127.0.0.1:${own.ports.s3}`, credentials: S3_KEYS });
  for (const Bucket of ['koott-private', 'koott-public']) await s3.send('CreateBucket', { Bucket, CreateBucketConfiguration: { LocationConstraint: 'ap-south-1' } });
  return s3;
}

function clear(plain) {
  copy.remove(SUPA);
  if (plain) stack.remove(PLAIN, { stdio: 'ignore' });
}

async function main(kind) {
  if (!['supabase', 'plain'].includes(kind)) throw new Error('Usage: node deploy/local-aws/filesFlow.js supabase | plain');
  const plain = kind === 'plain';
  const only = process.argv[3] && new RegExp(process.argv[3]);
  Object.keys(process.env).filter((k) => k.startsWith('AWS_')).forEach((k) => { delete process.env[k]; });
  Object.assign(process.env, NO_ACCOUNT);
  clear(plain);
  let failed = 0;
  const say = (ok, what, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${detail}`}`); };
  try {
    const supa = await copy.start(SUPA);
    await startStorage(supa);
    const s3Direct = await startS3();
    await new Promise((r) => { front.server.listen(ports.front, '127.0.0.1', r); });
    await new Promise((r) => { s3Front.server.listen(ports.s3Front, '127.0.0.1', r); });
    if (!plain && (await migrate.run({ argv: [], connectionString: supa.DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
    const own = plain ? stack.start(PLAIN) : supa;

    const settings = {
      NODE_ENV: 'development', KOOTT_ENV: 'local', DATABASE_API_URL: own.DATABASE_API_URL, DATABASE_API_KEY: own.DATABASE_API_KEY,
      STORAGE_URL: `http://127.0.0.1:${ports.front}`, STORAGE_KEY: supa.DATABASE_API_KEY, AUTH_URL: 'http://127.0.0.1:9', AUTH_KEY: 'none', LOG_LEVEL: 'silent',
      STORAGE_MODE: 'both', S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
      S3_ENDPOINT: `http://127.0.0.1:${ports.s3Front}`, S3_ACCESS_KEY_ID: S3_KEYS.accessKeyId, S3_SECRET_ACCESS_KEY: S3_KEYS.secretAccessKey,
    };
    ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'DATABASE_URL'].forEach((k) => { delete process.env[k]; });
    Object.assign(process.env, settings);

    const storage = require('../../utils/storage');
    const rows = require('../../utils/fileRepairs');
    const { createS3Client } = require('../../utils/s3Client');
    const { createS3Files } = require('../../utils/s3Files');
    const { createFilesInBoth } = require('../../utils/filesInBoth');
    const { supabaseAdmin } = require('../../config/supabase');
    const direct = storage.withClient(require('@supabase/supabase-js').createClient(`http://127.0.0.1:${ports.front}`, supa.DATABASE_API_KEY, {
      global: { fetch: (url, o) => fetch(String(url).replace(`:${ports.front}/storage/v1`, `:${ports.storage}`), o) },
    }));
    for (const b of storage.OLD_SYSTEM_BUCKETS.concat('therapist-voice', 'task-files', 'staff-documents')) {
      const made = await direct.ensureBucket(b, { ...storage.limitsOf(b), public: !storage.isPrivateBucket(b) });
      if (made.error) throw made.error;
    }
    const owner = new Client({ connectionString: own.DATABASE_URL });
    await owner.connect();
    await sleep(1500); // PostgREST reads the new tables

    const s3 = createS3Files({ s3: createS3Client({ region: settings.S3_REGION, endpoint: settings.S3_ENDPOINT, credentials: S3_KEYS }), privateBucket: settings.S3_PRIVATE_BUCKET, publicBucket: settings.S3_PUBLIC_BUCKET, mediaUrl: settings.MEDIA_URL, isPrivate: storage.isPrivateBucket, limitsOf: storage.limitsOf, maxLinkSeconds: 300 });
    const supabase = storage.withClient(supabaseAdmin);
    const at = (folder, key) => ({ Bucket: storage.isPrivateBucket(folder) ? settings.S3_PRIVATE_BUCKET : settings.S3_PUBLIC_BUCKET, Key: `${folder}/${key}` });
    let dropped = null;
    const theRows = Object.fromEntries(Object.entries(rows).map(([name, fn]) => [name, typeof fn !== 'function' ? fn : async (...a) => { if (dropped === name) throw new Error('fetch failed'); return fn(...a); }]));
    const on = {
      files: (mode) => ({ supabase, s3 }[mode] || createFilesInBoth({ s3, supabase, rows: theRows, mirrored: (b) => storage.OLD_SYSTEM_BUCKETS.includes(b), mayCreate: () => true, log: () => ({ warn: () => {} }), times: TIMES })),
      isPrivate: storage.isPrivateBucket,
      fault: (store, how) => { (store === 's3' ? s3Front : front).mode = how; },
      stored: async (store, folder, key) => {
        if (store === 's3') {
          try {
            const f = await s3Direct.send('GetObject', at(folder, key));
            return { text: await f.Body.transformToString(), type: f.ContentType };
          } catch (err) { if (err.name === 'NoSuchKey') return null; throw err; }
        }
        const { data, error } = await direct.download(folder, key);
        if (!error) return { text: Buffer.from(await data.arrayBuffer()).toString(), type: data.type };
        if (!/not found|invalid key|not a valid url/i.test(error.message)) throw error; // a name it cannot hold is not there
        return null;
      },
      place: async (store, folder, key, text, type) => {
        if (store === 's3') { await (text === null ? s3Direct.send('DeleteObject', at(folder, key)) : s3Direct.send('PutObject', { ...at(folder, key), Body: Buffer.from(text), ContentType: type })); return; }
        const { error } = text === null ? await direct.remove(folder, [key]) : await direct.put(folder, key, Buffer.from(text), { contentType: type, upsert: true });
        if (error) throw error;
      },
      rows: theRows,
      list: async () => (await owner.query('select * from public.file_repairs')).rows,
      skip: (seconds) => owner.query(`update public.file_repairs set held_until = held_until - $1 * interval '1 second', next_try_at = next_try_at - $1 * interval '1 second',
        s3_late_until = s3_late_until - $1 * interval '1 second', supabase_late_until = supabase_late_until - $1 * interval '1 second'`, [seconds]),
      dropRows: (name) => { dropped = name; },
      id: () => crypto.randomUUID(),
      visit: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
      extra: 3000,
    };

    for (const { name, run } of SCENARIOS.filter((s) => !only || only.test(s.name))) {
      const from = Date.now();
      try {
        await Promise.race([run(on), sleep(120000).then(() => { throw new Error('took more than two minutes'); })]);
        say(true, `${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`);
      } catch (err) {
        say(false, name, String(err.stack || err).split('\n').slice(0, 14).join('\n     '));
      }
      // The next step starts clean, whatever this one left.
      ['s3', 'supabase'].forEach((s) => on.fault(s, null));
      on.dropRows(null);
      await owner.query('delete from public.file_repairs');
    }
    if (only) return failed;

    // koott-b's own waits, through utils/storage.js as callers use it.
    for (const store of ['s3', 'supabase']) {
      const key = `2027/${crypto.randomUUID()}.png`;
      const save = (k) => storage.put('manual-bookings', k, Buffer.from('x'), { contentType: 'image/png' });
      let from = Date.now();
      await save(`2027/${crypto.randomUUID()}.png`);
      const usual = Date.now() - from;
      on.fault(store, 'hang');
      from = Date.now();
      const { error } = await save(key);
      const took = Date.now() - from;
      on.fault(store, null);
      const row = (await on.list()).find((r) => r.key === key);
      say(!error && row && took - usual < 5000, `${store} hangs, koott-b's own waits: saved after ${took} ms (${usual} ms when both answer), and written down`, `${error && error.message}`);
    }
    await on.skip(4000);
    await storage.inBoth().repairDue(20000);
    say((await on.list()).length === 0, 'and repaired');

    // A signed link of S3: opens the file, and only with its own signature and until its end.
    const linked = `2027/${crypto.randomUUID()}.png`;
    await s3.put('manual-bookings', linked, Buffer.from('x'), { contentType: 'image/png' });
    const { url: short } = await s3.signedUrl('manual-bookings', linked, 2);
    const open = await on.visit(short);
    const changed = await on.visit(short.replace(/(X-Amz-Signature=)(.)/, (_, a, c) => a + (c === '0' ? '1' : '0')));
    const elsewhere = await on.visit(short.replace(linked, linked.replace('.png', '.pdf')));
    await sleep(3500);
    const late = await on.visit(short);
    say(open.status === 200 && open.headers.get('cache-control') === 'private, no-store' && [changed, elsewhere, late].every((r) => r.status === 403),
      'a link of S3 opens its own file, may not be kept, and is refused when changed or over', [open, changed, elsewhere, late].map((r) => r.status).join(', '));

    // A koott-b that is killed after the first store has the file: its S3 never gets it.
    const key = `2027/${crypto.randomUUID()}.png`;
    const before = front.saves;
    on.fault('s3', 'lost');
    const child = spawn(process.execPath, ['-e', `
      require('./utils/storage').put('manual-bookings', ${JSON.stringify(key)}, Buffer.from('cut off'), { contentType: 'image/png' });
    `], { cwd: path.join(__dirname, '..', '..'), env: { PATH: process.env.PATH, ...NO_ACCOUNT, ...settings }, stdio: 'ignore' });
    run.atEnd(() => child.kill('SIGKILL'));
    for (let i = 0; i < 400 && front.saves === before; i += 1) await sleep(10);
    child.kill('SIGKILL');
    await new Promise((r) => { child.on('exit', r); if (child.exitCode !== null || child.signalCode) r(); });
    on.fault('s3', null);
    const left = (await on.list()).find((r) => r.key === key);
    say(left && left.s3 === 'waiting' && left.supabase === 'waiting' && (await on.stored('supabase', 'manual-bookings', key)) && !(await on.stored('s3', 'manual-bookings', key)),
      'koott-b killed between the two stores: one store has the file, and its row is there', JSON.stringify(left));
    await on.skip(4000);
    await storage.inBoth().repairDue(20000);
    say((await on.stored('s3', 'manual-bookings', key))?.text === 'cut off' && (await on.list()).length === 0, 'and the repair copies it');

    // The table is koott-b's alone.
    for (const role of ['anon', 'authenticated']) {
      const token = role === 'anon' ? own.ANON_TOKEN : stack.roleToken(role, own.PGRST_JWT_SECRET);
      const ask = (target, o) => fetch(`${own.DATABASE_API_URL}/${target}`, { ...o, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000) });
      const answers = [await ask('file_repairs'), await ask('rpc/file_repair_claim', { method: 'POST', body: '{"p_hold_seconds":1}' }), await ask('rpc/file_change_begin', { method: 'POST', body: '{"p_bucket":"a","p_key":"b","p_change":{"action":"save"},"p_hold_seconds":1}' })].map((r) => r.status);
      say(answers.every((s) => s === 401 || s === 403), `${role} can neither read the rows nor call the functions (${answers.join(', ')})`, answers.join(', '));
    }
    await owner.end();
    return failed;
  } finally {
    [front, s3Front].forEach((f) => { f.server.close(); f.server.closeAllConnections(); });
    clear(plain);
  }
}

module.exports = { startStorage, startS3, frontOf, S3_KEYS, NO_ACCOUNT };

if (require.main === module) main(process.argv[2]).then((failed) => {
  console.log(failed ? `${failed} failed` : 'All passed');
  process.exit(failed ? 1 : 0);
}, (err) => { console.error(err.stack || err.message); process.exit(1); });
