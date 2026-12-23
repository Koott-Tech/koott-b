/**
 * Two phone numbers that are the same one, however they are written: spaces, dashes, 0 or +91 in
 * front of an Indian number. An empty one is the same as none.
 */
const digits = (v) => String(v || '').replace(/\D/g, '').replace(/^0+/, '');
/** An Indian number as its ten digits; any other as it is. */
const core = (v) => { const d = digits(v); return d.length === 12 && d.startsWith('91') ? d.slice(2) : d; };

const samePhone = (a, b) => Boolean(core(a)) && core(a) === core(b);

/** A LIKE pattern that finds every spelling of it (and more: check the rows with samePhone). */
const phonePattern = (v) => `%${core(v).split('').join('%')}%`;

module.exports = { samePhone, phonePattern, digits };
