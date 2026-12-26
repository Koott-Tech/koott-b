/**
 * HR suggests a price, Admin approves it (story 5.3, the user's decision of 26 December). Whoever is not
 * Admin or the superadmin changes no price: what they enter is kept in price_suggestions (0096), and what
 * clients see and pay stays the same until Admin approves. Everything else of the same form is saved as before.
 *
 *   refusedAtOnce(body, row)        is there a price in this form that can't even be suggested here, or no price at all?
 *   split(...)                      a checked save of a therapist → { items } to suggest, { plans } to save now
 *   suggest(therapist, user, items, plans)  keeps the items and saves the plans' other fields, together or not at all
 *   decide(id, user, approve, seen) in the database: approved and written in one step, or nothing (0096).
 *                                   `seen`: ids of the plans that Admin saw it would switch off (psychiatry only)
 *   list, sentence                  what staff read
 *
 * A price counts here as a plan's number of sessions does: ₹4,200 for 3 sessions is not ₹4,200 for 1.
 */
const { supabaseAdmin } = require('../config/supabase');
const { forCouple, savedNothing, cannotRemove } = require('./therapistPlans');
const { isMissingTable, namesFor, key } = require('./people');
const { pagedRows } = require('./listPaging');
const { UUID_RE } = require('./staffRoles');

const NO_UPDATE = { status: 503, message: 'Prices can’t be suggested or approved yet, because an update of the database is missing. Nothing was saved. Please tell the technical team.', code: 'DATABASE_UPDATE_NEEDED' };
const NOT_SAVED = { status: 500, message: 'The suggested price could not be saved. Nothing was saved. Please try again.', code: 'SUGGESTION_NOT_SAVED' };
const NOT_CERTAIN = { status: 500, message: 'It is not certain that the suggested price was saved. Nothing else was saved. Please reload the page and look.', code: 'SUGGESTION_NOT_CERTAIN' };
const PLAN_GONE = { status: 409, message: 'One of these plans is no longer there. Nothing was saved. Please reload the page.', code: 'PLAN_GONE' };
const ONLY_ADMIN = { status: 403, message: 'Only Admin can change this price. Nothing was saved.', code: 'PRICE_ONLY_ADMIN' };
const UNDECIDED = {
  gone: { status: 404, message: 'This suggestion is no longer there. Please reload the page.', code: 'SUGGESTION_GONE' },
  decided: { status: 409, message: 'Someone already decided this suggestion, or a newer one took its place. Please reload the page.', code: 'SUGGESTION_DECIDED' },
  price_changed: { status: 409, message: 'The price has changed since this was suggested, so it was not approved. Nothing was changed. Please refuse it, or ask for a new suggestion.', code: 'PRICE_CHANGED' },
  plans_changed: { status: 409, message: 'The plans that this switches off have changed. Nothing was approved. Please reload the page and look again.', code: 'PLANS_CHANGED' },
  plan_gone: { status: 409, message: 'This plan is no longer there, so nothing was approved. Please refuse the suggestion.', code: 'PLAN_GONE' },
};
const SWITCHED_OFF = { status: 409, message: 'This plan was switched off since this was suggested, so nothing was approved. Please refuse the suggestion.', code: 'PRICE_CHANGED' };
const DECISION_NOT_SAVED = { status: 500, message: 'This could not be saved. Nothing was changed. Please try again.', code: 'DECISION_NOT_SAVED' };
const DECISION_NOT_CERTAIN = { status: 500, message: 'It is not certain that this was saved. Please reload the page and look.', code: 'DECISION_NOT_CERTAIN' };

const missing = (error) => ['PGRST202', '42883'].includes(error?.code) || isMissingTable(error);
/** What a failed call means: { refused }, and `maybe` when it can have been saved all the same. */
function failed(error, what, notSaved, notCertain) {
  if (missing(error)) {
    console.error('❌ [ADMIN] Prices of HR: the database lacks migration 0096_price_suggestions (or 0094_price_and_plans_together)');
    return { refused: NO_UPDATE };
  }
  console.error(`❌ [ADMIN] ${what}:`, error.code || 'no answer');
  return { refused: savedNothing(error.code) ? notSaved : { ...notCertain, maybe: true } };
}

const num = (v) => (Number(v) > 0 ? Number(v) : null); // ₹0 is no price

