/**
 * The one logger of koott-b (story 13.3; AD-21): pino, one JSON line per event on stdout,
 * nothing written to files or storage. CloudWatch Logs collects stdout once E17 runs the
 * API on AWS; pm2 and Docker collect it today.
 *
 *   const logger = require('../utils/logger');
 *   logger.info({ sessionId }, 'Session booked');
 *   logger.error({ err }, 'Refund failed');
 *
 * Every line: time (ISO 8601), level (label), msg, and requestId when it is written inside
 * a request (middleware/requestId.js runs each request in `context`). Every value goes
 * through utils/redact.js first: passwords, tokens, the authorization / cookie headers, OTP
 * codes, phones, emails, names and request bodies read '[redacted]' at any depth, and
 * emails, phones, Bearer tokens and JWTs are cut out of message text.
 *
 * Settings: LOG_LEVEL (trace | debug | info | warn | error | fatal | silent; default info). The one
 * line that says why koott-b does not start is written at every level (cannotStart).
 *
 * installConsoleBridge() — called by server.js at start: the ~2,600 existing console.*
 * calls then write the same redacted JSON lines through this logger instead of plain text.
 * Not installed under Jest, so test output stays as it was.
 *
 * Under Jest the logger writes nowhere unless a test captures it:
 *   const cap = logger.capture();   // cap.lines (parsed), cap.text(), cap.restore()
 */
const env = require('../config/env');
const util = require('util');
const { AsyncLocalStorage } = require('async_hooks');
const pino = require('pino');
const { LIMITS, redactValue, redactText, errorToObject, fitText, redactParts, joinsSecret } = require('./redact');

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];
const levelFromEnv = () => {
  const v = String(env.LOG_LEVEL || '').trim().toLowerCase();
  return LEVELS.includes(v) ? v : 'info';
};

/** Per-request context: { requestId, req, user } (set by middleware/requestId.js). */
const context = new AsyncLocalStorage();
const getContext = () => context.getStore();

const toStdout = (line) => process.stdout.write(line);
// `jest` is handed to a file by Jest itself, so no setting can silence a container.
let sink = typeof jest === 'undefined' ? toStdout : null;
const destination = { write(line) { if (sink) sink(line); } };

const logger = pino({
  level: levelFromEnv(),
  base: undefined, // no pid / hostname: the container and log stream already say which
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ level: label }),
    // Every merged object (the call's own fields and the mixin's) passes the redaction list.
    log: (obj) => redactValue(obj),
  },
  // { name, message, stack, code } for an Error under err / error (pino's own gives `type`).
  serializers: {
    err: (e) => (e instanceof Error ? errorToObject(e) : e),
    error: (e) => (e instanceof Error ? errorToObject(e) : e),
  },
  mixin() {
    const store = context.getStore();
    return store && store.requestId ? { requestId: store.requestId } : {};
  },
  hooks: {
    // Errors become { err }, messages are formatted here and cut of personal data.
    logMethod(args, method) {
      let fields = null;
      let rest = args;
      if (args[0] instanceof Error) {
        fields = { err: args[0] };
        rest = args.slice(1);
        if (!rest.length) rest = [args[0].message];
      } else if (args[0] && typeof args[0] === 'object') {
        fields = args[0];
        rest = args.slice(1);
      }
      const msg = rest.length ? redactText(util.format(...rest)) : undefined;
      if (fields) return msg === undefined ? method.call(this, fields) : method.call(this, fields, msg);
      return method.call(this, msg);
    },
  },
}, destination);

/**
 * The line that says why koott-b does not start (names of settings, never a value): written at
 * every LOG_LEVEL, silent too, or it would stop without a word.
 */
function cannotStart(fields, msg) {
  const { level } = logger;
  if (level === 'silent') logger.level = 'fatal';
  logger.fatal(fields, msg);
  logger.level = level;
}

/** Route test capture: lines written while capturing, parsed. Restores the old sink. */
function capture() {
  const raw = [];
  const previous = sink;
  sink = (line) => { raw.push(line); };
  return {
    get lines() { return raw.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l)); },
    text: () => raw.join(''),
    restore: () => { sink = previous; },
  };
}

/** Point the logger at another writer (a function taking one line); returns the old one. */
function setSink(fn) { const previous = sink; sink = fn; return previous; }

// ── console bridge ───────────────────────────────────────────────────────────
const CONSOLE_LEVELS = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug', trace: 'debug' };
let originals = null;

/** One console call → one logger line: the first Error becomes err, the rest the message. */
function logConsoleArgs(level, args) {
  const errIndex = args.findIndex((a) => a instanceof Error);
  const err = errIndex >= 0 ? args[errIndex] : undefined;
  const rest = args.filter((_, i) => i !== errIndex);
  const format = (parts) => util.formatWithOptions({ depth: 6, breakLength: Infinity, compact: true }, ...parts);
  let msg = rest.length ? format(rest.map((a) => (a && typeof a === 'object' ? redactValue(a) : a))) : '';
  // Over the limit, redactText would cut off the end: the long values get less room instead,
  // unless something to hide may stand across two parts.
  if (msg.length > LIMITS.text && !joinsSecret(rest, format)) msg = fitText((budget) => format(redactParts(rest, budget)));
  if (!msg && err) msg = err.message;
  if (err) logger[level]({ err }, '%s', msg);
  else logger[level]('%s', msg);
}

function installConsoleBridge() {
  if (originals) return;
  originals = {};
  Object.entries(CONSOLE_LEVELS).forEach(([method, level]) => {
    originals[method] = console[method];
    console[method] = (...args) => logConsoleArgs(level, args);
  });
}

function removeConsoleBridge() {
  if (!originals) return;
  Object.entries(originals).forEach(([method, fn]) => { console[method] = fn; });
  originals = null;
}

module.exports = logger;
module.exports.logger = logger;
module.exports.context = context;
module.exports.getContext = getContext;
module.exports.cannotStart = cannotStart;
module.exports.capture = capture;
module.exports.setSink = setSink;
module.exports.toStdout = toStdout;
module.exports.installConsoleBridge = installConsoleBridge;
module.exports.removeConsoleBridge = removeConsoleBridge;
