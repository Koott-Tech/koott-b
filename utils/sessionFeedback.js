/**
 * The rule for a client's session rating (Koott 2.0 "How was your session?"): a rating
 * of 1-5 is required, the written feedback is optional — so a single star tap saves.
 *
 * Returns `{ error }` for a request to refuse, or `{ rating, feedback }` where `feedback`
 * is the trimmed words, or null when none were given.
 */
function parseSessionFeedback(body = {}) {
  const { rating, feedback } = body || {};
  if (rating === undefined || rating === null || rating === '') return { error: 'Rating is required' };
  const value = Number(rating);
  if (!Number.isInteger(value) || value < 1 || value > 5) return { error: 'Rating must be between 1 and 5' };
  const words = typeof feedback === 'string' ? feedback.trim() : '';
  return { rating: value, feedback: words || null };
}

module.exports = { parseSessionFeedback };
