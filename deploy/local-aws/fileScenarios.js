/**
 * What must hold for files in three modes (parallel AWS story 3.1), as steps that run twice: in Jest
 * on stand-ins (__tests__/filesInBoth.test.js), and by filesFlow.js on a real Postgres, a real
 * Supabase storage and LocalStack's S3. Each scenario gets `on`:
 *
 *   on.files(mode)                utils/storage.js's calls in that mode ('supabase' | 'both' | 's3')
 *   on.fault(store, how)          's3' | 'supabase'; how: 'refuse' | 'hang' | 'dead' | 'late' (only a save gets
 *                                 no answer; S3 has kept it all the same) | 'cut' (S3 only: a save is kept, then the
 *                                 line is cut) | null (works again)
 *   on.stored(store, folder, key) straight from the store, whatever the fault: { text, type } or null
 *   on.place(store, folder, key, text, type)   straight into the store; text null takes it away
 *   on.rows                       utils/fileRepairs.js
 *   on.list()                     every row of file_repairs
 *   on.skip(seconds)              that much time passes for the rows
 *   on.dropRows(name)             that call to the database fails from now on (null: none)
 *   on.id()                       a new name, so no scenario meets another's files
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');

const PNG = 'image/png';
/** The nine kinds: folder, key, type, and how its caller saves it. */
const KINDS = Object.freeze([
  ['blog picture', 'blog-images', (id) => `blog-${id}.png`, PNG, { cacheControl: '3600' }],
  ['counselling picture', 'counselling-images', (id) => `page-${id}-hero.png`, PNG, { cacheControl: '3600', upsert: true }],
  ['profile picture', 'profile-pictures', (id) => `${id}.png`, PNG, {}],
  ['event material', 'event-materials', (id) => `${id}.pdf`, 'application/pdf', {}],
  ['voice intro', 'therapist-voice', (id) => `${id}.mp3`, 'audio/mpeg', { cacheControl: '31536000' }],
  ['session attachment', 'session-attachments', (id) => `${id}.pdf`, 'application/pdf', {}],
  ['payment proof', 'manual-bookings', (id) => `2027/${id}.png`, PNG, {}],
  ['task file', 'task-files', (id) => `${id}/1a2b3c4d__plan 1 + 2.pdf`, 'application/pdf', {}],
  ['staff document', 'staff-documents', (id) => `user-${id}/1a2b3c4d__contract (new).pdf`, 'application/pdf', {}],
]);
const MIRRORED = ['blog-images', 'counselling-images', 'profile-pictures', 'event-materials', 'session-attachments', 'manual-bookings'];
const STORES = ['s3', 'supabase'];
const other = (store) => STORES.find((s) => s !== store);
const BOOKING = 'manual-bookings';

const save = (files, folder, key, text, more = {}) => files.put(folder, key, Buffer.from(text), { contentType: PNG, ...more });
const textOf = async (files, folder, key) => {
  const { data, error } = await files.download(folder, key);
  return error ? null : Buffer.from(await data.arrayBuffer()).toString();
};
const works = (res, what) => assert.equal(res.error, null, `${what}: ${res.error && res.error.message}`);
const rowFor = async (on, key) => (await on.list()).find((r) => r.key === key) || null;
/** The job, as often as it takes for everything that is due. */
const repair = (on) => on.files('both').repairDue(20000);
/** Both stores hold exactly this (null: nothing), and no row is left. */
async function bothHold(on, folder, key, text, type = PNG) {
  for (const s of STORES) {
    const got = await on.stored(s, folder, key);
    if (text === null) assert.equal(got, null, `${s} still has the file`);
    else assert.deepEqual(got, { text, type }, `${s} holds something else`);
  }
  assert.equal(await rowFor(on, key), null, 'its row is still there');
}

const SCENARIOS = [];
const scenario = (name, run) => SCENARIOS.push({ name, run });

