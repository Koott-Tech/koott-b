/**
 * Order of the therapist cards on the public site.
 *
 *   booking  /book-malayali-psychologists — the admin's group pattern, e.g.
 *            [A, B, C] or [A, B, B, C]. Each position shows the soonest-available
 *            therapist of that group not shown yet, so the card reserved for a
 *            group changes as slots are booked. The pattern repeats (unless
 *            switched off); everyone left — ungrouped therapists, groups not in the
 *            pattern, groups that ran out — follows by soonest availability.
 *   default  home page and condition / CMS pages — soonest availability first.
 *
 * Pinned first, on both lists (D11.1, migration 0056): therapists with a listing_priority lead,
 * lowest first, before the pattern and the availability order; everyone else follows as above.
 *
 * "Soonest availability" is the first bookable start in the next 21 days
 * (individual 50-min grid; psychiatrists on 15-min consults). Therapists with no
 * free slot go last; ties fall back to display_order, then name.
 *
 * Group membership never leaves the backend: the public endpoint returns only
 * therapist ids, their next free time and their availability windows.
 *
 * Availability windows (story 3.13, requirement 5; F2): each item's
 * `availability: { today, tomorrow, thisWeek }` is true when the therapist has at least one
 * bookable start on that IST day (today, tomorrow) or within the 7 IST days starting today
 * (thisWeek). They are worked out when the answer is built, from the IST day of that moment
 * (utils/istDate), so a snapshot computed before IST midnight never calls yesterday "today".
 * A therapist whose slots could not be read has all three false.
 */

const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { getBookableSlots } = require('./sessionSlots');
const { todayIst, addDaysYmd } = require('./istDate');

const PATTERN_KEY = 'therapist_listing_pattern';  // cms row — not in the public site-config whitelist
const WINDOW_DAYS = 21;
const CACHE_MS = 2 * 60 * 1000;
const MAX_POSITIONS = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READY_MSG = 'Therapist groups need the database update — run backend/supabase/RUN_PENDING.sql in the Supabase SQL editor.';

