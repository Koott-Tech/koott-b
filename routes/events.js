const env = require('../config/env');
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const emailService = require('../utils/emailService');
const whatsappTemplateService = require('../utils/whatsappTemplateService');
const { isValidEmail } = require('../utils/emailAddress');

/** Normalize a phone number string. Accepts "+91 9876 543210", "9876543210" → "+919876543210". */
function normalizePhoneNumber(input) {
  if (!input) return null;
  const cleaned = String(input).trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('+')) return cleaned;
  if (/^\d{10}$/.test(cleaned)) return `+91${cleaned}`;
  return `+${cleaned}`;
}

const WORKSHOP_NOTIFY_ALSO_E164 = '+918590576385';

function ok(res, data, message = 'OK', status = 200) {
  return res.status(status).json({ success: true, message, data });
}

// The AD-10 envelope (story 13.3); `error` keeps the same text for callers that read it.
function fail(res, error, status = 400) {
  return require('../utils/envelope').fail(res, status, error, { error });
}

// Limits (story 12.2, requirement 4; SB-18, SB-26, SF-11): every request counts, successes
// included, and a refused one sends nothing and stores nothing. 5 per hour per visitor
// (utils/clientIp limiterKey: koott-f's relay with CONTACT_RELAY_SECRET is counted per visitor,
// as /api/leads/inbound is), then, once the form is read, 3 per hour per recipient, by email
// and by phone, across visitors. Numbers: middleware/security.js.
const {
  createWorkshopVisitorLimiter,
  createWorkshopRecipientLimiter,
} = require('../middleware/security');

const workshopVisitorLimiter = createWorkshopVisitorLimiter();
const workshopEmailLimiter = createWorkshopRecipientLimiter('email', (req) => req.workshopForm?.email);
const workshopPhoneLimiter = createWorkshopRecipientLimiter('phone', (req) => req.workshopForm?.phoneKey);

