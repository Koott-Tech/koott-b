/**
 * The record of WhatsApp messages (whatsapp_messages, migration 0073), and what keeps one event to
 * one message over two processes, a restart and a change of sender.
 *
 * The line is written before the request goes out, and its `event` is unique: of two that come with
 * the same event, one gets the line and sends. A later one may send only when the line says the
 * message certainly did not go (refused, off). What staff send again (`again`) never goes twice under one
 * event: after a refusal the next question names a new one.
 *
 *   sending    the request is going out. Still so after a stop: the job below makes it not_known
 *   accepted   the sender took it. Not the same as delivered
 *   refused    it was not taken
 *   off        nothing was sent: the type is off, or Interakt has no key
 *   not_known  it may have arrived: never sent again by koott-b, and shown to staff
 *
 * No phone number, name, text, link or code is stored.
 */
const crypto = require('crypto');
const logger = require('../logger');
const { supabaseAdmin } = require('../../config/supabase');
const { isMissing } = require('../schemaReady');
const { fetchAll } = require('../fetchAll');

const TABLE = 'whatsapp_messages';
const KEEP_DAYS = 90;
const STOPPED_AFTER_MS = 5 * 60 * 1000; // longer than every try of one message together
const NOT_KNOWN = 'not known, it may have arrived';
const NOT_RECORDED = 'not sent (no_record)';
const TELL_AGAIN_MS = [1000, 5000, 30000, 120000, 600000]; // while the database is away
const MAY_GO = ['refused', 'off'];

const now = () => new Date().toISOString();

/** The session's start as one text, whichever way a caller writes the time. */
const startOf = ({ date, time }) => (date && time ? `${String(date).slice(0, 10)}T${String(time).slice(0, 5)}` : null);

/** Do two lines tell the same about the session? A therapist counts when both lines name one. */
const sameState = (a, b) => a.starts_at === b.starts_at && !(a.therapist_id && b.therapist_id && a.therapist_id !== b.therapist_id);

const bookingEvent = (subject, type, recipient) => `${subject}/${type}/${recipient}`;

/**
 * The name of an event. Without a subject each is its own; when staff send again, each press is one.
 * A booking is one event for ever. A change of time or therapist is named by the session's version
 * it was made from (`from`) and what it changes to: told twice it is the same event, whatever was
 * told in between, and going back to an earlier time is a new one. Where the caller has no version
 * (a reminder, an assessment) the last different change this person was told stands in for it.
 */
async function eventOf(id, { type, subject, recipient, change, again, from, ...state }) {
  if (subject && again) return `${subject}/again/${recipient}/${again === true ? id : again}`;
  if (!subject) return `once/${type}/${recipient}/${id}`;
  const base = bookingEvent(subject, type, recipient);
  if (!change) return base;
  const to = `${state.starts_at}/${state.therapist_id || 'same'}`;
  if (from) return `${base}/from/${from}/${to}`;
  const lines = await fetchAll(() => supabaseAdmin.from(TABLE).select('id, event, message_type, starts_at, therapist_id, created_at')
    .eq('subject', subject).eq('recipient', recipient).order('id'), { order: [['created_at', 'desc']] });
  // Changes only: a late booking message or a reminder says nothing about what came before.
  const before = lines.find((line) => line.starts_at && line.message_type !== 'SESSION_REMINDER' && /\/(from|after)\//.test(line.event) && !sameState(line, state));
  return `${base}/${to}/after/${before ? before.id : 'start'}`;
}

/**
 * Was this booking told before there was a record, or in the old system? sessions.whatsapp_sent_at
 * says so. The booking work sets that mark right before it sends, so only an older one counts, and
 * only while neither of the booking's two messages has a line here.
 */
async function toldBefore({ type, subject, change, again }) {
  const [table, id] = String(subject || '').split(':');
  if (table !== 'session' || change || again || !['BOOKING_CONFIRMATION', 'SESSION_NOTIFICATION'].includes(type)) return false;
  const { data, error } = await supabaseAdmin.from('sessions').select('whatsapp_sent_at').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data?.whatsapp_sent_at || Date.now() - Date.parse(data.whatsapp_sent_at) < STOPPED_AFTER_MS) return false;
  const { data: lines, error: lineError } = await supabaseAdmin.from(TABLE).select('id')
    .in('event', [bookingEvent(subject, 'BOOKING_CONFIRMATION', 'client'), bookingEvent(subject, 'SESSION_NOTIFICATION', 'therapist')]).limit(1);
  if (lineError) throw lineError;
  return !lines.length;
}

