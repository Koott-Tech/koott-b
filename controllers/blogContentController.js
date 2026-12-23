/**
 * Public blog categories and authors (story 15.2, migration 0042), and the author / category
 * details added to a post. Everything here is what koott.in publishes: the live
 * /blog/categories/<slug> and /members-area/<slug>/profile pages and a post's byline. No
 * email, phone, login or internal id leaves through these answers: rows are copied field by
 * field into the shapes below.
 *
 *   GET /api/blogs/categories          { categories: [Category & { post_count }] }
 *   GET /api/blogs/categories/:slug    { category: Category & { post_count }, posts: [PostCard] }
 *   GET /api/blogs/authors             { authors: [Author & { post_count }] }
 *   GET /api/blogs/authors/:slug       { author: Author & { post_count }, posts: [PostCard] }
 *   PUT /api/blogs/admin/categories/:slug  (marketing) { topic_slug } → { category: Category }
 *                                      (story 6.4; clears koott-f's `blog` tag)
 *   (all wrapped as { success, message, data }, 404 { success: false } when the slug is unknown)
 *
 * Only published posts are listed, newest first (published_at, then created_at).
 */
const { supabaseAdmin } = require('../config/supabase');

const ok = (res, message, data) => res.json({ success: true, message, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');
const logger = require('../utils/logger');

const { selectOptional } = require('../utils/optionalColumns');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');

const POST_CARD_COLUMNS = ['id', 'slug', 'title', 'excerpt', 'featured_image_url', 'author_name', 'author_slug', 'tags', 'categories', 'read_time_minutes', 'published_at', 'modified_at', 'created_at', 'seo_title', 'seo_description'];
/** Card columns added by migration 0050 (story 6.4); a database before it answers without them. */
const POST_CARD_COLUMNS_0050 = ['is_editors_pick'];

/** A post as a list shows it. */
const postCard = (b) => ({
  id: b.id,
  slug: b.slug,
  title: b.title,
  excerpt: b.excerpt ?? null,
  featured_image_url: b.featured_image_url || null,
  author_name: b.author_name ?? null,
  author_slug: b.author_slug ?? null,
  tags: b.tags || [],
  categories: b.categories || [],
  read_time_minutes: b.read_time_minutes || 5,
  published_at: b.published_at || b.created_at || null,
  modified_at: b.modified_at ?? null,
  seo_title: b.seo_title ?? null,
  seo_description: b.seo_description ?? null,
  is_editors_pick: b.is_editors_pick === true, // story 6.4
});

const profilePath = (slug) => `/members-area/${encodeURIComponent(slug)}/profile`;

const authorOut = (a) => ({
  slug: a.slug,
  name: a.name,
  title: a.title ?? null,
  bio: a.bio ?? null,
  avatar_url: a.avatar_url ?? null,
  profile_path: profilePath(a.slug),
});

const categoryOut = (c) => ({
  slug: c.slug,
  label: c.label,
  description: c.description ?? null,
  display_position: c.display_position ?? null,
  cover_image_url: c.cover_image_url ?? null,
  seo_title: c.seo_title ?? null,
  seo_description: c.seo_description ?? null,
  path: `/blog/categories/${encodeURIComponent(c.slug)}`,
  topic_slug: c.topic_slug ?? null, // story 6.4: the blog topic it belongs to (blog_topics.slug)
});

const newestFirst = (a, b) => String(b.published_at || b.created_at || '').localeCompare(String(a.published_at || a.created_at || ''));
const byPosition = (a, b) => (a.display_position ?? 1e9) - (b.display_position ?? 1e9) || String(a.label).localeCompare(String(b.label));

/** The answer of a query, with an error instead of a throw (selectOptional reads it). */
const answerOf = (rows) => rows.then((data) => ({ data, error: null }), (error) => ({ data: null, error }));

/** Published cards, newest first. `ids`: only these posts. */
async function publishedPosts(filter, ids = null) {
  const query = (columns) => filter(supabaseAdmin.from('blogs').select(columns).eq('status', 'published')).order('id');
  const { data, error } = await selectOptional(
    (columns) => answerOf(ids ? fetchAllByIds(ids, (part) => query(columns).in('id', part)) : fetchAll(() => query(columns))),
    POST_CARD_COLUMNS, POST_CARD_COLUMNS_0050, '0050',
  );
  if (error) throw error;
  return (data || []).sort(newestFirst).map(postCard);
}

/** category_id -> number of published posts, from the link table. */
async function categoryCounts() {
  const links = await fetchAll(() => supabaseAdmin.from('blog_post_categories').select('blog_id, category_id').order('blog_id').order('category_id'), { key: ['blog_id', 'category_id'] });
  const pub = await fetchAllByIds(links.map((l) => l.blog_id), (part) => supabaseAdmin.from('blogs').select('id').eq('status', 'published').in('id', part).order('id'));
  const live = new Set(pub.map((b) => b.id));
  const counts = new Map();
  links.forEach((l) => { if (live.has(l.blog_id)) counts.set(l.category_id, (counts.get(l.category_id) || 0) + 1); });
  return counts;
}

const listCategories = async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('blog_categories').select('*');
    if (error) throw error;
    const counts = await categoryCounts();
    const categories = (data || []).map((c) => ({ ...categoryOut(c), post_count: counts.get(c.id) || 0 })).sort(byPosition);
    ok(res, 'Categories retrieved successfully', { categories });
  } catch (e) {
    console.error('blog categories:', e.message);
    fail(res, 500, 'Failed to fetch categories');
  }
};

