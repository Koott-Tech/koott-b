/**
 * Single source of truth for doctor_wallet (per-session doctor commission) calculation.
 *
 * Package rule: total package commission is split EQUALLY across all sessions.
 *   e.g. package of 3 with total doctor commission ₹600 → ₹200 per session.
 *   Sessions #2, #3 have price=0 but still earn their share when completed.
 *
 * Priority order:
 *   1. commission_history row (most authoritative — already settled)
 *   2. therapist_commission field (manually overridden by admin)
 *   3. doctor_commissions rates (auto-calculated)
 *
 * Couple: the session type says so, or the row was marked by markCoupleSessions() below (an old
 * Wix package typed only `package`, or a plan that is a couple plan). Finance screens load their
 * rows through services/financeMoney.js, which marks them.
 */
const { fetchAll, fetchAllByIds } = require('./fetchAll');
const { schemaReady } = require('./schemaReady');

/** Marks a commission_history row as hand-edited in the finance UI: its amounts are kept. */
const MANUAL_COMMISSION_EDIT_TAG = 'MANUAL_COMMISSION_EDIT';
const isManualCommission = (ch) => String(ch?.notes || '').includes(MANUAL_COMMISSION_EDIT_TAG);
const isPaidCommission = (ch) => String(ch?.payment_status || '').toLowerCase() === 'paid';

// The mark is a symbol, so it stays on copies of the row ({ ...row }) and never reaches a reply,
// a stored row or a log.
const COUPLE = Symbol('couple');
const saysCouple = (text) => /couple|cpl/i.test(String(text || ''));
// False on the mark: booked on the site while the couple's rate was off, so it pays as one person's (utils/coupleRate.js).
const isCoupleSession = (s) => !!s && (s[COUPLE] ?? saysCouple(s.session_type));

/**
 * What the system's own ledger row of ₹0 and ₹0 says about a session without a price: nothing.
 * They were written for package follow-ups before their share was worked out, and are for a
 * session without a price, so the share comes from the rates. A row that is settled or was edited
 * by hand counts as it stands.
 */
const isEmptyRow = (s, ch) => !!ch && !isPaidCommission(ch) && !isManualCommission(ch)
  && !(parseFloat(ch.session_amount) > 0) && !parseFloat(ch.commission_amount) && !(parseFloat(s.price) > 0);

/**
 * The session amount a ledger row says, or null when it says none. ₹0 is an amount: typed by hand
 * or paid out, it counts. Only the system's own unpaid rows have a 0 for "not known": they were
 * written for sessions whose amount nobody had worked out.
 */
function storedAmount(ch) {
  const amount = parseFloat(ch?.session_amount);
  if (!Number.isFinite(amount) || (amount === 0 && !isPaidCommission(ch) && !isManualCommission(ch))) return null;
  return amount;
}

/**
 * The sheet's rate for a couple's single session that is not the first, or null when it does not
 * apply: a first one, or no such rate (missing, null, empty). A typed 0 is a rate: the therapist gets
 * nothing. A session booked in the old system never pays it (opts.fromOldSystem): nobody was told so
 * then, and what is worked out on every read must stay what it was. Couple packages ask without opts.
 */
const coupleFollowupOf = (dc, opts) => {
  if (opts?.isFirstSession !== false || opts.fromOldSystem) return null;
  const rate = parseFloat(dc.doctor_commission_packages?.couple_followup);
  return rate >= 0 ? rate : null;
};

/**
 * What the sheet says for a couple's session, or null when it says nothing. Without a follow-up rate
 * every couple's session pays the couple rate: so a therapist whose field is empty has one flat rate.
 */
const coupleRateOf = (dc, opts) => {
  const sheet = dc.doctor_commission_packages && typeof dc.doctor_commission_packages === 'object' ? dc.doctor_commission_packages : {};
  return coupleFollowupOf(dc, opts) ?? sheet.couple_session ?? sheet.cpl_session ?? dc.doctor_commission_individual ?? null;
};

