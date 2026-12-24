/**
 * The addresses one koott-b serves, each with its own sign-in (parallel AWS story 8.1). Not set:
 * one address, from FRONTEND_URL, ALLOWED_ORIGINS and SESSION_COOKIE_DOMAIN, as always.
 *
 *   SITE_ADDRESSES=main <site> <api> <cookie domain>, portal <site> <api> <cookie domain>
 *
 *   parseSites(value)      the list, or [] when it is not set; throws on the first thing wrong and
 *                          names the entry. koott-f reads the same setting (src/lib/sites/list.ts):
 *                          both take and refuse the lists of __tests__/fixtures/siteLists.json
 *   ownPairsOnly           the first middleware of server.js: which entry a request belongs to, or
 *                          its refusal, before anything is read or written
 *   siteOf(req)            that entry { role, site, api, cookie }, or null with no list
 *   siteAddress(req)       its site, https://mykoott.com, or null with no list
 *   allowedOrigins(req)    the pages that may call: its site; with no list ALLOWED_ORIGINS
 *   ownReturnPages(req)    the pages Google may send a sign-in back to: of GOOGLE_SIGN_IN_RETURN_URLS
 *                          those of its site
 *   linksSite()            the site that links in emails lead to: the main one, or null with no list
 *   tiedTo(site, text)     text as it is signed or hashed for something begun on `site`, so that it
 *                          cannot be finished on the other. With no list the text as it is
 *
 * The address is the request's own `Host`, never X-Forwarded-Host (req.hostname reads that one):
 * no proxy of Koott's sets it, so it is whatever the visitor wrote. A Host that is no API of the
 * list gets the health answer, or is the site's own server, which calls inside the network and says
 * the address a page was opened on:
 *   x-koott-site       the site as it stands in the list
 *   x-koott-site-key   SITE_CALL_SECRET. Taken off the request at once, so nothing can log it
 */
const crypto = require('crypto');
const env = require('../config/env');

const ROLES = ['main', 'portal'];
const SITE_HEADER = 'x-koott-site';
const KEY_HEADER = 'x-koott-site-key';

// ── The list ─────────────────────────────────────────────────────────────────────
const nameOf = (address) => new URL(address).hostname;
/** The same name with `www.` or without it. */
const twinOf = (name) => (name.startsWith('www.') ? name.slice(4) : `www.${name}`);
const isLocal = (name) => name === 'localhost' || name.endsWith('.localhost');
const isName = (text) => text.split('.').every((part) => /^[a-z0-9-]+$/.test(part) && !part.startsWith('-') && !part.endsWith('-'));
const under = (name, domain) => name === domain || name.endsWith(`.${domain}`);

/** Endings anyone can register a name under: a cookie for one would reach strangers' sites. */
const SHARED_SECOND_LEVEL = /^(ac|co|com|edu|firm|gen|gov|ind|info|mil|net|nic|org|res)\.[a-z]{2}$/;
const SHARED_HOSTS = [
  'amazonaws.com', 'azurewebsites.net', 'cloudfront.net', 'duckdns.org', 'firebaseapp.com', 'github.io', 'herokuapp.com',
  'netlify.app', 'ngrok-free.app', 'ngrok.io', 'nip.io', 'onrender.com', 'pages.dev', 'sslip.io', 'vercel.app', 'web.app', 'workers.dev',
];
const isPublicEnding = (domain) => !domain.includes('.') || SHARED_SECOND_LEVEL.test(domain) || SHARED_HOSTS.includes(domain) || domain.endsWith('.amazonaws.com');

/** Why an address is not one as the list writes it, or null. */
function addressProblem(what, address) {
  let url;
  try { url = new URL(address); } catch (_) { return `the ${what} "${address}" is not an address (https://name)`; }
  if (!/^https?:$/.test(url.protocol) || url.origin !== address || !isName(url.hostname)) {
    return `the ${what} "${address}" must be only https://name, in small letters, with no path and no slash at the end`;
  }
  if (url.protocol === 'http:' && !isLocal(url.hostname)) return `the ${what} "${address}" must use https (http is for names under .localhost)`;
  return null;
}