/**
 * Asks for the one message of an event. `asker` is this caller's own id, the same when it asks again
 * after an answer of the database was lost: a line it already holds is then known as its own. Answers
 *   { id, tries }  the caller sends, and then calls finish()
 *   { line }       somebody else has it, or it is done: nothing may be sent
 *   { id: null }   the table is not there yet (migration 0073): sent as before it, without a line
 * Throws when the database cannot be asked.
 */
async function claim(message, sender, asker = crypto.randomUUID()) {
  const id = asker;
  try {
    if (await toldBefore(message)) return { line: { state: 'accepted', message_id: null } };
    const event = await eventOf(id, message);
    const line = {
      id, event, message_type: message.type, subject: message.subject || null, recipient: message.recipient,
      starts_at: message.starts_at || null, therapist_id: message.therapist_id || null,
      sender, state: 'sending', tries: 1, last_try_at: now(), asker,
    };
    const { error } = await supabaseAdmin.from(TABLE).insert(line);
    if (!error) return { id, tries: 1 };
    if (error.code !== '23505') throw error;
    const { data: found, error: readError } = await supabaseAdmin.from(TABLE)
      .select('id, state, tries, message_id, asker').eq('event', event).maybeSingle();
    if (readError) throw readError;
    if (found?.state === 'sending' && found.asker === asker) return { id: found.id, tries: found.tries };
    if (!found || message.again || !MAY_GO.includes(found.state)) return { line: found || { state: 'sending' } };
    const tries = found.tries + 1;
    const { data: taken, error: takeError } = await supabaseAdmin.from(TABLE)
      .update({ sender, state: 'sending', reason: null, tries, last_try_at: now(), finished_at: null, asker })
      .eq('id', found.id).eq('state', found.state).eq('tries', found.tries).select('id'); // of two, one
    if (takeError) throw takeError;
    return taken?.length ? { id: found.id, tries } : { line: { ...found, state: 'sending' } };
  } catch (error) {
    if (!isMissing(error)) throw error;
    logger.warn({ event: 'whatsapp.no-record' }, 'WhatsApp record missing: migration 0073 is not applied');
    return { id: null, tries: 1 };
  }
}

/** Changes one line. A line that could not be changed stays `sending`, and becomes not_known. */
async function change(id, fields) {
  if (!id) return;
  try {
    let { error } = await supabaseAdmin.from(TABLE).update(fields).eq('id', id);
    if (error) ({ error } = await supabaseAdmin.from(TABLE).update(fields).eq('id', id));
    if (error) logger.error({ event: 'whatsapp.record-failed', line: id, code: error.code }, 'WhatsApp record not updated');
  } catch (_) {
    logger.error({ event: 'whatsapp.record-failed', line: id }, 'WhatsApp record not updated');
  }
}

const nextTry = (id, tries) => change(id, { tries, last_try_at: now() });
const finish = (id, state, { tries, reason = null, messageId = null } = {}) => change(id, {
  state, reason, message_id: messageId, finished_at: now(), ...(tries === undefined ? {} : { tries }),
});

/**
 * Changes sessions.whatsapp_error from what it holds now: written only while it still holds what was read,
 * else read again. The client's and the therapist's messages end at the same moment, and neither may write
 * over the note of the other.
 */
async function changeNote(id, change) {
  for (let i = 0; i < 5; i += 1) {
    const { data, error: readError } = await supabaseAdmin.from('sessions').select('whatsapp_error').eq('id', id).maybeSingle();
    if (readError) throw readError;
    if (!data) return;
    const old = data.whatsapp_error ?? null;
    const text = change(old || '') || null;
    if (text === old) return;
    const write = supabaseAdmin.from('sessions').update({ whatsapp_error: text }).eq('id', id);
    const { data: done, error } = await (old === null ? write.is('whatsapp_error', null) : write.eq('whatsapp_error', old)).select('id');
    if (error) throw error;
    if (done?.length) return;
  }
  throw new Error('The note on the session changed each time it was read');
}

const note = (id, text) => changeNote(id, (old) => (old.includes(text) ? old : [old, text].filter(Boolean).join('; ').slice(0, 500)));

