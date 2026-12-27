/**
 * What one session is worth to the therapist and to Koott: one calculation for every finance
 * screen, for the monthly snapshot and for what Mark as paid saves (story 5.5). The dashboard,
 * the revenue report, therapist earnings, the profile, both payout tabs and the P&L each had
 * their own copy, and the copies disagreed.
 *
 *   const money = await loadSessionMoney(sessions);
 *   money.therapist(s)        the therapist's share of s, in rupees
 *   money.koott(s)            Koott's share where the money came in: the session a package was
 *                             paid on carries price − the therapist's share of the whole
 *                             purchase, and its ₹0 follow-ups carry ₹0
 *   money.line(s)             { amount, therapist, koott } of s on its own, as a payout shows and
 *                             saves it: a package is spread over its sessions, so a ₹4,500 couple
 *                             package of three is ₹1,500 / ₹900 / ₹600 each. A package sold for
 *                             less than the therapist gets is Koott's loss, and shows as one:
 *                             three at ₹2,000 with ₹900 a session are −₹700 together.
 *                             Where only Koott's part of a package is entered, or one of its sessions waits,
 *                             each session is an even part of what was paid
 *   money.isFirst(s)          paid at the first-session rate (finance's own choice wins)
 *   money.hint(s, first)      what sessionShare() has to know besides: first or not, and old system or not
 *   money.history(s)          its commission_history row, or null. A row not yet paid that is still
 *                             another therapist's counts for nothing: the session's own is paid
 *   money.ledger(s)           the row as it is stored, whoever's it is
 *   money.payee(s)            the therapist it counts for: whoever was paid, else the session's own
 *   money.countsFor(s, id)   it counts for that therapist (always, without an id)
 *   money.isCouple(s)         it was booked as a couple's: what a list calls it, whatever it pays
 *   money.rateReason(s)       why such a one pays one person's rate, in words for Finance, or null
 *   money.noRate(s)           the therapist's share is ₹0 only because no rate was found for it
 *   money.waits(s)            no rate is entered for it, nor Koott's part, so what it pays is not known: its
 *                             payout waits (story 5.8). therapist() and koott() are then ₹0, line() says null
 *                             It waits too when only Koott's part of a package is entered and nobody knows what was
 *                             paid for the package
 *   money.waitReason(s)       which of the two it is, in words for Finance, or null
 *   money.isWaiting(s)        the same for a session that would be due: held, and not paid
 *   money.undecided(s)        what came in with s and cannot be split yet: price − therapist() − koott().
 *                             While one session of a package waits, Koott's share of all of it is not known
 *   money.packageType(s)      'package_3', 'couple_package_3' …, or null when not a package
 *
 * Every read is whole or it throws: a missing rate, ledger row or package would otherwise come
 * out as a smaller total. Couple sessions are marked on the rows (utils/sessionCommission.js).
 *
 * Money is worked out in paise, so shares add up to the amount they were split from.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { handover, isOld } = require('../utils/oldSystem');
const { coupleRateChanges, wasOn } = require('../utils/coupleRate');
const { orderedOf } = require('../utils/orderedPlan');
const {
  computeSessionDoctorWallet, sessionShare, resolveFirstSessionFlags, isPackageSessionLike, isCoupleSession, saysCouple,
  markCoupleSessions, isManualCommission, isPaidCommission, isEmptyRow, storedAmount, COUPLE, coupleRateOf, coupleFollowupOf,
} = require('../utils/sessionCommission');

/** Work done, so the therapist is owed for it: held, or the client did not show up. */
const PAYABLE_STATUSES = ['completed', 'no_show', 'noshow'];
/** Booked and still to be held: not yet due. */
const NOT_DUE_STATUSES = ['booked', 'pending', 'rescheduled', 'reschedule_requested'];
const isPayable = (s) => PAYABLE_STATUSES.includes(String(s?.status || '').toLowerCase());

