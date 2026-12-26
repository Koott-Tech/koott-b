/**
 * Staff send the WhatsApp message of a session once more (story 7.3, criterion 10).
 *
 *   POST /api/admin/sessions/:sessionId/whatsapp-again      Operations and admins (utils/staffRoles.js)
 *   body  { to: 'client' | 'therapist' }, and with the yes also { sure: true, seen: <from the question> }
 *   200   { success: true, message, data: { to, result: 'sent', repeated } }
 *   else  { success: false, message, code }, and nothing went out now:
 *         409 ASK_FIRST     without `sure`, or when the last message is another one since the question, also
 *                           when this yes was refused. `message` is the question to show, and `seen` goes
 *                           back with the yes
 *         409 STILL_GOING   koott-b is sending one, or still does the work of this session by itself
 *         409 NOT_NOW       the session is cancelled or has begun
 *         409 NO_PHONE      no phone number that WhatsApp can use
 *         502 NOT_SENT      WhatsApp did not take it, or it is switched off. The next press asks again
 *         502 NOT_KNOWN     it may have arrived: not to be pressed again before somebody asked
 *
 * Only a person presses it; no job calls it. `seen` names the last message as the question showed it. It
 * is one message for each, however often the yes comes and however many people say it at the same moment: it
 * names the event of the record (utils/whatsapp/record.js), which is unique in the database and never goes
 * out a second time, not even after a refusal: that needs a new question. Its line also tells scripts/repair-bookings.js
 * that people were told. It says the session as it is now, in the words of the last message about it: the
 * booking, or its new time.
 */
const { supabaseAdmin } = require('../config/supabase');
const auditLogger = require('../utils/auditLogger');
const { A: AUDIT } = require('../utils/auditActions');
const { fail } = require('../utils/envelope');
const logger = require('../utils/logger');
const { UUID_RE } = require('../utils/staffRoles');
const { MAY_GO, noteSent } = require('../utils/whatsapp/record');
const { readSessions } = require('../services/staffBookingWork');

const TYPES = { client: 'BOOKING_CONFIRMATION', therapist: 'SESSION_NOTIFICATION' };
const STATES = {
  accepted: 'WhatsApp took the last one, so it has probably arrived.',
  not_known: 'The last one may have arrived: nobody knows.',
  refused: 'The last one was not taken.',
  off: 'The last one was not sent.',
};
/** The two names only: not a list, nor what every object has. */
const isPerson = (to) => typeof to === 'string' && Object.hasOwn(TYPES, to);
const SEEN_RE = /^(none|[0-9a-f-]{36}\.[a-z_]{2,12})$/;
const must = ({ data, error }) => { if (error) throw error; return data; };

