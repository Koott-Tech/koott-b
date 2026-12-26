/**
 * The parts of one environment, who may speak to whom, and what each may do (story 9.1). ../lib builds
 * from this list, and ../checks reads the finished templates against it: a door that is not here is an
 * error, and so is one that is here and missing.
 */
const release = require('../../deploy/release/names');

/** Every name of an environment. Those a release uses are its own list, so the two cannot differ. */
const namesOf = (environment) => ({
  ...release.aws(environment),
  prefix: `koott-${environment}`,
  inside: `koott-${environment}.internal`, // names inside the network: rest.koott-staging.internal
  buckets: { private: `koott-${environment}-files`, public: `koott-${environment}-media`, records: release.aws(environment).records },
});

const PORTS = {
  site: 3000, api: 5001, rest: 3000, database: 5432,
  // The load balancer has one door for the site and one for the API, so nothing depends on a name.
  // This is the way from CloudFront to the load balancer. It is encrypted once the names and their
  // certificates are there; before that it holds made-up data only. Behind the load balancer, from the
  // site to the API and from the apps to PostgREST it is plain HTTP inside our own network, also then
  // (README.md, "Accepted, or to decide").
  front: { encrypted: { site: 443, api: 8443 }, plain: { site: 80, api: 8080 } },
};

/**
 * [who, to whom, port]. Nothing else may come in anywhere, and none of them names an address range.
 * The API is not among those who reach the database: it asks through PostgREST only and opens no
 * connection of its own (DATABASE_URL in config/env.js). Its place would be ['api', 'database', …].
 */
const DOORS = [
  ['cloudfront', 'balancer', { encrypted: [443, 8443], plain: [80, 8080] }],
  ['balancer', 'site', PORTS.site],
  ['balancer', 'api', PORTS.api],
  ['site', 'api', PORTS.api], // API_INTERNAL_URL: past the front, so the front's limit never counts the site's own server
  ['api', 'rest', PORTS.rest],
  ['jobs', 'rest', PORTS.rest],
  ['task', 'rest', PORTS.rest], // a release asks whether it has loaded a change
  ['jobs', 'database', PORTS.database],
  ['rest', 'database', PORTS.database],
  ['task', 'database', PORTS.database],
];

/**
 * Where scripts/file-copy writes its reports: a folder of the private bucket. They hold names of clients'
 * files, so the API, the jobs and the site are shut out of it by name. PROPOSED: koott-b gives the last word.
 */
const REPORTS = 'file-copy-reports/';
/** The one paper of a report that a person writes: which differences may stay (scripts/file-copy/papers.js). */
const ACCEPTED_PAPER = `${REPORTS}*/accepted.json`;

/** What runs in Fargate. `most`: never more than one, the old one stops first. */
const TASKS = {
  site: { service: true, most: 1, stop: 30, health: ['CMD', 'node', '-e', 'fetch(`http://127.0.0.1:3000/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'] },
  api: { service: true, most: 1, stop: 35, health: ['CMD', 'node', 'scripts/healthcheck.js', 'api'], command: ['node', 'server.js'] },
  jobs: { service: true, most: 1, stop: 60, health: ['CMD', 'node', 'scripts/healthcheck.js', 'worker'], command: ['node', 'worker.js'] },
  rest: { service: true, most: 1, stop: 30, health: ['CMD', '/bin/postgrest', '--ready'] },
  task: { service: false, stop: 30 },
};
/**
 * The sender of the way back (story 2.3), only while `returnFeed` is on. A service and not a task that a person
 * starts: AWS then starts it again by itself after a crash or when a host goes, and takes the old one away first. No
 * release knows it, and it runs the image that a person gave (`SenderImage`), until a person gives another.
 * It ends within 20 seconds. `size`: fixed, so that no setting makes it smaller.
 */
const SENDER = {
  service: true, most: 1, stop: 30, size: { cpu: 256, memory: 512 },
  command: (environment) => ['node', 'scripts/database-copy/sender.js', ...(environment === 'production' ? ['--allow-production'] : [])],
  /** Its secrets, and the place each stands in. No more: not the address of the login that owns the old tables either. */
  secrets: { DATABASE_URL: 'api', SENDER_LOGIN_URL: 'task', BACK_LOGIN_URL: 'task' },
};
/** What runs with these settings. */
const tasksOf = (settings) => ({ ...TASKS, ...(settings.returnFeed && { sender: { ...SENDER, command: SENDER.command(settings.environment) } }) });

