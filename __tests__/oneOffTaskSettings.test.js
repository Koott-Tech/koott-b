/** @jest-environment node */
/**
 * Stories 2.3 and 8.3: on switch night a command runs as a one-off task, and that gets every stored setting,
 * the addresses of the old live database and its files too. None of our commands may refuse because of
 * them, and none may write to them. Each is started for real with those settings (support/oneOffTask.cjs, made-up
 * values) in a process that cannot connect to anything (support/noNetwork.cjs), which notes whom it asked for.
 */
jest.setTimeout(240000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { COMMANDS } = require('../scripts/image-check/commands');
const { targetOf, besideTheOld, APPROVAL } = require('../scripts/wix-backup/target');
const { refusal, run: closePasswords } = require('../scripts/closeKnownPasswords');
const { OLD_SYSTEM_BUCKETS } = require('../utils/storage');
const { problems } = require('../deploy/release/settings');
const { oneOffTask, FILES, NEW, OLD, REF, KEY, oldKey } = require('./support/oneOffTask.cjs');

const ROOT = path.join(__dirname, '..');
const LOAD = ['--target', 'production', '--approve', APPROVAL];
const YES = '--allow-production';
const { database: DB, api: REST } = NEW;
const OLD_DB = new URL(OLD.database).hostname;
const ADMIN = { ADMIN_DATABASE_URL: `postgresql://admin:pw@${DB}:5432/postgres?sslmode=require` };
/** The beta with a trial project as its old side, and nothing of the live one: the only place where this command runs. */
const BETA = {
  ...Object.fromEntries([...Object.values(FILES).flatMap((f) => Object.keys(f)), 'SENDER_LOGIN_URL'].map((name) => [name, undefined])), KOOTT_ENV: 'staging',
  OLD_DATABASE_URL: OLD.database.replaceAll(REF, 'trialproject'), COPY_LOGIN_URL: OLD.copy.replaceAll(REF, 'trialproject'),
};
const PAUSE = ['--from', '2027-01-30T18:00:00Z'];
/**
 * How the guide and the night start each command: its words, whom it asks first, and what the task has besides.
 * Whom it asks is the second question here: a command that runs, but looks at the other database, says something untrue.
 */
const RUNS = {
  'scripts/healthcheck.js': [[['api'], '127.0.0.1']],
  'scripts/bootstrap-database.js': [[[YES], DB, ADMIN]],
  'scripts/migrate.js': [[[YES], DB], [['--status', YES], DB]],
  'scripts/release-task.js': [[['knows', 'payments.plan_id'], REST], [['refresh'], 'd111abcdef8.cloudfront.net', { SITE_FRONT: 'd111abcdef8.cloudfront.net' }], [['refresh'], DB]],
  'scripts/list-missing-prices.js': [[[], REST]],
  'scripts/list-couple-rates.js': [[[YES], DB]],
  'scripts/list-lost-rates.js': [[[YES], DB]],
  'scripts/list-wrong-plans.js': [[[YES], DB]],
  'scripts/setListingWebhook.js': [[[], REST, { LISTING_WEBHOOK_URL: 'https://api.site.example/x', LISTING_WEBHOOK_SECRET: KEY }]],
  'scripts/closeKnownPasswords.js': [[[YES], REST], [['--apply', YES], REST]],
  'scripts/check-upload-limits.js': [[[], /^(.*\.s3\.ap-south-1\.amazonaws\.com|\w+\.supabase\.co)$/]], // asks each store about its folders, changes none
  'scripts/count-packages-without-plan.js': [[[YES], DB]],
  'scripts/count-zero-prices.js': [[[YES], DB]],
  'scripts/count-old-calendar-entries.js': [[[YES], DB]],
  'scripts/count-odd-report-headings.js': [[[YES], DB]],
  'scripts/shown-therapists.js': [[[YES], DB]],
  'scripts/releaseMetaQueue.js': [[['--go'], REST]],
  'scripts/file-copy/run.js': [[['copy', '--from', 'supabase', '--to', 's3', '--expect', 'total=1', '--reports', 's3:file-copy-reports/x', YES, '--read-production-files', REF], /amazonaws\.com$/]],
  'scripts/production-upgrade/upgrade.js': [[[YES], DB]],
  'scripts/production-upgrade/check.js': [[[YES], DB]],
  'scripts/production-upgrade/rebuild.js': [[[YES], DB]],
  'scripts/production-upgrade/rules.js': [[['--on', YES], DB]],
  'scripts/production-upgrade/times.js': [[['--old-side', YES], OLD_DB]], // without the word: DATABASE_URL, for a rehearsal
  'scripts/wix-backup/new-load.js': [['report'], ['write', '--code', 'x'], ['undo'], ['tell']].map((words) => [[...words, ...LOAD], DB]),
  'scripts/database-copy/copy.js': [[['status', YES], OLD_DB], [['fill-in', YES], DB]],
  'scripts/copy-trial/on-next.js': [[['status'], DB, BETA], [['remove'], DB, BETA]],
  'scripts/database-copy/rights.js': [[[YES], DB, ADMIN]],
  'scripts/repair-bookings.js': [[[YES], REST], [['--apply', YES], REST]],
  'scripts/database-copy/back.js': [[['status', YES], OLD_DB]],
  'scripts/database-copy/backRights.js': [[[YES], DB, ADMIN]],
  'scripts/database-copy/nextDatabase.js': [[[YES], DB, ADMIN]],
  'scripts/database-copy/senderLogin.js': [[[YES], OLD_DB]],
  'scripts/database-copy/sender.js': [[[YES], new RegExp(`^(${DB}|${OLD_DB})$`)]],
  'scripts/switch/doors.js': [[['status', YES], DB], [['bookings', 'shut', YES], DB]],
  'scripts/switch/night.js': [[[YES], OLD_DB], [['prepare', YES], OLD_DB]],
  'scripts/switch/old-side.js': [[['look', YES], OLD_DB]],
  'scripts/switch/payments.js': [[['open', YES], DB], [['open', '--old', YES], OLD_DB], [['check', ...PAUSE, YES], DB]],
  'scripts/make-emails.js': [[['send', '--to-ourselves', YES], /^smtp\./]],
  'scripts/count-old-money.js': [[[YES], DB]],
  'scripts/ask-database.js': [['staff-list', '0'.repeat(16), `T-001:${'0'.repeat(16)}`], ['reports-waiting'], ['tied-logins']].map((words) => [[...words, YES], DB]),
};
/** What a load must refuse although it runs with everything above: [what, settings, words]. */
const LIVE = `postgresql://postgres.${REF}:pw@pooler.new.example:5432/postgres`;
const STILL = [
  ['the database it writes to', { DATABASE_URL: OLD.database }],
  ['that database behind another name, by its user', { DATABASE_URL: LIVE }],
  ['that database, through PGOPTIONS', { PGOPTIONS: `reference=${REF}` }],
  ['PGHOST', { PGHOST: `db.${REF}.supabase.co` }],
  ['the database API', { DATABASE_API_URL: OLD.project }],
  ['the new side of the return feed', { BACK_LOGIN_URL: OLD.database }],
  ['koott_fresh', { FRESH_DATABASE_URL: OLD.database }],
  ['the older name of the project\'s address', { NEXT_PUBLIC_SUPABASE_URL: OLD.project }],
  ['a setting nobody knows', { SOME_NEW_DATABASE_URL: OLD.database }],
  ['a key of it in a setting nobody knows', { SOME_NEW_KEY: FILES['as the whole old project'].SUPABASE_SERVICE_ROLE_KEY }],
  ['an argument', {}, ['--dir', REF]],
  ['its file store, with STORAGE_MODE=supabase', { STORAGE_MODE: 'supabase' }, [], /STORAGE_MODE is supabase or not set, so that project is the file store of this command\. On the new system it is both or s3\./],
  ['its file store, without STORAGE_MODE', { STORAGE_MODE: undefined }, [], /STORAGE_MODE is supabase or not set/],
  ['its file store, with a mistyped STORAGE_MODE', { STORAGE_MODE: 'boht' }, [], /STORAGE_MODE is supabase or not set/],
  ['everything, on staging', { KOOTT_ENV: 'staging' }],
];

/** What may ask the old side: the copy, the feed, the files, and what looks there by its own word. */
const ASKS_THE_OLD = /check-upload-limits|file-copy|database-copy|old-side|switch\/night|payments\.js.* --old/;

let dir;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-one-off-')); });
const children = new Set();
afterAll(() => { children.forEach((c) => c.kill('SIGKILL')); fs.rmSync(dir, { recursive: true, force: true }); });

/** → { asked: [hosts], text, code }. A command that goes on trying is ended two seconds after its first attempt. */
let runs = 0;
function start(script, words, env) {
  runs += 1;
  const attempts = path.join(dir, `asked-${runs}`);
  fs.writeFileSync(attempts, '');
  const asked = () => fs.readFileSync(attempts, 'utf8').split('\n').filter(Boolean);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support/noNetwork.cjs'), '-r', path.join(__dirname, 'support/noDotenv.cjs'), path.join(ROOT, script), ...words], {
      cwd: ROOT, // no PATH: no other program is started. The made-up key is for signing a call to S3 that never leaves
      env: { ...env, ATTEMPTS: attempts, AWS_ACCESS_KEY_ID: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true' },
    });
    children.add(child);
    let text = '';
    [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { text += d; }));
    let first = 0;
    const began = Date.now();
    const watch = setInterval(() => {
      if (!first && asked().length) first = Date.now();
      if ((first && Date.now() - first > 2000) || Date.now() - began > 60000) child.kill('SIGKILL');
    }, 100);
    child.on('close', (code) => { clearInterval(watch); children.delete(child); resolve({ asked: asked(), text, code }); });
  });
}
const isOld = (host) => host.includes('supabase');

