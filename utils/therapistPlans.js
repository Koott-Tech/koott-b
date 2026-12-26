/**
 * A therapist's price and plans (`packages`) when staff save the therapist (story 5.8). Three rules:
 *
 *   · A plan for a couple never becomes one person's, nor the other way round. A new one is typed by what
 *     staff say it is (package_type); one that is only named a couple's is refused, not guessed.
 *   · The plan for a single session follows the therapist's price. It follows from the old price, or from ₹0,
 *     which is no price: such a plan cannot be booked. A plan at any other price may be meant, one in another
 *     currency is not ours to work out, and one that is switched off is of the past: those stay, and staff
 *     are told. Nothing is changed while the therapist's price stays the same: a plan of ₹0 is then only named.
 *   · The price and all plans of one save are written together, or none of them (0094, save_therapist_plans).
 *
 * What somebody other than Admin enters is a suggestion first (utils/priceSuggestions.js, story 5.3).
 *
 * Only `packages` and the therapist's own price are written. What a client bought or booked has its own amount.
 */
const { supabaseAdmin } = require('../config/supabase');

const forCouple = (text) => /couple|cpl/i.test(String(text || ''));
const UNCLEAR = { message: 'Is this plan for a couple or for one person? Please choose its type. Nothing was saved.', code: 'PLAN_KIND_UNCLEAR' };
const OTHER_KIND = { message: 'A plan for a couple can’t become a plan for one person, or the other way round. Nothing was saved. Please add a new plan instead.', code: 'PLAN_KIND_CHANGED' };
const NOT_A_PRICE = { message: 'The price must be in whole rupees, such as 1500. Nothing was saved.', code: 'PRICE_NOT_A_NUMBER' };
const PLAN_GONE = { status: 409, message: 'One of these plans is no longer there. Nothing was saved. Please reload the page.', code: 'PLAN_GONE' };
const PRICE_CHANGED = { status: 409, message: 'Someone else changed this price just now. Nothing was saved. Please reload the page.', code: 'PRICE_CHANGED' };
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
    // gets what staff say it is; one that is only named a couple's stays without.
    if (!old.package_type) {
      if (said || !forCouple(`${pkg.name || ''} ${old.name || ''}`)) plan.package_type = newPlanType({ package_type: said }, count, plain).type;
    } else if (/^(package_\d+|individual)$/.test(old.package_type)) plan.package_type = plain;
    if (price.value === null || price.value > 0 || !(Number(old.price) > 0)) { /* nothing to say */ } else notSaved.push(`Not saved: ₹0 for “${plan.name || old.name || 'a plan'}”. A plan needs a price.`);
    plans.push({ id: old.id, ...plan });
  }
  return { plans, notSaved };
}

/**
 * Does this code say that nothing was saved? One of the database or its API does, but not one of a lost
 * connection: that can go after the save was complete, and before anybody was told. In doubt: not certain.
 */
const savedNothing = (code) => /^(PGRST(?!00[01]$)\w+|(?!08|57P0|40003)(?=.*\d)[0-9A-Z]{5})$/.test(code || '');

/**
 * Saves the price and the plans together. → { plans } (those for a single session, see 0094), or { refused }:
 * nothing was saved, or, when the connection was lost (`refused.maybe`), it is not known.
 */
async function savePlans(psychologistId, { price = null, plans = null, remove = [] }) {
  const { data, error } = await supabaseAdmin.rpc('save_therapist_plans', { p_therapist: psychologistId, p_price: price, p_plans: plans, p_delete: remove });
  if (error) {
    if (['PGRST202', '42883'].includes(error.code)) {
      console.error('❌ [ADMIN] Price and plans not saved: the database lacks migration 0094_price_and_plans_together (save_therapist_plans)');
      return { refused: NO_FUNCTION };
    }
    console.error('❌ [ADMIN] Price and plans not saved:', error.code || 'no answer');
    return { refused: savedNothing(error.code) ? NOT_SAVED : { ...NOT_CERTAIN, maybe: true } };
  }
  if (!data?.saved) return { refused: { price_changed: PRICE_CHANGED, plan_gone: PLAN_GONE }[data?.reason] || NOT_SAVED };
  return { plans: data.plans };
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

module.exports = { newPlanType, priceInput, readPlans, savePlans, savedMessage, savedNothing, forCouple };