const HISTORY_COLUMNS = 'id, session_id, psychologist_id, payment_id, session_amount, commission_amount, payment_status, notes, created_at';
const RATE_COLUMNS = 'id, psychologist_id, commission_amounts, commission_amount_individual, commission_amount_package, doctor_commission_first_session, doctor_commission_followup, doctor_commission_individual, doctor_commission_first_session_package, doctor_commission_followup_package, doctor_commission_packages, is_active, effective_from, created_at, updated_at';
const SIBLING_COLUMNS = 'id, client_id, psychologist_id, status, session_type, session_count, package_id, package_group_id, package_session_number, price, therapist_commission, payment_id';
/** Why a payout waits, in the words Finance reads. */
const NO_RATE = 'no rate entered';
const NO_PRICE = 'price of the package not known';
const RATE_REASONS = {
  off: 'Couple, paid at the one-person rate: the couple’s rate was off when this was booked.',
  old: 'Couple, paid at the one-person rate, as in the old system.',
  none: 'Couple, paid at the one-person rate: the therapist has no couple’s rate.',
};
const PAID = ['success', 'completed', 'captured', 'paid'];
const MONEY_BACK = ['cancelled', 'canceled', 'refunded', 'deleted'];
/** From this many ids on, reading the table in pages takes fewer requests than 100 ids at a time. */
const WHOLE_TABLE_FROM = 1500;

const num = (v) => parseFloat(v) || 0;
const paise = (v) => Math.round(num(v) * 100);
const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
/** Part i of `total` paise split n ways, also below zero: they differ by at most one paisa and add up. */
const part = (total, n, i) => Math.floor(total / n) + (i < total - n * Math.floor(total / n) ? 1 : 0);
/** Whether a ledger row says what this session is worth: settled, or this session's therapist's. */
const rowCounts = (s, row) => !!row && (isPaidCommission(row) || !row.psychologist_id || !s.psychologist_id
  || String(row.psychologist_id).toLowerCase() === String(s.psychologist_id).toLowerCase());

/**
 * What Koott keeps of a session, by its ledger row. An old row can give Koott more than the whole
 * amount: it gets the amount. Null when the row does not say, never 0.
 */
const koottShare = (row) => {
  if (row?.commission_amount === null || row?.commission_amount === undefined) return null;
  const amount = num(row.session_amount);
  return amount > 0 ? Math.min(num(row.commission_amount), amount) : num(row.commission_amount);
};

/**
 * One therapist's sessions, by what they were paid for: `rows` are the sessions under their name,
 * and to these come the sessions they were paid for that are now under another's (such a move is
 * refused today; utils/settledSession.js). narrowed() makes the same query without the therapist.
 */
async function withPaidSessions(psychologistId, rows, narrowed) {
  if (!psychologistId) return rows;
  const paid = await fetchAll(() => supabaseAdmin.from('commission_history').select('id, session_id')
    .eq('psychologist_id', psychologistId).eq('payment_status', 'paid').order('id'));
  const held = new Set(rows.map((s) => s.id));
  const missing = paid.map((h) => h.session_id).filter((id) => id && !held.has(id));
  return [...rows, ...await fetchAllByIds(missing, (part) => narrowed().in('id', part))];
}

const newest = (a, b) => String(b.effective_from || '').localeCompare(String(a.effective_from || ''))
  || String(b.created_at || '').localeCompare(String(a.created_at || ''))
  || String(a.id).localeCompare(String(b.id));

/** Every rate sheet by therapist, the one that counts first: the newest active one, else the newest they had. */
async function loadSheets() {
  const rows = await fetchAll(() => supabaseAdmin.from('doctor_commissions').select(RATE_COLUMNS).order('id'));
  const byTherapist = {};
  for (const row of rows.sort((a, b) => Number(b.is_active !== false) - Number(a.is_active !== false) || newest(a, b))) {
    if (row.psychologist_id) (byTherapist[row.psychologist_id] ||= []).push(row);
  }
  return byTherapist;
}
const firstOfEach = (sheets) => Object.fromEntries(Object.entries(sheets).map(([id, list]) => [id, list[0]]));
/** Each therapist's rates: the newest active sheet, else the newest one they had. */
const loadRates = async () => firstOfEach(await loadSheets());

/** Rows of `table` whose `column` is one of `ids`. */
async function rowsFor(table, columns, column, ids, narrow = (q) => q) {
  const wanted = new Set((ids || []).filter(Boolean));
  if (wanted.size < WHOLE_TABLE_FROM) {
    return fetchAllByIds([...wanted], (list) => narrow(supabaseAdmin.from(table).select(columns).in(column, list)).order('id'));
  }
  return (await fetchAll(() => narrow(supabaseAdmin.from(table).select(columns)).order('id'))).filter((r) => wanted.has(r[column]));
}

