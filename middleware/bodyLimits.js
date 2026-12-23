/**
 * How large a request body may be, by route (story 5.9, criterion 5).
 *
 *   without a sign-in     100 KB, for every route in PUBLIC_ROUTES that names no other limit
 *   a signed-in client    100 KB too: anyone can become a client, and no client's form sends more
 *   staff and therapists  5 MB, as before; the size counts once it is opened, and the large ones
 *                         are turned into objects one at a time (see "Large saves" below)
 *   a route of its own    the entries of PUBLIC_ROUTES and SIGNED_IN_ROUTES with `max` and `reason`
 *
 * "Without a sign-in" is what the route requires, not its name: PUBLIC_ROUTES is every route that
 * takes a body and does not go through authenticateToken, whoever calls it. A new one belongs in the
 * list; __tests__/bodyLimits.test.js names the file and line of one that is not.
 *
 * A route in neither list takes a sign-in. The parsers run before the routes, so a large body for one
 * is read only once the session is checked here: signed out, the answer is the route's own 401.
 *
 *   requestSizeLimiter   before anything reads: refuses by the stated length, and counts a chunked body
 *   readBody             the JSON and form parsers, by the route's limit
 *   answeredTooLarge     the 413 for a compressed body that opens too large (server.js's error handler)
 *   limitBody, fewValues, takeSubmission   for a router with its own parser (routes/assessmentReports.js)
 */
const { Readable } = require('stream');
const express = require('express');
const { isStaff } = require('../utils/staffRoles');
const { limiterKey } = require('../utils/clientIp');
const { getRazorpayConfig, verifyWebhookSignature } = require('../config/razorpay');

// Loaded when first needed: the session check needs the database's settings, the parsers do not.
const authenticateToken = (req, res, next) => require('./auth').authenticateToken(req, res, next);

const KB = 1024;
const MB = 1024 * KB;
const PUBLIC_LIMIT = 100 * KB;
const SIGNED_IN_LIMIT = 5 * MB;
const FILE_LIMIT = 15 * MB + 256 * KB; // a file of 15 MB and the form around it
const NOTICE_LIMIT = 10 * MB; // a compressed notice of Razorpay's, opened

/** POST routes that need no sign-in. `max` other than 100 KB needs a `reason`. */
const PUBLIC_ROUTES = Object.freeze([
  { path: '/api/auth/register/client' },
  { path: '/api/auth/login' },
  { path: '/api/auth/google/start' },
  { path: '/api/auth/google-login' },
  { path: '/api/auth/forgot-password' },
  { path: '/api/auth/reset-password' },
  { path: '/api/auth/logout' },
  { path: '/api/email-verification/send-otp' },
  { path: '/api/email-verification/verify-otp' },
  { path: '/api/email-verification/resend-otp' },
  { path: '/api/phone-verification/send' },
  { path: '/api/phone-verification/verify' },
  { path: '/api/phone-verification/create-account' },
  { path: '/api/payment/verify-signature' },
  { path: '/api/payment/success' },
  { path: '/api/payment/webhook', max: 5 * MB, signedBy: 'razorpay', reason: 'Razorpay sets the size of its notices and signs their exact bytes; a refused one is a payment without its session' },
  { path: '/api/internal/listing-changed' },
  { path: '/api/events/workshop-register' },
  { path: '/api/careers/slug/:slug/apply' },
  { path: '/api/careers/apply' },
  { path: '/api/newsletter/subscribe' },
  { path: '/api/leads/inbound' },
  { path: '/api/analytics/events', readsText: true },
  { path: '/api/analytics/consent', readsText: true },
  { path: '/api/assessment-reports/big-five', max: 16 * KB, ownParser: true, reason: 'health data: only what its 44 numbers and the person\'s details need' },
  { path: '/api/assessment-reports/dass-21', max: 16 * KB, ownParser: true, reason: 'health data: only what its 21 numbers and the person\'s details need' },
  { path: '/api/assessment-reports/kalyana-raman', max: 512 * KB, ownParser: true, reason: 'thirty written answers of 5,000 characters, in Malayalam three bytes a letter, are 440 KB' },
]);

