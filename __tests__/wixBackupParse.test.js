/**
 * Reading published koott.in (Wix) pages into the backup bundle (story 15.2): the rich-content
 * body, a post page, a job page, an event's rich JSON, and the clean HTML made from blocks.
 */
const {
  ricosHtmlToBlocks, ricosJsonToBlocks, blocksToHtml, blocksToMarkdown, linesToBlocks, wixImageUrl, mediaId,
} = require('../scripts/wix-backup/richContent');
const { parsePost, parseJob, parseMember } = require('../scripts/wix-backup/parse');
const { kindOf, norm, fileFor } = require('../scripts/wix-backup/capture');

const IMG_INFO = '{&quot;imageData&quot;:{&quot;width&quot;:1920,&quot;height&quot;:1080,&quot;uri&quot;:&quot;624142_abc~mv2.webp&quot;}}';
const BODY = `
<div type="first" data-hook="rcv-block-first"></div>
<div data-breakout="normal"><p data-ricos-paragraph="a"><span><span>Grief is <strong>more</strong> than &amp; that. See <a href="https://www.koott.in/x">this</a>.</span></span><br role="presentation"/></p></div>
<div data-breakout="normal"><div data-ricos-paragraph="b"><span><br role="presentation"/></span></div></div>
<div><figure data-hook="figure-IMAGE"><wow-image data-image-info="${IMG_INFO}"><img src="https://static.wixstatic.com/media/624142_abc~mv2.webp/v1/fill/w_980,h_551/x.webp" alt="Five stages"/></wow-image><figcaption>Cap</figcaption></figure></div>
<h2 data-ricos-heading="c"><span aria-hidden="true"></span><strong>The 5 Stages</strong></h2>
<ol><li><h3>Denial</h3><p>Refusing reality.</p></li><li><p>Anger only</p></li></ol>
<ul><li><p>Plain</p></li></ul>
<blockquote><p>Quoted</p></blockquote>
<p>Evil <a href="javascript:alert(1)">link</a><script>alert(1)</script><svg><text>no</text></svg> &lt;b&gt;</p>
<hr/>
<table><tr><td>a</td><td>b</td></tr></table>`;

describe('ricosHtmlToBlocks', () => {
  const blocks = ricosHtmlToBlocks(BODY);

  test('keeps paragraphs, headings, lists, images, quotes, tables in order; drops empty lines', () => {
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'image', 'heading', 'list', 'list', 'quote', 'paragraph', 'divider', 'table']);
  });

  test('a paragraph: text with [label](url) links, html with inline formatting kept and escaped', () => {
    expect(blocks[0].text).toBe('Grief is more than & that. See [this](https://www.koott.in/x).');
    expect(blocks[0].html).toBe('Grief is <strong>more</strong> than &amp; that. See <a href="https://www.koott.in/x">this</a>.');
  });

  test('an image: the media id, original size, the 980-wide URL to download, alt and caption', () => {
    expect(blocks[1]).toEqual({
      type: 'image', uri: '624142_abc~mv2.webp', width: 1920, height: 1080, alt: 'Five stages', caption: 'Cap',
      src: 'https://static.wixstatic.com/media/624142_abc~mv2.webp/v1/fill/w_980,h_551,al_c,q_85/624142_abc~mv2.webp',
    });
  });

  test('a list item holding a heading and a paragraph keeps both', () => {
    expect(blocks[2]).toMatchObject({ type: 'heading', level: 2, text: 'The 5 Stages' });
    expect(blocks[3].ordered).toBe(true);
    expect(blocks[3].items[0].text).toBe('Denial\nRefusing reality.');
    expect(blocks[3].items[0].blocks.map((b) => b.type)).toEqual(['heading', 'paragraph']);
    expect(blocks[3].items[1]).toEqual({ text: 'Anger only', html: 'Anger only' });
  });

  test('scripts, svg and unsafe links never come through', () => {
    expect(blocks[6].text).toBe('Evil link <b>');
    expect(blocks[6].html).toBe('Evil link &lt;b&gt;');
    expect(blocksToHtml(blocks)).not.toMatch(/script|javascript:|<svg/);
  });

  test('blocksToHtml: clean tags, image src chosen by the caller', () => {
    const html = blocksToHtml(blocks, (b) => `/api/images/blog-images/wix-backup/${b.uri}`);
    expect(html).toContain('<figure><img src="/api/images/blog-images/wix-backup/624142_abc~mv2.webp" alt="Five stages" width="1920" height="1080"><figcaption>Cap</figcaption></figure>');
    expect(html).toContain('<ol><li><h3>Denial</h3>\n<p>Refusing reality.</p></li><li>Anger only</li></ol>');
    expect(html).toContain('<table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>');
  });
});

