/**
 * Saved views for the admin lists (admin redesign S2.3). Table admin_saved_views (0039).
 *
 *   GET    /api/admin/views?page=bookings
 *          → { page, shared: [SharedView], mine: [View] }
 *   POST   /api/admin/views        { page, name, filters, position? }
 *          → 201 View
 *   PATCH  /api/admin/views/:id    { name?, filters?, position? }   (at least one)
 *          → { view: View, mine: [View] }     mine = the page's views in their new order
 *   DELETE /api/admin/views/:id
 *          → { deleted: id }
 *
 *   View       { id, page, name, filters, position, created_at }
 *   SharedView { id: 'shared:<page>:<key>', page, name, filters, shared: true }
 *
 * Every answer is wrapped like the rest of the staff API: { success: true, data } or
 * { success: false, message }. A person only ever sees and changes their own views: every
 * query is scoped to req.user.id, and someone else's id answers 404 like a missing one.
 *
 * position orders "My views" (0 first). PATCH with a position moves the view there and
 * renumbers the page's other views 0..n-1, so a drag-and-drop reorder is one request.
 * Shared presets are fixed in code below and cannot be changed through this API.
 */
const { supabaseAdmin } = require('../config/supabase');
const { UUID_RE } = require('../utils/staffRoles');
const { isMissingTable } = require('../utils/people');

const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');

const PAGE_RE = /^[a-z0-9][a-z0-9_-]{0,59}$/;
const NAME_MAX = 60;
const FILTERS_MAX_BYTES = 4000;
const VIEWS_PER_PAGE_MAX = 50;
const POSITION_MAX = 10000;
const COLS = 'id, page, name, filters, position, created_at';
const NOT_SET_UP = 'Saved views are not set up yet. Run supabase/migrations/0039_admin_saved_views.sql.';

/**
 * Shared presets per page. filters use the list endpoint's own query parameters
 * (GET /api/admin/sessions/all, GET /api/admin/users).
 */
const SHARED_VIEWS = {
  bookings: [
    { key: 'upcoming', name: 'Upcoming', filters: { status: ['booked', 'rescheduled'], sort: 'scheduled_date', order: 'asc' } },
    { key: 'to-mark', name: 'To mark', filters: { status: ['pending'] } },
    { key: 'no-shows', name: 'No-shows', filters: { status: ['no_show'], sort: 'scheduled_date', order: 'desc' } },
    { key: 'completed', name: 'Completed', filters: { status: ['completed'], sort: 'scheduled_date', order: 'desc' } },
    { key: 'cancelled', name: 'Cancelled', filters: { status: ['cancelled'] } },
  ],
  users: [
    { key: 'clients', name: 'Clients', filters: { role: 'client' } },
  ],
};

const sharedFor = (page) => (SHARED_VIEWS[page] || []).map((v) => ({
  id: `shared:${page}:${v.key}`, page, name: v.name, filters: v.filters, shared: true,
}));

/* ------------------------------------------------------------ validation */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.getPrototypeOf(v) === Object.prototype;

function checkPage(page) {
  const p = typeof page === 'string' ? page.trim().toLowerCase() : '';
  return PAGE_RE.test(p) ? p : null;
}

/** Returns { value } or { error }. */
function checkName(name) {
  if (typeof name !== 'string') return { error: 'A name is required.' };
  const v = name.replace(/\s+/g, ' ').trim();
  if (!v) return { error: 'A name is required.' };
  if (v.length > NAME_MAX) return { error: `Keep the name to ${NAME_MAX} characters.` };
  return { value: v };
}

function checkFilters(filters) {
  if (!isPlainObject(filters)) return { error: 'filters must be an object.' };
  let json;
  try { json = JSON.stringify(filters); } catch (_) { return { error: 'filters must be plain JSON.' }; }
  if (Buffer.byteLength(json, 'utf8') > FILTERS_MAX_BYTES) return { error: 'These filters are too large to save.' };
  return { value: JSON.parse(json) };
}

function checkPosition(position) {
  if (!Number.isInteger(position) || position < 0 || position > POSITION_MAX) {
    return { error: `position must be a whole number from 0 to ${POSITION_MAX}.` };
  }
  return { value: position };
}

const isDuplicate = (e) => e && e.code === '23505';

/* --------------------------------------------------------------- queries */

