/**
 * Parallel AWS story 3.2: scripts/file-copy/run.js on stand-ins for both stores, the repair list and the
 * database. deploy/local-aws/copyFlow.js runs the same command on real servers with 1,600 files.
 */
const mockSupabase = require('./support/fakeSupabaseStorage.cjs').createFakeSupabaseStorage();
const mockS3 = require('./support/fakeS3.cjs').createFakeS3(['koott-private', 'koott-public']);
const mockRows = require('./support/fakeFileRepairs.cjs').createFakeRepairs();
jest.mock('../config/supabase', () => ({ supabaseAdmin: mockSupabase.client }));
jest.mock('../utils/s3Client', () => ({ createS3Client: () => mockS3 }));
jest.mock('../utils/fileRepairs', () => mockRows);

const fs = require('fs');
const os = require('os');
const path = require('path');
const storage = require('../utils/storage');
const { run } = require('../scripts/file-copy/run');
const { madeUpFiles } = require('../deploy/local-aws/madeUpFiles');
const { ADDRESS_COLUMNS } = require('../scripts/file-copy/addresses');

const KEPT = { ...process.env };
const REF = 'abcdefghijklmnopqrst';
const SETTINGS = {
  NODE_ENV: 'development', KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://x:x@127.0.0.1:9/x', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'x', SUPABASE_SERVICE_ROLE_KEY: 'x', LOG_LEVEL: 'silent',
  STORAGE_MODE: 'both', S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
  S3_ENDPOINT: 'http://127.0.0.1:9', S3_ACCESS_KEY_ID: 'stand-in', S3_SECRET_ACCESS_KEY: 'stand-in', PRODUCTION_SUPABASE_REFS: REF,
};
const FORTH = ['--from', 'supabase', '--to', 's3'];
const BACK = ['--from', 's3', '--to', 'supabase'];
const EMPTY = ['--expect', 'blog-images=0,counselling-images=0'];
const SEVEN = storage.OLD_SYSTEM_BUCKETS;

