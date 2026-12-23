/**
 * The four staff booking calls, each form once (story 5.3, criterion 12; migrations 0051 and 0071).
 *
 *   POST /api/admin/bookings/manual, /manual-package, /record-only, /record-only-package
 *
 * koott-f sends one `request_key` per opened form. The form sent twice, at the same moment or after a
 * lost answer, books once, and both answers show the same booking (the repeat with
 * `duplicate_submission: true`). A refused form keeps its key free, so it can be corrected and sent
 * again. Without a key everything works, unguarded.
 *
 *   once(kind, handler)   the route's function around the call's own
 *   book(req, booking)    writes key, payment, sessions and purchase in one step (book_by_staff): a
 *                         program that stops half-way leaves nothing behind
 *   follow(out, ...)      then the calendar events (awaited), and the messages (not awaited)
 *   finishLostWork()      the booking-sweeper job: events and messages of a program that stopped. After
 *                         2 days nobody sends them any more: closed, and said in the log, once
 *
 * Who does the events and messages is written on the form's row: `work_by` has it until `work_until`,
 * renewed at every step. Each message is noted in `steps` before it is sent, so it never goes twice.
 */
const { randomUUID } = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { fail } = require('../utils/envelope');
const { addDaysYmd } = require('../utils/istDate');
const { bookedMinutes } = require('../utils/sessionMeetDuration');
const { readBusy, overlapsIn, ACTIVE_SESSION_STATUSES, ACTIVE_LOCK_STATUSES } = require('../utils/sessionSlots');
const { startsInPast } = require('../utils/pastStart');

const TABLE = 'manual_booking_requests';
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const LEASE_MS = 3 * 60 * 1000; // as book_by_staff gives it
const MAX_AGE_MS = 2 * 864e5;
const WAIT_MS = 15000;
const POLL_MS = 150;
const MAX_TRIES = 12;

const validKey = (key) => typeof key === 'string' && KEY_PATTERN.test(key);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const lease = () => new Date(Date.now() + LEASE_MS).toISOString();

async function readRequest(key) {
  const { data, error } = await supabaseAdmin.from(TABLE).select('*').eq('request_key', key).maybeSingle();
  if (error) throw error;
  return data || null;
}

// ── writing ───────────────────────────────────────────────────────────────────

/**
 * booking: { kind, payment, sessions: [row], packageType, package, purchase, openPurchase, answer, record }
 *   rows carry their ids already; `openPurchase()` answers { purchase, total, used, number } to join, or null;
 *   `answer`: { sessions: [{ id }], status, body }, what a repeat of a package form gets back;
 *   `record`: a record, no events or messages
 * → { ok: true, rows, key, worker }
 *   { ok: false, conflicts }          a time is taken
 *   { ok: false, request }            this form was booked already
 *   { ok: false, reason }             'in_progress', 'payment_refunding', 'payment_used'
 * Throws when it cannot be written; nothing is left then either.
 */
async function book(req, booking) {
  const key = req.bookingKey || null;
  const worker = randomUUID();
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const now = new Date().toISOString();
    const join = booking.openPurchase ? await booking.openPurchase() : null;
    const inGroup = join && join.total > 1;
    const seen = new Set();
    const sessions = [];
    for (const base of booking.sessions) {
      const row = inGroup ? { ...base, package_group_id: join.purchase.id, package_session_number: join.number, session_count: join.total } : base;
      const [from, to] = [addDaysYmd(row.scheduled_date, -1), addDaysYmd(row.scheduled_date, 1)];
      const live = ACTIVE_SESSION_STATUSES.includes(row.status) && !(booking.record && startsInPast(row));
      if (live) {
        const busy = await readBusy(row.psychologist_id, from, to);
        const minutes = bookedMinutes({ packageType: booking.packageType, sessionType: row.session_type, durationMinutes: row.duration_minutes });
        const conflicts = overlapsIn(busy, { date: row.scheduled_date, time: row.scheduled_time, minutes });
        if (conflicts.length) return { ok: false, conflicts, row };
        busy.forEach((b) => seen.add(b.key));
      }
      sessions.push({ row, from, to, live });
    }
    const work = !booking.record && sessions.some((s) => !startsInPast(s.row));
    const { data, error } = await supabaseAdmin.rpc('book_by_staff', {
      p_key: key,
      p_created_by: req.user?.id || null,
      p_worker: worker,
      p_session_statuses: ACTIVE_SESSION_STATUSES,
      p_lock_statuses: ACTIVE_LOCK_STATUSES,
      p_now: now,
      p_seen: [...seen],
      p_work: {
        kind: booking.kind,
        work,
        answer: booking.answer || null,
        package: booking.package || null,
        payment: booking.payment,
        purchase: join ? null : booking.purchase || null,
        join: join ? { id: join.purchase.id, total: join.total, used: join.used, remaining: Math.max(join.total - join.used - 1, 0) } : null,
        sessions,
      },
    });
    if (error?.code === '23505' && /double_booking/.test(`${error.message || ''}${error.details || ''}`)) return { ok: false, conflicts: [], row: null };
    // Another submit of this form holds the key for longer than a booking takes.
    if (key && ['55P03', '57014'].includes(String(error?.code))) return { ok: false, reason: 'in_progress' };
    if (error) throw error;
    if (data?.ok) return { ok: true, rows: data.sessions, key: work ? key : null, worker };
    if (data?.reason === 'repeat') return { ok: false, request: data.request };
    // Somebody booked this therapist, or took the package's place, in between: read and decide again.
    if (!['changed', 'no_place', 'purchase_refunded'].includes(data?.reason)) {
      if (data?.reason) return { ok: false, reason: data.reason };
      throw new Error('book_by_staff gave no answer (migration 0071)');
    }
  }
  throw new Error("This therapist's times keep changing; nothing was booked.");
}

