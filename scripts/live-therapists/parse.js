/**
 * Reads one koott.in /service-page/<slug> page (a Wix Bookings service page) into a plain
 * record. Pure: HTML in, object out, no network. Used by scripts/wix-backup/refresh.js.
 *
 * Where each field comes from on the live page:
 *   name          the h1 (data-hook="title-and-tagline-title"), whitespace collapsed
 *   designation   the tagline under it (data-hook="title-and-tagline-tagline")
 *   title         <title>;  description: <meta name="description">;  canonical: <link rel=canonical>
 *   photo_url     the first image of the page's schema.org Service (og:image is the same picture)
 *   header_image  the banner behind the title (data-hook="header-img"), a stock picture
 *   description_full  the service description, as plain text (schema.org Service.description)
 *   about         its opening paragraphs, before the first "Heading:" / list
 *   sections      each heading in the description with the lines under it
 *   approaches / specialisations / services  lists picked out of those sections by heading
 *   languages / experience  only where the description itself states them
 *   experience_years  the number in that experience phrase ("over six years" -> 6, "5+" -> 5)
 *   approaches_prose  approaches named in a sentence ("approach ... including CBT, ...") when
 *                 the page has no approaches list
 *   postgraduate  the master's / postgraduate degree as stated, "subject, institution"
 *   price_text / duration_text / locations  the details row as shown ("From ₹749", "Online Session")
 *   price_low / price_high / currency / booking_url  the Service's AggregateOffer
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decode = (s) => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z0-9#]+);/gi, (m, n) => (n.toLowerCase() in ENTITIES ? ENTITIES[n.toLowerCase()] : m));

const textOf = (html) => decode(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim() || null;

/** Inner HTML of the first element carrying data-hook="<hook>". */
function byHook(html, hook) {
  const m = html.match(new RegExp(`data-hook="${hook}"[^>]*>([\\s\\S]*?)</(h1|p|span|div|li)>`));
  return m ? m[1] : null;
}

function jsonLd(html) {
  const out = [];
  const re = /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    try { out.push(JSON.parse(m[1])); } catch { /* not JSON: skip */ }
  }
  return out;
}

/** "https://static.wixstatic.com/media/<id>~mv2.webp/v1/fill/..." -> the image itself, no transform. */
const cleanWixImage = (url) => {
  const m = String(url || '').match(/^(https:\/\/static\.wixstatic\.com\/media\/[^/]+)/);
  return m ? m[1] : (url || null);
};

const BULLET = /^[\s⁠​]*(?:▪️|▪|▫️|▫|•|◦|-|–|\*|✔️|✅|🔹|🔸)\s*[⁠​]*/u;
const isBullet = (line) => BULLET.test(line);
const unbullet = (line) => line.replace(BULLET, '').replace(/[⁠​]/g, '').trim();
// A heading line: short, ends with ":" or is a known title ("Services Offered").
const isHeading = (line) => !isBullet(line) && line.length <= 90
  && (/:\s*$/.test(line) || /^(services offered|therapeutic approaches|areas of expertise|languages?)\b/i.test(line));

/** Split the description into its opening paragraphs and "Heading:" sections. */
function sectionsOf(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim());
  const about = [];
  const sections = [];
  let cur = null;
  for (const line of lines) {
    if (!line) continue;
    if (isHeading(line)) {
      cur = { heading: line.replace(/:\s*$/, '').replace(/^[^\p{L}\p{N}]+/u, '').trim(), items: [], text: [] };
      sections.push(cur);
    } else if (!cur && !isBullet(line)) {
      about.push(line);
    } else {
      if (!cur) { cur = { heading: '', items: [], text: [] }; sections.push(cur); }
      if (isBullet(line)) cur.items.push(unbullet(line));
      else cur.text.push(line);
    }
  }
  return { about: about.join('\n\n') || null, sections };
}

const itemsWhere = (sections, re) => {
  const seen = new Set();
  const out = [];
  sections.filter((s) => re.test(s.heading)).forEach((s) => s.items.forEach((i) => {
    if (i && !seen.has(i.toLowerCase())) { seen.add(i.toLowerCase()); out.push(i); }
  }));
  return out;
};