/** Signed-in POST routes that need more than 5 MB. */
const SIGNED_IN_ROUTES = Object.freeze([
  { path: '/api/admin/upload/audio', max: 10 * MB + 256 * KB, reason: 'the voice intro: audio up to 10 MB (story 3.13), and the form around it' },
  { path: '/api/admin/upload/image', max: FILE_LIMIT, reason: 'pictures up to 15 MB, the limit of its own upload' },
  { path: '/api/psychologists/upload/file', max: FILE_LIMIT, reason: 'files on a session up to 15 MB, the limit of its own upload' },
  { path: '/api/tasks/:id/attachments', max: FILE_LIMIT, reason: 'files on a task up to 15 MB, the limit of its own upload' },
  { path: '/api/documents', max: FILE_LIMIT, reason: 'staff documents up to 15 MB, the limit of its own upload' },
]);

const label = (max) => (max < MB ? `${Math.floor(max / KB)}KB` : `${Math.floor(max / MB)}MB`);

function tooLarge(res, max) {
  return res.status(413).json({
    error: 'Request too large',
    message: `Request size exceeds ${label(max)} limit`,
    maxSize: label(max),
  });
}

const tooManyValues = (res, most) => res.status(413).json({
  error: 'Request too large', message: `Request holds more than ${most.toLocaleString('en-US')} values`, maxSize: `${most.toLocaleString('en-US')} values`,
});

const notUtf8 = (res) => res.status(415).json({ success: false, message: 'Please send this as UTF-8' });

/**
 * The readers' own refusals, true once it is answered: opens too large, too many values, not UTF-8,
 * or a file over its route's limit (multer) inside a form that is not.
 */
function answeredTooLarge(err, res) {
  if (!err || res.headersSent) return false;
  if (err.type === 'entity.too.large') tooLarge(res, err.limit);
  else if (err.code === 'LIMIT_FILE_SIZE' && res.req.bodyRule) tooLarge(res, res.req.bodyRule.max);
  else if (err.type === 'too.many.values') tooManyValues(res, err.limit);
  else if (err.type === 'not.utf8') notUtf8(res);
  else return false;
  return true;
}

const chunked = (req) => req.headers['transfer-encoding'] !== undefined;

/**
 * Refuse a body over `max`: true when it is refused already. A chunked body states no length, so its
 * bytes are counted as they arrive, whoever reads them; at the limit the answer goes out, and the rest
 * is dropped unread (body-parser alone reads a body to its end before it says no).
 */
function limitBody(req, res, max, refuse = tooLarge) {
  if (Number(req.headers['content-length']) > max) {
    refuse(res, max);
    return true;
  }
  if (!chunked(req)) return false;
  let seen = req.readableLength;
  let over = false;
  const check = () => {
    if (over || seen <= max) return over;
    over = true;
    if (!res.headersSent) refuse(res, max);
    return true;
  };
  if (check()) return true;
  const push = req.push;
  req.push = function countedPush(chunk, ...rest) {
    if (chunk) seen += chunk.length;
    return check() ? true : push.call(this, chunk, ...rest);
  };
  return false;
}

// A path matches as Express matches it: in capitals too, and with a slash at its end.
const partsOf = (path) => {
  const parts = path.toLowerCase().split('/');
  if (parts.length > 2 && parts.at(-1) === '') parts.pop();
  return parts;
};
const asExpress = (path) => {
  const wanted = partsOf(path);
  return (parts) => parts.length === wanted.length && wanted.every((w, i) => (w.startsWith(':') ? parts[i] !== '' : w === parts[i]));
};
const POSTS = [
  ...PUBLIC_ROUTES.map((r) => ({ max: PUBLIC_LIMIT, ...r })),
  ...SIGNED_IN_ROUTES.map((r) => ({ ...r, signedIn: true })),
].map((r) => ({ ...r, matches: asExpress(r.path) }));
const GET_RULE = { max: PUBLIC_LIMIT }; // no page sends a body with a GET
const SIGNED_IN_RULE = { max: SIGNED_IN_LIMIT, signedIn: true };

