/**
 * The client IP for every rate limit in koott-b (story 13.3; spine convention "Client IP",
 * epic Decision 2026-12-10 on IPv6 rate limits).
 *
 * TRUST_PROXY_HOPS (default 1: nginx in front, as today; 2 behind CloudFront and the load
 * balancer) is how many proxies sit in front of koott-b. server.js sets Express's
 * `trust proxy` from it, so req.ip is the address the outermost trusted proxy saw.
 *
 *   ipKey(ip)       the counting key of an address: IPv4 as it is, an IPv4-mapped IPv6
 *                   address (::ffff:1.2.3.4) as IPv4, any other IPv6 address as its /64
 *                   block (one home or phone gets one /64; rotating inside it gains nothing).
 *   clientIp(req)   ipKey(req.ip): what every limiter keys on.
 *   relayedVisitorIp(req)
 *                   the visitor behind koott-f's contact relay (POST /api/leads/inbound), or
 *                   null. Only with the right CONTACT_RELAY_SECRET in x-koott-relay. koott-f
 *                   passes on the X-Forwarded-For it received, unchanged; koott-b's own
 *                   proxies append koott-f's address. koott-f sits behind as many proxies as
 *                   koott-b, so the visitor is the entry TRUST_PROXY_HOPS further left than
 *                   req.ip. Nothing further left is read (a visitor can write anything there).
 *   limiterKey(req) relayedVisitorIp(req) when the relay is genuine, else clientIp(req).
 *
 * No key generator reads req.ip itself: express-rate-limit 8 warns (ERR_ERL_KEY_GEN_IPV6)
 * when one does without its ipKeyGenerator, which this helper calls with a /64 subnet.
 */
const crypto = require('crypto');
const net = require('net');
const { ipKeyGenerator } = require('express-rate-limit');

const IPV6_SUBNET = 64;

function trustProxyHops() {
  const n = Number.parseInt(String(process.env.TRUST_PROXY_HOPS ?? '').trim(), 10);
  return Number.isInteger(n) && n >= 0 && n <= 10 ? n : 1;
}

const stripPort = (s) => {
  const v = String(s || '').trim();
  const bracket = v.match(/^\[([^\]]+)\](?::\d+)?$/); // [2001:db8::1]:443
  if (bracket) return bracket[1];
  const v4port = v.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/); // 1.2.3.4:5678
  return v4port ? v4port[1] : v;
};

function ipKey(ip) {
  const v = stripPort(ip);
  if (!net.isIP(v)) return v || 'unknown';
  return ipKeyGenerator(v, IPV6_SUBNET);
}

function clientIp(req) {
  return ipKey(req && (req.ip || req.socket?.remoteAddress));
}

function relaySecretOk(req) {
  const secret = process.env.CONTACT_RELAY_SECRET;
  const given = String(req.headers['x-koott-relay'] || '');
  if (!secret || given.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

/**
 * The addresses of a request nearest first: the socket's peer, then X-Forwarded-For from
 * right to left (as Express's proxy-addr reads them).
 */
function addressChain(req) {
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  return [req.socket?.remoteAddress || '', ...xff.reverse()];
}

function relayedVisitorIp(req) {
  if (!relaySecretOk(req)) return null;
  const hops = trustProxyHops();
  if (hops < 1) return null; // no proxy in front of koott-f: it has no visitor address to pass
  const chain = addressChain(req);
  // req.ip is chain[hops] (koott-f's own address, appended by our proxy); koott-f's proxies
  // add `hops` more entries, the outermost of which is the visitor as koott-f's edge saw it.
  const visitor = stripPort(chain[hops * 2]);
  return net.isIP(visitor) ? ipKey(visitor) : null;
}

function limiterKey(req) {
  const visitor = relayedVisitorIp(req);
  return visitor ? `relay:${visitor}` : clientIp(req);
}

module.exports = { IPV6_SUBNET, trustProxyHops, ipKey, clientIp, relayedVisitorIp, limiterKey, addressChain };