// ── events and messages ───────────────────────────────────────────────────────

/** The form's row while this program does its events and messages. Without a key there is no row. */
function holdOf(key, worker, steps = []) {
  if (!key) return { step: async () => true, renew: async () => {}, finish: async () => {} };
  const done = [...steps];
  const write = async (fields) => {
    const { data, error } = await supabaseAdmin.from(TABLE).update(fields)
      .eq('request_key', key).eq('work_by', worker).is('finished_at', null).select('request_key');
    if (error) throw error;
    if (!data?.length) throw new Error('another program finishes this booking');
  };
  return {
    /** true: this step is this program's to do, once. Throws when the row is another program's now. */
    step: async (name) => {
      if (done.includes(name)) return false;
      await write({ steps: [...done, name], work_until: lease() });
      done.push(name);
      return true;
    },
    renew: () => write({ work_until: lease() }),
    finish: () => write({ finished_at: new Date().toISOString() }),
  };
}

const follow = async (out, { again = false, steps = [] } = {}) => {
  const work = require('./staffBookingWork');
  const hold = holdOf(out.key, out.worker, steps);
  const lost = (error) => logger.error({ event: 'staff-booking.work-stopped', error: error?.message }, 'The events and messages of a staff booking are not finished; the sweeper goes on with them');
  try {
    const sessions = await work.readSessions(out.rows.map((r) => r.id));
    await work.makeEvents(sessions, hold, { again });
    await hold.step('calendar');
    // The answer does not wait for the messages.
    work.sendMessages(sessions, hold).then(() => hold.finish()).catch(lost);
  } catch (error) {
    lost(error);
  }
};

/** Takes over the events and messages of a program that stopped. null: it still works, or all is done. */
async function takeOver(key) {
  const worker = randomUUID();
  const { data, error } = await supabaseAdmin.from(TABLE).update({ work_by: worker, work_until: lease() })
    .eq('request_key', key).is('finished_at', null).lt('work_until', new Date().toISOString()).select('*');
  if (error) throw error;
  const row = data?.[0];
  if (!row) return null;
  const ids = row.answer?.sessions?.map((s) => s.id) || [row.session_id].filter(Boolean);
  await follow({ key, worker, rows: ids.map((id) => ({ id })) }, { again: true, steps: row.steps || [] });
  return row;
}

/** Work older than 2 days: a message that late would confuse. Closed in the step that finds it, so it is said once. */
async function closeOldWork(now) {
  const { data, error } = await supabaseAdmin.from(TABLE).update({ finished_at: new Date(now).toISOString() }).is('finished_at', null)
    .lt('work_until', new Date(now).toISOString()).lt('created_at', new Date(now - MAX_AGE_MS).toISOString()).select('session_id, answer');
  if (error) throw error;
  if (!data?.length) return;
  const sessions = data.flatMap((r) => r.answer?.sessions?.map((s) => s.id) || [r.session_id]).filter(Boolean);
  logger.error({ event: 'staff-booking.work-left', count: data.length, sessions }, `${data.length} staff booking(s) from more than 2 days ago never got all their events and messages, and will not by themselves. Please check these sessions`);
}

