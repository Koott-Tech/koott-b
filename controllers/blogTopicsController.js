/**
 * The blog hub's five topics (story 6.4, requirement 3; Q22; migration 0050). A topic is a
 * layer over the Wix categories: blog_categories.topic_slug names it; a post belongs to a
 * topic when it is in any of that topic's categories.
 *
 *   GET /api/blogs/topics        { topics: [Topic] }   by sort_order
 *   GET /api/blogs/topics/:slug  { topic: Topic, posts: [PostCard] }   or 404
 *     Topic    { slug, label, sort_order, post_count, categories: [category slug] }
 *              post_count = published posts in any of its categories (each post once);
 *              categories in their display order
 *     PostCard as GET /api/blogs/categories/:slug answers (blogContentController.postCard),
 *              published only, newest first, each post once
 *   (wrapped as { success, message, data }; 404 { success: false } for an unknown topic)
 *
 * Before migration 0050 (no blog_topics table) the list answers { topics: [] } and a topic 404.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fail } = require('../utils/envelope');
const logger = require('../utils/logger');
const { fetchAllByIds } = require('../utils/fetchAll');
const { publishedPosts, byPosition } = require('./blogContentController');

const ok = (res, message, data) => res.json({ success: true, message, data });

const isMissingRelation = (e) => !!e && (e.code === '42P01' || e.code === 'PGRST205' || /does not exist|schema cache/i.test(String(e.message || '')));

const topicOut = (t, categories, postCount) => ({
  slug: t.slug,
  label: t.label,
  sort_order: t.sort_order ?? 0,
  post_count: postCount,
  categories: categories.map((c) => c.slug),
});

/** The categories under the given topics: Map(topic slug → [category row], display order). */
async function categoriesByTopic(topicSlugs) {
  const byTopic = new Map(topicSlugs.map((s) => [s, []]));
  if (!topicSlugs.length) return byTopic;
  const { data, error } = await supabaseAdmin.from('blog_categories')
    .select('id, slug, label, display_position, topic_slug').in('topic_slug', topicSlugs);
  if (error) throw error;
  (data || []).sort(byPosition).forEach((c) => { if (byTopic.has(c.topic_slug)) byTopic.get(c.topic_slug).push(c); });
  return byTopic;
}

/** category id → [blog id] for the given categories. */
async function postIdsByCategory(categoryIds) {
  const out = new Map();
  if (!categoryIds.length) return out;
  const data = await fetchAllByIds(categoryIds, (part) => supabaseAdmin.from('blog_post_categories').select('blog_id, category_id').in('category_id', part).order('category_id').order('blog_id'), { key: ['category_id', 'blog_id'] });
  data.forEach((l) => { if (!out.has(l.category_id)) out.set(l.category_id, []); out.get(l.category_id).push(l.blog_id); });
  return out;
}

async function publishedIdsAmong(ids) {
  if (!ids.length) return new Set();
  const data = await fetchAllByIds(ids, (part) => supabaseAdmin.from('blogs').select('id').eq('status', 'published').in('id', part).order('id'));
  return new Set(data.map((b) => b.id));
}

const topicPostIds = (cats, links) => [...new Set(cats.flatMap((c) => links.get(c.id) || []))];

const listTopics = async (req, res) => {
  try {
    const { data: topics, error } = await supabaseAdmin.from('blog_topics').select('slug, label, sort_order').order('sort_order', { ascending: true });
    if (error) {
      if (isMissingRelation(error)) return ok(res, 'Topics retrieved successfully', { topics: [] });
      throw error;
    }
    const rows = [...(topics || [])].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || String(a.slug).localeCompare(String(b.slug)));
    const byTopic = await categoriesByTopic(rows.map((t) => t.slug));
    const allCats = [...byTopic.values()].flat();
    const links = await postIdsByCategory(allCats.map((c) => c.id));
    const live = await publishedIdsAmong([...new Set([...links.values()].flat())]);
    const out = rows.map((t) => {
      const cats = byTopic.get(t.slug) || [];
      return topicOut(t, cats, topicPostIds(cats, links).filter((id) => live.has(id)).length);
    });
    return ok(res, 'Topics retrieved successfully', { topics: out });
  } catch (e) {
    logger.error({ event: 'blog.topics-failed', code: e && e.code }, 'Listing blog topics failed');
    return fail(res, 500, 'Failed to fetch topics');
  }
};

const getTopic = async (req, res) => {
  try {
    const { data: topic, error } = await supabaseAdmin.from('blog_topics').select('slug, label, sort_order').eq('slug', req.params.slug).maybeSingle();
    if (error) {
      if (isMissingRelation(error)) return fail(res, 404, 'Topic not found');
      throw error;
    }
    if (!topic) return fail(res, 404, 'Topic not found');
    const cats = (await categoriesByTopic([topic.slug])).get(topic.slug) || [];
    const links = await postIdsByCategory(cats.map((c) => c.id));
    const ids = topicPostIds(cats, links);
    const posts = ids.length ? await publishedPosts((q) => q.in('id', ids)) : [];
    return ok(res, 'Topic retrieved successfully', { topic: topicOut(topic, cats, posts.length), posts });
  } catch (e) {
    logger.error({ event: 'blog.topic-failed', code: e && e.code }, 'Reading a blog topic failed');
    return fail(res, 500, 'Failed to fetch topic');
  }
};

module.exports = { listTopics, getTopic };
