/**
 * Looks for things in a text in time that grows with its length, not with the square of it
 * (story 5.9, criterion 2). Each does what one regular expression did, with the same result; the
 * expression started again from every place in a long value, and Node answers nobody else
 * meanwhile. __tests__/slowPatternsEverywhere.test.js finds a new expression of that kind.
 */

/** ASCII letters only: the length stays the same, so a place in one text is that place in the other. */
const lower = (s) => s.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * Looks for the next `what` from a place that only ever moves forward: the last answer is kept
 * while it still lies ahead, so the whole text is read once. -1: none from there on.
 */
function ahead(text, what) {
  let at = -2;
  return (from) => {
    if (at !== -1 && at < from) {
      if (typeof what === 'string') at = text.indexOf(what, from);
      else { what.lastIndex = from; const m = what.exec(text); at = m ? m.index : -1; }
    }
    return at;
  };
}

/** The parts (lower case) one after another on the same line, in any case. As /one.*two.*three/i. */
function saysInOrder(text, ...parts) {
  return lower(String(text || '')).split(/[\n\r\u2028\u2029]/).some((line) => {
    let from = 0;
    return parts.every((part) => {
      const at = line.indexOf(part, from);
      from = at + part.length;
      return at >= 0;
    });
  });
}

/** As s.replace(/<[^>]*>/g, ''). */
function withoutTags(s) {
  let out = '';
  let at = 0;
  for (;;) {
    const open = s.indexOf('<', at);
    const close = open < 0 ? -1 : s.indexOf('>', open);
    if (close < 0) return out + s.slice(at);
    out += s.slice(at, open);
    at = close + 1;
  }
}

/** `<name ...>` to the first `</name>`, removed; any case. As /<name\b[^<]*(?:(?!<\/name>)<[^<]*)*<\/name>/gi. */
function withoutElement(s, name) {
  const small = lower(s);
  const open = ahead(small, `<${name}`);
  const close = ahead(small, `</${name}>`);
  let out = '';
  let kept = 0;
  for (let at = open(0); at >= 0; at = open(at + 1)) {
    const inside = at + name.length + 1;
    if (/\w/.test(s.charAt(inside))) continue; // <scripted is another word
    const end = close(inside);
    if (end < 0) break;
    out += s.slice(kept, at);
    kept = end + name.length + 3;
    at = kept - 1;
  }
  return out + s.slice(kept);
}

/**
 * Every element `<name...>...</name>` that begins and, after its `>`, ends on one line, in order.
 * `opening` is a global pattern for `<name` with the name in group 1. As
 * s.match(/<(name|...)[^>]*>.*?<\/\1>/gi) || [].
 */
function elementsOnOneLine(s, opening) {
  const small = lower(s);
  const tagEnd = ahead(small, '>');
  const newLine = ahead(small, /[\n\r\u2028\u2029]/g);
  const closing = {};
  const found = [];
  opening.lastIndex = 0;
  for (let m = opening.exec(small); m; m = opening.exec(small)) {
    const name = m[1];
    closing[name] ||= ahead(small, `</${name}>`);
    const from = tagEnd(m.index + m[0].length);
    if (from < 0) break;
    const end = closing[name](from + 1);
    const line = newLine(from + 1);
    if (end >= 0 && (line < 0 || end < line)) {
      const after = end + name.length + 3;
      found.push(s.slice(m.index, after));
      opening.lastIndex = after;
    }
  }
  return found;
}

/** An address without the slashes at its end. As s.trim().replace(/\/+$/, ''). */
function withoutEndSlashes(s) {
  const text = String(s).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end -= 1;
  return text.slice(0, end);
}

module.exports = { saysInOrder, withoutTags, withoutElement, elementsOnOneLine, withoutEndSlashes };
