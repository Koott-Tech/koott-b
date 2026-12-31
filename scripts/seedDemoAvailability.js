#!/usr/bin/env node
/**
 * Give the DEMO therapists some availability so the booking calendar has
 * something to show.
 *
 * Writes `availability` rows for the next N days (default 45), skipping
 * Sundays, with a varied slot list per weekday so the calendar does not look
 * uniform. Only touches the demo profiles (emails on demo.koott.invalid).
 *
 * Usage:
 *   node scripts/seedDemoAvailability.js            next 45 days
 *   node scripts/seedDemoAvailability.js --days 60
 *   node scripts/seedDemoAvailability.js --remove   delete what this wrote
 *   node scripts/seedDemoAvailability.js --domain @therapists.koott.invalid
 *        the same for the therapists importKoottTherapists.js brought in
 *   node scripts/seedDemoAvailability.js --add      only the days that are not there yet; what is
 *        there stays as staff and therapists left it; bookable therapists only (the beta, scripts/beta/fill.js)
 *   node scripts/seedDemoAvailability.js --full <slug>    this one has no free time on any of these days, so
 *        that "fully booked" can be seen. The only one whose days that are there are changed
 */

if (require.main === module) require('dotenv').config(); // the menus are read by a test
if (require.main === module) require('./footer/footerData').stopOnProduction(); // never production; before any client
const { supabaseAdmin } = require('../config/supabase');

const domainArg = process.argv.indexOf('--domain');
const DEMO_DOMAIN = domainArg > -1 ? process.argv[domainArg + 1] : '@demo.koott.invalid';

// Slot menus, picked per weekday so different days offer different times. Four of the six have a morning,
// an afternoon and an evening, so every therapist has such days in every week.
const MENUS = [
  ['11:00 AM', '11:30 AM', '1:30 PM', '3:00 PM', '3:30 PM', '6:00 PM', '7:00 PM'],
  ['9:00 AM', '10:00 AM', '11:00 AM', '4:00 PM', '5:00 PM', '6:00 PM'],
  ['10:30 AM', '12:00 PM', '2:00 PM', '6:30 PM'],
  ['9:30 AM', '11:00 AM', '2:30 PM', '4:30 PM', '7:00 PM'],
  ['12:00 PM', '1:00 PM', '5:30 PM'],
  ['8:00 AM', '9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '4:00 PM', '5:00 PM', '6:00 PM'],
];

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const datesFrom = (start, days) => Array.from({ length: days }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return d; }).filter((d) => d.getDay() !== 0); // no Sundays
const menuOf = (day, ti) => MENUS[(day.getDay() + ti) % MENUS.length];
module.exports = { MENUS, menuOf, datesFrom };

if (require.main === module) (async () => {
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  const argv = process.argv.slice(2);
  const daysArg = argv.indexOf('--days');
  const fullArg = argv.indexOf('--full');
  const full = fullArg > -1 ? argv[fullArg + 1] : null;
  const days = daysArg > -1 ? Number(argv[daysArg + 1]) || 45 : 45;

  const found = supabaseAdmin.from('psychologists').select('id,slug,first_name,last_name').like('email', `%${DEMO_DOMAIN}`);
  // --add: the content load brings therapists who cannot be booked, and they get no free times.
  const { data: demo, error } = await (argv.includes('--add') ? found.eq('is_active', true) : found);

  if (error) { console.error('could not read psychologists:', error.message); process.exit(1); }
  if (!demo.length) { console.log('no demo therapists — run seedDemoTherapists.js first'); process.exit(0); }

  const ids = demo.map((d) => d.id);

  if (argv.includes('--remove')) {
    const { error: delErr } = await supabaseAdmin.from('availability').delete().in('psychologist_id', ids);
    if (delErr) { console.error('remove failed:', delErr.message); process.exit(1); }
    console.log(`removed availability for ${ids.length} demo therapist(s)`);
    process.exit(0);
  }

  // Start tomorrow: today's slots would mostly be in the past already.
  const rows = [];
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() + 1);

  demo.forEach((t, ti) => {
    for (const d of datesFrom(start, days)) {
      rows.push({
        psychologist_id: t.id,
        date: iso(d),
        time_slots: menuOf(d, ti),
        is_available: !full || t.slug !== full,
      });
    }
  });

  // Replace rather than duplicate, or leave out the days that are there.
  let add = rows;
  if (argv.includes('--add')) {
    const there = new Set();
    for (const id of ids) {
      const { data, error: unread } = await supabaseAdmin.from('availability').select('date').eq('psychologist_id', id).gte('date', iso(start));
      if (unread) { console.error('could not read the days that are there:', unread.message); process.exit(1); }
      data.forEach((d) => there.add(`${id} ${d.date}`));
    }
    add = rows.filter((r) => !there.has(`${r.psychologist_id} ${r.date}`));
  }
  const cleared = argv.includes('--add') ? {} : await supabaseAdmin.from('availability').delete().in('psychologist_id', ids);
  if (cleared.error) { console.error('could not clear the old days:', cleared.error.message); process.exit(1); }

  const chunk = 500;
  let written = 0;
  for (let i = 0; i < add.length; i += chunk) {
    const { error: insErr } = await supabaseAdmin.from('availability').insert(add.slice(i, i + chunk));
    if (insErr) { console.error('insert failed:', insErr.message); process.exit(1); }
    written += add.slice(i, i + chunk).length;
  }

  const booked = full && demo.find((t) => t.slug === full);
  if (booked) {
    const { data: shut, error: notShut } = await supabaseAdmin.from('availability').update({ is_available: false }).eq('psychologist_id', booked.id).gte('date', iso(start)).eq('is_available', true).select('id');
    if (notShut) { console.error('could not take the free times of', full, notShut.message); process.exit(1); }
    console.log(`${full} is fully booked${shut.length ? ` (${shut.length} days that were free)` : ''}`);
  } else if (full) console.log(`${full} is not here, so nobody is fully booked`);

  console.log(`seeded ${written} availability days across ${demo.length} demo therapists`);
  console.log(`(${days} days from ${iso(start)}, Sundays skipped)`);
  console.log('Remove with:  node scripts/seedDemoAvailability.js --remove');
  process.exit(0);
})();
