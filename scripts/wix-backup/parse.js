/**
 * Reads one published koott.in page (Wix) into a plain record (story 15.2). Pure: HTML in,
 * object out, no network. Used by capture.js and refresh.js.
 *
 * Where the fields come from:
 *   every kind   seo: <title>, meta description, canonical, robots, h1s, og:image, JSON-LD @types
 *   post         h1 (the post title); BlogPosting JSON-LD (author name + /members-area URL,
 *                dates, cover image); og:description (the excerpt); the "Post categories"
 *                list and the tag cloud; "N min read"; the body = the rich-content viewer under
 *                data-hook="post-description" (server-rendered, images included)
 *   category     the blog feed state the page embeds (wix-warmup-data): this category's label,
 *                description, position, post count and the posts it shows; all categories
 *   member       the members-area state (viewedMember: id, slug, name, title, picture) and the
 *                ProfilePage JSON-LD (the member's posts); the Profile-Post links
 *   event        the events state (EventsPageInitialState.event): dates, time zone, location,
 *                description, main image, rich long description; Event JSON-LD
 *   job          the dynamic page's text: h1, the two "Job Type" labels, and each h2 section
 *                (About the Role, Requirements, Benefits) as blocks
 */
const {
  seoOf, jsonLd, meta, warmup, squash, textOf, decode,
} = require('./html');
const {
  ricosHtmlToBlocks, ricosJsonToBlocks, linesToBlocks, mediaId, wixImageUrl, cleanText,
} = require('./richContent');

const SITE = 'https://www.koott.in';
const BLOG_APP = '14bcded7-0066-7c35-14d7-466cb3f09103';
const MEMBERS_APP = '14ce28f7-7eb0-3745-22f8-074b0e2401fb';
const MEMBERS_STATE_APP = 'b976560c-3122-4351-878f-453f337b7245';
const EVENTS_APP = '140603ad-af8d-84a5-2c80-a0f60cb47351';

