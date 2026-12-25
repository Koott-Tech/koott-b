/**
 * Files in S3 and in Supabase at the same time (parallel AWS story 3.1; STORAGE_MODE=both). Loaded by
 * utils/storage.js in that mode only, with the same calls and answers.
 *
 * Only the old system's folders (`mirrored`) are in both; every other folder is in S3 alone.
 *
 * One change of one file, a save or a delete:
 *   1. its row in file_repairs says what is about to happen, and holds the file: until the change is
 *      finished nobody else, in any process, changes this file
 *   2. both stores are asked at once. One is enough. Once one has it, the other gets GRACE_MS more
 *   3. both have it: the row goes. One has it: the row stays for the repair. None: it is as before,
 *      and the person sees today's message
 * Opening a file reads the row first: a store that missed the last change is never asked, and a
 * deleted file is gone at once. When the rows cannot be read nothing opens, because nobody can say
 * which store is right.
 *
 * "Not there" is only a store's own answer. Refused, or no answer, is a fault and is passed on as one.
 *
 * A write whose answer is lost (too slow, a cut line, a 5xx) may have taken hold, or still will: that is
 * never "not saved". What that store holds does not count for LATE_SECONDS, and is written once more
 * after them. What is given up is cancelled too, so that a silent S3 does not keep its connections.
 *
 * BEFORE YOU ADD an upload that uses the same name again, or an address that deletes from a mirrored
 * folder: after a late delete, or after one failed replacement of the same name, the newer version can
 * be lost (story 3.1, Notes). It cannot be reached today, because no name comes back: every upload gets a
 * random name, and a picture of an article or a page one with the millisecond in it. Deleting alone is no
 * harm: jobs/clientErasureJob.js (story 5.8) does it here, for files whose names are random or the old system's.
 */
const crypto = require('crypto');
const { pageOf, cleanKey, toBuffer, problem } = require('./s3Files');

const STORES = Object.freeze(['s3', 'supabase']);