let dir;
let db;
let out;
/** The database: the lock, the stage, and tables given as { table: { columns, rows, limited } }. */
class FakeClient {
  on(event, fn) { if (event === 'error') db.drop = fn; }
  async connect() { if (db.dead) throw Object.assign(new Error('no'), { code: 'ECONNREFUSED' }); }
  async end() { if (this.locked) db.locked = false; if (db.neverEnds) await new Promise(() => {}); }
  async query(sql, values) {
    if (/pg_try_advisory_lock/.test(sql)) { const ours = !db.locked; if (ours) { db.locked = true; this.locked = true; } return { rows: [{ ours }] }; }
    if (/switch_stage'\) is not null/.test(sql)) return { rows: [{ there: db.stage !== null }] };
    if (/select stage/.test(sql)) return { rows: [{ stage: db.stage }] };
    if (/pg_attribute/.test(sql)) return { rows: Object.entries(db.tables).map(([table, t]) => ({ table, name: table, columns: t.columns, readable: true, limited: false, key: ['id'], ...t.how })) };
    const [, table] = / from (\w+) where/.exec(sql) || [];
    if (!table) return { rows: [] };
    const t = db.tables[table];
    const pattern = new RegExp(values[0], 'i');
    return { rows: t.rows.map((r) => Object.fromEntries([['id', r.id], ...t.columns.map((c, i) => [`c${i}`, r[c] && (ADDRESS_COLUMNS[`${table}.${c}`] !== 'address' || pattern.test(r[c])) ? r[c] : null])])) };
  }
}
const tables = (rows = {}) => {
  const all = {};
  Object.keys(ADDRESS_COLUMNS).forEach((c) => { const [t, col] = c.split('.'); (all[t] = all[t] || { columns: [], rows: rows[t] || [] }).columns.push(col); });
  return all;
};
const go = async (action, way, more = EMPTY, { reports = dir, ...options } = {}) => {
  out = [];
  const code = await run({ argv: [action, ...way, '--reports', reports, ...more], out: (l) => out.push(l), Client: FakeClient, waits: [0, 0], wait: async () => {}, ...options });
  const named = /Report with names: (.*)$/m.exec(out.join('\n'));
  const inS3 = /^s3:(\S+) in the private bucket$/.exec(named?.[1] || '');
  const text = named && (inS3 ? mockS3.files('koott-private').get(inS3[1]).body.toString() : fs.readFileSync(named[1], 'utf8'));
  return { code, text: out.join('\n'), report: text ? JSON.parse(text) : null, file: named?.[1] };
};
const inS3 = (folder) => mockS3.files(storage.isPrivateBucket(folder) ? 'koott-private' : 'koott-public');
const putS3 = (folder, name, text, type = 'image/png', metadata) => inS3(folder).set(`${folder}/${name}`, { body: Buffer.from(text), type, metadata, at: new Date() });
const bothStores = () => ({ s3: ['koott-private', 'koott-public'].flatMap((b) => [...mockS3.files(b)].map(([k, f]) => [k, f.type, f.body.toString('base64')])).sort(), supabase: SEVEN.flatMap((b) => allIn(b)).sort() });
const allIn = (b) => mockNames.filter(([f]) => f === b).map(([f, n]) => [f, n, mockSupabase.file(f, n)]).filter(([, , x]) => x).map(([f, n, x]) => [`${f}/${n}`, x.type, x.body.toString('base64')]);
let mockNames;
const place = (folder, name, text, type = 'image/png') => { mockNames.push([folder, name]); mockSupabase.place(folder, name, text, type); };
const later = () => new Promise((r) => { setTimeout(r, 5); });

beforeEach(() => {
  process.env = { ...KEPT, ...SETTINGS };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-copy-test-'));
  db = { locked: false, stage: 'before', tables: tables() };
  mockNames = [];
  ['koott-private', 'koott-public'].forEach((b) => mockS3.files(b).clear());
  mockSupabase.clear();
  SEVEN.forEach((b) => mockSupabase.place(b, 'x', null)); // the folder is there
  mockRows.state.dead = false;
  Object.assign(mockS3.state, { mode: null, afterSave: null, calls: [], pageSize: 1000 });
  Object.assign(mockSupabase.state, { mode: null, noListV2: false, calls: [], hidden: [], page: (e) => e });
  mockRows.all().forEach((r) => mockRows.finish(r.bucket, r.key, r.change_id, 'clear'));
  madeUpFiles({ share: 0.03, large: 0 }).forEach((f) => place(f.folder, f.name, f.body(), f.type));
});
afterEach(() => { process.env = { ...KEPT }; fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

const total = () => mockNames.filter(([f, n]) => mockSupabase.file(f, n)).length;

test('criteria 1 and 2: every file arrives as it was, by folder, and a second run copies nothing', async () => {
  const before = bothStores().supabase;
  const first = await go('copy', FORTH);
  expect([first.code, first.text]).toEqual([0, expect.stringContaining(`CLEAN: ${total()} files`)]);
  expect(bothStores()).toEqual({ s3: before, supabase: before });
  expect(first.text).toMatch(/event-materials\s+public {2}bucket/);
  expect(first.text).toMatch(/static\s+private bucket/);
  SEVEN.forEach((f) => expect(first.text).toMatch(new RegExp(`^  ${f} .*supabase \\d+ files, \\d+ bytes   s3 \\d+ files`, 'm')));
  mockS3.state.calls = [];
  const second = await go('copy', FORTH);
  expect([second.code, second.report.copy.copied, second.report.copy.same]).toEqual([0, 0, total()]);
  expect(mockS3.state.calls.filter(([c]) => c === 'PutObject')).toEqual([]);
});

test('names stand only in the report, which its owner alone can read', async () => {
  place('manual-bookings', 'a-secret-name.png', 'x');
  putS3('manual-bookings', 'another-secret.png', 'x');
  db.tables.payments.rows = [{ id: 'p1', receipt_url: '/api/files/manual-bookings/lost-secret.png' }];
  const spy = jest.spyOn(process.stdout, 'write');
  const { code, text, report, file } = await go('copy', FORTH);
  expect(code).toBe(1);
  expect(text + spy.mock.calls.join('')).not.toMatch(/secret/);
  expect(report.differences.extra[0].name).toBe('another-secret.png');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  fs.readdirSync(dir).forEach((f) => expect(fs.readFileSync(path.join(dir, f), 'utf8')).not.toContain(mockSupabase.file('session-attachments', 'twice.png').body.toString('latin1').slice(0, 20)));
});

describe('criterion 2: it carries on where it stopped', () => {
  test('stopped in the middle, then run again', async () => {
    const stop = { asked: false };
    const send = mockS3.send;
    let puts = 0;
    jest.spyOn(mockS3, 'send').mockImplementation((name, ...rest) => { if (name === 'PutObject') { puts += 1; stop.asked = puts >= 10; } return send(name, ...rest); });
    const cut = await go('copy', FORTH, EMPTY, { stop });
    expect(cut.code).toBe(4);
    expect(puts).toBeLessThan(20);
    expect(mockRows.all()).toEqual([]);
    const whole = await go('copy', FORTH);
    expect([whole.code, puts]).toEqual([0, total()]);
  });

  test.each(['dead', 'refuse'])('S3 is %s for a while: could not compare, and the next run finishes', async (how) => {
    const send = mockS3.send;
    let puts = 0;
    jest.spyOn(mockS3, 'send').mockImplementation((name, ...rest) => { if (name === 'PutObject') { puts += 1; if (puts === 9) mockS3.state.mode = how; } return send(name, ...rest); });
    const down = await go('copy', FORTH);
    expect([down.code, down.text]).toEqual([2, expect.stringContaining('COULD NOT COMPARE')]);
    expect(down.text).not.toMatch(/^CLEAN/m);
    mockS3.state.mode = null;
    mockRows.clock.skip(400);
    expect((await go('copy', FORTH)).code).toBe(0);
  });

  test('a store that is down is not asked for every file', async () => {
    for (let i = 0; i < 300; i += 1) place('session-attachments', `n${i}`, 'x', 'application/pdf');
    mockS3.state.mode = 'dead';
    mockRows.state.calls = [];
    expect((await go('copy', FORTH)).code).toBe(2);
    expect(mockRows.state.calls.filter((c) => /begin/.test(JSON.stringify(c))).length).toBeLessThan(150);
  });

  test.each(['s3', 'supabase'])('%s takes calls and never answers: it is asked a few times, not for each folder and file', async (store) => {
    for (let i = 0; i < 300; i += 1) place('session-attachments', `n${i}`, 'x', 'application/pdf');
    db.tables.payments.rows = Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, receipt_url: `/api/files/manual-bookings/row-${i}.png` }));
    const stand = { s3: mockS3, supabase: mockSupabase }[store];
    stand.state.mode = 'dead';
    // slow: 0 counts each missing answer as a slow one.
    const res = await go('copy', FORTH, EMPTY, { slow: 0, waits: [0, 0, 0, 0, 0, 0] });
    expect([res.code, res.report.faults.some((f) => /does not answer/.test(f.what))]).toEqual([2, true]);
    expect(stand.state.calls.length).toBeLessThan(150);
    // Three rounds of the copy, and twice in the check.
    expect(stand.state.calls.filter((c) => /^(ListObjectsV2|getBucket|listV2)$/.test(Array.isArray(c) ? c[0] : c)).length).toBeLessThanOrEqual(5);
    expect(res.text).not.toContain('not one file');
  });
  test('it goes silent while the check reads', async () => {
    for (let i = 0; i < 300; i += 1) place('session-attachments', `n${i}`, 'x', 'application/pdf');
    await go('copy', FORTH);
    const send = mockS3.send;
    let [gets, after] = [0, 0];
    jest.spyOn(mockS3, 'send').mockImplementation((name, ...rest) => { if (mockS3.state.mode) after += 1; if (name === 'GetObject') { gets += 1; if (gets === 10) mockS3.state.mode = 'dead'; } return send(name, ...rest); });
    expect((await go('check', FORTH)).code).toBe(2);
    expect(after).toBeLessThan(80);
  });

  test('two at once are refused, a check beside a copy too', async () => {
    db.locked = true;
    for (const action of ['copy', 'check']) expect((await go(action, FORTH))).toMatchObject({ code: 3, text: expect.stringContaining('another file copy') }); // eslint-disable-line no-await-in-loop
    expect([mockS3.state.calls, mockSupabase.state.calls]).toEqual([[], []]);
  });

  test('a database that takes the connection and says nothing ends the run, and so does one that never closes', async () => {
    const net = require('net');
    const sockets = [];
    const mute = net.createServer((s) => sockets.push(s));
    await new Promise((r) => { mute.listen(0, '127.0.0.1', r); });
    process.env.DATABASE_URL = `postgresql://x:x@127.0.0.1:${mute.address().port}/x`;
    expect(await go('copy', FORTH, EMPTY, { Client: require('pg').Client })).toMatchObject({ code: 3, text: expect.stringContaining('the database does not answer') });
    sockets.forEach((s) => s.destroy());
    mute.close();
    db.neverEnds = true;
    expect((await go('copy', FORTH)).code).toBe(0);
  }, 30000);

  test('the lock is lost with the connection: nothing more is copied', async () => {
    const send = mockS3.send;
    let puts = 0;
    jest.spyOn(mockS3, 'send').mockImplementation((name, ...rest) => { if (name === 'PutObject') { puts += 1; if (puts === 5) db.drop(); } return send(name, ...rest); });
    expect((await go('copy', FORTH)).code).toBe(2);
    expect(puts).toBeLessThan(15);
  });
});