/** What a task's own role may do on AWS. Not listed: nothing. Reading its settings is ECS's work, not the task's. */
const FILES = { objects: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], bucket: ['s3:ListBucket'] };
const MAY = { api: { files: FILES, whatsapp: true }, jobs: { files: FILES, whatsapp: true }, site: {}, rest: {}, task: {}, sender: {} };
/** The copy of the files reads and writes both buckets, and never deletes (3.2). The load of the old content looks whether a picture is there (8.3). */
const mayOf = (app, settings) => (app === 'task' && settings.fileCopy ? { files: { objects: ['s3:GetObject', 's3:PutObject'], bucket: ['s3:ListBucket'] } } : MAY[app]);
/** Never in the reports of the file copy, whatever their other rights say. */
const NO_REPORTS = ['api', 'jobs', 'site'];

/**
 * The look at the database copy, while `databaseCopy` is on (copyWatch.js). `actNow`: the exit code of
 * `copy.js status` that means: the old side holds too much, or for too long.
 */
const ofCopy = (command) => (environment) => ['node', 'scripts/database-copy/copy.js', command, ...(environment === 'production' ? ['--allow-production'] : [])];
const COPY = {
  minutes: 5, actNow: 4, command: ofCopy('status'),
  // 03:30 in India, where nobody books. `same`: its exit code when both sides hold the same.
  compareAt: 'cron(0 22 * * ? *)', same: 0, compare: ofCopy('compare'),
};

/**
 * The alarms. `silence`: what no figures at all mean. For a task, the copy and the repair list it is a
 * problem, not "fine" (criterion 9). Those of the move are there only while what they watch is.
 */
const WATCH = {
  'site-gone': 'bad', 'api-gone': 'bad', 'jobs-gone': 'bad', 'rest-gone': 'bad',
  'site-errors': 'fine', 'api-errors': 'fine', 'api-memory': 'bad', 'jobs-stuck': 'fine',
  'database-storage': 'bad', 'database-processor': 'bad', 'database-connections': 'bad',
  'whatsapp-failed': 'fine', 'release-went-back': 'fine',
};
const watchOf = (settings) => ({
  ...WATCH,
  ...(settings.filesInBoth && { 'files-to-repair': 'bad' }),
  // No figure means that nothing is kept for the way back any more.
  // way-back-silent does not hang on that figure of Amazon's: the sender itself says that it gets on.
  ...(settings.returnFeed && { 'way-back-stands': 'bad', 'way-back-silent': 'bad' }),
  // A look that did not start says nothing: that is copy-behind's to notice, so the other one stays quiet.
  ...(settings.databaseCopy && { 'copy-behind': 'bad', 'copy-act-now': 'fine', 'copy-compare': 'bad' }),
});

/** Warnings of a budget, in percent of its amount. */
const BUDGET = [['ACTUAL', 50], ['ACTUAL', 80], ['ACTUAL', 100], ['FORECASTED', 100]];

/** What the flood limit never counts: notices of a payment. They come from few addresses, many at once. */
const NEVER_LIMITED = ['/api/payment/webhook'];

/** Answers with an error that CloudFront would keep by itself, 10 seconds long. None may be kept (3.1). */
const ERRORS = [404, 414, 500, 501, 502, 503, 504];

/** What CloudFront may keep. Everything else is asked for each time: pages, redirects, robots.txt, answers of the API. */
const KEPT = { site: ['/_next/static/*', '/_next/image*'], api: [] };

/**
 * What a person gives at deploy time, because it is private or only AWS knows it. Never in the code.
 * [the form it must have, what it is]
 */