/** How long is waited, in milliseconds. A tried store costs a person at most LOOK_MS + GRACE_MS more. */
const TIMES = Object.freeze({
  look: 1500, // is the store there, and the file in it
  grace: 2500, // for the second store, after the first has the file
  save: 110000, // for one store, while the other does not have it either
  remove: 10000,
  repair: 30000, // for one download or upload of a repair
  check: 10000, // as `look`, for the check of story 3.2: nobody waits for it
  list: 60000, // for the whole list of a folder
  busy: 4000, // for a file someone else is changing
  busyStep: 200,
  again: 200, // between two tries to write the row
});
/** Longer than either store's own limit for one request (120 s). */
const LATE_SECONDS = 150;
const MAX_FAILURES = 10;
/** The pause after each failure, in seconds: ten failures take about four hours. */
const PAUSES = Object.freeze([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);

const refused = (error) => ({ data: null, error });
const notFound = () => problem('Object not found', '404');
const unsaved = () => problem('File storage could not save the change', '503');
/** A copy that did not happen, and why: busy | waiting | newer | gone | file | refused | silent | changing. */
const notCopied = (reason, statusCode = '503') => refused(Object.assign(problem(reason === 'gone' ? 'Object not found' : 'The file was not copied', statusCode), { reason }));

/** missing | exists | file (this file is not accepted) | refused | silent (no answer) */
function kindOf(error) {
  const code = String(error?.statusCode ?? error?.status ?? '');
  const text = `${error?.code || ''} ${error?.message || ''}`;
  if (code === '404' || /NoSuchKey|NoSuchBucket|not found/i.test(text)) return 'missing';
  if (code === '409' || /already exists|duplicate/i.test(text)) return 'exists';
  if (['413', '415'].includes(code) || /InvalidKey|invalid key|not a valid url|InvalidMimeType|EntityTooLarge/i.test(text)) return 'file';
  return code ? 'refused' : 'silent';
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const plainType = (t) => String(t || '').toLowerCase().replace(/\s+/g, '');

const tooLate = () => ({ data: null, error: problem('File storage did not answer', undefined), late: true });

/**
 * The call's own { data, error }, or { late } when it takes longer than `ms`, or `cut` comes first. Never
 * throws. The call gets a signal that ends it when it is given up. S3 needs that (utils/s3Files.js);
 * Supabase's client takes none, and Node's fetch has no fixed number of connections to run out of.
 */
async function within(call, ms, cut) {
  const givenUp = new AbortController();
  let timer;
  const slow = new Promise((resolve) => { timer = setTimeout(() => resolve(tooLate()), ms); });
  const answer = (async () => { try { return await call(givenUp.signal); } catch (err) { return refused(err); } })();
  try {
    const res = await Promise.race([answer, slow, ...(cut ? [cut] : [])]);
    if (res.late) givenUp.abort();
    return res;
  } finally { clearTimeout(timer); }
}

/** A 5xx in either place: Supabase's client can put a name ("InternalError") into statusCode, and 500 into status. */
const brokeDown = (error) => [error.statusCode, error.status].some((code) => Number(code) >= 500);
/** A save or delete that did not say how it went: it may have taken hold, or still will. */
const unknown = (res) => Boolean(res?.error && (res.late || kindOf(res.error) === 'silent' || brokeDown(res.error)));

/** Both stores' answers: each has `ms`, and once one has succeeded the other has `grace`. */
async function together(calls, ms, grace) {
  const out = {};
  let hurry;
  const first = new Promise((resolve) => { hurry = resolve; });
  await Promise.all(Object.entries(calls).map(async ([store, call]) => {
    const cut = first.then(() => new Promise((r) => { setTimeout(r, grace).unref(); })).then(tooLate);
    out[store] = await within(call, ms, cut);
    if (!out[store].error) hurry();
  }));
  return out;
}

/** Which stores hold the right version, from the file's row: { gone, stores }. */
function readable(row) {
  if (!row || row.action === 'copy') return { gone: false, stores: STORES };
  if (row.action === 'delete' && !row.undo) return { gone: true, stores: [] };
  const done = STORES.filter((s) => row[s] === 'done');
  if (done.length) return { gone: false, stores: done };
  if (row.undo && row.existed === false) return { gone: true, stores: [] };
  return readable(row.before); // not finished: what was right before still is
}

/**
 * s3 and supabase: the two stores, with the calls of utils/storage.js. rows: utils/fileRepairs.js.
 * mirrored(folder); mayCreate() false when Supabase's side is production, where no folder is made.
 */
function createFilesInBoth({ s3, supabase, rows, mirrored, mayCreate, log, times = {} }) {
  const T = { ...TIMES, ...times };
  const stores = { s3, supabase };
  const note = (event, bucket, more, text) => log().warn({ event, bucket, ...more }, text);
  const faults = (results) => Object.fromEntries(Object.entries(results).filter(([, r]) => r.error).map(([s, r]) => [s, kindOf(r.error)]));

  // ── One change ───────────────────────────────────────────────────────────────────────────────
  /** Takes the file, waiting a little for whoever has it. Throws when it cannot be taken. */
  async function begin(bucket, key, change) {
    const until = Date.now() + T.busy;
    let settled = false;
    for (;;) {
      const got = await rows.begin(bucket, key, change); // eslint-disable-line no-await-in-loop
      if (got.ok) return { ...got, bucket, key, at: Date.now() };
      if (got.reason === 'unsettled' && !settled) {
        // The last change was cut off. Finished first, so that this one knows what is there.
        settled = true;
        const row = await rows.claim(bucket, key); // eslint-disable-line no-await-in-loop
        if (row) await repairRow(row); // eslint-disable-line no-await-in-loop
      } else if (got.reason === 'unsettled') {
        if (change.action === 'save' && !change.replace) throw unsaved(); // a name nobody can say is free
        const forced = await rows.begin(bucket, key, change, { force: true }); // eslint-disable-line no-await-in-loop
        if (forced.ok) return { ...forced, bucket, key, at: Date.now() };
      } else if (got.reason === 'waiting' && !settled) {
        settled = true;
        const why = await leftByACopy(bucket, key); // eslint-disable-line no-await-in-loop
        if (why) throw Object.assign(unsaved(), { reason: why });
      } else if (got.reason !== 'busy' || Date.now() > until) {
        throw Object.assign(unsaved(), { reason: got.reason });
      }
      if (Date.now() > until + T.repair) throw unsaved();
      await sleep(T.busyStep); // eslint-disable-line no-await-in-loop
    }
  }

  /**
   * A copy finds a row that nobody holds. A repair's row stays as it is, and is 'waiting': only the repair
   * knows which version is right. One that a killed copy left says nothing about the file and goes
   * (→ null), unless what that copy sent may still land ('busy').
   */
  async function leftByACopy(bucket, key) {
    if ((await rows.rowOf(bucket, key))?.action !== 'copy') return 'waiting';
    const row = await rows.claim(bucket, key);
    if (!row) return 'busy';
    if (row.action === 'copy') { await rows.finish(bucket, key, row.change_id, 'clear'); return null; }
    await rows.finish(bucket, key, row.change_id, 'keep', { reason: row.reason }); // it became a repair's just now
    return 'waiting';
  }

  /** Writes how it went, three times if need be. False: it could not be written, or the file is not ours any more. */
  async function finish(change, outcome, result) {
    let lost = false;
    for (let i = 0; i < 3; i += 1) {
      if (i) await sleep(T.again); // eslint-disable-line no-await-in-loop
      try {
        const took = await rows.finish(change.bucket, change.key, change.change_id, outcome, result); // eslint-disable-line no-await-in-loop
        // Nobody else can touch the row while we hold it: "not yours" after a lost answer is our own first try.
        return took || (lost && Date.now() - change.at < rows.HOLD_SECONDS * 1000 - 30000);
      } catch (err) {
        lost = true;
        note('storage.row-not-written', change.bucket, { code: err?.code }, 'What happened to a file could not be written down');
      }
    }
    return false;
  }

  const lateOf = (results) => Object.fromEntries(STORES.filter((s) => unknown(results[s])).map((s) => [`${s}_late`, LATE_SECONDS]));

  /** Told "failed": what was there before comes back, now if the stores answer, else by the repair. */
  async function undo(change, results, existed) {
    await finish(change, 'keep', { undo: true, s3: 'waiting', supabase: 'waiting', existed, pause: 60, ...lateOf(results), reason: 'undo' });
    try {
      const row = await rows.claim(change.bucket, change.key);
      if (row) await repairRow(row);
    } catch (err) {
      note('storage.undo-waits', change.bucket, { code: err?.code }, 'A file is put back by the repair');
    }
  }

  async function put(bucket, key, body, opts = {}) {
    if (!mirrored(bucket)) return s3.put(bucket, key, body, opts);
    const { contentType, upsert = false, cacheControl, create } = opts;
    const name = cleanKey(key);
    let change;
    let buffer;
    try {
      buffer = await toBuffer(body);
      const over = s3.overLimits(bucket, buffer.length, contentType, create);
      if (over) return refused(over);
      change = await begin(bucket, name, { action: 'save', sha256: sha(buffer), size: buffer.length, content_type: contentType || null, cache_control: cacheControl || null, replace: Boolean(upsert) });
    } catch (err) {
      note('storage.change-not-started', bucket, { code: err?.code }, 'A file was not saved: its row could not be written');
      return refused(err);
    }

    const before = readable(change.before);
    const old = (s) => !before.stores.includes(s); // it missed an earlier change: what it holds does not count
    const looks = await together(Object.fromEntries(STORES.map((s) => [s, (signal) => stores[s].look(bucket, name, { signal })])), T.look, T.look);
    const there = (s) => !looks[s].error;
    const answers = (s) => there(s) || kindOf(looks[s].error) === 'missing';
    const existed = STORES.some((s) => !old(s) && there(s)) || (STORES.every((s) => old(s) || answers(s)) ? false : null);
    const up = STORES.filter(answers);

    if (existed && !upsert) {
      await finish(change, 'restore');
      return refused(problem('The resource already exists', '409'));
    }
    const unfit = STORES.find((s) => looks[s].error && kindOf(looks[s].error) === 'file');
    if (unfit) { // a name one store can never hold: no repair could finish it
      await finish(change, 'restore');
      return refused(looks[unfit].error);
    }
    if (!up.length) {
      await finish(change, 'restore');
      note('storage.both-failed', bucket, faults(looks), 'A file was not saved: neither store answers');
      return refused(looks.supabase.error);
    }

    const saves = await together(Object.fromEntries(up.map((s) => [s, (signal) => stores[s].put(bucket, name, buffer, {
      signal, asked: true, contentType, cacheControl, upsert: Boolean(upsert) || old(s), create: s === 's3' || mayCreate() ? create : undefined,
    })])), T.save, T.grace);
    const results = { ...looks, ...saves };
    const saved = up.filter((s) => !saves[s].error);
    // The file itself is not accepted (its name, size or type; or the name is taken): refused as today.
    const no = up.find((s) => saves[s].error && (kindOf(saves[s].error) === 'file' || (!upsert && kindOf(saves[s].error) === 'exists')));
    if (no || !saved.length) {
      if (saved.length || up.some((s) => unknown(saves[s]))) await undo(change, saves, existed);
      else await finish(change, 'restore');
      note('storage.both-failed', bucket, faults(results), 'A file was not saved');
      return { data: null, error: saves[no || up[up.length - 1]].error, ...(saves.supabase?.bucketCreateFailed && { bucketCreateFailed: true }) };
    }

    const wasLate = (s) => change[`${s}_late`];
    const state = Object.fromEntries(STORES.map((s) => [s, saved.includes(s) && !wasLate(s) ? 'done' : 'waiting']));
    if (STORES.every((s) => state[s] === 'waiting')) state[saved[0]] = 'done'; // the repair compares its content first
    const missing = STORES.filter((s) => state[s] === 'waiting');
    const written = missing.length
      ? await finish(change, 'keep', { ...state, existed, replace: Boolean(upsert) || missing.some((s) => old(s) || wasLate(s)), pause: 60, ...lateOf(saves), reason: missing.map((s) => `${s}: ${results[s].error ? kindOf(results[s].error) : 'late'}`).join(', ') })
      : await finish(change, 'clear');
    if (!written && (missing.length || change.before)) {
      // Nobody would know which store is right, so this is not a saved file.
      const fresh = saved.filter((s) => old(s) || !there(s));
      await together(Object.fromEntries(fresh.map((s) => [s, (signal) => stores[s].remove(bucket, [name], { signal })])), T.remove, T.remove);
      return refused(unsaved());
    }
    if (missing.length) note('storage.one-store-missed', bucket, faults(results), 'A file is saved in one store; the repair copies it');
    return { data: (saves.supabase?.data) || saves.s3.data, error: null };
  }

  async function removeOne(bucket, name) {
    const change = await begin(bucket, name, { action: 'delete' });
    const results = await together(Object.fromEntries(STORES.map((s) => [s, (signal) => stores[s].remove(bucket, [name], { signal })])), T.remove, T.grace);
    const done = STORES.filter((s) => !results[s].error || kindOf(results[s].error) === 'missing');
    if (!done.length) {
      if (STORES.some((s) => unknown(results[s]))) await undo(change, results, null);
      else await finish(change, 'restore');
      note('storage.both-failed', bucket, faults(results), 'A file was not deleted');
      throw results.supabase.error;
    }
    const state = Object.fromEntries(STORES.map((s) => [s, done.includes(s) && !change[`${s}_late`] ? 'done' : 'waiting']));
    // Not written down is no loss here: the row already says "delete", and the repair finishes it.
    if (Object.values(state).includes('waiting')) {
      await finish(change, 'keep', { ...state, pause: 60, ...lateOf(results), reason: 'delete' });
      note('storage.one-store-missed', bucket, faults(results), 'A file is deleted in one store; the repair finishes it');
    } else await finish(change, 'clear');
    return results.supabase.data?.length ? results.supabase.data : results.s3.data || [];
  }

  async function remove(bucket, keys) {
    if (!mirrored(bucket)) return s3.remove(bucket, keys);
    try {
      const gone = [];
      for (const key of Array.isArray(keys) ? keys : [keys]) gone.push(...await removeOne(bucket, cleanKey(key))); // eslint-disable-line no-await-in-loop
      return { data: gone, error: null };
    } catch (err) {
      return refused(err);
    }
  }

  // ── Opening ──────────────────────────────────────────────────────────────────────────────────
  /** The first store that has the right version now, or the error to answer. */
  async function holder(bucket, name) {
    const row = await rows.rowOf(bucket, name);
    const { gone, stores: right } = readable(row);
    if (gone) throw notFound();
    let fault = null;
    let takenBack = null;
    for (const s of right) {
      const seen = await within((signal) => stores[s].look(bucket, name, { signal }), T.look); // eslint-disable-line no-await-in-loop
      if (!seen.error) {
        // The person was told "failed", yet this store may hold that very version: it does not open.
        const maybe = row?.undo && row.action === 'save' && Number(row.size) === Number(seen.data.size);
        const held = maybe ? await contentOf(s, bucket, name).catch((err) => { fault = fault || err; return {}; }) : null; // eslint-disable-line no-await-in-loop
        if (!held) { if (!maybe) return stores[s]; } else if (held.sha256 === row.sha256) takenBack = stores[s]; else if (held.sha256) return stores[s];
      } else if (kindOf(seen.error) !== 'missing') fault = fault || seen.error;
    }
    if (takenBack && !fault && row.existed === true) return takenBack; // the only version left
    throw fault || notFound();
  }

  async function download(bucket, key) {
    if (!mirrored(bucket)) return s3.download(bucket, key);
    try {
      return await (await holder(bucket, cleanKey(key))).download(bucket, cleanKey(key));
    } catch (err) {
      return refused(err);
    }
  }

  /** The store is chosen once: every piece comes from the same copy. */
  async function parts(bucket, key) {
    if (!mirrored(bucket)) return s3.parts(bucket, key);
    try {
      return await (await holder(bucket, cleanKey(key))).parts(bucket, cleanKey(key));
    } catch (err) {
      return refused(err);
    }
  }

  async function look(bucket, key) {
    if (!mirrored(bucket)) return s3.look(bucket, key);
    try {
      return await (await holder(bucket, cleanKey(key))).look(bucket, cleanKey(key));
    } catch (err) {
      return refused(err);
    }
  }

  async function signedUrl(bucket, key, seconds) {
    if (!mirrored(bucket)) return s3.signedUrl(bucket, key, seconds);
    let store;
    try { store = await holder(bucket, cleanKey(key)); } catch (err) { store = err; }
    // Asked for too long a link, it throws whatever became of the file: the same check in both stores.
    return typeof store.signedUrl === 'function' ? store.signedUrl(bucket, cleanKey(key), seconds) : { url: null, error: store };
  }

  const PAGE = 1000;
  async function everythingIn(store, bucket, prefix, opts) {
    const out = [];
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await within((signal) => store.list(bucket, prefix, { ...opts, limit: PAGE, offset, ...(store === s3 && { signal }) }), T.repair); // eslint-disable-line no-await-in-loop
      if (error && kindOf(error) !== 'missing') throw error;
      out.push(...(data || []));
      if (!data || data.length < PAGE) return out;
    }
  }

  /** Each file once. One store that does not answer is an error: a short list would look complete. */
  async function list(bucket, prefix = '', opts = {}) {
    if (!mirrored(bucket)) return s3.list(bucket, prefix, opts);
    try {
      const { limit, offset, ...rest } = opts || {};
      const [known, ...found] = await Promise.all([rows.rowsOf(bucket), ...STORES.map((s) => everythingIn(stores[s], bucket, prefix, rest))]);
      const under = cleanKey(prefix || '');
      const byKey = new Map(known.map((r) => [r.key, readable(r)]));
      const merged = new Map();
      STORES.forEach((s, i) => found[i].forEach((f) => {
        const row = f.id && byKey.get(under ? `${under}/${f.name}` : f.name);
        if (!merged.has(f.name) && (!row || row.stores.includes(s))) merged.set(f.name, f);
      }));
      return { data: pageOf([...merged.values()], { limit, offset, sortBy: rest.sortBy }), error: null };
    } catch (err) {
      return refused(err);
    }
  }

  // ── The repair ───────────────────────────────────────────────────────────────────────────────
  const failed = (reason, more = {}) => Object.assign(new Error(reason), { reason, ...more });

  /** What a store holds: null, or { sha256, size, type, buffer, cacheControl, createdAt }. Throws when it does not say. */
  async function contentOf(store, bucket, key, wait = T.look) {
    const seen = await within((signal) => stores[store].look(bucket, key, { signal }), wait);
    if (seen.error) {
      if (kindOf(seen.error) === 'missing') return null;
      throw failed(`${store}: ${kindOf(seen.error)}`);
    }
    const got = await within((signal) => stores[store].download(bucket, key, { signal, fresh: true }), T.repair);
    if (got.error) {
      if (kindOf(got.error) === 'missing') return null;
      throw failed(`${store}: ${kindOf(got.error)}`);
    }
    const buffer = Buffer.from(await got.data.arrayBuffer());
    return { sha256: sha(buffer), size: buffer.length, type: plainType(got.data.type || seen.data.type), rawType: got.data.type || seen.data.type, buffer, cacheControl: seen.data.cacheControl, createdAt: seen.data.createdAt, savedAt: seen.data.savedAt, changedAt: seen.data.changedAt, seenSize: seen.data.size };
  }
  const same = (a, b) => Boolean(a && b && a.sha256 === b.sha256 && a.size === b.size && a.type === b.type);

  /** No write starts in time that is no longer ours. */
  const stillOurs = (from) => { if (Date.now() - from > rows.HOLD_SECONDS * 1000 - T.repair - 5000) throw failed('took too long'); };

  async function copyTo(store, bucket, key, content, from) {
    stillOurs(from);
    const maxAge = /max-age=(\d+)/.exec(content.cacheControl || '')?.[1] || (/^\d+$/.test(content.cacheControl || '') ? content.cacheControl : undefined);
    const put1 = await within((signal) => stores[store].put(bucket, key, content.buffer, { signal, asked: true, contentType: content.rawType || undefined, upsert: true, cacheControl: maxAge, createdAt: content.createdAt, asItIs: true }), T.repair);
    if (put1.error) throw failed(`${store}: ${kindOf(put1.error)}`, { late: unknown(put1) && store });
    if (!same(await contentOf(store, bucket, key), content)) throw failed(`${store}: the copy is not the same`, { replace: true }); // the next try may write over it
  }

  async function removeFrom(store, bucket, key, from) {
    stillOurs(from);
    const res = await within((signal) => stores[store].remove(bucket, [key], { signal }), T.repair);
    if (res.error && kindOf(res.error) !== 'missing') throw failed(`${store}: ${kindOf(res.error)}`, { late: unknown(res) && store });
    const seen = await within((signal) => stores[store].look(bucket, key, { signal }), T.look);
    if (!seen.error) throw failed(`${store}: still there after the delete`);
    if (kindOf(seen.error) !== 'missing') throw failed(`${store}: ${kindOf(seen.error)}`);
  }

  /** Makes both stores the same again. Throws { reason, person?, late?, replace? } when it cannot. */
  async function settle(row, from) {
    const { bucket, key } = row;
    if (row.action === 'copy') return; // cut off by hand-copying: that copy is run again
    if (row.action === 'delete' && !row.undo) {
      for (const s of STORES.filter((x) => row[x] === 'waiting')) await removeFrom(s, bucket, key, from); // eslint-disable-line no-await-in-loop
      return;
    }
    const [inS3, inSupabase] = await Promise.all(STORES.map((s) => contentOf(s, bucket, key)));
    const has = { s3: inS3, supabase: inSupabase };
    const known = STORES.filter((s) => row[s] === 'done');
    const isNew = (s) => has[s] && has[s].sha256 === row.sha256;
    let right = null;
    if (!row.undo) {
      right = [...known, ...STORES].find(isNew) || null;
      if (!right && known.length) throw failed('the saved file is gone or was changed by something else', { person: true });
      const other = known.length && STORES.find((s) => s !== right);
      if (other && has[other] && !isNew(other) && !row.replace) throw failed(`${other}: holds another file of this name`, { person: true });
    }
    if (!right) {
      // The change never took hold, or is taken back: what was right before, else whatever is left.
      const before = readable(row.before);
      right = before.stores.find((s) => has[s] && !isNew(s)) || null;
      if (!right && row.existed === true && !before.gone) right = STORES.find((s) => has[s]) || null;
    }
    for (const s of STORES) {
      if (!right) { if (has[s]) await removeFrom(s, bucket, key, from); } // eslint-disable-line no-await-in-loop
      else if (s !== right && !same(has[s], has[right])) await copyTo(s, bucket, key, has[right], from); // eslint-disable-line no-await-in-loop
    }
  }

  /** Repairs one claimed file and writes how it went. → true when both stores are right now. */
  async function repairRow(row) {
    const change = { bucket: row.bucket, key: row.key, change_id: row.change_id, at: Date.now() };
    try {
      await settle(row, Date.now());
    } catch (err) {
      const reason = err.reason || 'an error in the repair';
      const pause = PAUSES[Math.min(row.failures, PAUSES.length - 1)];
      await finish(change, 'fail', { reason, pause, max_failures: MAX_FAILURES, needs_person: Boolean(err.person), ...(err.replace && { replace: true }), ...(err.late && { [`${err.late}_late`]: LATE_SECONDS }) });
      note('storage.repair-failed', row.bucket, { reason, failures: row.failures + 1 }, 'A file could not be repaired yet');
      return false;
    }
    return finish(change, 'clear');
  }

  /** Repairs every file that is due, for at most `ms`: { repaired, failed }. */
  async function repairDue(ms) {
    const until = Date.now() + ms;
    const out = { repaired: 0, failed: 0 };
    while (Date.now() < until) {
      const row = await rows.claim(); // eslint-disable-line no-await-in-loop
      if (!row) break;
      if (await repairRow(row)) out.repaired += 1; else out.failed += 1; // eslint-disable-line no-await-in-loop
    }
    return out;
  }

  /** One named file, now, also when it needs a person. → { done, reason } */
  async function repairFile(bucket, key) {
    const row = await rows.claim(bucket, cleanKey(key));
    if (row && await repairRow(row)) return { done: true };
    const left = await rows.rowOf(bucket, cleanKey(key));
    return left ? { done: false, reason: left.reason || 'someone is changing this file' } : { done: true };
  }

  // ── The copy of story 3.2 (scripts/file-copy) ────────────────────────────────────────────────
  /** When this version was saved. In S3 koott-b writes the time beside the file, so a copy keeps its first one. */
  const savedAt = (f) => Date.parse(f.savedAt || f.changedAt || f.createdAt || '');
  /**
   * May `there` be a newer version than `content`? In S3 only what koott-b saved can be: a file without its
   * mark was put there by something else, or damaged.
   */
  const maybeNewer = (to, there, content) => (to === 's3' && !there.savedAt ? false : !(savedAt(there) <= savedAt(content)));
  const reasonOf = (err) => /: (\w+)$/.exec(err?.reason || '')?.[1] || 'silent';

  /**
   * Copies one file from one store to the other (story 3.2), and reads it back. It waits a little for
   * whoever is changing the file, leaves one that waits for repair to the repair, never puts an older
   * version over a newer one, and copies again when the file changed meanwhile. Nothing is ever deleted.
   * → { data: { copied, sha256, size, type }, error }; copied false when it was the same already.
   * error.reason says why not (notCopied).
   */
  async function copyOne(bucket, key, { from, to }) {
    if (!mirrored(bucket)) return refused(problem('This folder is in S3 only', '403'));
    if (!STORES.includes(from) || !STORES.includes(to) || from === to) throw new RangeError('copyOne: from and to are s3 and supabase');
    if (to === 'supabase' && !mayCreate()) return notCopied('refused', '403'); // production's: only a person's own change or its repair writes there
    const name = cleanKey(key);
    let change;
    try { change = await begin(bucket, name, { action: 'copy' }); } catch (err) { return notCopied(err.reason || 'silent'); }
    let ours = null; // what this call wrote: that is never "a newer version"
    try {
      for (let tries = 0; tries < 3; tries += 1) {
        const content = await contentOf(from, bucket, name); // eslint-disable-line no-await-in-loop
        if (!content) { await finish(change, 'clear'); return notCopied('gone', '404'); } // eslint-disable-line no-await-in-loop
        const there = await contentOf(to, bucket, name); // eslint-disable-line no-await-in-loop
        if (!same(there, content)) {
          if (there && there.sha256 !== ours && maybeNewer(to, there, content)) { await finish(change, 'clear'); return notCopied('newer', '409'); } // eslint-disable-line no-await-in-loop
          await copyTo(to, bucket, name, content, change.at); // eslint-disable-line no-await-in-loop
          ours = content.sha256;
        }
        const now = await within((signal) => stores[from].look(bucket, name, { signal }), T.look); // eslint-disable-line no-await-in-loop
        if (now.error && kindOf(now.error) !== 'missing') throw failed(`${from}: ${kindOf(now.error)}`);
        if (!now.error && now.data.changedAt === content.changedAt && now.data.size === content.size) {
          await finish(change, 'clear'); // eslint-disable-line no-await-in-loop
          return { data: { copied: ours !== null, sha256: content.sha256, size: content.size, type: content.type }, error: null };
        }
      }
      await finish(change, 'clear');
      return notCopied('changing');
    } catch (err) {
      // A late copy keeps the file's row until it can no longer land; nothing is wrong with the file.
      if (err.late) await finish(change, 'keep', { [`${err.late}_late`]: LATE_SECONDS, reason: err.reason });
      else await finish(change, 'clear');
      return notCopied(reasonOf(err));
    }
  }

  /** What one store holds, by itself; it can only be read. fingerprint() reads every byte. */
  function side(store) {
    if (!STORES.includes(store)) throw new RangeError('side: s3 or supabase');
    const asked = (call) => within(call, T.list);
    return {
      walk: (bucket) => asked((signal) => stores[store].walk(bucket, { signal })),
      folders: () => asked((signal) => stores[store].folders({ signal })),
      look: (bucket, key) => within((signal) => stores[store].look(bucket, key, { signal }), T.check),
      /** → { data: { sha256, size, type, changedAt, savedAt } or null when it is not there, error: { reason } } */
      fingerprint: async (bucket, key) => {
        try {
          const f = await contentOf(store, bucket, key, T.check);
          if (!f) return { data: null, error: null };
          if (f.seenSize !== f.size) return notCopied('changing'); // replaced between the two questions, or cut short
          return { data: { sha256: f.sha256, size: f.size, type: f.type, changedAt: f.changedAt, savedAt: f.savedAt }, error: null };
        } catch (err) {
          return notCopied(reasonOf(err));
        }
      },
    };
  }

  const ensureBucket = async (bucket, options) => {
    if (!mirrored(bucket)) return s3.ensureBucket(bucket, options);
    return mayCreate() ? supabase.ensureBucket(bucket, options) : refused(problem('No folder is made in the production project', '403'));
  };
  const getBucket = (bucket) => (mirrored(bucket) ? supabase : s3).getBucket(bucket);
  const setBucketPrivate = async (bucket) => {
    const res = await s3.setBucketPrivate(bucket);
    return res.error || !mirrored(bucket) ? res : supabase.setBucketPrivate(bucket);
  };

  return {
    put, remove, download, parts, look, list, signedUrl, publicUrl: s3.publicUrl, ensureBucket, getBucket, setBucketPrivate,
    repairDue, repairFile, copyOne, side, maybeNewer, waitingRepairs: rows.waiting, repairCounts: rows.counts,
  };
}

module.exports = { createFilesInBoth, readable, kindOf, TIMES, LATE_SECONDS, MAX_FAILURES, PAUSES };