/** Where a rate sheet has the therapist's total for a whole package, in the order they count. */
function packageKeys(isCouple, count) {
  const fallbackPackageType = `package_${count}`;
  const packageType = isCouple ? `couple_${fallbackPackageType}` : fallbackPackageType;
  const keys = (what) => [`${packageType}_${what}`, `${fallbackPackageType}_${what}`, `doctor_commission_${what}_package`];
  return { packageType, fallbackPackageType, firstKeys: keys('first_session'), followupKeys: keys('followup') };
}
const totalOf = (dc, keys) => {
  const sheet = dc.doctor_commission_packages && typeof dc.doctor_commission_packages === 'object' ? dc.doctor_commission_packages : {};
  return keys.reduce((value, key) => (value != null ? value : Object.prototype.hasOwnProperty.call(sheet, key) ? sheet[key] : dc[key]), null);
};

/**
 * @param {object} session  - The session row (must include session_type, price,
 *                            package_id, session_count, package_session_number,
 *                            therapist_commission, id)
 * @param {object|null} dc  - The doctor_commissions row for this psychologist
 * @param {object|null} ch  - The commission_history row for this session (or null)
 * @param {object}      [opts]              - Optional hints
 * @param {boolean}     [opts.isFirstSession] - true → first-session rate,
 *                                              false → follow-up rate,
 *                                              undefined → legacy fallback
 * @param {boolean}     [opts.fromOldSystem] - booked before this system opened (utils/oldSystem)
 * @param {boolean}     [opts.writtenWithoutRate] - `ch` was written while no rate was entered (financeMoney)
 * @param {boolean}     [opts.writtenByKoott] - `ch` was written while only Koott's part of the package was entered
 * @param {function}    [opts.ofPurchase]    - Koott's part of a whole package → { amount, taken }: what this one of
 *                                             its sessions leaves the therapist (financeMoney, which knows the others),
 *                                             or { unknown } when nobody knows what was paid for the package
 * @returns {{ amount: number, noRate: boolean, waits: boolean, byKoott: boolean, noPrice: boolean }}
 *   amount   doctor_wallet in rupees (≥ 0)
 *   noRate   it is ₹0 only because the rate sheet has no rate for this session. False for a rate
 *            that is 0, an amount set by hand, a settled row and a single session without a price
 *   waits    neither the therapist's rate nor Koott's part is entered for what this session needs: ₹0,
 *            and its payout waits (story 5.8). Before, the therapist got the whole price. A 0 typed for
 *            Koott's part is entered. A therapist's rate of 0 alone is not: it never paid ₹0, but the price
 *   noPrice  it waits for the other reason: only Koott's part is entered, and what was paid for the package is not known
 *   byKoott  a package of which only Koott's part is entered. That part is for the whole package, and the
 *            rest of what was paid for it is shared evenly by its sessions, also by the later ones at ₹0
 */