// ── Criterion 2: 3 modes x 9 kinds x 4 actions ───────────────────────────────────────────────
for (const mode of ['supabase', 'both', 's3']) {
  for (const [kind, folder, keyOf, type, how] of KINDS) {
    scenario(`table: ${mode}, ${kind}: saved, opened, listed, deleted`, async (on) => {
      const files = on.files(mode);
      const key = keyOf(on.id());
      const text = `the content of a ${kind}`;
      const saved = await files.put(folder, key, Buffer.from(text), { contentType: type, upsert: false, ...how, create: { public: !on.isPrivate(folder) } });
      works(saved, 'save');
      assert.equal(saved.data.path, key);

      const opened = await files.download(folder, key);
      works(opened, 'open');
      assert.equal(Buffer.from(await opened.data.arrayBuffer()).toString(), text);
      assert.equal(opened.data.type, type);

      const again = await files.put(folder, key, Buffer.from('second'), { contentType: type, upsert: false, ...how });
      if (how.upsert) { works(again, 'replace'); assert.equal(await textOf(files, folder, key), 'second'); } else {
        assert.match(again.error.message, /already exists/i);
        assert.equal(String(again.error.statusCode), '409');
        assert.equal(await textOf(files, folder, key), text);
      }

      const cut = key.lastIndexOf('/');
      const listed = await files.list(folder, key.slice(0, Math.max(cut, 0)), { limit: 1000, sortBy: { column: 'created_at', order: 'asc' } });
      works(listed, 'list');
      const mine = listed.data.filter((f) => f.name === key.slice(cut + 1));
      assert.equal(mine.length, 1);
      assert.ok(mine[0].id && !Number.isNaN(Date.parse(mine[0].created_at)));
      assert.equal(mine[0].metadata.size, how.upsert ? 6 : text.length);
      assert.equal(mine[0].metadata.mimetype, type);

      const link = await files.signedUrl(folder, key, 300);
      works(link, 'link');
      assert.equal((await on.visit(link.url)).status, 200);

      works(await files.remove(folder, [key]), 'delete');
      const gone = await files.download(folder, key);
      assert.equal(gone.data, null);
      assert.ok((await files.signedUrl(folder, key, 60)).url === null);
      for (const s of STORES) assert.equal(await on.stored(s, folder, key), null, `${s} still has it`);
      assert.equal((await on.list()).filter((r) => r.key === key).length, 0);
    });
  }

  scenario(`read piece by piece: ${mode}, a picture and a sound`, async (on) => {
    const files = on.files(mode);
    const body = crypto.randomBytes(3000);
    for (const [folder, key, type] of [['blog-images', `${on.id()} a+b.png`, PNG], ['therapist-voice', `${on.id()}.mp3`, 'audio/mpeg']]) {
      works(await files.put(folder, key, body, { contentType: type, create: { public: true } }), 'save');
      const { data: file, error } = await files.parts(folder, key);
      works({ error }, 'parts');
      assert.equal(file.size, 3000);
      assert.match(file.etag, /^"[^"]+"$/);
      for (const [start, end] of [[0, 0], [0, 1], [1000, 1999], [2999, 2999], [0, 2999]]) {
        const piece = await file.read(start, end);
        works(piece, `${start}-${end}`);
        assert.ok(piece.data.equals(body.subarray(start, end + 1)), `${start}-${end} is something else`);
      }
      works(await files.put(folder, key, Buffer.alloc(3000, 1), { contentType: type, upsert: true }), 'replace');
      assert.ok((await file.read(0, 10)).error, 'a piece of the new file was given as one of the old');
      works(await files.remove(folder, [key]), 'delete');
      assert.equal((await files.parts(folder, key)).data, null);
    }
  });

  scenario(`table: ${mode}: the size and type limits of a folder hold`, async (on) => {
    const files = on.files(mode);
    const key = `${on.id()}.png`;
    const big = await files.put(BOOKING, key, Buffer.alloc(15 * 1024 * 1024 + 1), { contentType: PNG });
    assert.equal(String(big.error.statusCode), '413');
    const wrong = await files.put(BOOKING, key, Buffer.from('x'), { contentType: 'text/html' });
    assert.equal(String(wrong.error.statusCode), '415');
    for (const s of STORES) assert.equal(await on.stored(s, BOOKING, key), null);
    assert.equal(await rowFor(on, key), null);
  });
}

scenario('read piece by piece in both: from the store that has the last version, and from the other when one is down', async (on) => {
  const files = on.files('both');
  const key = `page-${on.id()}.png`;
  const first = async () => { const { data } = await files.parts('counselling-images', key); return data && (await data.read(0, 2)).data?.toString(); };
  works(await save(files, 'counselling-images', key, 'old', { upsert: true }), 'first save');
  for (const store of STORES) {
    on.fault(store, 'dead');
    assert.equal(await first(), 'old', `${store} is down`);
    on.fault(store, null);
  }
  on.fault('supabase', 'dead');
  works(await save(files, 'counselling-images', key, 'new', { upsert: true }), 'replace');
  on.fault('supabase', null);
  assert.equal(await first(), 'new');
  on.fault('s3', 'dead');
  assert.equal(await first(), null, 'the old version was given');
  on.fault('s3', null);
});