test('criterion 3: exactly the six, each under its heading; the next copy leaves the extra one, until a person accepts it', async () => {
  ['gone', 'damaged', 'type', 'changed'].forEach((n) => place('manual-bookings', `${n}.png`, `content ${n}`));
  expect((await go('copy', FORTH)).code).toBe(0);
  await later();
  inS3('manual-bookings').delete('manual-bookings/gone.png');
  putS3('manual-bookings', 'damaged.png', 'cOntent damaged');
  putS3('manual-bookings', 'type.png', 'content type', 'text/html');
  putS3('session-attachments', 'extra.pdf', 'x', 'application/pdf');
  place('manual-bookings', 'changed.png', 'other content');
  place('static', 'new.png', 'new');
  const found = await go('check', FORTH);
  const names = (r) => Object.fromEntries(Object.entries(r.differences).filter(([, l]) => l.length).map(([h, l]) => [h, l.map((d) => d.name)]));
  expect([found.code, found.report.faults, names(found.report)]).toEqual([1, [], { missing: ['gone.png'], damaged: ['damaged.png'], type: ['type.png'], extra: ['extra.pdf'], changed: ['changed.png'], new: ['new.png'] }]);
  expect(found.text).toContain('NOT CLEAN: 6 differences');

  const after = await go('copy', FORTH);
  expect([after.code, names(after.report)]).toEqual([1, { extra: ['extra.pdf'] }]);
  expect(inS3('session-attachments').has('session-attachments/extra.pdf')).toBe(true);
  const { folder, name, sha256, type } = after.report.differences.extra[0];
  const accept = (entry) => fs.writeFileSync(path.join(dir, 'accepted.json'), JSON.stringify({ files: [entry] }));
  accept({ folder, name, sha256, type, reason: 'a test upload', date: '2027-01-02' });
  expect(await go('check', FORTH)).toMatchObject({ code: 3, text: expect.stringContaining('entry 1 of "files" lacks by') });
  accept({ folder, name, sha256, type, reason: 'a test upload', date: '2027-01-02', by: 'H' });
  const accepted = await go('check', FORTH);
  expect([accepted.code, accepted.text]).toEqual([0, expect.stringContaining('apart from 1 files')]);
  putS3('session-attachments', 'extra.pdf', 'y', 'application/pdf');
  const changed = await go('check', FORTH);
  expect([changed.code, changed.report.differences.extra[0].note]).toEqual([1, 'accepted once, and changed since']);
});

