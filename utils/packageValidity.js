/**
 * A pack's validity (story 3.14, requirement 2; A3; migration 0049). Shown beside "Left to use",
 * never enforced: nothing here refuses, expires or changes a pack when valid_until passes.
 *
 *   parseValidityDays(input)       staff input for packages.validity_days: { value } with a whole
 *                                  number 1–730 (a number, or digits as text) or null (empty:
 *                                  '', null); or { error } for anything else
 *   purchaseValidity(pkg, at)      the client_packages columns a purchase copies: {} when the
 *                                  package has no validity (the row is written as before), else
 *                                  { validity_days, valid_until } with valid_until = the purchase
 *                                  instant + validity_days × 24 h (ISO)
 *   withValidityDays(pkg)          a package for an answer: validity_days an integer or null
 *   clientPackageValidity(cp)      { validity_days, valid_until } for a client pack answer:
 *                                  integer / ISO string, or null
 *   INVALID_MESSAGE
 */
const MAX_DAYS = 730;
const DAY_MS = 24 * 60 * 60 * 1000;
const INVALID_MESSAGE = `Validity must be a whole number of days from 1 to ${MAX_DAYS}, or empty.`;

const asDays = (v) => {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
  return Number.isInteger(n) ? n : null;
};

function parseValidityDays(input) {
  if (input === null || (typeof input === 'string' && input.trim() === '')) return { value: null };
  const n = asDays(input);
  return n !== null && n >= 1 && n <= MAX_DAYS ? { value: n } : { error: INVALID_MESSAGE };
}

const storedDays = (v) => {
  const n = asDays(v);
  return n !== null && n >= 1 ? n : null;
};

const isoOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

function purchaseValidity(pkg, purchasedAt) {
  const days = storedDays(pkg?.validity_days);
  if (days === null) return {};
  const from = Date.parse(purchasedAt);
  const start = Number.isFinite(from) ? from : Date.now();
  return { validity_days: days, valid_until: new Date(start + days * DAY_MS).toISOString() };
}

const withValidityDays = (pkg) => (pkg && typeof pkg === 'object' ? { ...pkg, validity_days: storedDays(pkg.validity_days) } : pkg);

const clientPackageValidity = (cp) => ({
  validity_days: storedDays(cp?.validity_days),
  valid_until: isoOrNull(cp?.valid_until),
});

module.exports = { MAX_DAYS, INVALID_MESSAGE, parseValidityDays, purchaseValidity, withValidityDays, clientPackageValidity };
