/**
 * A signed-in user's registration for an event (story 6.4, requirement 6; W4; migration 0050).
 *
 *   POST   /api/events/:slug/registration   register: 201 { registered: true, registeredAt, joinUrl };
 *                                           already registered: 200, the same row, nothing stored
 *   GET    /api/events/:slug/registration   { registered, registeredAt, joinUrl } (null, null when not)
 *   DELETE /api/events/:slug/registration   cancel: { registered: false }; 404 with no open registration
 *   (each wrapped as { success: true, message, data })
 *
 * The session is the koott_session cookie (or Authorization: Bearer for tests and scripts);
 * middleware/csrf.js checks the Origin of every cookie-carrying write app-wide.
 *
 * Refusals (AD-10 envelope { success: false, message, code }):
 *   401  signed out (authenticateToken)
 *   403  NOT_A_USER_ACCOUNT  the session is not a users row (a therapist login): user_id
 *        references users
 *   404  NOT_FOUND           unknown or unpublished event; DELETE with no open registration
 *   409  EVENT_CANCELLED     POST to an event staff cancelled (event_pages.cancelled_at)
 *   409  EVENT_ENDED         POST to an event whose ends_at has passed (no ends_at: never ended)
 *   503                      POST to an event with no session link (content.cms_data.sessionJoinUrl),
 *                            with the message POST /api/events/workshop-register answers today
 *
 * The row: event_slug, user_id, and the name, email and phone of the account (the client
 * profile's name and phone when there is one), status 'active', metadata as the workshop route
 * writes it. A registration sends the confirmation email and WhatsApp the workshop route sends
 * (same templates, same arguments) and records the Operations lead, after answering; a second
 * POST and a cancel send nothing. joinUrl (the event's session link) goes only to the
 * registered user here, never in a public read. No name, email or phone is ever logged.
 *
 * POST /api/events/workshop-register and its phone-keyed rows (user_id null) are untouched.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fail, publicMessage } = require('../utils/envelope');
const logger = require('../utils/logger');
const { isUnknownColumn } = require('../utils/optionalColumns');

const NO_SESSION_LINK = 'Registration is not available for this event yet (session link missing). Please contact support or try again later.';
const UNAVAILABLE = 'Registration is temporarily unavailable. Please try again later or contact support.';

const ok = (res, data, message = 'OK', status = 200) => res.status(status).json({ success: true, message, data });

/** A phone as the workshop route normalises it: "+91 9876 543210", "9876543210" → "+919876543210". */
function normalizePhoneNumber(input) {
  if (!input) return null;
  const cleaned = String(input).trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('+')) return cleaned;
  if (/^\d{10}$/.test(cleaned)) return `+91${cleaned}`;
  return `+${cleaned}`;
}

class Refusal extends Error {
  /** A refusal written for the caller: its message is meant to be shown (expose). */
  constructor(status, message, code) { super(message); this.status = status; this.code = code; this.expose = true; }
}

const linkOf = (page) => String(page?.content?.cms_data?.sessionJoinUrl || '').trim() || null;

/** The title the workshop route puts in its messages, then the page title, then the slug. */
function titleOf(page) {
  const cms = page?.content?.cms_data || {};
  return String(cms?.sessionBanner?.title || '').trim()
    || String(cms?.hero?.title || '').trim()
    || String(page?.title || '').trim()
    || String(page?.slug || '').replace(/-/g, ' ');
}

/** The published event, or a 404 refusal. */
async function publishedEvent(slug) {
  const { data, error } = await supabaseAdmin.from('event_pages').select('*').eq('slug', slug).eq('is_published', true).maybeSingle();
  if (error) {
    logger.error({ event: 'event-registration.event-read-failed', code: error.code }, 'Reading the event failed');
    throw new Refusal(503, 'Could not load this event. Please try again later.');
  }
  if (!data) throw new Refusal(404, 'Event not found.');
  return data;
}

