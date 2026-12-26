/**
 * Preloaded (`node -r`) into every koott-b process that sessionWorkProof.js and sessionWorkPaths.js start,
 * and nowhere else. Razorpay's, Google's and the mail library are played here and hand what they get to the proof's own
 * server (OUTSIDE_PORT), Interakt's https connection goes to INTERAKT_PORT, and anything else than
 * this machine is refused. koott-b's own code is as it is.
 *
 * The process can be killed at one of its requests to the database: { at: 3, when: 'after' } is after
 * the third, counted from the first one to `from`, when its answer is in and koott-b has not seen it.
 */
const crypto = require('crypto');
const https = require('https');
const Module = require('module');
const net = require('net');

const { OUTSIDE_PORT, INTERAKT_PORT, DATABASE_API_URL } = process.env;
const fetchNow = globalThis.fetch;

https.Agent.prototype.createConnection = () => net.connect(Number(INTERAKT_PORT), '127.0.0.1');

async function outside(path, body) {
  let answer;
  try {
    answer = await fetchNow(`http://127.0.0.1:${OUTSIDE_PORT}/${path}`, { method: 'POST', body: JSON.stringify(body) });
  } catch (_) { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
  const data = await answer.json();
  if (!answer.ok) throw Object.assign(new Error(`answered ${answer.status}`), { code: answer.status, response: { status: answer.status, data } });
  return data;
}

class OAuth2 {
  setCredentials(c) { this.credentials = c; this.who = c.access_token; }
  async getAccessToken() { return { token: this.who }; }
}
class JWT { constructor() { this.who = 'service-account'; } async authorize() { return {}; } }
const google = {
  auth: { OAuth2, JWT },
  calendar: ({ auth }) => ({ events: {
    insert: async (p) => ({ data: await outside('google/insert', { account: auth.who, event: p.requestBody || p.resource }) }),
    get: async (p) => ({ data: await outside('google/get', { account: auth.who, id: p.eventId }) }),
    patch: async (p) => ({ data: await outside('google/patch', { account: auth.who, id: p.eventId, event: p.requestBody }) }),
    delete: async (p) => ({ data: await outside('google/delete', { account: auth.who, id: p.eventId }) }),
  } }),
};
const nodemailer = {
  createTransport: () => ({
    use() {},
    verify: async () => true,
    async sendMail(mail) {
      const { to, subject, html, text } = mail;
      mail.onAllSent?.(); // the server has it all; its answer is still to come
      await outside('mail', { to, subject, text: `${html || ''} ${text || ''}` });
      return { accepted: [to], messageId: 'm' };
    },
  }),
};
class Razorpay {
  constructor() {
    const ask = (what, body) => outside(`razorpay/${what}`, body);
    this.orders = {
      create: async (o) => { const made = { id: `order_${crypto.randomBytes(7).toString('hex')}`, amount: o.amount, currency: 'INR', status: 'created' }; await ask('made', { ...made, receipt: o.receipt }); return made; },
      fetch: (id) => ask('order', { id }), fetchPayments: (id) => ask('paid', { id }),
    };
    this.payments = { all: (o) => ask('all', o), fetch: (id) => ask('payment', { id }), fetchMultipleRefund: async () => ({ items: [] }), refund: (id, more) => ask('refund', { ...more, id }) };
  }
}
const load = Module._load;
Module._load = function stand(request, ...rest) {
  if (request === 'googleapis') return { google };
  if (request === 'nodemailer') return nodemailer;
  if (request === 'razorpay') return Razorpay;
  return load.call(this, request, ...rest);
};

const stop = { at: 0, when: 'before', from: 'rpc/take_session_work', seen: 0 };
globalThis.fetch = async (url, ...rest) => {
  const to = String(url?.url || url);
  if (!to.startsWith(DATABASE_API_URL)) throw new Error('outside is refused');
  if (stop.seen || to.includes(stop.from)) stop.seen += 1;
  const now = stop.at && stop.seen === stop.at;
  if (now && stop.when === 'before') process.kill(process.pid, 'SIGKILL');
  const answer = await fetchNow(url, ...rest);
  if (now) process.kill(process.pid, 'SIGKILL');
  return answer;
};
module.exports = stop;
