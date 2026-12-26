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
const SIBLING_COLUMNS = 'id, client_id, psychologist_id, status, session_type, session_count, package_id, package_group_id, package_session_number, price, therapist_commission';
/** Why a payout waits, in the words Finance reads. */
const NO_RATE = 'no rate entered';
const RATE_REASONS = {
  off: 'Couple, paid at the one-person rate: the couple’s rate was off when this was booked.',
  old: 'Couple, paid at the one-person rate, as in the old system.',
  none: 'Couple, paid at the one-person rate: the therapist has no couple’s rate.',
};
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
  // Only a single session follows the setting: not one that belongs to a purchase, or whose plan has more.
  const follows = (s) => !s.package_group_id && !(planById.get(s.package_id)?.session_count > 1);
  // What was set when it was booked says whether one booked on the site pays the couple's rate at all.
  const changes = alone.some(follows) ? await coupleRateChanges() : [];
  const lacks = (s) => ((opening || changes.length) && s.created_at === undefined) || (changes.length && s.booked_by === undefined);
  await readBooking(`created_at${changes.length ? ', booked_by' : ''}`, alone.filter(lacks));
  // Nobody is named on a row from before 0071: one that only its plan calls a couple's is the site's.
  const onSite = (s) => {
    const by = s.booked_by ?? booking.get(s.id)?.booked_by;
    return by ? by === 'website' : !(s[COUPLE] || saysCouple(s.session_type));
  };
  alone.forEach((s) => { if (!fromOldSystem(s)) s[COUPLE] = !(follows(s) && onSite(s) && !wasOn(changes, madeAt(s))); });

  const purchases = new Map(); // package_group_id → its sessions that were not given back
  for (const s of all) {
    if (!s.package_group_id || MONEY_BACK.includes(String(s.status || '').toLowerCase())) continue;
    if (!purchases.has(s.package_group_id)) purchases.set(s.package_group_id, []);
    purchases.get(s.package_group_id).push(s);
  }
  purchases.forEach((list) => list.sort((a, b) => (parseInt(a.package_session_number, 10) || 0) - (parseInt(b.package_session_number, 10) || 0)
    || String(a.id).localeCompare(String(b.id))));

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
  const hint = (s, first) => ({ isFirstSession: first, fromOldSystem: fromOldSystem(s) });
  /** Was the row written while no rate was entered? By the sheet of that moment; one changed in place since says nothing about it. */
  const writtenWithoutRate = (s, row, asked) => {
    const at = Date.parse(row?.created_at);
    if (!Number.isFinite(at)) return false;
    const [then] = (sheets[s.psychologist_id] || []).filter((d) => !(Date.parse(d.created_at) > at)).sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
    return !then || (then === rateOf(s) && Date.parse(then.updated_at) > at) || sessionShare({ ...s, therapist_commission: null }, then, null, asked).waits;
  };
  const shareOf = (s) => {
    const [row, asked] = [historyOf(s), hint(s, isFirst(s))];
    return sessionShare(s, rateOf(s), row, { ...asked, writtenWithoutRate: writtenWithoutRate(s, row, asked) });
  };
  const waits = (s) => live(s) && shareOf(s).waits;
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
    const purchase = (s.package_group_id && purchases.get(s.package_group_id)) || [s];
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
      return part(price - booked - toBook, parts, own); // below zero: sold at a loss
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
    if (!isPackageSessionLike(s) || count < 2) return r2(s.price);
    const purchase = (s.package_group_id && purchases.get(s.package_group_id)) || [s];
    const parts = Math.max(count, purchase.length);
    return part(purchase.reduce((sum, x) => sum + paise(x.price), 0), parts, Math.max(0, purchase.findIndex((x) => x.id === s.id))) / 100;
  };

  const line = (s) => {
    if (waits(s)) return { amount: amountOf(s), therapist: null, koott: null };
    const row = historyOf(s);
    const share = therapist(s);
    const stored = storedAmount(row); // ₹0 is an amount, nothing stored is not
    const kept = stored !== null && (isPaidCommission(row) || isManualCommission(row));
    if (!kept && isPackageSessionLike(s) && (parseInt(s.session_count, 10) || 1) > 1) {
      // A row that already spreads the package (production saves them so) stays as it is, also at a
      // loss; one with the whole price on one session, or without an amount, is spread now.
      const purchase = s.package_group_id ? purchases.get(s.package_group_id) || [] : [];
      const whole = !!s.package_group_id && num(row?.session_amount) >= num(s.price) && num(s.price) > 0 && purchase.filter((x) => num(x.price) > 0).length < 2;
      if (!row || isEmptyRow(s, row) || whole || num(row.session_amount) <= 0 || (!s.package_group_id && num(row.commission_amount) < 0)) {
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

  return { history: historyOf, ledger, payee, isCouple: (s) => couplesOwn.has(s.id), rateReason, countsFor, isFirst, hint, isClientFirst: (s) => flags.firstSessionIds.has(s.id), isPackageFirst: (s) => isPackageSessionLike(s) && flags.isFirstSession(s), therapist, noRate: (s) => shareOf(s).noRate, waits, isWaiting, undecided, koott, line, packageType, rate: rateOf };
}

/** What a session row says about waiting, the same on every screen. */
const waitFields = (money, s) => ({ waits_for_rate: money.isWaiting(s), wait_reason: money.waits(s) ? NO_RATE : null });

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
  NO_RATE, waitFields, waitingRows,
  PAYABLE_STATUSES, NOT_DUE_STATUSES, isPayable, loadSessionMoney, loadRates, loadHistory, rowCounts, koottShare, withPaidSessions, rowsFor, r2, num, paise,
};
