/**
 * A therapist's price and plans (`packages`) when staff save the therapist (story 5.8). Three rules:
 *
 *   · A plan for a couple never becomes one person's, nor the other way round. A new one is typed by what
 *     staff say it is (package_type); one that is only named a couple's is refused, not guessed.
 *   · The plan for a single session follows the therapist's price. It follows from the old price, or from ₹0,
 *     which is no price: such a plan cannot be booked. A plan at any other price may be meant, one in another
 *     currency is not ours to work out, and one that is switched off is of the past: those stay, and staff
 *     are told. So does one that the same save adds or gives another price. Nothing is changed while the therapist's price stays the same: a plan of ₹0 is then only named.
 *   · The price and all plans of one save are written together, or none of them (0094, save_therapist_plans).
 *   · A plan that a client bought, booked with or ordered is never deleted, only switched off: decided in the
 *     database, in the same step (0097).
 *
 * What somebody other than Admin enters is a suggestion first (utils/priceSuggestions.js, story 5.3).
 *
 * Only `packages` and the therapist's own price are written. What a client bought or booked has its own amount.
 */
const { supabaseAdmin } = require('../config/supabase');
const { UUID_RE } = require('./staffRoles');

const forCouple = (text) => /couple|cpl/i.test(String(text || ''));
const UNCLEAR = { message: 'Is this plan for a couple or for one person? Please choose its type. Nothing was saved.', code: 'PLAN_KIND_UNCLEAR' };
const OTHER_KIND = { message: 'A plan for a couple can’t become a plan for one person, or the other way round. Nothing was saved. Please add a new plan instead.', code: 'PLAN_KIND_CHANGED' };
const NOT_A_PRICE = { message: 'The price must be in whole rupees, such as 1500. Nothing was saved.', code: 'PRICE_NOT_A_NUMBER' };
const PLAN_GONE = { status: 409, message: 'One of these plans is no longer there. Nothing was saved. Please reload the page.', code: 'PLAN_GONE' };
const PRICE_CHANGED = { status: 409, message: 'Someone else changed this price just now. Nothing was saved. Please reload the page.', code: 'PRICE_CHANGED' };
const PLAN_OF_ANOTHER = { status: 400, message: 'One of these plans belongs to another therapist. Nothing was saved. Please reload the page.', code: 'PLAN_OF_ANOTHER' };
const KEPT_AND_DELETED = { status: 400, message: 'A plan can’t be changed and deleted in the same save. Nothing was saved. Please reload the page.', code: 'PLAN_KEPT_AND_DELETED' };
const NO_PLAN_ID = { status: 400, message: 'It is not clear which plan to delete. Nothing was saved. Please reload the page.', code: 'INVALID_PLAN_ID' };
const NOT_SAVED = { status: 500, message: 'The price and the plans could not be saved. Nothing was saved. Please try again.', code: 'PLANS_NOT_SAVED' };
const NO_FUNCTION = { status: 503, message: 'The price and the plans can’t be saved yet, because an update of the database is missing. Nothing was saved. Please tell the technical team.', code: 'DATABASE_UPDATE_NEEDED' };
const NOT_CERTAIN = { status: 500, message: 'It is not certain that the price and the plans were saved. Nothing else was saved. Please reload the page and look.', code: 'PLANS_NOT_CERTAIN' };

/** { type } of a new plan, or { refused }. `plain` is what it is when it is not a couple's. */
function newPlanType({ package_type: said, name }, count, plain) {
  if (forCouple(said)) return { type: count > 1 ? `couple_package_${count}` : 'couple' };
  if (!said && forCouple(name)) return { refused: UNCLEAR };
  return { type: plain };
}

/**
 * A price as staff send it: { value } in whole rupees, null for an empty one; or { refused }. The one reader
 * for the therapist's price and for every plan's. `stored`: that price sent back unchanged is always fine,
 * also with paise from the old system.
 */
function priceInput(price, stored = null) {
  const text = price === null || price === undefined ? '' : String(price).trim();
  if (text === '') return { value: null };
  if (/^\d+(\.0+)?$/.test(text)) return { value: Number(text) };
  return /^\d+\.\d+$/.test(text) && stored !== null && Number(text) === Number(stored) ? { value: Number(text) } : { refused: NOT_A_PRICE };
}