function ruleFor(req) {
  if (req.method === 'GET') return GET_RULE;
  if (req.method !== 'POST') return SIGNED_IN_RULE;
  const parts = partsOf(req.path);
  return POSTS.find((r) => r.matches(parts)) || SIGNED_IN_RULE;
}

function requestSizeLimiter(req, res, next) {
  req.bodyRule = ruleFor(req);
  if (req.bodyRule.ownParser || !limitBody(req, res, req.bodyRule.max)) next();
}

const parsers = (limit) => [express.json({ limit }), express.urlencoded({ extended: true, limit })];
const smallBody = parsers(PUBLIC_LIMIT);
/**
 * Bodies of visitors and clients: at most 5,000 values. 100 KB of [{},{},...] is 34,000 objects; the
 * largest form there is, Kalyana Raman, has under 100. Counted before anything is made of the bytes.
 */
const VISITOR_VALUES = 5000;
const fewValues = (_req, _res, bytes, charset) => {
  // In another alphabet's bytes the count would see nothing. koott-f sends UTF-8 only.
  if (!isUtf8(charset)) throw Object.assign(new Error('not UTF-8'), { type: 'not.utf8', status: 415 });
  if (hasTooManyValues(bytes, VISITOR_VALUES)) throw Object.assign(new Error('too many values'), { type: 'too.many.values', status: 413, limit: VISITOR_VALUES });
};
const isUtf8 = (charset) => /^(?:utf-?8)?$/i.test(charset);
const visitorBody = [
  express.json({ limit: PUBLIC_LIMIT, verify: fewValues }), express.urlencoded({ extended: true, limit: PUBLIC_LIMIT }),
];
const bytesOfSave = express.raw({ type: ['json', 'urlencoded'], limit: SIGNED_IN_LIMIT });
const largeBody = parsers(SIGNED_IN_LIMIT);
const notice = express.raw({ type: 'application/json', limit: NOTICE_LIMIT });
const unreadBody = express.raw({ type: () => true, limit: PUBLIC_LIMIT });

const inTurn = (steps, req, res, next) => {
  const [step, ...rest] = steps;
  return step ? step(req, res, (err) => (err ? next(err) : inTurn(rest, req, res, next))) : next();
};

/**
 * Large notices take turns: 5 MB each from anyone, all read at once, would end the process before a
 * signature can be checked. Up to 100 KB (Razorpay's are a few KB) a notice never waits and is never
 * refused here. A larger one waits, unread, while four are read. A waiting one still fills memory
 * outside Node, so behind twenty more the answer is 503, and Razorpay sends its notice again later.
 * Razorpay itself gives up after 5 seconds, so a turn ends after 10, or a sender that holds back its
 * last byte would keep it.
 */
const LARGE_NOTICES_AT_ONCE = 4;
const LARGE_NOTICES_WAITING = 20;
const TURN_MS = 10 * 1000;
const waiting = [];
let reading = 0;

function inTurnForLarge(req, res, read) {
  const start = () => {
    if (res.closed || req.destroyed) return; // it left while it waited
    reading += 1;
    const slow = setTimeout(() => {
      if (!res.headersSent) res.set('Connection', 'close').status(408).json({ success: false, message: 'The notice took too long to arrive' });
    }, TURN_MS);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      clearTimeout(slow);
      reading -= 1;
      while (waiting.length && reading < LARGE_NOTICES_AT_ONCE) waiting.shift()();
    };
    res.once('close', leave);
    read(leave);
  };
  if (reading < LARGE_NOTICES_AT_ONCE) return start();
  if (waiting.length < LARGE_NOTICES_WAITING) return waiting.push(start);
  return res.set('Connection', 'close').status(503).json({ success: false, message: 'Too many large notices at once. Please send it again later' });
}

