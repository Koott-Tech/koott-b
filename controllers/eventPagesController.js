const { supabaseAdmin } = require('../config/supabase');
const { successResponse, errorResponse } = require('../utils/helpers');
const { searchTerm, ilikeAny } = require('../utils/searchTerm');

/** An instant as an ISO string (UTC), or null. */
const isoOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};

/**
 * The event times and cancelled state staff save (story 6.4, requirement 5; migration 0050):
 * starts_at / ends_at (an ISO date-time, or '' / null for none; an end before the start 400)
 * and cancelled (true sets cancelled_at to now, or keeps the time it was first cancelled;
 * false clears it). existing is the stored row on an update (its times count when only one
 * is sent). → { fields } (only what the body sent) or { error }.
 */
function eventTimingFrom(body = {}, existing = {}) {
  const fields = {};
  for (const key of ['starts_at', 'ends_at']) {
    if (body[key] === undefined) continue;
    if (body[key] === null || body[key] === '') { fields[key] = null; continue; }
    const iso = typeof body[key] === 'string' ? isoOrNull(body[key]) : null;
    if (!iso) return { error: `${key === 'starts_at' ? 'Starts' : 'Ends'} must be a date and time.` };
    fields[key] = iso;
  }
  const start = fields.starts_at !== undefined ? fields.starts_at : isoOrNull(existing.starts_at);
  const end = fields.ends_at !== undefined ? fields.ends_at : isoOrNull(existing.ends_at);
  if (start && end && Date.parse(end) < Date.parse(start)) return { error: 'The event cannot end before it starts.' };
  if (body.cancelled !== undefined) {
    if (body.cancelled !== true && body.cancelled !== false) return { error: 'Cancelled must be true or false.' };
    fields.cancelled_at = body.cancelled ? (existing.cancelled_at || new Date().toISOString()) : null;
  }
  return { fields };
}

const mapRowToBackend = (row) => ({
  id: row.id,
  slug: row.slug,
  status: row.is_published ? 'published' : 'draft',
  seo_title: row.content?.seo_title || row.title || null,
  seo_description: row.content?.seo_description || null,
  canonical_url: row.content?.canonical_url || null,
  cms_data: row.content?.cms_data || {},
  created_at: row.created_at,
  updated_at: row.updated_at,
  // Additive (story 15.2): an event backed up from koott.in carries its title, dates and the
  // live page's details (content.wix_event); other event pages answer null here.
  title: row.title ?? null,
  starts_at: row.starts_at ?? null,
  ends_at: row.ends_at ?? null,
  event: row.content?.wix_event || null,
  // Story 6.4: cancelled by staff (migration 0050; false / null before it).
  cancelled: !!row.cancelled_at,
  cancelled_at: isoOrNull(row.cancelled_at),
});

const getPublicBySlug = async (req, res) => {
  try {
    const { slug } = req.params;
    const { preview } = req.query;

    let q = supabaseAdmin.from('event_pages').select('*').eq('slug', slug);
    if (!preview) q = q.eq('is_published', true);

    const { data: row, error } = await q.single();

    if (error) {
      if (error.code === 'PGRST116') {
        return res.status(404).json(errorResponse('Event page not found'));
      }
      if (String(error.message || '').includes('does not exist')) {
        return res.status(503).json(
          errorResponse('Event pages are not set up. Run backend/scripts/create-event-pages.sql in Supabase.')
        );
      }
      console.error('getPublicBySlug event_pages:', error);
      return res.status(500).json(errorResponse('Failed to load event page'));
    }

    res.set('Cache-Control', 'public, max-age=60, s-maxage=120');
    res.json(successResponse(mapRowToBackend(row), 'OK'));
  } catch (e) {
    console.error('getPublicBySlug', e);
    res.status(500).json(errorResponse('Failed to load event page'));
  }
};

const listPublic = async (req, res) => {
  try {
    const { limit = 24 } = req.query;
    const lim = Math.max(1, Math.min(parseInt(limit, 10) || 24, 100));

    const { data, error } = await supabaseAdmin
      .from('event_pages')
      .select('*')
      .eq('is_published', true)
      .order('updated_at', { ascending: false })
      .order('id')
      .limit(lim);

    if (error) {
      if (String(error.message || '').includes('does not exist')) {
        return res.status(503).json(
          errorResponse('Event pages are not set up. Run backend/scripts/create-event-pages.sql in Supabase.')
        );
      }
      console.error('listPublic event_pages:', error);
      return res.status(500).json(errorResponse('Failed to list event pages'));
    }

    res.set('Cache-Control', 'public, max-age=60, s-maxage=120');
    res.json(successResponse((data || []).map(mapRowToBackend), 'OK'));
  } catch (e) {
    console.error('listPublic event_pages', e);
    res.status(500).json(errorResponse('Failed to list event pages'));
  }
};

