/**
 * The demo reviews on the public profile (migration 0058, D11.9): psychologists.demo_reviews in
 * the shape utils/therapistStats reviews() gives the real ones ({ id, rating, words, tags, at, by }),
 * plus the concern and session count the card's meta line shows, marked demo: true.
 *
 * DEMO copy for the demo database only (scripts/seedDemoProfileExtras.js); the column stays null
 * on production, so there the profile shows real reviews only.
 */

const MAX = 3;
const positive = (n) => (Number.isInteger(Number(n)) && Number(n) > 0 ? Number(n) : null);

/** The stored value (jsonb array, or its text) → reviews. Anything without words is left out. */
function demoReviewsOf(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { list = null; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && typeof r === 'object' && String(r.words || '').trim())
    .slice(0, MAX)
    .map((r, i) => ({
      id: String(r.id || `demo-${i + 1}`),
      rating: Math.min(5, Math.max(1, Math.round(Number(r.rating) || 5))),
      words: String(r.words).trim(),
      tags: (Array.isArray(r.tags) ? r.tags : String(r.tags || '').split(',')).map((t) => String(t).trim()).filter(Boolean).slice(0, 3),
      at: r.at || null,
      by: String(r.by || '').trim() || 'A client',
      concern: r.concern ? String(r.concern).trim() : null,
      sessions: positive(r.sessions),
      demo: true,
    }));
}

/**
 * profileStats' answer with the demo reviews after the real ones. The rating figures
 * (rating_average, rating_count) are left as they are: real sessions only.
 */
const withDemoReviews = (stats, raw) => ({ ...stats, reviews: [...(stats?.reviews || []), ...demoReviewsOf(raw)] });

module.exports = { demoReviewsOf, withDemoReviews };