/** Staff sent this person's message again: what was noted about it is over, and the client was told. */
async function noteSent(id, to) {
  await changeNote(id, (old) => old.split('; ').filter((x) => x && !x.startsWith(`${to}: `)).join('; '));
  if (to !== 'client') return;
  const { error } = await supabaseAdmin.from('sessions').update({ whatsapp_sent_at: now() }).eq('id', id).is('whatsapp_sent_at', null);
  if (error) throw error;
}

/**
 * Notes on the session that a message's fate is not known, or that it did not go because the record
 * was away: where a failed WhatsApp message is noted too (sessions.whatsapp_error), and the nightly
 * check tells staff of both. That check comes once, at midnight, so a message that may be missing is
 * also a task for Operations, one for the booking and one for each new time (story 7.3). The booking's own
 * mark that the messages were sent stays as it is.
 * While the database is away it goes on trying, without holding up the caller. Answers whether staff know:
 * a line that says `sending` until they do is told by the job below, should this program stop.
 */
async function tellStaff(message, what = NOT_KNOWN, waits = TELL_AGAIN_MS) {
  const { subject, recipient, retried } = message;
  const [table, id] = String(subject || '').split(':');
  if (table !== 'session') return true;
  // Which change: from the message, or for the job from the name of its event (eventOf)
  const turn = message.from || /\/from\/([^/]+)\//.exec(message.event || '')?.[1];
  const about = { type: message.type || message.message_type, startsAt: message.starts_at, turn };
  try {
    await note(id, `${recipient}: ${what}`);
    if (what === NOT_KNOWN) await require('../../services/bookingEmailTask').tellWhatsappNotKnown(id, recipient, about);
    else if (!retried) await require('../../services/bookingEmailTask').tellWhatsappNotSent(id, recipient, about);
    return true;
  } catch (error) {
    logger[waits.length ? 'warn' : 'error']({ event: 'whatsapp.note-failed', session: id, code: error?.code }, 'WhatsApp result not noted on the session, or no task made of it');
    if (waits.length) setTimeout(() => tellStaff(message, what, waits.slice(1)), waits[0]).unref();
    return false;
  }
}

/** Does sessions.whatsapp_error hold something staff have to hear of, though the session is marked as told? */
const forStaff = (error) => [NOT_KNOWN, NOT_RECORDED].some((what) => String(error || '').includes(what));

/**
 * The whatsapp-record job, every 5 minutes: a line left `sending` by a stop becomes not_known and is
 * shown to staff, and lines older than KEEP_DAYS go. Throws when the database refuses.
 */
async function tidyRecord() {
  const stoppedBefore = new Date(Date.now() - STOPPED_AFTER_MS).toISOString();
  const left = await fetchAll(() => supabaseAdmin.from(TABLE).select('id, event, subject, recipient, message_type, starts_at')
    .eq('state', 'sending').lt('last_try_at', stoppedBefore).order('id'));
  // Staff first: a line that is marked is never looked at again. One they could not be told of waits for the next run
  const ids = [];
  for (const line of left) if (await tellStaff(line, NOT_KNOWN, [])) ids.push(line.id);
  let notKnown = 0;
  // A few at a time: an answer holds 1,000 lines at most, and nobody would hear of the others.
  for (let i = 0; i < ids.length; i += 100) {
    const { data: stopped, error } = await supabaseAdmin.from(TABLE)
      .update({ state: 'not_known', reason: 'stopped', finished_at: now() })
      .in('id', ids.slice(i, i + 100)).eq('state', 'sending').lt('last_try_at', stoppedBefore).select('id, message_type');
    if (error) throw error;
    for (const line of stopped) {
      logger.warn({ event: 'whatsapp.not-known', line: line.id, type: line.message_type, reason: 'stopped' }, 'WhatsApp message left without an answer');
    }
    notKnown += stopped.length;
  }
  const { error: oldError } = await supabaseAdmin.from(TABLE).delete()
    .lt('created_at', new Date(Date.now() - KEEP_DAYS * 86400000).toISOString());
  if (oldError) throw oldError;
  const untold = left.length - ids.length;
  return untold ? { success: false, reason: `staff could not be told of ${untold} WhatsApp messages`, notKnown } : { success: true, notKnown };
}

module.exports = { MAY_GO, noteSent, startOf, claim, nextTry, finish, tellStaff, tidyRecord, forStaff, NOT_KNOWN, NOT_RECORDED };
