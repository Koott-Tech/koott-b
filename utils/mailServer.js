/**
 * koott-b's one way to a mail server (story 5.9, criteria 7 to 10). Every email goes through here:
 * the site's (utils/emailService.js) and the security alerts' (utils/securityNotifications.js).
 *
 *   openMail(login)              a sender for that login, or null without one. It opens a connection for
 *                                each email, so once the server is right again the next email goes out.
 *   deliver(sender, mail, about) send one email, to its addresses with a mistyped ending put right.
 *                                A failure is logged, and listed for the staff
 *                                (services/emailDownTask.js), then thrown with
 *                                  notSent      it certainly never left: it may be sent again
 *                                  mayHaveLeft  no answer came after all of it was sent: never again
 *                                  refused      the server was right, and said no to this email
 *   checkAtStart(sender)         a look at the server when koott-b starts. It only logs.
 *   oneByOne()                   several emails of one piece of work: one that fails stops no other
 *   warnIfUnverified()           at every start: SMTP_ALLOW_UNVERIFIED is on
 *
 * The server must prove its name with a valid certificate, and must encrypt, before the login or a
 * word of the email leaves koott-b. On port 587 the mail library would go on in plain text when a
 * server offers no encryption: `requireTLS` stops that.
 *
 * `about` says which email it was: { kind: 'Booking email to the client', id: <record>, own: true when
 * the work it belongs to sends it again by itself }. Never an address, a subject or a text.
 */
const nodemailer = require('nodemailer');
const env = require('../config/env');
const logger = require('./logger');
const { correctRecipients } = require('./emailDomainCorrection');

const GMAIL = 'smtp.gmail.com';

/** Which server, and how: a named one, Google Workspace, or plain Gmail. */
function serverFor(user) {
  if (env.SMTP_HOST) return { host: env.SMTP_HOST, port: env.SMTP_PORT || 587, secure: Boolean(env.SMTP_SECURE) };
  return user.endsWith('@gmail.com') || !user.includes('@')
    ? { host: GMAIL, port: 465, secure: true }
    : { host: GMAIL, port: 587, secure: false };
}

function openMail({ user, pass } = {}) {
  if (!user || !pass) return null;
  // EMAILS_OFF=true (local tests only): every email is logged and dropped, none is sent.
  if (env.EMAILS_OFF) {
    return {
      verify: async () => true,
      sendMail: async (m) => { console.log(`📧 [EMAILS_OFF] not sent: "${m?.subject}" to ${String(m?.to || '').replace(/^(.).*@/m, '$1***@')}`); return { messageId: 'emails-off', accepted: [] }; },
    };
  }
  const sender = nodemailer.createTransport({
    ...serverFor(user),
    requireTLS: true,
    connectionTimeout: 30 * 1000,
    auth: { user, pass },
    tls: { rejectUnauthorized: !env.SMTP_ALLOW_UNVERIFIED },
  });
  // Tells deliver() when the server has been given a whole email: from there on it may arrive. The
  // library builds the message early, but reads it to its end only after the server agreed to take it.
  sender.use('stream', (mail, next) => {
    const { onAllSent } = mail.data;
    const read = mail.message.createReadStream.bind(mail.message);
    if (onAllSent) mail.message.createReadStream = (...args) => read(...args).once('end', onAllSent);
    next();
  });
  sender.koottServer = serverFor(user).host;
  return sender;
}

const CERTIFICATE = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'its certificate is self-signed',
  CERT_HAS_EXPIRED: 'its certificate is out of date',
  CERT_NOT_YET_VALID: 'its certificate is not valid yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'its certificate is for another name',
};
const WAYS = {
  EAUTH: "it refused the login (Google takes an app password, not the account's own)",
  ENOAUTH: 'it takes no login',
  ETIMEDOUT: 'it did not answer in time',
  ECONNREFUSED: 'it could not be reached',
  ENOTFOUND: 'its name was not found',
  EDNS: 'its name was not found',
  EENVELOPE: 'it takes no email just now',
  EMESSAGE: 'it takes no email just now',
};
/** Problems of the connection. Another one (an attachment that cannot be read) is the email's own. */
const CONNECTION = /^E(CONN\w*|SOCKET|TIMEDOUT|TLS|DNS|NOTFOUND|AUTH|NOAUTH|OAUTH2|PROTOCOL|ENVELOPE|MESSAGE|PIPE|HOSTUNREACH|NETUNREACH|AI_AGAIN)$/;
/** A refusal that is about koott-b and not about the address: a day's limit, or the sender is not trusted. */
const ABOUT_US = /\b5\.(4\.5|7\.\d+)\b/;