describe('ricosJsonToBlocks (event long description)', () => {
  test('paragraphs, headings, lists with bold and links, images', () => {
    const doc = {
      nodes: [
        { type: 'PARAGRAPH', nodes: [] },
        { type: 'IMAGE', imageData: { image: { src: { id: '624142_e~mv2.png' }, width: 1920, height: 1080 } } },
        { type: 'HEADING', headingData: { level: 4 }, nodes: [{ type: 'TEXT', textData: { text: 'Learn:', decorations: [{ type: 'BOLD' }] } }] },
        { type: 'BULLETED_LIST', nodes: [{ type: 'LIST_ITEM', nodes: [{ type: 'PARAGRAPH', nodes: [
          { type: 'TEXT', textData: { text: 'Bold:', decorations: [{ type: 'BOLD' }] } },
          { type: 'TEXT', textData: { text: ' see ', decorations: [] } },
          { type: 'TEXT', textData: { text: 'here', decorations: [{ type: 'LINK', linkData: { link: { url: 'https://koott.in' } } }] } },
        ] }] }] },
        { type: 'POLL' },
      ],
    };
    const b = ricosJsonToBlocks(doc);
    expect(b.map((x) => x.type)).toEqual(['image', 'heading', 'list', 'unknown']);
    expect(b[0].src).toBe('https://static.wixstatic.com/media/624142_e~mv2.png/v1/fill/w_980,h_551,al_c,q_85/624142_e~mv2.png');
    expect(b[1]).toMatchObject({ level: 4, text: 'Learn:', html: '<strong>Learn:</strong>' });
    expect(b[2].items[0]).toEqual({ text: 'Bold: see [here](https://koott.in)', html: '<strong>Bold:</strong> see <a href="https://koott.in">here</a>' });
    expect(b[3]).toEqual({ type: 'unknown', node: 'POLL' });
  });
});

describe('small helpers', () => {
  test('linesToBlocks: numbered and dashed runs become lists', () => {
    expect(linesToBlocks("Intro\nResponsibilities:\n1. One\n2. Two\n'- Flex\n- Pay").map((b) => b.type + (b.items ? b.items.length : '')))
      .toEqual(['paragraph', 'paragraph', 'list2', 'list2']);
  });

  test('blocksToMarkdown: the shape CareerDetail reads', () => {
    expect(blocksToMarkdown([{ type: 'heading', level: 2, text: 'H' }, { type: 'list', ordered: true, items: [{ text: 'a' }, { text: 'b' }] }]))
      .toBe('## H\n\n1. a\n2. b');
  });

  test('wixImageUrl caps the width and keeps the proportion; mediaId reads any Wix URL', () => {
    expect(wixImageUrl('x.webp', 600, 300, 980)).toBe('https://static.wixstatic.com/media/x.webp/v1/fill/w_600,h_300,al_c,q_85/x.webp');
    expect(mediaId('https://static.wixstatic.com/media/624142_a~mv2.png/v1/fill/w_1/a.png')).toBe('624142_a~mv2.png');
  });

  test('capture: kinds, encoding-insensitive paths, image file names', () => {
    expect(kindOf('/post/a')).toBe('post');
    expect(kindOf('/members-area/x/profile')).toBe('member');
    expect(kindOf('/blog/categories/x/page/2')).toBe(null);
    expect(norm('/jobs/a-—-b')).toBe(norm('/jobs/a-%E2%80%94-b'));
    expect(fileFor('https://static.wixstatic.com/media/624142_a~mv2.webp/v1/fill/w_980,h_551,al_c,q_85/624142_a~mv2.webp', '624142_a~mv2.webp')).toBe('624142_a-mv2-w980.webp');
  });
});