function sessionShare(session, dc, ch, opts) {
  const share = (amount, noRate = false) => ({ amount, noRate, waits: false, byKoott: false, noPrice: false });
  const WAITS = { amount: 0, noRate: true, waits: true, byKoott: false, noPrice: false };
  const isDecided = isPaidCommission(ch) || isManualCommission(ch); // never waits
  const s = session || {};
  const totalSessions = Math.max(1, parseInt(s.session_count, 10) || 1);
  const isCouple = isCoupleSession(s);

  // A package is a session of a multi-session purchase. A catalog plan id alone is NOT enough:
  // website individual and couple bookings carry the therapist's 1-session "individual" /
  // "couple" plan in package_id, and treating them as packages fell through to
  // "price − company package commission" (usually ₹0) — crediting the therapist 100% of the price.
  const isPackage = isPackageSessionLike(s);

  // ── 1. commission_history (already settled — most authoritative) ─────────
  // commission_history stores per-session amounts (not totals), so no further
  // splitting by totalSessions is needed here.
  // Without an amount on the row it is the price. Not for a package: its price is what was paid for
  // all of its sessions, so there the share comes from what was typed or from the rates.
  const stored = storedAmount(ch);
  const price = parseFloat(s.price) || 0;
  if (ch && !isEmptyRow(s, ch) && !(stored === null && isPackage && price > 0)) {
    const sessionAmt = stored ?? price;
    const recorded = parseFloat(ch.commission_amount || 0);
    // A row the system wrote for a single session sold below the therapist's rate: they get the
    // price, as below. Settled rows and amounts set by hand count as they stand.
    const companyAmt = sessionAmt > 0 && !isPackage && !isPaidCommission(ch) && !isManualCommission(ch) ? Math.max(0, recorded) : recorded;
    // To the paisa, as recorded: a rounded figure here differed from what was then paid.
    const amount = Math.max(0, Math.round((sessionAmt - companyAmt) * 100) / 100);
    if (isPaidCommission(ch) || isManualCommission(ch)) return share(amount);
    const rates = sessionShare({ ...s, therapist_commission: null }, dc, null, opts);
    // The system's row says what it knew. Written without a rate, it gives one of the two everything (or
    // the therapist an even part of the package's price): that is nobody's decision. It waits like a
    // session without a row, and once a rate is there it is paid by it. A share of Koott below zero came
    // from a rate, so that row stays.
    const undecided = !(parseFloat(s.therapist_commission) > 0) && (amount === 0 || recorded === 0 || (isPackage && Math.round(amount) === Math.round(price / totalSessions)));
    // A row by Koott's part of the package alone gave the first session the most and the later ones ₹0.
    const uneven = (opts?.writtenByKoott || opts?.writtenWithoutRate) && !(parseFloat(s.therapist_commission) > 0) && (rates.byKoott || (opts.writtenByKoott && amount === 0));
    if (uneven || (undecided && (rates.waits || opts?.writtenWithoutRate))) return rates;
    if (amount > 0) return share(amount);
    // The system wrote all of it to Koott: without a rate that day, also when there is one by now.
    return share(amount, rates.noRate || rates.amount > 0);
  }

  // ── 2. therapist_commission (manually set by admin) ──────────────────────
  // This column stores the PER-SESSION amount, not a whole-package total, so it must NOT be
  // divided by session_count. Verified against live data: of 311 package sessions carrying a
  // value, 273 equal (package_total ÷ N) and ZERO equal the package total.
  // Dividing it again underpaid every package session that has no commission_history row —
  // e.g. a ₹1,000/session 9-pack paid ₹1,000/9 = ₹111, and a ₹100 3-pack paid ₹33.
  const tc = parseFloat(s.therapist_commission);
  if (!isNaN(tc) && tc > 0) {
    return share(Math.round(tc));
  }

  // ── 3. doctor_commissions rates ──────────────────────────────────────────
  // A single session without a price needs no rate: it pays nothing with one either.
  if (!dc) return !isDecided && (isPackage || price > 0) ? WAITS : share(0, true);
  const pkgAmts = (dc.commission_amounts && typeof dc.commission_amounts === 'object') ? dc.commission_amounts : {};
  /** The first of these amounts that somebody entered: NaN when none is. An emptied box can be stored as ''. */
  const entered = (...parts) => parts.map(parseFloat).find(Number.isFinite) ?? NaN;

  if (isPackage) {
    // Package configs store the doctor's WHOLE-package amount. Split that total
    // equally across completed package sessions, using the caller's first/follow-up hint.
    const { packageType, fallbackPackageType, firstKeys, followupKeys } = packageKeys(isCouple, totalSessions);
    const isFirst = opts?.isFirstSession;
    const orderedKeys = isFirst === true
      ? [...firstKeys, ...followupKeys]
      : (isFirst === false ? [...followupKeys, ...firstKeys] : [...followupKeys, ...firstKeys]);

    const pickTotal = (keys) => totalOf(dc, keys);

    let totalPackageCommission = parseFloat(pickTotal(orderedKeys) ?? 0);
    const noRate = pickTotal(orderedKeys) == null && !(isCouple && coupleRateOf(dc) != null);

    /**
     * Per-session split.
     *
     * The stored package totals are NOT flat multiples — the rate sheet builds a "first"
     * package as one session at the first-session rate plus the rest at the follow-up rate
     * (Thaniya's 3-pack: 1250 + 1300 + 1300 = 3850). Dividing that total equally gave every
     * session 1283.33: a rate the sheet never specifies, and fractions on screen for a
     * business whose prices are whole rupees.
     *
     * So recover the two per-session rates from the two totals:
     *     follow-up/session = package_N_followup / N
     *     first/session     = package_N_first_session - follow-up/session * (N - 1)
     * then pay session 1 the first rate and sessions 2..N the follow-up rate. The package
     * total still reconciles exactly, and every amount comes out whole.
     *
     * Only the client's FIRST package has a first-rate session; a repeat package is all
     * follow-ups, which is exactly what package_N_followup / N already encodes.
     */
    const followupTotalRaw = parseFloat(pickTotal(followupKeys) ?? NaN);
    const firstTotalRaw = parseFloat(pickTotal(firstKeys) ?? NaN);
    if (
      totalSessions > 1 &&
      Number.isFinite(followupTotalRaw) && followupTotalRaw > 0 &&
      Number.isFinite(firstTotalRaw) && firstTotalRaw > 0
    ) {
      const followupPerSession = followupTotalRaw / totalSessions;
      const firstPerSession = firstTotalRaw - followupPerSession * (totalSessions - 1);
      const positionIsFirst = (parseInt(s.package_session_number, 10) || 1) <= 1;
      // A first-rate session exists only in the client's first package, and only at position 1.
      const useFirstRate = isFirst === true && positionIsFirst;
      const chosen = useFirstRate ? firstPerSession : followupPerSession;
      if (Number.isFinite(chosen) && chosen >= 0) return share(Math.max(0, Math.round(chosen)));
    }

    if ((!totalPackageCommission || totalPackageCommission <= 0) && isCouple) {
      const couplePerSession = parseFloat(coupleRateOf(dc) ?? 0);
      if (Number.isFinite(couplePerSession) && couplePerSession > 0) {
        totalPackageCommission = couplePerSession * totalSessions;
      }
    }

    if (!totalPackageCommission || totalPackageCommission <= 0) {
      const koottsPart = entered(pkgAmts[packageType], pkgAmts[fallbackPackageType], pkgAmts.package, dc.commission_amount_package);
      if (Number.isNaN(koottsPart) && !isDecided) return WAITS; // the follow-ups at ₹0 too
      // One that is settled or typed by hand and lacks its amount stays what it was: an even part of its own price.
      if (isDecided) {
        const own = Math.round((price > 0 ? Math.max(0, price - (koottsPart || 0)) : 0) / totalSessions);
        return share(own, !own && noRate);
      }
      // Alone, without the others of its purchase: its even part of its own price.
      const { amount, taken, unknown } = opts?.ofPurchase?.(koottsPart)
        || { amount: Math.round((Math.max(0, price - koottsPart) * 100) / totalSessions) / 100, taken: false, unknown: !(price > 0) };
      if (unknown) return { ...WAITS, byKoott: true, noPrice: true };
      return { ...share(amount, !amount && noRate && !taken), byKoott: true };
    }
    const amount = Math.max(0, Math.round(totalPackageCommission / totalSessions));
    return share(amount, !amount && noRate);
  }

  // A single session sold below the therapist's rate pays its price, so that Koott's share is
  // not below zero (production's rule). A package pays the rate per session whatever its price.
  // A price of ₹0 or none is not a low price (a cancelled session that was put back has ₹0, and
  // nothing in the row tells it from one that was free): it pays what production pays, the rate
  // for a couple and nothing for one person, unless an amount was typed (2 above).

  // Non-package: couple session
  if (isCouple) {
    const coupleRate = parseFloat(coupleRateOf(dc, opts) ?? 0);
    if (coupleRate > 0 || coupleFollowupOf(dc, opts) !== null) return share(price > 0 ? Math.min(coupleRate, price) : coupleRate);
  }

  // Non-package individual: must have positive price
  if (price <= 0) return share(0);

  // When the caller knows whether this is a first or follow-up session, pick
  // the matching rate directly. Otherwise fall back to the legacy chain which
  // prefers first-session (backward-compatible for callers that don't track it).
  const isFirst = opts?.isFirstSession;
  let indRate;
  if (isFirst === true) {
    indRate = parseFloat(dc.doctor_commission_first_session || dc.doctor_commission_followup || 0);
  } else if (isFirst === false) {
    indRate = parseFloat(dc.doctor_commission_followup || dc.doctor_commission_first_session || 0);
  } else {
    // Legacy fallback (isFirstSession not provided)
    indRate = parseFloat(dc.doctor_commission_first_session || dc.doctor_commission_followup || 0);
  }
  if (indRate > 0) return share(Math.min(indRate, price));

  // Fallback: session price − individual company commission
  const companyInd = entered(pkgAmts.individual, dc.commission_amount_individual);
  if (Number.isNaN(companyInd) && !isDecided) return WAITS;
  const amount = Math.max(0, price - (companyInd || 0));
  const noRate = (dc.doctor_commission_first_session ?? dc.doctor_commission_followup ?? (isCouple ? coupleRateOf(dc) : null)) == null;
  return share(amount, !amount && noRate);
}

