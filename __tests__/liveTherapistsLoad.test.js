/**
 * Matching captured koott.in profiles to psychologists rows (scripts/live-therapists),
 * and the loader's local-only guard and new-row shape.
 */
const { matchProfiles, splitName, REFERENCE, ADD_IF_MISSING } = require('../scripts/live-therapists/match');
const {
  targetOf, resolveTarget, newRowFor, individualPrice, changed, seoOf, fillsFor, isOwnRow, DEMO,
} = require('../scripts/live-therapists/load');
const {
  yearsFromExperience, languagesOf, approachesFromProse, postgraduateOf,
} = require('../scripts/live-therapists/parse');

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

  it('adds the details the page states: years, languages, approaches named in prose, postgraduate', () => {
    const row = newRowFor({
      slug: 'renima-k-prema-1', name: 'Renima K Prema', booking_options: [], price_low: 1699,
      experience: 'over six years of experience', experience_years: 6,
      languages: ['English', 'Hindi', 'Malayalam'], approaches: [], approaches_prose: ['Behaviour Therapy', 'CBT'],
      postgraduate: 'Clinical Psychology',
    });
    expect(row).toMatchObject({
      experience_years: 6, languages: ['English', 'Hindi', 'Malayalam'], approaches: 'Behaviour Therapy\nCBT', pg_college: 'Clinical Psychology',
    });
  });

  it('splits names the way the stored rows do', () => {
    expect(splitName('Neeraja  S Mahesh')).toEqual({ first_name: 'Neeraja S', last_name: 'Mahesh' });
    expect(splitName('Prijitha')).toEqual({ first_name: 'Prijitha', last_name: '' });
  });
});

describe('loader targets', () => {
  const env = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'k' };
  const argv = (...a) => ['node', 'load.js', ...a];

  it('local by default, only on 127.0.0.1 / localhost', () => {
    expect(resolveTarget(argv(), env)).toMatchObject({ ok: true, kind: 'local' });
    expect(resolveTarget(argv('--target', 'local'), env)).toMatchObject({ ok: true, kind: 'local' });
    expect(resolveTarget(argv(), { ...env, SUPABASE_URL: 'https://abc.supabase.co' }).ok).toBe(false);
    expect(resolveTarget(argv(), { SUPABASE_URL: env.SUPABASE_URL }).ok).toBe(false); // no key
  });

  it('demo is the koott-demo project through its ap-south-1 pooler, and nothing else', () => {
    const t = resolveTarget(argv('--target', 'demo'), { PGPW: 'x' });
    expect(t).toMatchObject({ ok: true, kind: 'demo', ref: 'pbbvlopspprdjmqsksrw', user: 'postgres.pbbvlopspprdjmqsksrw', port: 5432 });
    expect(t.hosts).toEqual(['aws-0-ap-south-1.pooler.supabase.com', 'aws-1-ap-south-1.pooler.supabase.com']);
    expect(resolveTarget(argv('--target', 'demo'), { PGPW: 'x', SUPABASE_REF: DEMO.ref }).ok).toBe(true);
  });

  it('refuses any other project ref, a missing password, or another target name', () => {
    expect(resolveTarget(argv('--target', 'demo'), { PGPW: 'x', SUPABASE_REF: 'someotherprojectref' })).toMatchObject({ ok: false });
    expect(resolveTarget(argv('--target', 'demo'), {})).toMatchObject({ ok: false });
    ['production', 'prod', 'hosted', ''].forEach((name) => {
      expect(resolveTarget(argv('--target', name), { ...env, PGPW: 'x' }).ok).toBe(false);
    });
    expect(Object.isFrozen(DEMO)).toBe(true);
  });
});