function parseSites(value) {
  if (!value || !value.trim()) return [];
  const sites = [];
  const taken = new Map(); // every name so far, and who has it
  value.split(',').forEach((entry, i) => {
    const parts = entry.trim().split(/\s+/).filter(Boolean);
    const [role, site, api, cookie] = parts;
    const fail = (why) => { throw new Error(`entry ${i + 1} (${entry.trim() || 'empty'}): ${why}`); };
    if (parts.length !== 4) fail(`it needs four parts, "main" or "portal", the site, its API and the cookie domain, and has ${parts.length}`);
    if (!ROLES.includes(role)) fail(`it must start with "main" or "portal", not "${role}"`);
    if (sites.some((s) => s.role === role)) fail(`there is already a "${role}" entry`);
    const problem = addressProblem('site', site) || addressProblem('API', api);
    if (problem) fail(problem);
    if (new URL(site).protocol !== new URL(api).protocol) fail('the site and its API must both use https');
    if (!isName(cookie)) fail(`the cookie domain "${cookie}" must be only a name, such as koott.localhost`);
    if (/(^|\.)\d+$/.test(cookie) || isPublicEnding(cookie)) fail(`the cookie domain "${cookie}" is not one owner's: its cookie would reach other people's sites`);
    [['site', site], ['API', api]].forEach(([what, address]) => {
      if (!under(nameOf(address), cookie)) fail(`the ${what} ${nameOf(address)} is not under the cookie domain "${cookie}"`);
    });
    const other = sites.find((s) => under(s.cookie, cookie) || under(cookie, s.cookie));
    if (other) fail(`its cookie domain "${cookie}" and the ${other.role} entry's "${other.cookie}" would share cookies`);
    [[nameOf(site), `the ${role} site`], [twinOf(nameOf(site)), `the ${role} site's twin`], [nameOf(api), `the ${role} API`]].forEach(([name, who]) => {
      if (taken.has(name)) fail(`${name} is there twice, as ${taken.get(name)} and as ${who}`);
      taken.set(name, who);
    });
    sites.push(Object.freeze({ role, site, api, cookie }));
  });
  const missing = ROLES.find((role) => !sites.some((s) => s.role === role));
  if (missing) throw new Error(`the "${missing}" entry is missing. Without the setting koott-b runs on one address`);
  return sites;
}

let read = { from: undefined, sites: [] };
/** The list now, or []. A bad one throws: it never reads as "one address". */
function allSites() {
  const from = env.SITE_ADDRESSES;
  if (from !== read.from) read = { from, sites: parseSites(from) };
  return read.sites;
}
const linksSite = () => (allSites().find((s) => s.role === 'main') || { site: null }).site;

// ── The request ──────────────────────────────────────────────────────────────────
const ENTRY = Symbol('koott site');
/** The health check's entry: no page, no cookie, and no session was ever made for it. */
const NOWHERE = Object.freeze({ role: 'none', site: 'none', api: 'none', cookie: undefined });

function siteOf(req) {
  if (!allSites().length) return null;
  if (!req || !req[ENTRY]) throw new Error('sites: this request did not pass ownPairsOnly');
  return req[ENTRY];
}
const siteAddress = (req) => (siteOf(req) || { site: null }).site;
const allowedOrigins = (req) => (allSites().length ? [siteAddress(req)] : env.ALLOWED_ORIGINS || []);
/** The return page is in Google's signed state, so an attempt ends only where it began. */
function ownReturnPages(req) {
  const site = siteAddress(req);
  return (env.GOOGLE_SIGN_IN_RETURN_URLS || []).filter((page) => !site || page.startsWith(`${site}/`));
}
const tiedTo = (site, text) => (site ? `${text}|${site}` : text);

/** A header's value, gone from the request. In rawHeaders only its value: Node counts those entries. */
function takeOff(req, name) {
  const value = req.headers[name];
  if (value === undefined) return '';
  delete req.headers[name];
  req.rawHeaders.forEach((text, i, raw) => { if (i % 2 === 0 && text.toLowerCase() === name) raw[i + 1] = ''; });
  return String(value);
}

/** Compared as hashes: the same time whatever was sent, and however long. */
function isKey(given) {
  const secret = (env.SITE_CALL_SECRET || '').trim();
  const hash = (v) => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(hash(given), hash(secret)) && secret !== '';
}