const GIVEN = {
  // [form, what it is, the value while nobody has given one]
  CloudFrontList: ['^pl-[0-9a-f]+$', "The number of Amazon's own list of CloudFront addresses in Mumbai (com.amazonaws.global.cloudfront.origin-facing)"],
  RepositoryId: ['^[0-9]+$', 'The number of koott-b on GitHub'],
  FrontCertificate: ['^arn:aws:acm:us-east-1:.*$', 'The certificate of the web addresses for CloudFront; only with namesOn'],
  BalancerCertificate: ['^arn:aws:acm:ap-south-1:.*$', 'The same names for the load balancer; only with namesOn'],
  AlarmEmail: ['^[^@ ]+@[^@ ]+$', 'Who is told of alarms and of the budget'],
  SecondAlarmEmail: ['^[^@ ]+@[^@ ]+$', 'The second one who is told of both, at another address'],
  BudgetDollars: ['^[0-9]+$', 'What this environment may cost a month before the warnings come'],
  AccountDollars: ['^[0-9]+$', 'What the whole AWS account may cost a month before the warnings come'],
  WhatsAppNumber: ['^(none|[0-9a-zA-Z]{8,64})$', "AWS's id of the number that sends WhatsApp messages, without phone-number-id- in front. none: nobody may send", 'none'],
  DatabaseReady: ['^(yes|no)$', 'yes once the new database has its logins (scripts/bootstrap-database.js). Before that the database API cannot start, and the set-up would wait for it in vain', 'no'],
  SenderImage: ['^(none|sha256:[0-9a-f]{64})$', 'The fingerprint of the koott-b image that the sender of the way back runs; only with returnFeed. No release changes it. none: no sender runs', 'none'],
  SitePasswordHash: ['^(none|[0-9a-f]{64})$', 'The fingerprint of the shared password in front of the site (deploy/release/site-password.js); only with sitePassword. none: nobody gets in', 'none'],
  FrontLimit: ['^arn:aws:wafv2:us-east-1:.*$', 'The flood limit, an output of the stack limit; only with floodLimit'],
  SiteFrontId: ['^[A-Z0-9]+$', "The id of the site's CloudFront, an output of the stack front"],
  ApiFrontId: ['^[A-Z0-9]+$', "The id of the API's CloudFront, an output of the stack front"],
};

/** Everybody who is told, by email. */
const TOLD = ['AlarmEmail', 'SecondAlarmEmail'];

/** Secrets the site does not go out without. Its own list is in koott-f, deploy/release/settings.mjs. koott-b's: config/env.js. */
const SITE_SECRETS = ['SITE_CALL_SECRET', 'CONTACT_RELAY_SECRET', 'REVALIDATE_SECRET'];

/**
 * PostgREST as it runs on the Mac: the check compares it with deploy/local-aws/compose.yaml, where the
 * reason of each value stands.
 */
const REST = {
  image: 'postgrest/postgrest:v16.5@sha256:1347d7552b88f17832912c06afbf7c43209af6eeeb60834b04aae12c9bd9d5cc',
  settings: {
    PGRST_DB_SCHEMAS: 'public', PGRST_DB_EXTRA_SEARCH_PATH: 'public,extensions', PGRST_DB_MAX_ROWS: '1000', PGRST_DB_ANON_ROLE: 'anon',
    PGRST_DB_POOL: '10', PGRST_DB_POOL_MAX_LIFETIME: '600', PGRST_DB_POOL_MAX_IDLETIME: '30', PGRST_DB_PREPARED_STATEMENTS: 'false',
    PGRST_ADMIN_SERVER_HOST: 'localhost', PGRST_ADMIN_SERVER_PORT: '3001',
  },
  secrets: ['PGRST_DB_URI', 'PGRST_JWT_SECRET'],
};

/**
 * What the two roles of a release can never do, whatever somebody adds to them later: the permissions
 * limit on both says so. Every deletion that would cost data, every change of the set-up, and taking on
 * another role, such as the wide ones that `cdk bootstrap` makes.
 */
const NEVER = [
  'rds:*', 'backup:*', 'cloudformation:*', 'sts:AssumeRole', 'dynamodb:*', 'elasticfilesystem:*', 'organizations:*',
  's3:DeleteObject*', 's3:DeleteBucket*', 's3:PutBucket*', 's3:PutLifecycleConfiguration', 's3:PutEncryptionConfiguration',
  'kms:ScheduleKeyDeletion', 'kms:Disable*', 'kms:Put*', 'kms:CreateGrant', 'ecs:Delete*', 'ecs:ExecuteCommand',
  'ecr:Delete*', 'ecr:BatchDeleteImage', 'ecr:PutImageTagMutability', 'ecr:SetRepositoryPolicy', 'logs:Delete*', 'ssm:Delete*',
];

module.exports = { namesOf, PORTS, DOORS, REPORTS, ACCEPTED_PAPER, NO_REPORTS, TASKS, SENDER, tasksOf, MAY, mayOf, COPY, WATCH, watchOf, BUDGET, TOLD, ERRORS, KEPT, GIVEN, SITE_SECRETS, REST, NEVER, NEVER_LIMITED };
