/**
 * POST /api/payment/hold-slot   (signed-in client; 31 Dec 2026 design update)
 *   { psychologistId, scheduledDate, scheduledTime, packageId?, sessionMinutes? }
 *     -> 200 { success: true, data: { slotHeldUntil } }        ISO time, 15 minutes from now
 *     -> 409 { success: false, code: 'SLOT_TAKEN', message, conflict: true }   as create-order
 *     -> 400 a field is missing or wrong, 404 THERAPIST_NOT_BOOKABLE
 *
 * Keeps the time while the client reads Review. No order and no money: the hold has no order id
 * (services/slotLockService.js, holdForReview). One per client: asking again renews or moves it, and
 * create-order or a booking from a package takes its place.
 *
 * The length is the package's; without a package it is `sessionMinutes` (50 when that is not sent).
 */
const { supabaseAdmin } = require('../config/supabase');
const { fail } = require('../utils/envelope');
const { ensureBookableTherapist } = require('../utils/bookableTherapist');
const { checkSlotBookable, sessionMinutes: minutesOfKind, toMinutes, toTimeString } = require('../utils/sessionSlots');
const { bookedType } = require('../utils/sessionMeetDuration');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
/** A length without a package, as the kind that has it: its starts are on that kind's grid. */
const KIND_OF = new Map(['individual', 'couple', 'psychiatry_15', 'psychiatry_30'].map((kind) => [minutesOfKind(kind), kind]));

async function clientIdOf(user) {
  if (user.client_id) return user.client_id;
  const { data, error } = await supabaseAdmin.from('clients').select('id').eq('user_id', user.id).maybeSingle();
  if (error) throw error;
  return data?.id || null;
}

async function holdSlotForReview(req, res) {
  try {
    const { psychologistId, scheduledDate, scheduledTime, packageId, sessionMinutes } = req.body || {};
    const start = typeof scheduledTime === 'string' ? toMinutes(scheduledTime) : null;
    if (!UUID.test(String(psychologistId || '')) || !YMD.test(String(scheduledDate || '')) || start == null) {
      return fail(res, 400, 'Please pick a valid date and time.');
    }

    const clientId = await clientIdOf(req.user);
    if (!clientId) return fail(res, 404, 'Client profile not found. Please complete your profile setup.');
    if (!(await ensureBookableTherapist(res, psychologistId))) return undefined;

    const kindSent = sessionMinutes == null ? null : KIND_OF.get(Number(sessionMinutes));
    if (sessionMinutes != null && !kindSent) return fail(res, 400, 'This session length is not offered.');
    let packageType = kindSent || 'individual';
    // As create-order reads "no package".
    if (packageId && !['individual', 'null', 'undefined'].includes(packageId)) {
      const { data: pkg, error } = UUID.test(String(packageId))
        ? await supabaseAdmin.from('packages').select('package_type').eq('id', packageId).eq('psychologist_id', psychologistId).maybeSingle()
        : { data: null };
      if (error) throw error;
      if (!pkg) return fail(res, 400, 'Invalid package selected');
      // An older couple's package says only `package`: then the length that was sent tells.
      packageType = bookedType({ packageType: pkg.package_type, sessionType: kindSent === 'couple' ? 'couple' : '' });
    }

    const time = toTimeString(start);
    const free = await checkSlotBookable({ psychologistId, date: scheduledDate, time, packageType, ignoreClientId: clientId });
    if (!free.ok) return fail(res, 409, free.message, { code: free.code, conflict: true });

    const held = await require('../services/slotLockService').holdForReview({ psychologistId, clientId, scheduledDate, scheduledTime: time, packageType });
    if (!held.success) return fail(res, 409, held.error, { code: 'SLOT_TAKEN', conflict: true });
    return res.json({ success: true, data: { slotHeldUntil: new Date(held.data.slot_expires_at).toISOString() } });
  } catch (error) {
    console.error('hold-slot:', error.code || error.message);
    return fail(res, 500, 'We could not hold this time just now. Please try again.');
  }
}

module.exports = { holdSlotForReview };