const assessmentEmail = () => (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
/** "This week": the 7 IST days starting today (02-listing §5 "within 7 days"). */
const WEEK_DAYS = 7;
const fullName = (t) => `${t.first_name || ''} ${t.last_name || ''}`.trim();
const missingPriority = (error) => error?.code === '42703' && /listing_priority/.test(error?.message || '');
const missingGroups = (error) => ['42P01', 'PGRST205', '42703'].includes(error?.code) || /therapist_group/.test(error?.message || '');

async function mapLimit(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

/** The therapists shown on koott.in (same filter as /api/public/psychologists, story 2.4). */
async function loadTherapists() {
  const run = (cols) => supabaseAdmin
    .from('psychologists')
    .select(cols)
    .eq('shown_on_site', true)
    .neq('email', assessmentEmail());
  const base = 'id, first_name, last_name, designation, display_order, is_active';
  let { data, error } = await run(`${base}, therapist_group_id, listing_priority`);
  // Before 0056 there is no listing_priority; before the groups update, no therapist_group_id.
  if (error && missingPriority(error)) ({ data, error } = await run(`${base}, therapist_group_id`));
  if (error && missingGroups(error)) ({ data, error } = await run(base));
  if (error) throw error;
  return data || [];
}

async function computeSnapshot() {
  const therapists = await loadTherapists();
  const from = todayIst();
  const to = addDaysYmd(from, WINDOW_DAYS);
  const next = new Map();
  const freeDays = new Map(); // therapist id → the IST days (YYYY-MM-DD) with at least one free start
  await mapLimit(therapists, 4, async (t) => {
    if (t.is_active === false) { // shown, but nobody can book them: no free time to offer
      next.set(t.id, null);
      freeDays.set(t.id, new Set());
      return;
    }
    const kind = /psychiatr/i.test(t.designation || '') ? 'psychiatry_15' : 'individual';
    try {
      const days = await getBookableSlots(t.id, from, to, kind);
      const first = days[0]?.slots?.[0];
      // slots = how many free starts are left on that first free day, so a card can say
      // "Today, 8:25 PM · +2 slots" without asking for the day's slots again.
      next.set(t.id, first
        ? { startsAt: first.startsAt, date: days[0].date, time: first.time, slots: days[0].slots.length }
        : null);
      freeDays.set(t.id, new Set(days.filter((d) => d.slots?.length).map((d) => d.date)));
    } catch (err) {
      console.error(`therapist listing: slots unavailable for ${t.id}:`, err.message);
      next.set(t.id, null);
      freeDays.set(t.id, new Set());
    }
  });
  return { therapists, next, freeDays };
}

// Next-availability for every therapist is a handful of queries each; cache it briefly.
let cache = { at: 0, value: null, pending: null };
function snapshot() {
  if (cache.value && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.value);
  if (!cache.pending) {
    cache.pending = computeSnapshot()
      .then((value) => { cache = { at: Date.now(), value, pending: null }; return value; })
      .catch((err) => { cache.pending = null; throw err; });
  }
  return cache.pending;
}
const invalidateListingCache = () => { cache = { at: 0, value: null, pending: null }; };

const byAvailability = (next) => (a, b) => {
  const na = next.get(a.id)?.startsAt;
  const nb = next.get(b.id)?.startsAt;
  if (na && nb && na !== nb) return na < nb ? -1 : 1;
  if (na && !nb) return -1;
  if (!na && nb) return 1;
  const oa = a.display_order ?? Number.MAX_SAFE_INTEGER;
  const ob = b.display_order ?? Number.MAX_SAFE_INTEGER;
  if (oa !== ob) return oa - ob;
  return fullName(a).localeCompare(fullName(b));
};

async function getListingPattern() {
  const { data, error } = await supabaseAdmin.from('cms').select('data, updated_at').eq('key', PATTERN_KEY).maybeSingle();
  if (error) throw error;
  const d = data?.data || {};
  return {
    pattern: Array.isArray(d.pattern) ? d.pattern.filter((g) => UUID_RE.test(String(g))) : [],
    repeat: d.repeat !== false,
    updatedAt: data?.updated_at || null,
  };
}

async function saveListingPattern(input = {}) {
  const pattern = Array.isArray(input.pattern) ? input.pattern.map(String) : null;
  if (!pattern) return { success: false, status: 400, message: 'The pattern must be a list of groups' };
  if (pattern.length > MAX_POSITIONS) return { success: false, status: 400, message: `Keep the pattern to ${MAX_POSITIONS} cards or fewer` };
  if (pattern.some((g) => !UUID_RE.test(g))) return { success: false, status: 400, message: 'Every card needs a group' };

  if (pattern.length) {
    const { data, error } = await supabaseAdmin.from('therapist_groups').select('id').in('id', [...new Set(pattern)]);
    if (error) {
      if (missingGroups(error)) return { success: false, status: 409, message: READY_MSG };
      throw error;
    }
    const known = new Set((data || []).map((g) => g.id));
    if (pattern.some((g) => !known.has(g))) return { success: false, status: 400, message: 'One of the groups no longer exists — reload and try again' };
  }

  const value = { pattern, repeat: input.repeat !== false };
  const { error } = await supabaseAdmin
    .from('cms')
    .upsert({ key: PATTERN_KEY, data: value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return {
    success: true,
    message: pattern.length ? 'Booking-page order saved' : 'Pattern cleared — the booking page shows the soonest-available therapists first',
    ...value,
  };
}

/** A pinned place (listing_priority >= 1), or null. */
const priorityOf = (t) => (Number.isInteger(t?.listing_priority) && t.listing_priority >= 1 ? t.listing_priority : null);

/**
 * Splits off the pinned therapists, lowest priority first (ties by name): { pinned, rest }.
 */
function splitPinned(therapists) {
  const pinned = therapists.filter((t) => priorityOf(t) !== null)
    .sort((a, b) => priorityOf(a) - priorityOf(b) || fullName(a).localeCompare(fullName(b)));
  return { pinned, rest: therapists.filter((t) => priorityOf(t) === null) };
}

/** Cards in order: [{ therapist, groupId, fromPattern }]; the pinned ones lead (D11.1). */
async function orderedCards(list) {
  const snap = await snapshot();
  const { pinned, rest } = splitPinned(snap.therapists);
  const out = await orderedRest(list, { ...snap, therapists: rest });
  return { ...out, cards: [...pinned.map((t) => ({ therapist: t, fromPattern: false })), ...out.cards] };
}

/** The unpinned cards: the booking pattern, or soonest availability. */
async function orderedRest(list, { therapists, next, freeDays }) {
  const sorted = [...therapists].sort(byAvailability(next));
  if (list !== 'booking') return { cards: sorted.map((t) => ({ therapist: t, fromPattern: false })), next, freeDays, applied: false };

  const { pattern, repeat } = await getListingPattern().catch(() => ({ pattern: [], repeat: true }));
  const present = new Set(therapists.map((t) => t.therapist_group_id).filter(Boolean));
  const usable = pattern.filter((g) => present.has(g));
  if (!usable.length) return { cards: sorted.map((t) => ({ therapist: t, fromPattern: false })), next, freeDays, applied: false };

  const queues = new Map();
  usable.forEach((g) => { if (!queues.has(g)) queues.set(g, sorted.filter((t) => t.therapist_group_id === g)); });
  const cards = [];
  const used = new Set();
  for (;;) {
    let took = false;
    for (const g of usable) {
      const q = queues.get(g);
      if (q.length) {
        const t = q.shift();
        cards.push({ therapist: t, fromPattern: true });
        used.add(t.id);
        took = true;
      }
    }
    if (!took || !repeat) break;
  }
  sorted.forEach((t) => { if (!used.has(t.id)) cards.push({ therapist: t, fromPattern: false }); });
  return { cards, next, freeDays, applied: true };
}

/**
 * { today, tomorrow, thisWeek } from the IST days with a free start, against `today` (IST
 * YYYY-MM-DD). A missing or empty set (slots not read) gives all three false.
 */
function availabilityWindows(days, today) {
  const free = days instanceof Set ? days : new Set(days || []);
  const has = (ymd) => free.has(ymd);
  let thisWeek = false;
  for (let i = 0; i < WEEK_DAYS && !thisWeek; i += 1) thisWeek = has(addDaysYmd(today, i));
  return { today: has(today), tomorrow: has(addDaysYmd(today, 1)), thisWeek };
}

/** Public: ids, next free time and availability windows. list = 'booking' | 'default'. */
async function listingOrder(list = 'default') {
  const { cards, next, applied, freeDays } = await orderedCards(list);
  const today = todayIst();
  return {
    list,
    patternApplied: applied,
    order: cards.map(({ therapist }) => ({
      id: therapist.id,
      nextAvailableAt: next.get(therapist.id)?.startsAt || null,
      slotsOnDay: next.get(therapist.id)?.slots ?? null,
      availability: availabilityWindows(freeDays?.get(therapist.id), today),
    })),
  };
}

/** Admin: the booking-page order with names and groups, for the pattern editor. */
async function listingPreview() {
  const { cards, next, applied } = await orderedCards('booking');
  let groups = new Map();
  const { data, error } = await supabaseAdmin.from('therapist_groups').select('id, name, color');
  if (!error) groups = new Map((data || []).map((g) => [g.id, g]));
  return {
    patternApplied: applied,
    cards: cards.map(({ therapist: t, fromPattern }, i) => {
      const g = groups.get(t.therapist_group_id);
      return {
        position: i + 1,
        id: t.id,
        name: fullName(t),
        designation: t.designation || '',
        groupName: g?.name || null,
        groupColor: g?.color || null,
        fromPattern,
        nextAvailableAt: next.get(t.id)?.startsAt || null,
      };
    }),
  };
}

module.exports = { listingOrder, listingPreview, getListingPattern, saveListingPattern, invalidateListingCache, availabilityWindows, splitPinned };