// ── Criteria 3 and 4: one store down, then repaired ──────────────────────────────────────────
for (const store of STORES) {
  for (const how of ['refuse', 'hang', 'dead']) {
    scenario(`one store down: ${store} (${how}): saved at once, written down, and copied when it is back`, async (on) => {
      const files = on.files('both');
      const key = `2027/${on.id()} a (b)+1.png`;
      on.fault(store, how);
      const from = Date.now();
      const res = await save(files, BOOKING, key, 'v1');
      works(res, 'save');
      assert.ok(Date.now() - from < on.extra, `it took ${Date.now() - from} ms`);
      const row = await rowFor(on, key);
      assert.equal(row[store], 'waiting');
      assert.equal(row[other(store)], 'done');
      assert.equal(await textOf(files, BOOKING, key), 'v1');
      await on.skip(200);
      assert.equal((await repair(on)).repaired, 0, 'the store is still down');
      assert.equal((await rowFor(on, key)).failures, 1);
      on.fault(store, null);
      await on.skip(4000);
      assert.equal((await repair(on)).repaired, 1);
      await bothHold(on, BOOKING, key, 'v1');
    });

    scenario(`replaced while ${store} is down (${how}): the new version opens, and the old one never comes back`, async (on) => {
      const files = on.files('both');
      const key = `page-${on.id()}.png`;
      works(await save(files, 'counselling-images', key, 'old', { upsert: true }), 'first save');
      on.fault(store, how);
      works(await save(files, 'counselling-images', key, 'new version', { upsert: true }), 'replace');
      on.fault(store, null);
      assert.equal(await textOf(files, 'counselling-images', key), 'new version');
      on.fault(other(store), 'dead'); // only the store with the old version answers
      const opened = await files.download('counselling-images', key);
      assert.equal(opened.data, null);
      assert.doesNotMatch(opened.error.message, /not found/i);
      on.fault(other(store), null);
      await on.skip(200);
      await repair(on);
      await bothHold(on, 'counselling-images', key, 'new version');
    });

    scenario(`deleted while ${store} is down (${how}): it stays deleted, and the job finishes it`, async (on) => {
      const files = on.files('both');
      const key = `2027/${on.id()}.png`;
      works(await save(files, BOOKING, key, 'v1'), 'save');
      on.fault(store, how);
      works(await files.remove(BOOKING, [key]), 'delete');
      on.fault(store, null);
      assert.deepEqual(await on.stored(store, BOOKING, key), { text: 'v1', type: PNG });
      assert.equal(await textOf(files, BOOKING, key), null);
      assert.equal((await files.signedUrl(BOOKING, key, 60)).url, null);
      assert.equal((await files.list(BOOKING, '2027', { limit: 1000 })).data.some((f) => key.endsWith(f.name)), false);
      await on.skip(200);
      await repair(on);
      await bothHold(on, BOOKING, key, null);
    });

    scenario(`deleted while ${store} is down (${how}), then saved again under the same name: the new file is kept`, async (on) => {
      const files = on.files('both');
      const key = `2027/${on.id()}.png`;
      works(await save(files, BOOKING, key, 'v1'), 'save');
      on.fault(store, how);
      works(await files.remove(BOOKING, [key]), 'delete');
      on.fault(store, null);
      works(await save(files, BOOKING, key, 'v2'), 'save again');
      assert.equal(await textOf(files, BOOKING, key), 'v2');
      await on.skip(200);
      await repair(on);
      await bothHold(on, BOOKING, key, 'v2');
    });
  }
}

scenario('both stores down: the upload fails, and nothing is left', async (on) => {
  const files = on.files('both');
  for (const how of ['refuse', 'dead', 'hang']) {
    const key = `2027/${on.id()}.png`;
    STORES.forEach((s) => on.fault(s, how));
    const res = await save(files, BOOKING, key, 'v1');
    assert.equal(res.data, null);
    assert.ok(res.error.message);
    STORES.forEach((s) => on.fault(s, null));
    await bothHold(on, BOOKING, key, null);
  }
});

