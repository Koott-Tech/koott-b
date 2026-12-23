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
 *                   the visitor behind a call of koott-f's server (a form it passes on, a page it
 *                   builds for somebody), or null. Only with the right CONTACT_RELAY_SECRET in x-koott-relay. koott-f
 *                   passes on the X-Forwarded-For it received, unchanged; koott-b's own
 *                   proxies append koott-f's address. koott-f sits behind as many proxies as
 *                   koott-b, so the visitor is the entry TRUST_PROXY_HOPS further left than
 *                   req.ip. Nothing further left is read (a visitor can write anything there).
 *                   A call inside the network (koott-f's API_INTERNAL_URL) passes no proxy of
 *                   koott-b's and says so with x-koott-relay-direct: 1. The visitor is then the
 *                   entry TRUST_PROXY_HOPS left of the caller itself.
 *   limiterKey(req) relayedVisitorIp(req) when the relay is genuine, else clientIp(req).
 *   isSiteItself(req)
 *                   koott-f's server calls for nobody in particular (a page built ahead or refreshed
 *                   in the background): the right secret and no X-Forwarded-For of koott-f's. One from
 *                   which no visitor can be read is not that. The general limit does not count it, or a few hundred wrong addresses would close koott-b to the whole site.
 *   reportSetup()   says at the start of a production process that the secret is missing or short.
 *
 * No key generator reads req.ip itself: express-rate-limit 8 warns (ERR_ERL_KEY_GEN_IPV6)
 * when one does without its ipKeyGenerator, which this helper calls with a /64 subnet.
 */
const env = require('../config/env');
const crypto = require('crypto');
const net = require('net');
const { ipKeyGenerator } = require('express-rate-limit');

const IPV6_SUBNET = 64;

function trustProxyHops() {
  return env.TRUST_PROXY_HOPS; // 0–10, default 1 (config/env.js)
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
  const secret = env.CONTACT_RELAY_SECRET;
  const given = String(req.headers['x-koott-relay'] || '');
  if (!secret || !given) return false;
  const hash = (v) => crypto.createHash('sha256').update(v).digest(); // one length, whatever was sent
  return crypto.timingSafeEqual(hash(given), hash(secret));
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

/** How many of koott-b's own proxies a relayed call passed: none on a call inside the network. */
const ownHops = (req) => (req.headers['x-koott-relay-direct'] === '1' ? 0 : trustProxyHops());

function relayedVisitorIp(req) {
  if (!relaySecretOk(req)) return null;
  const hops = trustProxyHops();
  if (hops < 1) return null; // no proxy in front of koott-f: it has no visitor address to pass
  const chain = addressChain(req);
  // chain[ownHops] is koott-f's own address; koott-f's proxies add `hops` more entries, the
  // outermost of which is the visitor as koott-f's edge saw it.
  const visitor = stripPort(chain[ownHops(req) + hops]);
  return net.isIP(visitor) ? ipKey(visitor) : null;
}

function limiterKey(req) {
  const visitor = relayedVisitorIp(req);
  return visitor ? `relay:${visitor}` : clientIp(req);
}

/** Whose request it was, for the security log and its mails: never the site's own address for a visitor of the site. */
const visitorOf = (req) => relayedVisitorIp(req) || req.ip;

const isSiteItself = (req) => relaySecretOk(req) && addressChain(req).length <= ownHops(req) + 1;

const SECRET_MIN = 32;
function reportSetup() {
  if (env.NODE_ENV !== 'production') return;
  const length = String(env.CONTACT_RELAY_SECRET || '').length;
  if (length >= SECRET_MIN) return;
  console.error(length
    ? `❌ CONTACT_RELAY_SECRET is shorter than ${SECRET_MIN} characters. Whoever guesses it passes koott-b's rate limits. Set a longer one here and in koott-f.`
    : '❌ CONTACT_RELAY_SECRET is not set. koott-b counts every call of the site\'s server as one visitor, so one person with enough wrong addresses closes the whole site. Set the same value here and in koott-f.');
}

module.exports = { IPV6_SUBNET, trustProxyHops, ipKey, clientIp, relayedVisitorIp, limiterKey, visitorOf, isSiteItself, isRelayed: (req) => Boolean(relayedVisitorIp(req)), reportSetup, addressChain };
