/**
 * One koott-b process for run.js: it asks the finance handlers the questions it is given, against
 * the database its settings point at, with the clock at CHECK_NOW.
 *
 *   CHECK_QUESTIONS   [[name, handler, { query, params, body, baseUrl }], …]
 *   CHECK_AT          press all of them at this moment (ms), for two processes at once
 *
 * The question `between` puts one request inside another: { outer, inner, sessions }, where outer
 * and inner are [handler, request]. For the first session the inner one runs before the outer's
 * first call to the database, for the second before its second, and so on until the outer makes
 * no more. Write $S for the session's id. It answers with a list, one per call.
 *
 * Writes one JSON line: { name: { status, body, ms } }.
 */
const RealDate = Date;
const shift = Date.parse(process.env.CHECK_NOW) - RealDate.now();
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [RealDate.now() + shift])); }

  static now() { return RealDate.now() + shift; }
};

// Calls to the database go through fetch. What runs inside counted.run(fn, …) has fn awaited before
// each of its own calls; work left over from an earlier question is not counted.
const { AsyncLocalStorage } = require('async_hooks');
const counted = new AsyncLocalStorage();
const realFetch = global.fetch;
global.fetch = async (...args) => { await counted.getStore()?.(); return realFetch(...args); };

const auditLogger = require('../../utils/auditLogger');
auditLogger.logAction = async () => {}; // its own table and story; not what is measured here
auditLogger.logRequest = async () => {};
// Moving a session tells people and makes a meeting. Here none of that leaves the process.
const nobody = new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : async () => ({ success: false })) });
['emailService', 'interaktService', 'meetLinkService', 'sessionTransferNotifier', 'availabilityCalendarService'].forEach((name) => {
  const file = require.resolve(`../../utils/${name}`);
  require.cache[file] = { id: file, filename: file, loaded: true, exports: nobody };
});
const finance = require('../../controllers/financeController');
const statements = require('../../controllers/financialStatementsController');
const snapshots = require('../../services/monthlyFinanceSnapshotService');
const commissions = require('../../services/commissionCalculationService');
const { envelopeMiddleware } = require('../../utils/envelope');

const HANDLERS = {
  ...finance,
  transfer: (req, res) => require('../../controllers/sessionController').transferSession(req, res),
  edit: (req, res) => require('../../controllers/adminController').updateSession(req, res),
  profitLoss: statements.profitLoss,
  snapshot: async (req, res) => res.json({ success: true, data: await snapshots.generateMonthlySnapshot(req.body.year, req.body.month) }),
  complete: async (req, res) => res.json({ success: true, data: await commissions.calculateAndRecordCommission(req.body.sessionId) }),
};

async function ask(name, { query = {}, params = {}, body = {}, baseUrl = '' } = {}) {
  let answer;
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { answer = { status: this.statusCode, body: b }; } };
  envelopeMiddleware({}, res, () => {});
  const started = performance.now();
  await HANDLERS[name]({ user: { id: '00000000-0000-4000-8000-0000000000f1', role: 'finance', email: 'finance@example.test' }, query, params, body, baseUrl, headers: {}, ip: '127.0.0.1' }, res);
  return { ...answer, ms: Math.round(performance.now() - started) };
}

async function between(name, { outer, inner, sessions }) {
  const fill = (request, session) => JSON.parse(JSON.stringify(request).replaceAll('$S', session));
  const answers = [];
  for (const [i, session] of sessions.entries()) {
    let calls = 0; let letIn = null;
    const first = await counted.run(async () => {
      calls += 1;
      if (calls !== i + 1) return;
      letIn = counted.exit(() => ask(...fill(inner, session)));
      await letIn;
    }, () => ask(...fill(outer, session)));
    if (!letIn) return { answers, status: 200 };
    answers.push({ session, outer: first, inner: await letIn });
  }
  throw new Error('Not enough sessions to reach the last call');
}

(async () => {
  const questions = JSON.parse(process.env.CHECK_QUESTIONS);
  const out = {};
  if (process.env.CHECK_AT) {
    await ask('getPendingPayouts', { query: { month: 1, year: 2026, listOnly: 'true' } }); // connected and warm
    if (questions.some(([, name]) => ['transfer', 'edit'].includes(name))) ['sessionController', 'adminController'].forEach((c) => require(`../../controllers/${c}`));
    await new Promise((resolve) => { setTimeout(resolve, Math.max(0, Number(process.env.CHECK_AT) - RealDate.now())); });
    await Promise.all(questions.map(async ([key, name, req]) => { out[key] = await ask(name, req); }));
  } else {
    for (const [key, name, req] of questions) out[key] = await (name === 'between' ? between : ask)(name, req);
  }
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  process.stdout.write(`\nANSWERS ${JSON.stringify(out)}\n`, () => process.exit(0));
})().catch((error) => { console.error(error); process.exit(1); });
