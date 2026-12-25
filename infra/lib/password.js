/**
 * The small program inside CloudFront that asks for the beta's one shared password, before anything
 * reaches the site (story 10.2). Real people never sign in on the beta, and no search engine may find it.
 *
 * The browser asks once, by its own window, and gets a cookie: the site's own calls carry an Authorization
 * header of their own, which would push the password out. The cookie is made from the password, so nothing
 * has to be kept. This program knows only the fingerprint of the cookie: whoever reads it here, in AWS or
 * in the template, cannot get in with it. deploy/release/site-password.js makes that fingerprint.
 *
 * In front of the pages only: the built files hold what is public on GitHub anyway. The API and the
 * media stay open: Razorpay and Google's sign-in could not give a password.
 */
const { join } = require('./base');

/* global FINGERPRINT */
function handler(event) {
  var request = event.request;
  // "Read again", from the API and from a release: it has a secret of its own (REVALIDATE_SECRET).
  if (request.uri === '/api/revalidate') return request;

  var sha = function (text) { return require('crypto').createHash('sha256').update(text).digest('hex'); };
  var NAME = '__Host-koott-beta';
  var no = { 'cache-control': { value: 'no-store' }, 'x-robots-tag': { value: 'noindex, nofollow' } };

  var cookie = request.cookies[NAME] ? request.cookies[NAME].value : '';
  delete request.cookies[NAME]; // the site has no use for it
  if (cookie && sha(cookie) === FINGERPRINT) return request;

  var said = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.authorization ? request.headers.authorization.value : '');
  if (said) {
    var both = Buffer.from(said[1], 'base64').toString('utf8');
    var made = sha('koott-beta ' + both.slice(both.indexOf(':') + 1)); // any name will do
    if (sha(made) === FINGERPRINT) {
      delete request.headers.authorization;
      var mode = request.headers['sec-fetch-mode'];
      // Only a page that a person opens is asked for a second time. A program keeps no cookie and would go round for ever.
      if (request.method !== 'GET' || !mode || mode.value !== 'navigate') return request;
      var query = [];
      Object.keys(request.querystring).forEach(function (name) {
        var q = request.querystring[name];
        (q.multiValue || [q]).forEach(function (one) { query.push(one.value === '' ? name : name + '=' + one.value); });
      });
      no.location = { value: 'https://' + request.headers.host.value + request.uri + (query.length ? '?' + query.join('&') : '') };
      var cookies = {};
      // Lax: the way back from Google's sign-in opens a page here, and has to carry it.
      cookies[NAME] = { value: made, attributes: 'Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000' };
      return { statusCode: 302, statusDescription: 'Found', headers: no, cookies: cookies };
    }
  }
  no['www-authenticate'] = { value: 'Basic realm="Koott beta", charset="UTF-8"' };
  return { statusCode: 401, statusDescription: 'Unauthorized', headers: no };
}

/** `fingerprint`: given at deploy time. `none` is the fingerprint of nothing, so until then nobody gets in. */
const passwordCode = (fingerprint) => join('var FINGERPRINT = "', fingerprint, `";\n${handler.toString()}\n`);
module.exports = { passwordCode };
