/**
 * Which psychologists row each captured koott.in profile is about (load.js). Pure.
 * A person not in REFERENCE goes by the name on their page.
 *
 * REFERENCE is the person each live /service-page/<slug> URL is about, as koott-f's
 * src/data/therapistSeo.js records it (copied 2026-12-09). The page's own h1 is not always
 * the person: fathima-liana's h1 is an old Wix service name ("Fathima Liana") for Liana
 * Sameer, shuhaima-katti's leaves out "Hanna".
 *
 * A profile matches, in order:
 *   1. the row that already carries its slug (a re-run);
 *   2. the row whose name equals the reference name, compared without "Dr", spaces or
 *      marks ("Swathi T O" = "Swathi TO", "R ARUN" = "R Arun");
 *   3. the only row whose name starts the reference name or is started by it
 *      ("Dr. Gayathri V" for "Dr. Gayathri Vijayalakshmi"). Two or more: no match.
 * A row is matched once at most. Rows from the demo seed (@demo.koott.invalid) never match.
 */

const REFERENCE = {
  'adheeba-beevi-bk': 'Adheeba Beevi BK',
  'akash-mohan': 'Akash Mohan',
  'aswathy-sampath': 'Aswathy Sampath',
  'athulya-o': 'Athulya O',
  'ayisha-nejili': 'Ayisha Nejili',
  'dr-aswathi-usha-raman': 'Dr. Aswathi Usha Raman',
  'dr-aswathy-balan': 'Dr. Aswathy Balan',
  'dr-athullya-nair': 'Dr. Athullya Nair',
  'dr-gayathri-vijayalakshmi': 'Dr. Gayathri Vijayalakshmi',
  'dr-sangeetha-o-s-1': 'Dr. Sangeetha O S',
  'dr-thaniya-k-leela': 'Dr. Thaniya K Leela',
  'fathima-hiba': 'Fathima Hiba',
  'fathima-liana': 'Liana Sameer',
  'irene-mariam': 'Irene Cherian',
  'jalita-james': 'Jalita James',
  'jerin-abraham-k': 'Jerin Abraham K',
  'midhun-ramesh': 'Midhun Ramesh',
  'neeraja-s-mahesh': 'Neeraja S Mahesh',
  'nikita-elizabeth-roy': 'Nikita Elizabeth Roy',
  'nisha-p-joy': 'Nisha P Joy',
  'pameela-ajithkumar': 'Pameela Ajithkumar',
  'prijitha': 'Prijitha',
  'r-arun': 'R ARUN',
  'ranina-najeeb': 'Ranina Najeeb',
  'renima-k-prema-1': 'Renima K Prema',
  'shuhaima-katti': 'Shuhaima Hanna Katti',
  'sonu-joseph': 'Sonu Joseph',
  'soumyata-pc': 'Soumyata PC',
  'sreelakshmi-n': 'Sreelakshmi N',
  'sreerag-babu': 'Sreerag Babu',
  'swathi-t-o': 'Swathi T O',
  'thejaswini-m-r': 'Thejaswini M R',
  'thresiamma-g': 'Thresiamma G',
  'zuhana-r-iqbal': 'Zuhana R Iqbal',
};

/** People on koott.in with no row here: added as not listed, not bookable. */
const ADD_IF_MISSING = ['neeraja-s-mahesh', 'renima-k-prema-1'];
/**
 * The same for a therapist page that is new on koott.in since (wix-backup/refresh.js marks the
 * profile): the page answers at its address, and booking stays off until staff switch them on.
 */
const addIfMissing = (p) => ADD_IF_MISSING.includes(p.slug) || p.found_by === 'refresh';

/** "Dr. Swathi T O" -> "swathito". */
const keyOf = (v) => String(v || '').toLowerCase().trim().replace(/^dr\b\.?[\s-]*/, '').replace(/[^a-z0-9]/g, '');
const rowName = (r) => `${r.first_name || ''} ${r.last_name || ''}`.replace(/\s+/g, ' ').trim();
const isDemo = (r) => /@demo\.koott\.invalid$/i.test(r.email || '');

/**
 * @param profiles  bundle therapists ({ slug, name })
 * @param rows      psychologists rows ({ id, first_name, last_name, email, slug })
 * @returns [{ slug, person, row, how, several }]  row null when nothing fits; how: 'slug' | 'name' | 'prefix' | null;
 *   several: the rows that fit equally well, so that none was taken
 */
function matchProfiles(profiles, rows, reference = REFERENCE) {
  const pool = (rows || []).filter((r) => !isDemo(r));
  const taken = new Set();
  const results = (profiles || []).map((p) => ({ slug: p.slug, person: reference[p.slug] || p.name, row: null, how: null }));

  // Pass 1: rows that already carry the slug, so a re-run keeps every pairing.
  results.forEach((m) => {
    const r = pool.find((x) => x.slug === m.slug);
    if (r) { m.row = r; m.how = 'slug'; taken.add(r.id); }
  });
  // Pass 2: exact name, then a unique prefix.
  results.filter((m) => !m.row).forEach((m) => {
    const want = keyOf(m.person);
    if (!want) return;
    const free = pool.filter((r) => !taken.has(r.id) && !r.slug);
    const same = free.filter((r) => keyOf(rowName(r)) === want);
    if (same.length > 1) m.several = same;
    let hit = same.length === 1 ? same[0] : null;
    let how = hit ? 'name' : null;
    if (!hit && !same.length) {
      const pre = free.filter((r) => { const k = keyOf(rowName(r)); return k && (k.startsWith(want) || want.startsWith(k)); });
      if (pre.length === 1) { [hit] = pre; how = 'prefix'; } else if (pre.length) m.several = pre;
    }
    if (hit) { m.row = hit; m.how = how; taken.add(hit.id); }
  });
  return results;
}

/** "Neeraja S Mahesh" -> { first_name: 'Neeraja S', last_name: 'Mahesh' } (the stored rows' pattern). */
function splitName(name) {
  const parts = String(name || '').replace(/\s+/g, ' ').trim().split(' ');
  if (parts.length < 2) return { first_name: parts[0] || '', last_name: '' };
  return { first_name: parts.slice(0, -1).join(' '), last_name: parts[parts.length - 1] };
}

module.exports = { REFERENCE, ADD_IF_MISSING, addIfMissing, matchProfiles, splitName, keyOf, rowName };
