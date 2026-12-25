/** Loaded first into every process of the check (story 9.1, criterion 1): the build must ask nobody anything. */
const dns = require('dns');
const net = require('net');

const refuse = (what) => { process.stderr.write(`ASKED THE NETWORK: ${what}\n`); throw new Error(`The check has no network (${what})`); };
net.Socket.prototype.connect = function connect(...args) {
  const [to] = args.flat();
  return refuse(typeof to === 'object' ? to?.path || `${to?.host}:${to?.port}` : to);
};
for (const from of [dns, dns.promises]) for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6']) from[name] = (host) => refuse(host);