/**
 * What a payout pays the therapist for all sessions of a package together, a client's first or a later
 * one: for the pages that show the rates. The price stands on its first session, as it is booked. Where
 * the sheet's total differs only because each session pays whole rupees, it is that total. A plan of one
 * session (a couple's, a consultation) is no package, and pays what a single session of it pays. Null when nothing
 * is entered for it: its payouts wait.
 */
function packagePays(dc, { package_type, session_count, price }, isFirstSession) {
  if (!dc) return null;
  const isCouple = saysCouple(package_type);
  const isSingle = session_count === 1 && !/package|grouped/i.test(package_type);
  if (isSingle) {
    const { amount, waits } = sessionShare({ session_type: isCouple ? 'Couple Session' : 'Individual Session', price }, dc, null, { isFirstSession });
    return waits ? null : amount;
  }
  let sum = 0;
  for (let n = 1; n <= session_count; n += 1) {
    const one = sessionShare({ session_type: isCouple ? 'Couple Package' : 'Package Session', session_count, package_session_number: n, price: n === 1 ? price : 0 }, dc, null, { isFirstSession, ofPurchase: (koott) => ({ amount: Math.max(0, price - koott) }) });
    if (one.waits) return null;
    if (one.byKoott) return one.amount; // the whole package's
    sum += one.amount;
  }
  const { firstKeys, followupKeys } = packageKeys(isCouple, session_count);
  const total = parseFloat(totalOf(dc, isFirstSession ? [...firstKeys, ...followupKeys] : [...followupKeys, ...firstKeys]));
  return Math.abs(sum - total) < session_count ? total : sum;
}

