/**
 * Story 11.2, requirements 4, 5 and 6 (SB-10; AD-17, AD-20): session attachments and payment
 * proofs are private.
 *
 *   GET /api/files/:bucket/:key          401 signed out; 403 for a role whose screens don't open
 *                                        the bucket; 404 for a missing key or any other bucket;
 *                                        else 302 to a signed link of at most 300 s; always
 *                                        Cache-Control: private, no-store; each opening audited
 *                                        (attachments: clinical-read; proofs: personal-data)
 *   /api/images/<private bucket>/<key>   308 to /api/files/<bucket>/<key>, no file, no public cache
 *   /api/images/<public bucket>/<key>    served as today, cache header included
 *   uploads                              therapist and admin / Operations uploads land in the
 *                                        private bucket (created private) and answer /api/files/…
 *   task files, staff documents          the open endpoints also send private, no-store
 *
 * The real server.js app on the in-memory fake Supabase (storage included). No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const { globalCache } = require('../utils/cache');
const { A, CLASSES, classOf } = require('../utils/auditActions');

const id = (n) => `0e2e1500-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = {
  client: id(1), therapist: id(2), superadmin: id(3), admin: id(4), operations: id(5),
  hr: id(6), marketing: id(7), finance: id(8), staff: id(9),
};
const ROLE = {
  client: 'client', therapist: 'psychologist', superadmin: 'superadmin', admin: 'admin', operations: 'operations',
  hr: 'hr', marketing: 'marketing', finance: 'finance', staff: 'staff',
};
const WHO = Object.keys(P);
const ATTACHMENT = 'b6a1c0de-0000-4000-8000-000000000001.pdf';
const PROOF = 'b6a1c0de-0000-4000-8000-000000000002.png';
const PUBLIC_PIC = 'b6a1c0de-0000-4000-8000-000000000003.png';
// File bytes: never in an answer body or an audit entry.
const BYTES = /FILE-BYTES/;

const ALLOWED = {
  'session-attachments': ['therapist', 'admin', 'superadmin', 'operations'],
  'manual-bookings': ['finance', 'admin', 'superadmin', 'operations'],
};
const KEY = { 'session-attachments': ATTACHMENT, 'manual-bookings': PROOF };

function seed() {
  fake.reset({
    users: WHO.filter((w) => !['therapist'].includes(w)).map((w) => ({ id: P[w], email: `${w}@e2e.test`, role: ROLE[w], is_active: true })),
    clients: [{ id: id(11), user_id: P.client, first_name: 'C', last_name: 'One' }],
    psychologists: [{ id: P.therapist, first_name: 'T', last_name: 'One', email: 't@e2e.test', is_active: true }],
    sessions: [{ id: id(41), psychologist_id: P.therapist, report: `x\n\n--- Operation Attachments ---\n- [a.pdf]: https://old.example.test/files/session-attachments/${ATTACHMENT}` }],
    tasks: [{ id: id(21), title: 'Task', created_by_type: 'user', created_by_id: P.admin, assignee_type: 'user', assignee_id: P.admin, status: 'todo' }],
    staff_documents: [{ id: id(31), person_type: 'user', person_id: P.hr, title: 'Licence', kind: 'other', file_path: `user-${P.hr}/abcd__licence.pdf`, uploaded_by: P.hr }],
  });
  fake.seedStorage({
    'session-attachments': { public: false, objects: { [ATTACHMENT]: 'FILE-BYTES attachment' } },
    'manual-bookings': { public: false, objects: { [PROOF]: 'FILE-BYTES proof' } },
    'profile-pictures': { public: true, objects: { [PUBLIC_PIC]: 'public picture' } },
    'task-files': { public: false, objects: { [`${id(21)}/abcd__plan.pdf`]: 'FILE-BYTES task' } },
    'staff-documents': { public: false, objects: { [`user-${P.hr}/abcd__licence.pdf`]: 'FILE-BYTES doc' } },
  });
}
beforeEach(() => { seed(); globalCache.clear(); });

const tokens = {};
const tokenOf = (who) => (tokens[who] = tokens[who] || jwt.sign({ userId: P[who], role: ROLE[who], iat_ms: Date.now(), jti: `${who}-files` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }));
let ip = 10;
const as = (method, path, who) => {
  let r = request(srv)[method](path).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `198.51.100.${(ip = ip >= 250 ? 10 : ip + 1)}`);
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  return r.redirects(0);
};
const entries = () => fake.rows('audit_logs');
async function eventually(test) {
  for (let i = 0; i < 50 && !test(); i += 1) await new Promise((r) => { setTimeout(r, 10); }); // eslint-disable-line no-await-in-loop
}

describe('the opening cannot be written down: the file opens, and no log line names it (parallel AWS story 3.1)', () => {
  const { supabaseAdmin } = require('../config/supabase');
  afterEach(() => jest.restoreAllMocks());
  /** What Postgres and PostgREST say can repeat the row. */
  const failure = (code, key) => ({ code, message: `refused: "${key}" (user_id)`, details: `Failing row contains (x, ${key})` });
  const cells = Object.keys(KEY).flatMap((bucket) => ['57014', '42P01', '23502', 'thrown'].map((code) => [bucket, code]));
  test.each(cells)('%s, %s', async (bucket, code) => {
    const key = KEY[bucket];
    const said = [];
    ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation((...a) => { said.push(require('util').format(...a)); }));
    [process.stdout, process.stderr].forEach((out) => jest.spyOn(out, 'write').mockImplementation((t) => { said.push(String(t)); return true; }));
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    let row;
    jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => (table !== 'audit_logs' ? from(table) : {
      insert: async ([r]) => {
        row = r;
        if (code === 'thrown') throw Object.assign(new Error(`no answer for ${key}`), { code: 'ECONNRESET' });
        return { error: failure(code, key) };
      },
    }));
    const res = await as('get', `/api/files/${bucket}/${key}`, 'operations');
    jest.restoreAllMocks();
    expect(res.status).toBe(302);
    expect(row).toMatchObject({ resource_id: key, endpoint: `/${bucket}/${key}` }); // the row itself is as before
    const text = said.join('\n');
    expect(text).toContain(`/${bucket}/[file]`); // it is still said, with its folder
    expect(text).not.toContain(key.slice(0, key.indexOf('.')));
  });

  test('another record keeps its id in the log', async () => {
    const said = [];
    jest.spyOn(console, 'error').mockImplementation((...a) => { said.push(a.join(' ')); });
    fake.failNext('audit_logs', 'insert', { code: '57014', message: 'made up' });
    await require('../utils/auditLogger').logAction({ userRole: 'admin', action: A.UPDATE_USER_ROLE, resource: 'user', resourceId: id(1), endpoint: `/users/${id(1)}` });
    expect(said.join('\n')).toContain(`"resource_id": "${id(1)}"`);
    expect(said.join('\n')).toContain('audit log: made up');
  });
});

