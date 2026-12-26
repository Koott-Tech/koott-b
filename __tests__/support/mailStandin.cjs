/**
 * A mail server on this machine for tests (story 5.9): it speaks enough SMTP to take a login and an
 * email, and notes what it was given. Its certificates are made here at run time, by a test authority.
 *
 *   authority()                               { cert, certificate({ name, days, self }) }
 *   mailServer({ tls, encryption, secure, at }) → { port, got, connections(), close() }
 *       encryption  false: it offers none; secure: encrypted from the first byte (port 465)
 *       at          where it goes wrong: { login: '535 no', rcpt: '550 no', beforeData, midData,
 *                   afterData: 'close' | 'silent' | '<answer>' }; may be changed while it runs
 *       got         { logins: [], mails: [{ to, text }], plain: every line that came unencrypted,
 *                   greetings: the first bytes of each sender that starts to encrypt at once }
 */
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

// ── Certificates ──────────────────────────────────────────────────────────────
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const number = (n) => der(0x02, n);
const SIGNATURE = seq(oid('2a8648ce3d040302')); // ecdsa-with-SHA256
const nameOf = (text) => seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(text)))));
const time = (ms) => der(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const extension = (hex, value) => seq(oid(hex), der(0x04, value));

const DAY = 864e5;
function certificateOf({ name, days = 30, issuer, issuerKey, isAuthority = false }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const now = Date.now();
  const until = now + days * DAY;
  const body = seq(
    der(0xa0, number(Buffer.from([2]))),
    number(Buffer.from([1, ...crypto.randomBytes(8)])),
    SIGNATURE, nameOf(issuer || name), seq(time(Math.min(now, until) - 2 * DAY), time(until)), nameOf(name),
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(isAuthority
      ? extension('551d13', seq(der(0x01, Buffer.from([255]))))
      : extension('551d11', seq(der(0x82, Buffer.from(name)))))),
  );
  const signature = crypto.sign('sha256', body, issuerKey || privateKey);
  const cert = seq(body, SIGNATURE, der(0x03, Buffer.from([0]), signature));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}
function authority() {
  const issuer = 'Koott test authority';
  const root = certificateOf({ name: issuer, isAuthority: true });
  return {
    cert: root.cert,
    certificate: ({ name, days, self = false }) => certificateOf({ name, days, ...(self ? {} : { issuer, issuerKey: root.key }) }),
  };
}

// ── The server ────────────────────────────────────────────────────────────────
function mailServer({ tls: files = null, encryption = true, secure = false, at = {} } = {}) {
  const got = { logins: [], mails: [], plain: [], greetings: [] };
  const sockets = new Set();
  const talk = (first, encryptedAlready) => {
    let sock = first;
    let encrypted = encryptedAlready;
    let rest = '';
    let mail = null; // { to, text } while one is being given
    let reading = false;
    const say = (line) => sock.write(`${line}\r\n`);
    const line = (text) => {
      if (!encrypted) got.plain.push(text);
      if (reading) {
        if (at.midData) return sock.destroy();
        if (text !== '.') { mail.text.push(text); return undefined; }
        reading = false;
        got.mails.push({ to: mail.to, text: mail.text.join('\n') });
        if (at.afterData === 'close') return sock.destroy();
        if (at.afterData === 'silent') return undefined;
        return say(at.afterData || '250 taken');
      }
      const command = text.split(' ')[0].toUpperCase();
      if (command === 'EHLO') return say(`250-standin\r\n${encryption && !encrypted ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN`);
      if (command === 'STARTTLS') {
        if (!encryption || encrypted) return say('502 not here'); // the library asks also when it is not offered
        say('220 go');
        sock.removeAllListeners('data');
        sock = new tls.TLSSocket(sock, { isServer: true, ...files });
        encrypted = true;
        listen();
        return undefined;
      }
      if (command === 'AUTH') { got.logins.push(Buffer.from(text.split(' ')[2] || '', 'base64').toString()); return say(at.login || '235 welcome'); }
      if (command === 'MAIL') { mail = { to: [], text: [] }; return say('250 ok'); }
      if (command === 'RCPT') {
        if (at.rcptClose) return sock.destroy();
        if (at.rcpt) return say(at.rcpt);
        mail.to.push(text.replace(/^[^<]*<|>.*$/g, ''));
        return say('250 ok');
      }
      if (command === 'DATA') {
        if (at.beforeData) return sock.destroy();
        reading = true;
        return say('354 go');
      }
      if (command === 'QUIT') return sock.end('221 bye\r\n');
      return say('250 ok');
    };
    function listen() {
      sock.on('error', () => {});
      let greeting = encrypted ? false : null; // not known before the first byte
      sock.on('data', (part) => {
        // A sender that encrypts from the first byte opens with a TLS handshake record (0x16). Its random
        // bytes are no lines, though one in forty holds a line break by chance.
        if (greeting === null) greeting = part[0] === 0x16;
        if (greeting) { got.greetings.push(part.toString('latin1')); return; }
        rest += part;
        for (let end = rest.indexOf('\r\n'); end >= 0 && !sock.destroyed; end = rest.indexOf('\r\n')) {
          const text = rest.slice(0, end);
          rest = rest.slice(end + 2);
          line(text);
        }
      });
    }
    listen();
    say('220 standin');
  };
  const server = secure && encryption ? tls.createServer({ ...files }, (s) => talk(s, true)) : net.createServer((s) => talk(s, false));
  let connections = 0;
  server.on('connection', (s) => { connections += 1; sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  server.on('tlsClientError', () => {});
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port, got, at, connections: () => connections,
      close: () => new Promise((r) => { sockets.forEach((s) => s.destroy()); server.close(r); }),
    }));
  });
}

module.exports = { authority, mailServer };