describe('criterion 4: "clean" is never a guess', () => {
  const never = async (what, more = EMPTY, code = 2) => {
    const res = await go('check', FORTH, more);
    expect([res.code, res.text]).toEqual([code, expect.stringMatching(what)]);
    expect(res.text).not.toMatch(/^CLEAN/m);
    return res;
  };
  beforeEach(async () => { expect((await go('copy', FORTH)).code).toBe(0); });

  test.each([['supabase', 'dead', /COULD NOT COMPARE supabase, .*does not answer/], ['supabase', 'refuse', /supabase, .*refuses/], ['s3', 'dead', /COULD NOT COMPARE s3, .*does not answer/], ['s3', 'refuse', /s3, .*refuses/]])('%s is %s', async (store, how, what) => {
    ({ s3: mockS3, supabase: mockSupabase })[store].state.mode = how;
    await never(what);
  });
  test('a folder that is missing in Supabase, or hidden from this key', async () => {
    mockSupabase.state.hidden = ['static'];
    await never(/COULD NOT COMPARE supabase, static: the folder could not be listed: it is not there, or this key may not see it/);
  });
  test('a list that stops at its first page', async () => {
    for (let i = 0; i < 1100; i += 1) place('session-attachments', `n${i}`, 'x', 'application/pdf');
    mockSupabase.state.page = (page) => ({ ...page, nextCursor: undefined });
    await never(/supabase, session-attachments: the folder could not be listed/);
  });
  test('a list of S3 that leaves a file out', async () => {
    const send = mockS3.send;
    jest.spyOn(mockS3, 'send').mockImplementation(async (name, ...rest) => { const res = await send(name, ...rest); return name === 'ListObjectsV2' && res.Contents ? { ...res, Contents: res.Contents.filter((o) => !/twice/.test(o.Key)) } : res; });
    await never(/the list leaves out a file that is there/);
  });
  /** Supabase's first `times` answers about files take `ms`. */
  const slowly = (times, ms) => {
    const { from } = mockSupabase.client.storage;
    let n = 0;
    jest.spyOn(mockSupabase.client.storage, 'from').mockImplementation((f) => { const b = from(f); const { info } = b; b.info = async (k) => { n += 1; if (n <= times) await new Promise((r) => { setTimeout(r, ms); }); return info(k); }; return b; });
  };
  test('one slow answer, and two failed ones, are asked again and end clean', async () => {
    slowly(1, 1800);
    expect((await go('check', FORTH)).code).toBe(0);
    jest.restoreAllMocks();
    const send = mockS3.send;
    let failing = 2;
    jest.spyOn(mockS3, 'send').mockImplementation((name, input, ...rest) => { if (name === 'GetObject' && /static/.test(input.Key) && failing) { failing -= 1; throw Object.assign(new Error('SlowDown'), { $metadata: { httpStatusCode: 503 }, statusCode: '503' }); } return send(name, input, ...rest); });
    expect((await go('check', FORTH)).code).toBe(0);
    expect(failing).toBe(0);
  }, 20000);
  test('a Supabase that is always slow, and answers: clean', async () => {
    expect((await go('copy', FORTH)).code).toBe(0);
    slowly(Infinity, 1800);
    expect((await go('check', FORTH)).code).toBe(0);
  }, 40000);
  test('a folder whose files cannot be read: no advice to expect none', async () => {
    const { from } = mockSupabase.client.storage;
    jest.spyOn(mockSupabase.client.storage, 'from').mockImplementation((f) => { const b = from(f); if (f === 'static') b.download = async () => ({ data: null, error: { message: 'refused', statusCode: '403' } }); return b; });
    const res = await never(/COULD NOT COMPARE supabase, static: a file could not be compared/);
    expect(res.text).not.toContain('--expect static');
  });
  test.each(['copy', 'check'])('a Supabase without listV2: %s says that this is why, and what to do', async (action) => {
    mockSupabase.state.noListV2 = true;
    const res = await go(action, FORTH);
    expect([res.code, res.text]).toEqual([2, expect.stringContaining('does not know listV2')]);
    db.stage = null;
    if (action === 'copy') expect(await go(action, FORTH)).toMatchObject({ code: 3, text: expect.stringMatching(/does not know listV2.*do not switch before/) });
  });
  test('a file that stands in the list and does not open is named by the copy and the check', async () => {
    mockSupabase.state.page = (page) => (page.objects.some((e) => e.name === 'empty.pdf') ? { ...page, objects: [...page.objects, { name: 'zz-ghost.pdf', id: 'g', metadata: { size: 1 } }] } : page);
    const res = await go('copy', FORTH);
    expect([res.code, res.report.copy.left, res.report.faults.map((f) => [f.what, f.name])]).toEqual([2, [{ folder: 'session-attachments', name: 'zz-ghost.pdf', reason: 'gone' }], [['a file stands in the list and does not open', 'zz-ghost.pdf']]]);
  });
  test('nothing in S3 for a folder that has files', async () => {
    inS3('static').forEach((_, k) => { if (k.startsWith('static/')) inS3('static').delete(k); });
    await never(/COULD NOT COMPARE s3, static: no files at all here/);
  });
  test('an empty folder without its 0, an empty source, and a wrong number', async () => {
    await never(/blog-images: no files. If that is right: --expect blog-images=0/, []);
    await never(/were expected/, [...EMPTY, '--expect', 'static=7']);
    await never(/files in all, and 3 were expected/, [...EMPTY, '--expect', 'total=3']);
    mockNames.forEach(([f, n]) => mockSupabase.place(f, n, null));
    ['koott-private', 'koott-public'].forEach((b) => mockS3.files(b).clear());
    await never(/cannot be the right store/, ['--expect', SEVEN.map((f) => `${f}=0`).join(',')]);
  });
  test('fewer files than the last good run, until a person says the number', async () => {
    mockSupabase.place('session-attachments', 'twice.png', null);
    inS3('session-attachments').delete('session-attachments/twice.png');
    const n = mockNames.filter(([f]) => f === 'session-attachments').length - 1;
    await never(new RegExp(`session-attachments: ${n} files, and ${n + 1} at the last good run`));
    expect((await go('check', FORTH, [...EMPTY, '--expect', `session-attachments=${n}`])).code).toBe(0);
  });
  test('a private folder in the public bucket, and a folder of Supabase nobody knows', async () => {
    mockS3.files('koott-public').set('manual-bookings/a.png', { body: Buffer.from('x'), type: 'image/png', at: new Date() });
    await never(/s3, manual-bookings: this folder is in the public bucket/);
    mockS3.files('koott-public').delete('manual-bookings/a.png');
    mockSupabase.place('newly-made', 'a.png', 'x', 'image/png');
    await never(/supabase, newly-made: a folder this command does not know/);
  });
  test('the repair list cannot be read; a name one side refuses is named', async () => {
    mockRows.state.dead = true;
    await never(/the repair list of koott-b could not be read/);
    mockRows.state.dead = false;
    place('manual-bookings', '100% paid.png', 'x');
    const res = await go('copy', FORTH);
    expect([res.code, res.report.copy.left, res.report.faults[0]]).toEqual([2, [{ folder: 'manual-bookings', name: '100% paid.png', reason: 'file' }], expect.objectContaining({ name: '100% paid.png', side: 'supabase' })]);
    expect(res.text).not.toContain('paid');
  });
});

