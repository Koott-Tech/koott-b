/**
 * Which scripts are in the koott-b image, and which are not. On AWS the database is reached only
 * from inside, so a command that a release or switch night needs there has to be in the image: one
 * that is missing is found out at night. Every script stands in one of the two lists below;
 * __tests__/imageContents.test.js compares them with scripts/ and .dockerignore, and
 * `npm run check:image` compares them with the finished image.
 *
 * A new script: add it here, and to .dockerignore when it goes in.
 */
const fs = require('fs');
const path = require('path');

/** Commands, by when they are run. */
const COMMANDS = {
  'scripts/healthcheck.js': 'always: the health of the API and the worker',
  'scripts/bootstrap-database.js': 'a new database server, once',
  'scripts/migrate.js': 'every release, before the new koott-b',
  'scripts/release-task.js': 'every release: has the database API loaded the change, and the site\'s pages again; on switch night before the opening, `shown`: does the site show therapists and posts (9.2)',
  'scripts/list-missing-prices.js': 'before opening: what is on sale without a price',
  'scripts/list-couple-rates.js': 'before the switch on production: therapists whose couple follow-up rate is another one, for finance (5.8)',
  'scripts/list-wrong-plans.js': 'before the switch on production, and when staff ask: plans at ₹0, a couple\'s typed as one person\'s, a single session at another price than the therapist\'s (5.8)',
  'scripts/list-lost-rates.js': 'before the switch on production: rate sheets that lack what an earlier one had, for finance (5.8)',
  'scripts/setListingWebhook.js': 'before opening: where the listing notice goes; without pg_net the worker sends it',
  'scripts/closeKnownPasswords.js': 'before opening: closes passwords that can be guessed (5.10)',
  'scripts/check-upload-limits.js': 'the day before: folders too small for the files koott-b takes (5.9)',
  'scripts/count-packages-without-plan.js': 'the days before: packages without a plan with sessions left (5.3)',
  'scripts/count-zero-prices.js': 'before the switch on production, and after it: sessions at ₹0 that were paid for, for finance (5.8)',
  'scripts/count-old-calendar-entries.js': 'after the switch: calendar entries ahead that belong to no session (7.3)',
  'scripts/count-odd-report-headings.js': 'the days before, on the copied database (5.2)',
  'scripts/shown-therapists.js': 'after the copy: who is shown on the site (2.4)',
  'scripts/releaseMetaQueue.js': 'after sending to Meta is switched on: the purchases held since, 7 days at most',
  'scripts/file-copy/run.js': 'before switch night, again in its pause, and on a return: copies and checks every file (3.2)',
  'scripts/production-upgrade/upgrade.js': 'the database production is copied into (2.4)',
  'scripts/production-upgrade/check.js': 'the same: is production still as we know it',
  'scripts/production-upgrade/rebuild.js': 'the same: production\'s structure, empty',
  'scripts/production-upgrade/rules.js': 'switch night: the five rules on',
  'scripts/wix-backup/new-load.js': 'switch night, after the copy has stopped: the live site\'s posts, events, jobs and therapist pages (8.3)',
  'scripts/production-upgrade/times.js': 'before the copy: times that are stored in India time',
  'scripts/database-copy/copy.js': 'the copy from the old database: begins it, status and compare every day, and the switch: stop, fill-in --last, compare, open, remove (2.1)',
  'scripts/database-copy/rights.js': 'before the copy, once, by the server\'s admin: the two rights it needs (2.1)',
  'scripts/repair-bookings.js': 'after the opening, and when a booking stayed half done: lists and repairs them; before a way back: the open work of bookings (7.3, 2.3)',
  'scripts/database-copy/back.js': 'the return feed from the new database to the old one: mark and start on switch night, status every day after it, end on a return (2.3)',
  'scripts/database-copy/backRights.js': 'before the return feed, once, by the server\'s admin: its login (2.3)',
  'scripts/database-copy/senderLogin.js': 'before `back.js start`, once, by whoever runs back.js: the sender\'s own login on the old side; `back.js end` takes it away (2.3)',
  'scripts/database-copy/nextDatabase.js': 'after a return, by the server\'s admin: the database of another try, koott_next (2.3)',
  'scripts/copy-trial/on-next.js': 'on the beta only: the trial of the copy into koott_next, while the beta stays on koott (10.1)',
  'scripts/database-copy/sender.js': 'from `back.js start` on, for as long as Koott can go back: the task that carries the return feed (2.3)',
  'scripts/switch/doors.js': 'switch night and a return: may koott-b take changes, may the jobs run, and is anything still under way (2.3)',
  'scripts/switch/night.js': 'switch night and a return: where we are, what is next, and each step in its order (2.3)',
  'scripts/switch/old-side.js': 'switch night and a return: is the old database closed for writing, and the lines a person pastes to close it and to open it again (2.3)',
  'scripts/switch/payments.js': 'switch night and a return: payments still open, the two counts, and after the opening every payment of the pause (2.3)',
  'scripts/make-emails.js': 'before the switch: every kind of email with made-up people, on one page, or one of each to our own mailbox (guide, page 1.22)',
  'scripts/ask-database.js': 'after the copy, and before the jobs start: is the old staff list there, which assessment reports wait, how many therapists are tied to another login (2.1, 5.10, 5.11)',
  'scripts/count-old-money.js': 'after the copy, and again on switch night: old amounts finance should look at (2.1)',
};
/** What those commands read. */
const PARTS = [
  ...['addresses.js', 'checking.js', 'command.js', 'copying.js', 'papers.js', 'pool.js', 'stage.js'].map((f) => `scripts/file-copy/${f}`),
  ...['answers.js', 'command.js', 'facts.js', 'production.json', 'structure.js', 'upgrade.sql'].map((f) => `scripts/production-upgrade/${f}`),
  'scripts/production-upgrade/newColumns.js',
  ...['accepted.js', 'agreed.js', 'backFeed.js', 'backRules.js', 'backSend.js', 'backSides.js', 'backSlot.js', 'backWay.js', 'changes.js', 'clash.js', 'compare.js', 'fillIn.js', 'health.js', 'history.js', 'look.js', 'mayOpen.js', 'notes.js', 'oldSide.js', 'onlyThere.js', 'repair.js', 'report.js', 'settle.js', 'sides.js', 'start.js', 'state.js', 'stuck.js', 'waiting.js', 'way.js', 'words.js', 'writes.js'].map((f) => `scripts/database-copy/${f}`),
  'scripts/known-passwords/tied-logins.sql', // of ask-database.js
  'scripts/switch/nightState.js', 'scripts/switch/nightSteps.js', // of night.js
  'scripts/emails/catalogue.js', // of make-emails.js
  'scripts/live-therapists/match.js',
  'data/live-therapists-2026-12-09.json',
  // of new-load.js: its rows, and the rules it shares with the older loaders
  ...['addresses.js', 'fetch.js', 'html.js', 'library.js', 'load.js', 'richContent.js', 'target.js'].map((f) => `scripts/wix-backup/${f}`),
  ...['load.js', 'parse.js'].map((f) => `scripts/live-therapists/${f}`),
  'scripts/seedLiveVoiceIntros.js', 'scripts/footer/footerData.js',
  'data/wix-library-pictures.json', ...['categories', 'events', 'images', 'jobs', 'members', 'posts'].map((f) => `data/wix-backup-2026-12-10/${f}.json`),
];
/** Made by a command that has not run yet: goes in as soon as it is here, and is named as missing until then. */
const MADE = {
  'data/wix-files.json': 'scripts/wix-backup/import-files.js fetch makes it; without it new-load.js stops',
};
/**
 * What fills the beta (story 10.2), beside what is in the image already. They go into an image of their own,
 * made on top of this one and used for that one task only: production's image has nothing that makes rows up.
 */