/** { unverified, down, why, code } of the mail library's error. */
function readFailure(err) {
  // A name like ECONNRESET, never a text from elsewhere: it is logged.
  const code = [err && err.originalCode, err && err.code].find((c) => /^[A-Z][A-Z\d_]{2,59}$/.test(String(c))) || 'unknown';
  if (err && err.code === 'ETLS') return { unverified: true, down: true, why: 'it does not offer encryption', code: 'ETLS' };
  if (CERTIFICATE[code] || /CERT|^UNABLE_TO|^ERR_(TLS|SSL)|^EPROTO$/.test(code)) {
    return { unverified: true, down: true, why: CERTIFICATE[code] || 'its certificate could not be checked', code };
  }
  // Its answer to this one email (a refused address, a refused message): the server itself works.
  if (['EENVELOPE', 'EMESSAGE'].includes(code) && err.responseCode >= 500 && err.command !== 'MAIL FROM' && !ABOUT_US.test(err.response || '')) {
    return { refused: true, why: 'it refused this email', code };
  }
  const known = [code, err && err.code].find((c) => CONNECTION.test(c));
  return known ? { down: true, why: WAYS[code] || WAYS[known] || 'the connection failed', code } : { why: 'the email could not be made', code };
}

const say = (found) => (found.unverified ? 'The mail server could not be verified'
  : found.refused ? 'The mail server refused an email' : 'The mail server did not take an email');

/** The email with the mistyped endings of its addresses put right (utils/emailDomainCorrection.js). */
function withRightEndings(mail) {
  const fields = ['to', 'cc', 'bcc'].filter((f) => mail && mail[f]).map((f) => [f, correctRecipients(mail[f])]);
  const endings = fields.flatMap(([, r]) => r.corrected);
  if (!endings.length) return mail;
  logger.info({ event: 'email.ending-corrected', endings }, 'Mistyped email ending corrected for this email');
  return { ...mail, ...Object.fromEntries(fields.map(([f, r]) => [f, r.value])) };
}

async function deliver(sender, typed, about = {}) {
  const mail = withRightEndings(typed);
  let allSent = false;
  try {
    return await sender.sendMail(sender.koottServer ? { ...mail, onAllSent: () => { allSent = true; } } : mail);
  } catch (err) {
    const found = readFailure(err);
    const failure = err instanceof Error ? err : new Error(String(err));
    failure.refused = Boolean(found.refused);
    // The server's own "no" (4xx, 5xx) is an answer: it did not take the email.
    failure.mayHaveLeft = allSent && !(err && err.responseCode >= 400);
    failure.notSent = !failure.mayHaveLeft;
    const server = sender.koottServer || env.SMTP_HOST || GMAIL;
    const { kind = 'Email', id = null, own = false } = about;
    logger.error({ event: found.unverified ? 'email.server-not-verified' : 'email.not-sent', server, reason: found.why, code: found.code, kind, recordId: id, mayHaveLeft: failure.mayHaveLeft }, say(found));
    if (found.down) require('../services/emailDownTask').report({ kind, id, own, mayHaveLeft: failure.mayHaveLeft, server, why: found.why });
    throw failure;
  }
}

async function checkAtStart(sender) {
  if (!sender || !sender.verify) return;
  try {
    await sender.verify();
    console.log('✅ Email service initialized successfully');
  } catch (err) {
    const found = readFailure(err);
    logger.error({ event: found.unverified ? 'email.server-not-verified' : 'email.server-not-ready', server: sender.koottServer, reason: found.why, code: found.code }, `${say(found).replace('did not take an email', 'is not ready')}. The next email tries again`);
  }
}

/**
 * For work with an email to each of several people: `each(send)` tries one and goes on when it fails,
 * `each.failed()` says how the last one went, `each.done()` throws what the first failure said. So
 * each email that failed is listed.
 */
function oneByOne() {
  let first = null;
  let last = null;
  const each = async (send) => {
    last = null;
    try { return await send(); } catch (err) { last = err; first = first || err; return null; }
  };
  each.failed = () => Boolean(last);
  each.done = () => { if (first) throw first; };
  return each;
}

function warnIfUnverified() {
  if (env.SMTP_ALLOW_UNVERIFIED) {
    logger.warn({ event: 'email.unverified-allowed' }, 'SMTP_ALLOW_UNVERIFIED is on: koott-b sends email to a server that has not proved its name. Switch it off as soon as the certificate is right');
  }
}

module.exports = { openMail, deliver, checkAtStart, warnIfUnverified, oneByOne, readFailure };