/** The ledger row of each session. Of two for one session: the paid one, else its therapist's. */
async function loadHistory(sessions, into = new Map()) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const rank = (row) => (isPaidCommission(row) ? 2 : Number(rowCounts(byId.get(row.session_id), row)));
  for (const row of await rowsFor('commission_history', HISTORY_COLUMNS, 'session_id', [...byId.keys()])) {
    const held = into.get(row.session_id);
    if (!held || rank(row) > rank(held)) into.set(row.session_id, row);
  }
  return into;
}

async function loadSessionMoney(input) {
  const sessions = (input || []).filter((s) => s && s.id);
  const [sheets, opening, history, plans, siblingRows] = await Promise.all([
    loadSheets(),
    handover(),
    loadHistory(sessions),
    rowsFor('packages', 'id, package_type, session_count', 'id', sessions.map((s) => s.package_id)),
    rowsFor('sessions', SIBLING_COLUMNS, 'package_group_id', sessions.map((s) => s.package_group_id)),
  ]);
  const rates = firstOfEach(sheets);
  const planById = new Map(plans.map((p) => [p.id, p]));
  const known = new Set(sessions.map((s) => s.id));
  const others = siblingRows.filter((s) => !known.has(s.id));
  const all = [...sessions, ...others];
  // When a session was booked, and by whom: not every caller reads it.
  const booking = new Map();
  const readBooking = async (columns, list) => (await rowsFor('sessions', `id, ${columns}`, 'id', list.map((s) => s.id))).forEach((s) => booking.set(s.id, s));
  const madeAt = (s) => s.created_at ?? booking.get(s.id)?.created_at;
  const fromOldSystem = (s) => isOld(madeAt(s), opening?.opened_at);

  // A client's next session of a package is numbered and counted after it is written. Where that failed
  // it stands in its purchase as one session of one, and would pay as a single session, or a whole
  // package's amount. How many there are, its purchase or the plan says; its number is the lowest one that
  // no session which was not cancelled has. One that is paid keeps its place, and stays as it was paid.
  const live = (s) => !MONEY_BACK.includes(String(s.status || '').toLowerCase());
  const loose = all.filter((s) => s.package_group_id && live(s) && !(parseInt(s.package_session_number, 10) > 0) && (parseInt(s.session_count, 10) || 1) === 1);
  if (loose.length) {
    const groups = new Map();
    all.filter((s) => s.package_group_id).forEach((s) => groups.set(s.package_group_id, [...(groups.get(s.package_group_id) || []), s]));
    await Promise.all([readBooking('created_at', loose.filter((s) => s.created_at === undefined)), loadHistory(loose.filter((s) => !known.has(s.id)), history)]);
    const places = new Map(); // what each has, also a paid one that is not written on
    loose.sort((a, b) => Date.parse(madeAt(a)) - Date.parse(madeAt(b)) || String(a.id).localeCompare(String(b.id))).forEach((s) => {
      const group = groups.get(s.package_group_id);
      const count = Math.max(...group.map((x) => parseInt(x.session_count, 10) || 1));
      const total = count > 1 ? count : planById.get(s.package_id)?.session_count;
      if (!(total > 1) || fromOldSystem(s)) return;
      const taken = new Set(group.filter(live).map((x) => parseInt(x.package_session_number, 10) || places.get(x.id)));
      let number = 1;
      while (taken.has(number)) number += 1;
      places.set(s.id, number);
      if (!isPaidCommission(history.get(s.id))) Object.assign(s, { session_count: total, package_session_number: number });
    });
  }

  // An old package row can lack the number of sessions; its plan has it. A plan sold as a couple
  // plan makes its sessions couple sessions.
  all.forEach((s) => {
    const plan = planById.get(s.package_id);
    if (!plan || !isPackageSessionLike(s)) return;
    if (!parseInt(s.session_count, 10) && plan.session_count) s.session_count = plan.session_count;
    if (/couple|cpl/i.test(String(plan.package_type || ''))) s[COUPLE] = true;
  });
  const [flags] = await Promise.all([
    resolveFirstSessionFlags(supabaseAdmin, all),
    markCoupleSessions(supabaseAdmin, all),
    loadHistory(others, history),
  ]);

  // The site orders one session of a couple plan as "Individual Session"; only the plan says that it is
  // a couple's. One booked in the old system stays what it was paid as there: one person's.
  const ofCouplePlan = (s) => /couple|cpl/i.test(String(planById.get(s.package_id)?.package_type || ''));
  const couplesOwn = new Set(all.filter((s) => isCoupleSession(s) || ofCouplePlan(s)).map((s) => s.id));
  const alone = all.filter((s) => !isPackageSessionLike(s) && couplesOwn.has(s.id));
  // Only a single session follows the setting: not one that belongs to a purchase, or whose plan had more when it was
  // ordered. Staff may have changed the plan since; an order that kept no note of it is read by the plan as it is now.
  const mayFollow = (s) => !s.package_group_id;
  // What was set when it was booked says whether one booked on the site pays the couple's rate at all.
  const changes = alone.some(mayFollow) ? await coupleRateChanges() : [];
  const lacks = (s) => ((opening || changes.length) && s.created_at === undefined) || (changes.length && (s.booked_by === undefined || s.payment_id === undefined));
  await readBooking(`created_at${changes.length ? ', booked_by, payment_id' : ''}`, alone.filter(lacks));
  // Nobody is named on a row from before 0071: one that only its plan calls a couple's is the site's.
  const onSite = (s) => {
    const by = s.booked_by ?? booking.get(s.id)?.booked_by;
    return by ? by === 'website' : !(s[COUPLE] || saysCouple(s.session_type));
  };
  const whileOff = alone.filter((s) => mayFollow(s) && !fromOldSystem(s) && onSite(s) && !wasOn(changes, madeAt(s)));
  const ordered = await orderedOf(whileOff.map((s) => ({ id: s.id, payment_id: s.payment_id ?? booking.get(s.id)?.payment_id })));
  const asOnePerson = new Set(whileOff.filter((s) => !((ordered.get(s.id) || planById.get(s.package_id))?.session_count > 1)).map((s) => s.id));
  alone.forEach((s) => { if (!fromOldSystem(s)) s[COUPLE] = !asOnePerson.has(s.id); });

  const everyone = new Map(); // package_group_id → its sessions, also those that were given back
  const purchases = new Map(); // the same without these
  for (const s of all) {
    if (s.package_group_id) everyone.set(s.package_group_id, [...(everyone.get(s.package_group_id) || []), s]);
    if (!s.package_group_id || MONEY_BACK.includes(String(s.status || '').toLowerCase())) continue;
    if (!purchases.has(s.package_group_id)) purchases.set(s.package_group_id, []);
    purchases.get(s.package_group_id).push(s);
  }
  purchases.forEach((list) => list.sort((a, b) => (parseInt(a.package_session_number, 10) || 0) - (parseInt(b.package_session_number, 10) || 0)
    || String(a.id).localeCompare(String(b.id))));

  // What was paid for each package, in paise: the price of every place in it, also when the session it stands
  // on was given back. A place that was booked again counts once.
  const paidFor = new Map();
  const places = new Map();
  for (const s of all) {
    if (!s.package_group_id) continue;
    if (!places.has(s.package_group_id)) places.set(s.package_group_id, new Map());
    const [group, at] = [places.get(s.package_group_id), parseInt(s.package_session_number, 10) || s.id];
    const held = group.get(at) || { live: 0, back: 0 };
    group.set(at, live(s) ? { ...held, live: held.live + paise(s.price) } : { ...held, back: Math.max(held.back, paise(s.price)) });
  }
  places.forEach((group, id) => paidFor.set(id, [...group.values()].reduce((sum, x) => sum + (x.live || x.back), 0)));

  // Of those without a price, the ones known to have cost nothing (below); of all others that is not known.
  const knownFree = new Set();

  const ledger = (s) => history.get(s.id) || null;
  const historyOf = (s) => (rowCounts(s, ledger(s)) ? ledger(s) : null);
  // Once it is settled, the therapist who was paid, whoever the session is under now.
  const payee = (s) => (isPaidCommission(historyOf(s)) && historyOf(s).psychologist_id) || s.psychologist_id;
  const countsFor = (s, id) => !id || String(payee(s)).toLowerCase() === String(id).toLowerCase();
  const rateOf = (s) => rates[s.psychologist_id] || null;
  // Finance can set First or Follow-up by hand; it is kept on the ledger row.
  const isFirst = (s) => {
    const chosen = /\|SEQ:(first|followup)/.exec(String(historyOf(s)?.notes || ''));
    return chosen ? chosen[1] === 'first' : flags.isFirstSession(s);
  };
  const inPurchase = (s) => (s.package_group_id && purchases.get(s.package_group_id)) || [s];
  // Its place in the purchase, and into how many even parts that is divided.
  const placeOf = (s) => Math.max(0, inPurchase(s).findIndex((x) => x.id === s.id));
  const partsOf = (s) => Math.max(1, parseInt(s.session_count, 10) || 1, inPurchase(s).length);
  const paidOf = (s) => paidFor.get(s.package_group_id) ?? paise(s.price);
  /** The others of its purchase that are done (also one that was paid and then given back), and what is still open beside
   *  them: its sessions, how many with the places not booked yet, and where s stands. */
  const openBeside = (s, isDone) => {
    const done = (everyone.get(s.package_group_id) || []).filter((x) => x.id !== s.id && isDone(x));
    const open = inPurchase(s).filter((x) => !done.includes(x));
    return { done, open, count: Math.max(1, open.length, partsOf(s) - done.length), at: Math.max(0, open.findIndex((x) => x.id === s.id)) };
  };
  const isSettled = (x) => isPaidCommission(historyOf(x)) || (live(x) && isManualCommission(historyOf(x)));
  /** What the row of a session that is not settled says it cost, in paise: an even part of what was paid, less what the
   *  settled rows say. So all of them add up to it. The paise that are left over go to the first ones, by number. */
  const evenPart = (s) => {
    const { done, count, at } = openBeside(s, (x) => isSettled(x) && storedAmount(historyOf(x)) !== null);
    return part(Math.max(0, paidOf(s) - done.reduce((sum, x) => sum + paise(storedAmount(historyOf(x))), 0)), count, at);
  };
  /**
   * Did koott-b write this row, and was certainly no rate entered then, nor Koott's part? By every sheet that was there
   * at that moment: an older one can have been saved again after an empty one. In doubt no, and the row counts as it is
   * stored: one from the old system, or a sheet that was changed in place since.
   */
  const writtenWithoutRate = (s, row) => {
    const at = Date.parse(row?.created_at);
    const list = sheets[s.psychologist_id] || []; // sheets are never deleted
    if (!Number.isFinite(at) || isOld(row.created_at, opening?.opened_at) || !list.every((d) => Number.isFinite(Date.parse(d.created_at)))) return false;
    return list.filter((d) => Date.parse(d.created_at) <= at)
      .every((d) => Date.parse(d.updated_at) <= at && sessionShare({ ...s, therapist_commission: null }, d, null, hint(s, isFirst(s), null)).waits);
  };
  /** What a session gives its therapist by itself: its row or its typed amount (given), or a rate. */
  const byItself = (s, purchase = null) => {
    const row = historyOf(s);
    return sessionShare(s, rateOf(s), row, { ...hint(s, isFirst(s), purchase), writtenWithoutRate: writtenWithoutRate(s, row) });
  };
  /**
   * What a session leaves the therapist when only Koott's part of the whole package is entered. The only place that says
   * so: Koott's part is for the whole package, and each session bears an even share of it. (Open, asked: review item
   * w5-5.8-package-with-kootts-part-only.) The therapists' money is what was paid less that part, and each session's own
   * part of it is an even one. It gets that, unless the others that have their amount already (settled, typed, or stored
   * on a row nobody paid yet, also ₹0) took so much of the money that the own parts of all the open ones do not fit any
   * more: then these share what is left. So all of them together never get more than that money, or than what is stored.
   *
   * Koott's column takes the rest (line() below). What the settled rows say was paid can be the whole price, and more than
   * their share of it: then the open ones say ₹0 was paid and Koott's share is below zero, and all of them still add up.
   * Only where the settled rows say more than was paid can they not: then the sum of the amounts gives way, never a
   * therapist's part.
   */
  const ofPurchase = (s) => (koottsPart) => {
    if (!(paidOf(s) > 0) && !knownFree.has(s.package_group_id || s.id)) return { unknown: true };
    const pool = Math.max(0, paidOf(s) - paise(koottsPart));
    const { done, open, count, at } = openBeside(s, (x) => isSettled(x) || (live(x) && byItself(x).given));
    const own = (place) => part(pool, partsOf(s), place);
    const left = Math.max(0, pool - done.reduce((sum, x) => sum + paise(byItself(x).amount), 0));
    let asked = open.reduce((sum, x) => sum + own(placeOf(x)), 0);
    for (let i = open.length; i < count; i += 1) asked += own(inPurchase(s).length + i - open.length); // not booked yet
    const amount = asked <= left ? own(placeOf(s)) : part(left, count, at);
    return { amount: amount / 100, taken: pool > 0 && amount === 0 };
  };
  // Where a session is asked for by itself: the others of its purchase ask this of it, so it must not ask them back.
  const NO_PURCHASE = () => ({ amount: 0 });
  const hint = (s, first, purchase = ofPurchase(s)) => ({ isFirstSession: first, fromOldSystem: fromOldSystem(s), ofPurchase: purchase || NO_PURCHASE });
  const shareOf = (s) => byItself(s, ofPurchase(s));

  // Without a price nobody knows what was paid: staff can set one to ₹0, and an old session without its purchase has
  // it on another row. Then the payment says it, and only asked for where the price has to be divided. One of ₹0, or one
  // that went back, says that there is nothing to divide. No such payment: the session waits. An old one without its
  // purchase waits also when its own payment says an amount: whether that was for the whole package is not known.
  const unpriced = all.filter((s) => live(s) && !(paidOf(s) > 0) && isPackageSessionLike(s)
    && sessionShare({ ...s, therapist_commission: null }, rateOf(s), null, hint(s, isFirst(s))).byKoott);
  if (unpriced.length) {
    const { isFee } = require('../utils/noShowRescheduleFee');
    const { sessionPriceOf } = require('../utils/tax');
    const alone = await rowsFor('sessions', 'id, payment_id', 'id', unpriced.filter((s) => !s.package_group_id).map((s) => s.id));
    const wanted = new Set(unpriced.map((s) => s.package_group_id).filter(Boolean));
    const bought = [...alone, ...siblingRows.filter((s) => wanted.has(s.package_group_id))].filter((s) => s.payment_id);
    const payments = new Map((await rowsFor('payments', '*', 'id', bought.map((s) => s.payment_id))).map((p) => [p.id, p]));
    for (const id of [...wanted, ...alone.map((s) => s.id)]) {
      const own = [...new Set(bought.filter((s) => (s.package_group_id || s.id) === id).map((s) => s.payment_id))].map((p) => payments.get(p)).filter((p) => p && !isFee(p));
      const paid = own.filter((p) => PAID.includes(p.status));
      const sum = paid.reduce((total, p) => total + paise(sessionPriceOf(p)), 0);
      if (wanted.has(id)) paidFor.set(id, sum);
      if (!(sum > 0) && (paid.length || own.some((p) => p.status === 'refunded'))) knownFree.add(id);
    }
  }

  const waits = (s) => live(s) && shareOf(s).waits;
  /** Why it waits, in the words Finance reads, or null. */
  const waitReason = (s) => (!waits(s) ? null : shareOf(s).noPrice ? NO_PRICE : NO_RATE);
  const isWaiting = (s) => isPayable(s) && !isPaidCommission(historyOf(s)) && waits(s);
  const therapist = (s) => r2(shareOf(s).amount);
  /** What the rates alone give, for a session whose own amounts were replaced by hand. */
  const byRate = (s) => r2(computeSessionDoctorWallet({ ...s, therapist_commission: null }, rateOf(s), null, hint(s, flags.isFirstSession(s))));

  /** Why a couple's session pays one person's rate, for the page that shows both; null when it does not, or when its amount was typed. */
  const rateReason = (s) => {
    const [sheet, row] = [rateOf(s), historyOf(s)];
    if (!couplesOwn.has(s.id) || isPackageSessionLike(s) || !live(s) || !(sheet || isPaidCommission(row))) return null;
    if (isManualCommission(row) || num(s.therapist_commission) > 0) return null;
    // Only where the amount is that rate: a row settled at another one, or a sheet without it, is not explained by it.
    const [first, next] = [num(sheet?.doctor_commission_first_session), num(sheet?.doctor_commission_followup)];
    const one = isFirst(s) ? first || next : next || first;
    if (!(one > 0) || therapist(s) !== r2(Math.min(one, num(s.price)))) return null;
    if (!isCoupleSession(s)) return fromOldSystem(s) ? RATE_REASONS.old : RATE_REASONS.off;
    const asked = hint(s, isFirst(s));
    return !isPaidCommission(row) && !(num(coupleRateOf(sheet, asked)) > 0) && coupleFollowupOf(sheet, asked) === null ? RATE_REASONS.none : null;
  };

  /** Koott's share where the money came in, with ₹0 for a therapist whose rate is not known. */
  const left = (s) => {
    const price = num(s.price);
    if (price <= 0) return 0;
    const purchase = s.package_group_id ? purchases.get(s.package_group_id) : null;
    if (!purchase) return r2(price - therapist(s));
    // One session normally carries the whole price; where several do, they share the cost by price.
    const paid = purchase.filter((x) => num(x.price) > 0);
    const cost = purchase.reduce((sum, x) => sum + paise(therapist(x)), 0);
    const total = paid.reduce((sum, x) => sum + paise(x.price), 0);
    let before = 0;
    for (const x of paid) {
      const upTo = before + paise(x.price);
      if (x.id === s.id) return (paise(price) - (Math.round((cost * upTo) / total) - Math.round((cost * before) / total))) / 100;
      before = upTo;
    }
    return r2(price - therapist(s));
  };

  /** One of the package waits, or only Koott's part of it is entered: then each session is an even part of the price. */
  const isEven = (s) => inPurchase(s).some((x) => { const { waits: held, byKoott } = shareOf(x); return held || byKoott; });
  const isUndecided = (s) => waits(s) || Boolean(s.package_group_id && purchases.get(s.package_group_id)?.some(waits));
  const koott = (s) => (isUndecided(s) ? 0 : left(s));
  const undecided = (s) => (isUndecided(s) ? left(s) : 0);

  const packageType = (s) => {
    if (!isPackageSessionLike(s)) return null;
    const plan = planById.get(s.package_id);
    const count = Math.max(1, parseInt(s.session_count, 10) || 1);
    if (isCoupleSession(s) && count > 1) return `couple_package_${count}`;
    return plan?.package_type || `package_${count}`;
  };

  /** Koott's share, in paise, of one session of a package: the package's share spread evenly. */
  const packageShare = (s) => {
    const count = Math.max(1, parseInt(s.session_count, 10) || 1);
    const purchase = inPurchase(s);
    const own = Math.max(0, purchase.findIndex((x) => x.id === s.id));
    // Corrections by hand used to replace the session's price too, so a price equal to the
    // corrected amount says nothing about what the package cost.
    const untouched = purchase.filter((x) => !(isManualCommission(historyOf(x)) && paise(x.price) === paise(historyOf(x).session_amount)));
    const priced = untouched.filter((x) => num(x.price) > 0);
    const parts = Math.max(count, purchase.length);
    if (s.package_group_id && priced.length === 1) {
      const price = paise(priced[0].price);
      // The whole price was already settled on one session, before it was spread over them all.
      if (parts > 1 && purchase.some((x) => x.id !== s.id && isPaidCommission(historyOf(x)) && !isManualCommission(historyOf(x))
        && paise(historyOf(x).session_amount) >= price)) return 0;
      const booked = purchase.reduce((sum, x) => sum + paise(isManualCommission(historyOf(x)) ? byRate(x) : therapist(x)), 0);
      const toBook = (parts - purchase.length) * paise(byRate({ ...s, package_session_number: 2 }));
      // What the others' rows give Koott stays there, so that all of them add up to the price.
      const kept = purchase.filter((x) => x.id !== s.id && !isManualCommission(historyOf(x)) && usesRow(x));
      const theirs = kept.reduce((sum, x) => sum + paise(storedAmount(historyOf(x))) - paise(therapist(x)), 0);
      return part(price - booked - toBook - theirs, parts - kept.length, Math.max(0, purchase.filter((x) => !kept.includes(x)).findIndex((x) => x.id === s.id))); // below zero: sold at a loss
    }
    if (priced.length > 1 && num(s.price) > 0) return paise(s.price) - paise(therapist(s));
    // No price to go by (an old package without one, or without its purchase): Koott's share as set.
    const sheet = rateOf(s);
    const set = sheet?.commission_amounts && typeof sheet.commission_amounts === 'object' ? sheet.commission_amounts : {};
    const total = paise(set[packageType(s)] ?? set[`package_${count}`] ?? set.package ?? sheet?.commission_amount_package);
    if (total > 0) return part(total, parts, own);
    return Math.max(0, Math.round(paise(s.price) / count) - paise(therapist(s)));
  };

  /** The amount of a session that waits: its price, or an even part of its package's. */
  const amountOf = (s) => {
    const count = Math.max(1, parseInt(s.session_count, 10) || 1);
    return (isPackageSessionLike(s) && count > 1 ? evenPart(s) : paise(s.price)) / 100;
  };

  const spreads = (s) => isPackageSessionLike(s) && (parseInt(s.session_count, 10) || 1) > 1;
  /** Does its ledger row say what it is worth? Not the system's row for one of a package that has to be spread now. */
  const usesRow = (s) => {
    const row = historyOf(s);
    if (!row) return false;
    // ₹0 is an amount, nothing stored is not
    if ((storedAmount(row) !== null && (isPaidCommission(row) || isManualCommission(row))) || !spreads(s)) return true;
    // A row that already spreads the package (production saves them so) stays as it is, also at a
    // loss; one with the whole price on one session, or without an amount, is spread now.
    const purchase = s.package_group_id ? purchases.get(s.package_group_id) || [] : [];
    const whole = !!s.package_group_id && num(row.session_amount) >= num(s.price) && num(s.price) > 0 && purchase.filter((x) => num(x.price) > 0).length < 2;
    return !(isEmptyRow(s, row) || whole || num(row.session_amount) <= 0 || (!s.package_group_id && num(row.commission_amount) < 0));
  };

  const line = (s) => {
    if (waits(s)) return { amount: amountOf(s), therapist: null, koott: null };
    const row = historyOf(s);
    const share = therapist(s);
    const stored = storedAmount(row);
    const kept = stored !== null && (isPaidCommission(row) || isManualCommission(row));
    if (!kept && spreads(s)) {
      // The share of one that waits is not known, so it is not in Koott's here.
      if (isEven(s)) return { amount: evenPart(s) / 100, therapist: share, koott: (evenPart(s) - paise(share)) / 100 };
      if (!usesRow(s)) {
        const extra = packageShare(s);
        return { amount: (paise(share) + extra) / 100, therapist: share, koott: extra / 100 };
      }
    }
    if (row) {
      const amount = stored ?? (num(s.price) || share);
      return { amount: r2(amount), therapist: share, koott: r2(amount - share) };
    }
    const amount = num(s.price) || share;
    return { amount: r2(amount), therapist: share, koott: r2(amount - share) };
  };

  return { history: historyOf, ledger, payee, isCouple: (s) => couplesOwn.has(s.id), rateReason, countsFor, isFirst, hint, isClientFirst: (s) => flags.firstSessionIds.has(s.id), isPackageFirst: (s) => isPackageSessionLike(s) && flags.isFirstSession(s), therapist, noRate: (s) => shareOf(s).noRate, waits, waitReason, isWaiting, undecided, koott, line, packageType, rate: rateOf };
}