/** The therapist's share alone, in rupees (≥ 0). */
const computeSessionDoctorWallet = (session, dc, ch, opts) => sessionShare(session, dc, ch, opts).amount;

/* ------------------------------------------------------------------------------------
 * First-session rate: who gets it (one rule for every finance screen and for payouts)
 *
 *   · A client's FIRST session is their earliest session at Koott (any therapist, any
 *     date) that wasn't cancelled — read from their whole history, never from the date
 *     range or therapist a screen happens to have loaded (a range-filtered list made a
 *     long-standing client's first session "of the month" look like their first ever).
 *   · Clients imported from past contact lists (created before PRE_EXISTING_CLIENT_CUTOFF)
 *     are past clients: none of their sessions is a first session.
 *   · For packages, the first package is the PURCHASE that contains that first session
 *     (sessions.package_group_id = client_packages.id). It used to be the catalog plan id,
 *     which is shared by every client of the therapist — so once any client started on a
 *     therapist's 3-pack, every client's 3-pack (and every repeat 3-pack) got the first rate.
 *     computeSessionDoctorWallet then applies the first rate to position 1 only.
 * ---------------------------------------------------------------------------------- */

const PRE_EXISTING_CLIENT_CUTOFF = '2025-06-01';
const HISTORY_STATUSES = ['booked', 'pending', 'completed', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow', 'refunded'];

/** client_ids imported from past contact lists (they never get the first-session rate). */
async function getPreExistingClientIds(supabaseAdmin, clientIds) {
  const result = new Set();
  const rows = await fetchAllByIds(clientIds, (part) => supabaseAdmin
    .from('clients')
    .select('id, created_at')
    .in('id', part)
    .lt('created_at', PRE_EXISTING_CLIENT_CUTOFF)
    .order('id'));
  rows.forEach((c) => result.add(c.id));
  return result;
}

/** Which purchase a package session belongs to (the plan, per client, for ungrouped legacy rows). */
function purchaseKeyOf(s) {
  if (!s) return null;
  if (s.package_group_id) return `g:${s.package_group_id}`;
  if (s.package_id && s.client_id) return `p:${s.client_id}|${s.package_id}`;
  return null;
}

function isPackageSessionLike(s) {
  if (!s) return false;
  const type = String(s.session_type || '').toLowerCase();
  if ((parseInt(s.session_count, 10) || 1) > 1 || type.includes('package')) return true;
  // Old rows with no session type: a plan id still marks a package (previous behaviour).
  const hasPlan = !!(s.package_id && s.package_id !== 'null' && s.package_id !== 'undefined');
  return hasPlan && !type;
}

/**
 * Not dropped by an empty session type, as .neq() alone would. Filter the rows again after.
 */
const NOT_ASSESSMENT = 'session_type.is.null,session_type.neq.free_assessment';

/**
 * Mark the couple sessions among these rows (isCoupleSession then says yes for them):
 *
 *   · an old Wix booking whose data says couple. Only the three short texts that say what was
 *     booked are read from sessions.wix_payload, never the value itself: it holds personal data
 *     and is large. A database without that column has no such bookings.
 *   · every other session of the same purchase, so a follow-up booked in the new system is a
 *     couple session too.
 *
 * Nothing is written: the stored session type stays as it is. Throws when the read fails.
 * Rows need id, client_id and, for packages, package_group_id or package_id.
 */
const WIX_TYPE_TEXTS = ['bookingType', 'booking_type', 'session_type'];
const WIX_COUPLE_COLUMNS = `id, client_id, session_type, session_count, package_id, package_group_id, ${WIX_TYPE_TEXTS.map((k, i) => `wix_type_${i}:wix_payload->>${k}`).join(', ')}`;
const WIX_COUPLE_FILTER = WIX_TYPE_TEXTS.flatMap((k) => ['couple', 'cpl'].map((w) => `wix_payload->>${k}.ilike.*${w}*`)).join(',');

async function markCoupleSessions(supabaseAdmin, sessions) {
  const rows = (sessions || []).filter((s) => s && s.id);
  if (!rows.length || !(await schemaReady('sessions', 'wix_payload->>bookingType', { strict: true }))) return sessions;
  const base = () => supabaseAdmin.from('sessions').select(WIX_COUPLE_COLUMNS).or(WIX_COUPLE_FILTER).order('id');
  const clientIds = [...new Set(rows.map((s) => s.client_id).filter(Boolean))];
  const found = clientIds.length > 100
    ? await fetchAll(base)
    : [
      ...await fetchAllByIds(clientIds, (part) => base().in('client_id', part)),
      ...await fetchAllByIds(rows.filter((s) => !s.client_id).map((s) => s.id), (part) => base().in('id', part)),
    ];
  const marked = found.filter((r) => WIX_TYPE_TEXTS.some((_, i) => saysCouple(r[`wix_type_${i}`])));
  const ids = new Set(marked.map((r) => r.id));
  const purchases = new Set(marked.filter(isPackageSessionLike).map(purchaseKeyOf).filter(Boolean));
  rows.forEach((s) => {
    const key = isPackageSessionLike(s) ? purchaseKeyOf(s) : null;
    if (ids.has(s.id) || (key && purchases.has(key))) s[COUPLE] = true;
  });
  return sessions;
}

/**
 * For the given sessions, load their clients' full history and work out first sessions.
 * Returns { firstSessionIds, firstPurchaseKeys, isFirstSession(session) } where
 * isFirstSession is the hint to pass to computeSessionDoctorWallet({ isFirstSession }).
 */
async function resolveFirstSessionFlags(supabaseAdmin, sessions) {
  const clientIds = Array.from(new Set((sessions || []).map((s) => s && s.client_id).filter(Boolean)));
  const firstSessionIds = new Set();
  const firstPurchaseKeys = new Set();
  if (clientIds.length) {
    // The imported-client check runs alongside the history: it is only ever asked about these
    // clients, so checking all of them gives the same answers. Either one failing fails this.
    const [history, preExisting] = await Promise.all([
      fetchAllByIds(clientIds, (part) => supabaseAdmin
        .from('sessions')
        .select('id, client_id, created_at, scheduled_date, status, session_type, package_id, package_group_id, session_count')
        .in('client_id', part)
        .in('status', HISTORY_STATUSES)
        .or(NOT_ASSESSMENT)
        .order('id')),
      getPreExistingClientIds(supabaseAdmin, clientIds),
    ]);
    const given = new Map(sessions.filter(Boolean).map((s) => [s.id, s]));
    const byClient = {};
    history.forEach((s) => { (byClient[s.client_id] = byClient[s.client_id] || []).push(s); });
    Object.entries(byClient).forEach(([clientId, list]) => {
      if (preExisting.has(clientId)) return;
      const first = list.sort((a, b) =>
        String(a.created_at || a.scheduled_date || '').localeCompare(String(b.created_at || b.scheduled_date || ''))
        || String(a.id).localeCompare(String(b.id)))[0];
      if (!first) return;
      firstSessionIds.add(first.id);
      // As the caller has it: one that lacked its number and count in the table has them there (financeMoney.js).
      if (isPackageSessionLike(given.get(first.id) || first)) {
        const key = purchaseKeyOf(first);
        if (key) firstPurchaseKeys.add(key);
      }
    });
  }
  const isFirstSession = (s) => {
    if (!s) return false;
    if (isPackageSessionLike(s)) {
      const key = purchaseKeyOf(s);
      return key ? firstPurchaseKeys.has(key) : firstSessionIds.has(s.id);
    }
    return firstSessionIds.has(s.id);
  };
  return { firstSessionIds, firstPurchaseKeys, isFirstSession };
}

module.exports = {
  computeSessionDoctorWallet,
  coupleRateOf,
  coupleFollowupOf,
  sessionShare,
  packagePays,
  NOT_ASSESSMENT,
  isCoupleSession,
  saysCouple,
  markCoupleSessions,
  COUPLE,
  MANUAL_COMMISSION_EDIT_TAG,
  isManualCommission,
  isPaidCommission,
  isEmptyRow,
  storedAmount,
  resolveFirstSessionFlags,
  getPreExistingClientIds,
  purchaseKeyOf,
  isPackageSessionLike,
  PRE_EXISTING_CLIENT_CUTOFF,
};
