/**
 * The body of a Wix post / event / job as blocks (story 15.2). Two sources:
 *   - ricosHtmlToBlocks: the server-rendered rich-content viewer HTML of a published page
 *     (blog posts, the job "Requirements" box);
 *   - ricosJsonToBlocks: the rich-content JSON a page embeds in its server state (event
 *     longDescription).
 *
 * Block shapes (BlogArticle in koott-f renders the same names; `text` carries links as
 * [text](url), `html` the same run with <strong>/<em>/<u>/<a> kept and everything escaped):
 *   { type: 'paragraph', text, html }
 *   { type: 'heading', level, text, html }
 *   { type: 'quote', text, html }
 *   { type: 'list', ordered, items: [{ text, html, blocks? }] }   blocks when an item holds more than one line
 *   { type: 'image', src, uri, width, height, alt, caption }      src = the Wix URL to download
 *   { type: 'embed', src }   { type: 'divider' }   { type: 'table', rows: [[cell text]] }
 *   { type: 'unknown', node }                                     a JSON node type not modelled (reported)
 *
 * blocksToHtml turns blocks back into clean HTML (only the tags above, href/src/alt/width/height
 * attributes, all escaped), with image src chosen by the caller (the local copy).
 */
const { tokens, decode, escapeHtml } = require('./html');

