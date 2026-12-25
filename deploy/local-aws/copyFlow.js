#!/usr/bin/env node
/**
 * Proves the file copy on real servers (parallel AWS story 3.2): scripts/file-copy/run.js as its own
 * process, with about 1,600 made-up files (madeUpFiles.js), a real Supabase storage and Postgres, and
 * LocalStack for S3.
 *
 *   node deploy/local-aws/copyFlow.js           everything but the next
 *   node deploy/local-aws/copyFlow.js silent s3 | supabase | database    that one stops answering in the middle: the
 *                                               run ends by itself, says so and is not clean
 *
 * Servers of its own (ownRun.js), removed at the end, pass or fail. No call leaves this Mac: see filesFlow.js.
 * Its papers go to S3's private bucket there, as on AWS. Times are of this Mac, not of Mumbai. Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const copy = require('./supabaseCopy');
const { ownRun } = require('./ownRun');
const { startStorage, startS3, frontOf, S3_KEYS, NO_ACCOUNT } = require('./filesFlow');
const { madeUpFiles, SPREAD, REFUSED_NAMES } = require('./madeUpFiles');
const migrate = require('../../scripts/migrate');

const run = ownRun('koott-file-copy', { supabase: [55781, 55782], ports: { storage: 55783, front: 55784, s3: 55785, s3Front: 55786 } });
const { ports } = run;
const REPO = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

let beforeListV2 = false; // the real server's own answer to a call it does not know
const front = frontOf({
  own: run, to: 'storage', path: (u) => u.replace(/^\/storage\/v1/, '').replace('/list-v2/', beforeListV2 ? '/list-v0/' : '/list-v2/'), isSave: (req) => ['POST', 'PUT'].includes(req.method) && /^\/storage\/v1\/object\/(?!list|sign|info)/.test(req.url),
  refusal: ['application/json', '{"statusCode":"403","error":"Unauthorized","message":"refused by the test"}'],
});
const s3Front = frontOf({ own: run, to: 's3', isSave: (req) => req.method === 'PUT', refusal: ['application/xml', '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>refused by the test</Message></Error>'] });
/** Everything the command asks of the two stores, by kind: nothing may be a delete. */
const asked = { deletes: 0, supabase: 0, s3: 0 };
[[front, 'supabase'], [s3Front, 's3']].forEach(([f, s]) => f.server.prependListener('request', (req) => { asked[s] += 1; if (req.method === 'DELETE' || /[?&]delete/.test(req.url)) asked.deletes += 1; }));

