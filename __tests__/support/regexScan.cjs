/**
 * The regular expressions written in a source file, for the test that times every pattern of
 * the redaction (story 5.9). A small reader of JavaScript: it steps over comments, strings and
 * template text, and goes into ${...}.
 *
 *   regexLiterals(src)  [{ pattern, flags, line }]
 *   hiddenPatterns(src) the lines that make a pattern another way (RegExp(...), or a string
 *                       given to match / matchAll / search), which cannot be read from here
 */
const AFTER_VALUE = /[\w$)\]]/;
const AFTER_WORD = /\b(return|typeof|case|in|of|do|else|void|yield|await)$/;

function scan(src) {
  const found = [];
  let code = ''; // the source with comments, string contents and patterns blanked
  let i = 0;
  const lineAt = (at) => src.slice(0, at).split('\n').length;
  const skip = (to) => { code += src.slice(i, to).replace(/[^\n]/g, ' '); i = to; };
  const quoted = (q) => {
    let j = i + 1;
    while (j < src.length && src[j] !== q) j += src[j] === '\\' ? 2 : 1;
    code += q; i += 1; skip(j); code += q; i = j + 1;
  };
  const pattern = () => {
    let j = i + 1;
    let inClass = false;
    while (src[j] !== '/' || inClass) {
      if (src[j] === '\\') j += 1;
      else if (src[j] === '[') inClass = true;
      else if (src[j] === ']') inClass = false;
      j += 1;
      if (j >= src.length) throw new Error(`a pattern without an end at line ${lineAt(i)}`);
    }
    const flags = src.slice(j + 1).match(/^[a-z]*/)[0];
    found.push({ pattern: src.slice(i + 1, j), flags, line: lineAt(i) });
    skip(j + 1 + flags.length);
  };
  const template = () => {
    code += '`'; i += 1;
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') skip(i + 2);
      else if (src.startsWith('${', i)) { skip(i + 2); block('}'); } else skip(i + 1);
    }
    code += '`'; i += 1;
  };
  function block(end) {
    let open = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === end && open === 0) { skip(i + 1); return; }
      if (src.startsWith('//', i)) { const n = src.indexOf('\n', i); skip(n < 0 ? src.length : n); } else if (src.startsWith('/*', i)) skip(src.indexOf('*/', i) + 2);
      else if (c === "'" || c === '"') quoted(c);
      else if (c === '`') template();
      else if (c === '/') {
        const before = code.trimEnd();
        if (AFTER_VALUE.test(before.slice(-1)) && !AFTER_WORD.test(before.slice(-12))) { code += c; i += 1; } else pattern();
      } else {
        if (c === '{') open += 1;
        if (c === '}') open -= 1;
        code += c; i += 1;
      }
    }
  }
  block('');
  return { found, code };
}

const regexLiterals = (src) => scan(src).found;
const hiddenPatterns = (src) => scan(src).code.split('\n')
  .map((text, n) => ({ text: text.trim(), line: n + 1 }))
  .filter(({ text }) => /\bRegExp\s*\(|\.(match|matchAll|search)\(\s*['"`]/.test(text));

module.exports = { regexLiterals, hiddenPatterns };
