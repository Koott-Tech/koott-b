/**
 * A therapist's qualifications (18 Dec design update, D0.1; decision F2; migration 0054):
 * the Role and Degree groups of the listing's "Expertise" filter.
 *
 *   psychologists.qualifications  jsonb { roles: [text], degrees: [text] } or null
 *
 *   ROLES, DEGREES              the known values, in display order (0054's backfill writes only
 *                               these; staff may add others)
 *   qualificationsInput(v)      PUT /api/admin/psychologists/:id `qualifications`:
 *                               { roles: [..], degrees: [..] } (a missing list = []), or that object
 *                               as a JSON string; null / '' → null. Each value is trimmed, a known
 *                               value in any spelling becomes its canonical form ("m. phil." →
 *                               "M.Phil", "Ph.D" → "PhD", "consultant psychologist" → "Consultant
 *                               Psychologist"), duplicates dropped, at most MAX_ITEMS of at most
 *                               MAX_LENGTH characters each. → { value } | { error }
 *   publicQualifications(v)     the public answer: always { roles: [..], degrees: [..] } (empty
 *                               lists when not set or before 0054)
 */

const ROLES = Object.freeze([
  'Consultant Psychologist', 'Clinical Psychologist', 'Psychiatrist', 'Couples Therapist',
  'Child Psychologist', 'Counsellor', 'Psychologist',
]);
const DEGREES = Object.freeze(['M.Phil', 'PhD', 'MBBS', 'MD', 'DPM', 'DNB']);

const MAX_ITEMS = 10;
const MAX_LENGTH = 60;

/** Lower case, letters and digits only: "M. Phil." → "mphil", "Ph.D" → "phd". */
const key = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const ALIASES = {
  roles: new Map([
    ...ROLES.map((r) => [key(r), r]),
    [key('Counselor'), 'Counsellor'],
    [key('Couples Counsellor'), 'Couples Therapist'],
    [key('Couple Therapist'), 'Couples Therapist'],
    [key('Child & Adolescent Psychologist'), 'Child Psychologist'],
  ]),
  degrees: new Map(DEGREES.map((d) => [key(d), d])),
};

function cleanList(list, kind) {
  if (list === undefined || list === null) return { value: [] };
  if (!Array.isArray(list)) return { error: `Qualifications ${kind} must be a list.` };
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') return { error: `Each qualification ${kind.slice(0, -1)} must be text.` };
    const v = item.trim().replace(/\s+/g, ' ');
    if (!v) continue;
    if (v.length > MAX_LENGTH) return { error: `A qualification ${kind.slice(0, -1)} is too long (at most ${MAX_LENGTH} characters).` };
    const canonical = ALIASES[kind].get(key(v)) || v;
    if (!out.some((o) => key(o) === key(canonical))) out.push(canonical);
  }
  if (out.length > MAX_ITEMS) return { error: `At most ${MAX_ITEMS} qualification ${kind}.` };
  return { value: out };
}

function qualificationsInput(value) {
  let v = value;
  if (v === null || v === undefined) return { value: null };
  if (typeof v === 'string') {
    if (!v.trim()) return { value: null };
    try { v = JSON.parse(v); } catch (_) { return { error: 'Qualifications must be { roles: [], degrees: [] }.' }; }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'Qualifications must be { roles: [], degrees: [] }.' };
  const roles = cleanList(v.roles, 'roles');
  if (roles.error) return roles;
  const degrees = cleanList(v.degrees, 'degrees');
  if (degrees.error) return degrees;
  return { value: { roles: roles.value, degrees: degrees.value } };
}

const strings = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s.trim()) : []);

function publicQualifications(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { roles: strings(v.roles), degrees: strings(v.degrees) };
}

module.exports = { ROLES, DEGREES, MAX_ITEMS, MAX_LENGTH, qualificationsInput, publicQualifications };
