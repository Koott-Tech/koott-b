/**
 * Sends one message through its type's sender, once for one event, and records it (record.js).
 *
 * What the caller gets, as before this module:
 *   { success: true, data }                       the sender took it
 *   { success: false, skipped: true, reason }     nothing went out: off, made_up_number, missing_env, invalid_phone, no_record
 *   { success: false, error: { message } }        refused, busy or not reachable, after every try
 * and new:
 *   { success: false, unknown: true, reason }     it may have arrived: do not send it again
 *   repeated: true                                this event already had its message; nothing went out now
 *   later: true                                   the sender was busy or away: it certainly did not go,
 *                                                 and may go when tried later
 */
const crypto = require('crypto');
const logger = require('../logger');
const { TYPES, senderOf } = require('./types');
const record = require('./record');
const { sendsNothing } = require('../testNumbers');

const SENDERS = { interakt: require('./senders/interakt'), aws: require('./senders/aws') };

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const unknown = (more) => ({ success: false, unknown: true, reason: record.NOT_KNOWN, ...more });

/** An id worth keeping. Meta's own ids (wamid...) hold the phone number, so such a one is not kept. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const safeId = (id) => (UUID.test(id) || (/^[\w-]{1,100}$/.test(id) && !/^wamid|\d{7}/i.test(id)) ? String(id) : null);

/** The line of this event, or null while the record is away. A code or an alert waits only shortly. */
async function claimed(message, sender) {
  const asker = crypto.randomUUID();
  const { always } = TYPES[message.type];
  for (const ms of always ? [200] : [200, 1000, 3000]) {
    try { return await record.claim(message, sender, asker); } catch (_) { await wait(ms); }
  }
  try { return await record.claim(message, sender, asker); } catch (error) {
    logger.error({ event: 'whatsapp.record-failed', type: message.type, code: error?.code }, 'WhatsApp record cannot be written');
    return always ? { id: null, tries: 1 } : null;
  }
}

/** message: { type, recipient, to: { countryCode, phoneNumber } | null, values, code, subject, ... } */
async function deliver(message) {
  const { type } = message;
  const { tries: most, callbackData } = TYPES[type];
  const choice = senderOf(type);
  const sender = SENDERS[choice];
  const log = (level, event, more, text) => logger[level]({ event: `whatsapp.${event}`, type, sender: choice, ...more }, text);

  const mine = await claimed(message, choice);
  if (!mine) {
    if (!message.again) await record.tellStaff(message, record.NOT_RECORDED); // the person who pressed reads the answer
    return { success: false, skipped: true, reason: 'no_record' };
  }
  if (mine.line) {
    log('info', 'repeated', { line: mine.line.id, state: mine.line.state }, 'WhatsApp message not repeated');
    return mine.line.state === 'accepted'
      ? { success: true, repeated: true, data: { result: true, id: mine.line.message_id } }
      : unknown({ repeated: true });
  }

  const madeUp = message.to && sendsNothing(`${message.to.countryCode}${message.to.phoneNumber}`);
  const skip = !sender ? 'off' : madeUp ? 'made_up_number' : sender.missing() || (message.to ? null : 'invalid_phone');
  if (skip) {
    await record.finish(mine.id, skip === 'invalid_phone' ? 'refused' : 'off', { reason: skip, tries: mine.tries - 1 });
    log(['off', 'made_up_number'].includes(skip) ? 'info' : 'warn', 'skipped', { line: mine.id, reason: skip }, 'WhatsApp message not sent');
    return { success: false, skipped: true, reason: skip };
  }

  let result;
  for (let n = 1; ; n += 1) {
    try { result = await sender.send({ ...message, callbackData }); } catch (_) { result = { outcome: 'unknown', reason: 'sender_failed' }; }
    if (['accepted', 'unknown'].includes(result.outcome) || n >= most) break;
    log('info', 'try-again', { line: mine.id, reason: result.reason, tries: n }, 'WhatsApp message tried again');
    await wait(n * 1000);
    await record.nextTry(mine.id, mine.tries + n);
  }

  const { outcome, reason } = result;
  if (outcome === 'accepted') {
    const messageId = safeId(result.id);
    await record.finish(mine.id, 'accepted', { messageId });
    log('info', 'accepted', { line: mine.id, messageId }, 'WhatsApp message accepted, not yet known as delivered');
    return { success: true, data: result.answer };
  }
  if (outcome === 'unknown') {
    log('warn', 'not-known', { line: mine.id, reason }, 'WhatsApp message left without a clear answer');
    // Staff first: until the line is marked, the job whatsapp-record tells them, should this program stop here
    if (await record.tellStaff(message) || !mine.id) await record.finish(mine.id, 'not_known', { reason });
    return unknown();
  }
  await record.finish(mine.id, 'refused', { reason });
  log('error', 'refused', { line: mine.id, reason }, 'WhatsApp message not taken');
  return { success: false, ...(outcome === 'refused' ? {} : { later: true }), error: { result: false, message: `WhatsApp message not taken (${reason})` } };
}

module.exports = { deliver };