/**
 * Razorpay's notice. It signs the exact bytes it sends, so they are kept as they came (req.rawBody),
 * and they are read as JSON only when the signature is right: 5 MB from anyone else is never turned
 * into objects, which take many times its size. The controller checks the signature itself and answers.
 */
function readNotice(req, res, next) {
  const signature = req.headers['x-razorpay-signature'];
  if (!signature) return next();
  const read = (leave) => notice(req, res, (err) => {
    leave();
    if (err || !Buffer.isBuffer(req.body)) return next(err);
    const bytes = req.body;
    req.body = undefined;
    const secret = getRazorpayConfig().webhookSecret;
    // A false one is let go of here; without its bytes the controller finds the signature wrong too.
    if (!bytes.length || !secret || !verifyWebhookSignature(bytes, signature, secret)) return next();
    req.rawBody = bytes.toString('utf8');
    try {
      req.body = JSON.parse(req.rawBody);
      if (!req.body || typeof req.body !== 'object') throw new SyntaxError('A notice is a JSON object');
    } catch (notJson) {
      return next(notJson);
    }
    return next();
  });
  return mayBeLarge(req) ? inTurnForLarge(req, res, read) : read(() => {});
}

/** Can the parsers make more than 100 KB of it? Its length says so, or nothing does. */
const mayBeLarge = (req) => Number(req.headers['content-length']) > PUBLIC_LIMIT || chunked(req)
  || (req.headers['content-encoding'] || 'identity').toLowerCase() !== 'identity';

/**
 * Large saves (story 5.9). A save over 100 KB takes many times its size once it is an object, and
 * holds everybody while it becomes one, so it goes through two lines:
 *
 *   arriving   its bytes are read, eight at a time and two of one person. Slow senders are kept here,
 *              where they cost their bytes only and hold nobody's turn.
 *   turns      one at a time: checked, made into objects and handled. A turn ends with the answer, or
 *              after 3 seconds, so a save that waits for a mail server does not hold the others.
 *
 * What cannot be let in soon is told to come again: 503 with Retry-After. A person has at most four
 * waiting, so nobody can fill the line for the others. Therapists leave two places free: a payout
 * receipt does not wait for their slow connections.
 */
const RETRY_AFTER_S = 10;
const arriving = makeLine({ atOnce: 8, ofOne: 2, ofTherapists: 6, waiting: 24, waitingOfOne: 4, waitMs: 30 * 1000 });
const turns = makeLine({ atOnce: 1, ofOne: 1, waiting: 8, waitingOfOne: 8, waitMs: 30 * 1000 });
const ARRIVE_MS = 2 * 60 * 1000; // 5 MB over a line of 350 kilobits a second
const SAVE_TURN_MS = 3 * 1000;

/**
 * A line people wait in: enter(who, res, start, refuse); start(leave) runs when there is room. The
 * limits count requests, or bytes where `size` says how many a request may bring. Therapists have a
 * waiting room of their own, so that they cannot fill the one of the others.
 */
function makeLine({ atOnce, ofOne, ofTherapists = atOnce, waiting: room, waitingOfOne, waitMs }) {
  const inside = [];
  const queue = [];
  const sum = (list, one) => list.reduce((n, x) => (one(x) ? n + x.size : n), 0);
  const hasRoom = (x) => sum(inside, () => true) + x.size <= atOnce
    && sum(inside, (y) => y.owner === x.owner) + x.size <= ofOne
    && (!x.therapist || sum(inside, (y) => y.therapist) + x.size <= ofTherapists);
  const drop = (list, x) => { const i = list.indexOf(x); if (i !== -1) list.splice(i, 1); return i !== -1; };
  const letIn = (x) => {
    clearTimeout(x.timer);
    inside.push(x);
    x.start(() => {
      if (!drop(inside, x)) return;
      for (let next = queue.find(hasRoom); next; next = queue.find(hasRoom)) {
        drop(queue, next);
        letIn(next);
      }
    });
  };
  return function enter({ owner, therapist = false, size = 1 }, res, start, refuse) {
    const x = { owner, therapist, size, start };
    if (hasRoom(x)) return letIn(x);
    if (queue.filter((y) => y.therapist === therapist).length >= room || queue.filter((y) => y.owner === owner).length >= waitingOfOne) return refuse();
    queue.push(x);
    x.timer = setTimeout(() => { if (drop(queue, x)) refuse(); }, waitMs);
    res.once('close', () => { clearTimeout(x.timer); drop(queue, x); }); // it left while it waited
    return undefined;
  };
}