scenario('both stores down while replacing or deleting: the old file is as it was', async (on) => {
  const files = on.files('both');
  const key = `page-${on.id()}.png`;
  works(await save(files, 'counselling-images', key, 'old', { upsert: true }), 'save');
  STORES.forEach((s) => on.fault(s, 'dead'));
  assert.ok((await save(files, 'counselling-images', key, 'new', { upsert: true })).error);
  assert.ok((await files.remove('counselling-images', [key])).error);
  STORES.forEach((s) => on.fault(s, null));
  assert.equal(await textOf(files, 'counselling-images', key), 'old');
  await on.skip(200); // a delete with a cut line may have worked: the repair looks again
  await repair(on);
  await bothHold(on, 'counselling-images', key, 'old');
});

scenario('told "failed" after a cut line, though S3 took it: it does not open, and goes away', async (on) => {
  const files = on.files('both');
  const [fresh, kept] = [`page-${on.id()}.png`, `page-${on.id()}.png`];
  await on.place('supabase', 'counselling-images', kept, 'old', PNG); // from the old system, not copied yet
  on.fault('supabase', 'dead');
  on.fault('s3', 'cut');
  for (const key of [fresh, kept]) assert.ok((await save(files, 'counselling-images', key, 'new', { upsert: true })).error);
  STORES.forEach((s) => on.fault(s, null));
  assert.equal((await on.stored('s3', 'counselling-images', fresh)).text, 'new');
  assert.equal(await textOf(files, 'counselling-images', fresh), null);
  assert.equal(await textOf(files, 'counselling-images', kept), 'old');
  await on.skip(200);
  await repair(on);
  await bothHold(on, 'counselling-images', fresh, null);
  await bothHold(on, 'counselling-images', kept, 'old');
});

for (const store of STORES) {
  scenario(`${store} answers but never finishes a save: saved in time, written down, and settled later`, async (on) => {
    const files = on.files('both');
    const key = `2027/${on.id()}.png`;
    on.fault(store, 'late');
    const from = Date.now();
    works(await save(files, BOOKING, key, 'v1'), 'save');
    assert.ok(Date.now() - from < on.extra, `it took ${Date.now() - from} ms`);
    assert.equal((await rowFor(on, key))[store], 'waiting');
    on.fault(store, null);
    await on.skip(200);
    assert.equal((await repair(on)).repaired, 1);
    await bothHold(on, BOOKING, key, 'v1');
  });
}

scenario('a file that someone else is changing: no second change starts, and it goes on when they are done', async (on) => {
  const files = on.files('both');
  const key = `page-${on.id()}.png`;
  works(await save(files, 'counselling-images', key, 'old', { upsert: true }), 'save');
  const held = await on.rows.begin('counselling-images', key, { action: 'delete' });
  assert.ok((await save(files, 'counselling-images', key, 'new', { upsert: true })).error, 'it was saved over the change of someone else');
  assert.ok((await files.remove('counselling-images', [key])).error);
  for (const s of STORES) assert.equal((await on.stored(s, 'counselling-images', key)).text, 'old');
  assert.equal(await on.rows.finish('counselling-images', key, held.change_id, 'restore', {}), true);
  works(await save(files, 'counselling-images', key, 'new', { upsert: true }), 'save after it');
  await bothHold(on, 'counselling-images', key, 'new');
});

for (const [what, name] of [['Malayalam letters', 'മലയാളം.png'], ['"%"', '100%+1.png']]) {
  scenario(`a name with ${what}: refused with today's message where Supabase takes part, and nothing is left; fine in S3`, async (on) => {
    const key = `2027/${on.id()} ${name}`;
    const today = (await save(on.files('supabase'), BOOKING, key, 'x')).error;
    assert.ok(today, 'Supabase takes this name now: both can too');
    const both = (await save(on.files('both'), BOOKING, key, 'x')).error;
    // Supabase names the address it was asked at, and `both` asks first whether the file is there.
    assert.equal(both && both.message.replace('/object/info/', '/object/'), today.message);
    await bothHold(on, BOOKING, key, null);
    for (const [mode, folder] of [['s3', BOOKING], ['both', 'task-files']]) {
      const files = on.files(mode);
      works(await save(files, folder, key, 'x'), 'save');
      assert.ok((await files.list(folder, '2027', { limit: 1000 })).data.some((f) => key.endsWith(f.name)));
      assert.equal((await on.visit((await files.signedUrl(folder, key, 60)).url)).status, 200);
      works(await files.remove(folder, [key]), 'delete');
      assert.equal(await on.stored('s3', folder, key), null);
    }
  });
}