const listAdmin = async (req, res) => {
  try {
    const { page = 1, limit = 20, search = '' } = req.query;
    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const lim = parseInt(limit, 10);

    let q = supabaseAdmin
      .from('event_pages')
      .select('*', { count: 'exact' })
      .order('updated_at', { ascending: false })
      .order('id');

    if (searchTerm(search)) {
      q = q.or(ilikeAny(['slug', 'title'], searchTerm(search)));
    }

    const { data, error, count } = await q.range(offset, offset + lim - 1);

    if (error) {
      console.error('listAdmin event_pages:', error);
      return res.status(500).json(errorResponse('Failed to list event pages'));
    }

    res.json(
      successResponse({
        pages: (data || []).map(mapRowToBackend),
        pagination: {
          page: parseInt(page, 10),
          limit: lim,
          total: count || 0,
          totalPages: Math.ceil((count || 0) / lim),
        },
      })
    );
  } catch (e) {
    console.error('listAdmin event_pages', e);
    res.status(500).json(errorResponse('Failed to list event pages'));
  }
};

const getByIdAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabaseAdmin.from('event_pages').select('*').eq('id', id).single();

    if (error) {
      if (error.code === 'PGRST116') {
        return res.status(404).json(errorResponse('Event page not found'));
      }
      return res.status(500).json(errorResponse('Failed to load event page'));
    }
    res.json(successResponse(mapRowToBackend(data)));
  } catch (e) {
    res.status(500).json(errorResponse('Failed to load event page'));
  }
};

const slugify = (val) =>
  String(val || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

const createPage = async (req, res) => {
  try {
    const {
      slug: rawSlug,
      status = 'draft',
      seo_title,
      seo_description,
      canonical_url,
      cms_data = {},
    } = req.body;

    const slug = slugify(rawSlug);
    if (!slug) {
      return res.status(400).json(errorResponse('Valid slug is required'));
    }
    const timing = eventTimingFrom(req.body);
    if (timing.error) return res.status(400).json(errorResponse(timing.error));

    const { data: exists } = await supabaseAdmin.from('event_pages').select('id').eq('slug', slug).maybeSingle();
    if (exists) {
      return res.status(400).json(errorResponse('An event page with this slug already exists'));
    }

    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('event_pages')
      .insert({
        slug,
        title: seo_title || null,
        is_published: status === 'published',
        content: {
          seo_title: seo_title || null,
          seo_description: seo_description || null,
          canonical_url: canonical_url || null,
          cms_data: typeof cms_data === 'object' && cms_data !== null ? cms_data : {},
        },
        updated_at: now,
        ...timing.fields,
      })
      .select('*')
      .single();

    if (error) {
      console.error('createPage event_pages:', error);
      return res.status(500).json(errorResponse('Failed to create event page'));
    }

    res.status(201).json(successResponse(mapRowToBackend(data), 'Created'));
  } catch (e) {
    res.status(500).json(errorResponse('Failed to create event page'));
  }
};

const updatePage = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, seo_title, seo_description, canonical_url, cms_data } = req.body;

    const { data: existing, error: fe } = await supabaseAdmin.from('event_pages').select('*').eq('id', id).single();
    if (fe || !existing) {
      return res.status(404).json(errorResponse('Event page not found'));
    }

    const timing = eventTimingFrom(req.body, existing);
    if (timing.error) return res.status(400).json(errorResponse(timing.error));

    const currentContent = existing.content || {};
    const update = { updated_at: new Date().toISOString(), ...timing.fields };
    const contentUpdate = { ...currentContent };

    if (status !== undefined) update.is_published = status === 'published';
    if (seo_title !== undefined) {
      update.title = seo_title;
      contentUpdate.seo_title = seo_title;
    }
    if (seo_description !== undefined) contentUpdate.seo_description = seo_description;
    if (canonical_url !== undefined) contentUpdate.canonical_url = canonical_url;
    if (cms_data !== undefined) {
      contentUpdate.cms_data = typeof cms_data === 'object' && cms_data !== null ? cms_data : {};
    }
    
    update.content = contentUpdate;

    const { data, error } = await supabaseAdmin.from('event_pages').update(update).eq('id', id).select('*').single();

    if (error) {
      return res.status(500).json(errorResponse('Failed to update event page'));
    }
    res.json(successResponse(mapRowToBackend(data), 'Updated'));
  } catch (e) {
    res.status(500).json(errorResponse('Failed to update event page'));
  }
};

const deletePage = async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabaseAdmin.from('event_pages').delete().eq('id', id);
    if (error) {
      return res.status(500).json(errorResponse('Failed to delete'));
    }
    res.json(successResponse({ id }, 'Deleted'));
  } catch (e) {
    res.status(500).json(errorResponse('Failed to delete'));
  }
};

module.exports = {
  mapRowToBackend,
  eventTimingFrom,
  getPublicBySlug,
  listPublic,
  listAdmin,
  getByIdAdmin,
  createPage,
  updatePage,
  deletePage,
};
