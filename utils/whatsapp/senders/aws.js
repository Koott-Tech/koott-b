/**
 * Sends one template message through AWS End User Messaging Social. AWS passes Meta's own message
 * format on (SendWhatsAppMessage) and answers with a message id. It has no protection against
 * sending twice, so its library makes one request only; what a failure means is decided here, with
 * the same words as the Interakt sender.
 *
 * The task's own AWS sign-in is used: no key is read or passed here, and koott-b does not start with
 * a stored one (config/env.js). The one permission needed:
 *   social-messaging:SendWhatsAppMessage on arn:aws:social-messaging:<region>:<account>:phone-number-id/<id>
 *
 * Read on 23 December 2026:
 *   docs.aws.amazon.com/social-messaging/latest/APIReference/API_SendWhatsAppMessage.html
 *   docs.aws.amazon.com/social-messaging/latest/userguide/send-message-text.html
 *   docs.aws.amazon.com/general/latest/gr/end-user-messaging.html (Mumbai; version 20 and later)
 */
const https = require('https');
const env = require('../../../config/env');

const CONNECT_MS = 5000;
const LIMIT_MS = 10000;
/** Errors of a connection that was never made. */
const NOT_CONNECTED = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'];

let made; // { client, Command, region }
/** The library is loaded with the first message, so koott-b without a type on AWS never does. */
function connection() {
  const region = env.WHATSAPP_AWS_REGION;
  if (made?.region !== region) {
    const { SocialMessagingClient, SendWhatsAppMessageCommand } = require('@aws-sdk/client-socialmessaging');
    made = {
      region,
      Command: SendWhatsAppMessageCommand,
      client: new SocialMessagingClient({
        region,
        maxAttempts: 1,
        // A new connection each time: one kept open may be closed just as a message goes out on it.
        requestHandler: { connectionTimeout: CONNECT_MS, requestTimeout: LIMIT_MS, httpsAgent: new https.Agent({ keepAlive: false }) },
      }),
    };
  }
  return made;
}

/** koott-b does not start without the number and the template (config/env.js). */
const missing = () => null;

const text = (value) => ({ type: 'text', text: String(value) });

function bodyOf({ type, to, values, code }) {
  return JSON.stringify({
    messaging_product: 'whatsapp',
    to: `${to.countryCode}${to.phoneNumber}`,
    type: 'template',
    template: {
      name: env[`WHATSAPP_AWS_TPL_${type}`],
      language: { code: env.WHATSAPP_AWS_TPL_LANG },
      components: [
        { type: 'body', parameters: values.map(text) },
        // The "Copy code" button of a login code: Meta calls it a url button.
        ...(code ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [text(code)] }] : []),
      ],
    },
  });
}

function read(err) {
  const status = err?.$metadata?.httpStatusCode;
  if (status === 429) return { outcome: 'busy', reason: 'http_429' };
  if (err instanceof SyntaxError) return { outcome: 'unknown', reason: 'unreadable' };
  if (status >= 400 && status < 500 && status !== 408) return { outcome: 'refused', reason: `http_${status}` };
  if (status) return { outcome: 'unknown', reason: `http_${status}` };
  if (NOT_CONNECTED.includes(err?.code) || err?.syscall === 'connect') return { outcome: 'unreachable', reason: String(err.code || 'connect').toLowerCase() };
  // The library's own limit for making a connection; it gives no code.
  if (err?.name === 'TimeoutError' && /did not establish a connection/.test(err.message)) return { outcome: 'unreachable', reason: 'no_connection_in_time' };
  // No sign-in to AWS: there was nothing to sign the request with, so none was made.
  if (err?.name === 'CredentialsProviderError') return { outcome: 'refused', reason: 'no_aws_sign_in' };
  return { outcome: 'unknown', reason: err?.name === 'AbortError' ? 'no_answer_in_time' : 'request_failed' };
}

async function send(message) {
  let ready;
  try { ready = connection(); } catch (_) { return { outcome: 'refused', reason: 'no_aws_library' }; }
  const stop = new AbortController();
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => { resolve({ outcome: 'unknown', reason: 'no_answer_in_time' }); stop.abort(); }, LIMIT_MS);
  });
  const sent = (async () => {
    try {
      const answer = await ready.client.send(new ready.Command({
        originationPhoneNumberId: env.WHATSAPP_AWS_PHONE_NUMBER_ID,
        metaApiVersion: env.WHATSAPP_AWS_API_VERSION,
        message: new TextEncoder().encode(bodyOf(message)),
      }), { abortSignal: stop.signal });
      if (!answer?.messageId) return { outcome: 'unknown', reason: 'no_message_id' };
      return { outcome: 'accepted', id: answer.messageId, answer: { result: true, id: answer.messageId } };
    } catch (err) { return read(err); }
  })();
  try { return await Promise.race([sent, late]); } finally { clearTimeout(timer); }
}

module.exports = { missing, send };