scenario('told "failed" though one store took the file late: it is taken back, and a replaced file is the old one again', async (on) => {
  const files = on.files('both');
  const [fresh, kept] = [`page-${on.id()}.png`, `page-${on.id()}.png`];
  works(await save(files, 'counselling-images', kept, 'old', { upsert: true }), 'save');
  on.fault('s3', 'late');
  on.fault('supabase', 'dead');
  assert.ok((await save(files, 'counselling-images', fresh, 'new', { upsert: true })).error);
  assert.ok((await save(files, 'counselling-images', kept, 'new', { upsert: true })).error);
  STORES.forEach((s) => on.fault(s, null));
  assert.equal((await on.stored('s3', 'counselling-images', fresh)).text, 'new');
  assert.equal((await on.stored('s3', 'counselling-images', kept)).text, 'new');
  await on.skip(200);
  await repair(on);
  await bothHold(on, 'counselling-images', fresh, null);
  await bothHold(on, 'counselling-images', kept, 'old');
});

scenario('the row cannot be written: the upload fails before a store is touched', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`;
  on.dropRows('begin');
  assert.ok((await save(files, BOOKING, key, 'v1')).error);
  on.dropRows(null);
  await bothHold(on, BOOKING, key, null);
});

scenario('the miss cannot be written down: the upload fails and leaves nothing half saved', async (on) => {
  for (const store of STORES) {
    const files = on.files('both');
    const key = `2027/${on.id()}.png`;
    on.fault(store, 'dead');
    on.dropRows('finish');
    assert.ok((await save(files, BOOKING, key, 'v1')).error);
    on.dropRows(null);
    on.fault(store, null);
    for (const s of STORES) assert.equal(await on.stored(s, BOOKING, key), null, s);
    await on.skip(200);
    await repair(on);
    await bothHold(on, BOOKING, key, null);
  }
});

scenario('the rows cannot be read: nothing opens, and it is not called missing', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`;
  works(await save(files, BOOKING, key, 'v1'), 'save');
  on.dropRows('rowOf');
  const res = await files.download(BOOKING, key);
  on.dropRows(null);
  assert.equal(res.data, null);
  assert.doesNotMatch(String(res.error.message), /not found/i);
});