/** Path of a koott.in URL ("https://www.koott.in/post/x" -> "/post/x"). */
const pathOf = (u) => { try { return new URL(u, SITE).pathname; } catch { return null; } };
/** Last useful segment: "/blog/categories/adhd" -> "adhd"; decoded. */
const slugAfter = (u, prefix) => {
  const p = pathOf(u);
  if (!p || !p.startsWith(prefix)) return null;
  const s = p.slice(prefix.length).split('/')[0];
  try { return decodeURIComponent(s); } catch { return s; }
};
const memberSlugOf = (u) => { const m = String(u || '').match(/\/members-area\/([^/?#]+)\/profile/); return m ? decodeURIComponent(m[1]) : null; };

/** Element segment from an attribute marker to an end marker (both exclusive), or null. */
function between(html, startMarker, endMarker) {
  const i = html.indexOf(startMarker);
  if (i < 0) return null;
  const from = html.indexOf('>', i) + 1;
  const j = endMarker ? html.indexOf(endMarker, from) : -1;
  return html.slice(from, j > -1 ? j : undefined);
}

/** <a href> links inside a segment: [{ href, text }]. */
const linksIn = (seg) => [...String(seg || '').matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)]
  .map((m) => ({ href: decode(m[1]), text: squash(textOf(m[2])) }));

const coverFrom = (img, maxW) => {
  if (!img) return null;
  const uri = mediaId(img.url || img.id || img.uri);
  if (!uri) return null;
  const width = Number(img.width) || null;
  const height = Number(img.height) || null;
  return { uri, width, height, src: wixImageUrl(uri, width, height, maxW), alt: img.altText || img.alt || '' };
};

// ── post ────────────────────────────────────────────────────────────────────────

function parsePost(html, url) {
  const seo = seoOf(html);
  const ld = jsonLd(html).find((b) => b['@type'] === 'BlogPosting') || {};
  const authorUrl = ld.author?.url || null;

  const catSeg = (String(html).match(/<ul\b[^>]*aria-label="Post categories"[^>]*>([\s\S]*?)<\/ul>/) || [])[1];
  const categories = linksIn(catSeg).map((l) => ({ slug: slugAfter(l.href, '/blog/categories/'), label: l.text })).filter((c) => c.slug);
  const tagSeg = between(html, 'data-hook="tag-cloud-root"', '</ul>');
  const tags = linksIn(tagSeg).map((l) => ({ slug: slugAfter(l.href, '/blog/tags/'), label: l.text })).filter((t) => t.slug);

  const readM = String(html).match(/data-hook="time-to-read"[^>]*>([\s\S]*?)<\/span>/);
  const minutes = readM ? Number((textOf(readM[1]).match(/(\d+)\s*min/) || [])[1]) || null : null;

  const bodyStart = html.indexOf('data-hook="post-description"');
  let blocks = [];
  if (bodyStart > -1) {
    const marker = html.indexOf('data-hook="rcv-block-last"', bodyStart);
    const end = marker > -1 ? html.lastIndexOf('<', marker) : html.indexOf('</section>', bodyStart);
    const seg = html.slice(html.indexOf('>', bodyStart) + 1, end);
    blocks = ricosHtmlToBlocks(seg, { maxImageWidth: 980 });
  }

  const ldImage = ld.image && (Array.isArray(ld.image) ? ld.image[0] : ld.image);
  const coverUri = mediaId(ldImage?.url || meta(html, 'og:image'));
  const firstInline = blocks.find((b) => b.type === 'image' && b.uri === coverUri);
  const cover = coverUri ? {
    uri: coverUri,
    width: Number(ldImage?.width) || firstInline?.width || null,
    height: Number(ldImage?.height) || firstInline?.height || null,
    alt: firstInline?.alt || '',
  } : null;
  if (cover) cover.src = wixImageUrl(cover.uri, cover.width, cover.height, 1280);

  return {
    url: pathOf(url),
    slug: slugAfter(url, '/post/'),
    title: seo.h1[0] || ld.headline || null,
    seo_title: seo.title,
    seo_description: seo.description,
    excerpt: meta(html, 'og:description') || meta(html, 'twitter:description'),
    author: { name: ld.author?.name || meta(html, 'article:author') || null, slug: memberSlugOf(authorUrl) },
    categories,
    tags,
    published_at: ld.datePublished || meta(html, 'article:published_time'),
    modified_at: ld.dateModified || meta(html, 'article:modified_time'),
    read_time_minutes: minutes,
    cover,
    blocks,
    seo,
  };
}

// ── category ────────────────────────────────────────────────────────────────────

function blogFeed(html) {
  const app = warmup(html).appsWarmupData?.[BLOG_APP] || {};
  const key = Object.keys(app).find((k) => k.startsWith('feed-page'));
  if (!key) return null;
  try { return JSON.parse(app[key]); } catch { return null; }
}

const feedPost = (p) => ({
  slug: p.slug,
  title: p.title,
  excerpt: p.excerpt || null,
  first_published_at: p.firstPublishedDate || null,
  minutes_to_read: p.minutesToRead || null,
  category_ids: p.categoryIds || [],
  owner_slug: p.owner?.slug || null,
  owner_name: p.owner?.name || null,
  cover_uri: mediaId(p.media?.wixMedia?.image?.url || p.media?.wixMedia?.image?.id) || null,
});

const categoryOf = (c) => ({
  wix_id: c.id,
  slug: c.slug,
  label: c.label,
  description: c.description || null,
  display_position: Number.isInteger(c.displayPosition) ? c.displayPosition : null,
  post_count: Number.isInteger(c.postCount) ? c.postCount : null,
  title: c.title || null,
  cover: c.coverImage?.url ? coverFrom(c.coverImage, 1280) : null,
});

function parseCategory(html, url) {
  const seo = seoOf(html);
  const slug = slugAfter(url, '/blog/categories/');
  const feed = blogFeed(html);
  const page = feed?.feedResponse?.postFeedPage || {};
  const all = (page.categories || []).map(categoryOf);
  const me = all.find((c) => c.slug === slug) || null;
  const posts = (page.posts?.posts || []).map(feedPost);
  return {
    url: pathOf(url),
    slug,
    ...(me || { label: seo.title }),
    shown_posts: posts.map((p) => p.slug),
    feed_posts: posts,
    all_categories: all,
    seo,
  };
}

// ── member ──────────────────────────────────────────────────────────────────────

function parseMember(html, url) {
  const seo = seoOf(html);
  const w = warmup(html).appsWarmupData || {};
  const viewed = w[MEMBERS_APP]?.initialData?.viewedMember || {};
  let state = {};
  try { state = JSON.parse(w[MEMBERS_STATE_APP]?.['members-warmup-state'] || '{}'); } catch { /* none */ }
  const profile = state.members?.viewedMember || {};
  const ld = jsonLd(html).find((b) => b['@type'] === 'ProfilePage') || {};
  const person = ld.mainEntity || {};
  const ldPosts = (ld.hasPart || []).map((a) => ({ slug: slugAfter(a.url, '/post/'), title: a.headline || null, published_at: a.datePublished || null })).filter((p) => p.slug);
  const cardPosts = [...String(html).matchAll(/data-hook="Profile-Post"[^>]*href="([^"]*)"/g)].map((m) => slugAfter(decode(m[1]), '/post/')).filter(Boolean);
  const picture = viewed.picture || profile.profile?.photo?.url || person.image || null;
  const aboutSeg = between(html, 'data-hook="Profile-About"', '</section>');
  return {
    url: pathOf(url),
    slug: memberSlugOf(url),
    wix_member_id: viewed.uid || profile.id || null,
    name: viewed.name || profile.profile?.nickname || person.name || seo.h1[0] || null,
    title: viewed.title || profile.profile?.title || person.description || null,
    about: aboutSeg ? cleanText(textOf(aboutSeg)) || null : null,
    roles: viewed.roles || [],
    joined_at: ld.dateCreated || profile.createdDate || null,
    avatar: picture ? { uri: mediaId(picture), src: wixImageUrl(mediaId(picture), 300, 300, 300) } : null,
    posts: ldPosts,
    shown_posts: [...new Set(cardPosts)],
    seo,
  };
}

// ── event ───────────────────────────────────────────────────────────────────────

function parseEvent(html, url) {
  const seo = seoOf(html);
  const e = warmup(html).appsWarmupData?.[EVENTS_APP]?.EventsPageInitialState?.event?.event || {};
  const ld = jsonLd(html).find((b) => b['@type'] === 'Event') || {};
  const cfg = e.scheduling?.config || {};
  const loc = e.location || {};
  return {
    url: pathOf(url),
    slug: e.slug || slugAfter(url, '/event-details/'),
    wix_event_id: e.id || null,
    title: e.title || seo.h1[0] || null,
    description: e.description || ld.description || null,
    about: e.about || null,
    start: cfg.startDate || null,
    end: cfg.endDate || null,
    time_zone: cfg.timeZoneId || null,
    schedule_tbd: Boolean(cfg.scheduleTbd),
    when_text: e.scheduling?.formatted || null,
    location: {
      name: loc.name || null,
      address: loc.address?.formatted || loc.fullAddress?.formattedAddress || null,
      online: loc.type === 1 || /OnlineEventAttendanceMode/.test(ld.eventAttendanceMode || ''),
      tbd: Boolean(loc.tbd),
    },
    attendance_mode: ld.eventAttendanceMode || null,
    event_status: ld.eventStatus || null,
    registration: {
      type: e.registration?.type ?? null,
      status: e.registration?.status ?? null,
      sold_out: Boolean(e.registration?.ticketing?.soldOut),
      currency: e.registration?.ticketing?.currency || null,
    },
    created_at: e.created || null,
    modified_at: e.modified || null,
    image: coverFrom(e.mainImage, 1080),
    blocks: ricosJsonToBlocks(e.longDescription, { maxImageWidth: 980 }),
    ld,
    seo,
  };
}

// ── job ─────────────────────────────────────────────────────────────────────────

/** The page body (between the header and the footer), scripts and styles removed. */
function mainOf(html) {
  const i = html.indexOf('id="SITE_PAGES"');
  const j = html.indexOf('id="SITE_FOOTER"', i);
  return html.slice(i > -1 ? i : 0, j > -1 ? j : undefined).replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, '');
}

function parseJob(html, url) {
  const seo = seoOf(html);
  const main = mainOf(html);
  // Wix text boxes in page order: the h1, the "Job Type" labels, each h2 and what follows it.
  const parts = [...main.matchAll(/<(h1|h2|p)\b[^>]*>([\s\S]*?)<\/\1>|data-hook="ricosviewer-wrapper"/g)];
  const title = seo.h1[0] || null;
  const labels = [];
  const sections = [];
  let inType = false;
  let current = null;
  for (const m of parts) {
    if (!m[1]) { if (current) current.ricosAt = m.index; continue; }
    const text = cleanText(textOf(m[2]));
    if (m[1] === 'h1') continue;
    if (m[1] === 'h2') { current = { heading: text, start: m.index + m[0].length, rich: [] }; sections.push(current); inType = false; continue; }
    if (/^job type$/i.test(text)) { inType = true; continue; }
    if (inType && !current) {
      if (/^share this job/i.test(text) || /^apply now$/i.test(text)) { inType = false; continue; }
      if (text) labels.push(text);
      continue;
    }
    if (current && !current.ricosAt) current.rich.push(text);
  }
  // Each section: a plain text box (lines) or the Requirements rich-content viewer (a list).
  sections.forEach((s, i) => {
    const end = i + 1 < sections.length ? main.lastIndexOf('<', main.indexOf(`>${sections[i + 1].heading.slice(0, 20)}`, s.start)) : main.length;
    if (s.ricosAt) {
      const seg = main.slice(s.ricosAt, end);
      s.blocks = ricosHtmlToBlocks(seg.slice(seg.indexOf('>') + 1));
    } else {
      s.blocks = linesToBlocks(s.rich.filter((t) => !/^apply now$/i.test(t)).join('\n\n'));
    }
    delete s.rich; delete s.ricosAt; delete s.start;
  });
  return {
    url: pathOf(url),
    slug: slugAfter(url, '/jobs/'),
    title,
    labels,
    location: labels[0] || null,
    job_type: labels[1] || null,
    sections,
    seo,
  };
}

module.exports = {
  parsePost, parseCategory, parseMember, parseEvent, parseJob, blogFeed, feedPost, pathOf, slugAfter, memberSlugOf,
};
