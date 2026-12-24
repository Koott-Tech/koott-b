/**
 * One system's own answers about money, for oldMoneyProof.js: a process that loads the finance code of
 * ROOT (this repository, or the folder of the live site's code) and calls it as its API would, with
 * nothing but the database at API behind it. Every other address is refused and counted.
 *
 *   ROOT, API, KEY, NOW, QUESTIONS (JSON: [[name, 'controller.function', { query, params }]])
 *   → one line on stdout: ANSWERS { answers: { name: { status, body } }, refused, stubbed }
 */
const path = require('path');
const Module = require('module');

const { ROOT, API, KEY, NOW, QUESTIONS } = process.env;
if (!ROOT || !/^http:\/\/127\.0\.0\.1:\d+$/.test(API || '') || !KEY) { console.error('This is a part of oldMoneyProof.js'); process.exit(2); }

const RealDate = Date;
const shift = RealDate.parse(NOW) - RealDate.now();
global.Date = class extends RealDate {
  constructor(...given) { super(...(given.length ? given : [RealDate.now() + shift])); }

  static now() { return RealDate.now() + shift; }
};
const refused = new Set();
const send = global.fetch;
global.fetch = async (input, init = {}) => {
  const url = String(input.url || input).replace('/rest/v1', '');
  if (!url.startsWith(`${API}/`)) { refused.add(new URL(url).host); throw new Error('refused by the proof'); }
  return send(url, init);
};
// The live site's folder may stand here without its packages: those this repository has are used, above
// all the database library. What neither has is not needed for these answers and answers nothing.
const stubbed = new Set();
const nothing = () => new Proxy(function stub() {}, { get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : nothing()), apply: () => nothing(), construct: () => nothing() });
const load = Module._load;
Module._load = function loadOrStub(name, ...rest) {
  try { return load.call(this, name, ...rest); } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND' && err.code !== 'ERR_REQUIRE_ESM') throw err;
    if (/^[./]/.test(name)) throw err;
    try { return load.call(this, require.resolve(name), ...rest); } catch (_) { /* not here either */ }
    stubbed.add(name);
    return nothing();
  }
};
const say = process.stdout.write.bind(process.stdout);
console.log = () => {};
console.warn = () => {};
console.error = () => {};
const audit = require(path.join(ROOT, 'utils/auditLogger'));
audit.logAction = async () => {};
audit.logRequest = async () => {};
let envelope = null;
try { envelope = require(path.join(ROOT, 'utils/envelope')).envelopeMiddleware; } catch (_) { /* the live code has none */ }

async function ask(target, { query = {}, params = {} } = {}) {
  const [controller, fn] = target.split('.');
  let answer = null;
  const res = {
    statusCode: 200, headersSent: false, set() { return this; }, setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { answer = { status: this.statusCode, body }; return this; },
  };
  if (envelope) envelope({}, res, () => {});
  const req = { user: { id: '00000000-0000-4000-8000-0000000000f1', role: 'finance', email: 'finance@example.test' }, query, params, body: {}, baseUrl: '', headers: {}, get: () => undefined, header: () => undefined, ip: '127.0.0.1' };
  try { await require(path.join(ROOT, 'controllers', controller))[fn](req, res); } catch (err) { answer = { status: 'threw', body: { message: err.message } }; }
  return answer;
}

(async () => {
  const answers = {};
  for (const [name, target, more] of JSON.parse(QUESTIONS)) answers[name] = await ask(target, more);
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  say(`\nANSWERS ${JSON.stringify({ answers, refused: [...refused], stubbed: [...stubbed] })}\n`, () => process.exit(0));
})();