const VOID = new Set(['br', 'img', 'hr', 'wbr', 'input', 'meta', 'link', 'source', 'col', 'area', 'base', 'embed', 'param', 'track']);
const SKIP = new Set(['svg', 'script', 'style', 'button', 'noscript', 'template']);
const INLINE = { strong: 'strong', b: 'strong', em: 'em', i: 'em', u: 'u', s: 's', sup: 'sup', sub: 'sub', code: 'code' };
const SAFE_HREF = /^(https?:|mailto:|tel:|\/|#)/i;

/** Wix image URL for a media id at a width (height kept in proportion), original format. */
function wixImageUrl(uri, width, height, maxW) {
  const id = String(uri || '').replace(/^https?:\/\/static\.wixstatic\.com\/media\//, '').split('/')[0];
  if (!id) return null;
  const w0 = Number(width) || 0;
  const h0 = Number(height) || 0;
  if (!w0 || !h0) return `https://static.wixstatic.com/media/${id}`;
  const w = Math.min(w0, maxW);
  const h = Math.max(1, Math.round((h0 * w) / w0));
  return `https://static.wixstatic.com/media/${id}/v1/fill/w_${w},h_${h},al_c,q_85/${id}`;
}

/** Media id ("624142_abc~mv2.webp") from any static.wixstatic.com URL or bare id. */
function mediaId(uriOrUrl) {
  const s = String(uriOrUrl || '');
  const m = s.match(/static\.wixstatic\.com\/media\/([^/?#]+)/);
  return m ? m[1] : (s && !/[/:]/.test(s) ? s : null);
}

/** Paragraph text: spaces collapsed per line, empty lines and edge breaks dropped. */
function cleanText(s) {
  return String(s || '').replace(/[​⁠﻿]/g, '').split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join('\n');
}
function cleanHtml(s) {
  return String(s || '').replace(/[​⁠﻿]/g, '').replace(/[ \t\n ]+/g, ' ')
    .replace(/^(\s|<br>)+|(\s|<br>)+$/g, '').replace(/(<br>\s*){3,}/g, '<br><br>').trim();
}

/** Text frames collect a markdown-ish run (`text`) and an HTML run (`html`). */
const textFrame = (kind, extra = {}) => ({ kind, text: '', html: '', ...extra });

function ricosHtmlToBlocks(html, { maxImageWidth = 980 } = {}) {
  const root = { kind: 'root', blocks: [] };
  const els = []; // open elements: { name, frame? }
  const frames = [root];
  let skip = null; let skipDepth = 0;
  let orphan = null; // text with no paragraph around it (button labels, bare links)

  const nearest = (pred) => { for (let i = frames.length - 1; i >= 0; i -= 1) if (pred(frames[i])) return frames[i]; return null; };
  const container = () => nearest((f) => f.text !== undefined);
  const blockHost = () => nearest((f) => f.kind === 'root' || f.kind === 'li' || f.kind === 'quote' || f.kind === 'cell');

  const flushOrphan = () => {
    if (!orphan) return;
    const text = cleanText(orphan.text);
    if (text) root.blocks.push({ type: 'paragraph', text, html: cleanHtml(orphan.html) });
    orphan = null;
  };
  const textTarget = () => {
    const c = container();
    if (c) return c;
    orphan = orphan || textFrame('orphan');
    return orphan;
  };

  /** Put a finished block where it belongs: inside a list item / quote / cell, or at the top. */
  const place = (block) => {
    const host = blockHost();
    if (host.kind === 'root') { flushOrphan(); root.blocks.push(block); return; }
    const t = block.text ?? (block.items ? block.items.map((it) => it.text).join('\n') : '');
    if (host.kind === 'li') {
      host.blocks.push(block);
      if (t) { host.text += (host.text ? '\n' : '') + t; host.html += (host.html ? '<br>' : '') + (block.html ?? escapeHtml(t)); }
    } else if (host.kind === 'quote' || host.kind === 'cell') {
      if (block.type === 'image') { root.blocks.push(block); return; }
      if (t) { host.text += (host.text ? '\n' : '') + t; host.html += (host.html ? '<br>' : '') + (block.html ?? escapeHtml(t)); }
    }
  };

  const open = (name, attrs) => {
    let frame = null;
    if (name === 'p' || (name === 'div' && 'data-ricos-paragraph' in attrs)) frame = textFrame('p');
    else if (/^h[1-6]$/.test(name)) frame = textFrame('h', { level: Number(name[1]) });
    else if (name === 'ul' || name === 'ol') frame = { kind: 'list', ordered: name === 'ol', items: [] };
    else if (name === 'li') frame = textFrame('li', { blocks: [] });
    else if (name === 'blockquote') frame = textFrame('quote');
    else if (name === 'a') frame = textFrame('a', { href: attrs.href || '' });
    else if (name === 'figure') frame = { kind: 'figure', img: null };
    else if (name === 'figcaption') frame = textFrame('caption');
    else if (name === 'table') frame = { kind: 'table', rows: [] };
    else if (name === 'tr') frame = { kind: 'tr', cells: [] };
    else if (name === 'td' || name === 'th') frame = textFrame('cell');
    else if (name === 'wow-image') {
      const fig = nearest((f) => f.kind === 'figure');
      try {
        const info = JSON.parse(attrs['data-image-info'] || '{}');
        const d = info.imageData || {};
        if (fig && d.uri) fig.info = { uri: mediaId(d.uri), width: d.width, height: d.height };
      } catch { /* not JSON */ }
    }
    if (INLINE[name]) { const c = container(); if (c) c.html += `<${INLINE[name]}>`; }
    if (frame) { if (frame.kind !== 'a' && frame.kind !== 'caption' && frame.kind !== 'cell' && frame.kind !== 'li') flushOrphan(); frames.push(frame); }
    return frame;
  };

  const close = (entry) => {
    const { name, frame } = entry;
    if (INLINE[name]) { const c = container(); if (c && c !== frame) c.html += `</${INLINE[name]}>`; }
    if (!frame) return;
    frames.splice(frames.lastIndexOf(frame), 1);
    switch (frame.kind) {
      case 'p': {
        const text = cleanText(frame.text);
        if (text) place({ type: 'paragraph', text, html: cleanHtml(frame.html) });
        break;
      }
      case 'h': {
        const text = cleanText(frame.text).replace(/\n/g, ' ');
        if (text) place({ type: 'heading', level: frame.level, text, html: cleanHtml(frame.html).replace(/<br>/g, ' ') });
        break;
      }
      case 'quote': {
        const text = cleanText(frame.text);
        if (text) place({ type: 'quote', text, html: cleanHtml(frame.html) });
        break;
      }
      case 'list':
        if (frame.items.length) place({ type: 'list', ordered: frame.ordered, items: frame.items });
        break;
      case 'li': {
        const list = nearest((f) => f.kind === 'list');
        const item = { text: cleanText(frame.text), html: cleanHtml(frame.html) };
        const simple = frame.blocks.length <= 1 && frame.blocks.every((b) => b.type === 'paragraph');
        if (!simple) item.blocks = frame.blocks;
        if (list && (item.text || item.blocks)) list.items.push(item);
        break;
      }
      case 'a': {
        const parent = textTarget();
        const label = frame.text;
        const href = frame.href;
        if (href && SAFE_HREF.test(href) && cleanText(label)) {
          parent.text += `[${label.replace(/[[\]]/g, '')}](${href.replace(/[()\s]/g, encodeURIComponent)})`;
          parent.html += `<a href="${escapeHtml(href)}">${frame.html}</a>`;
        } else { parent.text += label; parent.html += frame.html; }
        break;
      }
      case 'caption': {
        const fig = nearest((f) => f.kind === 'figure');
        if (fig) fig.caption = cleanText(frame.text);
        break;
      }
      case 'figure': {
        const info = frame.info || (frame.img && { uri: mediaId(frame.img.src), width: frame.img.width, height: frame.img.height });
        if (info && info.uri) {
          place({
            type: 'image', uri: info.uri, width: Number(info.width) || null, height: Number(info.height) || null,
            src: wixImageUrl(info.uri, info.width, info.height, maxImageWidth),
            alt: cleanText(frame.img?.alt || ''), caption: frame.caption || '',
          });
        }
        break;
      }
      case 'cell': {
        const tr = nearest((f) => f.kind === 'tr');
        if (tr) tr.cells.push(cleanText(frame.text));
        break;
      }
      case 'tr': {
        const t = nearest((f) => f.kind === 'table');
        if (t && frame.cells.some(Boolean)) t.rows.push(frame.cells);
        break;
      }
      case 'table':
        if (frame.rows.length) place({ type: 'table', rows: frame.rows });
        break;
      default:
    }
  };

  for (const t of tokens(html)) {
    if (skip) {
      if (t.type === 'open' && t.name === skip && !t.selfClosing) skipDepth += 1;
      if (t.type === 'close' && t.name === skip) { skipDepth -= 1; if (!skipDepth) skip = null; }
      continue;
    }
    if (t.type === 'text') {
      const s = decode(t.raw);
      if (!s) continue;
      const c = container();
      if (!c && !s.trim()) continue;
      const target = c || textTarget();
      target.text += s;
      target.html += escapeHtml(s);
      continue;
    }
    if (t.type === 'open') {
      if (SKIP.has(t.name)) { if (!t.selfClosing) { skip = t.name; skipDepth = 1; } continue; }
      if (t.name === 'br') { const c = container(); if (c) { c.text += '\n'; c.html += '<br>'; } continue; }
      if (t.name === 'hr') { place({ type: 'divider' }); continue; }
      if (t.name === 'img') {
        const fig = nearest((f) => f.kind === 'figure');
        const img = { src: t.attrs.src || t.attrs['data-src'] || '', alt: t.attrs.alt || '', width: t.attrs.width, height: t.attrs.height };
        if (fig) { if (!fig.img || !fig.img.src) fig.img = { ...img, alt: img.alt || fig.img?.alt || '' }; } else if (mediaId(img.src)) {
          const uri = mediaId(img.src);
          place({ type: 'image', uri, width: Number(img.width) || null, height: Number(img.height) || null, src: wixImageUrl(uri, img.width, img.height, maxImageWidth), alt: cleanText(img.alt), caption: '' });
        }
        continue;
      }
      if (t.name === 'iframe' || t.name === 'video') {
        if (t.attrs.src && /^https?:/i.test(t.attrs.src)) place({ type: 'embed', src: t.attrs.src });
        if (!t.selfClosing) { skip = t.name; skipDepth = 1; }
        continue;
      }
      if (VOID.has(t.name) || t.selfClosing) { open(t.name, t.attrs); continue; }
      els.push({ name: t.name, frame: open(t.name, t.attrs) });
      continue;
    }
    // close: pop to the matching open element (the markup is well formed; tolerate strays)
    let i = els.length - 1;
    while (i >= 0 && els[i].name !== t.name) i -= 1;
    if (i < 0) continue;
    while (els.length > i) close(els.pop());
  }
  while (els.length) close(els.pop());
  flushOrphan();
  return root.blocks;
}

// ── Ricos JSON (the editor's document) ──────────────────────────────────────────

function inlineOf(nodes) {
  let text = ''; let html = '';
  for (const n of nodes || []) {
    if (n.type === 'TEXT') {
      const raw = n.textData?.text || '';
      const decos = n.textData?.decorations || [];
      let h = escapeHtml(raw).replace(/\n/g, '<br>');
      let t = raw;
      const link = decos.find((d) => d.type === 'LINK')?.linkData?.link?.url;
      if (decos.some((d) => d.type === 'BOLD')) h = `<strong>${h}</strong>`;
      if (decos.some((d) => d.type === 'ITALIC')) h = `<em>${h}</em>`;
      if (decos.some((d) => d.type === 'UNDERLINE')) h = `<u>${h}</u>`;
      if (link && SAFE_HREF.test(link) && raw.trim()) { h = `<a href="${escapeHtml(link)}">${h}</a>`; t = `[${raw.replace(/[[\]]/g, '')}](${link})`; }
      text += t; html += h;
    } else if (n.nodes) {
      const r = inlineOf(n.nodes); text += r.text; html += r.html;
    }
  }
  return { text, html };
}

function ricosJsonToBlocks(doc, { maxImageWidth = 980 } = {}) {
  const out = [];
  const walk = (nodes, sink) => {
    for (const n of nodes || []) {
      switch (n.type) {
        case 'PARAGRAPH': {
          const r = inlineOf(n.nodes);
          const text = cleanText(r.text);
          if (text) sink.push({ type: 'paragraph', text, html: cleanHtml(r.html) });
          break;
        }
        case 'HEADING': {
          const r = inlineOf(n.nodes);
          const text = cleanText(r.text).replace(/\n/g, ' ');
          if (text) sink.push({ type: 'heading', level: n.headingData?.level || 2, text, html: cleanHtml(r.html).replace(/<br>/g, ' ') });
          break;
        }
        case 'BLOCKQUOTE': {
          const r = inlineOf(n.nodes);
          const text = cleanText(r.text);
          if (text) sink.push({ type: 'quote', text, html: cleanHtml(r.html) });
          break;
        }
        case 'BULLETED_LIST':
        case 'ORDERED_LIST': {
          const items = [];
          for (const li of n.nodes || []) {
            const inner = [];
            walk(li.nodes, inner);
            const text = inner.map((b) => b.text || (b.items || []).map((x) => x.text).join('\n')).filter(Boolean).join('\n');
            const item = { text, html: inner.map((b) => b.html || escapeHtml(b.text || '')).filter(Boolean).join('<br>') };
            if (!(inner.length <= 1 && inner.every((b) => b.type === 'paragraph'))) item.blocks = inner;
            if (item.text || item.blocks) items.push(item);
          }
          if (items.length) sink.push({ type: 'list', ordered: n.type === 'ORDERED_LIST', items });
          break;
        }
        case 'IMAGE': {
          const img = n.imageData?.image || {};
          const uri = mediaId(img.src?.id || img.src?.url);
          if (uri) {
            sink.push({
              type: 'image', uri, width: img.width || null, height: img.height || null,
              src: wixImageUrl(uri, img.width, img.height, maxImageWidth),
              alt: cleanText(n.imageData?.altText || ''), caption: cleanText(n.imageData?.caption || ''),
            });
          }
          break;
        }
        case 'DIVIDER': sink.push({ type: 'divider' }); break;
        case 'VIDEO':
        case 'HTML':
        case 'EMBED': {
          const src = n.videoData?.video?.src?.url || n.htmlData?.url || n.embedData?.src;
          if (src && /^https?:/i.test(src)) sink.push({ type: 'embed', src }); else sink.push({ type: 'unknown', node: n.type });
          break;
        }
        default:
          if (n.nodes && n.nodes.length) walk(n.nodes, sink); else sink.push({ type: 'unknown', node: n.type });
      }
    }
  };
  walk(doc?.nodes || [], out);
  return out;
}

// ── back to HTML / text ───────────────────────────────────────────────────────────

/**
 * Clean HTML for blocks. srcFor(block) gives an image's URL (the local copy); an image
 * with no URL is left out.
 */
function blocksToHtml(blocks, srcFor = (b) => b.src) {
  const parts = [];
  for (const b of blocks || []) {
    switch (b.type) {
      case 'paragraph': parts.push(`<p>${b.html ?? escapeHtml(b.text)}</p>`); break;
      case 'heading': { const l = Math.min(Math.max(Number(b.level) || 2, 2), 4); parts.push(`<h${l}>${b.html ?? escapeHtml(b.text)}</h${l}>`); break; }
      case 'quote': parts.push(`<blockquote><p>${b.html ?? escapeHtml(b.text)}</p></blockquote>`); break;
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        const lis = b.items.map((it) => `<li>${it.blocks ? blocksToHtml(it.blocks, srcFor) : (it.html ?? escapeHtml(it.text))}</li>`);
        parts.push(`<${tag}>${lis.join('')}</${tag}>`);
        break;
      }
      case 'image': {
        const src = srcFor(b);
        if (!src) break;
        const size = b.width && b.height ? ` width="${Number(b.width)}" height="${Number(b.height)}"` : '';
        const cap = b.caption ? `<figcaption>${escapeHtml(b.caption)}</figcaption>` : '';
        parts.push(`<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(b.alt || '')}"${size}>${cap}</figure>`);
        break;
      }
      case 'embed': parts.push(`<p><a href="${escapeHtml(b.src)}">${escapeHtml(b.src)}</a></p>`); break;
      case 'divider': parts.push('<hr>'); break;
      case 'table':
        parts.push(`<table><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
        break;
      default:
    }
  }
  return parts.join('\n');
}

/** Plain text of blocks (links shown as their label), one block per line. */
function blocksToText(blocks) {
  const strip = (s) => String(s || '').replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1');
  return (blocks || []).map((b) => {
    if (b.type === 'list') return b.items.map((it) => strip(it.text)).join('\n');
    if (b.type === 'table') return b.rows.map((r) => r.join(' | ')).join('\n');
    return strip(b.text || '');
  }).filter(Boolean).join('\n');
}

/**
 * Markdown-ish text of blocks, the shape koott-f's CareerDetail / BlogArticle fallbacks read:
 * "## " headings, "- " / "1. " list lines, a blank line between blocks, ![alt](src) images.
 */
function blocksToMarkdown(blocks, srcFor = (b) => b.src) {
  const out = [];
  for (const b of blocks || []) {
    if (b.type === 'heading') out.push(`${Number(b.level) <= 2 ? '##' : '###'} ${b.text}`);
    else if (b.type === 'list') out.push(b.items.map((it, i) => `${b.ordered ? `${i + 1}.` : '-'} ${String(it.text).replace(/\n+/g, ' ')}`).join('\n'));
    else if (b.type === 'quote') out.push(`> ${b.text.replace(/\n+/g, ' ')}`);
    else if (b.type === 'image') { const s = srcFor(b); if (s) out.push(`![${(b.alt || '').replace(/[[\]]/g, '')}](${s})`); } else if (b.type === 'table') out.push(b.rows.map((r) => r.join(' | ')).join('\n'));
    else if (b.type === 'embed') out.push(b.src);
    else if (b.text) out.push(b.text);
  }
  return out.join('\n\n');
}

/**
 * Lines typed into a plain Wix text box ("1. …", "- …", "• …") as blocks: runs of numbered
 * lines become an ordered list, runs of dash/bullet lines a bulleted one, the rest paragraphs.
 */
function linesToBlocks(text) {
  const out = [];
  let list = null;
  const flush = () => { if (list && list.items.length) out.push(list); list = null; };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/^['’]\s*(?=[-•])/, '').trim();
    if (!line) { flush(); continue; }
    const num = line.match(/^(\d+)[.)]\s+(.*)$/);
    const dash = line.match(/^(?:[-•▪◦*]|–)\s*(.*)$/);
    if (num || dash) {
      const ordered = Boolean(num);
      if (list && list.ordered !== ordered) flush();
      list = list || { type: 'list', ordered, items: [] };
      const t = (num ? num[2] : dash[1]).trim();
      list.items.push({ text: t, html: escapeHtml(t) });
      continue;
    }
    flush();
    out.push({ type: 'paragraph', text: line, html: escapeHtml(line) });
  }
  flush();
  return out;
}

/** Every image block, nested ones included. */
function imagesIn(blocks) {
  const out = [];
  const walk = (bs) => (bs || []).forEach((b) => {
    if (b.type === 'image') out.push(b);
    if (b.type === 'list') b.items.forEach((it) => walk(it.blocks));
  });
  walk(blocks);
  return out;
}

module.exports = {
  ricosHtmlToBlocks, ricosJsonToBlocks, blocksToHtml, blocksToText, blocksToMarkdown, linesToBlocks, imagesIn, wixImageUrl, mediaId, cleanText,
};
