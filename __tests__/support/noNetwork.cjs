/**
 * Preloaded with `node -r` into a command that a test starts with production's addresses: nothing leaves
 * this process. Each attempt to connect fails as if there were no way there, and its host goes into the file named
 * in ATTEMPTS, one per line. No name is looked up either.
 */
const fs = require('fs');
const net = require('net');
const dns = require('dns');

const note = (what) => fs.appendFileSync(process.env.ATTEMPTS, `${what}\n`);
const nobody = () => Object.assign(new Error('connect EHOSTUNREACH (noNetwork.cjs)'), { code: 'EHOSTUNREACH' });

net.Socket.prototype.connect = function connect(...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args; // net.connect hands its words on as one list
  const at = typeof first === 'object' && first ? first : typeof first === 'number' ? { host: second } : { path: first };
  note(at.path && !at.host ? 'a socket on this machine' : at.host || 'localhost');
  process.nextTick(() => this.destroy(nobody()));
  return this;
};
const noName = (host, ...rest) => { note(host); process.nextTick(rest.at(-1), nobody()); };
const noNames = async (host) => { note(host); throw nobody(); };
['lookup', 'resolve', 'resolve4', 'resolve6'].forEach((name) => { dns[name] = noName; dns.promises[name] = noNames; });
// nodemailer asks through a resolver of its own.
['resolve', 'resolve4', 'resolve6'].forEach((name) => { dns.Resolver.prototype[name] = noName; dns.promises.Resolver.prototype[name] = noNames; });