// No form of the site sends these, and no approval could write them. `description`: the old therapist page
// reads a price in it when the therapist has none (utils/publicPsychologistFormat.js).
const COLUMNS = ['child_specialist_pricing', 'better_parent_pricing', 'psychiatrist_15min_price', 'psychiatrist_30min_price'];
// Every one of them, as it is written: which one counts depends on its order and its spaces.
const written = (text) => String(text || '').match(/Individual Session Price:\s*(?:[₹$]\s*)?(?:\d[\d,]*(?:\.\d+)?)?/gi) || [];
/** Does the new description change a price? Taken out altogether: only when it is the therapist's only price. */
const otherPrice = (next, row) => (next.length || !num(row.individual_session_price)) && JSON.stringify(next) !== JSON.stringify(written(row.description));

// What the columns hold: numeric(10,2) and integer. More could be suggested and never approved.
const [MAX_PRICE, MAX_SESSIONS] = [99999999, 2147483647];
const TOO_HIGH = { status: 400, message: 'This price is too high. The highest is ₹9,99,99,999. Nothing was saved.', code: 'PRICE_TOO_HIGH' };
const TOO_MANY = { status: 400, message: 'This number of sessions is too high. Nothing was saved.', code: 'TOO_MANY_SESSIONS' };
function tooLarge({ prices, sessions }) {
  if (prices.some((v) => Number(v) > MAX_PRICE)) return TOO_HIGH;
  return sessions.some((v) => Number(v) > MAX_SESSIONS) ? TOO_MANY : null;
}
const same = (a, b) => {
  const of = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : num(v) ?? (Number(v) === 0 ? null : v ?? null)); // '' and 0: none
  return of(a) === of(b);
};
function refusedAtOnce(body, row = {}) {
  if (COLUMNS.some((c) => body[c] !== undefined && !same(body[c], row[c]))) return ONLY_ADMIN;
  if (body.description !== undefined && otherPrice(written(body.description), row)) return ONLY_ADMIN;
  const plans = (Array.isArray(body.packages) ? body.packages : []).filter(Boolean);
  return tooLarge({ prices: [body.price, body.individual_session_price, ...plans.map((p) => p.price)], sessions: plans.flatMap((p) => [p.sessions, p.session_count]) });
}

const therapistItem = (price) => ({ kind: 'therapist_price', subject: 'therapist', package_id: null, plan: {}, new_value: { price: num(price) } });
const newPlanItem = ({ name, package_type, session_count, price, validity_days = null }) => ({
  kind: 'new_plan', subject: `new:${package_type}:${name.trim().toLowerCase()}`, package_id: null, plan: { name, package_type, validity_days }, new_value: { price, sessions: session_count },
});
const psychiatryItem = ({ price15, price30, bundles }, rows) => ({ kind: 'psychiatry_prices', subject: 'psychiatry', package_id: null, plan: { rows }, new_value: { price15, price30, bundles, configured: true } });

/**
 * A save of a stored therapist by somebody who may only suggest. `newPrice` and `plansSent` as read by
 * utils/therapistPlans.js, `stored`: the therapist's plans, `remove`: the ones to delete.
 */
function split({ psychologist, newPrice, plansSent, stored, remove }) {
  const items = [];
  const plans = [];
  const own = num(psychologist.individual_session_price);
  const wanted = newPrice ? num(newPrice.value) : own;
  if (wanted !== own) items.push(therapistItem(wanted));
  const byId = new Map(stored.map((p) => [p.id, p]));
  for (const { id, price, session_count, package_type, ...rest } of plansSent?.plans || []) {
    if (!id) { items.push(newPlanItem({ ...rest, price, session_count, package_type })); continue; }
    const old = byId.get(id);
    const [was, count] = [num(old.price), Number(old.session_count) || 1];
    const sessions = session_count || count;
    // The plan for a single session follows the therapist's price when that is approved: not suggested twice.
    const follows = wanted !== own && price === wanted && (was === null || was === own) && old.package_type === 'individual' && count === 1 && old.is_active !== false && !forCouple(old.name);
    const other = ((price && price !== was) && !follows) || sessions !== count;
    // The price and the number that are stored are never sent along: Admin can have changed them just now.
    plans.push({ id, ...rest, ...(package_type && sessions === count && { package_type }) });
    if (other) {
      items.push({
        kind: 'plan_price', subject: `plan:${id}`, package_id: id, new_value: { price: price || was, sessions },
        plan: { name: rest.name || old.name, package_type: sessions === count ? null : package_type || null, type: package_type || old.package_type },
      });
    }
  }
  for (const id of remove) {
    const old = byId.get(id);
    items.push({ kind: 'delete_plan', subject: `plan:${id}`, package_id: id, plan: { name: old.name, type: old.package_type }, new_value: { deleted: true } });
  }
  return { items, plans };
}