/**
 * What staff sent for the plans of a stored therapist, checked before anything is saved: { plans, notSaved },
 * or { refused }. `plans` is for savePlans; `notSaved` are lines for staff. `validity`: pkg → days or null.
 */
function readPlans(sent, stored, validity) {
  const byId = new Map(stored.map((p) => [String(p.id), p]));
  const plans = [];
  const notSaved = [];
  for (const pkg of sent) {
    if (!pkg || typeof pkg !== 'object') continue;
    const isStored = pkg.id && !String(pkg.id).startsWith('pkg-'); // the form's own number for a new one
    const old = isStored ? byId.get(String(pkg.id)) : null;
    if (isStored && !old) return { refused: PLAN_GONE };
    const price = priceInput(pkg.price, old?.price);
    if (price.refused) return { refused: price.refused };
    const sessions = Number.isInteger(Number(pkg.sessions)) && Number(pkg.sessions) > 0 ? Number(pkg.sessions) : null;
    const count = sessions || Number(old?.session_count) || 1;
    const plain = count > 1 ? `package_${count}` : 'individual';
    const plan = { ...(pkg.name && { name: String(pkg.name) }), ...(price.value > 0 && { price: price.value }), ...(sessions && { session_count: sessions }), ...(validity.has(pkg) && { validity_days: validity.get(pkg) }) };
    if (!old) {
      const { type, refused } = newPlanType(pkg, count, plain);
      if (refused) return { refused };
      if (plan.name && plan.price && sessions) plans.push({ ...plan, package_type: type });
      else notSaved.push(`Not saved: ${plan.name ? `“${plan.name}”` : 'a new plan'}. A new plan needs a name, a price and a number of sessions.`);
      continue;
    }
    const said = pkg.package_type;
    if (said && old.package_type && forCouple(said) !== forCouple(old.package_type)) return { refused: OTHER_KIND };
    // A stored type that isn't a plain therapy pack (couple, psychiatry, Wix-era `package`) is kept; plain
    // `package_<n>` / `individual` rows are typed from their session count (3.14, H68). One without a type
    // gets what staff say it is; one that is only named a couple's stays without. A save that says neither
    // the sessions nor the type changes no type.
    if (!sessions && !said) { /* the type stays */ } else if (!old.package_type) {
      if (said || !forCouple(`${pkg.name || ''} ${old.name || ''}`)) plan.package_type = newPlanType({ package_type: said }, count, plain).type;
    } else if (/^(package_\d+|individual)$/.test(old.package_type)) plan.package_type = plain;
    if (price.value === null || price.value > 0 || !(Number(old.price) > 0)) { /* nothing to say */ } else notSaved.push(`Not saved: ₹0 for “${plan.name || old.name || 'a plan'}”. A plan needs a price.`);
    plans.push({ id: old.id, ...plan });
  }
  return { plans, notSaved };
}

/**
 * `deletePlanIds` of a save: the plans to delete, by their ids and no others. → { remove }, or { refused }.
 * `sent`: the ids of the plans that the same save changes, `stored`: this therapist's plans. One that is no
 * longer there counts as done.
 */
async function readRemoval(ids, sent, stored) {
  if (ids === undefined || ids === null) return { remove: [] };
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string' && UUID_RE.test(x))) return { refused: NO_PLAN_ID };
  const wanted = [...new Set(ids.map((x) => x.toLowerCase()))];
  if (wanted.some((x) => sent.includes(x))) return { refused: KEPT_AND_DELETED };
  const mine = new Set(stored.map((p) => p.id));
  const others = wanted.filter((x) => !mine.has(x));
  if (others.length) {
    const { data, error } = await supabaseAdmin.from('packages').select('id').in('id', others);
    if (error) throw error;
    if (data.length) return { refused: PLAN_OF_ANOTHER };
  }
  return { remove: wanted.filter((x) => mine.has(x)) };
}