describe('filling details into existing rows', () => {
  const profile = {
    slug: 'neeraja-s-mahesh', experience_years: 6, languages: ['English', 'Malayalam'],
    approaches: ['CBT', 'Behavioural Therapy'], postgraduate: 'Clinical Psychology, Kannur University',
  };
  const own = { id: 'n', slug: 'neeraja-s-mahesh', email: 'neeraja-s-mahesh@therapists.koott.invalid', user_id: null, experience_years: 0, languages: [], approaches: null, pg_college: null };
  const real = { id: 'r', email: 'someone@koott.in', user_id: 'u1', experience_years: 0, languages: [], approaches: null, pg_college: null };

  it('knows its own rows: Neeraja / Renima with the email it gave them and no login', () => {
    expect(isOwnRow(own)).toBe(true);
    expect(isOwnRow(real)).toBe(false);
    expect(isOwnRow({ ...own, user_id: 'u' })).toBe(false);
    // The local seed gives every therapist a placeholder email: that alone is not ours.
    expect(isOwnRow({ ...real, slug: 'akash-mohan', email: 'akash-mohan@therapists.koott.invalid', user_id: null })).toBe(false);
    expect(isOwnRow({ ...own, email: 'neeraja@koott.in' })).toBe(false);
  });

  it('fills every stated detail into its own empty row', () => {
    expect(fillsFor(own, profile)).toEqual({
      experience_years: 6, languages: ['English', 'Malayalam'], approaches: 'CBT\nBehavioural Therapy', pg_college: 'Clinical Psychology, Kannur University',
    });
  });

  it('fills only years and languages into a real row, and only where empty', () => {
    expect(fillsFor(real, profile)).toEqual({ experience_years: 6, languages: ['English', 'Malayalam'] });
    expect(fillsFor({ ...real, experience_years: 3, languages: ['Malayalam'] }, profile)).toEqual({});
  });

  it('never overwrites a value already there, even on its own row', () => {
    expect(fillsFor({ ...own, experience_years: 9, languages: ['Tamil'], approaches: 'EMDR', pg_college: 'X' }, profile)).toEqual({});
  });

  it('writes nothing the page does not state', () => {
    expect(fillsFor(own, { slug: 'x', experience_years: null, languages: [], approaches: [] })).toEqual({});
  });
});

describe('parse: details stated in the bio', () => {
  it.each([
    ['over six years of experience', 6], ['5+ years of experience', 5], ['over 10+ years of experience', 10],
    ['two years of experience', 2], ['2.5 years of experience', 2], [null, null], ['years of experience', null],
  ])('%s -> %s years', (phrase, years) => {
    expect(yearsFromExperience(phrase)).toBe(years);
  });

  it('a degree stops where the sentence goes on to the years of experience', () => {
    const { postgraduateOf } = require('../scripts/live-therapists/parse');
    expect(postgraduateOf("I have a Master's degree in Psychology and two years of experience supporting children, and adults.")).toBe('Psychology');
    expect(postgraduateOf("She holds a Master's degree in Clinical Psychology from the University of Calicut, with 3 years of experience.")).toBe('Clinical Psychology, University of Calicut');
  });

  it('finds languages after "therapy in", in the order written', () => {
    expect(languagesOf('Renima provides therapy in English, Hindi and Malayalam, helping clients.')).toEqual(['English', 'Hindi', 'Malayalam']);
    expect(languagesOf('Fluent in English and Malayalam.')).toEqual(['English', 'Malayalam']);
    expect(languagesOf('She grew up in Kerala speaking with families from Tamil Nadu')).toEqual(['Tamil']);
    expect(languagesOf('Works with Malayalam film industry clients.')).toEqual([]);
  });

  it('takes approaches named in a sentence only when they are a list of named methods', () => {
    expect(approachesFromProse('Her approach is grounded in evidence-based practices, including Behaviour Therapy, Cognitive Behavioural Therapy (CBT), and Queer-Affirmative Therapy.'))
      .toEqual(['Behaviour Therapy', 'Cognitive Behavioural Therapy (CBT)', 'Queer-Affirmative Therapy']);
    expect(approachesFromProse('My approach integrates psychodynamic understanding, mindfulness-based techniques and care.')).toEqual([]);
  });

  it('reads the postgraduate degree as "subject, institution"', () => {
    expect(postgraduateOf('I am a Consultant Psychologist with a postgraduate degree in Clinical and Counselling Psychology from the School of Behavioural Sciences, Kannur University. My work'))
      .toBe('Clinical and Counselling Psychology, School of Behavioural Sciences, Kannur University');
    expect(postgraduateOf('Psychologist with a Master’s degree in Clinical Psychology, and is currently pursuing doctoral research.')).toBe('Clinical Psychology');
    expect(postgraduateOf('No degree mentioned.')).toBeNull();
  });
});