describe('criterion 5: rows that point to a file', () => {
  const FILE = 'twice.png';
  test('one in neither store is named, apart from one that is only missing in S3', async () => {
    expect((await go('copy', FORTH)).code).toBe(0);
    place('manual-bookings', 'only (1) here.png', 'x');
    await storage.inBoth().put('staff-documents', 'user-1/a.pdf', Buffer.from('x'), { contentType: 'application/pdf' });
    db.tables.payments.rows = [{ id: 'p1', receipt_url: `/api/files/manual-bookings/${FILE}` }, { id: 'p2', receipt_url: 'https://x.supabase.co/storage/v1/object/public/manual-bookings/lost.png' }, { id: 'p3', receipt_url: '/api/images/manual-bookings/only%20(1)%20here.png' }, { id: 'p4', receipt_url: 'https://example.com/a.png' }];
    db.tables.sessions.rows = [{ id: 's1', report: `Two files:\n/api/files/session-attachments/${FILE}, and (/api/files/session-attachments/gone.pdf).` }];
    db.tables.staff_documents.rows = [{ id: 'd1', file_path: 'user-1/a.pdf' }, { id: 'd2', file_path: 'user-1/b.pdf' }];
    const res = await go('check', FORTH);
    const rows = res.report.rows;
    expect(res.code).toBe(1);
    expect(rows.nowhere.map((r) => [r.table, r.id, r.address])).toEqual([['payments', 'p2', 'lost.png'], ['sessions', 's1', 'gone.pdf'], ['staff_documents', 'd2', 'user-1/b.pdf']].sort());
    expect(rows.onlyFrom.map((r) => r.id)).toEqual(['p3']);
    expect(rows.fine).toBe(3);
    fs.writeFileSync(path.join(dir, 'accepted.json'), JSON.stringify({ rows: rows.nowhere.map(({ table, id, column, address }) => ({ table, id, column, address, reason: 'lost before', date: '2027-01-02', by: 'H' })) }));
    expect(await go('copy', FORTH)).toMatchObject({ code: 0, text: expect.stringContaining('3 rows a person accepted') });
    fs.rmSync(path.join(dir, 'accepted.json'));
    expect(await go('check', FORTH)).toMatchObject({ code: 1, text: expect.stringContaining('NOT CLEAN: 3 differences') });
  });
  /** Its list never has this file. */
  const unlisted = (stand, name) => { stand.state.page = (page) => ({ ...page, objects: page.objects.filter((o) => o.name !== name) }); };
  test('a file that a row points to and no list has is copied by name; the list is not believed after that', async () => {
    place('manual-bookings', 'unlisted.png', 'proof');
    unlisted(mockSupabase, 'unlisted.png');
    db.tables.payments.rows = [{ id: 'p1', receipt_url: '/api/files/manual-bookings/unlisted.png' }];
    const res = await go('copy', FORTH);
    expect([res.code, res.text]).toEqual([2, expect.stringContaining('the list leaves out a file that is there')]);
    expect(inS3('manual-bookings').get('manual-bookings/unlisted.png').body.toString()).toBe('proof');
  });
  test('the check alone: on one side only, and in no list, is a difference', async () => {
    expect((await go('copy', FORTH)).code).toBe(0);
    place('manual-bookings', 'unlisted.png', 'proof');
    unlisted(mockSupabase, 'unlisted.png');
    db.tables.payments.rows = [{ id: 'p1', receipt_url: '/api/files/manual-bookings/unlisted.png' }];
    const res = await go('check', FORTH);
    expect([res.code, res.report.rows.unlisted.map((r) => r.id)]).toEqual([1, ['p1']]);
    expect(res.text).toMatch(/NOT CLEAN: 1 differences/);
    expect(res.text).not.toContain('unlisted.png');
  });
  /** `file()` runs right after a comparison, before its rows are read: for the first `times` of them. */
  const afterLists = (times, file) => {
    const query = FakeClient.prototype.query;
    let n = 0;
    jest.spyOn(FakeClient.prototype, 'query').mockImplementation(function asked(sql, v) { if (/begin transaction read only/.test(sql)) { n += 1; if (n <= times) file(n); } return query.call(this, sql, v); });
  };
  test('a file saved after the last list is copied and compared too; one after another ends as not clean', async () => {
    db.tables.payments.rows = [1, 2, 3, 4].map((n) => ({ id: `p${n}`, receipt_url: `/api/files/manual-bookings/late-${n}.png` }));
    const rowsOf = db.tables.payments.rows;
    db.tables.payments.rows = rowsOf.slice(0, 1);
    afterLists(1, (n) => place('manual-bookings', `late-${n}.png`, 'proof'));
    const res = await go('copy', FORTH);
    expect([res.code, res.report.rows.fine, res.report.rows.unlisted]).toEqual([0, 1, []]);
    expect(inS3('manual-bookings').has('manual-bookings/late-1.png')).toBe(true);
    jest.restoreAllMocks();
    db.tables.payments.rows = [];
    afterLists(9, (n) => { place('manual-bookings', `late-${n + 1}.png`, 'proof'); db.tables.payments.rows = rowsOf.slice(1, n + 1); });
    const busy = await go('copy', FORTH);
    expect([busy.code, busy.report.rows.unlisted.map((r) => r.name)]).toEqual([1, ['late-4.png']]);
  });
  test('in both stores and in no list: compared all the same', async () => {
    expect((await go('copy', FORTH)).code).toBe(0);
    db.tables.payments.rows = [{ id: 'p1', receipt_url: '/api/files/manual-bookings/late.png' }];
    afterLists(1, () => { place('manual-bookings', 'late.png', 'one'); putS3('manual-bookings', 'late.png', 'two'); });
    expect((await go('check', FORTH)).report.rows).toMatchObject({ fine: 0, unlisted: [{ id: 'p1' }] });
  });
  test('a folder of the new system: only S3 counts', async () => {
    mockSupabase.place('staff-documents', 'u/a.pdf', 'x', 'application/pdf');
    mockSupabase.place('therapist-voice', 'x', null);
    db.tables.staff_documents.rows = [{ id: 'd1', file_path: 'u/a.pdf' }];
    const res = await go('copy', FORTH);
    expect([res.code, res.report.rows.nowhere.map((r) => r.id)]).toEqual([2, ['d1']]);
    expect(res.text).toContain('COULD NOT COMPARE supabase, staff-documents: 1 files here, and koott-b looks for this folder only in S3');
    expect(res.text).toContain('staff_documents.file_path: its file is not in S3, the only place koott-b looks for it');
    expect(res.text).not.toMatch(/COULD NOT COMPARE supabase, therapist-voice/);
  });
  test('two lost names with spaces in one text are two, and accepting one leaves the other', async () => {
    place('session-attachments', 'WhatsApp Image 2.png', 'x');
    db.tables.sessions.rows = [{ id: 's1', report: JSON.stringify([1, 2, 3].map((n) => `/api/files/session-attachments/WhatsApp Image ${n}.png`)) }];
    const res = await go('copy', FORTH);
    expect([res.code, res.report.rows.fine, res.report.rows.nowhere.map((r) => r.address)]).toEqual([1, 1, ['WhatsApp Image 1.png', 'WhatsApp Image 3.png']]);
    const [{ table, id, column, address }] = res.report.rows.nowhere;
    fs.writeFileSync(path.join(dir, 'accepted.json'), JSON.stringify({ rows: [{ table, id, column, address, reason: 'lost before', date: '2027-01-02', by: 'H' }] }));
    expect((await go('check', FORTH)).report.rows.nowhere).toHaveLength(1);
  });
  test('a login that may not see every row is "could not read", not "no rows"', async () => {
    db.tables.payments.how = { limited: true };
    expect(await go('copy', FORTH)).toMatchObject({ code: 2, text: expect.stringContaining('payments: could not read: this login may not see every row') });
    db.tables.payments.how = {};
    db.tables.sessions.columns = ['report'];
    expect(await go('check', FORTH)).toMatchObject({ code: 2, text: expect.stringContaining('sessions.session_notes is not in this database') });
  });
});