// ── A stop between the two stores ────────────────────────────────────────────────────────────
/** What a koott-b that was stopped leaves: the row, and whichever stores it had reached. */
async function cutOff(on, folder, key, action, reached, text) {
  const change = { action, replace: true, sha256: text ? crypto.createHash('sha256').update(text).digest('hex') : null, content_type: PNG };
  assert.ok((await on.rows.begin(folder, key, change)).ok);
  for (const s of reached) await on.place(s, folder, key, action === 'delete' ? null : text, PNG);
}
for (const reached of [[], ['s3'], ['supabase'], ['s3', 'supabase']]) {
  const where = reached.join(' and ') || 'neither store';
  scenario(`stopped after ${where} had a new file: the repair settles it`, async (on) => {
    const key = `2027/${on.id()}.png`;
    await cutOff(on, BOOKING, key, 'save', reached, 'new');
    assert.ok(await rowFor(on, key));
    assert.equal((await repair(on)).repaired, 0, 'it is still held');
    await on.skip(200);
    await repair(on);
    await bothHold(on, BOOKING, key, reached.length ? 'new' : null);
  });
  scenario(`stopped after ${where} had a new version: one version in both`, async (on) => {
    const key = `2027/${on.id()}.png`;
    works(await save(on.files('both'), BOOKING, key, 'old'), 'save');
    await cutOff(on, BOOKING, key, 'save', reached, 'new');
    await on.skip(200);
    await repair(on);
    await bothHold(on, BOOKING, key, reached.length ? 'new' : 'old');
  });
  scenario(`stopped after ${where} had a delete: it is finished, and the file never opens`, async (on) => {
    const key = `2027/${on.id()}.png`;
    works(await save(on.files('both'), BOOKING, key, 'old'), 'save');
    await cutOff(on, BOOKING, key, 'delete', reached);
    assert.equal(await textOf(on.files('both'), BOOKING, key), null);
    await on.skip(200);
    await repair(on);
    await bothHold(on, BOOKING, key, null);
  });
}
scenario('stopped while replacing a file that one store had missed: the oldest version never opens', async (on) => {
  const files = on.files('both');
  const key = `page-${on.id()}.png`;
  works(await save(files, 'counselling-images', key, 'v1', { upsert: true }), 'save');
  on.fault('s3', 'dead');
  works(await save(files, 'counselling-images', key, 'v2', { upsert: true }), 'replace');
  on.fault('s3', null);
  await cutOff(on, 'counselling-images', key, 'save', [], 'v3');
  assert.equal(await textOf(files, 'counselling-images', key), 'v2');
  await on.skip(200);
  await repair(on);
  await bothHold(on, 'counselling-images', key, 'v2');
});
scenario('a save after a stop finishes the old change first', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`;
  await cutOff(on, BOOKING, key, 'save', ['s3'], 'new');
  await on.skip(200);
  assert.match((await save(files, BOOKING, key, 'other')).error.message, /already exists/i);
  await bothHold(on, BOOKING, key, 'new');
});

// ── Late writes, and several at once ─────────────────────────────────────────────────────────
scenario('a write that got no answer lands after a newer save: the newer one wins', async (on) => {
  const files = on.files('both');
  const key = `page-${on.id()}.png`;
  on.fault('supabase', 'late'); // looks work; a save hangs
  works(await save(files, 'counselling-images', key, 'v1', { upsert: true }), 'first save');
  on.fault('supabase', null);
  works(await save(files, 'counselling-images', key, 'v2', { upsert: true }), 'second save');
  await on.place('supabase', 'counselling-images', key, 'v1', PNG); // the first one lands now
  assert.equal(await textOf(files, 'counselling-images', key), 'v2');
  await repair(on);
  assert.ok(await rowFor(on, key), 'it waits until nothing late can land');
  await on.skip(200);
  await repair(on);
  await bothHold(on, 'counselling-images', key, 'v2');
});
scenario('a write that got no answer lands after a delete: the file stays deleted', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`;
  on.fault('supabase', 'late');
  works(await save(files, BOOKING, key, 'v1'), 'save');
  on.fault('supabase', null);
  works(await files.remove(BOOKING, [key]), 'delete');
  await on.place('supabase', BOOKING, key, 'v1', PNG);
  assert.equal(await textOf(files, BOOKING, key), null);
  await on.skip(200);
  await repair(on);
  await bothHold(on, BOOKING, key, null);
});
scenario('save, delete and repair of one file at the same time, by two koott-bs: both stores end the same', async (on) => {
  for (let round = 0; round < 6; round += 1) {
    const [a, b] = [on.files('both'), on.files('both')];
    const key = `page-${on.id()}.png`;
    const folder = 'counselling-images';
    works(await save(a, folder, key, 'v0', { upsert: true }), 'save');
    const store = STORES[round % 2];
    on.fault(store, 'dead');
    works(await save(a, folder, key, 'v1', { upsert: true }), 'replace');
    on.fault(store, null);
    await on.skip(200);
    const steps = [() => save(a, folder, key, 'v2', { upsert: true }), () => b.repairDue(3000), () => (round < 3 ? b.remove(folder, [key]) : save(b, folder, key, 'v3', { upsert: true })), () => a.repairDue(3000)];
    const done = await Promise.all(steps.map((s) => s()));
    await on.skip(4000);
    await repair(on);
    const [x, y] = await Promise.all(STORES.map((s) => on.stored(s, folder, key)));
    assert.deepEqual(x, y);
    if (x) assert.ok(['v2', 'v3'].includes(x.text), `an older version is back: ${x.text}`);
    else assert.ok(round < 3 && !done[2].error, 'the file is gone though nobody deleted it');
    assert.equal(await rowFor(on, key), null);
  }
});
scenario('two repairs at the same time do each file once', async (on) => {
  const files = on.files('both');
  const keys = Array.from({ length: 6 }, () => `2027/${on.id()}.png`);
  on.fault('s3', 'dead');
  for (const key of keys) works(await save(files, BOOKING, key, 'v1'), 'save');
  on.fault('s3', null);
  await on.skip(200);
  const [a, b] = await Promise.all([on.files('both').repairDue(20000), on.files('both').repairDue(20000)]);
  assert.equal(a.repaired + b.repaired, 6);
  assert.equal(a.failed + b.failed, 0);
  for (const key of keys) await bothHold(on, BOOKING, key, 'v1');
});
scenario('ten failures: the file needs a person, is counted, and one call repairs it', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`;
  on.fault('s3', 'dead');
  works(await save(files, BOOKING, key, 'v1'), 'save');
  for (let i = 0; i < 10; i += 1) { await on.skip(4000); assert.equal((await repair(on)).failed, 1, `try ${i + 1}`); }
  await on.skip(4000);
  assert.deepEqual(await repair(on), { repaired: 0, failed: 0 });
  assert.equal((await files.repairCounts()).needsPerson, 1);
  on.fault('s3', null);
  assert.deepEqual(await files.repairFile(BOOKING, key), { done: true });
  await bothHold(on, BOOKING, key, 'v1');
});

// ── Criterion 6: files that are in one store only ────────────────────────────────────────────
scenario('a file only in Supabase opens, is listed once, and its link is Supabase’s', async (on) => {
  const files = on.files('both');
  const [alone, both] = [`${on.id()}.png`, `${on.id()}.png`];
  await on.place('supabase', BOOKING, `only-${alone}/a.png`, 'from supabase', PNG);
  works(await save(files, BOOKING, `only-${alone}/${both}`, 'in both'), 'save');
  assert.equal(await textOf(files, BOOKING, `only-${alone}/a.png`), 'from supabase');
  const { data } = await files.list(BOOKING, `only-${alone}`, { limit: 100 });
  assert.deepEqual(data.map((f) => f.name).sort(), ['a.png', both].sort());
  assert.equal((await on.visit((await files.signedUrl(BOOKING, `only-${alone}/a.png`, 60)).url)).status, 200);
  assert.match((await save(files, BOOKING, `only-${alone}/a.png`, 'other')).error.message, /already exists/i);
  assert.equal(await on.stored('s3', BOOKING, `only-${alone}/a.png`), null);
});
scenario('a store that refuses or is silent is not "missing"', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`; // in neither store
  for (const store of STORES) {
    for (const how of ['refuse', 'hang', 'dead']) {
      on.fault(store, how);
      const [open, link, list] = [await files.download(BOOKING, key), await files.signedUrl(BOOKING, key, 60), await files.list(BOOKING, '2027')];
      on.fault(store, null);
      for (const error of [open.error, link.error, list.error]) { assert.ok(error); assert.doesNotMatch(error.message, /not found/i); }
    }
  }
  assert.match((await files.download(BOOKING, key)).error.message, /not found/i);
});
scenario('a repair never writes over another file of the same name that a store turns out to hold', async (on) => {
  const files = on.files('both');
  const key = `2027/${on.id()}.png`;
  await on.place('supabase', BOOKING, key, 'someone else’s', PNG);
  on.fault('supabase', 'dead');
  works(await save(files, BOOKING, key, 'mine'), 'save');
  on.fault('supabase', null);
  await on.skip(200);
  await repair(on);
  assert.equal((await on.stored('supabase', BOOKING, key)).text, 'someone else’s');
  assert.equal((await rowFor(on, key)).needs_person, true);
  await on.place('supabase', BOOKING, key, null);
  assert.deepEqual(await files.repairFile(BOOKING, key), { done: true });
  await bothHold(on, BOOKING, key, 'mine');
});