async function myViews(userId, page) {
  const { data, error } = await supabaseAdmin.from('admin_saved_views').select(COLS)
    .eq('user_id', userId).eq('page', page)
    .order('position', { ascending: true }).order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

/** Put `id` at index `position` in the list and write the positions that changed (0..n-1). */
async function reorder(userId, views, id, position) {
  const list = views.filter((v) => v.id !== id);
  const moved = views.find((v) => v.id === id);
  if (moved) list.splice(Math.min(position, list.length), 0, moved);
  const writes = [];
  list.forEach((v, i) => {
    if (v.position !== i) {
      writes.push(supabaseAdmin.from('admin_saved_views').update({ position: i }).eq('id', v.id).eq('user_id', userId));
      v.position = i;
    }
  });
  const results = await Promise.all(writes);
  const failed = results.find((r) => r && r.error);
  if (failed) throw failed.error;
  return list;
}

/* -------------------------------------------------------------- handlers */

async function listViews(req, res) {
  const page = checkPage(req.query.page);
  if (!page) return fail(res, 400, 'Say which page: ?page=bookings');
  try {
    const mine = await myViews(req.user.id, page);
    return ok(res, { page, shared: sharedFor(page), mine });
  } catch (error) {
    if (isMissingTable(error)) return ok(res, { page, shared: sharedFor(page), mine: [], setupNeeded: true });
    console.error('[adminViews] list failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not load your saved views.');
  }
}

async function createView(req, res) {
  const b = req.body || {};
  const page = checkPage(b.page);
  if (!page) return fail(res, 400, 'page is required (letters, numbers, - and _).');
  const name = checkName(b.name);
  if (name.error) return fail(res, 400, name.error);
  const filters = checkFilters(b.filters === undefined ? {} : b.filters);
  if (filters.error) return fail(res, 400, filters.error);
  let position = null;
  if (b.position !== undefined && b.position !== null) {
    const p = checkPosition(b.position);
    if (p.error) return fail(res, 400, p.error);
    position = p.value;
  }
  try {
    const existing = await myViews(req.user.id, page);
    if (existing.length >= VIEWS_PER_PAGE_MAX) return fail(res, 400, `You can save up to ${VIEWS_PER_PAGE_MAX} views on a page. Delete one first.`);
    if (existing.some((v) => v.name.toLowerCase() === name.value.toLowerCase())) return fail(res, 409, 'You already have a view with this name.');
    const atEnd = existing.length ? Math.max(...existing.map((v) => v.position)) + 1 : 0;
    const { data, error } = await supabaseAdmin.from('admin_saved_views')
      .insert({ user_id: req.user.id, page, name: name.value, filters: filters.value, position: atEnd })
      .select(COLS).single();
    if (error) {
      if (isDuplicate(error)) return fail(res, 409, 'You already have a view with this name.');
      throw error;
    }
    let view = data;
    if (position !== null && position < existing.length) {
      const list = await reorder(req.user.id, [...existing, data], data.id, position);
      view = list.find((v) => v.id === data.id) || data;
    }
    return ok(res, view, 201);
  } catch (error) {
    if (isMissingTable(error)) return fail(res, 503, NOT_SET_UP);
    console.error('[adminViews] create failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not save the view.');
  }
}

function checkId(id) {
  if (typeof id === 'string' && id.startsWith('shared:')) return { status: 400, error: 'Shared views cannot be changed. Save a copy instead.' };
  if (!UUID_RE.test(String(id || ''))) return { status: 404, error: 'View not found.' };
  return null;
}

async function ownView(userId, id) {
  const { data, error } = await supabaseAdmin.from('admin_saved_views').select(COLS)
    .eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function updateView(req, res) {
  const bad = checkId(req.params.id);
  if (bad) return fail(res, bad.status, bad.error);
  const b = req.body || {};
  const patch = {};
  if (b.name !== undefined) {
    const n = checkName(b.name);
    if (n.error) return fail(res, 400, n.error);
    patch.name = n.value;
  }
  if (b.filters !== undefined) {
    const f = checkFilters(b.filters);
    if (f.error) return fail(res, 400, f.error);
    patch.filters = f.value;
  }
  let position = null;
  if (b.position !== undefined) {
    const p = checkPosition(b.position);
    if (p.error) return fail(res, 400, p.error);
    position = p.value;
  }
  if (!Object.keys(patch).length && position === null) return fail(res, 400, 'Nothing to change: send name, filters or position.');
  try {
    const view = await ownView(req.user.id, req.params.id);
    if (!view) return fail(res, 404, 'View not found.');
    let mine = await myViews(req.user.id, view.page);
    if (patch.name && mine.some((v) => v.id !== view.id && v.name.toLowerCase() === patch.name.toLowerCase())) {
      return fail(res, 409, 'You already have a view with this name.');
    }
    let updated = view;
    if (Object.keys(patch).length) {
      const { data, error } = await supabaseAdmin.from('admin_saved_views').update(patch)
        .eq('id', view.id).eq('user_id', req.user.id).select(COLS).single();
      if (error) {
        if (isDuplicate(error)) return fail(res, 409, 'You already have a view with this name.');
        throw error;
      }
      updated = data;
      mine = mine.map((v) => (v.id === view.id ? { ...v, ...data } : v));
    }
    if (position !== null) {
      mine = await reorder(req.user.id, mine, view.id, position);
      updated = mine.find((v) => v.id === view.id) || updated;
    }
    return ok(res, { view: updated, mine });
  } catch (error) {
    if (isMissingTable(error)) return fail(res, 503, NOT_SET_UP);
    console.error('[adminViews] update failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not change the view.');
  }
}

async function deleteView(req, res) {
  const bad = checkId(req.params.id);
  if (bad) return fail(res, bad.status, bad.error);
  try {
    const { data, error } = await supabaseAdmin.from('admin_saved_views').delete()
      .eq('id', req.params.id).eq('user_id', req.user.id).select('id');
    if (error) throw error;
    if (!data || !data.length) return fail(res, 404, 'View not found.');
    return ok(res, { deleted: req.params.id });
  } catch (error) {
    if (isMissingTable(error)) return fail(res, 503, NOT_SET_UP);
    console.error('[adminViews] delete failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not delete the view.');
  }
}

module.exports = { listViews, createView, updateView, deleteView, SHARED_VIEWS, checkFilters, checkName, checkPage };
