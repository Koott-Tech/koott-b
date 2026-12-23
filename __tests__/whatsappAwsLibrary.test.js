/**
 * Story 7.1 (parallel AWS), criteria 3 and 6 with Amazon's own library: what leaves this machine for
 * AWS, that it is asked once only, and that its real errors are read as the sender expects.
 *
 * AWS is a server on this machine. The address and made-up keys are set here, the library's look-up
 * of a sign-in on this machine is off, and no other name or address can be reached.
 */
const net = require('net');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

const NOWHERE = path.join(__dirname, 'no-such-file');
const NO_LOOKUP = {
  AWS_EC2_METADATA_DISABLED: 'true', AWS_CONFIG_FILE: NOWHERE, AWS_SHARED_CREDENTIALS_FILE: NOWHERE, AWS_ACCESS_KEY_ID: 'MADEUPKEY', AWS_SECRET_ACCESS_KEY: 'made-up-secret',
};
Object.keys(process.env).filter((k) => /^AWS_/.test(k)).forEach((k) => { delete process.env[k]; });
Object.assign(process.env, NO_LOOKUP, { AWS_ENDPOINT_URL: 'http://127.0.0.1:1' });
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);

const tried = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function local(...args) {
  const { host } = (Array.isArray(args[0]) ? args[0][0] : args[0]) || {};
  tried.push(host);
  if (host !== '127.0.0.1') throw new Error(`a test asked for ${host}`);
  return connect.apply(this, args);
};

const PHONE = { countryCode: '+91', phoneNumber: '9000000001' };
const got = [];
let answer;
let server;
let url;
const load = () => { jest.resetModules(); return require('../utils/whatsapp/senders/aws'); };
const say = (status, body, type = 'ValidationException') => (res) => res.writeHead(status, { 'content-type': 'application/json', 'x-amzn-errortype': type }).end(typeof body === 'string' ? body : JSON.stringify(body));

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { got.push({ method: req.method, url: req.url, headers: req.headers, body }); answer(res, req); });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  net.Socket.prototype.connect = connect;
  server.closeAllConnections();
  await new Promise((r) => { server.close(r); });
});
beforeEach(() => {
  got.length = 0;
  tried.length = 0;
  answer = say(200, { messageId: 'm-1' });
  Object.assign(process.env, NO_LOOKUP, { AWS_ENDPOINT_URL: url, WHATSAPP_AWS_PHONE_NUMBER_ID: 'phone-number-id-0123', WHATSAPP_AWS_TPL_OTP: 'login_code' });
});
afterEach(() => { expect(tried.filter((h) => h !== '127.0.0.1')).toEqual([]); });
const send = () => load().send({ type: 'OTP', to: PHONE, values: ['482913'], code: '482913' });

test('one signed request, in the form AWS and Meta describe', async () => {
  expect(await send()).toEqual({ outcome: 'accepted', id: 'm-1', answer: { result: true, id: 'm-1' } });
  expect(got).toHaveLength(1);
  const [{ method, url: at, headers, body }] = got;
  expect([method, at]).toEqual(['POST', '/v1/whatsapp/send']);
  expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=MADEUPKEY\/\d{8}\/ap-south-1\/social-messaging\/aws4_request/);
  const sent = JSON.parse(body);
  expect({ ...sent, message: JSON.parse(Buffer.from(sent.message, 'base64').toString('utf8')) }).toEqual({
    originationPhoneNumberId: 'phone-number-id-0123',
    metaApiVersion: 'v20.0',
    message: {
      messaging_product: 'whatsapp', to: '+919000000001', type: 'template',
      template: {
        name: 'login_code', language: { code: 'en' },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: '482913' }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '482913' }] },
        ],
      },
    },
  });
});

const personal = { message: 'Meera Test +919000000001' };
test.each([
  ['wrong values', say(400, personal), 'refused', 'http_400'],
  ['no right to send', say(403, personal, 'AccessDeniedByMetaException'), 'refused', 'http_403'],
  ['no such number', say(404, personal, 'ResourceNotFoundException'), 'refused', 'http_404'],
  ['too busy', say(429, personal, 'ThrottledRequestException'), 'busy', 'http_429'],
  ['a server error', say(500, personal, 'InternalServiceException'), 'unknown', 'http_500'],
  ['Meta fails behind it', say(502, personal, 'DependencyException'), 'unknown', 'http_502'],
  ['a yes that cannot be read', say(200, '<html>Meera'), 'unknown', undefined],
  ['a no that cannot be read', say(400, '<html>Meera'), 'unknown', undefined],
  ['a yes without an id', say(200, {}), 'unknown', 'no_message_id'],
  ['the connection breaks', (res, req) => req.socket.destroy(), 'unknown', undefined],
  ['the answer is cut off', (res, req) => { res.writeHead(200, { 'content-length': 100 }); res.write('{'); setTimeout(() => req.socket.destroy(), 50); }, 'unknown', undefined],
])('%s: asked once, %#', async (_, how, outcome, reason) => {
  answer = how;
  const result = await send();
  expect(result).toMatchObject({ outcome, ...(reason && { reason }) });
  expect(JSON.stringify(result)).not.toMatch(/Meera|9000/);
  expect(got).toHaveLength(1);
});

test('no answer in ten seconds: not known, asked once', async () => {
  answer = () => {};
  const began = Date.now();
  expect((await send()).outcome).toBe('unknown');
  expect(Date.now() - began).toBeLessThan(11500);
  expect(got).toHaveLength(1);
});

// In a process of its own: inside Jest the library does not know Node's errors as errors, and wraps them.
test.each([
  ['nobody there', '', 'econnrefused'],
  ['a connection that is never made', "require('net').Socket.prototype.connect = function () { this.connecting = true; return this; };", 'no_connection_in_time'],
])('%s: not reachable', (_, before, reason) => {
  const script = `${before}
    require('./utils/whatsapp/senders/aws').send({ type: 'OTP', to: { countryCode: '+91', phoneNumber: '9000000001' }, values: ['482913'], code: '482913' })
      .then((r) => { process.stdout.write(JSON.stringify(r)); process.exit(0); });`;
  const run = spawnSync(process.execPath, ['-r', './__tests__/support/noDotenv.cjs', '-e', script], {
    cwd: path.join(__dirname, '..'), timeout: 20000, encoding: 'utf8',
    env: { PATH: process.env.PATH, ...NO_LOOKUP, AWS_ENDPOINT_URL: 'http://127.0.0.1:1', WHATSAPP_AWS_PHONE_NUMBER_ID: 'phone-number-id-0123', WHATSAPP_AWS_TPL_OTP: 'login_code' },
  });
  expect(JSON.parse(run.stdout)).toEqual({ outcome: 'unreachable', reason });
});

test('no sign-in to AWS: refused, and nothing is asked', async () => {
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  expect(await send()).toEqual({ outcome: 'refused', reason: 'no_aws_sign_in' });
  expect(got).toHaveLength(0);
});