/** Is there a place for suggestions? Asked before a new therapist is made. → null, or what to answer. */
async function notReady() {
  const { error } = await supabaseAdmin.from('price_suggestions').select('id').limit(1);
  return error ? failed(error, 'Suggestions not readable', NOT_SAVED, NOT_SAVED).refused : null;
}

/** → { suggestions } as the site gets them, or { refused }. `suggestions` can be empty: all prices are so already. */
async function suggest(psychologistId, user, items, plans = []) {
  const { data, error } = await supabaseAdmin.rpc('suggest_prices', { p_therapist: psychologistId, p_by: user.id, p_items: items, p_plans: plans });
  if (error) return failed(error, 'Suggested price not saved', NOT_SAVED, NOT_CERTAIN);
  if (!data?.saved) return { refused: data?.reason === 'plan_gone' ? PLAN_GONE : NOT_SAVED };
  if (!data.ids.length) return { suggestions: [] };
  try {
    return { suggestions: await read(data.ids) };
  } catch (err) {
    console.error('❌ [ADMIN] Suggested price saved, but not read:', err.code || 'no answer');
    return { suggestions: [], unread: true };
  }
}

const planOf = async (planId) => {
  const { data, error } = await supabaseAdmin.from('packages').select('id, is_active').eq('id', planId).maybeSingle();
  if (error) throw error;
  return data;
};
/** Is the plan of this suggestion switched off? Then its price didn't have to change for a refusal. */
async function isOff(id) {
  const { data } = await supabaseAdmin.from('price_suggestions').select('package_id, old_value').eq('id', id).maybeSingle();
  return Boolean(data?.package_id) && data.old_value.active !== false && (await planOf(data.package_id).catch(() => null))?.is_active === false;
}

/** → { suggestion, plans, switchedOff, stays }, or { refused }. */
async function decide(id, user, approve, seen) {
  if (approve && seen !== undefined && seen !== null && !(Array.isArray(seen) && seen.every((x) => UUID_RE.test(String(x))))) return { refused: UNDECIDED.plans_changed };
  if (approve) {
    const { data: asked, error: unread } = await supabaseAdmin.from('price_suggestions').select('kind').eq('id', id).maybeSingle();
    if (unread) return failed(unread, 'Suggestion not read', DECISION_NOT_SAVED, DECISION_NOT_SAVED);
    const unable = asked?.kind === 'delete_plan' ? await cannotRemove() : null;
    if (unable) return unable;
  }
  const { data, error } = await supabaseAdmin.rpc('decide_price_suggestion', { p_id: id, p_approve: approve, p_by: user.id, p_switches_off: seen || null });
  if (error) return failed(error, 'Suggestion not decided', DECISION_NOT_SAVED, DECISION_NOT_CERTAIN);
  if (!data?.done) return { refused: data?.reason === 'price_changed' && await isOff(id) ? SWITCHED_OFF : UNDECIDED[data?.reason] || DECISION_NOT_SAVED };
  try {
    const suggestion = (await read([id]))[0] || null;
    // A plan that was to be deleted and is still there was bought or ordered (0097).
    const stays = approve && suggestion?.kind === 'delete_plan' && await planOf(suggestion.plan.id);
    return { suggestion, plans: data.plans, switchedOff: data.switched_off, stays: Boolean(stays) };
  } catch (err) {
    console.error('❌ [ADMIN] Suggestion decided, but not read:', err.code || 'no answer');
    return { suggestion: null, plans: data.plans, switchedOff: data.switched_off };
  }
}

/* ------------------------------------------------------- what staff read */

const pricing = ({ price15 = null, price30 = null, bundles = [] }) => ({ price15, price30, bundles });

