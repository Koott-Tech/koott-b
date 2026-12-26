/**
 * A stand-in for a session pooler (Supabase's), for the proofs on this Mac: it keeps each connection to the server
 * when its client has gone, and hands it to the next client with the same login and database. So a new client can be
 * in a session that began long ago. start({ port }) answers { port, handedOn, url(address), close() }.
 */
const net = require('net');

async function start({ port }) {
  const kept = new Map(); // login and database: server connections without a client, each with its greeting
  const all = new Set();
  const is = { handedOn: 0 };
  const OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]); // the server's "you are who you say"
  const pooler = net.createServer((client) => {
    let [server, who, greeting] = [null, null, Buffer.alloc(0)];
    all.add(client);
    client.on('error', () => {});
    const serve = (s) => {
      server = s;
      s.client = client;
      s.removeAllListeners('data');
      s.on('data', (d) => {
        // The sign-in goes through as it is; what the server says after it is kept for the next client.
        if (!s.greeting) {
          greeting = Buffer.concat([greeting, d]);
          const at = greeting.indexOf(OK);
          if (at >= 0 && greeting.at(-6) === 0x5a) s.greeting = greeting.subarray(at); // ends with "ready"
        }
        client.write(d);
      });
    };
    client.on('data', (d) => {
      if (!who) {
        const said = d.subarray(8).toString().split('\0');
        who = ['user', 'database'].map((name) => said[said.indexOf(name) + 1]).join(' ');
        const idle = (kept.get(who) || []).pop();
        if (idle) { is.handedOn += 1; serve(idle); client.write(idle.greeting); return; }
        const key = who;
        const s = net.connect(port, '127.0.0.1');
        all.add(s);
        s.on('error', () => {});
        s.on('close', () => { all.delete(s); kept.set(key, (kept.get(key) || []).filter((x) => x !== s)); s.client?.destroy(); });
        serve(s);
        s.write(d);
        return;
      }
      const bye = d.length >= 5 && d.subarray(-5).equals(Buffer.from([0x58, 0, 0, 0, 4]));
      const rest = bye ? d.subarray(0, -5) : d;
      if (rest.length) server.write(rest);
      if (bye) client.end();
    });
    client.on('close', () => {
      all.delete(client);
      if (!server) return;
      server.client = null;
      if (!server.greeting || server.destroyed) { server.destroy(); return; }
      server.removeAllListeners('data');
      server.on('data', () => {});
      kept.set(who, [...(kept.get(who) || []), server]);
    });
  });
  await new Promise((resolve) => { pooler.listen(0, '127.0.0.1', resolve); });
  is.port = pooler.address().port;
  is.url = (address) => { const u = new URL(address); u.port = is.port; return u.toString(); };
  is.close = () => { all.forEach((s) => s.destroy()); pooler.close(); };
  return is;
}

module.exports = { start };
