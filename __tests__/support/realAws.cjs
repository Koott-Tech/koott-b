/**
 * The REAL `aws` command against a small server on this machine, with made-up keys: no call can reach Amazon. It is
 * told this server's address, every other address goes through a proxy that is not there, and it finds no key, profile or
 * file of the person who works here.
 *
 *   const aws = await startRealAws(folder);
 *   aws.files              Map('bucket/key' → text): S3 in a small form, with If-None-Match and lists in pages
 *   aws.checking()         a call(service, op, input, more) that rejects unless the command took the call and sent it
 *   aws.seen               ['service op', ...] of what was checked
 *   aws.close()
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

const there = () => spawnSync('aws', ['--version'], { encoding: 'utf8' }).status === 0;

const PAGE = 2; // so that a list of three already has two pages
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const xml = (code) => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>made up</Message></Error>`;
/** A body as some versions of the command send it: in pieces, each after its length. */
function whole(body, headers) {
  if (!/aws-chunked/.test(headers['content-encoding'] || '')) return body.toString('utf8');
  const out = [];
  for (let at = 0; ;) {
    const end = body.indexOf('\r\n', at); const size = parseInt(body.subarray(at, end).toString('latin1'), 16);
    if (!size) return Buffer.concat(out).toString('utf8');
    out.push(body.subarray(end + 2, end + 2 + size)); at = end + 2 + size + 2;
  }
}

async function startRealAws(folder) {
  const files = new Map(); const reached = new Map(); const seen = [];
  const s3 = (req, url, body) => {
    const [, bucket, ...rest] = url.pathname.split('/').map(decodeURIComponent); const key = rest.join('/');
    if (req.method === 'GET' && !key) {
      const all = [...files.keys()].filter((k) => k.startsWith(`${bucket}/${url.searchParams.get('prefix') || ''}`)).map((k) => k.slice(bucket.length + 1)).sort();
      const from = Number(url.searchParams.get('continuation-token') || 0); const more = all.length > from + PAGE;
      return [200, `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + PAGE}</NextContinuationToken>` : ''}${all.slice(from, from + PAGE).map((k) => `<Contents><Key>${escape(k)}</Key></Contents>`).join('')}</ListBucketResult>`];
    }
    const at = `${bucket}/${key}`;
    if (req.method === 'GET') return files.has(at) ? [200, files.get(at)] : [404, xml('NoSuchKey')];
    if (req.method !== 'PUT') return [400, xml('MadeUpRefusal')];
    if (req.headers['if-none-match'] === '*' && files.has(at)) return [412, xml('PreconditionFailed')];
    files.set(at, whole(body, req.headers));
    return [200, ''];
  };
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (d) => parts.push(d)).on('end', () => {
      const url = new URL(req.url, 'http://x');
      const [, number] = /^\/call-(\d+)(\/|$)/.exec(url.pathname) || [];
      if (number) reached.set(number, (reached.get(number) || 0) + 1);
      const json = /json|cbor/.test(req.headers['content-type'] || '') && req.headers['x-amz-target'];
      const [status, said] = !number ? s3(req, url, Buffer.concat(parts))
        : [400, json ? '{"__type":"MadeUpRefusal","message":"made up"}' : /form-urlencoded/.test(req.headers['content-type'] || '') ? '<ErrorResponse><Error><Code>MadeUpRefusal</Code><Message>made up</Message></Error></ErrorResponse>' : xml('MadeUpRefusal')];
      res.writeHead(status, { 'content-type': json ? 'application/x-amz-json-1.1' : 'application/xml' }).end(said);
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const address = `http://127.0.0.1:${server.address().port}`;

  const old = process.env;
  const home = path.join(folder, 'home'); fs.mkdirSync(home);
  process.env = {
    ...Object.fromEntries(Object.entries(old).filter(([k]) => !/^AWS_|_proxy$/i.test(k))),
    HOME: home, AWS_CONFIG_FILE: path.join(home, 'none'), AWS_SHARED_CREDENTIALS_FILE: path.join(home, 'none'), AWS_EC2_METADATA_DISABLED: 'true',
    AWS_ACCESS_KEY_ID: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_ENDPOINT_URL: address, HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
  };

  let n = 0;
  /** `cli`: the function whose form of the command is checked. Each call has its own address, which it reads when it begins. */
  const checking = (cli) => async (service, op, input, more) => {
    n += 1; const number = String(n);
    process.env.AWS_ENDPOINT_URL = `${address}/call-${number}`;
    const running = cli(service, op, input, more);
    process.env.AWS_ENDPOINT_URL = address;
    const err = await running.then(() => null, (e) => e);
    if (!reached.get(number) || !err || err.code === 'Failed') throw new Error(`The aws command does not take ${service} ${op} in this form: ${err ? err.message : 'no refusal, but nothing arrived'}`);
    seen.push(`${service} ${op}`);
  };
  return { files, seen, checking, address, close: async () => { process.env = old; await new Promise((r) => { server.close(r); }); } };
}

module.exports = { there, startRealAws };