describe('criterion 7: the way back, and which way is open', () => {
  test('saved and replaced files arrive, a deleted one is extra, other kinds are left out, and nothing is deleted', async () => {
    place('manual-bookings', 'old.png', 'old');
    expect((await go('copy', FORTH)).code).toBe(0);
    await later();
    db.stage = 'switched';
    const { createS3Files } = require('../utils/s3Files');
    const s3 = createS3Files({ s3: mockS3, privateBucket: 'koott-private', publicBucket: 'koott-public', isPrivate: storage.isPrivateBucket, limitsOf: storage.limitsOf });
    await s3.put('manual-bookings', 'saved.png', Buffer.from('saved'), { contentType: 'image/png' });
    await s3.put('manual-bookings', 'old.png', Buffer.from('replaced'), { contentType: 'image/png', upsert: true });
    await s3.put('task-files', 't/a.pdf', Buffer.from('x'), { contentType: 'application/pdf' });
    await s3.remove('session-attachments', ['twice.png']);
    mockS3.state.calls = [];
    mockSupabase.state.calls = [];
    const res = await go('copy', BACK);
    mockNames.push(['manual-bookings', 'saved.png']);
    expect([mockSupabase.file('manual-bookings', 'saved.png').body.toString(), mockSupabase.file('manual-bookings', 'old.png').body.toString()]).toEqual(['saved', 'replaced']);
    expect([res.code, res.report.differences.extra.map((d) => d.name)]).toEqual([1, ['twice.png']]);
    expect(res.text).toContain('left out, not a folder of the old system: task-files in s3, 1 files');
    expect(mockS3.state.calls.map(([c]) => c)).not.toContain('DeleteObject');
    expect(mockS3.state.calls.map(([c]) => c)).not.toContain('PutObject');
    expect(mockSupabase.state.calls).not.toContain('remove');
    expect(mockSupabase.file('session-attachments', 'twice.png')).not.toBeNull();
  });

  test.each([
    ['switched', FORTH, /the new system has opened/], ['paused_back', FORTH, /the new system has opened/], ['before', BACK, /the new system is not open/], ['paused', BACK, /not open/], ['gone_back', BACK, /not open/],
    [null, BACK, /nothing says that the new system has opened/], ['a word', BACK, /nothing says/],
  ])('stage %s refuses %j', async (stage, way, why) => {
    db.stage = stage;
    expect(await go('copy', way)).toMatchObject({ code: 3, text: expect.stringMatching(why) });
    expect(mockS3.state.calls.length + mockSupabase.state.calls.length).toBe(0);
  });
  test.each([['before', FORTH], ['paused', FORTH], ['gone_back', FORTH], [null, FORTH], ['switched', BACK], ['paused_back', BACK]])('stage %s allows %j', async (stage, way) => {
    if (way === BACK) await go('copy', FORTH);
    db.stage = stage;
    expect((await go('copy', way)).code).toBe(0);
  });

  test('no stage, and S3 has a newer file: nothing at all is copied', async () => {
    db.stage = null;
    place('manual-bookings', 'n.png', 'old');
    putS3('manual-bookings', 'n.png', 'new', 'image/png', { created: new Date(Date.now() + 60000).toISOString() });
    expect(await go('copy', FORTH)).toMatchObject({ code: 3, text: expect.stringContaining('s3 has 1 newer files') });
    expect(mockS3.state.calls.map(([c]) => c)).not.toContain('PutObject');
    db.stage = 'before';
    const res = await go('copy', FORTH);
    expect(res.code).toBe(1);
    expect(res.text).toContain('the written side has a newer file');
    expect(inS3('manual-bookings').get('manual-bookings/n.png').body.toString()).toBe('new');
  });

  test('the new system opens while the copy runs: it ends there', async () => {
    const send = mockS3.send;
    let puts = 0;
    jest.spyOn(mockS3, 'send').mockImplementation((name, ...rest) => { if (name === 'PutObject') { puts += 1; if (puts === 3) db.stage = 'switched'; } return send(name, ...rest); });
    expect(await go('copy', FORTH)).toMatchObject({ code: 2, text: expect.stringContaining('the copy ended early: the new system has opened') });
    expect(puts).toBeLessThan(15);
  });

  test('a file on the repair list is shown, and the repair goes first', async () => {
    mockS3.state.mode = 'dead';
    expect((await storage.put('manual-bookings', 'held.png', Buffer.from('x'), { contentType: 'image/png' })).error).toBeNull();
    mockS3.state.mode = null;
    mockNames.push(['manual-bookings', 'held.png']);
    const held = await go('copy', FORTH);
    expect([held.code, held.report.differences.held, held.report.copy.left]).toEqual([1, [expect.objectContaining({ name: 'held.png', action: 'save' })], [{ folder: 'manual-bookings', name: 'held.png', reason: 'waiting' }]]);
    mockRows.clock.skip(200);
    expect(await storage.inBoth().repairDue(1000)).toEqual({ repaired: 1, failed: 0 });
    expect((await go('copy', FORTH)).code).toBe(0);
  });

  test('a repair waits for a copy that has the file', async () => {
    const { change_id: id } = await mockRows.begin('manual-bookings', 'twice.png', { action: 'copy' });
    expect(await storage.inBoth().repairDue(100)).toEqual({ repaired: 0, failed: 0 });
    await mockRows.finish('manual-bookings', 'twice.png', id, 'clear');
  });
});

test('files saved and replaced while it runs are copied and compared too', async () => {
  const send = mockS3.send;
  let puts = 0;
  jest.spyOn(mockS3, 'send').mockImplementation((name, ...rest) => {
    if (name === 'PutObject') { puts += 1; if (puts === 5) { place('manual-bookings', 'late.png', 'late'); place('session-attachments', 'empty.pdf', 'not empty now', 'application/pdf'); } }
    return send(name, ...rest);
  });
  expect((await go('copy', FORTH)).code).toBe(0);
  expect(inS3('manual-bookings').get('manual-bookings/late.png').body.toString()).toBe('late');
  expect(inS3('session-attachments').get('session-attachments/empty.pdf').body.toString()).toBe('not empty now');
});

test('a file that changes while the check reads it is read again', async () => {
  await go('copy', FORTH);
  const send = mockS3.send;
  let done = false;
  jest.spyOn(mockS3, 'send').mockImplementation(async (name, input, ...rest) => {
    const res = await send(name, input, ...rest);
    if (name === 'GetObject' && /manual-bookings\/twice/.test(input.Key) && !done) { done = true; await later(); place('manual-bookings', 'twice.png', 'newer'); }
    return res;
  });
  const res = await go('check', FORTH);
  expect([res.code, res.report.differences.changed.map((d) => d.name)]).toEqual([1, ['twice.png']]);
});