const called = (name) => (String(name || '').trim() ? `“${String(name).trim()}”` : 'A plan without a name');
/** What became of the plans to delete, one sentence each. `removed`: from 0097. */
const removedLines = (removed = []) => removed.map(({ name, result, why, was_on }) => {
  if (result === 'deleted') return `${called(name)} was deleted.`;
  if (!was_on) return `${called(name)} was switched off before and stays that way. Clients keep what they bought or ordered.`;
  if (why === 'bought') return `${called(name)} was booked or bought before, so it was switched off instead of deleted. Clients keep what they bought.`;
  return `An order for ${String(name || '').trim() ? called(name) : 'a plan without a name'} was started but not paid, so it was switched off instead of deleted. If the client still pays, the order counts.`;
});

/** Is 0097 there? Without it an approved deletion would delete what clients bought. → null, or { refused }. */
async function cannotRemove() {
  const { error } = await supabaseAdmin.rpc('take_plans_away', { p_therapist: null, p_ids: [] });
  return error ? unsaved(error) : null;
}

/**
 * Does this code say that nothing was saved? One of the database or its API does, but not one of a lost
 * connection: that can go after the save was complete, and before anybody was told. In doubt: not certain.
 */
const savedNothing = (code) => /^(PGRST(?!00[01]$)\w+|(?!08|57P0|40003)(?=.*\d)[0-9A-Z]{5})$/.test(code || '');

/** What a failed save means: { refused }. */
function unsaved(error) {
  if (['PGRST202', '42883'].includes(error.code)) {
    console.error('❌ [ADMIN] Price and plans not saved: the database lacks migration 0094_price_and_plans_together or 0097_bought_plans_stay');
    return { refused: NO_FUNCTION };
  }
  console.error('❌ [ADMIN] Price and plans not saved:', error.code || 'no answer');
  return { refused: savedNothing(error.code) ? NOT_SAVED : { ...NOT_CERTAIN, maybe: true } };
}

/**
 * Saves the price and the plans together. → { plans, removed } (plans: those for a single session, see 0094), or { refused }:
 * nothing was saved, or, when the connection was lost (`refused.maybe`), it is not known.
 */
async function savePlans(psychologistId, { price = null, plans = null, remove = [] }) {
  const what = { p_therapist: psychologistId, p_price: price, p_plans: plans };
  const { data, error } = remove.length
    ? await supabaseAdmin.rpc('save_and_remove_plans', { ...what, p_remove: remove })
    : await supabaseAdmin.rpc('save_therapist_plans', { ...what, p_delete: [] });
  if (error) return unsaved(error);
  if (!data?.saved) return { refused: { price_changed: PRICE_CHANGED, plan_gone: PLAN_GONE, plan_of_another: PLAN_OF_ANOTHER }[data?.reason] || NOT_SAVED };
  return { plans: data.plans, removed: data.removed || [] };
}

const amount = (n) => Number(n || 0).toLocaleString('en-IN');
const inRupees = (p) => !p.currency || String(p.currency).toUpperCase() === 'INR';

/** What staff read after a save with a price. */
function savedMessage(price, plans) {
  const changed = plans.filter((p) => p.changed).length;
  const said = ['Saved.'];
  if (changed) said.push(changed === 1 ? `The plan for a single session now costs ₹${amount(price)} too.` : `${changed} plans for a single session now cost ₹${amount(price)} too.`);
  for (const p of plans) {
    if (p.changed || p.chosen || (inRupees(p) && Number(p.price) > 0 && Number(p.price) === price)) continue;
    let why = 'It was not at the old price, so it may be meant. Please check it.';
    if (!inRupees(p)) why = 'It is not in rupees.';
    else if (forCouple(p.name)) why = 'Its name says that it is for a couple, but its type is for one person. Please check it.';
    else if (!(Number(p.price) > 0)) why = 'Nobody can book it like this. Please give it a price.';
    else if (!(price > 0)) why = 'The therapist has no price now, but this plan can still be booked.';
    said.push(`Not changed: “${p.name || 'Single Session'}” at ${inRupees(p) ? '₹' : `${p.currency} `}${amount(p.price)}. ${why}`);
  }
  return said.join(' ');
}

module.exports = { readRemoval, removedLines, cannotRemove, newPlanType, priceInput, readPlans, savePlans, savedMessage, savedNothing, forCouple };