const getCategory = async (req, res) => {
  try {
    const { data: cat, error } = await supabaseAdmin.from('blog_categories').select('*').eq('slug', req.params.slug).maybeSingle();
    if (error) throw error;
    if (!cat) return fail(res, 404, 'Category not found');
    const links = await fetchAll(() => supabaseAdmin.from('blog_post_categories').select('blog_id').eq('category_id', cat.id).order('blog_id'), { key: 'blog_id' });
    const posts = links.length ? await publishedPosts((q) => q, links.map((l) => l.blog_id)) : [];
    return ok(res, 'Category retrieved successfully', { category: { ...categoryOut(cat), post_count: posts.length }, posts });
  } catch (e) {
    console.error('blog category:', e.message);
    return fail(res, 500, 'Failed to fetch category');
  }
};

const listAuthors = async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('blog_authors').select('*');
    if (error) throw error;
    const posts = await fetchAll(() => supabaseAdmin.from('blogs').select('id, author_slug').eq('status', 'published').not('author_slug', 'is', null).order('id'));
    const counts = new Map();
    (posts || []).forEach((p) => counts.set(p.author_slug, (counts.get(p.author_slug) || 0) + 1));
    const authors = (data || []).map((a) => ({ ...authorOut(a), post_count: counts.get(a.slug) || 0 }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.slug.localeCompare(b.slug));
    ok(res, 'Authors retrieved successfully', { authors });
  } catch (e) {
    console.error('blog authors:', e.message);
    fail(res, 500, 'Failed to fetch authors');
  }
};

const getAuthor = async (req, res) => {
  try {
    const { data: a, error } = await supabaseAdmin.from('blog_authors').select('*').eq('slug', req.params.slug).maybeSingle();
    if (error) throw error;
    if (!a) return fail(res, 404, 'Author not found');
    const posts = await publishedPosts((q) => q.eq('author_slug', a.slug));
    return ok(res, 'Author retrieved successfully', { author: { ...authorOut(a), post_count: posts.length }, posts });
  } catch (e) {
    console.error('blog author:', e.message);
    return fail(res, 500, 'Failed to fetch author');
  }
};

/**
 * The author, reviewer and slug-keyed categories of one post, for GET /api/blogs/slug/:slug.
 * Never throws: before migration 0042 (or on any error) the post answers as it did before.
 * verified_by (story 6.4) is the reviewer (blogs.verified_by_slug) in the author's shape.
 * @returns {Promise<{ author: object|null, verified_by: object|null, category_refs: Array<{slug,label,path}> }>}
 */
async function postExtras(blog) {
  const out = { author: null, verified_by: null, category_refs: [] };
  try {
    if (blog.verified_by_slug) {
      const { data: v } = await supabaseAdmin.from('blog_authors').select('*').eq('slug', blog.verified_by_slug).maybeSingle();
      if (v) out.verified_by = authorOut(v);
    }
  } catch { /* the post answers verified_by null */ }
  try {
    if (blog.author_slug) {
      const { data: a } = await supabaseAdmin.from('blog_authors').select('*').eq('slug', blog.author_slug).maybeSingle();
      if (a) out.author = authorOut(a);
    }
    const { data: links } = await supabaseAdmin.from('blog_post_categories').select('category_id, position').eq('blog_id', blog.id);
    const ids = (links || []).map((l) => l.category_id);
    if (ids.length) {
      const { data: cats } = await supabaseAdmin.from('blog_categories').select('*').in('id', ids);
      const pos = new Map((links || []).map((l) => [l.category_id, l.position ?? 0]));
      out.category_refs = (cats || []).sort((x, y) => pos.get(x.id) - pos.get(y.id))
        .map((c) => ({ slug: c.slug, label: c.label, path: categoryOut(c).path }));
    }
  } catch { /* keep the post answer as before */ }
  return out;
}

/**
 * PUT /api/blogs/admin/categories/:slug (marketing; story 6.4, requirement 3): body
 * { topic_slug }: a blog_topics slug, or '' / null → null. An unknown topic 400, an unknown
 * category 404. Answers { category: Category }. Only topic_slug changes; the category's URL
 * and every other field stay. The route clears koott-f's `blog` tag.
 */
const updateCategoryTopic = async (req, res) => {
  try {
    const body = req.body || {};
    if (!Object.prototype.hasOwnProperty.call(body, 'topic_slug')) return fail(res, 400, 'topic_slug is required (a topic slug, or empty for none).');
    const raw = body.topic_slug === null ? '' : String(body.topic_slug).trim();
    let topicSlug = null;
    if (raw) {
      const { data: topic, error: te } = await supabaseAdmin.from('blog_topics').select('slug').eq('slug', raw).maybeSingle();
      if (te) throw te;
      if (!topic) return fail(res, 400, 'Unknown topic.');
      topicSlug = topic.slug;
    }
    const { data: cat, error } = await supabaseAdmin.from('blog_categories').select('id').eq('slug', req.params.slug).maybeSingle();
    if (error) throw error;
    if (!cat) return fail(res, 404, 'Category not found');
    const { data: rows, error: ue } = await supabaseAdmin.from('blog_categories')
      .update({ topic_slug: topicSlug }).eq('id', cat.id).select('*');
    if (ue) throw ue;
    return ok(res, 'Category updated successfully', { category: categoryOut((rows || [])[0] || { ...cat, slug: req.params.slug, topic_slug: topicSlug }) });
  } catch (e) {
    logger.error({ event: 'blog.category-topic-failed', code: e && e.code }, 'Saving a category topic failed');
    return fail(res, 500, 'Failed to update category');
  }
};

module.exports = {
  listCategories, getCategory, listAuthors, getAuthor, postExtras, postCard, authorOut, categoryOut,
  updateCategoryTopic, publishedPosts, byPosition,
};
