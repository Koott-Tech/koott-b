const { supabaseAdmin } = require('../config/supabase');
const { withPlaces, freeNumber, PLACE_COLUMNS } = require('../utils/packageRefunds');
const { purchaseValidity } = require('../utils/packageValidity');
const { asOrdered, sessionsSold } = require('../utils/orderedPlan');
const { nextSessionMinutes } = require('../utils/sessionMeetDuration');

/**
 * Derive the number of sessions that belong to a package.
 * Attempts the following (in order):
 * 1. Numeric session_count/total_sessions present on the record
 * 2. Parse the first integer from the package_type (e.g. "package_3")
 * 3. Fallback value (defaults to 1)
 *
 * @param {Object} pkg - Package-like payload (can be packages row or client_packages row with nested package)
 * @param {number} fallback - Fallback value when no valid number is found
 * @returns {number}
 */
const deriveSessionCount = (pkg = {}, fallback = 1) => {
  if (!pkg) return fallback;

  const directValue = pkg.session_count ?? pkg.total_sessions ?? pkg?.package?.session_count ?? pkg?.package?.total_sessions;
  const numericValue = Number(directValue);
  if (Number.isFinite(numericValue) && numericValue > 0) {
    return numericValue;
  }

  const typeSource = pkg.package_type || pkg?.package?.package_type || '';
  const match = String(typeSource).match(/\d+/);
  if (match) {
    const parsed = Number(match[0]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return fallback;
};

/**
 * Count sessions that consume a slot toward the package quota for this client + catalog package.
 * Matches getClientPackages / bookRemainingSession: completed + active, and a cancelled one whose
 * refund is open or was sent (story 5.8: refunded or bookable, never both).
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabaseAdmin
 * @param {string} clientId
 * @param {string} catalogPackageId - packages.id
 * @returns {Promise<{ error: object|null, used: number }>}
 */
const countSessionsTowardClientPackageQuota = async (supabaseAdmin, clientId, catalogPackageId) => {
  const { data: sessions, error } = await supabaseAdmin
    .from('sessions')
    .select(PLACE_COLUMNS)
    .eq('client_id', clientId)
    .eq('package_id', catalogPackageId);

  if (error) {
    return { error, used: 0 };
  }

  try {
    return { error: null, used: (await withPlaces(sessions)).filter((s) => s.uses_place).length };
  } catch (placesError) {
    return { error: placesError, used: 0 };
  }
};

/**
 * Paid purchases of a catalog package by a client, and the sessions they bought: each payment as many as
 * stood in its order, `perPurchase` for one that does not say. excludePaymentId leaves out the purchase being booked now. A refunded
 * purchase that had a session counts as well, as its refunded session does: a client whose session
 * was refunded can buy the same one again.
 */
const countPaidPurchases = async (supabaseAdmin, clientId, catalogPackageId, perPurchase, excludePaymentId = null) => {
  let query = supabaseAdmin
    .from('payments')
    .select('id, status, session_id, razorpay_params')
    .eq('client_id', clientId)
    .eq('package_id', catalogPackageId)
    .in('status', ['success', 'completed', 'refunded']);
  if (excludePaymentId) query = query.neq('id', excludePaymentId);
  const { data, error } = await query;
  const paid = (data || []).filter((p) => p.status !== 'refunded' || p.session_id);
  return { error, count: paid.length, sessions: paid.reduce((n, p) => n + sessionsSold(p, perPurchase), 0) };
};

/**
 * Returns ok: false if the client has used every session they paid for on this catalog
 * package. Allowance = what each paid purchase bought (at least one purchase), so buying the same
 * plan again — e.g. a second single "Individual session" — adds its own sessions instead
 * of being refused after payment.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabaseAdmin
 * @param {string} clientId
 * @param {object} packageRow - row from packages (must include id, session_count / package_type for deriveSessionCount)
 * @param {{ purchasePaymentId?: string }} [options] - the payment being booked right now
 *   (a paid booking): that purchase counts on top of the earlier ones.
 * @param {object} [options.payment] - its row: how many sessions were ordered (utils/orderedPlan.js)
 * @returns {Promise<{ ok: boolean, httpStatus?: number, message?: string, used?: number, limit?: number }>}
 */
const assertClientPackageHasAvailableSlot = async (supabaseAdmin, clientId, packageRow, { purchasePaymentId = null, payment = null } = {}) => {
  if (!packageRow || !packageRow.id) {
    return { ok: true };
  }

  const perPurchase = deriveSessionCount(packageRow);
  if (!Number.isFinite(perPurchase) || perPurchase < 1) {
    return { ok: true };
  }

  const [{ error, used }, { error: purchaseError, count: paid, sessions: bought }] = await Promise.all([
    countSessionsTowardClientPackageQuota(supabaseAdmin, clientId, packageRow.id),
    countPaidPurchases(supabaseAdmin, clientId, packageRow.id, perPurchase, purchasePaymentId)
  ]);
  const now = purchasePaymentId ? sessionsSold(payment, perPurchase) : 0;
  let limit = now || paid ? bought + now : perPurchase;

  if (error || purchaseError) {
    return {
      ok: false,
      httpStatus: 500,
      message: 'Failed to verify package session quota'
    };
  }

  if (used >= limit) {
    // The purchases say what was sold, also when the plan has fewer sessions today and the order does not say.
    const { data: sold, error: soldError } = await supabaseAdmin.from('client_packages').select('id, session_count, total_sessions').eq('client_id', clientId).eq('package_id', packageRow.id);
    if (soldError) return { ok: false, httpStatus: 500, message: 'Failed to verify package session quota' };
    limit = Math.max(limit, (sold || []).reduce((n, p) => n + deriveSessionCount(p, 0), 0) + now);
  }
  if (used >= limit) {
    return {
      ok: false,
      httpStatus: 400,
      used,
      limit,
      message:
        'This package has no remaining sessions. All sessions for this package have already been booked or completed.'
    };
  }

  return { ok: true, used, limit };
};

/**
 * Ensure that a client_packages record exists for a package purchase.
 * Will skip creation if a record already exists for the supplied session.
 *
 * @param {Object} params
 * @param {string} params.clientId
 * @param {string} params.psychologistId
 * @param {string|null} params.packageId - null: the plan was deleted since; packageData says what was ordered
 * @param {string} params.sessionId
 * @param {string} [params.purchasedAt]
 * @param {Object} [params.packageData] - Optional package row to avoid refetch
 * @returns {Promise<{created: boolean, data: Object|null, error: object|null}>}
 */
const ensureClientPackageRecord = async ({
  clientId,
  psychologistId,
  packageId,
  sessionId,
  purchasedAt = new Date().toISOString(),
  packageData = null,
  consumedSessions = 1
}) => {
  if (!clientId || !psychologistId || !(packageId || (packageData && sessionId))) {
    return {
      created: false,
      data: null,
      error: new Error('Missing required fields to create client package record')
    };
  }

  try {
    // Avoid duplicate rows for the same first session
    const mine = supabaseAdmin
      .from('client_packages')
      .select('id, client_id, package_id, first_session_id, session_count, total_sessions, package_type')
      .eq('client_id', clientId)
      .eq('first_session_id', sessionId || null);
    const { data: existing, error: existingError } = await (packageId ? mine.eq('package_id', packageId) : mine.is('package_id', null)).maybeSingle();

    if (existingError && existingError.code !== 'PGRST116') {
      return {
        created: false,
        data: null,
        error: existingError
      };
    }

    // Its first session belongs to this purchase (its group id is the purchase id; older rows may
    // predate grouping). Without that the purchase is not finished, and the caller must know.
    const grouped = async (purchase, created) => {
      const put = sessionId ? await assignSessionToPurchase(sessionId, purchase) : { ok: true };
      return { created, data: purchase, error: put.ok ? null : put.error };
    };
    if (existing) return await grouped(existing, false);

    let effectivePackage = packageData;
    if (!effectivePackage) {
      const { data: fetchedPackage, error: packageFetchError } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('id', packageId)
        .single();

      if (packageFetchError) {
        return {
          created: false,
          data: null,
          error: packageFetchError
        };
      }

      effectivePackage = fetchedPackage;
    }

    const totalSessions = deriveSessionCount(effectivePackage);
    const consumed = Number.isFinite(consumedSessions) && consumedSessions >= 0
      ? consumedSessions
      : 1;
    const remainingSessions = Math.max(totalSessions - consumed, 0);

    const clientPackagePayload = {
      // The session's own id: two that record the same purchase at the same moment make one.
      ...(sessionId ? { id: sessionId } : {}),
      client_id: clientId,
      psychologist_id: psychologistId,
      package_id: packageId,
      package_type: effectivePackage.package_type,
      total_sessions: totalSessions,
      remaining_sessions: remainingSessions,
      total_amount: effectivePackage.price,
      amount_paid: effectivePackage.price,
      status: remainingSessions > 0 ? 'active' : 'completed',
      purchased_at: purchasedAt,
      first_session_id: sessionId || null,
      // The package's validity, copied at purchase, and valid_until = purchase + that many
      // days (story 3.14, requirement 2; shown, never enforced). Nothing when it has none.
      ...purchaseValidity(effectivePackage, purchasedAt)
    };

    const { data: inserted, error: insertError } = await supabaseAdmin
      .from('client_packages')
      .insert([clientPackagePayload])
      .select('*')
      .single();

    if (insertError?.code === '23505' && sessionId) {
      const { data: other, error: otherError } = await supabaseAdmin.from('client_packages').select('*').eq('id', sessionId).maybeSingle();
      if (otherError || !other) return { created: false, data: null, error: otherError || insertError };
      return await grouped(other, false);
    }
    if (insertError) {
      return {
        created: false,
        data: null,
        error: insertError
      };
    }

    return await grouped(inserted, true);
  } catch (error) {
    return {
      created: false,
      data: null,
      error
    };
  }
};

/* ------------------------------------------------------------------------------------
 * Package grouping
 *
 * Every purchase (a client_packages row) is its own group, and its id is the group id on
 * each of its sessions (sessions.package_group_id). Two purchases of the same plan with the
 * same therapist therefore stay apart: labels (A, B, … Z, A1 …) follow purchase order, and
 * "book next session" always adds to the purchase it was booked from. Grouping used to key
 * on the catalog plan (sessions.package_id), which is the same for both purchases, so their
 * sessions merged into one group.
 * ---------------------------------------------------------------------------------- */

const COUNTS_TOWARD_PACKAGE = (status) => !['cancelled', 'canceled', 'no_show', 'noshow'].includes(status);

/** Sessions in this purchase that use up one of its slots (booked, done, or cancelled with a refund open or sent). */
const countSessionsInPurchase = async (clientPackageId, { excludeSessionId = null } = {}) => {
  let q = supabaseAdmin.from('sessions').select(`${PLACE_COLUMNS}, package_session_number`).eq('package_group_id', clientPackageId);
  if (excludeSessionId) q = q.neq('id', excludeSessionId);
  const { data, error } = await q;
  if (error) return { error, used: 0, sessions: [] };
  try {
    const sessions = await withPlaces(data);
    return { error: null, used: sessions.filter((s) => s.uses_place).length, sessions };
  } catch (placesError) {
    return { error: placesError, used: 0, sessions: [] };
  }
};

/** ok: false when every session of this purchase is already booked or done. */
const purchaseHasRoom = async (clientPackage) => {
  const total = deriveSessionCount(clientPackage, 0);
  if (!clientPackage?.id || total < 1) return { ok: true };
  const { error, used } = await countSessionsInPurchase(clientPackage.id);
  if (error) return { ok: false, httpStatus: 500, message: 'Failed to verify package session quota' };
  if (used >= total) {
    return {
      ok: false, httpStatus: 400, used, limit: total,
      message: 'This package has no remaining sessions. All sessions for this package have already been booked or completed.',
    };
  }
  return { ok: true, used, limit: total };
};

/**
 * Put a session into its purchase's group: package_group_id = the purchase id,
 * package_session_number = the lowest place no other session of it uses, session_count = the
 * package size. Safe to call twice for the same session.
 */
const assignSessionToPurchase = async (sessionId, clientPackage) => {
  if (!sessionId || !clientPackage?.id) return { ok: false, error: new Error('session and purchase are required') };
  const total = deriveSessionCount(clientPackage, 0);
  // A single-session purchase is not a package: no group (the admin list shows any grouped
  // session as "Package n/total").
  if (total <= 1) return { ok: true, skipped: true, number: 1, total };
  const { error, used, sessions } = await countSessionsInPurchase(clientPackage.id, { excludeSessionId: sessionId });
  if (error) return { ok: false, error };
  const number = freeNumber(sessions, total);
  const patch = { package_group_id: clientPackage.id, package_session_number: number };
  if (total > 1) patch.session_count = total;
  const { error: updErr } = await supabaseAdmin.from('sessions').update(patch).eq('id', sessionId);
  if (updErr) return { ok: false, error: updErr };
  return { ok: true, number, used: used + 1, total };
};

/**
 * Purchase order: the purchase DAY first (admin enters a date, the website a full time, so
 * comparing full timestamps would put an admin entry made later that day first), then when
 * the record was created. A back-dated purchase still sorts on its real day.
 */
const purchaseSortKey = (p) => [
  String(p?.purchased_at || p?.created_at || '').slice(0, 10),
  String(p?.created_at || p?.purchased_at || ''),
];
const comparePurchases = (a, b) => {
  const [ad, at] = purchaseSortKey(a); const [bd, bt] = purchaseSortKey(b);
  return ad.localeCompare(bd) || at.localeCompare(bt) || String(a?.id || '').localeCompare(String(b?.id || ''));
};

/** The client's oldest active purchase of this plan that still has a free slot (or null). */
const findOpenPurchase = async (clientId, catalogPackageId) => {
  const { data, error } = await supabaseAdmin
    .from('client_packages')
    .select('*')
    .eq('client_id', clientId)
    .eq('package_id', catalogPackageId)
    .eq('status', 'active');
  if (error) return { error, purchase: null };
  for (const p of [...(data || [])].sort(comparePurchases)) {
    if ((await purchaseHasRoom(p)).ok) return { error: null, purchase: p };
  }
  return { error: null, purchase: null };
};

/**
 * A purchase's own sessions among `rows`: its group, or, while nothing is grouped yet, the older
 * sessions of the plan without a group that Book next takes into it, the first ones by date.
 */
const sessionsOf = (purchase, rows) => {
  const own = (rows || []).filter((s) => s.package_group_id && s.package_group_id === purchase.id);
  if (own.length || !purchase.package_id) return own;
  const at = (s) => `${s.scheduled_date || '9999'} ${s.scheduled_time || ''}`;
  return (rows || []).filter((s) => !s.package_group_id && s.package_id === purchase.package_id)
    .sort((a, b) => at(a).localeCompare(at(b))).slice(0, deriveSessionCount(purchase));
};

/** The same, read. Throws when the sessions cannot be read. */
const readSessionsOf = async (purchase) => {
  const COLUMNS = `${PLACE_COLUMNS}, package_id, package_group_id, package_session_number, scheduled_date, scheduled_time, session_type`;
  const read = async (query) => { const { data, error } = await query; if (error) throw error; return data || []; };
  const own = await read(supabaseAdmin.from('sessions').select(COLUMNS).eq('package_group_id', purchase.id));
  if (own.length || !purchase.package_id) return own;
  return sessionsOf(purchase, await read(supabaseAdmin.from('sessions').select(COLUMNS)
    .eq('package_id', purchase.package_id).eq('client_id', purchase.client_id).is('package_group_id', null)));
};

const PURCHASE_FIELDS = `
        id,
        client_id,
        package_id,
        session_count,
        total_sessions,
        remaining_sessions,
        purchased_at,
        created_at,
        package:packages(id, package_type, session_count, psychologist_id)
      `;

/**
 * The purchase that Book next adds to: the one the session in hand belongs to (its group is the
 * purchase id), else the client's oldest of this plan that still has a free slot, else the oldest
 * one there is (older rows that are not marked active). Null when there is none.
 */
const purchaseToBookNext = async ({ clientId, packageId, groupId = null }) => {
  const byId = async (id) => {
    const { data, error } = await supabaseAdmin.from('client_packages').select(PURCHASE_FIELDS).eq('id', id).eq('client_id', clientId).maybeSingle();
    if (error) throw error;
    return data || null;
  };
  const clicked = groupId ? await byId(groupId) : null;
  if (clicked) return clicked;
  const { purchase, error } = await findOpenPurchase(clientId, packageId);
  if (error) throw error;
  if (purchase) return byId(purchase.id);
  const { data, error: oldestError } = await supabaseAdmin.from('client_packages').select(PURCHASE_FIELDS)
    .eq('client_id', clientId).eq('package_id', packageId).order('created_at', { ascending: true }).limit(1);
  if (oldestError) throw oldestError;
  return data?.[0] || null;
};

/** The sessions of one package among `rows`: its group, and its first one while that has none yet. */
const inGroup = (group) => (s) => (s.package_group_id ? s.package_group_id === group : s.id === group);

/** The packages without a plan among `rows`: [{ id, session_count, sessions }], each purchase on its own. */
const packagesWithoutPlan = (rows) => {
  const byGroup = new Map();
  (rows || []).filter((s) => !s.package_id).forEach((s) => {
    const id = s.package_group_id || s.id;
    byGroup.set(id, [...(byGroup.get(id) || []), s]);
  });
  return [...byGroup].map(([id, sessions]) => ({ id, sessions, session_count: Math.max(...sessions.map((s) => Number(s.session_count) || 0)) }))
    .filter((p) => p.session_count > 1);
};

/**
 * Among packages without a plan (packagesWithoutPlan), those that may be one package in pieces: a
 * session in no group beside another one of the same client, therapist, kind and size. Map: the
 * package's id → the other sessions. Nobody can tell from the rows, so nothing is joined here.
 * Rows need client_id and psychologist_id.
 */
const maybeSplit = async (packages) => {
  const alone = packages.filter((p) => p.sessions.length === 1 && !p.sessions[0].package_group_id);
  const alike = (list, key) => {
    const by = new Map();
    list.forEach((s) => { const k = key(s); by.set(k, [...(by.get(k) || []), s]); });
    return [...by.values()].filter((l) => l.length > 1);
  };
  const whose = (s) => `${s.client_id}|${s.psychologist_id}|${Number(s.session_count)}`;
  const near = alike(alone.map((p) => p.sessions[0]), whose).flat();
  const typed = near.length ? await withCoupleType(near) : [];
  return new Map(alike(typed, (s) => `${whose(s)}|${s.session_type === 'couple'}`)
    .flatMap((l) => l.map((s) => [s.id, l.filter((x) => x.id !== s.id)])));
};

/** The other sessions that may belong to the same package as this one, for Book next: usually none. */
const otherPieces = async (session) => {
  if (session.package_group_id) return [];
  const { data, error } = await supabaseAdmin.from('sessions')
    .select('id, client_id, psychologist_id, package_id, package_group_id, session_type, session_count, status, scheduled_date, scheduled_time')
    .eq('client_id', session.client_id).is('package_id', null).order('scheduled_date', { ascending: true });
  if (error) throw error;
  return (await maybeSplit(packagesWithoutPlan((data || []).filter((s) => s.session_type !== 'free_assessment')))).get(session.id) || [];
};

/** The same rows, with session_type `couple` on every session of a couple's package: an old Wix one says it elsewhere. */
const withCoupleType = async (rows) => {
  const { markCoupleSessions, isCoupleSession } = require('../utils/sessionCommission');
  await markCoupleSessions(supabaseAdmin, rows);
  return rows.map((s) => (isCoupleSession(s) ? { ...s, session_type: 'couple' } : s));
};

/**
 * The purchase of a session that staff sold without a plan (sizes the therapist does not offer), in
 * the shape of purchaseToBookNext and with its `sessions`. Its id is the group; a first session
 * without a group is `first`, and its own id is the group from the next session on (0079). Null for a single
 * session and for a plan bought on the site: that one has its own rules, and the client books from it.
 */
const purchaseWithoutPlan = async (session) => {
  if (!session?.id || session.package_id || !session.client_id) return null;
  if (!session.package_group_id && !(Number(session.session_count) > 1)) return null;
  const id = session.package_group_id || session.id;
  const read = async (query) => { const { data, error } = await query; if (error) throw error; return data; };
  const [row, near] = await Promise.all([
    read(supabaseAdmin.from('client_packages').select('id, plan_id, session_count, total_sessions').eq('id', id).maybeSingle()),
    read(supabaseAdmin.from('sessions').select(`${PLACE_COLUMNS}, client_id, package_id, package_group_id, package_session_number, session_count, scheduled_date, scheduled_time, session_type`)
      .or(`package_group_id.eq.${id},id.eq.${id}`).eq('client_id', session.client_id)),
  ]);
  if (row?.plan_id) return null;
  const sessions = (near || []).filter(inGroup(id));
  const total = deriveSessionCount(row, 0) || Math.max(0, ...sessions.map((s) => Number(s.session_count) || 0));
  if (!(total > 1)) return null;
  return {
    id, client_id: session.client_id, session_count: total,
    package: { id: null, package_type: null, psychologist_id: session.psychologist_id },
    first: sessions.find((s) => !s.package_group_id)?.id || null,
    sessions: await withPlaces(await withCoupleType(sessions)),
  };
};

/**
 * The same for the client's own booking, from the purchase in the account (staff booked all its
 * sessions at once, and one was given back). Its latest session names the therapist. Null when it
 * has no session left to go by.
 */
const purchaseWithoutPlanOf = async (clientPackage) => {
  const { data, error } = await supabaseAdmin.from('sessions').select('id, client_id, psychologist_id, package_id, package_group_id, session_count')
    .eq('package_group_id', clientPackage.id).eq('client_id', clientPackage.client_id).is('package_id', null)
    .order('created_at', { ascending: false }).order('package_session_number', { ascending: false }).limit(1);
  if (error) throw error;
  return data?.[0] ? purchaseWithoutPlan(data[0]) : null;
};

/**
 * How long Book next makes the next session of this session's package, or null when it belongs to
 * none that has a session left.
 */
const nextMinutesFor = async (session) => {
  if (!session?.client_id) return null;
  if (!session.package_id) {
    const own = await purchaseWithoutPlan(session);
    return own && own.sessions.filter((s) => s.uses_place).length < own.session_count ? nextSessionMinutes(null, own.sessions) : null;
  }
  const purchase = await purchaseToBookNext({ clientId: session.client_id, packageId: session.package_id, groupId: session.package_group_id });
  let pkg = purchase?.package;
  let sessions;
  if (purchase) sessions = await readSessionsOf(purchase);
  else {
    // An older package without a purchase row: Book next makes one from its sessions.
    const { data, error } = await supabaseAdmin.from('packages').select('id, package_type, session_count').eq('id', session.package_id).maybeSingle();
    if (error) throw error;
    const { data: paid, error: paidError } = session.payment_id ? await supabaseAdmin.from('payments').select('id, razorpay_params').eq('id', session.payment_id).maybeSingle() : {};
    if (paidError) throw paidError;
    pkg = data && asOrdered(data, paid);
    if (pkg) sessions = await readSessionsOf({ id: null, client_id: session.client_id, package_id: pkg.id, package: pkg });
  }
  if (!pkg) return null;
  const used = (await withPlaces(sessions)).filter((s) => s.uses_place).length;
  if (used >= deriveSessionCount(purchase || pkg)) return null;
  return nextSessionMinutes(pkg.package_type, sessions);
};

/** A, B, … Z, then A1 … Z1, A2 … — never runs out. */
const packageLabel = (index) => {
  const letter = String.fromCharCode(65 + (index % 26));
  const round = Math.floor(index / 26);
  return round === 0 ? letter : `${letter}${round}`;
};

module.exports = {
  deriveSessionCount,
  COUNTS_TOWARD_PACKAGE,
  ensureClientPackageRecord,
  countSessionsInPurchase,
  purchaseHasRoom,
  assignSessionToPurchase,
  findOpenPurchase,
  comparePurchases,
  packageLabel,
  sessionsOf,
  readSessionsOf,
  purchaseToBookNext,
  packagesWithoutPlan,
  purchaseWithoutPlan,
  purchaseWithoutPlanOf,
  maybeSplit,
  otherPieces,
  withCoupleType,
  nextMinutesFor,
  countSessionsTowardClientPackageQuota,
  assertClientPackageHasAvailableSlot
};

