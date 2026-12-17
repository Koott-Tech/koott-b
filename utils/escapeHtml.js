/**
 * The one escaper for HTML koott-b writes (story 12.2, requirement 5; R12; SB-18).
 *
 *   escapeHtml(value)   text for an HTML body or a quoted attribute: & < > " ' become
 *                       entities; null / undefined become ''. Every email template puts every
 *                       value a person supplied (names, titles, messages, reasons, phone numbers,
 *                       addresses) through it. A value with none of those five characters comes
 *                       out unchanged, so an ordinary name renders exactly as before.
 *   safeHref(url)       a URL for an href (or src): only https: URLs and Koott's own (a path on
 *                       this site, or an address on SITE_URL / PUBLIC_APP_URL / FRONTEND_URL);
 *                       anything else (javascript:, data:, http: elsewhere, //host) gives ''.
 *                       The URL comes back with " ' < > escaped, so it cannot leave its quoted
 *                       attribute; & is left as it is, so a link with a query string (the calendar
 *                       links) reads byte for byte as before (a browser reads "&text=" the same
 *                       either way).
 *   escapeIcsText(v)    text for an iCalendar property (RFC 5545 §3.3.11): \ ; , and newlines
 *                       escaped. Calendar files are not HTML: HTML entities would show as typed.
 */
const env = require('../config/env');

const HTML_ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });
const attrUrl = (url) => url.replace(/["'<>]/g, (c) => HTML_ESCAPES[c]);

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** Koott's own origins (the site the emails link to), from the settings that name it. */
function ownOrigins() {
  return [env.SITE_URL, env.PUBLIC_APP_URL, env.FRONTEND_URL]
    .map((u) => { try { return u ? new URL(String(u)).origin : null; } catch (_) { return null; } })
    .filter(Boolean);
}

/** The URL if it may go in an href (https:, or Koott's own), escaped for the attribute; else ''. */
function safeHref(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  // A path on Koott's own site ("/profile/receipts"), never a protocol-relative "//host".
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) return attrUrl(raw);
  let parsed;
  try { parsed = new URL(raw); } catch (_) { return ''; }
  if (parsed.protocol === 'https:' || ownOrigins().includes(parsed.origin)) return attrUrl(raw);
  return '';
}

function escapeIcsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

module.exports = { escapeHtml, safeHref, escapeIcsText };
