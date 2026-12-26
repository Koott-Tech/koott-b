/**
 * Does the site show therapists and posts? One answer for the release (deploy/release/steps.js, `pages`) and for
 * the night of the switch (`node scripts/release-task.js shown`). It asks nobody itself: whoever calls says how.
 * This file is in koott-b's image; deploy/ is not.
 */
const env = require('../config/env');

const LISTS = Object.freeze({
  therapists: { one: 'therapist', api: '/api/public/psychologists', key: 'psychologists', link: '/service-page/' },
  posts: { one: 'post', api: '/api/blogs?limit=50', key: 'blogs', link: '/post/' },
});
/** The account that holds free assessments: never in a list, but its times are booked publicly. */
const assessmentEmail = () => (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
/**
 * Which rows those two answers hold, for whoever asks the database itself (scripts/release-task.js). The API's own words
 * for it stand in controllers/publicPsychologistsController.js (list) and controllers/blogController.js (getAllBlogs);
 * __tests__/siteLists.test.js holds the two against each other.
 */
const ROWS = Object.freeze({
  therapists: { table: 'psychologists', is: { shown_on_site: true }, not: () => ({ email: assessmentEmail() }) },
  posts: { table: 'blogs', is: { status: 'published' }, not: () => ({}) },
});
const HOME = Object.freeze({ path: '/', name: 'the home page' });
const SITEMAP = Object.freeze({ path: '/sitemap.xml', name: 'the sitemap' });
const BLOG = Object.freeze({ path: '/blog', name: 'the blog page' });

/** The rows of koott-b's answer, whatever it is wrapped in; null when it is no list. */
function rowsIn(text, key) {
  let body;
  try { body = JSON.parse(text); } catch (_) { return null; }
  for (const box of [body?.data, body?.message, body]) if (Array.isArray(box?.[key])) return box[key];
  return null;
}
/** The addresses of therapists or posts in koott-b's answer. */
const slugsIn = (text, key) => (rowsIn(text, key) || []).map((x) => x?.slug).filter(Boolean);
/** Only an answer 200 with a list that can be read and holds nothing. An error or another answer is not "none". */
const saysNone = ({ status, text }, key) => status === 200 && rowsIn(text, key)?.length === 0;
const pageLists = ({ status, text }, slugs, link) => status === 200 && slugs.some((s) => text.includes(`${link}${encodeURIComponent(s)}`));

module.exports = { LISTS, ROWS, assessmentEmail, HOME, SITEMAP, BLOG, rowsIn, slugsIn, saysNone, pageLists };