// "Therapeutic Approaches", "Therapeutic approaches include", "Approach" — not
// "Approaches & Specialties include", which lists concerns.
const APPROACH_HEADINGS = /^(therapeutic )?approach(es)?( include)?$/i;
const SPECIALISATION_HEADINGS = /special|expertise|focus|concern|areas|support include|individual psychotherapy|individual session|couple therapy|couple session/i;

/** Approaches: the section's bullets, else its first line when that line is a list ("CBT | EFT", "CBT, MBCT, SFBT"). */
function approachesOf(sections) {
  const out = [];
  sections.filter((s) => APPROACH_HEADINGS.test(s.heading)).forEach((s) => {
    if (s.items.length) { s.items.forEach((i) => out.push(i)); return; }
    const line = (s.text[0] || '').replace(/\.$/, '');
    const parts = line.split(/\s*[|,]\s*|\s+and\s+/).map((x) => x.trim()).filter(Boolean);
    if (line.length <= 200 && parts.length >= 2 && parts.every((x) => x.split(' ').length <= 5)) parts.forEach((x) => out.push(x));
  });
  return [...new Set(out)];
}

function qualificationsOf(sections) {
  const out = [];
  sections.filter((s) => /qualification|education/i.test(s.heading)).forEach((s) => {
    s.items.forEach((i) => out.push(i));
    s.text.forEach((t) => out.push(unbullet(t)));
  });
  return out;
}