async function shape(rows) {
  const open = rows.filter((r) => r.status === 'open').map((r) => r.id);
  const before = rows.map((r) => r.replaces).filter(Boolean);
  const [stands, earlier] = await Promise.all([
    open.length ? supabaseAdmin.rpc('price_suggestions_now', { p_ids: open }) : { data: [] },
    before.length ? supabaseAdmin.from('price_suggestions').select('id, kind, new_value, suggested_by, suggested_at').in('id', before) : { data: [] },
  ]);
  if (stands.error || earlier.error) throw stands.error || earlier.error;
  const current = new Map(stands.data.map((r) => [r.id, r]));
  const old = new Map(earlier.data.map((r) => [r.id, r]));
  const staff = [...rows, ...earlier.data].flatMap((r) => [r.suggested_by, r.decided_by]).filter(Boolean);
  const names = await namesFor([...staff.map((id) => ({ type: 'user', id })), ...rows.map((r) => ({ type: 'psychologist', id: r.psychologist_id }))]);
  const person = (id) => (id ? { id, name: names[key('user', id)]?.name || null } : null);
  return rows.map((r) => {
    const [was, now, psychiatry, plan] = [r.old_value, r.new_value, r.kind === 'psychiatry_prices', r.plan || {}];
    const first = old.get(r.replaces);
    return {
      id: r.id, kind: r.kind, status: r.status, outdated: current.get(r.id)?.outdated || false,
      therapist: { id: r.psychologist_id, name: names[key('psychologist', r.psychologist_id)]?.name || null },
      plan: ['plan_price', 'new_plan', 'delete_plan'].includes(r.kind)
        ? { id: r.package_id, name: plan.name || null, for_couple: forCouple(plan.type || plan.package_type), validity_days: plan.validity_days ?? null } : null,
      old_price: was.price ?? null, new_price: now.price ?? null, old_sessions: was.sessions ?? null, new_sessions: now.sessions ?? null,
      psychiatry: psychiatry ? { old: pricing(was), new: pricing(now) } : null,
      switches_off: current.get(r.id)?.switches_off || [],
      also_changes: (!current.get(r.id)?.outdated && current.get(r.id)?.also_changes) || [], // an outdated one can't be approved
      suggested_by: person(r.suggested_by), suggested_at: r.suggested_at, decided_by: person(r.decided_by), decided_at: r.decided_at || null,
      replaces: first ? { id: first.id, new_price: first.new_value.price ?? null, psychiatry: psychiatry ? pricing(first.new_value) : null, suggested_by: person(first.suggested_by), suggested_at: first.suggested_at } : null,
    };
  });
}

async function read(ids) {
  const { data, error } = await supabaseAdmin.from('price_suggestions').select('*').in('id', ids);
  if (error) throw error;
  return shape(ids.map((id) => data.find((r) => r.id === id)).filter(Boolean));
}

/** → { suggestions, total }, newest first; or { refused }. */
async function list({ status, therapist, paging }) {
  const { data, error, count } = await pagedRows((options) => {
    let query = supabaseAdmin.from('price_suggestions').select('*', options);
    if (status === 'open') query = query.eq('status', 'open');
    if (status === 'decided') query = query.neq('status', 'open');
    if (therapist) query = query.eq('psychologist_id', therapist);
    return query.order('suggested_at', { ascending: false }).order('id');
  }, paging);
  if (error && missing(error)) return failed(error);
  if (error) throw error;
  return { suggestions: await shape(data), total: count };
}

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const change = (was, now) => (was === null ? rupees(now) : `${rupees(was)} to ${rupees(now)}`);

const howMany = (n) => `${n} plan${n === 1 ? '' : 's'}`;
const switchesOff = (plans) => (plans.length ? `, and ${howMany(plans.length)} switched off (${plans.map((p) => `“${p.name}”`).join(', ')})` : '');

/** One suggestion in words, for the middle of a sentence. */
function inWords(s) {
  const name = `“${s.plan?.name || 'a plan'}”`;
  if (s.kind === 'therapist_price') return s.new_price === null ? `no price for a session any more, until now ${rupees(s.old_price)}` : `the price for a session, ${change(s.old_price, s.new_price)}`;
  if (s.kind === 'new_plan') return `the new plan ${name}, ${rupees(s.new_price)}`;
  if (s.kind === 'delete_plan') return `deleting the plan ${name}`;
  if (s.kind === 'psychiatry_prices') {
    const { price15, price30, bundles } = s.psychiatry.new;
    return `the psychiatry prices, ${rupees(price15)} for 15 minutes and ${rupees(price30)} for 30 minutes${bundles.map((b) => `, ${rupees(b.price)} for ${b.sessions} × 15 minutes`).join('')}${switchesOff(s.switches_off)}`;
  }
  const parts = [s.new_price !== s.old_price && change(s.old_price, s.new_price), s.new_sessions !== s.old_sessions && `${s.new_sessions} sessions instead of ${s.old_sessions}`];
  return `the plan ${name}, ${parts.filter(Boolean).join(', ')}`;
}

/** What HR reads after a save, or null when nothing waits for Admin. */
function sentence({ suggestions, unread }) {
  if (unread) return 'Saved. Admin has to approve the price first. Until then nothing changes for clients.';
  if (!suggestions.length) return null;
  const earlier = suggestions.some((s) => s.replaces) ? ' This takes the place of an earlier suggestion.' : '';
  return `Saved. Admin has to approve this first: ${suggestions.map(inWords).join('; ')}. Until then nothing changes for clients.${earlier}`;
}

module.exports = { refusedAtOnce, tooLarge, split, notReady, suggest, decide, list, sentence, inWords, howMany, therapistItem, newPlanItem, psychiatryItem, UNDECIDED, COLUMNS };
