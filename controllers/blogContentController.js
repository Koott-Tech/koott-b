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
 *   (all wrapped as { success, message, data }, 404 { success: false } when the slug is unknown)
 *
 * Only published posts are listed, newest first (published_at, then created_at).
 */
const { supabaseAdmin } = require('../config/supabase');

const ok = (res, message, data) => res.json({ success: true, message, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');

const POST_CARD_COLUMNS = 'id, slug, title, excerpt, featured_image_url, author_name, author_slug, tags, categories, read_time_minutes, published_at, modified_at, created_at, seo_title, seo_description';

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
});

const newestFirst = (a, b) => String(b.published_at || b.created_at || '').localeCompare(String(a.published_at || a.created_at || ''));
const byPosition = (a, b) => (a.display_position ?? 1e9) - (b.display_position ?? 1e9) || String(a.label).localeCompare(String(b.label));

async function publishedPosts(filter) {
  let q = supabaseAdmin.from('blogs').select(POST_CARD_COLUMNS).eq('status', 'published');
  q = filter(q);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).sort(newestFirst).map(postCard);
}

/** category_id -> number of published posts, from the link table. */
async function categoryCounts() {
  const { data: links, error } = await supabaseAdmin.from('blog_post_categories').select('blog_id, category_id');
  if (error) throw error;
  const ids = [...new Set((links || []).map((l) => l.blog_id))];
  if (!ids.length) return new Map();
  const { data: pub, error: e2 } = await supabaseAdmin.from('blogs').select('id').eq('status', 'published').in('id', ids);
  if (e2) throw e2;
  const live = new Set((pub || []).map((b) => b.id));
  const counts = new Map();
  (links || []).forEach((l) => { if (live.has(l.blog_id)) counts.set(l.category_id, (counts.get(l.category_id) || 0) + 1); });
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
    const { data: links, error: e2 } = await supabaseAdmin.from('blog_post_categories').select('blog_id').eq('category_id', cat.id);
    if (e2) throw e2;
    const ids = (links || []).map((l) => l.blog_id);
    const posts = ids.length ? await publishedPosts((q) => q.in('id', ids)) : [];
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
    const { data: posts, error: e2 } = await supabaseAdmin.from('blogs').select('author_slug').eq('status', 'published').not('author_slug', 'is', null);
    if (e2) throw e2;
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
 * The author and slug-keyed categories of one post, for GET /api/blogs/slug/:slug. Never
 * throws: before migration 0042 (or on any error) the post answers as it did before.
 * @returns {Promise<{ author: object|null, category_refs: Array<{slug,label,path}> }>}
 */
async function postExtras(blog) {
  const out = { author: null, category_refs: [] };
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

module.exports = {
  listCategories, getCategory, listAuthors, getAuthor, postExtras, postCard, authorOut, categoryOut,
};
