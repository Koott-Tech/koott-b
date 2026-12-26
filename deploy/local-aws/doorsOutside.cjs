/**
 * Preloaded (`node -r`) into every koott-b program doorsProof.js starts, and nowhere else: what
 * sessionWorkOutside.cjs plays, and a Razorpay that hands each order and each question to the proof's
 * own server, which counts them and takes its time.
 */
const Module = require('module');

const fetchNow = globalThis.fetch;
require('./sessionWorkOutside.cjs');
const load = Module._load;

const ask = async (what, body) => (await fetchNow(`http://127.0.0.1:${process.env.RAZORPAY_PORT}/${what}`, { method: 'POST', body: JSON.stringify(body) })).json();
class Razorpay {
  constructor() {
    this.orders = { create: (o) => ask('order', o), fetchPayments: (id) => ask('payments', { id }) };
  }
}
if (process.env.SLOW_JOB_MS) { // the job refund-check takes this long, and says when it begins and ends
  require('../../utils/razorpayRefunds').checkOpenRefunds = async () => {
    console.log('slow job begins');
    await new Promise((r) => { setTimeout(r, Number(process.env.SLOW_JOB_MS)); });
    console.log('slow job ends');
    return { success: true };
  };
}
Module._load = function stand(request, ...rest) {
  return request === 'razorpay' ? Razorpay : load.call(this, request, ...rest);
};
