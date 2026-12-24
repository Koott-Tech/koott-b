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

  /**
   * THE USER DECIDES: may the person who starts a release also approve it? 'allowed', or empty: no.
   * With one person only, GitHub would otherwise never let them approve their own run, so every release
   * would wait for good. With 'allowed' one sign-in to GitHub is enough to change production.
   */
  selfApproval: '',

  /** PROPOSAL: the one processor type of every image. A Mac builds it as it is, and it costs less on AWS. */
  platform: 'linux/arm64',

  /** The two repositories, and the workflow whose checks of a commit must be green. */
  repositories: { api: 'koott-b', site: 'koott-f' },
  checks: 'hari-dev-ci.yml',

  /** PROPOSALS for story 9.1. No account number here: it is asked from AWS when needed, and never shown. */
  aws: (environment) => ({
    region: 'ap-south-1',
    cluster: `koott-${environment}`,
    services: { api: `koott-${environment}-api`, jobs: `koott-${environment}-jobs`, site: `koott-${environment}-site` },
    task: `koott-${environment}-task`, // the family of one-off tasks: koott-b's image with another command
    containers: { api: 'api', jobs: 'jobs', site: 'site', task: 'task' },
    images: { api: 'koott-b', site: 'koott-f' },
    /**
     * Two roles, because the plan is made before anybody approved. `prepare` looks and pushes images: it
     * cannot read a secret, start a task or change a service. `deploy` works only in the GitHub
     * environment that asks a person first.
     */
    prepareRole: `koott-${environment}-prepare`,
    deployRole: `koott-${environment}-release`,
    /**
     * Plain values in Parameter Store that only the release reads, under /koott/<environment>/release/:
     *   site-address, api-address   as visitors reach them: https://www.koott.in, https://api.koott.in
     *   site-front, api-front       CloudFront's own names. The release asks there, so that it can be
     *                               looked at before the web addresses move
     *   database-copy               on while the database copy runs in either direction, else off
     */
    values: ['site-address', 'api-address', 'site-front', 'api-front', 'database-copy'],
    /** One JSON per release. It needs "write only when it is not there" (S3: If-None-Match). */
    records: `koott-${environment}-releases`,
  }),
};