function refuse(req, res, status, code, message) {
  // Neither the name nor the origin: a stranger wrote them.
  require('./logger').warn({ event: 'site.refused', code, method: req.method }, 'A request that belongs to no address of the list was refused');
  res.set({ 'Cache-Control': 'no-store', Vary: 'Origin' });
  return require('./envelope').fail(res, status, message, code);
}

function ownPairsOnly(req, res, next) {
  const named = takeOff(req, SITE_HEADER);
  const key = takeOff(req, KEY_HEADER);
  const sites = allSites();
  if (!sites.length) return next();

  const host = String(req.headers.host || '').toLowerCase();
  const entry = sites.find((s) => new URL(s.api).host === host) || (isKey(key) && sites.find((s) => s.site === named));
  if (!entry) {
    if (req.method === 'GET' && ['/health', '/api/health'].includes(req.path)) {
      req[ENTRY] = NOWHERE;
      return next();
    }
    // 421, not 403: koott-f reads a 403 as "signed out", and a wrong key must not sign anybody out.
    return refuse(req, res, 421, 'UNKNOWN_ADDRESS', 'This address is not served here');
  }
  // On every method: a page of the other address may not even read (its cookie is not sent, but a
  // token in a header or an answer without a sign-in would be).
  if (req.headers.origin !== undefined && req.headers.origin !== entry.site) {
    return refuse(req, res, 403, 'ORIGIN_NOT_ALLOWED', 'This page may not call this address');
  }
  req[ENTRY] = entry;
  return next();
}

// ── The settings ─────────────────────────────────────────────────────────────────
/** What is wrong with story 8.1's settings, for config/env.js check(). Never the secret. */
function siteProblems(source) {
  const out = [];
  const add = (name, problem) => out.push({ name, problem });
  const value = (name) => String(source[name] || '').trim();
  const secret = value('SITE_CALL_SECRET');
  if (secret && !/^[\x21-\x7e]{32,}$/.test(secret)) add('SITE_CALL_SECRET', 'must be 32 characters or more, with no space, line break or special letter');
  const cookie = value('SESSION_COOKIE_NAME');
  if (cookie && (!/^[A-Za-z0-9_-]{1,64}$/.test(cookie) || /^__host-/i.test(cookie))) add('SESSION_COOKIE_NAME', 'takes letters, digits, _ and - only, and not __Host-, which allows no cookie domain');

  let sites;
  try { sites = parseSites(source.SITE_ADDRESSES); } catch (err) { add('SITE_ADDRESSES', err.message); return out; }
  if (!sites.length) return out;
  const main = sites.find((s) => s.role === 'main');
  if (value('FRONTEND_URL') && value('FRONTEND_URL').replace(/(?<!\/)\/+$/, '') !== main.site) add('FRONTEND_URL', `must be the main site of SITE_ADDRESSES, ${main.site}`);
  const webhook = value('FRONTEND_REVALIDATE_URL');
  if (webhook && URL.canParse(webhook) && !sites.some((s) => nameOf(s.site) === nameOf(webhook))) add('FRONTEND_REVALIDATE_URL', 'must be on a site of SITE_ADDRESSES: under any other name koott-f answers 404');
  if (value('GOOGLE_SIGN_IN').toLowerCase() === 'direct') {
    const pages = value('GOOGLE_SIGN_IN_RETURN_URLS').split(',').map((v) => v.trim());
    sites.filter((s) => !pages.some((p) => p.startsWith(`${s.site}/`))).forEach((s) => add('GOOGLE_SIGN_IN_RETURN_URLS', `has no page of ${s.site}: nobody could sign in with Google there`));
  }
  // Without it every visitor behind the site's server is one to the rate limits (utils/clientIp).
  if (secret && value('NODE_ENV') === 'production' && value('CONTACT_RELAY_SECRET').length < 32) add('CONTACT_RELAY_SECRET', 'required with SITE_CALL_SECRET in production, 32 characters or more');
  return out;
}

module.exports = { parseSites, siteProblems, ownPairsOnly, siteOf, siteAddress, allowedOrigins, ownReturnPages, linksSite, tiedTo, SITE_HEADER, KEY_HEADER };
