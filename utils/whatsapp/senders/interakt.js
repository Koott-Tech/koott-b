/**
 * Sends one template message through Interakt: POST https://api.interakt.ai/v1/public/message/
 * with `Authorization: Basic <INTERAKT_API_KEY>`. The templates are kept and approved there.
 *
 * send() makes one request and answers what is known about it (utils/whatsapp/deliver.js):
 *   { outcome: 'accepted', id, answer }  Interakt took it. Taken, not delivered
 *   { outcome: 'refused' | 'busy' | 'unreachable', reason }  it certainly was not taken
 *   { outcome: 'unknown', reason }       it left, and what became of it is not known
 * Interakt's own words can hold a name or a number, so of a refusal only a short reason is kept.
 */
const https = require('https');
const env = require('../../../config/env');

const LIMIT_MS = 10000; // to connect, and again for the whole answer
const key = () => (env.INTERAKT_API_KEY || '').trim();

/** Why nothing can be sent now, or null. */
const missing = () => (key() ? null : 'missing_env');

function bodyOf({ type, to, values, code, callbackData }) {
  const language = ['OTP', 'SAFETY_ALERT', 'URGENT_TASK'].includes(type) ? env[`INTERAKT_TPL_${type}_LANG`] : 'en';
  return JSON.stringify({
    countryCode: to.countryCode,
    phoneNumber: to.phoneNumber,
    type: 'Template',
    template: {
      name: env[`INTERAKT_TPL_${type}`],
      languageCode: language || 'en',
      bodyValues: values,
      ...(code ? { buttonValues: { 0: [code] } } : {}),
    },
    ...(callbackData ? { callbackData } : {}),
  });
}

/** What Interakt's answer means. Only a clear yes and a clear no count. */
function read(status, text) {
  if (status === 429) return { outcome: 'busy', reason: 'http_429' };
  let answer;
  try { answer = JSON.parse(text); } catch (_) { return { outcome: 'unknown', reason: `http_${status}_unreadable` }; }
  if (status >= 200 && status < 300) {
    // A 2xx can still say result: false (not on WhatsApp, template paused).
    if (answer?.result === true) return { outcome: 'accepted', id: answer.id, answer };
    return answer?.result === false ? { outcome: 'refused', reason: `http_${status}_result_false` } : { outcome: 'unknown', reason: `http_${status}_no_result` };
  }
  return status >= 400 && status < 500 && status !== 408
    ? { outcome: 'refused', reason: `http_${status}` } : { outcome: 'unknown', reason: `http_${status}` };
}

function send(message) {
  return new Promise((resolve) => {
    const body = bodyOf(message);
    let connected = false; // until then not one byte of the message has left
    let timer;
    // A connection of its own: one kept open from before may be closed at the other end just as the
    // message goes out, and then nobody knows whether it was taken.
    const agent = new https.Agent({ keepAlive: true });
    const end = (result) => { clearTimeout(timer); resolve(result); agent.destroy(); };
    const lost = (reason) => end({ outcome: connected ? 'unknown' : 'unreachable', reason });

    const req = https.request({
      agent,
      hostname: 'api.interakt.ai',
      port: 443,
      path: '/v1/public/message/',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Basic ${key()}`,
      },
    }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.on('end', () => end(read(res.statusCode, Buffer.concat(parts).toString('utf8'))));
      res.on('error', () => lost('answer_cut_off'));
    });
    const limit = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { lost(connected ? 'no_answer_in_time' : 'no_connection_in_time'); req.destroy(); }, LIMIT_MS);
    };
    const left = () => { connected = true; limit(); };
    limit();
    req.on('socket', (socket) => socket.once(socket.encrypted ? 'secureConnect' : 'connect', left));
    req.on('error', (err) => lost(typeof err.code === 'string' ? err.code.toLowerCase() : 'request_failed'));
    req.end(body);
  });
}

module.exports = { missing, send };