/** What a session row says about waiting, the same on every screen. */
const waitFields = (money, s) => ({ waits_for_rate: money.isWaiting(s), wait_reason: money.waitReason(s) });

/**
 * Of these sessions, the ids of those that wait although the system wrote a ledger row for them: the lists
 * that read only the ledger would show Koott's share as ₹0. The sessions are read again, whole.
 */
async function waitingRows(sessions, history) {
  const asked = sessions.filter((s) => {
    const row = history.get(s.id);
    return row && rowCounts(s, row) && !isPaidCommission(row) && !isManualCommission(row)
      && (isPackageSessionLike(s) || [0, num(row.session_amount)].includes(koottShare(row)));
  });
  if (!asked.length) return new Set();
  const rows = await rowsFor('sessions', `${SIBLING_COLUMNS}, created_at`, 'id', asked.map((s) => s.id));
  const money = await loadSessionMoney(rows);
  return new Set(rows.filter(money.waits).map((s) => s.id));
}

module.exports = {
  NO_RATE, NO_PRICE, waitFields, waitingRows,
  PAYABLE_STATUSES, NOT_DUE_STATUSES, isPayable, loadSessionMoney, loadRates, loadHistory, rowCounts, koottShare, withPaidSessions, rowsFor, r2, num, paise,
};