describe('who may be read and written', () => {
  const PROD = { NODE_ENV: 'production', KOOTT_ENV: 'production', DATABASE_URL: 'postgresql://x:x@db.example.test:5432/x', SUPABASE_URL: `https://${REF}.supabase.co`, S3_ENDPOINT: '', S3_ACCESS_KEY_ID: '', S3_SECRET_ACCESS_KEY: '' };
  const key = (role) => `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.x`;
  test.each([
    ['production written to, whatever is approved', PROD, BACK, ['--allow-production', '--read-production-files', REF], /never written to/],
    ['production read without its approval', PROD, FORTH, ['--allow-production'], /--read-production-files/],
    ['the approval for another project', PROD, FORTH, ['--allow-production', '--read-production-files', 'another'], /--read-production-files/],
    ['production without --allow-production', PROD, FORTH, ['--read-production-files', REF], /--allow-production/],
    ['production’s files while KOOTT_ENV says demo', { ...PROD, KOOTT_ENV: 'demo' }, FORTH, ['--read-production-files', REF], /production Supabase project/],
    ['another mode', { STORAGE_MODE: 's3' }, FORTH, [], /STORAGE_MODE must be both/],
    ['real S3 from a laptop', { S3_ENDPOINT: '', S3_ACCESS_KEY_ID: '', S3_SECRET_ACCESS_KEY: '' }, FORTH, [], /real S3 is not used from here/],
    ['no DATABASE_URL', { DATABASE_URL: '' }, FORTH, [], /DATABASE_URL is not set/],
    ['a key that sees only its own files', { SUPABASE_SERVICE_ROLE_KEY: key('anon') }, FORTH, [], /not a service-role key/],
    ['no direction', {}, [], [], /name the direction/],
    ['one store twice', {}, ['--from', 's3', '--to', 's3'], [], /name the direction/],
    ['an unknown argument', {}, FORTH, ['--delete'], /does not know/],
    ['an unknown folder', {}, FORTH, ['--expect', 'x=1'], /one of the seven/],
  ])('refused: %s', async (what, vars, way, more, why) => {
    Object.assign(process.env, vars);
    const res = await go('copy', way, more);
    expect([res.code, res.text]).toEqual([3, expect.stringMatching(why)]);
    expect(res.text).not.toContain(`${REF}.supabase.co`);
    expect(mockS3.state.calls.length + mockSupabase.state.calls.length).toBe(0);
  });
  test('with both approvals production is read, and the report says for which project', async () => {
    Object.assign(process.env, PROD, { SUPABASE_SERVICE_ROLE_KEY: key('service_role') });
    const res = await go('copy', FORTH, [...EMPTY, '--allow-production', '--read-production-files', REF]);
    expect([res.code, res.report.productionRead]).toEqual([0, REF]);
    expect(mockSupabase.state.calls.filter((c) => ['upload', 'remove'].includes(c))).toEqual([]);
  });
  test('in the image the report may not lie in the app’s own folder', async () => {
    Object.assign(process.env, PROD, { SUPABASE_SERVICE_ROLE_KEY: 'x' });
    const code = await run({ argv: ['copy', ...FORTH, '--allow-production', '--read-production-files', REF, '--reports', path.join(__dirname, '..', 'file-copy-reports')], out: (l) => out.push(l), Client: FakeClient });
    expect([code, out.join('\n')]).toEqual([3, expect.stringContaining('outside the app')]);
  });
});

test('several files at once, never more than the bound of bytes', async () => {
  const { eachOf, MAX_BYTES, AT_ONCE } = require('../scripts/file-copy/pool');
  let now = 0;
  let count = 0;
  const most = { bytes: 0, count: 0 };
  const sizes = Array.from({ length: 60 }, (_, i) => (i % 3 ? 15 * 1024 * 1024 : 1000));
  await eachOf([...sizes, null, 90 * 1024 * 1024], (s) => s, async (s) => {
    now += Math.min(s ?? MAX_BYTES, MAX_BYTES); count += 1;
    most.bytes = Math.max(most.bytes, now); most.count = Math.max(most.count, count);
    await later();
    now -= Math.min(s ?? MAX_BYTES, MAX_BYTES); count -= 1;
  });
  expect(most.bytes).toBeLessThanOrEqual(MAX_BYTES);
  expect(most.count).toBeLessThanOrEqual(AT_ONCE);
  expect(most.count).toBeGreaterThan(3);
});

test('a file too large to read is named, not read', async () => {
  const { LARGEST } = require('../scripts/file-copy/pool');
  mockSupabase.state.page = (page) => ({ ...page, objects: page.objects.map((e) => (e.name === 'twice.png' ? { ...e, metadata: { ...e.metadata, size: LARGEST + 1 } } : e)) });
  const res = await go('copy', FORTH);
  expect([res.code, res.report.copy.left.map((l) => l.reason)]).toEqual([2, ['large', 'large']]);
});

