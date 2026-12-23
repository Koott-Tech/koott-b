/**
 * An email address whose ending is mistyped still gets its mail (story 5.3, criterion 1; production
 * 8b9e6b0). Only the endings listed here, whole and exact, are changed, and only in the email that is
 * sent: the part before the @ is never touched, and the stored address stays as it was typed.
 *
 *   correctAddress('meera@gmai.com')      'meera@gmail.com'
 *   correctRecipients(value)              { value, corrected }: any shape the mail library takes (a
 *                                         text with commas, a list, { name, address });
 *                                         `corrected`: ['gmai.com -> gmail.com'], endings only
 */
const MISTYPED = {
  'gmail.com': ['gmai.com', 'gmial.com', 'gmil.com', 'gmali.com', 'gamil.com', 'gnail.com', 'gmaill.com', 'gmsil.com', 'gmail.co', 'gmail.cm', 'gmail.con', 'gmail.comm', 'gmailc.om', 'gmail.om'],
  'yahoo.com': ['yahooo.com', 'yaho.com', 'yhaoo.com', 'yahoo.cm', 'yahoo.con'],
  'hotmail.com': ['hotmai.com', 'hotmial.com', 'hotmil.com', 'hotmaill.com', 'hotmail.co', 'hotmail.con'],
  'outlook.com': ['outlok.com', 'outllook.com', 'outlook.con'],
  'icloud.com': ['iclod.com', 'icloud.con'],
  'rediffmail.com': ['rediffmail.co', 'redifmail.com'],
};
const RIGHT = new Map(Object.entries(MISTYPED).flatMap(([right, wrong]) => wrong.map((w) => [w, right])));

const rightEnding = (ending) => RIGHT.get(String(ending).trim().toLowerCase()) || null;

function correctAddress(address) {
  if (typeof address !== 'string') return address;
  const at = address.lastIndexOf('@');
  const right = at > 0 ? rightEnding(address.slice(at + 1)) : null;
  return right ? `${address.slice(0, at + 1)}${right}` : address;
}

function correctRecipients(value) {
  const corrected = [];
  const note = (ending, right) => { corrected.push(`${ending.trim().toLowerCase()} -> ${right}`); return right; };
  const fix = (v) => {
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === 'object') return { ...v, address: fix(v.address) };
    if (typeof v !== 'string') return v;
    // Every "@ending" of the text that ends there: before a comma, a semicolon, a space, a > or the end.
    return v.replace(/@([A-Za-z0-9.-]+)(?=[\s,;>]|$)/g, (all, ending) => { const right = rightEnding(ending); return right ? `@${note(ending, right)}` : all; });
  };
  return { value: fix(value), corrected };
}

module.exports = { correctAddress, correctRecipients, MISTYPED };