async function main() {
  Object.keys(process.env).filter((k) => k.startsWith('AWS_')).forEach((k) => { delete process.env[k]; });
  Object.assign(process.env, NO_ACCOUNT);
  const REPORTS = 'file-copy-reports/proof';
  let failed = 0;
  const say = (ok, what, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); };
  try {
    const supa = await copy.start(run.supabase);
    await startStorage(supa, run);
    const s3 = await startS3(run);
    await new Promise((r) => { front.server.listen(ports.front, '127.0.0.1', r); });
    await new Promise((r) => { s3Front.server.listen(ports.s3Front, '127.0.0.1', r); });
    if ((await migrate.run({ argv: [], connectionString: supa.DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
    const settings = {
      NODE_ENV: 'development', KOOTT_ENV: 'local', DATABASE_URL: supa.DATABASE_URL, DATABASE_API_URL: supa.DATABASE_API_URL, DATABASE_API_KEY: supa.DATABASE_API_KEY,
      STORAGE_URL: `http://127.0.0.1:${ports.front}`, STORAGE_KEY: supa.DATABASE_API_KEY, AUTH_URL: 'http://127.0.0.1:9', AUTH_KEY: 'none', LOG_LEVEL: 'silent',
      STORAGE_MODE: 'both', S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
      S3_ENDPOINT: `http://127.0.0.1:${ports.s3Front}`, S3_ACCESS_KEY_ID: S3_KEYS.accessKeyId, S3_SECRET_ACCESS_KEY: S3_KEYS.secretAccessKey,
      // Empty, so that a .env beside the command adds nothing of its own.
      SUPABASE_URL: '', NEXT_PUBLIC_SUPABASE_URL: '', SUPABASE_ANON_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '',
    };
    const owner = new Client({ connectionString: supa.DATABASE_URL });
    owner.on('error', () => {});
    await owner.connect();

    const storage = require('../../utils/storage');
    const { createClient } = require('@supabase/supabase-js');
    const direct = createClient(`http://127.0.0.1:${ports.front}`, supa.DATABASE_API_KEY, { global: { fetch: (url, o) => fetch(String(url).replace(`:${ports.front}/storage/v1`, `:${ports.storage}`), o) } }).storage;
    for (const b of storage.OLD_SYSTEM_BUCKETS) { const { error } = await direct.createBucket(b, { public: !storage.isPrivateBucket(b) }); if (error) throw error; }
    const save = async (f) => { const { error } = await direct.from(f.folder).upload(f.name, f.body(), { contentType: f.type, upsert: true }); if (error) throw new Error(`${f.name}: ${error.message}`); };
    const saveAll = async (list) => { const left = [...list]; await Promise.all(Array.from({ length: 12 }, async () => { while (left.length) await save(left.pop()); })); };
    const at = (folder, name) => ({ Bucket: storage.isPrivateBucket(folder) ? 'koott-private' : 'koott-public', Key: `${folder}/${name}` });
    const putS3 = (folder, name, text, ContentType, Metadata) => s3.send('PutObject', { ...at(folder, name), Body: Buffer.from(text), ContentType, Metadata });
    const small = (folder, name, text, type = 'image/png') => ({ folder, name, type, size: Buffer.byteLength(text), body: () => Buffer.from(text) });

    const paper = async (Key) => JSON.parse(Buffer.from(await (await s3.send('GetObject', { Bucket: 'koott-private', Key })).Body.transformToByteArray()).toString());
    const papers = async (Bucket) => ((await s3.send('ListObjectsV2', { Bucket, Prefix: 'file-copy-reports/' })).Contents || []).map((o) => o.Key);
    let begun = 0;
    /** The command as its own process → { code, text, report, seconds, child }. */
    const start = (args, { reports = `s3:${REPORTS}`, ...more } = {}) => {
      const from = Date.now();
      const child = spawn(process.execPath, ['scripts/file-copy/run.js', ...args, '--reports', reports], { cwd: REPO, env: { PATH: process.env.PATH, ...NO_ACCOUNT, ...settings, ...more } });
      run.atEnd(() => child.kill('SIGKILL'));
      let text = '';
      [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { text += d; }));
      const done = new Promise((r) => { child.on('exit', async (code, signal) => {
        const named = /Report with names: s3:(\S+) in the private bucket$/m.exec(text);
        if (named || signal) begun += 1; // it left a report
        r({ code, signal, text, seconds: (Date.now() - from) / 1000, report: named ? await paper(named[1]).catch(() => null) : null });
      }); });
      return { child, done };
    };
    const FORTH = ['--from', 'supabase', '--to', 's3', '--expect', 'blog-images=0,counselling-images=0'];
    const BACK = ['--from', 's3', '--to', 'supabase', '--expect', 'blog-images=0,counselling-images=0'];
    const go = (action, way, more) => start([action, ...way], more).done;
    const show = (r) => console.log(r.text.trimEnd().split('\n').map((l) => `       ${l}`).join('\n'));
    const tail = (r) => r.text.split('\n').slice(-14).join('\n     ');
    const named = (r) => Object.fromEntries(Object.entries(r.report?.differences || {}).filter(([, l]) => l.length).map(([h, l]) => [h, l.map((d) => d.name).sort()]));
    const stage = async (word) => {
      await owner.query('create schema if not exists production_upgrade; create table if not exists production_upgrade.switch_stage (stage text not null, since timestamptz not null default clock_timestamp())');
      await owner.query('insert into production_upgrade.switch_stage (stage) values ($1)', [word]);
    };

    if (process.argv[2] === 'silent') {
      const few = madeUpFiles({ share: 0.05, large: 0 });
      await saveAll(few);
      const cases = {
        s3: ['S3', () => { s3Front.mode = 'hang'; }, () => { s3Front.mode = null; }],
        supabase: ['Supabase’s storage', () => { front.mode = 'hang'; }, () => { front.mode = null; }],
        database: ['the database', () => copy.docker(['pause', `${run.supabase.name}-db`]), () => copy.docker(['unpause', `${run.supabase.name}-db`])],
      };
      if (!cases[process.argv[3]]) throw new Error('Usage: node deploy/local-aws/copyFlow.js silent s3 | supabase | database');
      const [what, begin, end] = cases[process.argv[3]];
      const one = start(['copy', ...FORTH]);
      for (let i = 0, from = s3Front.saves; i < 3000 && s3Front.saves < from + 10; i += 1) await sleep(10);
      begin();
      const res = await Promise.race([one.done, sleep(480000).then(() => null)]);
      if (!res) one.child.kill('SIGKILL');
      end();
      say(res && res.code === 2 && !/^CLEAN/m.test(res.text), `${what} goes silent in the middle: the run ended by itself after ${res?.seconds.toFixed(0)} s (exit ${res?.code}), with ${(res?.text.match(/still at work/g) || []).length} signs of life`, res ? tail(res) : 'still waiting after 8 minutes');
      show(res || { text: '' });
      await owner.end().catch(() => {});
      return failed;
    }

    // ── The files, and rows that point to some of them ─────────────────────────────────────────
    const files = madeUpFiles();
    await saveAll(files);
    const bytes = files.reduce((n, f) => n + f.size, 0);
    say(files.length > 1600, `${files.length} made-up files, ${(bytes / 1024 / 1024).toFixed(0)} MB: ${Object.keys(SPREAD).map((f) => `${f} ${files.filter((x) => x.folder === f).length}`).join(', ')}`);
    const uuid = (n) => `0e2e3200-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const pick = files.filter((f) => f.folder === 'manual-bookings');
    await owner.query("set session_replication_role = replica"); // the rows stand alone here, without their parents
    await owner.query('insert into public.blog_authors (id, slug, name, avatar_url) values ($1, $2, $3, $4), ($5, $6, $7, $8)',
      [uuid(1), 'a', 'A', `/api/images/manual-bookings/${encodeURIComponent(pick[1].name)}`, uuid(2), 'b', 'B', `https://x.supabase.co/storage/v1/object/public/session-attachments/twice.png`]);
    const lost = `/api/files/manual-bookings/${uuid(9)}.png`;

    // ── Two at once, stopped, killed ───────────────────────────────────────────────────────────
    const untilSaves = async (n) => { const from = s3Front.saves; for (let i = 0; i < 6000 && s3Front.saves < from + n; i += 1) await sleep(10); };
    const one = start(['copy', ...FORTH]);
    await untilSaves(20);
    const two = await go('copy', FORTH);
    say(two.code === 3 && /another file copy/.test(two.text), 'a second copy beside the first is refused (exit 3)', tail(two));
    one.child.kill('SIGTERM');
    const cut = await one.done;
    const part = cut.report?.copy.copied;
    say(cut.code === 4 && part > 0 && part < files.length, `asked to stop: exit 4 after ${part} files`, tail(cut));
    const killed = start(['copy', ...FORTH]);
    let left;
    for (let i = 0; i < 80 && !(left?.unfinished && left.copy?.copied); i += 1) {
      await sleep(500);
      const last = (await papers('koott-private')).filter((k) => /report-/.test(k)).sort().at(-1);
      if (last) left = await paper(last);
    }
    killed.child.kill('SIGKILL');
    const dead = await killed.done;
    say(dead.signal === 'SIGKILL' && left?.unfinished && left.copy?.copied > 0, `killed: its report in S3 says what it had found so far (${left?.copy?.copied} copied, ${left?.copy?.left.length} not yet)`, `${dead.signal} ${tail(dead)}`);
    const held = (await owner.query('select count(*)::int as n from public.file_repairs')).rows[0].n;
    // Two and a half minutes go by: a killed copy holds its files for three, and the next one waits for the rest.
    await owner.query("update public.file_repairs set held_until = held_until - interval '150 seconds', next_try_at = next_try_at - interval '150 seconds', s3_late_until = s3_late_until - interval '150 seconds', supabase_late_until = supabase_late_until - interval '150 seconds'");
    say(held <= 8, `killed in the middle: ${held} files were under way`);

    // ── The whole copy, and again ──────────────────────────────────────────────────────────────
    const whole = await go('copy', FORTH);
    show(whole);
    say(whole.code === 0 && whole.report.equal === files.length && whole.report.rows.fine === 2, `the next run finishes and is clean: ${whole.report?.copy.copied} copied, ${whole.report?.copy.same} there already`, tail(whole));
    let wrong = 0;
    for (const f of files) {
      const got = await s3.send('GetObject', at(f.folder, f.name));
      if (sha(Buffer.from(await got.Body.transformToByteArray())) !== sha(f.body()) || got.ContentType !== f.type) wrong += 1;
    }
    say(wrong === 0, 'read past the command: every file in S3 has its bytes and its type', `${wrong} differ`);
    const again = await go('copy', FORTH);
    say(again.code === 0 && again.report.copy.copied === 0 && again.report.copy.same === files.length, `a second run copies nothing: ${again.report?.seconds.toFixed(1)} s, at most ${(again.report?.memory / 1048576).toFixed(0)} MB of memory`, tail(again));
    const names = files.map((f) => f.name).filter((n) => n.length > 8);
    say(![cut, whole, again].some((r) => names.some((n) => r.text.includes(n))), 'no file name on the screen');

    const fresh = Array.from({ length: 20 }, (_, i) => small('manual-bookings', `2027/new-${i}.png`, `new ${i}`));
    await saveAll(fresh);
    const few = await go('copy', FORTH);
    say(few.code === 0 && few.report.copy.copied === 20 && few.seconds < 180, `20 new files, with the check of all: ${few.seconds.toFixed(1)} s`, tail(few));

    // From nothing, for the time and the memory.
    for (const f of [...files, ...fresh]) await s3.send('DeleteObject', at(f.folder, f.name));
    Object.assign(asked, { supabase: 0, s3: 0 });
    const all = await go('copy', FORTH);
    console.log(`     calls for that: ${asked.supabase} to Supabase's storage, ${asked.s3} to S3`);
    say(all.code === 0 && all.report.memory < 1024 ** 3, `all ${files.length + 20} from nothing, with the check: ${all.report?.seconds.toFixed(1)} s, at most ${(all.report?.memory / 1048576).toFixed(0)} MB of memory`, tail(all));

    // ── Six things wrong ───────────────────────────────────────────────────────────────────────
    const six = ['six-gone.png', 'six-damaged.png', 'six-type.png', 'six-changed.png'].map((n) => small('manual-bookings', n, `content of ${n}`));
    await saveAll(six);
    say((await go('copy', FORTH)).code === 0, 'four more files copied');
    await s3.send('DeleteObject', at('manual-bookings', 'six-gone.png'));
    await putS3('manual-bookings', 'six-damaged.png', 'cOntent of six-damaged.png', 'image/png');
    await putS3('manual-bookings', 'six-type.png', 'content of six-type.png', 'text/html');
    await putS3('session-attachments', 'six-extra.pdf', 'x', 'application/pdf');
    await sleep(1100);
    await save(small('manual-bookings', 'six-changed.png', 'another content'));
    await save(small('static', 'six-new.png', 'new'));
    const wrongSix = await go('check', FORTH);
    show(wrongSix);
    say(wrongSix.code === 1 && wrongSix.report.faults.length === 0 && JSON.stringify(named(wrongSix)) === JSON.stringify({ missing: ['six-gone.png'], new: ['six-new.png'], damaged: ['six-damaged.png'], changed: ['six-changed.png'], type: ['six-type.png'], extra: ['six-extra.pdf'] }), 'the check names exactly the six (exit 1)', named(wrongSix));
    const five = await go('copy', FORTH);
    say(five.code === 1 && JSON.stringify(named(five)) === '{"extra":["six-extra.pdf"]}', 'the next copy puts five right and leaves the extra one', named(five));
    await s3.send('DeleteObject', at('session-attachments', 'six-extra.pdf'));

    // ── Never "clean" without a comparison ─────────────────────────────────────────────────────
    const never = async (what, r) => say(r.code === 2 && /COULD NOT COMPARE/.test(r.text) && !/^CLEAN/m.test(r.text), `${what}: could not compare (exit 2)`, `exit ${r.code}\n     ${tail(r)}`);
    s3Front.mode = 'refuse';
    await never('S3 refuses, with the papers on disk', await go('check', FORTH, { reports: path.join(run.folder, 'reports') }));
    const shut = await go('copy', FORTH);
    say(shut.code === 3 && /cannot be read in S3 \(AccessDenied, 403\)/.test(shut.text), 'S3 refuses the papers too: nothing begins (exit 3)', tail(shut));
    s3Front.mode = null; front.mode = 'dead';
    await never('Supabase is not there', await go('check', FORTH));
    front.mode = null;
    beforeListV2 = true;
    const old = await go('check', FORTH);
    beforeListV2 = false;
    await never('a Supabase without listV2', old);
    say(/does not know listV2/.test(old.text), 'and it says that this is why', tail(old));
    const anon = await go('check', FORTH, { STORAGE_KEY: supa.ANON_TOKEN });
    say(anon.code === 3 && /not a service-role key/.test(anon.text), 'a key that sees less is refused (exit 3)', tail(anon));
    await never('an empty folder without its 0', await go('check', FORTH.slice(0, 4)));
    const word = crypto.randomBytes(12).toString('hex');
    await owner.query(`create role koott_copy_less login password '${word}'; grant usage on schema public to koott_copy_less; grant select on all tables in schema public to koott_copy_less`);
    const less = new URL(supa.DATABASE_URL); less.username = 'koott_copy_less'; less.password = word;
    const limited = await go('check', FORTH, { DATABASE_URL: less.toString() });
    await never('a database login that row security limits', limited);
    say(/this login may not see every row/.test(limited.text), 'and it says why', tail(limited));

    // Names Supabase refuses today, as an old row may hold them: the list has them, no address opens them.
    for (const n of REFUSED_NAMES) await owner.query("insert into storage.objects (bucket_id, name, metadata) values ('static', $1, '{\"size\": 3, \"mimetype\": \"image/png\", \"eTag\": \"x\"}')", [n]);
    const odd = await go('copy', FORTH);
    await never(`${REFUSED_NAMES.length} names Supabase itself refuses`, odd);
    say(REFUSED_NAMES.every((n) => odd.report?.faults.some((f) => f.name === n)) && odd.report.copy.left.length === REFUSED_NAMES.length, 'each is named in the report', odd.report?.faults);
    await owner.query("set storage.allow_delete_query = 'true'");
    await owner.query("delete from storage.objects where bucket_id = 'static' and name = any($1)", [REFUSED_NAMES]);

    // ── Rows, and the way back ─────────────────────────────────────────────────────────────────
    await owner.query('update public.blog_authors set avatar_url = $1 where id = $2', [lost, uuid(2)]);
    const row = await go('check', FORTH);
    say(row.code === 1 && row.report.rows.nowhere.length === 1 && row.report.rows.nowhere[0].id === uuid(2), 'a row whose file is in neither store is named (exit 1)', tail(row));
    await owner.query('update public.blog_authors set avatar_url = null where id = $1', [uuid(2)]);

    const early = await go('copy', BACK);
    say(early.code === 3, 'the way back is closed before the new system opens (exit 3)', tail(early));
    await stage('switched');
    say((await go('copy', FORTH)).code === 3, 'and the way there is closed after it opened (exit 3)');
    const now = () => ({ created: new Date().toISOString() });
    await putS3('manual-bookings', 'back-saved.png', 'saved', 'image/png', now());
    await putS3('manual-bookings', 'six-gone.png', 'replaced', 'image/png', now());
    await putS3('task-files', 't/a.pdf', 'x', 'application/pdf', now());
    await s3.send('DeleteObject', at('session-attachments', 'twice.png'));
    const back = await go('copy', BACK);
    show(back);
    const inSupabase = async (folder, name) => { const { data } = await direct.from(folder).download(name); return data && Buffer.from(await data.arrayBuffer()).toString(); };
    say(back.code === 1 && JSON.stringify(named(back)) === '{"extra":["twice.png"]}' && back.report.copy.copied === 2 && (await inSupabase('manual-bookings', 'back-saved.png')) === 'saved' && (await inSupabase('manual-bookings', 'six-gone.png')) === 'replaced',
      'back: the new and the replaced file are in Supabase, the deleted one is named, and stays', tail(back));
    say(back.report?.leftOut.some((l) => l.folder === 'task-files' && l.files === 1), 'a folder of the new system only is counted and left out');
    const kept = (await papers('koott-private')).filter((k) => /report-/.test(k));
    const [inPublic, onDisk] = [await papers('koott-public'), path.join(REPO, 'file-copy-reports')];
    say(begun > 0 && kept.length === begun, `papers: ${kept.length} reports in the private bucket, of ${begun} runs that began`, kept);
    say(!inPublic.length, 'papers: none in the public bucket', inPublic);
    say(!fs.existsSync(onDisk), 'papers: no folder for them beside the command', `${onDisk} is there`);
    const { data: made } = await direct.listBuckets();
    say(!made.some((b) => b.name === 'file-copy-reports') && !back.report.leftOut.some((l) => l.folder === 'file-copy-reports'), 'Supabase knows nothing of them, and the comparison does not count them');
    say(asked.deletes === 0, 'in all these runs the command asked neither store to delete anything', `${asked.deletes}`);
    await owner.end();
    return failed;
  } finally {
    [front, s3Front].forEach((f) => { f.server.close(); f.server.closeAllConnections(); });
  }
}

main().then((failed) => {
  console.log(failed ? `${failed} failed` : 'All passed');
  process.exit(failed ? 1 : 0);
}, (err) => { console.error(err.stack || err.message); process.exit(1); });