test('what is stored is a production that may go out, and the task gets the old addresses too', async () => {
  for (const files of Object.keys(FILES)) {
    const { api, tasks, env } = await oneOffTask(files); // eslint-disable-line no-await-in-loop
    expect(problems('production', api)).toEqual([]);
    expect(env).toEqual({ ...api, ...tasks });
    expect(Object.keys(tasks)).toEqual(expect.arrayContaining(['OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'BACK_LOGIN_URL', 'FRESH_DATABASE_URL', 'SENDER_LOGIN_URL']));
    expect(tasks.OLD_DATABASE_URL).toContain(REF);
  }
});

test('nothing gets out of a command that is started here', async () => {
  const tries = path.join(dir, 'tries.js');
  fs.writeFileSync(tries, `const net = require('net'); const tls = require('tls');
    const said = []; const over = (n) => { said.push(n); if (said.length === 6) console.log(said.sort().join(' ')); };
    net.connect(1, 'one.example.invalid').on('error', () => over('net'));
    net.connect({ host: 'two.example.invalid', port: 1 }).on('error', () => over('object'));
    tls.connect({ host: 'three.example.invalid', port: 1 }).on('error', () => over('tls'));
    fetch('https://four.example.invalid').catch(() => over('fetch'));
    require('dns').lookup('five.example.invalid', () => over('dns'));
    new (require('dns').Resolver)().resolve4('six.example.invalid', () => over('resolver'));`);
  const r = await start(path.relative(ROOT, tries), [], {});
  expect(r.asked.sort()).toEqual(['five', 'four', 'one', 'six', 'three', 'two'].map((n) => `${n}.example.invalid`));
  expect(r.text.trim()).toBe('dns fetch net object resolver tls');
});

test('every command of the image is started here', () => {
  expect(Object.keys(RUNS).sort()).toEqual(Object.keys(COMMANDS).sort());
});

describe.each(Object.keys(FILES))('with the old files and sign-in stored %s', (files) => {
  test.each(Object.entries(RUNS).flatMap(([script, all]) => all.map(([words, whom, more]) => [`${script} ${words.join(' ')}`, script, words, whom, more])))('%s is not refused', async (name, script, words, whom, more) => {
    const { env } = await oneOffTask(files);
    const r = await start(script, words, { ...env, ...more });
    expect(r.text).not.toMatch(/refusing(?!: state-\w+\.json cannot be read in S3| to run: what the database is could not be read)|refused|cannot start|names a production|is not set/i);
    expect(r.asked.length ? r.asked[0] : `nobody: ${r.text}`).toMatch(whom);
    // The site's public name can be somebody else's until the addresses move.
    if (script === 'scripts/release-task.js') expect(r.asked.filter((h) => h.includes('www.site.example'))).toEqual([]);
    if (!ASKS_THE_OLD.test(name)) expect(r.asked.filter(isOld)).toEqual([]);
  });
});

test('new-load.js tell asks the API at CloudFront\'s own name, and nobody without it', async () => {
  const { env } = await oneOffTask('as the whole old project');
  const tells = path.join(dir, 'tells.js');
  // The database says where the API is; the rest is the command as it stands.
  fs.writeFileSync(tells, `class Client { on() {} async connect() {} async end() {} async query() { return { rows: [{ url: 'https://api.site.example/api/internal/listing-changed', secret: 'made-up' }] }; } }
    require(${JSON.stringify(path.join(ROOT, 'scripts/wix-backup/new-load.js'))}).run({ argv: ['tell', ...process.argv.slice(2)], env: process.env, out: console.log, Client, storage: {} }).then((code) => process.exit(code));`);
  const at = (more) => start(path.relative(ROOT, tells), LOAD, { ...env, ...more });
  const told = await at({ API_FRONT: 'd222abcdef8.cloudfront.net' });
  expect([[...new Set(told.asked)], told.code, told.text]).toEqual([['d222abcdef8.cloudfront.net'], 2, expect.stringContaining('the API was not told (unreachable)')]);
  const without = await at({});
  expect([without.asked, without.code, without.text]).toEqual([[], 2, expect.stringMatching(/the API was not told \(not sent, .*API_FRONT/)]);
});

describe.each(Object.keys(FILES))('what a load writes to is still never the old one, with the files stored %s', (files) => {
  const newLoad = require('../scripts/wix-backup/new-load').run;
  const importFiles = require('../scripts/wix-backup/import-files').main;
  const Client = jest.fn(() => { throw new Error('connected'); });

  test.each(STILL)('%s', async (_, more, words = [], says = /./) => {
    const { env: whole } = await oneOffTask(files);
    const env = { ...whole, ...more };
    const target = ['--target', env.KOOTT_ENV, ...LOAD.slice(2)];
    Client.mockClear();
    for (const what of [['report'], ['write', '--code', 'x'], ['undo'], ['tell']]) {
      const said = [];
      expect(await newLoad({ argv: [...what, ...target, ...words], env, out: (l) => said.push(l), Client, storage: {} })).toBe(1); // eslint-disable-line no-await-in-loop
      expect(said.join('\n')).toMatch(/^Refusing: .*is a production Supabase project\. It is never a target\..* Nothing done\.$/);
      expect(said.join('\n')).toMatch(says);
    }
    expect(Client).not.toHaveBeenCalled();
    const why = await importFiles(['upload', ...target, '--list', '/nowhere/at/all.json', ...words], env).catch((e) => e.message);
    expect(why).toMatch(/^Refusing to run: .*is a production Supabase project/);
    expect(why).toMatch(says);
  });

  test('without any of that both go on', async () => {
    const { env } = await oneOffTask(files);
    for (const STORAGE_MODE of ['both', 's3']) {
      const said = [];
      await expect(newLoad({ argv: ['report', ...LOAD], env: { ...env, STORAGE_MODE }, out: (l) => said.push(l), Client, storage: {} })).rejects.toThrow('connected'); // eslint-disable-line no-await-in-loop
      await expect(importFiles(['upload', ...LOAD, '--list', '/nowhere/at/all.json'], { ...env, STORAGE_MODE })).rejects.toThrow(/lists no file; run fetch first/); // eslint-disable-line no-await-in-loop
    }
  });
});

test('the old project as a whole is refused when it would be the database too', async () => {
  const { env } = await oneOffTask('as the whole old project', { DATABASE_API_URL: '' });
  expect(targetOf(LOAD, env, [], besideTheOld(env, [])).reason).toMatch(/^SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY names .*DATABASE_API_URL is not set, so that project is the database of koott-b too\.$/);
});

test('on staging the exceptions do not hold for a Supabase project that is not production either', async () => {
  const { env } = await oneOffTask('each with its own address');
  const theirs = Object.fromEntries(['OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'SENDER_LOGIN_URL', 'STORAGE_KEY', 'AUTH_KEY'].map((name) => [name, '']));
  const other = { ...env, ...theirs, KOOTT_ENV: 'staging', STORAGE_URL: 'https://someotherproject.supabase.co', AUTH_URL: 'https://someotherproject.supabase.co' };
  expect(targetOf(['--target', 'staging'], other, [], besideTheOld(other, [])).reason).toMatch(/^--target is staging, but (STORAGE_URL, AUTH_URL|AUTH_URL, STORAGE_URL) is a Supabase project\.$/);
});

test('without its own exceptions a caller of targetOf gets none', async () => {
  const { env } = await oneOffTask('each with its own address');
  expect(targetOf(LOAD, env).reason).toMatch(/OLD_DATABASE_URL.*is a production Supabase project/);
});

test('a folder of the old system would go to the old store too with both: refused, and not with s3', async () => {
  const { env } = await oneOffTask('each with its own address');
  const upload = (folders, STORAGE_MODE) => targetOf(LOAD, { ...env, STORAGE_MODE }, [], besideTheOld({ ...env, STORAGE_MODE }, folders));
  for (const folder of OLD_SYSTEM_BUCKETS) {
    expect(upload(['static-files', folder], 'both').reason).toContain(`With STORAGE_MODE=both the folder ${folder} is written into the old store too. Run this command with STORAGE_MODE=s3.`);
    expect(upload(['static-files', folder], 's3')).toEqual({ ok: true, target: 'production' });
  }
});

/** Beside the settings: where the files of an upload really go. */
test.each(['both', 's3'])('import-files.js upload with STORAGE_MODE=%s asks S3 and never the old store', async (STORAGE_MODE) => {
  const { env } = await oneOffTask('as the whole old project', { STORAGE_MODE });
  const files = path.join(dir, `files-${STORAGE_MODE}`);
  fs.mkdirSync(files);
  const { INTROS } = require('../scripts/seedLiveVoiceIntros');
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(files, 'a.png'), picture);
  INTROS.filter((i) => i.wix).forEach((i) => fs.writeFileSync(path.join(files, i.wix), Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200)])));
  const list = path.join(files, 'list.json');
  fs.writeFileSync(list, JSON.stringify({ a: { path: '/api/images/static-files/site/a.png', type: 'image/png', sha256: require('crypto').createHash('sha256').update(picture).digest('hex') } }));
  const r = await start('scripts/wix-backup/import-files.js', ['upload', ...LOAD, '--dir', files, '--list', list], env);
  expect(r.text).toContain('into static-files/site');
  expect(r.asked.length).toBeGreaterThan(0);
  expect([...new Set(r.asked)].filter((host) => !/(^|\.)s3\.ap-south-1\.amazonaws\.com$/.test(host))).toEqual([]);
});

describe('closeKnownPasswords.js', () => {
  const allowed = { allowProduction: true };
  test.each(Object.keys(FILES))('runs with the old files and sign-in stored %s, whatever STORAGE_MODE is', async (files) => {
    const { env } = await oneOffTask(files);
    ['supabase', 'both', 's3'].forEach((STORAGE_MODE) => expect(refusal({ ...env, STORAGE_MODE }, allowed)).toBeNull());
    expect(refusal(env)).toMatch(/--allow-production/);
  });
  test.each([
    ['the database API, which it writes to', { DATABASE_API_URL: OLD.project }, /^DATABASE_API_URL names a production/],
    ['the database', { DATABASE_URL: OLD.database }, /^DATABASE_URL names a production/],
    ['the database, through PGOPTIONS', { PGOPTIONS: `reference=${REF}` }, /^DATABASE_URL names a production/],
    ['the older name of the project\'s address', { NEXT_PUBLIC_SUPABASE_URL: OLD.project }, /^NEXT_PUBLIC_SUPABASE_URL names a production/],
    ['the key of the old project behind an address that does not name it', { DATABASE_API_URL: 'https://203.0.113.7', DATABASE_API_KEY: oldKey('service_role') }, /^DATABASE_API_KEY names a production/],
    ['the project, when that is the database', { DATABASE_API_URL: '' }, /^SUPABASE_URL names a production .* DATABASE_API_URL has to say where that is: without it the passwords would be closed in the old one\.$/],
    ['everything, on staging', { KOOTT_ENV: 'staging' }, /SUPABASE_URL names a production/],
  ])('refuses %s', async (_, more, why) => {
    const { env } = await oneOffTask('as the whole old project');
    expect(refusal({ ...env, ...more }, allowed)).toMatch(why);
  });

  /** The database, which says `mark` (or fails), and what it was asked for. */
  const world = ({ data = null, error = null }) => {
    const asked = [];
    return { asked, rpc: async (fn) => { asked.push(fn); return { data, error }; }, from: (table) => { asked.push(table); throw new Error('went on'); } };
  };
  const go = (db, env, apply = true) => closePasswords({ db, env, rules: {}, args: { apply, workers: 1 }, print: () => {}, stopped: () => false, fingerprint: 'x' });
  test.each([
    ['has no mark', { data: null }, /^this database does not say what it is, and KOOTT_ENV is production\.$/],
    ['is older than the mark', { error: { code: 'PGRST202' } }, /^this database does not say what it is/],
    ['says something else', { data: 'staging' }, /^this database says that it is staging, and KOOTT_ENV is production\.$/],
    ['does not answer', { error: { code: '' } }, /^what the database is could not be read \(no answer\)\.$/],
  ])('in production nothing is read or written when the database %s, with --apply and without', async (_, says, why) => {
    for (const apply of [true, false]) {
      const db = world(says);
      await expect(go(db, { KOOTT_ENV: 'production' }, apply)).rejects.toMatchObject({ message: expect.stringMatching(why), refused: true }); // eslint-disable-line no-await-in-loop
      expect(db.asked).toEqual(['database_environment']);
    }
  });
  test('it goes on when the database says that it is production', async () => {
    const db = world({ data: 'production' });
    await expect(go(db, { KOOTT_ENV: 'production' })).rejects.toThrow('went on');
    expect(db.asked).toEqual(['database_environment', 'psychologists']);
  });
});