async function sendAgain(req, res) {
  const { sessionId } = req.params;
  const { to, seen, sure } = req.body || {};
  if (!UUID_RE.test(sessionId)) return fail(res, 404, 'Session not found.');
  if (!isPerson(to)) return fail(res, 400, 'Say who gets the message: client or therapist.');
  if (sure === true && !(typeof seen === 'string' && SEEN_RE.test(seen))) return fail(res, 400, 'Send back what the question gave as `seen`.');
  try {
    const [session] = await readSessions([sessionId]);
    if (!session) {
      const there = must(await supabaseAdmin.from('sessions').select('id').eq('id', sessionId).maybeSingle());
      return there ? fail(res, 409, 'This session is cancelled or has begun, so no message is sent.', 'NOT_NOW') : fail(res, 404, 'Session not found.');
    }
    const phone = to === 'client' ? session.client.phone_number : session.psychologist.phone;
    if (!phone) return fail(res, 409, `There is no phone number of the ${to}.`, 'NO_PHONE');
    const [last] = must(await supabaseAdmin.from('whatsapp_messages').select('id, event, state, message_type, created_at')
      .eq('subject', `session:${sessionId}`).eq('recipient', to).in('message_type', [TYPES[to], 'RESCHEDULED']).order('created_at', { ascending: false }).limit(1));
    const work = must(await supabaseAdmin.from('session_work').select('id').eq('session_id', sessionId).is('finished_at', null).limit(1));
    const stillGoing = () => fail(res, 409, 'koott-b is still working on the messages of this session and sends them by itself. Please look again in ten minutes.', 'STILL_GOING');
    if (last?.state === 'sending' || work.length) return stillGoing();
    const own = `session:${sessionId}/again/${to}/${seen}`; // the message of this yes, as eventOf names it
    const shownAs = (line) => (line ? `${line.id}.${line.state}` : 'none');
    const askFirst = (line) => fail(res, 409, `${STATES[line?.state] || 'koott-b does not know whether one was sent before.'} If you send it again, the ${to} may get it twice. Please ask them first if you can. Send it again?`, { code: 'ASK_FIRST', seen: shownAs(line) });
    const didNotGo = (line) => MAY_GO.includes(line?.state);
    if (sure !== true || (seen !== shownAs(last) && (last?.event !== own || didNotGo(last)))) return askFirst(last);

    const whatsapp = require('../utils/whatsapp');
    const { clientName, psychologistName } = session;
    const link = session.google_meet_link;
    const details = {
      event: { session: sessionId, therapist: session.psychologist_id, again: seen },
      date: session.scheduled_date, time: session.time, meetLink: link && !link.includes('meet.google.com/new') ? link : null,
    };
    let sent;
    if (last?.message_type === 'RESCHEDULED') {
      sent = await whatsapp.sendRescheduleNotification(phone, to === 'client'
        ? { ...details, recipientName: clientName, otherPartyName: psychologistName, recipientRole: 'client' }
        : { ...details, recipientName: psychologistName, otherPartyName: clientName });
    } else if (to === 'client') sent = await whatsapp.sendBookingConfirmation(phone, { ...details, clientName, psychologistName });
    else sent = await whatsapp.sendSessionNotificationPsychologist(phone, { ...details, therapistName: psychologistName, clientName });

    const result = sent.success ? 'sent' : sent.unknown ? 'not known' : 'not sent';
    if (!sent.repeated) {
      await auditLogger.logRequest(req, AUDIT.WHATSAPP_SENT_AGAIN, 'session', sessionId, { to, seen, result });
      if (sent.success) await noteSent(sessionId, to).catch((e) => logger.warn({ event: 'whatsapp.again-note', session: sessionId, code: e?.code }, 'Sent again, but not noted on the session'));
    }
    const tookIt = () => res.status(200).json({ success: true, message: 'WhatsApp took the message.', data: { to, result: 'sent', repeated: Boolean(sent.repeated) } });
    if (sent.success) return tookIt();
    if (sent.repeated) { // a double click: the first of the two is sending it, or it is done by now
      const [line] = must(await supabaseAdmin.from('whatsapp_messages').select('id, state').eq('event', own).limit(1));
      if (line?.state === 'sending') return stillGoing();
      if (line?.state === 'accepted') return tookIt();
      if (didNotGo(line)) return askFirst(line);
    }
    if (sent.unknown) return fail(res, 502, `WhatsApp gave no clear answer. The message may have arrived, so please ask the ${to} before you send it again.`, 'NOT_KNOWN');
    if (sent.reason === 'invalid_phone') return fail(res, 409, `WhatsApp cannot use the phone number of the ${to}. Please check it.`, 'NO_PHONE');
    return fail(res, 502, ['off', 'missing_env'].includes(sent.reason) ? 'WhatsApp messages of this kind are switched off, so it was not sent.' : 'WhatsApp did not take the message, so it was not sent. Please try again in a few minutes.', 'NOT_SENT');
  } catch (error) {
    logger.error({ event: 'whatsapp.again-failed', session: sessionId, code: error?.code }, 'A WhatsApp message could not be sent again');
    return fail(res, 500, 'koott-b could not finish this. Please look at the session again before you repeat it.');
  }
}

module.exports = { sendAgain };