// ── Criterion 8, and what 3.2 needs ──────────────────────────────────────────────────────────
scenario('task files, staff documents and voice intros go to S3 only, and fail when S3 is down', async (on) => {
  const files = on.files('both');
  for (const [, folder, keyOf, type] of KINDS.filter(([, f]) => !MIRRORED.includes(f))) {
    const key = keyOf(on.id());
    works(await files.put(folder, key, Buffer.from('x'), { contentType: type, create: { public: false } }), folder);
    assert.ok(await on.stored('s3', folder, key));
    assert.equal(await on.stored('supabase', folder, key), null);
    on.fault('s3', 'dead');
    assert.ok((await files.put(folder, `${key}2`, Buffer.from('x'), { contentType: type })).error);
    on.fault('s3', null);
    assert.equal(await rowFor(on, `${key}2`), null);
  }
});
scenario('one file is copied from one store to the other, checked, and only once', async (on) => {
  const files = on.files('both');
  const key = `2026/${on.id()}.png`;
  const way = { from: 'supabase', to: 's3' };
  assert.match((await files.copyOne(BOOKING, key, way)).error.message, /not found/i);
  await on.place('supabase', BOOKING, key, 'old file', PNG);
  const first = await files.copyOne(BOOKING, key, way);
  works(first, 'copy');
  assert.equal(first.data.copied, true);
  assert.equal(first.data.sha256, crypto.createHash('sha256').update('old file').digest('hex'));
  assert.equal((await files.copyOne(BOOKING, key, way)).data.copied, false);
  await bothHold(on, BOOKING, key, 'old file');
  on.fault('s3', 'dead');
  assert.ok((await files.copyOne(BOOKING, key, way)).error);
  works(await files.remove(BOOKING, [key]), 'delete');
  on.fault('s3', null);
  assert.ok((await files.copyOne(BOOKING, key, { from: 's3', to: 'supabase' })).error, 'a file that waits for repair is not copied');
  await on.skip(200);
  await repair(on);
  await bothHold(on, BOOKING, key, null);
});
scenario('a copy never puts an older version over one koott-b saved later, in either direction', async (on) => {
  const files = on.files('both');
  const key = `2026/${on.id()}.png`;
  await on.place('supabase', BOOKING, key, 'old', PNG);
  await new Promise((r) => { setTimeout(r, 1100); }); // S3 counts in whole seconds
  works(await on.files('s3').put(BOOKING, key, Buffer.from('new'), { contentType: PNG }), 'a save after the switch');
  const back = await files.copyOne(BOOKING, key, { from: 'supabase', to: 's3' });
  assert.equal(back.error.reason, 'newer');
  assert.equal((await on.stored('s3', BOOKING, key)).text, 'new');
  assert.equal(await rowFor(on, key), null);
  assert.equal((await files.copyOne(BOOKING, key, { from: 's3', to: 'supabase' })).data.copied, true);
  await bothHold(on, BOOKING, key, 'new');
});
scenario('a damaged copy is mended, and a file of a type or size that is refused today is copied as it is', async (on) => {
  const files = on.files('both');
  const way = { from: 'supabase', to: 's3' };
  const key = `2026/${on.id()}.png`;
  await on.place('supabase', BOOKING, key, 'whole', PNG);
  works(await files.copyOne(BOOKING, key, way), 'copy');
  await new Promise((r) => { setTimeout(r, 1100); }); // the damage is later than the file
  await on.place('s3', BOOKING, key, 'wHole', PNG);
  assert.equal((await files.copyOne(BOOKING, key, way)).data.copied, true);
  await bothHold(on, BOOKING, key, 'whole');
  await on.place('s3', BOOKING, `${key}.heic`, 'from an old phone', 'image/heic');
  assert.equal((await files.copyOne(BOOKING, `${key}.heic`, { from: 's3', to: 'supabase' })).error.reason, 'file', 'Supabase refuses it, and says so');
  await on.place('supabase', 'event-materials', key, 'x', 'application/x-old');
  works(await files.copyOne('event-materials', key, way), 'copy as it is');
});
scenario('the copy leaves a file that waits for repair to the repair, and takes one that a killed copy left', async (on) => {
  const files = on.files('both');
  const way = { from: 'supabase', to: 's3' };
  const key = `2026/${on.id()}.png`;
  on.fault('s3', 'dead');
  works(await save(files, BOOKING, key, 'v1'), 'save');
  await on.skip(200);
  await repair(on);
  on.fault('s3', null);
  const before = await rowFor(on, key);
  assert.equal(before.failures, 1);
  assert.equal((await files.copyOne(BOOKING, key, way)).error.reason, 'waiting');
  assert.deepEqual(await rowFor(on, key), before, 'the repair’s row was touched');
  assert.equal(await on.stored('s3', BOOKING, key), null);
  await on.skip(4000);
  assert.equal((await repair(on)).repaired, 1);
  assert.equal((await files.copyOne(BOOKING, key, way)).data.copied, false);

  await on.rows.begin(BOOKING, key, { action: 'copy' }); // and then the copy is killed
  assert.equal((await files.copyOne(BOOKING, key, way)).error.reason, 'busy');
  await on.skip(200);
  assert.equal((await files.copyOne(BOOKING, key, way)).data.copied, false);
  assert.equal(await rowFor(on, key), null);
});

module.exports = { SCENARIOS, KINDS, MIRRORED };
