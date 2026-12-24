/**
 * Every name the release uses that somebody else decides (parallel AWS story 9.2).
 *
 * PROPOSALS: nothing on AWS exists yet. Story 9.1 fills in or corrects what stands under `aws`,
 * the user decides `branch`. Nothing else in deploy/release writes one of these names.
 * Where a setting is stored is in settings.js (storedAt).
 */
module.exports = {
  /** PROPOSAL, the user's decision: a commit goes out only when it is on this branch, in both repositories. */
  branch: 'hari-dev',

  /** PROPOSAL: the one processor type of every image. A Mac builds it as it is, and it costs less on AWS. */
  platform: 'linux/arm64',

  /** PROPOSALS for story 9.1. No account number here: it is asked from AWS when needed, and never shown. */
  aws: (environment) => ({
    region: 'ap-south-1',
    cluster: `koott-${environment}`,
    services: { api: `koott-${environment}-api`, jobs: `koott-${environment}-jobs`, site: `koott-${environment}-site` },
    task: `koott-${environment}-task`, // one-off tasks: koott-b's image with another command
    images: { api: 'koott-b', site: 'koott-f' },
    deployRole: `koott-${environment}-release`,
    /** One JSON per release. It needs "write only when it is not there" (S3: If-None-Match). */
    records: `koott-${environment}-releases`,
  }),
};
