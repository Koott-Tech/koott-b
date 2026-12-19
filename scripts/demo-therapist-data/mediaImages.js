/**
 * DEMO — the photo for each demo story and media item, picked by its title's topic (D11.15).
 * Unsplash photos (Unsplash License) shipped by koott-f in public/design/profile-media/, with
 * the credits in its CREDITS.md. No faces, no text. koott-f's src/data/profileMediaImages.js is
 * the same table; change both together.
 *
 *   imageFor(title, type)        → one path, the first rule the title matches
 *   imagesFor([{ title, type }]) → a path per item, the same photo not used twice in one list
 *                                  while another that fits is free
 *   isPlaceholderThumb(src)      → a thumb the earlier seeds wrote (koott-f's /design/ set, the
 *                                  /demo/ clip posters)
 */
const DIR = '/design/profile-media';
const img = (name) => `${DIR}/${name}.webp`;

const ROOM = img('sunlit-sitting-room');

/* First match wins; each rule lists its photos, best first. */
const RULES = [
  [/couple|relationship|partner|across distance|arguments?/i, ['two-mugs-sunlit-table', 'two-mugs-and-chair']],
  [/child|parenting|parenthood|pregnan/i, ['crayon-flower-drawing']],
  [/famil|parents|communication|talk/i, ['two-mugs-and-chair', 'two-mugs-sunlit-table']],
  [/sleep|racing mind|at night/i, ['bed-by-window']],
  [/grief|loss|dark days/i, ['candle-in-wildflowers']],
  [/overthinking|negative thinking|self-worth|personality|what to say|journal/i, ['open-notebook-pen', 'books-and-plant']],
  [/anxiety|panic|ocd|grounding|breath/i, ['calm-lake-ripples', 'balanced-stones']],
  [/exam|memory|focus|adhd|autism/i, ['books-and-plant', 'desk-lamp-plant-clock']],
  [/burnout|work/i, ['desk-lamp-plant-clock', 'hands-warm-cup']],
  [/depression|low.mood|motivation|lonel/i, ['morning-mug-window', 'tea-tray-by-window']],
  [/trauma|ptsd/i, ['sunlit-leaves', 'forest-path']],
  [/bipolar|anger|big emotions|psychosis|emotion/i, ['balanced-stones', 'calm-lake-ripples']],
  [/stress/i, ['hands-warm-cup', 'calm-lake-ripples']],
  [/addiction|food|body image|sexual|women|medicine/i, ['tea-tray-by-window', 'hands-warm-cup']],
  [/well-being|life changes|abroad|missing home|identity|later life|habits/i, ['forest-path', 'sunlit-leaves']],
  [/first session|therapy right|therapy for|start therapy|hello|meet|reach out|how i work/i, ['sunlit-sitting-room', 'hands-warm-cup']],
].map(([re, names]) => [re, names.map(img)]);

/* When no rule fits, or its photos are taken: by kind, then anything not used yet. */
const BY_TYPE = {
  podcast: ['studio-microphone', 'headphones-on-wood'].map(img),
  video: ['hands-warm-cup', 'calm-lake-ripples'].map(img),
  article: ['open-notebook-pen', 'books-and-plant'].map(img),
  story: [ROOM, img('hands-warm-cup')],
};
const ALL = [...new Set([...RULES.flatMap(([, p]) => p), ...Object.values(BY_TYPE).flat()])];

function choices(title, type) {
  const rule = RULES.find(([re]) => re.test(String(title || '')));
  return [...(rule ? rule[1] : []), ...(BY_TYPE[type] || BY_TYPE.story), ...ALL];
}

function imageFor(title, type = 'story') {
  return choices(title, type)[0];
}

function imagesFor(items) {
  const used = new Set();
  return (items || []).map(({ title, type } = {}) => {
    const list = choices(title, type);
    const pick = list.find((p) => !used.has(p)) || list[0];
    used.add(pick);
    return pick;
  });
}

/** Thumbs the earlier demo seeds wrote, which the photos above replace. */
const OLD_THUMBS = new Set([
  '/design/helps-2.webp', '/design/cta-1.webp', '/design/cta-2.webp', '/design/cta-3.webp',
  '/design/about-mobile.webp', '/design/why-video.webp', '/design/types.webp', '/design/hero.webp',
  '/demo/story-1.webp', '/demo/story-2.webp',
]);
const isPlaceholderThumb = (src) => OLD_THUMBS.has(String(src || '').trim());

module.exports = { imageFor, imagesFor, isPlaceholderThumb, ROOM, DIR, ALL };