describe('GET /api/files/:bucket/:key', () => {
  test.each(Object.keys(ALLOWED))('%s: signed out → 401, no-store', async (bucket) => {
    const res = await as('get', `/api/files/${bucket}/${KEY[bucket]}`);
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers.location).toBeUndefined();
  });

  const cells = Object.keys(ALLOWED).flatMap((bucket) => WHO.map((who) => [bucket, who, ALLOWED[bucket].includes(who)]));
  test.each(cells)('%s as %s → allowed: %s', async (bucket, who, allowed) => {
    const res = await as('get', `/api/files/${bucket}/${KEY[bucket]}`, who);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.text || '').not.toMatch(BYTES);
    if (!allowed) {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ success: false, code: 'FORBIDDEN' });
      expect(res.headers.location).toBeUndefined();
      return;
    }
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.location);
    expect(loc.pathname).toBe(`/storage/v1/object/sign/${bucket}/${KEY[bucket]}`);
    expect(Number(loc.searchParams.get('expires_in'))).toBeLessThanOrEqual(300);
  });

  describe('a therapist opens only the attachments of their own sessions', () => {
    const open = () => as('get', `/api/files/session-attachments/${ATTACHMENT}`, 'therapist');
    const other = (extra) => ({ id: id(42), psychologist_id: id(43), ...extra });
    const mine = () => fake.table('sessions')[0];
    const line = `- [a.pdf]: /api/files/session-attachments/${ATTACHMENT}`;
    test.each([
      ['named only in session_notes, as in old sessions', () => Object.assign(mine(), { report: null, session_notes: `n\n\n--- Report ---\n${line}\n` }), 302],
      ['in another therapist\'s session', () => Object.assign(mine(), { psychologist_id: id(43) }), 404],
      ['in no session', () => Object.assign(mine(), { report: 'none' }), 404],
      ['copied from another therapist\'s session into their own', () => fake.table('sessions').push(other({ report: line })), 404],
      ['a longer name that begins the same', () => Object.assign(mine(), { report: `${line}.exe` }), 404],
    ])('%s', async (_n, arrange, status) => {
      arrange();
      const res = await open();
      expect(res.status).toBe(status);
      expect(Boolean(res.headers.location)).toBe(status === 302);
    });
    test('the sessions cannot be read: 500, not opened', async () => {
      fake.failNext('sessions', 'select', { message: 'down' });
      expect((await open()).status).toBe(500);
    });
  });

  test('a missing key → 404; a path that climbs out → 404', async () => {
    expect((await as('get', '/api/files/session-attachments/no-such-file.pdf', 'operations')).status).toBe(404);
    expect((await as('get', '/api/files/manual-bookings/..%2Fprofile-pictures%2Fx.png', 'finance')).status).toBe(404);
    expect((await as('get', '/api/files/manual-bookings/', 'finance')).status).toBe(404);
  });

  test.each(['profile-pictures', 'task-files', 'staff-documents', 'logs', 'nope'])('any other bucket (%s) → 404', async (bucket) => {
    const res = await as('get', `/api/files/${bucket}/${PUBLIC_PIC}`, 'superadmin');
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  test('each opening writes one entry, in its class, without the file', async () => {
    await as('get', `/api/files/session-attachments/${ATTACHMENT}`, 'operations');
    await as('get', `/api/files/manual-bookings/${PROOF}`, 'finance');
    await eventually(() => entries().length >= 2);
    const att = entries().filter((e) => e.action === A.SESSION_ATTACHMENT_OPENED);
    const proof = entries().filter((e) => e.action === A.PAYMENT_PROOF_OPENED);
    expect(att).toHaveLength(1);
    expect(proof).toHaveLength(1);
    expect(classOf(A.SESSION_ATTACHMENT_OPENED)).toBe(CLASSES.CLINICAL_READ);
    expect(classOf(A.PAYMENT_PROOF_OPENED)).toBe(CLASSES.PERSONAL_DATA);
    expect(JSON.stringify(entries())).not.toMatch(BYTES);
    expect(JSON.stringify(att[0])).toContain(ATTACHMENT);
  });

  test('a refused or missing opening writes no entry', async () => {
    await as('get', `/api/files/session-attachments/${ATTACHMENT}`, 'marketing');
    await as('get', '/api/files/manual-bookings/missing.png', 'finance');
    await as('get', `/api/files/manual-bookings/${PROOF}`);
    await new Promise((r) => { setTimeout(r, 30); });
    expect(entries().filter((e) => [A.SESSION_ATTACHMENT_OPENED, A.PAYMENT_PROOF_OPENED].includes(e.action))).toHaveLength(0);
  });
});

