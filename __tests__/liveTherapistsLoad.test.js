/**
 * Matching captured koott.in profiles to psychologists rows (scripts/live-therapists),
 * and the loader's local-only guard and new-row shape.
 */
const { matchProfiles, splitName, REFERENCE, ADD_IF_MISSING } = require('../scripts/live-therapists/match');
const { targetOf, newRowFor, individualPrice, changed, seoOf } = require('../scripts/live-therapists/load');

const r = (id, first_name, last_name, extra = {}) => ({ id, first_name, last_name, email: `${id}@therapists.koott.invalid`, slug: null, ...extra });
const p = (slug, name) => ({ slug, name });

describe('matchProfiles', () => {
  const rows = [
    r('liana', 'Liana', 'Sameer'),
    r('irene', 'Irene', 'Cherian'),
    r('swathi', 'Swathi', 'TO'),
    r('prijitha', 'Prijitha', ''),
    r('gayathri', 'Dr. Gayathri', 'V'),
    r('sangeetha', 'Dr. Sangeetha O', 'S'),
    r('arun', 'R', 'Arun'),
    r('shuhaima', 'Shuhaima Hanna', 'Katti'),
    r('demo', 'Fathima', 'Hiba', { email: 'x@demo.koott.invalid' }),
  ];
  const by = (res) => Object.fromEntries(res.map((m) => [m.slug, m.row ? `${m.row.id}/${m.how}` : null]));

  it('uses the reference person for each live slug, not the URL or h1', () => {
    const res = matchProfiles([
      p('fathima-liana', 'Fathima Liana'), p('irene-mariam', 'Irene Cherian'), p('swathi-t-o', 'Swathi T O'),
      p('prijitha', 'Prijitha'), p('dr-gayathri-vijayalakshmi', 'Dr. Gayathri Vijayalakshmi'),
      p('dr-sangeetha-o-s-1', 'Dr. Sangeetha O S'), p('r-arun', 'R ARUN'), p('shuhaima-katti', 'Shuhaima Katti'),
    ], rows);
    expect(by(res)).toEqual({
      'fathima-liana': 'liana/name',
      'irene-mariam': 'irene/name',
      'swathi-t-o': 'swathi/name',
      prijitha: 'prijitha/name',
      'dr-gayathri-vijayalakshmi': 'gayathri/prefix',
      'dr-sangeetha-o-s-1': 'sangeetha/name',
      'r-arun': 'arun/name',
      'shuhaima-katti': 'shuhaima/name',
    });
  });

  it('leaves people with no row unmatched, and never matches demo-seed rows', () => {
    const res = matchProfiles([p('neeraja-s-mahesh', 'Neeraja S Mahesh'), p('fathima-hiba', 'Fathima Hiba')], rows);
    expect(by(res)).toEqual({ 'neeraja-s-mahesh': null, 'fathima-hiba': null });
  });

  it('keeps a row that already carries the slug (re-run), and matches each row once', () => {
    const withSlug = [r('liana', 'Liana', 'Sameer', { slug: 'fathima-liana' }), r('n', 'Neeraja S', 'Mahesh', { slug: 'neeraja-s-mahesh' })];
    const res = matchProfiles([p('fathima-liana', 'x'), p('neeraja-s-mahesh', 'x'), p('liana-sameer', 'Liana Sameer')], withSlug, { ...REFERENCE, 'liana-sameer': 'Liana Sameer' });
    expect(by(res)).toEqual({ 'fathima-liana': 'liana/slug', 'neeraja-s-mahesh': 'n/slug', 'liana-sameer': null });
  });

  it('does not guess when two rows fit', () => {
    const res = matchProfiles([p('aswathy-x', 'Aswathy')], [r('a', 'Aswathy', 'Sampath'), r('b', 'Aswathy', 'Balan')], { 'aswathy-x': 'Aswathy' });
    expect(res[0].row).toBeNull();
  });

  it('knows all 34 people and only adds Neeraja and Renima', () => {
    expect(Object.keys(REFERENCE)).toHaveLength(34);
    expect(REFERENCE).not.toHaveProperty('koottukaari');
    expect(ADD_IF_MISSING).toEqual(['neeraja-s-mahesh', 'renima-k-prema-1']);
  });
});

describe('loader', () => {
  it('runs only against 127.0.0.1 / localhost', () => {
    expect(targetOf({ SUPABASE_URL: 'http://127.0.0.1:54321' }).local).toBe(true);
    expect(targetOf({ SUPABASE_URL: 'http://localhost:54321' }).local).toBe(true);
    expect(targetOf({ SUPABASE_URL: 'https://abc.supabase.co' }).local).toBe(false);
    expect(targetOf({ NEXT_PUBLIC_SUPABASE_URL: 'https://abc.supabase.co', SUPABASE_URL: 'http://127.0.0.1:54321' }).local).toBe(false);
    expect(targetOf({}).local).toBe(false);
  });

  it('adds a missing person as not listed, with the live slug, SEO text and Wix photo', () => {
    const profile = {
      slug: 'renima-k-prema-1', name: 'Renima K Prema', designation: 'Consultant Psychologist',
      title: 'Renima | Koott', description: 'Book Renima.', about: 'About.', photo_url: 'https://static.wixstatic.com/media/r~mv2.webp',
      specialisations: ['Anxiety'], approaches: [], languages: [], experience: null, price_low: 1699,
      booking_options: ['Individual – 1 Session: INR 1699', 'Packages: 3 Sessions – 4699'],
    };
    const row = newRowFor(profile);
    expect(row).toMatchObject({
      first_name: 'Renima K', last_name: 'Prema', is_active: false, slug: 'renima-k-prema-1',
      seo_title: 'Renima | Koott', seo_description: 'Book Renima.', individual_session_price: 1699,
      cover_image_url: profile.photo_url, profile_picture_url: profile.photo_url, approaches: null,
      email: 'renima-k-prema-1@therapists.koott.invalid',
    });
    expect(row).not.toHaveProperty('user_id');
    expect(row).not.toHaveProperty('experience_years');
  });

  it('reads the individual price from the booking options, else the lowest price', () => {
    expect(individualPrice({ booking_options: ['Individual – 1 Session: INR 1,299'], price_low: 999 })).toBe(1299);
    expect(individualPrice({ booking_options: [], price_low: 999 })).toBe(999);
  });

  it('writes only what differs', () => {
    const prof = { slug: 's', title: 'T', description: 'D' };
    expect(changed({ slug: 's', seo_title: 'T', seo_description: 'D', first_name: 'x' }, seoOf(prof))).toEqual({});
    expect(changed({ slug: null, seo_title: 'T', seo_description: null }, seoOf(prof))).toEqual({ slug: 's', seo_description: 'D' });
  });

  it('splits names the way the stored rows do', () => {
    expect(splitName('Neeraja  S Mahesh')).toEqual({ first_name: 'Neeraja S', last_name: 'Mahesh' });
    expect(splitName('Prijitha')).toEqual({ first_name: 'Prijitha', last_name: '' });
  });
});