/** Read and check the form (the same checks and messages as before) into req.workshopForm. */
function readWorkshopForm(req, res, next) {
  const fullName = String(req.body?.fullName || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const countryCode = String(req.body?.countryCode || '').trim();
  const phone = String(req.body?.phone || '').trim().replace(/\s+/g, '');
  const eventSlug = String(req.body?.eventSlug || 'Koott-summer-workshops-2026').trim();

  if (!fullName || fullName.length < 2) return fail(res, 'Please enter your full name.');
  if (!email || !isValidEmail(email)) return fail(res, 'Please enter a valid email address.');
  if (!countryCode) return fail(res, 'Please select a country code.');
  if (!phone || phone.length < 6) return fail(res, 'Please enter a valid phone number.');

  // The recipient's phone as digits of its E.164 form, so spacing or a missing + count as one.
  const phoneKey = String(normalizePhoneNumber(`${countryCode}${phone}`) || '').replace(/\D/g, '');
  req.workshopForm = { fullName, email, countryCode, phone, eventSlug, phoneKey };
  return next();
}

router.post('/workshop-register', workshopVisitorLimiter, readWorkshopForm, workshopEmailLimiter, workshopPhoneLimiter, async (req, res) => {
  try {
    const { fullName, email, countryCode, phone, eventSlug } = req.workshopForm;

    const { data: eventPage, error: pageError } = await supabaseAdmin
      .from('event_pages')
      .select('slug, content')
      .eq('slug', eventSlug)
      .maybeSingle();

    if (pageError) {
      console.error('[events/workshop-register] event_pages lookup:', pageError);
      return fail(res, 'Could not load this event. Please try again later.', 503);
    }
    if (!eventPage) return fail(res, 'Event not found.', 404);

    const cms = eventPage.content?.cms_data || {};
    const sessionJoinUrl = String(cms.sessionJoinUrl || '').trim();
    if (!sessionJoinUrl) {
      return fail(
        res,
        'Registration is not available for this event yet (session link missing). Please contact support or try again later.',
        503
      );
    }

    const eventTitle =
      String(cms?.sessionBanner?.title || '').trim() ||
      String(cms?.hero?.title || '').trim() ||
      eventSlug.replace(/-/g, ' ');

    const registrantWhatsApp = normalizePhoneNumber(`${countryCode}${phone}`) || null;

    const insertPayload = {
      event_slug: eventSlug,
      name: fullName,
      email,
      phone,
      status: 'active',
      metadata: {
        event_title: eventTitle,
        country_code: countryCode,
        whatsapp_e164: registrantWhatsApp,
        session_join_url: sessionJoinUrl,
      },
    };

    let { data: registration, error: dbError } = await supabaseAdmin.from('event_registrations').insert(insertPayload).select('id').single();

    if (dbError) {
      const code = dbError.code || '';
      const msg = dbError.message || '';
      if (code === '23505' || msg.includes('duplicate') || msg.includes('unique')) {
        return fail(res, 'This email is already registered for this event.', 409);
      }
      if (msg.includes('does not exist') || msg.includes('schema cache')) {
        return fail(res, 'Registration is temporarily unavailable. Please try again later or contact support.', 503);
      }
      console.error('[events/workshop-register] insert error:', dbError);
      return fail(res, 'Could not save your registration. Please try again.', 500);
    }

    // Respond immediately after DB success so UI can show instant success popup.
    ok(res, null, "Thank you — we've received your registration.");

    // Also a lead for Operations, tagged with the event (utils/leads.js).
    require('../utils/leads').upsertSourceLead({
      source: 'event', sourceRef: registration?.id, sourceDetail: eventTitle,
      name: fullName, phone: registrantWhatsApp || phone, email,
    });

    // Send notifications in background; failures here never affect registration result.
    setImmediate(async () => {
      try {
        const recipients = new Set([WORKSHOP_NOTIFY_ALSO_E164]);
        const envNotify = String(
          env.WORKSHOP_REGISTRATION_NOTIFY_PHONE || env.OPERATIONS_WHATSAPP_NUMBER || ''
        ).trim();
        if (envNotify) recipients.add(envNotify.startsWith('+') ? envNotify : `+${envNotify}`);

        const internalMsg = [
          'New workshop registration',
          '',
          `Event: ${eventTitle}`,
          `Name: ${fullName}`,
          `Email: ${email}`,
          registrantWhatsApp ? `WhatsApp: ${registrantWhatsApp}` : null,
          `Submitted (UTC): ${new Date().toISOString()}`,
        ]
          .filter(Boolean)
          .join('\n');

        // Workshop registration WhatsApp notifications enabled for training programs/events
        if (registrantWhatsApp) {
          try {
            await whatsappTemplateService.sendBookingConfirmationTemplate(registrantWhatsApp, {
              clientName: fullName,
              date: eventTitle,
              time: 'TBA',
              meetLink: sessionJoinUrl || 'TBA',
            });
          } catch (waErr) {
            console.warn('[events/workshop-register] WhatsApp notification failed:', waErr?.message || waErr);
          }
        }

        try {
          await emailService.sendEventRegistrationConfirmation({
            to: email,
            fullName,
            eventTitle,
            sessionJoinUrl,
            registrationId: registration?.id,
          });
        } catch (e) {
          console.warn('[events/workshop-register] confirmation email failed:', e?.message || e);
        }
      } catch (notifyError) {
        console.error('[events/workshop-register] background notify fatal:', notifyError);
      }
    });
    return;
  } catch (e) {
    console.error('[events/workshop-register] fatal:', e);
    return fail(res, 'Something went wrong. Please try again.', 500);
  }
});

// A signed-in user's registration for an event (story 6.4, requirement 6; W4):
// controllers/eventRegistrationController.js. The session cookie (or Bearer) signs the user in;
// middleware/csrf.js checks the Origin of every cookie-carrying write app-wide. Registering and
// cancelling are limited per visitor (utils/clientIp) so a loop cannot resend the messages.
const registrations = require('../controllers/eventRegistrationController');
const { authenticateToken } = require('../middleware/auth');
const REGISTRATION_WRITES_PER_HOUR = 20;
const registrationLimiter = require('express-rate-limit')({
  windowMs: 60 * 60 * 1000, max: REGISTRATION_WRITES_PER_HOUR, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => require('../utils/clientIp').limiterKey(req),
  message: { success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' },
});
router.get('/:slug/registration', authenticateToken, registrations.read);
router.post('/:slug/registration', registrationLimiter, authenticateToken, registrations.register);
router.delete('/:slug/registration', registrationLimiter, authenticateToken, registrations.cancel);

module.exports = router;
