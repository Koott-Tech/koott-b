/**
 * How long a session is: the one table of lengths (story 5.8). Free times, clashes, calendars,
 * emails and receipts all read it; __tests__/sessionLengths.test.js refuses a second one.
 */
const FREE_ASSESSMENT_MINUTES = 20;

/**
 * Minutes from `packages.package_type`. Child specialist `cs_*` types follow the product sheet;
 * default remains 50 (therapy slots).
 */
function getMeetEventDurationMinutes(packageType) {
  if (!packageType || typeof packageType !== 'string') return 50;

  const pt = packageType.trim().toLowerCase();

  // Psychiatry consults: psychiatry_15 / psychiatry_15_package_N = 15 min, psychiatry_30 = 30 min.
  const psychiatry = /^psychiatry_(15|30)(?:_package_\d+)?$/.exec(pt);
  if (psychiatry) return Number(psychiatry[1]);

  // Couple sessions run 1 h 20 min (individual stays at the default 50).
  if (pt.startsWith('couple')) return 80;

  if (pt.startsWith('cs_init_')) {
    if (pt.endsWith('_parent')) return 60;
    if (pt.endsWith('_child')) return 90;
    if (pt.endsWith('_family')) return 120;
  }

  if (pt.startsWith('cs_fu_')) {
    const m = /^cs_fu_[^_]+_(parent|child|family)$/.exec(pt);
    if (m) {
      if (m[1] === 'parent' || m[1] === 'child') return 60;
      if (m[1] === 'family') return 90;
    }
  }

  return 50;
}

const COUPLE_WORDS = /couple|cpl|marital|relationship/i;

/**
 * The kind a session was booked as, as a package_type. A psychiatry or child specialist's package
 * says it; otherwise it is a couple's when either the package or the session says so: an older
 * couple package is typed `package` or `grouped`, and one bought online has session_type
 * "Individual Session".
 */
function bookedType({ packageType, sessionType } = {}) {
  const type = String(packageType || '').trim().toLowerCase();
  if (/^(psychiatry_|cs_|couple)/.test(type)) return type;
  if (COUPLE_WORDS.test(String(sessionType || ''))) return 'couple';
  return type || 'individual';
}

/** The length one session was booked with: what staff typed for it (sessions.duration_minutes), else by its kind. */
function bookedMinutes({ packageType, sessionType, durationMinutes } = {}) {
  const typed = Number(durationMinutes);
  if (Number.isFinite(typed) && typed > 0) return Math.round(typed);
  if (sessionType === 'free_assessment') return FREE_ASSESSMENT_MINUTES;
  return getMeetEventDurationMinutes(bookedType({ packageType, sessionType }));
}

/**
 * The kind the next session of a package gets: a couple's when its sessions are (an older couple
 * package is typed `package`, `package_3` or `grouped`), else its package's.
 * @param {object[]} sessions  the purchase's own sessions (services/packageService.sessionsOf)
 */
function nextSessionType(packageType, sessions = []) {
  const couple = (sessions || []).some((s) => COUPLE_WORDS.test(String(s?.session_type || '')));
  return bookedType({ packageType, sessionType: couple ? 'couple' : null });
}

/** How long the next session of a package is: typed by staff, else by its kind. Everything that shows, offers or books it asks here. */
const nextSessionMinutes = (packageType, sessions, durationMinutes = null) => bookedMinutes({ packageType: nextSessionType(packageType, sessions), durationMinutes });

/** Human-readable length for receipts / UI (matches frontend booking copy). */
function formatDurationHuman(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return null;
  if (m === 90) return '1.5 hrs';
  if (m % 60 === 0) {
    const h = m / 60;
    if (h === 1) return '1 hr';
    if (h === Math.floor(h)) return `${h} hrs`;
    return `${h} hrs`;
  }
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (rem === 0) return h === 1 ? '1 hr' : `${h} hrs`;
    return `${h} hr ${rem} min`;
  }
  return `${m} min`;
}

/**
 * Pick minutes for emails/WhatsApp/.ics when optional fields are present.
 * Precedence: explicit durationMinutes → parsed sessionDuration string → packageInfo.packageType → default 50.
 */
function resolveSessionDurationMinutes(payload = {}) {
  const { durationMinutes, sessionDuration, packageInfo } = payload;
  if (typeof durationMinutes === 'number' && Number.isFinite(durationMinutes) && durationMinutes > 0) {
    return Math.round(durationMinutes);
  }
  if (typeof sessionDuration === 'string') {
    const m = sessionDuration.match(/(\d+)/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  if (packageInfo?.packageType && typeof packageInfo.packageType === 'string') {
    return getMeetEventDurationMinutes(packageInfo.packageType);
  }
  return 50;
}

module.exports = { bookedMinutes, bookedType, nextSessionType, nextSessionMinutes, getMeetEventDurationMinutes, resolveSessionDurationMinutes, formatDurationHuman };