const personIn = (req) => ({ owner: `${req.user.role}:${req.user.id}`, therapist: req.user.role === 'psychologist' });
const comeAgainWith = (res, message) => () => {
  if (res.headersSent) return;
  res.set('Connection', 'close').set('Retry-After', String(RETRY_AFTER_S)).status(503).json({ success: false, message });
};

const tookTooLong = (res, message) => {
  if (!res.headersSent) res.set('Connection', 'close').status(408).json({ success: false, message });
};

/**
 * Files over 1 MB (story 5.9). A route keeps its file in memory until the storage has it, several
 * times its size for a moment, so files are let in by their size: 62 MB at once, 16 MB of one person,
 * and therapists leave 16 MB free for the others. The rest wait unread. A file has its place until the
 * answer, and 2½ minutes to arrive: 15 MB take two over a line of 1 megabit a second.
 */
const FILE_TURN_FROM = MB;
const files = makeLine({ atOnce: 62 * MB, ofOne: 16 * MB, ofTherapists: 46 * MB, waiting: 40, waitingOfOne: 10, waitMs: 60 * 1000 });
const FILE_ARRIVES_MS = 150 * 1000;
const isLargeFile = (req) => /multipart/i.test(req.headers['content-type']) && (Number(req.headers['content-length']) > FILE_TURN_FROM || chunked(req));

function takeFile(req, res, next) {
  if (!isStaff(req.user)) return next(); // the route refuses, before it reads
  const size = chunked(req) ? req.bodyRule.max : Number(req.headers['content-length']);
  return files({ ...personIn(req), size }, res, (leave) => {
    const slow = setTimeout(() => { if (!req.complete) tookTooLong(res, 'The file took too long to arrive'); }, FILE_ARRIVES_MS);
    const done = () => { clearTimeout(slow); leave(); };
    res.once('close', done);
    if (res.closed) done(); else next();
  }, comeAgainWith(res, 'Too many large files at once. Please try again in a few seconds'));
}

/**
 * Large forms of visitors (Kalyana Raman, up to 512 KB): a line of their own, so that strangers take
 * no place of staff or of Razorpay. Forty at once and three of one address, each for 30 seconds to
 * arrive; a form up to 100 KB never waits. `refuse(status)` gives the router's own answer.
 */
const submissions = makeLine({ atOnce: 40, ofOne: 3, waiting: 60, waitingOfOne: 3, waitMs: 20 * 1000 });
const SUBMISSION_MS = 30 * 1000;

function takeSubmission(req, res, next, refuse) {
  if (!mayBeLarge(req)) return next();
  const answer = (status) => { if (!res.headersSent) { res.set('Connection', 'close').set('Retry-After', String(RETRY_AFTER_S)); refuse(status); } };
  return submissions({ owner: limiterKey(req) }, res, (leave) => {
    const slow = setTimeout(() => { if (!req.complete) answer(408); }, SUBMISSION_MS);
    res.once('close', () => { clearTimeout(slow); leave(); });
    if (res.closed) { clearTimeout(slow); leave(); } else next();
  }, () => answer(503));
}

/**
 * More values than any save has: 5 MB of [{},{},...] is 1.7 million objects, over 100 MB and half a
 * second for everybody. Counted in the bytes, outside the texts, before anything is made of them.
 */
const MOST_VALUES = 100 * 1000;
const QUOTE = 34; const BACKSLASH = 92; const COMMA = 44; const OPEN_LIST = 91; const OPEN_OBJECT = 123;
function hasTooManyValues(bytes, most) {
  let values = 0;
  let inText = false;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (inText) {
      if (b === BACKSLASH) i += 1; else if (b === QUOTE) inText = false;
    } else if (b === QUOTE) inText = true;
    else if ((b === COMMA || b === OPEN_LIST || b === OPEN_OBJECT) && (values += 1) > most) return true;
  }
  return false;
}