const FILL_IMAGE = [
  ...['fill.js', 'checkMadeUp.js', 'therapistLogins.js'].map((f) => `scripts/beta/${f}`),
  'scripts/seedDemoGaps.js', 'scripts/seedDemoTherapistData.js', 'scripts/seedDemoProfileExtras.js', ...['derive.js', 'demoReviews.js', 'mediaImages.js', 'profileExtras.js'].map((f) => `scripts/demo-therapist-data/${f}`),
  'scripts/seedDemoUsers.js', 'scripts/seedDemoAvailability.js', 'scripts/importKoottTherapists.js', 'data/koott-therapists.json',
];
const isHere = (f) => fs.existsSync(path.join(__dirname, '..', '..', f));
const NOT_YET = Object.fromEntries(Object.entries(MADE).filter(([f]) => !isHere(f)));
const IN_IMAGE = [...Object.keys(COMMANDS), ...PARTS, ...Object.keys(MADE).filter(isHere)];

/** Not in the image, with the reason. A name that ends in / is a folder. */
const LEFT_OUT = {
  'needs the repository, so it runs on a Mac or in CI': [
    'scripts/check-migrations.js', 'scripts/check-production-commits.js', 'scripts/check-staff-list-gone.js', 'scripts/check-staff-list-saved.js',
    'scripts/env-example.js', 'scripts/money-coverage.js', 'scripts/test-as-github.js', 'scripts/image-check/', 'scripts/staff-list/', 'scripts/beta/settings.js', 'scripts/beta/mark.js', 'scripts/production/', 'scripts/settings/',
  ],
  'asks a hosted test database one question, from a Mac, before the switch (2.3, 10.1)': ['scripts/database-copy/tryRights.js'],
  'fills the old side of the copy trial, made up, from a Mac (10.1)': ['address.js', 'look.js', 'old-side.js', 'rows.js'].map((f) => `scripts/copy-trial/${f}`),
  'proofs with containers and made-up rows': ['scripts/finance-check/'],
  'SQL for the database\'s own window, read only': ['scripts/google-accounts-count.sql'],
  'fills the beta, in an image of its own (FILL_IMAGE)': FILL_IMAGE.filter((f) => f.startsWith('scripts/')),
  'made-up or first rows for a local or demo database': [
    'scripts/createMarketingUser.js', 'scripts/footer/exportFooterDefault.js', 'scripts/footer/__tests__/', 'scripts/insert_events.js', 'scripts/seed-initial-data.js',
    'scripts/seedDemoTherapists.js', 'scripts/seedFooterConfig.js',
  ],
  'one-time corrections of the old database, done': [
    'scripts/backfill-package-commissions.js', 'scripts/backfill-package-groups.js', 'scripts/backfill-session-commissions-from-july.js', 'scripts/check-package-types.js',
    'scripts/clearAnalyticsData.js', 'scripts/fix-multi-session-package-types.js',
  ],
  'folders of a Supabase project': ['scripts/storage-private-buckets.js', 'scripts/storage-voice-bucket.js'],
  'reads the old site, or puts its files into the store, from a Mac': [
    ...['capture.js', 'check-ids.js', 'fetch-images.js', 'import-files.js', 'media.js', 'parse.js', 'refresh-urls.txt', 'refresh.js'].map((f) => `scripts/wix-backup/${f}`),
  ],
  'older loaders of the old site\'s content; new-load.js took their place (8.3)': [
    'scripts/importJobsEvents.js', 'scripts/importWixContent.js', 'scripts/live-therapists/production/', 'scripts/wix-import-data/',
  ],
};

module.exports = { COMMANDS, IN_IMAGE, FILL_IMAGE, NOT_YET, LEFT_OUT };
