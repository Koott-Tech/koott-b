/**
 * A session's `report`: one text in parts (story 5.2). First the message to other therapists,
 * then each part for Koott's team under its own heading. koott-f's src/lib/sessionReport.js reads
 * it by the same pattern: change it in both or not at all.
 *
 *   readReport(report)        { message, operations, opening, attachments } (texts, '' when none)
 *   writeReport(parts)        the text again, headings in their exact form
 *   joinReports(old, sent, keep)   part by part: a part that is sent replaces the stored one, an
 *                             empty one keeps it, attachments are added, each once
 *   visiblePart(report)       what finance sees: the text before the first heading
 *   withVisiblePart(report, text)  the stored report with only that part replaced
 *   attachmentsOf(parts)      [{ filename, url }], without the lines that cannot be read as one
 *   hasTeamPart(text)
 */
// Either exactly as the forms write them, anywhere; or in another spelling, on a line of its own.
const EXACT = '--- (?:Message to Operations|Client Opening Statement|Operation Attachments) ---';
const DASH = '(?:[-\\u2010-\\u2015\\u2212]{2,}|[\\u2012-\\u2015\\u2212])';
const SP = '[ \\t\\u00a0\\u1680\\u2000-\\u200d\\u202f\\u205f\\u2060\\u3000\\ufeff]';
const LOOSE = `^${SP}*${DASH}${SP}*(?:message${SP}+to${SP}+operations?|client${SP}+opening${SP}+statement|operations?${SP}+attachments?)${SP}*(?::${SP}*)?${DASH}${SP}*$`;
const TEAM_PART = new RegExp(`${EXACT}|${LOOSE}`, 'gim');

const HEADINGS = {
  operations: '--- Message to Operations ---',
  opening: '--- Client Opening Statement ---',
  attachments: '--- Operation Attachments ---',
};
const partOf = (heading) => (/attach/i.test(heading) ? 'attachments' : /opening/i.test(heading) ? 'opening' : 'operations');
const str = (v) => (typeof v === 'string' ? v : '');
const headingsIn = (text) => [...str(text).matchAll(TEAM_PART)];
const hasTeamPart = (text) => headingsIn(text).length > 0;

function visiblePart(report) {
  const [first] = headingsIn(report);
  return (first ? report.slice(0, first.index) : str(report)).trim();
}

function readReport(report) {
  const text = str(report);
  // Old session notes put "--- Report ---" before the message.
  const parts = { message: visiblePart(text).replace(/^---\s*Report\s*---/, '').trim(), operations: '', opening: '', attachments: '' };
  const found = headingsIn(text);
  // A heading that stands twice: both texts are kept. They are joined once, at the end: one by one,
  // thousands of headings took 5 s in a report of 5 MB (story 5.9).
  const texts = { operations: [], opening: [], attachments: [] };
  found.forEach((h, i) => {
    const under = text.slice(h.index + h[0].length, found[i + 1]?.index).trim();
    if (under) texts[partOf(h[0])].push(under);
  });
  Object.keys(texts).forEach((part) => { parts[part] = texts[part].join(part === 'attachments' ? '\n' : '\n\n'); });
  return parts;
}

const writeReport = ({ message, ...parts }) => [
  message, ...Object.entries(HEADINGS).map(([part, heading]) => parts[part] && `${heading}\n${parts[part]}`),
].filter(Boolean).join('\n\n');

const linesOf = (text) => str(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
// (?=.*$) looks once whether the rest is one line. Without it each `]:` of a long text with a line
// separator (U+2028, U+2029) or a lone \r in it read on to that sign: 0.9 s at 40,000 characters (story 5.9).
const LINE = /^-\s*\[(?=.*$)(.*?)\]:\s*(\S.*)$/;
const attachmentsOf = (parts) => linesOf(parts.attachments).map((l) => LINE.exec(l)).filter(Boolean)
  .map(([, filename, url]) => ({ filename, url: url.trim() }));

/** The stored lines as they are, then each new one whose address (or text) is not there yet. */
function joinAttachments(old, sent) {
  const key = (l) => LINE.exec(l)?.[2].trim() || l;
  const have = new Set(linesOf(old).map(key));
  const added = linesOf(sent).filter((l) => !have.has(key(l)) && have.add(key(l)));
  return [str(old), ...added].filter(Boolean).join('\n');
}

function joinReports(old, sent, keep = () => false) {
  const pick = (part) => (old[part] && (!sent[part] || keep(part)) ? old[part] : sent[part] || '');
  return { message: pick('message'), operations: pick('operations'), opening: pick('opening'), attachments: joinAttachments(old.attachments, sent.attachments) };
}

function withVisiblePart(report, text) {
  const [first] = headingsIn(report);
  return [visiblePart(str(text)), first && report.slice(first.index).trim()].filter(Boolean).join('\n\n');
}

module.exports = { readReport, writeReport, joinReports, visiblePart, withVisiblePart, attachmentsOf, hasTeamPart };
