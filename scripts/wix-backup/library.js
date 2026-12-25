/**
 * Pictures of Wix's own library (names that begin with 11062b_). Wix allows them only on sites at Wix, so
 * they are never fetched, stored or shown here: not the originals, and not the smaller copies in the
 * content backup. data/wix-library-pictures.json names each one, by its file name at Wix:
 *
 *   "by": null           open: nobody has said yet what takes its place. The post is loaded without it, and
 *                        a load into production is refused
 *   "by": "tea.jpg"      our own picture: the name of another file in data/wix-files.json (as it stands there,
 *                        with ~), or of a new one, put into data/wix-files/ before import-files.js fetch.
 *                        "alt" is its description. The next load shows it in the same place
 *   "leaveOut": "…"      the post stays without it; who said so, and when
 *
 * A name that begins so and is not in that file counts as open.
 */
const { wixFilesIn } = require('./addresses');
const PICTURES = require('../../data/wix-library-pictures.json');

const START = /^11062b_/i;
const isLibrary = (name, pictures = PICTURES) => START.test(name || '') || Object.hasOwn(pictures, name || '');

/** 'open', 'left out' or 'replaced'; null for any other file. */
function stateOf(name, pictures = PICTURES) {
  if (!isLibrary(name, pictures)) return null;
  const p = pictures[name];
  return p?.by ? 'replaced' : p?.leaveOut ? 'left out' : 'open';
}

/** What is wrong with the file itself, in words. */
function faultsOf(pictures = PICTURES) {
  return Object.entries(pictures).flatMap(([name, { by, alt, leaveOut }]) => [
    ...(by && (!/^\w[\w.~-]*\.\w+$/.test(by) || isLibrary(by, pictures)) ? [`${name}: "${by}" cannot be its replacement (letters, digits, - _ . ~ and not a picture of the library)`] : []),
    ...(by && typeof alt !== 'string' ? [`${name}: its replacement needs an "alt", also when it is empty`] : []),
    ...(by && leaveOut ? [`${name}: it is replaced and left out at once`] : []),
  ]);
}

const nameOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v.uri || [...wixFilesIn(v.src || '').keys()][0] : null);

/**
 * The backup's rows with `change(name)` done to every picture of the library: null takes it out (of a list
 * altogether, so its block is gone; elsewhere, as for a cover, null stays), an object is laid over it.
 */
function withoutLibrary(value, change = () => null) {
  if (Array.isArray(value)) return value.map((v) => [v, withoutLibrary(v, change)]).filter(([v, now]) => now !== null || v === null).map(([, now]) => now);
  if (!value || typeof value !== 'object') return value;
  const name = nameOf(value);
  if (isLibrary(name)) { const now = change(name); return now && { ...value, ...now }; }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutLibrary(v, change)]));
}

/** Map of every such picture that the bundle names → the pages it is on. */
function placesIn(bundle) {
  const places = new Map();
  Object.values(bundle).flat().forEach((item) => {
    if (!item.slug) return;
    wixFilesIn(JSON.stringify(item)).forEach((_, name) => {
      if (isLibrary(name)) places.set(name, [...new Set([...(places.get(name) || []), item.slug])]);
    });
  });
  return places;
}

module.exports = { PICTURES, isLibrary, stateOf, faultsOf, withoutLibrary, placesIn };