/** The users row behind the session (user_id references users), or a 403 refusal. */
async function accountOf(req) {
  if (!req.user || req.user.role === 'psychologist') throw new Refusal(403, 'Event registration needs a Koott account.', 'NOT_A_USER_ACCOUNT');
  const { data, error } = await supabaseAdmin.from('users').select('id, name, email, phone_number').eq('id', req.user.id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Refusal(403, 'Event registration needs a Koott account.', 'NOT_A_USER_ACCOUNT');
  const profileName = [req.user.first_name, req.user.last_name].filter(Boolean).join(' ').trim();
  return {
    id: data.id,
    name: profileName || String(data.name || '').trim() || null,
    email: String(data.email || req.user.email || '').trim().toLowerCase() || null,
    // The client profile's phone first (req.user merges it over the users row), then the account's.
    phone: String(req.user.phone_number || data.phone_number || '').trim() || null,
    clientId: req.user.client_id || null,
  };
}

/** The user's open registration for the event, or null. */
async function openRegistration(slug, userId) {
  const { data, error } = await supabaseAdmin.from('event_registrations')
    .select('id, event_slug, user_id, created_at, cancelled_at, metadata')
    .eq('event_slug', slug).eq('user_id', userId).is('cancelled_at', null)
    .order('created_at', { ascending: false }).limit(1);
  if (error) {
    if (isUnknownColumn(error)) throw new Refusal(503, UNAVAILABLE); // before migration 0050
    throw error;
  }
  return (data || [])[0] || null;
}

const stateOf = (row, page) => (row
  ? { registered: true, registeredAt: row.created_at || null, joinUrl: linkOf(page) || row.metadata?.session_join_url || null }
  : { registered: false, registeredAt: null, joinUrl: null });

function refuse(res, e, what) {
  if (e instanceof Refusal) return fail(res, e.status, publicMessage(e), e.code);
  logger.error({ event: `event-registration.${what}-failed`, code: e && e.code }, 'Event registration failed');
  return fail(res, 500, 'Something went wrong. Please try again.');
}

/** The confirmation email and WhatsApp the workshop route sends, and the Operations lead; never throws. */
function afterRegistering({ row, account, page, eventTitle, joinUrl, whatsapp }) {
  require('../utils/leads').upsertSourceLead({
    source: 'event', sourceRef: row.id, sourceDetail: eventTitle,
    name: account.name, phone: whatsapp || account.phone, email: account.email, clientId: account.clientId || undefined,
  });
  setImmediate(async () => {
    if (whatsapp) {
      try {
        await require('../utils/whatsappTemplateService').sendBookingConfirmationTemplate(whatsapp, {
          clientName: account.name || '',
          date: eventTitle,
          time: 'TBA',
          meetLink: joinUrl || 'TBA',
        });
      } catch (e) {
        logger.warn({ event: 'event-registration.whatsapp-failed', slug: page.slug }, 'Event registration WhatsApp failed');
      }
    }
    if (account.email) {
      try {
        await require('../utils/emailService').sendEventRegistrationConfirmation({
          to: account.email,
          fullName: account.name || '',
          eventTitle,
          sessionJoinUrl: joinUrl,
          registrationId: row.id,
        });
      } catch (e) {
        logger.warn({ event: 'event-registration.email-failed', slug: page.slug }, 'Event registration email failed');
      }
    }
  });
}

async function register(req, res) {
  try {
    const page = await publishedEvent(req.params.slug);
    const account = await accountOf(req);
    if (page.cancelled_at) throw new Refusal(409, 'This event has been cancelled.', 'EVENT_CANCELLED');
    if (page.ends_at && Date.parse(page.ends_at) < Date.now()) throw new Refusal(409, 'This event has ended.', 'EVENT_ENDED');

    const existing = await openRegistration(page.slug, account.id);
    if (existing) return ok(res, stateOf(existing, page), 'You are already registered.');

    const joinUrl = linkOf(page);
    if (!joinUrl) throw new Refusal(503, NO_SESSION_LINK);

    const eventTitle = titleOf(page);
    const whatsapp = normalizePhoneNumber(account.phone);
    const { data: row, error } = await supabaseAdmin.from('event_registrations').insert({
      event_slug: page.slug,
      user_id: account.id,
      name: account.name,
      email: account.email,
      phone: account.phone,
      status: 'active',
      metadata: {
        event_title: eventTitle,
        country_code: null,
        whatsapp_e164: whatsapp,
        session_join_url: joinUrl,
      },
    }).select('id, event_slug, user_id, created_at, cancelled_at, metadata').single();
    if (error) {
      if (error.code === '23505') { // a parallel POST registered a moment ago: answer that row
        const again = await openRegistration(page.slug, account.id);
        if (again) return ok(res, stateOf(again, page), 'You are already registered.');
      }
      if (isUnknownColumn(error)) throw new Refusal(503, UNAVAILABLE);
      throw error;
    }

    ok(res, stateOf(row, page), "Thank you — we've received your registration.", 201);
    afterRegistering({ row, account, page, eventTitle, joinUrl, whatsapp });
    return undefined;
  } catch (e) {
    return refuse(res, e, 'register');
  }
}

async function read(req, res) {
  try {
    res.set('Cache-Control', 'private, no-store');
    const page = await publishedEvent(req.params.slug);
    const account = await accountOf(req);
    return ok(res, stateOf(await openRegistration(page.slug, account.id), page));
  } catch (e) {
    return refuse(res, e, 'read');
  }
}

async function cancel(req, res) {
  try {
    const page = await publishedEvent(req.params.slug);
    const account = await accountOf(req);
    const row = await openRegistration(page.slug, account.id);
    if (!row) throw new Refusal(404, 'You are not registered for this event.');
    const now = new Date().toISOString();
    const { error } = await supabaseAdmin.from('event_registrations')
      .update({ cancelled_at: now, updated_at: now }).eq('id', row.id).is('cancelled_at', null);
    if (error) throw error;
    return ok(res, { registered: false }, 'Your registration is cancelled.');
  } catch (e) {
    return refuse(res, e, 'cancel');
  }
}

module.exports = { register, read, cancel, normalizePhoneNumber, NO_SESSION_LINK };
