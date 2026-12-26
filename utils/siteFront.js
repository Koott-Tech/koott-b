/**
 * A call to the site at CloudFront's own name, asked for under the site's own name. That is the same
 * place before the web addresses move and after it: until then the site's name leads to somebody else's
 * server, and koott-f answers 404 under any name but its own. The certificate has to be good for the
 * site's name, or nothing is sent. It follows no redirect.
 *
 *   isFront(name)    CloudFront's own name, d111111abcdef8.cloudfront.net, and nothing else
 *   callFront(...)   → { status, text }; rejects when nobody answers. `port` and `ca` are for a test
 */
const https = require('https');

const isFront = (name) => /^[a-z0-9]+\.cloudfront\.net$/.test(name || '');

function callFront({ front, address, method = 'GET', headers = {}, body, timeoutMs, port = 443, ca }) {
  return new Promise((resolve, reject) => {
    const { hostname, pathname, search } = new URL(address);
    const req = https.request({
      host: front, port, servername: hostname, path: `${pathname}${search}`, method, ca, agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, host: hostname, ...(method !== 'GET' && { 'content-length': Buffer.byteLength(body || '') }) },
    }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject).end(body);
  });
}

module.exports = { isFront, callFront };