function readSave(req, res, next) {
  if (!isStaff(req.user)) return limitBody(req, res, PUBLIC_LIMIT) ? undefined : inTurn(visitorBody, req, res, next);
  const who = personIn(req);
  const comeAgain = comeAgainWith(res, 'Too many large saves at once. Please try again in a few seconds');
  return arriving(who, res, (arrived) => {
    const slow = setTimeout(() => tookTooLong(res, 'The request took too long to arrive'), ARRIVE_MS);
    const done = () => { clearTimeout(slow); arrived(); };
    res.once('close', done);
    bytesOfSave(req, res, (err) => {
      clearTimeout(slow);
      if (err || res.headersSent || !Buffer.isBuffer(req.body)) { done(); return res.headersSent ? undefined : next(err); }
      const bytes = req.body;
      req.body = undefined;
      if (bytes.length <= PUBLIC_LIMIT) { done(); return makeObjects(bytes, req, res, next); }
      return turns(who, res, (leave) => {
        done();
        const end = setTimeout(leave, SAVE_TURN_MS);
        res.once('close', () => { clearTimeout(end); leave(); });
        if (res.closed) { clearTimeout(end); leave(); return undefined; }
        return makeObjects(bytes, req, res, next);
      }, () => { done(); comeAgain(); });
    });
  }, comeAgain);
}

const charsetOf = (req) => (/;\s*charset\s*=\s*"?([^\s;"]*)/i.exec(req.headers['content-type']) || ['', ''])[1];

/** What express.json and express.urlencoded make of bytes that were read, with their own answers. */
function makeObjects(bytes, req, res, next) {
  if (req.is('json') && hasTooManyValues(bytes, MOST_VALUES)) return tooManyValues(res, MOST_VALUES);
  if (bytes.length > PUBLIC_LIMIT && !isUtf8(charsetOf(req))) {
    return notUtf8(res);
  }
  const { 'content-encoding': _opened, 'transfer-encoding': _pieces, ...headers } = req.headers;
  const read = Object.assign(Readable.from([bytes], { objectMode: false }), { headers: { ...headers, 'content-length': String(bytes.length) } });
  return inTurn(largeBody, read, res, (err) => { req.body = read.body; next(err); });
}

function readBody(req, res, next) {
  const done = (err) => {
    if (res.headersSent) return undefined; // refused while it was read, and then the sender left
    if (err) return next(err);
    // Express 5 leaves req.body undefined when nothing was parsed (no body, or a type the
    // parsers skip); Express 4 gave {}. Handlers read req.body directly, so keep {}.
    if (req.body === undefined || Buffer.isBuffer(req.body)) req.body = {};
    return next();
  };
  const { signedIn, signedBy, readsText } = req.bodyRule;
  if (signedBy) return readNotice(req, res, done);
  if (signedIn) {
    // Uploads (multipart) are read by their routes, after authenticateToken; a large one takes its turn.
    if (isLargeFile(req)) return inTurn([authenticateToken, takeFile], req, res, done);
    if (!mayBeLarge(req) || !req.is(['json', 'urlencoded'])) return inTurn(smallBody, req, res, done);
    return inTurn([authenticateToken, readSave], req, res, done);
  }
  // A chunked body of a type nothing reads is read too, so that a large one is refused.
  const others = chunked(req) && !(readsText && req.is('text/plain')) && !req.is(['json', 'urlencoded']);
  return inTurn(others ? [unreadBody] : visitorBody, req, res, done);
}

module.exports = {
  PUBLIC_LIMIT, SIGNED_IN_LIMIT, PUBLIC_ROUTES, SIGNED_IN_ROUTES,
  ruleFor, requestSizeLimiter, readBody, limitBody, answeredTooLarge, fewValues, takeSubmission,
};
