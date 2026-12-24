/**
 * Which scripts are in the koott-b image, and which are not. On AWS the database is reached only
 * from inside, so a command that a release or switch night needs there has to be in the image: one
 * that is missing is found out at night. Every script stands in one of the two lists below;
 * __tests__/imageContents.test.js compares them with scripts/ and .dockerignore, and
 * `npm run check:image` compares them with the finished image.
 *
 * A new script: add it here, and to .dockerignore when it goes in.
 */
/** Commands, by when they are run. */
const COMMANDS = {
  'scripts/healthcheck.js': 'always: the health of the API and the worker',
  'scripts/bootstrap-database.js': 'a new database server, once',
  'scripts/migrate.js': 'every release, before the new koott-b',
  'scripts/list-missing-prices.js': 'before opening: what is on sale without a price',
  'scripts/setListingWebhook.js': 'before opening: where the listing notice goes; without pg_net the worker sends it',
  'scripts/closeKnownPasswords.js': 'before opening: closes passwords that can be guessed (5.10)',
  'scripts/check-upload-limits.js': 'the day before: folders too small for the files koott-b takes (5.9)',
  'scripts/count-packages-without-plan.js': 'the days before: packages without a plan with sessions left (5.3)',
  'scripts/count-odd-report-headings.js': 'the days before, on the copied database (5.2)',
  'scripts/shown-therapists.js': 'after the copy: who is shown on the site (2.4)',
  'scripts/releaseMetaQueue.js': 'after sending to Meta is switched on: the purchases held since, 7 days at most',
  'scripts/production-upgrade/upgrade.js': 'the database production is copied into (2.4)',
  'scripts/production-upgrade/check.js': 'the same: is production still as we know it',
  'scripts/production-upgrade/rebuild.js': 'the same: production\'s structure, empty',
  'scripts/production-upgrade/rules.js': 'switch night: the five rules on',
  'scripts/production-upgrade/times.js': 'before the copy: times that are stored in India time',
  'scripts/database-copy/copy.js': 'the copy from the old database: begins it, status every day, and the switch: stop, fill-in --last, compare, open, remove (2.1)',
  'scripts/count-old-money.js': 'after the copy, and again on switch night: old amounts finance should look at (2.1)',
};
/** What those commands read. */
const PARTS = [
  ...['answers.js', 'command.js', 'facts.js', 'production.json', 'structure.js', 'upgrade.sql'].map((f) => `scripts/production-upgrade/${f}`),
  'scripts/production-upgrade/newColumns.js',
  ...['changes.js', 'clash.js', 'compare.js', 'fillIn.js', 'notes.js', 'repair.js', 'sides.js', 'start.js', 'state.js', 'words.js', 'writes.js'].map((f) => `scripts/database-copy/${f}`),
  'scripts/live-therapists/match.js',
  'data/live-therapists-2026-12-09.json',
];
const IN_IMAGE = [...Object.keys(COMMANDS), ...PARTS];

/** Not in the image, with the reason. A name that ends in / is a folder. */
const LEFT_OUT = {
  'needs the repository, so it runs on a Mac or in CI': [
    'scripts/check-migrations.js', 'scripts/check-production-commits.js', 'scripts/check-staff-list-gone.js', 'scripts/check-staff-list-saved.js',
    'scripts/env-example.js', 'scripts/image-check/', 'scripts/staff-list/',
  ],
  'proofs with containers and made-up rows': ['scripts/finance-check/'],
  'SQL for the database\'s own window, read only': ['scripts/google-accounts-count.sql', 'scripts/known-passwords/'],
  'made-up or first rows for a local or demo database': [
    'scripts/createMarketingUser.js', 'scripts/demo-therapist-data/', 'scripts/footer/', 'scripts/insert_events.js', 'scripts/seed-initial-data.js', 'scripts/seedDemoAvailability.js',
    'scripts/seedDemoProfileExtras.js', 'scripts/seedDemoTherapistData.js', 'scripts/seedDemoTherapists.js', 'scripts/seedDemoUsers.js', 'scripts/seedFooterConfig.js',
  ],
  'one-time corrections of the old database, done': [
    'scripts/backfill-package-commissions.js', 'scripts/backfill-package-groups.js', 'scripts/backfill-session-commissions-from-july.js', 'scripts/check-package-types.js',
    'scripts/clearAnalyticsData.js', 'scripts/fix-multi-session-package-types.js', 'scripts/seed-doctor-rates-thresiamma-akash.js',
  ],
  'folders of a Supabase project': ['scripts/storage-private-buckets.js', 'scripts/storage-voice-bucket.js'],
  'content of the old site; story 8.3 decides how it gets into the new database': [
    'scripts/importJobsEvents.js', 'scripts/importKoottTherapists.js', 'scripts/importWixContent.js', 'scripts/live-therapists/load.js', 'scripts/live-therapists/parse.js', 'scripts/live-therapists/production/', 'scripts/seedLiveVoiceIntros.js',
    'scripts/wix-backup/', 'scripts/wix-import-data/',
  ],
};

module.exports = { COMMANDS, IN_IMAGE, LEFT_OUT };