const LANGS = ['Malayalam', 'English', 'Hindi', 'Tamil', 'Kannada', 'Telugu', 'Arabic', 'Urdu', 'Marathi', 'Bengali'];
// A line that says which languages sessions are in: "Languages: ...", "speaks ...", "fluent in",
// "conducted in", "provides therapy in English, Hindi and Malayalam", "sessions in ...".
const LANGUAGE_CUE = /languages?|speak|fluent|conducted in|(?:therapy|sessions?|counsell?ing|support|services?) in\b/i;
/** Languages, only where the text names them next to such a cue, in the order written. */
function languagesOf(text) {
  const hits = [];
  String(text || '').split('\n').forEach((line) => {
    if (!LANGUAGE_CUE.test(line)) return;
    LANGS
      .map((l) => ({ l, at: line.search(new RegExp(`\\b${l}\\b`, 'i')) }))
      .filter((x) => x.at > -1)
      .sort((a, b) => a.at - b.at)
      .forEach(({ l }) => { if (!hits.includes(l)) hits.push(l); });
  });
  return hits;
}

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
};
/** "over six years of experience" -> 6, "5+ years" -> 5, "2.5 years" -> 2; null when none. */
function yearsFromExperience(phrase) {
  const m = String(phrase || '').match(/(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\s*\+?\s*years?/i);
  if (!m) return null;
  const n = /^\d/.test(m[1]) ? Math.floor(Number(m[1])) : NUMBER_WORDS[m[1].toLowerCase()];
  return Number.isInteger(n) && n > 0 && n < 60 ? n : null;
}

/** Approaches named in prose: "My/Her approach ... including A, B (CBT), and C." */
function approachesFromProse(text) {
  const m = String(text || '').match(/\bapproach\b[^.\n]*?\b(?:including|such as|draws on|integrat(?:es|ing))\s+([^.\n]+)\./i);
  if (!m) return [];
  const parts = m[1].split(/\s*,\s*(?:and\s+)?|\s+and\s+/).map((x) => x.trim()).filter(Boolean);
  // Only a list of named methods ("Behaviour Therapy, CBT"): each short and capitalised.
  // Descriptions ("psychodynamic understanding", "tailored to ...") give nothing.
  const named = parts.every((x) => x.split(' ').length <= 5 && /^[A-Z0-9]/.test(x));
  return parts.length >= 2 && named ? [...new Set(parts)] : [];
}

/** "a postgraduate degree in X from the Y" / "a Master's degree in X" -> "X, Y" / "X". */
function postgraduateOf(text) {
  const m = String(text || '').match(/\b(?:post-?graduate degree|post-?graduation|master[’']?s degree|masters)\s+in\s+([^.\n]+)\./i);
  if (!m) return null;
  // Stop where the sentence moves on: ", and is pursuing", ", with over 2 years", " and a Diploma",
  // " and two years of experience".
  const [subjectAndFrom] = m[1].split(/,?\s+(?:and|with)\s+(?:is|am|has|have|over|a|an|extensive|currently|\d|[a-z]+\s+years?\b)|,\s+(?:and|with)\b/);
  const [subject, from] = subjectAndFrom.split(/\s+from\s+(?:the\s+)?/i);
  const out = [subject, from].map((x) => squash(x)).filter(Boolean).join(', ');
  return out.length <= 160 ? out : null;
}

/** The first "N years of experience" style phrase, as written. */
function experienceOf(text) {
  const m = String(text || '').match(/\b((?:over |more than |nearly |about |around )?(?:\d+(?:\.\d+)?\+?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\s*\+?\s*years?(?:\s+of)?(?:\s+\w+){0,3}?\s+experience)/i)
    || String(text || '').match(/\b(experience of (?:over |more than )?(?:\d+\+?|\w+) years?)/i);
  return m ? squash(m[1]) : null;
}

/** "From ₹1,999" -> 1999. */
const priceFromText = (t) => { const m = String(t || '').match(/(\d[\d,]*)/); return m ? Number(m[1].replace(/,/g, '')) : null; };

function parseServicePage(html, slug) {
  const ld = jsonLd(html);
  const service = ld.find((j) => j && j['@type'] === 'Service') || {};
  // The Service's images; some pages carry no Service, only a list of ImageObjects.
  const looseImages = ld.flat().filter((j) => j && j['@type'] === 'ImageObject');
  const images = Array.isArray(service.image) ? service.image : (service.image ? [service.image] : looseImages);
  const offers = service.offers || {};
  const meta = (attr, name) => {
    const m = html.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`));
    return m ? squash(decode(m[1])) : null;
  };
  const titleM = html.match(/<title>([\s\S]*?)<\/title>/);
  const canonM = html.match(/<link rel="canonical" href="([^"]*)"/);
  const headerM = html.match(/data-hook="header-img"[\s\S]*?<img src="([^"]*)"/);

  const descriptionFull = typeof service.description === 'string'
    ? service.description.replace(/\r\n/g, '\n').trim()
    : textOf(byHook(html, 'description'));
  const { about, sections } = sectionsOf(descriptionFull);

  return {
    slug,
    url: `https://www.koott.in/service-page/${slug}`,
    canonical: canonM ? decode(canonM[1]) : null,
    name: squash(textOf(byHook(html, 'title-and-tagline-title'))) || squash(service.name),
    designation: squash(textOf(byHook(html, 'title-and-tagline-tagline'))),
    title: titleM ? squash(decode(titleM[1])) : null,
    description: meta('name', 'description'),
    og_title: meta('property', 'og:title'),
    og_description: meta('property', 'og:description'),
    og_image: meta('property', 'og:image'),
    photo_url: cleanWixImage(images[0]?.contentUrl || images[0]?.url || meta('property', 'og:image')),
    photos: images.map((i) => ({ url: cleanWixImage(i.contentUrl || i.url), width: i.width ?? null, height: i.height ?? null })),
    header_image_url: headerM ? cleanWixImage(decode(headerM[1])) : null,
    about,
    description_full: descriptionFull || null,
    sections,
    approaches: approachesOf(sections),
    specialisations: itemsWhere(sections, SPECIALISATION_HEADINGS),
    services: itemsWhere(sections, /services? offered/i),
    qualifications: qualificationsOf(sections),
    booking_options: itemsWhere(sections, /booking options/i),
    languages: languagesOf(descriptionFull),
    experience: experienceOf(descriptionFull),
    experience_years: yearsFromExperience(experienceOf(descriptionFull)),
    approaches_prose: approachesOf(sections).length ? [] : approachesFromProse(about),
    postgraduate: postgraduateOf(about),
    price_text: squash(textOf(byHook(html, 'details-price'))),
    price_low: offers.lowPrice != null ? Number(offers.lowPrice)
      : (offers.price != null ? Number(offers.price) : priceFromText(textOf(byHook(html, 'details-price')))),
    price_high: offers.highPrice != null ? Number(offers.highPrice) : null,
    currency: offers.priceCurrency || (/₹|INR|rupee/i.test(textOf(byHook(html, 'details-price'))) ? 'INR' : null),
    duration_text: squash(textOf(byHook(html, 'details-duration'))),
    locations: squash(textOf(byHook(html, 'details-locations'))),
    booking_url: offers.url || null,
  };
}

module.exports = {
  parseServicePage, sectionsOf, languagesOf, experienceOf, yearsFromExperience,
  approachesFromProse, postgraduateOf, cleanWixImage, decode,
};