describe('page parsers', () => {
  test('a post page: title, SEO, author, categories, tags, dates, read time, cover, body', () => {
    const ld = {
      '@type': 'BlogPosting', headline: 'SEO head', datePublished: '2026-06-30T05:57:04.809Z', dateModified: '2026-07-01T00:00:00.000Z',
      author: { '@type': 'Person', name: 'Ann Maria Thomson', url: 'https://www.koott.in/members-area/00c1-x15253/profile' },
      image: { url: 'https://static.wixstatic.com/media/624142_abc~mv2.webp/v1/fill/w_1920,h_1080/x.webp', width: '1920', height: '1080' },
    };
    const html = `<html><head><title>SEO head</title><meta name="description" content="Desc"/><meta property="og:description" content="Excerpt"/>
      <script type="application/ld+json">${JSON.stringify(ld)}</script></head><body>
      <h1 data-hook="post-title">Real title</h1><span data-hook="time-to-read">4 min read</span>
      <section data-hook="post-description"><div>${BODY}<div data-hook="rcv-block-last"></div></div></section>
      <nav data-hook="tag-cloud-root"><ul><li><a href="https://www.koott.in/blog/tags/grief">Grief</a></li></ul></nav>
      <section><ul class="x" aria-label="Post categories"><li><a href="https://www.koott.in/blog/categories/mental-health" data-hook="link">Mental Health</a></li></ul></section></body></html>`;
    const p = parsePost(html, 'https://www.koott.in/post/five');
    expect(p).toMatchObject({
      url: '/post/five', slug: 'five', title: 'Real title', seo_title: 'SEO head', seo_description: 'Desc', excerpt: 'Excerpt',
      author: { name: 'Ann Maria Thomson', slug: '00c1-x15253' }, categories: [{ slug: 'mental-health', label: 'Mental Health' }],
      tags: [{ slug: 'grief', label: 'Grief' }], published_at: '2026-06-30T05:57:04.809Z', read_time_minutes: 4,
      cover: { uri: '624142_abc~mv2.webp', width: 1920, height: 1080, alt: 'Five stages' },
    });
    expect(p.cover.src).toContain('w_1280,h_720');
    expect(p.blocks).toHaveLength(9);
    expect(p.seo).toMatchObject({ h1: ['Real title'], ld_types: ['BlogPosting'] });
  });

  test('a post whose author has no profile link: name only', () => {
    const ld = { '@type': 'BlogPosting', author: { name: 'Shuhaima', url: 'https://www.koott.in/members-area/profile' } };
    const p = parsePost(`<script type="application/ld+json">${JSON.stringify(ld)}</script><h1>T</h1>`, 'https://www.koott.in/post/a');
    expect(p.author).toEqual({ name: 'Shuhaima', slug: null });
  });

  test('a job page: title, the two Job Type labels, each section as blocks', () => {
    const html = `<title>Psychiatrist — Part-time</title><div id="SITE_PAGES"><h1>Psychiatrist — Part-time</h1>
      <p>Job Type</p><p>Remote</p><p>Part-time</p><p>Share this job with your network:</p>
      <h2>About the Role</h2><p>We hire.<br><br>Responsibilities:<br>1. See clients<br>2. Write notes</p>
      <h2>Requirements</h2><div data-hook="ricosviewer-wrapper"><ul><li><p>MD</p></li><li><p>Kind</p></li></ul></div>
      <h2>Benefits</h2><p>&#39;- Remote<br>- Supervision</p><a>Apply Now</a></div><div id="SITE_FOOTER"></div>`;
    const j = parseJob(html, 'https://www.koott.in/jobs/psychiatrist-%E2%80%94-part-time');
    expect(j).toMatchObject({ slug: 'psychiatrist-—-part-time', title: 'Psychiatrist — Part-time', location: 'Remote', job_type: 'Part-time' });
    expect(j.sections.map((s) => s.heading)).toEqual(['About the Role', 'Requirements', 'Benefits']);
    expect(j.sections[0].blocks.map((b) => b.type)).toEqual(['paragraph', 'paragraph', 'list']);
    expect(j.sections[1].blocks[0].items.map((i) => i.text)).toEqual(['MD', 'Kind']);
    expect(j.sections[2].blocks[0].items.map((i) => i.text)).toEqual(['Remote', 'Supervision']);
  });

  test('a member page: the author profile (name, title, picture, posts)', () => {
    const state = { appsWarmupData: { '14ce28f7-7eb0-3745-22f8-074b0e2401fb': { initialData: { viewedMember: {
      uid: 'u1', slug: 'u1-22890', name: 'Thejaswini M R', title: 'Consultant Psychologist', picture: 'https://static.wixstatic.com/media/624142_p~mv2.webp', roles: ['blog_writer'],
    } } } } };
    const ld = { '@type': 'ProfilePage', dateCreated: '2026-11-05T12:13:35.000Z', mainEntity: { name: 'Thejaswini M R' }, hasPart: [{ '@type': 'Article', url: 'https://www.koott.in/post/ocd', headline: 'OCD' }] };
    const html = `<title>Member Page | Koott</title><script type="application/json" id="wix-warmup-data">${JSON.stringify(state)}</script>
      <script type="application/ld+json">${JSON.stringify(ld)}</script><h1>Thejaswini M R</h1><a data-hook="Profile-Post" href="https://www.koott.in/post/ocd">x</a>`;
    const m = parseMember(html, 'https://www.koott.in/members-area/u1-22890/profile');
    expect(m).toMatchObject({
      slug: 'u1-22890', wix_member_id: 'u1', name: 'Thejaswini M R', title: 'Consultant Psychologist', roles: ['blog_writer'],
      posts: [{ slug: 'ocd', title: 'OCD' }], shown_posts: ['ocd'], avatar: { uri: '624142_p~mv2.webp' },
    });
    expect(m.seo).toMatchObject({ title: 'Member Page | Koott', h1: ['Thejaswini M R'], ld_types: ['ProfilePage'] });
  });
});
