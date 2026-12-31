/**
 * 31 Dec 2026: fuller demo data on the beta. scripts/seedDemoGaps.js (what a card, a profile and booking
 * still lack) and the free times of scripts/seedDemoAvailability.js. Pure functions; no database. The real
 * run: deploy/local-aws/betaFillFlow.js. That each script refuses production: seedScriptsRefuseProduction.test.js.
 */
Object.assign(process.env, require('./support/envTestKit.cjs').REQUIRED_OK);
const { gapsFor, pagePrices, qualificationsFor, toSwitchOn } = require('../scripts/seedDemoGaps');
const { livePages } = require('../scripts/seedDemoProfileExtras');
const { DATA, isPsychiatrist, packagesFor } = require('../scripts/importKoottTherapists');
const { MENUS, menuOf, datesFrom } = require('../scripts/seedDemoAvailability');
const { FULLY_BOOKED } = require('../scripts/beta/fill');
const { chosen } = require('../scripts/beta/therapistLogins');
const { priorityPlan, DEMO_ORDER } = require('../scripts/demo-therapist-data/derive');
const { workingWindows, cutSessions, sessionMinutes } = require('../utils/sessionSlots');

const pages = livePages();
const row = (over) => ({ id: '0d310000-0000-4000-8000-000000000001', first_name: 'Asha', last_name: 'K', slug: 'asha-k', designation: 'Consultant Psychologist', is_active: true, shown_on_site: true, ...over });
const madhuri = row({ id: '0d310000-0000-4000-8000-000000000002', first_name: 'Madhuri Anil', last_name: 'Pawar', slug: 'madhuri-anil-pawar', is_active: false });

it('the prices read from a saved page are those of the list, for every psychologist in it', () => {
  const psychologists = DATA.filter((t) => !isPsychiatrist(t));
  const listOf = (t) => packagesFor('id', t).map((p) => `${p.package_type} ${p.price}`);
  const unlike = psychologists.filter((t) => pages.has(t.slug) && String(listOf(t)) !== String(listOf({ ...t, ...pagePrices(pages.get(t.slug)) })));
  expect(psychologists.length).toBeGreaterThan(25);
  expect(unlike.map((t) => t.slug)).toEqual([]);
  expect(pagePrices(null).individual_session_price).toBeNull();
});

it('fills only what is empty, the same on every run, and a second run has nothing left', () => {
  const page = { languages: ['English', 'Hindi'], experience_years: null, booking_options: ['Individual – 1 Session: INR 1,749'] };
  const patch = gapsFor(row(), page);
  expect(patch).toEqual({ languages: ['English', 'Hindi'], experience_years: expect.any(Number), qualifications: { roles: ['Consultant Psychologist'], degrees: [] }, individual_session_price: 1749 });
  expect(patch.experience_years).toBeGreaterThanOrEqual(2);
  expect(gapsFor(row(), page)).toEqual(patch);
  expect(gapsFor(row(patch), page)).toEqual({});
  expect(gapsFor(row({ languages: ['Tamil'], experience_years: 9, qualifications: { roles: [], degrees: [] }, individual_session_price: 500 }), page)).toEqual({});
  expect(gapsFor(row(), null)).not.toHaveProperty('individual_session_price'); // no price is made up
  expect(qualificationsFor({ designation: 'Clinical Psychologist - M.Phil' })).toEqual({ roles: ['Clinical Psychologist'], degrees: ['M.Phil'] });
  expect(qualificationsFor({ designation: 'Consultant Psychiatrist' })).toEqual({ roles: ['Psychiatrist'], degrees: ['MBBS', 'MD'] });
});

describe('Madhuri, who has a page and no booking yet', () => {
  it('is switched on once, with the prices of her page, and gets her place', () => {
    expect([...toSwitchOn([row(), madhuri], new Set([row().id]), pages)]).toEqual([madhuri.id]);
    expect(packagesFor(madhuri.id, { designation: madhuri.designation, slug: madhuri.slug, ...pagePrices(pages.get(madhuri.slug)) }).map((p) => [p.package_type, p.price]))
      .toEqual([['individual', 749], ['couple', 1299], ['package_3', 2099], ['package_6', 3899], ['package_9', 5599], ['couple_package_3', 3599]]);
    expect(DEMO_ORDER.indexOf('Madhuri')).toBe(6);
    expect(priorityPlan([{ ...madhuri, is_active: true }]).filter((p) => p.id)).toEqual([expect.objectContaining({ target: 'Madhuri', place: 1 })]);
  });
  it('stays off when staff switched her off again, when she is not shown, and when her place is taken', () => {
    expect(toSwitchOn([madhuri], new Set([madhuri.id]), pages).size).toBe(0);
    expect(toSwitchOn([{ ...madhuri, shown_on_site: false }], new Set(), pages).size).toBe(0);
    expect(toSwitchOn([row({ first_name: 'Madhuri' }), madhuri], new Set(), pages).size).toBe(0);
  });
  it('nobody else is switched on, and nobody without a saved price', () => {
    expect(toSwitchOn([row({ is_active: false, slug: 'neeraja-s-mahesh', first_name: 'Neeraja' }), { ...madhuri, slug: 'elsewhere' }], new Set(), pages).size).toBe(0);
  });
});

it.each(['individual', 'couple', 'psychiatry_15'])('free times for %s: every therapist has a morning, an afternoon and an evening on several days of any two weeks', (kind) => {
  const part = (s) => (s < 720 ? 'morning' : s < 1020 ? 'afternoon' : 'evening'); // koott-f src/lib/sessionSlots.js
  for (let from = 1; from <= 7; from += 1) {
    for (let ti = 0; ti < MENUS.length; ti += 1) {
      const whole = datesFrom(new Date(2027, 0, from), 14).filter((d) => new Set(cutSessions(workingWindows(menuOf(d, ti)), sessionMinutes(kind)).map(part)).size === 3);
      expect(whole.length).toBeGreaterThanOrEqual(4);
    }
  }
});

it('the one who is fully booked is listed, is none of the first places, and has no login', () => {
  const list = DATA.map((t, i) => ({ id: String(i), is_active: true, ...t }));
  const him = list.find((t) => t.slug === FULLY_BOOKED);
  expect(him).toBeTruthy();
  expect(priorityPlan(list).map((p) => p.id)).not.toContain(him.id);
  expect(chosen().some((t) => t.email.startsWith(`${FULLY_BOOKED}@`))).toBe(false);
});
