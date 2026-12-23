/**
 * Preloaded (`node -r`) into every koott-b process that bookingFlow.js and assessmentFlow.js start,
 * and nowhere else.
 * It leaves koott-b's code as it is and makes the outside world unreachable from inside Node:
 *
 *   - a connection to one of the proof's own ports on 127.0.0.1 goes through (FLOW_PORTS);
 *   - api.razorpay.com and Google's two hosts go to the stand-in instead (FLOW_STAND_INS, a
 *     host → local port list): the Razorpay SDK and googleapis have no setting for the address;
 *   - every other host or port, and every DNS question, is refused and written to FLOW_LOG, which
 *     fails the run;
 *   - a server that names no address listens on 127.0.0.1 only.
 *
 * Both also run the process in macOS's sandbox with the same ports, so code that went
 * round this file would still get nowhere.
 */
const dgram = require('dgram');
const dns = require('dns');
const fs = require('fs');
const net = require('net');

const PORTS = new Set((process.env.FLOW_PORTS || '').split(',').filter(Boolean).map(Number));
const STAND_INS = new Map(Object.entries(JSON.parse(process.env.FLOW_STAND_INS || '{}')));
const LOCAL = new Set(['127.0.0.1', 'localhost', '::1', '']);

function refuse(what) {
  const from = (new Error().stack || '').split('\n').slice(3).find((l) => !l.includes('node:') && !l.includes(__filename)) || '';
  try { fs.appendFileSync(process.env.FLOW_LOG, `${JSON.stringify({ what, from: from.trim().replace(process.cwd(), '.') })}\n`); } catch (_) { /* the refusal still stands */ }
  return Object.assign(new Error(`flow: ${what} is outside, refused`), { code: 'EOUTSIDE' });
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  // net.connect and tls.connect pass one normalised [options, callback] array.
  const list = Array.isArray(args[0]) ? args[0] : args;
  let options = list[0];
  const callback = list.find((a) => typeof a === 'function');
  if (options === null || typeof options !== 'object') options = typeof options === 'string' && !/^\d+$/.test(options) ? { path: options } : { port: options, host: typeof list[1] === 'string' ? list[1] : '' };
  if (options.path && !options.port) return connect.call(this, options, callback); // a local pipe
  const host = String(options.host || options.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(options.port);
  if (LOCAL.has(host) && PORTS.has(port)) return connect.call(this, { ...options, host: '127.0.0.1' }, callback);
  if (STAND_INS.has(host) && port === 443) return connect.call(this, { ...options, host: '127.0.0.1', port: STAND_INS.get(host) }, callback);
  const err = refuse(`${host}:${port}`);
  process.nextTick(() => this.destroy(err));
  return this;
};

/** Names are never looked up: the allowed ones above need no lookup. */
const noLookup = (what) => (name, ...rest) => {
  const callback = rest.find((a) => typeof a === 'function');
  if (LOCAL.has(name)) {
    const all = rest[0] && rest[0].all;
    return process.nextTick(() => (all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4)));
  }
  const err = refuse(`dns ${what} ${name}`);
  if (callback) return process.nextTick(() => callback(err));
  throw err;
};
for (const name of Object.keys(dns).filter((k) => /^(lookup|resolve|reverse)/.test(k) && typeof dns[k] === 'function')) {
  dns[name] = noLookup(name);
  if (dns.promises[name]) dns.promises[name] = async (host) => (LOCAL.has(host) ? { address: '127.0.0.1', family: 4 } : Promise.reject(refuse(`dns ${name} ${host}`)));
}
for (const name of ['send', 'connect']) {
  dgram.Socket.prototype[name] = function noUdp() { throw refuse(`udp ${name}`); };
}

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function local(...args) {
  if (/^\d+$/.test(String(args[0])) && typeof args[1] !== 'string') return listen.call(this, args[0], '127.0.0.1', ...args.slice(1));
  return listen.apply(this, args);
};
