/**
 * Every name the release uses that somebody else decides (parallel AWS story 9.2).
 *
 * PROPOSALS: nothing on AWS exists yet. Story 9.1 fills in or corrects what stands under `aws`,
 * the user decided `branch`. Nothing else in deploy/release writes one of these names.
 * Where a setting is stored is in settings.js (storedAt).
 */
module.exports = {
  /**
   * A commit goes out only when it is on this branch, in both repositories, to staging and to production alike.
   * The user's decision of 27 December 2026: releases have a branch of their own, and `hari-dev` stays the one the user
   * works on. Each commit is on hari-dev first, where `checks` runs, and the same commit then goes to this branch.
   */
  branch: 'staging',

  /**
   * May the person who starts a release also approve it? 'allowed', or empty: no.
   * The user's decision of 25 December 2026: allowed, for the time being, because one person does both.
   * GitHub would otherwise never let them approve their own run, and every release would wait for good.
   * The approval itself stays: a run still stops and waits for a yes. What is lost: one sign-in to
   * GitHub is enough to change production.
   * With a second person: make this empty again, and switch on "Prevent self-review" (README.md).
   */
  selfApproval: 'allowed',

  /**
   * Where a person has to approve each release. The user's decision of 29 December 2026: the beta releases itself, production
   * never does. Everything that is not named in `free` asks a person, so a new environment does too.
   */
  free: ['staging'],

  /** Who can decide about a release, as roles: the run and its record are public while the repository is. */
  roles: ['founder', 'tech lead', 'operations lead', 'finance lead'],
  /** What GitHub's list shows for "not needed". */
  nobody: 'nobody',

  /**
   * The site's build settings that release.yml hands on, one by one: GitHub prints what a step is given,
   * so the other variables of the repository must not be among them. koott-f's own list is
   * deploy/release/settings.mjs (when: build). One that is missing here stops the plan.
   */
  siteBuild: [
    'NEXT_PUBLIC_API_URL', 'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_APP_URL', 'SITE_ADDRESSES', 'NEXT_PUBLIC_ALLOW_INDEXING', 'NEXT_PUBLIC_GOOGLE_SIGN_IN',
    'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'NEXT_PUBLIC_RAZORPAY_KEY_ID', 'NEXT_PUBLIC_OPERATIONS_WHATSAPP',
    'NEXT_PUBLIC_FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL', 'NEXT_PUBLIC_DEMO_MEDIA', 'NEXT_PUBLIC_ENABLE_DEV_PAGES', 'NEXT_PUBLIC_ERROR_TRACKING',
    'NEXT_PUBLIC_GOOGLE_ADS_ENABLED', 'NEXT_PUBLIC_GOOGLE_ADS_ID', 'NEXT_PUBLIC_GOOGLE_ADS_LABEL', 'NEXT_PUBLIC_GA_ENABLED', 'NEXT_PUBLIC_GA_MEASUREMENT_ID',
    'NEXT_PUBLIC_META_PIXEL_ENABLED', 'NEXT_PUBLIC_META_PIXEL_ID', 'NEXT_PUBLIC_POSTHOG_KEY', 'NEXT_PUBLIC_POSTHOG_BACKEND_DOMAIN',
  ],

  /** PROPOSAL: the one processor type of every image. A Mac builds it as it is, and it costs less on AWS. */
  platform: 'linux/arm64',

  /** The two repositories, and the workflow whose checks of a commit must be green. */
  repositories: { api: 'koott-b', site: 'koott-f' },
  checks: 'hari-dev-ci.yml',

  /** PROPOSALS for story 9.1. No account number here: it is asked from AWS when needed, and never shown. */
  aws: (environment) => ({
    region: 'ap-south-1',
    cluster: `koott-${environment}`,
    /** Each is also the name of its task definition's family: the release makes the next version from the newest there. */
    services: { api: `koott-${environment}-api`, jobs: `koott-${environment}-jobs`, site: `koott-${environment}-site` },
    rest: `koott-${environment}-rest`, // the database API. A release never touches it, but cannot do without it
    task: `koott-${environment}-task`, // the family of one-off tasks: koott-b's image with another command
    once: `koott-${environment}-once`, // the family of tasks that a person starts from a Mac (once.js), never a release
    /** The set-up looks at the database copy every five minutes (infra, databaseCopy). It only reads, so a release does not wait for it. */
    copyLook: `koott-${environment}-copy-status`, // the group of those tasks
    copyCompare: `koott-${environment}-copy-compare`, // the comparison of each night. A release waits for it: a change of the tables would spoil its answer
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
     *                               looked at before the web addresses move. koott-b gets them as SITE_FRONT and API_FRONT
     *   database-copy               on while the database copy runs in either direction (until back.js end), else off
     *   task-network                <subnet> <group> <public address: ENABLED or DISABLED> of a one-off task.
     *                               The set-up writes it (infra/lib/services.js), nobody types it
     */
    values: ['site-address', 'api-address', 'site-front', 'api-front', 'database-copy', 'task-network'],
    /**
     * /koott/<environment>/running/<api|jobs|site>, plain values the release writes: which version of the task
     * definition the service gets. The set-up takes it from there, so that a change of it leaves the version alone.
     */
    running: 'running',
    /** One JSON per release. It needs "write only when it is not there" (S3: If-None-Match). */
    records: `koott-${environment}-releases`,
  }),
};