describe('the papers in S3, for a task whose disk is gone afterwards', () => {
  const PLACE = 'file-copy-reports/move';
  const HERE = { reports: `s3:${PLACE}` };
  const papers = () => [...mockS3.files('koott-private')].filter(([k]) => k.startsWith('file-copy-reports/'));
  const put = (name, content) => mockS3.files('koott-private').set(`${PLACE}/${name}`, { body: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)), at: new Date() });

  test('the report, what a person accepts, and the numbers of the last good run; none of it on disk, in Supabase, on the screen or in the comparison', async () => {
    const from = jest.spyOn(mockSupabase.client.storage, 'from');
    putS3('manual-bookings', 'a-secret-name.png', 'x');
    db.tables.payments.rows = [{ id: 'p1', receipt_url: '/api/files/manual-bookings/lost-secret.png' }];
    const first = await go('copy', FORTH, EMPTY, HERE);
    expect([first.code, first.report.differences.extra[0].name]).toEqual([1, 'a-secret-name.png']);
    expect(first.report).toMatchObject({ exit: 1, clean: false, faults: [], leftOut: [] });
    expect(first.report.unfinished).toBeUndefined();
    expect(first.text).toMatch(/Report with names: s3:file-copy-reports\/move\/report-[\w-]+-copy\.json in the private bucket$/);
    expect(first.text).not.toMatch(/secret/);
    papers().forEach(([, f]) => expect([f.type, f.cacheControl]).toEqual(['application/json', 'private, no-store']));

    const { folder, name, sha256, type } = first.report.differences.extra[0];
    const { table, id, column, address } = first.report.rows.nowhere[0];
    const said = { reason: 'looked at it', date: '2027-01-02', by: 'H' };
    put('accepted.json', { files: [{ folder, name, sha256, type, ...said }], rows: [{ table, id, column, address, ...said }] });
    const second = await go('check', FORTH, EMPTY, HERE);
    expect([second.code, second.text]).toEqual([0, expect.stringContaining('apart from 1 files and 1 rows a person accepted')]);

    const [, gone] = mockNames.find(([f]) => f === 'static');
    await mockSupabase.client.storage.from('static').remove([gone]);
    mockS3.files('koott-private').delete(`static/${gone}`);
    const third = await go('check', FORTH, EMPTY, HERE);
    expect([third.code, third.text]).toEqual([2, expect.stringMatching(/static: \d+ files, and \d+ at the last good run/)]);

    expect(fs.readdirSync(dir)).toEqual([]);
    expect(from.mock.calls.flat()).not.toContain('file-copy-reports');
    expect(papers().every(([k]) => k.startsWith(`${PLACE}/`))).toBe(true);
  });

  test('a row that points into the reports is one whose file is not there', async () => {
    put('report-1.json', '{}');
    db.tables.payments.rows = [{ id: 'p1', receipt_url: `/api/files/${PLACE}/report-1.json` }];
    expect((await go('copy', FORTH, EMPTY, HERE)).report.rows.nowhere).toHaveLength(1);
  });

  test.each(['s3', 'disk'])('killed in the middle (%s): what it had found so far is there', async (where) => {
    const reports = where === 's3' ? HERE.reports : dir;
    const texts = () => (where === 's3' ? papers().map(([k, f]) => [k, f.body.toString()]) : fs.readdirSync(dir).filter((f) => !f.startsWith('.')).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
    const seen = {};
    const look = (at) => { const found = Object.fromEntries(texts().map(([k, t]) => [/state/.test(k) ? 'state' : 'report', JSON.parse(t)])); seen[at] = found; };
    const { copyOne } = storage.inBoth();
    let n = 0;
    jest.spyOn(storage.inBoth(), 'copyOne').mockImplementation(async (...args) => {
      n += 1;
      if (n === 1) look('first');
      if (n === total()) { await new Promise((r) => { setTimeout(r, 200); }); look('copying'); }
      return n === 10 ? { data: null, error: { reason: 'file' } } : copyOne(...args);
    });
    const done = await go('copy', FORTH, EMPTY, { reports, keepEvery: 0.02 });
    expect(seen.first.report).toMatchObject({ unfinished: true, clean: false, action: 'copy' });
    expect(seen.copying.report).toMatchObject({ unfinished: true, clean: false, doing: 'copying' });
    expect(seen.copying.report.copy.copied).toBeGreaterThan(0);
    expect(seen.copying.report.copy.left).toContainEqual(expect.objectContaining({ reason: 'file', name: expect.any(String) }));
    expect(Object.keys(seen.copying.state.files).length).toBeGreaterThan(0);
    expect(done.code).toBe(1);
    expect(texts().filter(([k]) => /report-20/.test(k)).map(([, t]) => JSON.parse(t).unfinished)).toEqual([undefined]);
  });
  test('a note of the way that is still being saved never lands on the last report', async () => {
    const send = mockS3.send;
    const slow = () => new Promise((r) => { setTimeout(r, 150); });
    let notes = 0;
    jest.spyOn(mockS3, 'send').mockImplementation(async (name, input, ...rest) => { if (name === 'PutObject' && /reports.*report-/.test(input.Key) && JSON.parse(input.Body).unfinished && (notes += 1) > 1) await slow(); return send(name, input, ...rest); });
    // From the last file on, one is always being saved.
    const { waitingRepairs } = storage.inBoth();
    jest.spyOn(storage.inBoth(), 'waitingRepairs').mockImplementation(async () => { const n = notes; while (notes === n) await new Promise((r) => { setTimeout(r, 2); }); return waitingRepairs(); });
    expect((await go('check', FORTH, EMPTY, { ...HERE, keepEvery: 0.01 })).report.unfinished).toBeUndefined();
    await slow(); await slow();
    expect(JSON.parse(papers().find(([k]) => /report-/.test(k))[1].body).unfinished).toBeUndefined();
  });
  test('killed while it compares: the differences read so far are named', async () => {
    putS3('manual-bookings', 'only-here.png', 'x');
    let at;
    const { client } = mockSupabase;
    const { from } = client.storage;
    jest.spyOn(client.storage, 'from').mockImplementation((f) => { const b = from(f); const { download } = b; if (f === 'static') b.download = async function slow(...a) { await new Promise((r) => { setTimeout(r, 200); }); at = at || JSON.parse(papers().find(([k]) => /report-/.test(k))[1].body.toString()); return download.apply(this, a); }; return b; });
    await go('check', FORTH, EMPTY, { ...HERE, keepEvery: 0.02 });
    expect(at).toMatchObject({ unfinished: true, doing: 'checking' });
    expect(at.check.notTheSame).toContainEqual(expect.objectContaining({ name: 'only-here.png', supabase: null }));
  });

  test.each([['PutObject', 'the report cannot be written'], ['GetObject', 'state-']])('S3 refuses %s of the papers: nothing begins', async (call, why) => {
    const send = mockS3.send;
    jest.spyOn(mockS3, 'send').mockImplementation((name, input, ...rest) => { if (name === call && /^file-copy-reports/.test(input.Key)) throw Object.assign(new Error('a-secret-name.png'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); return send(name, input, ...rest); });
    const res = await go('copy', FORTH, EMPTY, HERE);
    expect([res.code, res.text]).toEqual([3, expect.stringMatching(new RegExp(`Refusing: ${why}.*in S3 \\(AccessDenied, 403\\)`))]);
    expect(res.text).not.toContain('secret');
    expect(mockS3.state.calls.filter(([c]) => c === 'PutObject')).toEqual([]);
  });
  test('one failed answer is asked again; a last report that is not saved is never "clean"', async () => {
    const send = mockS3.send;
    const refusing = (when) => (name, input, ...rest) => { if (name === 'PutObject' && /reports.*report-/.test(input.Key) && when()) throw Object.assign(new Error('x'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } }); return send(name, input, ...rest); };
    let left = 2;
    jest.spyOn(mockS3, 'send').mockImplementation(refusing(() => { left -= 1; return left >= 0; }));
    expect((await go('copy', FORTH, EMPTY, HERE)).code).toBe(0);
    let begun = false;
    mockS3.send.mockImplementation(refusing(() => { const was = begun; begun = true; return was; }));
    const res = await go('check', FORTH, EMPTY, HERE);
    expect([res.code, res.text]).toEqual([2, expect.stringContaining('COULD NOT COMPARE: the report cannot be written in S3 (SlowDown, 503)')]);
    expect(res.text).not.toMatch(/^CLEAN/m);
  });
  test('accepted.json that is not JSON is refused', async () => {
    put('accepted.json', 'no');
    expect(await go('check', FORTH, EMPTY, HERE)).toMatchObject({ code: 3, text: expect.stringContaining('accepted.json of --reports is not JSON') });
  });
  test.each(['s3:', 's3://koott-private/x', 's3:file-copy-reports', 's3:file-copy-reports/', 's3:file-copy-reports/a/b', 's3:file-copy-reports/..', 's3:manual-bookings/x', 'S3:file-copy-reports/x'])('%s is no place for them', async (reports) => {
    expect(await go('copy', FORTH, EMPTY, { reports })).toMatchObject({ code: 3, text: expect.stringContaining('--reports in S3 is s3:file-copy-reports/<name>') });
    expect(papers()).toEqual([]);
  });
});
