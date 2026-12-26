/**
 * For firstReleaseProof.js: two servers under made-up names, in koott-b's image with a made-up certificate.
 *   SERVE=front    CloudFront's place: hands on what is asked for under the site's name, and refuses the rest
 *   SERVE=foreign  the server that the site's name still leads to. It says everything that arrives
 */
const fs = require('fs');
const http = require('http');
const https = require('https');

const tls = { key: fs.readFileSync(`${__dirname}/key.pem`), cert: fs.readFileSync(`${__dirname}/cert.pem`) };
const foreign = process.env.SERVE === 'foreign';
const server = https.createServer(tls, (req, res) => {
  const known = req.headers['x-revalidate-secret'] ? 'with the secret' : 'without a secret';
  console.log(`${req.method} ${req.headers.host}${req.url} ${known}`);
  if (foreign) return res.end('{}');
  if (req.headers.host !== process.env.SITE_NAME) return res.writeHead(403).end();
  const on = http.request({ host: 'site', port: 3000, method: req.method, path: req.url, headers: req.headers }, (r) => { res.writeHead(r.statusCode); r.pipe(res); });
  on.on('error', () => res.writeHead(502).end());
  return req.pipe(on);
});
if (foreign) server.on('connection', () => console.log('somebody connects'));
server.listen(443, '0.0.0.0', () => console.log('listens'));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
