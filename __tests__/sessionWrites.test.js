/**
 * Story 5.8, fix round: a session's status, therapist and time are changed, and a session is
 * deleted, only through utils/bookingGuard.js (the database's own functions, 0063). This reads the
 * source: a new write past the guard fails here. The writes left are named, with the reason.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
  if (e.isDirectory()) return files(path.join(dir, e.name));
  return e.name.endsWith('.js') ? [path.join(dir, e.name)] : [];
});
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/** The text of a call's argument, from its opening bracket to the closing one. */
const argument = (src, from) => {
  let depth = 0;
  for (let i = from; i < src.length; i += 1) {
    if ('([{'.includes(src[i])) depth += 1;
    if (')]}'.includes(src[i])) { depth -= 1; if (!depth) return src.slice(from + 1, i); }
  }
  return src.slice(from);
};
const GUARDED = /\b(status|psychologist_id|scheduled_date|scheduled_time)\s*[:,}]/;
/** Every update or delete of sessions and assessment sessions: { table, what, patch }. */
const writesIn = (src) => [...src.matchAll(/\.from\(\s*['"](sessions|assessment_sessions)['"]\s*\)\s*\.(update|delete)\(/g)]
  .map((m) => ({ table: m[1], what: m[2], patch: argument(src, m.index + m[0].length - 1).replace(/\s+/g, ' ').trim() }))
  .filter((w) => w.what === 'delete' || GUARDED.test(w.patch) || /^\w+$/.test(w.patch) || (/\.\.\.(?!\(\w+\.meet)/.test(w.patch) && !/google_/.test(w.patch)));

it('sees a write past the guard', () => {
  expect(writesIn("supabase.from('sessions')\n .update({ status: 'booked' }).eq('id', id)")).toHaveLength(1);
  expect(writesIn("supabase.from('sessions').update(patch)")).toHaveLength(1);
  expect(writesIn("supabase.from('sessions').delete().eq('id', id)")).toHaveLength(1);
  expect(writesIn("supabase.from('sessions').update({ google_meet_link: x, updated_at: y })")).toHaveLength(0);
});

/** file: [what is written, why that is right] */
const NAMED = {
  'controllers/adminController.js': [
    ['sessions update fields', 'when emails and WhatsApp messages went out'],
    ['sessions delete', 'a client is deleted with everything of theirs; refused while a refund is open'],
    ['assessment_sessions delete', 'the same'],
    ['sessions update retryData', 'the meeting’s link after a guarded move, and only while the session is still so'],
  ],
  'controllers/assessmentBookingController.js': [
    ["assessment_sessions update { status: 'booked', payment_id,", 'paid: its time was claimed when it was reserved'],
    ["assessment_sessions update { status: 'reschedule_requested'", 'a wish to move; it keeps its time'],
    ['assessment_sessions delete', 'assessments have no refund requests or places'],
  ],
  'controllers/clientController.js': [
    ['sessions update { ...updateData, rating: ratingNum }', 'a client’s rating and words'],
    ['sessions update updateData', 'the same on an older database'], ['sessions update updateData', 'the same'],
  ],
  'controllers/financeController.js': [['sessions update { ...(inPackage || (sessionAmount', 'the price and commission finance type']],
  'controllers/paymentController.js': [["assessment_sessions update { status: 'booked', payment_id: pa", 'paid in cash: its time was claimed when it was reserved']],
  'controllers/psychologistController.js': [
    ['assessment_sessions update updateData', 'an assessment is completed'], ['assessment_sessions delete', 'assessments have no refund requests or places'],
  ],
  'controllers/razorpayWebhookController.js': Array(2).fill(["sessions update { status: 'refunded'", 'the whole payment was refunded in Razorpay’s dashboard']),
  'controllers/sessionController.js': [['sessions update updates', 'the meeting’s link after a guarded transfer, and only while the session is still so']],
  'controllers/superadminController.js': [['sessions delete', 'a client is deleted with everything of theirs; refused while a refund is open'], ['assessment_sessions delete', 'the same']],
  'services/assessmentSessionService.js': [
    ['assessment_sessions update payload', 'the meeting’s link'],
    ["assessment_sessions update { status: 'booked', payment_id: pa", 'paid online: its time was claimed when it was reserved, and only while it is still reserved'],
  ],
  'services/packageService.js': [['sessions update patch', 'the purchase a new session belongs to']],
  'services/sessionCreationService.js': [['sessions update fields', 'when emails and WhatsApp messages went out']],
  'utils/bookingGuard.js': [['sessions update kept', 'private notes marked as private, and nothing else, before a write that does not go through the guard']],
  'services/staffBookingWork.js': [
    ['sessions update fields', 'the new session’s event and Meet link, and only while it is still as booked'],
    ['sessions update fields', 'when emails and WhatsApp messages went out'],
  ],
  'utils/pastStart.js': [['sessions update fields', 'no reminder and no event for a past start, and only while the session is still so']],
};

it('only the named places write past it', () => {
  const found = {};
  ['controllers', 'services', 'utils', 'jobs', 'routes'].flatMap(files).forEach((f) => {
    const hits = writesIn(strip(fs.readFileSync(path.join(ROOT, f), 'utf8'))).map((w) => `${w.table} ${w.what}${w.patch ? ` ${w.patch.slice(0, 60)}` : ''}`);
    if (hits.length) found[f] = hits;
  });
  expect(Object.fromEntries(Object.entries(found).map(([f, hits]) => [f, hits.map((hit, i) => (hit.startsWith(NAMED[f]?.[i]?.[0]) ? NAMED[f][i][0] : hit))])))
    .toEqual(Object.fromEntries(Object.entries(NAMED).map(([f, list]) => [f, list.map(([what]) => what)])));
});