describe('the image proxy', () => {
  test.each(Object.keys(ALLOWED))('/api/images/%s/<key> → 308 to /api/files, no file, no public cache', async (bucket) => {
    for (const who of [undefined, 'operations']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await as('get', `/api/images/${bucket}/${KEY[bucket]}`, who);
      expect(res.status).toBe(308);
      expect(res.headers.location).toBe(`/api/files/${bucket}/${KEY[bucket]}`);
      expect(res.headers['cache-control'] || '').not.toMatch(/public|max-age/);
      expect(res.text || '').not.toMatch(BYTES);
    }
    // HEAD: __tests__/imageParts.test.js
  });

  test('a stored link opens only for a signed-in, allowed person', async () => {
    const hop = await as('get', `/api/images/session-attachments/${ATTACHMENT}`);
    expect((await as('get', hop.headers.location)).status).toBe(401);
    expect((await as('get', hop.headers.location, 'marketing')).status).toBe(403);
    expect((await as('get', hop.headers.location, 'operations')).status).toBe(302);
  });

  test('public buckets are served as today, cache header included', async () => {
    const res = await as('get', `/api/images/profile-pictures/${PUBLIC_PIC}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
    expect(Buffer.from(res.body).toString()).toBe('public picture');
  });

  test('an unknown bucket is still 403; a missing public file 404', async () => {
    expect((await as('get', '/api/images/task-files/x.pdf')).status).toBe(403);
    expect((await as('get', '/api/images/profile-pictures/missing.png')).status).toBe(404);
  });
});

describe('new attachments and proofs are private from the start', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const post = (path, who, fields, file) => {
    let r = request(srv).post(path).set('Origin', 'http://localhost:3000').set('Authorization', `Bearer ${tokenOf(who)}`);
    Object.entries(fields || {}).forEach(([k, v]) => { r = r.field(k, v); });
    return r.attach('file', file.buf, { filename: file.name, contentType: file.type });
  };

  test('therapist upload: lands in session-attachments, created private, answers /api/files/…', async () => {
    fake.reset({ psychologists: [{ id: P.therapist, first_name: 'T', last_name: 'One', email: 't@e2e.test', is_active: true }] });
    const res = await post('/api/psychologists/upload/file', 'therapist', {}, { buf: Buffer.from('%PDF-1.4 x'), name: 'കുറിപ്പ്.pdf', type: 'application/pdf' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, bucket: 'session-attachments', filename: 'കുറിപ്പ്.pdf' });
    expect(res.body.url).toBe(`/api/files/session-attachments/${res.body.path}`);
    expect(fake.bucket('session-attachments').public).toBe(false);
    expect(fake.bucket('session-attachments').objects.has(res.body.path)).toBe(true);
  });

  test.each([['admin', 'session-attachments'], ['operations', 'session-attachments'], ['admin', 'manual-bookings'], ['operations', 'manual-bookings']])(
    '%s upload to %s: private bucket, /api/files/… url',
    async (who, bucket) => {
      fake.reset({ users: [{ id: P[who], email: `${who}@e2e.test`, role: ROLE[who], is_active: true }] });
      const res = await post('/api/admin/upload/image', who, { bucket }, { buf: PNG, name: 'proof.png', type: 'image/png' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, bucket });
      expect(res.body.url).toBe(`/api/files/${bucket}/${res.body.path}`);
      expect(fake.bucket(bucket).public).toBe(false);
      expect(fake.bucket('profile-pictures')).toBeUndefined();
    },
  );

  // "Mark complete" attaches files, "Transfer" a receipt: the same kinds as on the therapist's form.
  test.each(['session-attachments', 'manual-bookings'])('staff attach a PDF, a Word file and a text to %s, under their own names, and it opens', async (bucket) => {
    fake.reset({ users: ['admin', 'operations'].map((w) => ({ id: P[w], email: `${w}@e2e.test`, role: ROLE[w], is_active: true })) });
    const FILES = [['plan.pdf', 'application/pdf', '.pdf'], ['a.doc', 'application/msword', '.doc'], ['notes.TXT', 'text/plain', '.txt'],
      ['b.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'], ['page.html', 'text/plain', '.bin'], ['photo.png', 'image/png', '.png'], ['കുറിപ്പ് 1.pdf', 'application/pdf', '.pdf']];
    for (const [name, type, ext] of FILES) {
      const res = await post('/api/admin/upload/image', 'operations', { bucket }, { buf: PNG, name, type });
      expect([name, res.status, res.body.filename, res.body.path?.slice(36)]).toEqual([name, 200, name, ext]);
      expect(res.body.path).toMatch(/^[0-9a-f-]{36}\./);
      expect((await as('get', res.body.url, 'admin')).status).toBe(302);
    }
    expect(fake.bucket(bucket).allowed_mime_types).toContain('application/pdf');
    const zip = await post('/api/admin/upload/image', 'operations', { bucket }, { buf: PNG, name: 'a.zip', type: 'application/zip' });
    expect([zip.status, zip.body.code, zip.body.message]).toEqual([400, 'UNSUPPORTED_FILE_TYPE', 'Only images, PDFs, DOC, DOCX, and TXT files are allowed']);
  });

  test('public folders take pictures alone, also when the folder comes after the file or is not one of ours', async () => {
    const send = (bucket) => request(srv).post('/api/admin/upload/image').set('Origin', 'http://localhost:3000').set('Authorization', `Bearer ${tokenOf('admin')}`)
      .attach('file', PNG, { filename: 'a.pdf', contentType: 'application/pdf' }).field('bucket', bucket);
    for (const bucket of ['blog-images', 'profile-pictures', 'task-files', 'nowhere']) {
      const res = await send(bucket);
      expect([bucket, res.status, res.body.code]).toEqual([bucket, 400, 'UNSUPPORTED_FILE_TYPE']);
    }
    expect((await send('manual-bookings')).status).toBe(200);
    expect(fake.bucket('blog-images')).toBeUndefined();
    const pic = await post('/api/admin/upload/image', 'admin', { bucket: 'blog-images' }, { buf: PNG, name: 'b.png', type: 'image/png' });
    expect(pic.body.filename).toBe(pic.body.path);
  });

  test('a private bucket still public on this project (as local manual-bookings was): the answer is /api/files all the same', async () => {
    fake.seedStorage({ 'manual-bookings': { public: true } });
    const res = await post('/api/admin/upload/image', 'admin', { bucket: 'manual-bookings' }, { buf: PNG, name: 'p.png', type: 'image/png' });
    expect(res.body.url).toMatch(/^\/api\/files\/manual-bookings\//);
  });

  test('public media keep their /api/images url; Operations may upload only to the private buckets', async () => {
    const pic = await post('/api/admin/upload/image', 'marketing', { bucket: 'blog-images' }, { buf: PNG, name: 'b.png', type: 'image/png' });
    expect(pic.status).toBe(200);
    expect(pic.body.url).toMatch(/^\/api\/images\/blog-images\//);
    const ops = await post('/api/admin/upload/image', 'operations', { bucket: 'profile-pictures' }, { buf: PNG, name: 'b.png', type: 'image/png' });
    expect(ops.status).toBe(403);
  });
});

describe('task files and staff documents keep their answers, now never cached', () => {
  test('task attachment open: { url } with private, no-store', async () => {
    const res = await as('get', `/api/tasks/${id(21)}/attachments/abcd__plan.pdf`, 'admin');
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/\/storage\/v1\/object\/sign\/task-files\//);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  test('staff document open: { url } with private, no-store', async () => {
    const res = await as('get', `/api/documents/${id(31)}/file`, 'hr');
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/\/storage\/v1\/object\/sign\/staff-documents\//);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
});
