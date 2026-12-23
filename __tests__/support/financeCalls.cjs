/**
 * Calls the finance handlers the way the routes do, for the story 5.5 suites.
 * The clock stands at a given moment in India; the other timers are left alone.
 */
const finance = {
  id: '00000000-0000-4000-8000-0000000000f1', role: 'finance', email: 'finance@example.test',
};

async function call(handler, { query = {}, params = {}, body = {}, user = finance } = {}) {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await handler({ user, query, params, body, headers: {}, ip: '127.0.0.1' }, res);
  // As it goes over the wire: nothing that only exists in memory (a symbol, undefined) counts.
  return { status: res.statusCode, ...JSON.parse(JSON.stringify(res.body)) };
}

const clockAt = (moment) => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  jest.setSystemTime(new Date(moment));
};
const DECEMBER = '2026-12-20T12:00:00+05:30';
const JANUARY = '2027-01-05T12:00:00+05:30';

function quiet() {
  ['log', 'warn', 'error'].forEach((level) => jest.spyOn(console, level).mockImplementation(() => {}));
}
const settle = async () => { for (let i = 0; i < 200; i += 1) await new Promise(setImmediate); };

module.exports = { call, clockAt, quiet, settle, DECEMBER, JANUARY, finance };