async function finishLostWork() {
  const now = Date.now();
  await closeOldWork(now);
  const { data, error } = await supabaseAdmin.from(TABLE).select('request_key').is('finished_at', null)
    .lt('work_until', new Date(now).toISOString()).gte('created_at', new Date(now - MAX_AGE_MS).toISOString())
    .order('created_at', { ascending: true }).limit(25);
  if (error) throw error;
  let taken = 0;
  for (const { request_key: key } of data || []) if (await takeOver(key)) taken += 1;
  if (taken) logger.warn({ event: 'staff-booking.work-taken-over', taken }, 'Finished the events and messages of staff bookings that were cut off');
  return taken;
}

// ── a repeat ──────────────────────────────────────────────────────────────────

const USED = 'This form was already used for a booking. Open a new form to book again.';
const IN_PROGRESS = 'This booking is still being created. Check the bookings list before trying again.';
const inProgress = (res) => fail(res, 409, IN_PROGRESS, 'REQUEST_IN_PROGRESS');

/** Waits until the first submit made its calendar events, or does so itself when that one stopped. */
async function eventsMade(row) {
  const until = Date.now() + WAIT_MS;
  let now = row;
  while (now && now.work_until && !now.finished_at && !(now.steps || []).includes('calendar') && Date.now() < until) {
    if (new Date(now.work_until) < new Date()) { await takeOver(row.request_key); return; }
    await sleep(POLL_MS);
    now = await readRequest(row.request_key);
  }
}

/** The first submit's answer. A row without `kind` is one of before 0071, when only /manual had keys. */
async function repeat(res, row, kind, readAnswer) {
  if (!row.completed_at && !row.session_id) return inProgress(res);
  if ((row.kind || 'manual') !== kind || !row.session_id) return fail(res, 409, USED, 'REQUEST_ALREADY_USED');
  await eventsMade(row);
  const first = await readAnswer(row);
  if (!first) return fail(res, 409, USED, 'REQUEST_ALREADY_USED');
  return res.status(first.status).json({ ...first.body, duplicate_submission: true });
}

/** @param {(row) => Promise<{status, body}|null>} readAnswer  the first answer, from the form's row */
const once = (kind, readAnswer, handler) => async (req, res) => {
  const key = req.body?.request_key;
  req.bookingKey = null;
  if (key === undefined || key === null || key === '') return handler(req, res);
  if (!validKey(key)) return fail(res, 400, "This form couldn't be sent. Close it, open it again and retry.", 'REQUEST_KEY_INVALID');
  try {
    // Before anything is checked: the first submit's own sessions would be in the way of the second.
    const before = await readRequest(key);
    if (before) return await repeat(res, before, kind, readAnswer);

    req.bookingKey = key;
    // A refusal is held back: the first submit may have been written while this one was looking.
    const answer = { status: 200, body: null };
    const held = Object.create(res, {
      status: { value(code) { answer.status = code; return held; } },
      json: { value(body) { answer.body = body; return held; } },
    });
    await handler(req, held);
    if (answer.status >= 400) {
      const first = await readRequest(key);
      if (first) return await repeat(res, first, kind, readAnswer);
    }
    return res.status(answer.status).json(answer.body);
  } catch (error) {
    logger.error({ event: 'staff-booking.failed', kind, code: error?.code, error: error?.message }, 'A staff booking could not be answered');
    return fail(res, 500, 'Something went wrong. Check the bookings list before trying again.');
  }
};

/** Sends book()'s refusal when it is not about a taken time. true when it did. */
function refused(res, out) {
  if (out.request || out.reason === 'in_progress') { inProgress(res); return true; } // `once` answers a finished one itself
  if (out.reason === 'payment_refunding') { fail(res, 409, 'This payment is being refunded, so no session is booked with it.', 'PAYMENT_REFUNDING'); return true; }
  if (out.reason === 'payment_used') { fail(res, 409, 'This payment already has its session.', 'PAYMENT_USED'); return true; }
  if (out.reason) { fail(res, 500, 'Failed to create the booking'); return true; }
  return false;
}

/** The first answer of a package form, as it was stored. */
const storedAnswer = async (row) => (row.answer ? { status: row.answer.status, body: row.answer.body } : null);

module.exports = { once, book, follow, refused, storedAnswer, finishLostWork, validKey, KEY_PATTERN, WAIT_MS, LEASE_MS };
