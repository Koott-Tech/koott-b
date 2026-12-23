/**
 * Who is shown on koott.in (story 2.4, migration 0068): psychologists.shown_on_site, true for the
 * people who have a page there. Every answer that needs no sign-in goes by it, and by nothing
 * else. `is_active` decides something else: who may sign in and be booked.
 *
 * A hidden therapist is answered as one who does not exist: the same 404 as an unknown id. Three
 * may still look: staff and therapists; and a client who has a session with this therapist or a
 * paid package of theirs, so they can use what they paid for:
 *
 *   GET /api/clients/therapists/:key   signed-in client. `key` is the therapist's id, stored slug
 *                                      or name slug (first-last), and only the client's own
 *                                      therapists are looked at:
 *     200 { success, data: { psychologist: { ...as GET /api/public/psychologists/by-slug,
 *           shown_on_site, bookable, can_use_paid } } }
 *         bookable       a new session can be paid for here (shown, and may be booked)
 *         can_use_paid   sessions already paid for can be booked or moved
 *     404 anyone else's therapist, or nobody: the same answer
 *
 * hiddenAsUnknown(param) guards the addresses that take a therapist's id, without a sign-in or for
 * any signed-in client; hiddenAsUnknown(name, 'query') the ones with the id after the question mark.
 * What a hidden therapist's client or staff get there is never kept by a cache.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { isStaff } = require('./staffRoles');
const { fail } = require('./envelope');

const assessmentEmail = () => (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
/** The account that holds free assessments: never in a list, but its times are booked publicly. */
const isAssessmentAccount = (row) => String(row?.email || '').toLowerCase() === assessmentEmail();
const isShown = (row) => row?.shown_on_site === true;

const notFound = (res) => res.status(404).json({ success: false, error: 'Psychologist not found' });
const OVER = new Set(['cancelled', 'canceled', 'refunded']);

/** Ids of the therapists this signed-in client has a session with or a paid package of. */
async function therapistsOfClient(userId) {
  const ask = async (query) => { const { data, error } = await query; if (error) throw error; return data || []; };
  const clients = (await ask(supabaseAdmin.from('clients').select('id').eq('user_id', userId))).map((c) => c.id);
  if (!clients.length) return [];
  const [sessions, bought] = await Promise.all([
    ask(supabaseAdmin.from('sessions').select('psychologist_id').in('client_id', clients)),
    ask(supabaseAdmin.from('client_packages').select('psychologist_id, package_id, status').in('client_id', clients)),
  ]);
  const paid = bought.filter((b) => !OVER.has(String(b.status || '').toLowerCase()));
  // A package copied from the old system names its therapist only through the package.
  const packageIds = [...new Set(paid.filter((b) => !b.psychologist_id && b.package_id).map((b) => b.package_id))];
  const packages = packageIds.length ? await ask(supabaseAdmin.from('packages').select('psychologist_id').in('id', packageIds)) : [];
  return [...new Set([...sessions, ...paid, ...packages].map((r) => r.psychologist_id).filter(Boolean))];
}

async function mayLook(req, psychologistId) {
  const claims = await require('./sessionCookie').signedInClaims(req);
  if (!claims) return false;
  if (isStaff(claims)) return true;
  return (await therapistsOfClient(claims.userId)).includes(psychologistId);
}

/** Middleware for an address with a therapist's id in `param`: of the path, or of the query. */
const hiddenAsUnknown = (param, where = 'params') => async (req, res, next) => {
  try {
    const asked = req[where][param];
    if (!asked) return next(); // the address itself says what is missing
    if (typeof asked !== 'string') return fail(res, 400, 'Ask for one therapist.', 'INVALID_QUERY');
    const { data, error } = await supabaseAdmin.from('psychologists')
      .select('id, email, shown_on_site').eq('id', asked).maybeSingle();
    if (error && error.code !== '22P02') throw error; // 22P02: not an id at all
    if (!data) return notFound(res);
    if (isShown(data) || isAssessmentAccount(data)) return next();
    if (!(await mayLook(req, data.id))) return notFound(res);
    const { writeHead } = res;
    res.writeHead = function privately(...args) {
      this.setHeader('Cache-Control', 'private, no-store');
      return writeHead.apply(this, args);
    };
    return next();
  } catch (err) {
    return next(err);
  }
};

module.exports = { isShown, isAssessmentAccount, assessmentEmail, therapistsOfClient, hiddenAsUnknown, notFound };
