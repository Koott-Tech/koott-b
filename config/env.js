/**
 * Every setting koott-b reads, in one place (story 13.4a; AD-18). Runtime code reads
 * `process.env` nowhere else (a test checks it); `scripts/` CLIs keep their own.
 *
 *   const env = require('../config/env');
 *   env.FRONTEND_URL      // a string, or undefined when unset (an empty value counts as unset)
 *   env.PORT              // numbers come back as numbers
 *   env.LIVE_JOBS         // flags come back as true / false (null: unset and no default)
 *   env.ALLOWED_ORIGINS   // lists come back as arrays
 *   env.NO_SUCH_NAME      // throws: a misspelt setting is an error, not a silent undefined
 *
 * Each read parses process.env at that moment, so a test that sets process.env.X before a
 * call sees it at once; nothing is cached, nothing needs reloading. A value of the wrong type
 * reads as the default; `node server.js` refuses to start on one (check(), below).
 *
 * Declaring a setting: one entry in SETTINGS with
 *   name     UPPER_SNAKE
 *   type     string | url | list | int | number | port | flag | enum | json | postgres
 *   default  the value when unset (omit for none); `required: true` instead for a setting
 *            the API cannot run without
 *   secret   true for keys, passwords and tokens: empty in .env.example, never printed
 *   doc      one line: what it does (it becomes the comment in .env.example)
 *   min/max  (int, number) the accepted range; values (enum) the accepted words
 * and for a release (story 9.2; deploy/release/settings.js reads them, koott-b itself does not):
 *   who      supplies it: the user | the founder | the Koott team | made by us | fixed in code
 *   needed   the environments that do not go out without it: BOTH, ['production'] or [] for none.
 *            Not here: what is needed only with another setting. check() knows those
 *   unless   another setting: with that one set, this one is not needed
 *   must     the one value an environment may have ('' means not set)
 *   least    a secret needs at least this many characters
 *   show     people notice this one: the page the user approves names a change with its old and new word
 *   tell     { value: words } said on the page the user approves, when it has that value
 *
 * Flags take `on` or `off`; `true`/`false` and `1`/`0` read the same, so no deployed .env
 * breaks. Anything else (`yes` included) is not a flag value: it reads as the default and
 * stops the server at boot. No default names a real host (AD-18): a setting that needs one is
 * required, or defaults to a local address.
 *
 *   check()       problems with the current settings: [{ name, problem }] (never a value): each
 *                 missing or wrong setting, then the guards below
 *   productionSupabaseRefs()  the production refs: the built-in list and PRODUCTION_SUPABASE_REFS
 *   serviceAddresses()  { database, files, auth }: the address and key of each (story 1.4)
 *   serviceAddressProblems()  what is wrong with those (config/supabase.js throws on it)
 *   storageMode() / fileStoreProblems()  where uploads are kept, and what S3 still needs (utils/storage.js)
 *   describe(problems)  one line naming them, for the boot log
 *   template()    the text of koott-b/.env.example (`npm run env:example` writes it)
 *   SETTINGS      the declarations, for the template and the tests
 *
 * The guards (stories 13.4a, 10.3 and 1.4; AD-18). KOOTT_ENV names the environment; the address
 * settings (DATA_SETTINGS) are what they look at:
 *   - A known production project in any address means production, whatever KOOTT_ENV says: with
 *     KOOTT_ENV local, demo or staging koott-b does not start. No setting removes a built-in ref.
 *   - KOOTT_ENV=production needs NODE_ENV=production, and no phone code bypass
 *     (PHONE_BYPASS_SETTINGS) on any address.
 *   - KOOTT_ENV=local: every address is on this machine (LOCAL_HOSTS) or a container named in
 *     LOCAL_SERVICE_HOSTS, whatever NODE_ENV is. A bypass is fine there.
 *   - NODE_ENV is exactly development, test or production (runtime code compares the raw word),
 *     and production needs KOOTT_ENV.
 *   - NODE_ENV=development needs local data, and only NODE_ENV=production may name a production
 *     project. KOOTT_ENV=demo or staging does not lift this.
 *   - A bypass needs every address on this machine, or PRODUCTION_SUPABASE_REFS set, whatever
 *     NODE_ENV is (fails closed: an address nobody listed may be production).
 *   - DATABASE_URL names its own host and user, so `pg` never takes them from PGHOST or PGUSER.
 * The limit: a tunnel or port-forward to production on 127.0.0.1 looks like this machine to every
 * rule here and to scripts/migrate.js. Nothing in an address tells it apart.
 */
const fs = require('fs');
const { createRequire } = require('module');
const { domainToASCII } = require('url');
const { parseRules } = require('../utils/knownPasswords');


/** Hosts that are this machine: all a laptop (NODE_ENV=development) may point an address at. */
const LOCAL_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1', '[::1]', 'host.docker.internal']);

/**
 * Production Supabase projects known to the code (the same refs scripts/wix-backup/load.js and
 * scripts/live-therapists/load.js refuse). Only production may name one. The
 * PRODUCTION_SUPABASE_REFS setting adds to this list (productionSupabaseRefs()); nothing removes
 * from it.
 */
const KNOWN_PRODUCTION_SUPABASE_REFS = Object.freeze(['radviiokxmrzwzwxxssd', 'iylutfwntoqcnqnjdnnp']);

/** Who can send a type of WhatsApp message (utils/whatsapp). */
const WHATSAPP_SENDERS = Object.freeze(['interakt', 'aws', 'off']);

/** Settings that let a phone code through without WhatsApp: never against production (10.3). */
const PHONE_BYPASS_SETTINGS = Object.freeze(['PHONE_OTP_ANY_NUMBER', 'PHONE_OTP_TEST_NUMBERS', 'PHONE_OTP_DEV_ECHO']);

/** The settings that point koott-b at data: every one is checked by the guards. */
const DATA_SETTINGS = Object.freeze(['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'DATABASE_URL', 'DATABASE_API_URL', 'STORAGE_URL', 'AUTH_URL']);

/** The parts that can have an address of their own (story 1.4), each with its key. */
const SERVICE_SETTINGS = Object.freeze({
  database: Object.freeze({ url: 'DATABASE_API_URL', key: 'DATABASE_API_KEY' }),
  files: Object.freeze({ url: 'STORAGE_URL', key: 'STORAGE_KEY' }),
  auth: Object.freeze({ url: 'AUTH_URL', key: 'AUTH_KEY' }),
});
/** Required, unless all three parts have an address of their own. */
const SUPABASE_REQUIRED = Object.freeze(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']);

const S = (group, name, type, opts) => ({ group, name, type, ...opts });

/** The environments a release goes to, and who can supply a setting (parallel AWS story 9.2). */
const BOTH = Object.freeze(['staging', 'production']);
const WHO = Object.freeze(['the user', 'the founder', 'the Koott team', 'made by us', 'fixed in code']);

const SETTINGS = Object.freeze([
  // ── Runtime ────────────────────────────────────────────────────────────────────
  S('Runtime', 'NODE_ENV', 'enum', { who: 'fixed in code', needed: BOTH, must: { staging: 'production', production: 'production' }, required: true, exact: true, values: ['development', 'test', 'production'], doc: 'Exactly one of these words: development on a laptop, test in CI, production on the demo and production servers. development refuses anything but local data' }),
  S('Runtime', 'KOOTT_ENV', 'enum', { who: 'fixed in code', needed: BOTH, must: { staging: 'staging', production: 'production' }, values: ['local', 'demo', 'staging', 'production'], doc: 'Which environment this is: local, demo, staging or production. Needed with NODE_ENV=production. production refuses every phone code bypass, and scripts/migrate.js then needs --allow-production; local (containers on this machine) accepts only this machine and LOCAL_SERVICE_HOSTS' }),
  S('Runtime', 'LOCAL_SERVICE_HOSTS', 'list', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, doc: 'Comma-separated container names the address settings may use when KOOTT_ENV=local, e.g. postgres,postgrest. One word each: no dots, no IP addresses. Not used in any other environment' }),
  S('Runtime', 'PORT', 'port', { who: 'fixed in code', needed: [], default: 5001, doc: 'Port the API listens on' }),
  S('Runtime', 'REGION', 'string', { who: 'fixed in code', needed: [], default: 'unknown', doc: 'Region name shown by GET /health' }),
  S('Runtime', 'GIT_COMMIT', 'string', { who: 'fixed in code', needed: [], doc: 'Commit the build was made from (set by the build, E17); /health shows its first 7 characters, or unknown' }),
  S('Runtime', 'TIMEZONE', 'string', { who: 'fixed in code', needed: [], default: 'Asia/Kolkata', doc: 'Time zone of Meet / calendar events' }),
  S('Runtime', 'TRUST_PROXY_HOPS', 'int', { who: 'fixed in code', needed: BOTH, must: { staging: '2', production: '2' }, default: 1, min: 0, max: 10, doc: 'Proxies in front of koott-b (1: nginx; 2: CloudFront + load balancer). Sets trust proxy and the rate-limit client IP' }),
  S('Runtime', 'LOG_LEVEL', 'enum', { who: 'fixed in code', needed: [], default: 'info', values: ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'], doc: 'Lowest level written to stdout' }),
  S('Runtime', 'ERROR_TRACKING', 'flag', { who: 'fixed in code', needed: BOTH, default: false, doc: 'on: one "event":"exception" JSON line per error, for CloudWatch (utils/observability)' }),

  // ── Database ───────────────────────────────────────────────────────────────────
  S('Database', 'SUPABASE_URL', 'url', { who: 'the user', needed: [], required: true, doc: 'Supabase project URL, for the database, files and sign-in. Laptop: the local Supabase, http://127.0.0.1:54321. This and the two keys below are not needed when DATABASE_API_URL, STORAGE_URL and AUTH_URL are all set' }),
  S('Database', 'SUPABASE_ANON_KEY', 'string', { who: 'the user', needed: [], required: true, secret: true, doc: 'Supabase anon key (the local one on a laptop: `supabase status`)' }),
  S('Database', 'SUPABASE_SERVICE_ROLE_KEY', 'string', { who: 'the user', needed: [], required: true, secret: true, doc: 'Supabase service-role key; every query koott-b makes uses it' }),
  S('Database', 'PRODUCTION_SUPABASE_REFS', 'list', { who: 'the user', needed: ['staging'], must: { production: '' }, doc: 'Staging names the new production host here, or its guard would let it be pointed at production; production itself does not. Comma-separated refs of the production Supabase projects (the <ref> of https://<ref>.supabase.co); for a production on plain Postgres, a part of its host name that nothing else has. koott-b will not start with PHONE_OTP_ANY_NUMBER, PHONE_OTP_TEST_NUMBERS or PHONE_OTP_DEV_ECHO against one of them, nor while this is unset unless every address is on this machine. Demo and production: the production project ref. Laptop: leave unset' }),
  S('Database', 'NEXT_PUBLIC_SUPABASE_URL', 'url', { who: 'fixed in code', needed: [], doc: 'If set, used instead of SUPABASE_URL (shared with koott-f). Leave unset' }),
  S('Database', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'string', { who: 'fixed in code', needed: [], secret: true, doc: 'If set, used instead of SUPABASE_ANON_KEY. Leave unset' }),
  S('Database', 'DATABASE_API_URL', 'url', { who: 'fixed in code', needed: BOTH, service: true, doc: 'Address of the database API (PostgREST), exactly as it is served, e.g. http://postgrest:3000. Unset: SUPABASE_URL + /rest/v1' }),
  S('Database', 'DATABASE_API_KEY', 'string', { who: 'made by us', needed: BOTH, secret: true, doc: 'Service-role key for DATABASE_API_URL. Required with it: the Supabase key is never sent there' }),
  S('Database', 'STORAGE_URL', 'url', { who: 'the user', needed: [], service: true, adds: 'storage/v1', doc: 'Address of file storage, without /storage/v1 (koott-b adds it). Browsers open the links made from it, so it must be reachable from outside, not only by koott-b. Unset: SUPABASE_URL' }),
  S('Database', 'STORAGE_KEY', 'string', { who: 'the user', needed: [], secret: true, doc: 'Service-role key for STORAGE_URL. Required with it: the Supabase key is never sent there' }),
  S('Database', 'STORAGE_MODE', 'enum', { show: true, who: 'fixed in code', needed: BOTH, default: 'supabase', values: ['supabase', 'both', 's3'], doc: 'Where uploads are kept. supabase: as always, and none of the S3 settings is read. both: in S3 and in Supabase, for the move. s3: in S3 only; set it only when no file waits for repair (table file_repairs). both and s3 need S3_REGION, the two buckets and MEDIA_URL; both needs migration 0072 and the worker job file-repair' }),
  S('Database', 'S3_REGION', 'string', { who: 'fixed in code', needed: [], doc: 'Region of the two S3 buckets, e.g. ap-south-1' }),
  S('Database', 'S3_PRIVATE_BUCKET', 'string', { who: 'fixed in code', needed: [], doc: 'S3 bucket for private files (session attachments, payment proofs, task files, staff documents, and every folder that is not on the public list)' }),
  S('Database', 'S3_PUBLIC_BUCKET', 'string', { who: 'fixed in code', needed: [], doc: 'S3 bucket for public media only. Not the private one' }),
  S('Database', 'MEDIA_URL', 'url', { who: 'fixed in code', needed: [], service: true, doc: 'Address browsers open public media at (CloudFront in front of S3_PUBLIC_BUCKET), e.g. for voice intros. https, except on this machine' }),
  S('Database', 'S3_ENDPOINT', 'url', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, service: true, doc: 'Address of an S3 stand-in on this machine. Leave unset on AWS; refused when KOOTT_ENV is staging or production' }),
  S('Database', 'S3_ACCESS_KEY_ID', 'string', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, secret: true, doc: 'Key of the S3 stand-in, with S3_ENDPOINT only. On AWS koott-b signs in as its own task; refused when KOOTT_ENV is staging or production' }),
  S('Database', 'S3_SECRET_ACCESS_KEY', 'string', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, secret: true, doc: 'Secret of S3_ACCESS_KEY_ID' }),
  S('Database', 'AUTH_URL', 'url', { who: 'the user', needed: [], service: true, adds: 'auth/v1', doc: 'Address of the sign-in service that checks a Google sign-in, without /auth/v1 (koott-b adds it). Unset: SUPABASE_URL' }),
  S('Database', 'AUTH_KEY', 'string', { who: 'the user', needed: [], secret: true, doc: 'Anon key for AUTH_URL. Required with it: the Supabase key is never sent there' }),
  S('Database', 'SUPABASE_TIMEOUT_MS', 'int', { who: 'fixed in code', needed: [], default: 20000, min: 1, doc: 'Every Supabase call gives up after this many ms (file storage: at least 2 minutes)' }),
  S('Database', 'DATABASE_URL', 'postgres', { who: 'made by us', needed: BOTH, secret: true, doc: 'Postgres URL. Required by the worker (job locks) and the migration runner; the API opens no connection of its own. Must name a host and a user; percent-encode / ? # @ in the password. Laptop: the local Supabase, postgresql://postgres:postgres@127.0.0.1:54322/postgres' }),

  // ── Sign-in ────────────────────────────────────────────────────────────────────
  S('Sign-in', 'JWT_SECRET', 'string', { who: 'made by us', needed: BOTH, least: 32, required: true, secret: true, doc: 'Signs and checks every login token' }),
  S('Sign-in', 'KNOWN_PASSWORD_RULES', 'json', { who: 'made by us', needed: BOTH, secret: true, check: (raw) => parseRules(raw).problem, doc: 'The passwords koott-b does not accept, as JSON: one list, or lists under therapists, clients, staff and everyone (utils/knownPasswords). An account with one sets a new password by email. Required when KOOTT_ENV is staging or production' }),
  S('Sign-in', 'SESSION_COOKIE_DOMAIN', 'string', { who: 'fixed in code', needed: BOTH, unless: 'SITE_ADDRESSES', doc: 'Domain of the koott_session cookie, so the site and its API share it (demo: koott-demo.duckdns.org; production: the site\'s own domain). Unset: host-only, as on a laptop' }),
  S('Sign-in', 'FRONTEND_GOOGLE_CLIENT_ID', 'string', { who: 'the user', needed: [], doc: 'Google OAuth client id koott-f signs in with (checks Google ID tokens); unset: GOOGLE_CLIENT_ID' }),
  S('Sign-in', 'GOOGLE_SIGN_IN', 'enum', { show: true, who: 'fixed in code', needed: BOTH, default: 'supabase', values: ['supabase', 'direct'], doc: 'How "Continue with Google" works: supabase = through Supabase, as before; direct = koott-b asks Google itself, and no Supabase token signs in. direct needs the three settings below' }),
  S('Sign-in', 'GOOGLE_SIGN_IN_CLIENT_ID', 'string', { who: 'the user', needed: [], doc: 'Google OAuth client id for signing in, with GOOGLE_SIGN_IN=direct only. A client of its own: never the one for calendars and Meet, and nothing stands in for it' }),
  S('Sign-in', 'GOOGLE_SIGN_IN_CLIENT_SECRET', 'string', { who: 'the user', needed: [], secret: true, doc: 'Secret of GOOGLE_SIGN_IN_CLIENT_ID' }),
  S('Sign-in', 'GOOGLE_SIGN_IN_RETURN_URLS', 'list', { who: 'fixed in code', needed: [], doc: 'Comma-separated pages Google may send people back to, each written exactly as at Google: <site>/auth/callback. Nothing else is accepted, and no entry stands for several' }),
  S('Sign-in', 'REQUEST_SIGNING_SECRET', 'string', { who: 'made by us', needed: [], least: 32, secret: true, doc: 'Signs critical requests (middleware/requestSigning); required in production by that middleware' }),
  S('Sign-in', 'DEBUG_AUTH', 'flag', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, default: false, doc: 'on (development only): log the auth middleware steps' }),

  // ── Frontend and CORS ──────────────────────────────────────────────────────────
  S('Frontend', 'FRONTEND_URL', 'url', { who: 'fixed in code', needed: BOTH, required: true, doc: 'koott-f base URL: links in emails and tasks, payment return pages, email header images. Laptop: http://localhost:3000' }),
  S('Frontend', 'ALLOWED_ORIGINS', 'list', { who: 'fixed in code', needed: [], required: true, doc: 'Comma-separated browser origins allowed by CORS and the CSRF check. Laptop: http://localhost:3000' }),
  S('Frontend', 'FRONTEND_PORT', 'port', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, doc: 'Outside production, with FRONTEND_URL unusable: payment pages go to http://localhost:<port>' }),
  S('Frontend', 'SITE_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Public site for email assets and links, if not FRONTEND_URL' }),
  S('Frontend', 'PUBLIC_APP_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Same as SITE_URL (older name); SITE_URL wins' }),
  S('Frontend', 'CLIENT_SITE_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Site for the security alert email links, if not SITE_URL; also counted as an own host by analytics' }),
  S('Frontend', 'PRODUCTION_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Payment pages base when neither RAZORPAY_SUCCESS_URL nor FRONTEND_URL gives one' }),
  S('Frontend', 'NEXT_PUBLIC_PRODUCTION_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Same as PRODUCTION_URL (older name)' }),
  S('Frontend', 'FRONTEND_REVALIDATE_URL', 'url', { who: 'fixed in code', needed: BOTH, doc: "koott-f revalidate webhook (https://<site>/api/revalidate): called when the therapist listing changes, a page is published or restored, and on blog, careers and event-page writes (utils/revalidate.js). Unset: no call, koott-f's 300 s timer still applies" }),
  S('Frontend', 'FRONTEND_REVALIDATE_SECRET', 'string', { who: 'made by us', needed: BOTH, secret: true, doc: "Secret sent to the revalidate webhook in x-revalidate-secret; same value as koott-f's REVALIDATE_SECRET" }),
  S('Frontend', 'SITE_FRONT', 'string', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, doc: "CloudFront's own name of the site. Never stored: each release gives it to what it starts, from its value site-front (deploy/release/targets/aws.js). The revalidate webhook is called there, and in production not without it" }),
  S('Frontend', 'API_FRONT', 'string', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, doc: "CloudFront's own name of the API. Never stored: each release gives it to what it starts, from its value api-front (deploy/release/targets/aws.js). The jobs and the content load call /api/internal/listing-changed there, and in production not without it" }),
  S('Frontend', 'LISTING_WEBHOOK_SECRET', 'string', { who: 'made by us', needed: [], secret: true, doc: 'Secret the database listing trigger (0037) sends to /api/internal' }),
  S('Frontend', 'CONTACT_RELAY_SECRET', 'string', { who: 'made by us', needed: BOTH, least: 32, secret: true, doc: "Secret koott-f's server sends in x-koott-relay with its calls, the same value there, 32 characters or more: the rate limits then count its visitors and not the site as one. Needed in production" }),
  S('Frontend', 'USE_IMAGE_PROXY', 'flag', { who: 'fixed in code', needed: [], default: false, doc: 'on: image URLs are rewritten to the /api/images proxy' }),

  // ── Two addresses (parallel AWS story 8.1; utils/sites.js) ────────────────────
  S('Two addresses', 'SITE_ADDRESSES', 'string', { who: 'fixed in code', needed: ['production'], doc: 'The sites this API serves, each with its own API name and sign-in: main <site> <api> <cookie domain>, portal <site> <api> <cookie domain>. The same value as in koott-f. With it ALLOWED_ORIGINS, SESSION_COOKIE_DOMAIN, GOOGLE_OAUTH_REDIRECT_URI and RAZORPAY_SUCCESS_URL / _FAILURE_URL are not used, and FRONTEND_URL is the main site. Unset: one address, from those settings' }),
  S('Two addresses', 'SITE_CALL_SECRET', 'string', { who: 'made by us', needed: ['production'], least: 32, secret: true, doc: "Secret koott-f's server sends with its calls inside the network, to say which address a page was opened on; the same value there, 32 visible characters or more" }),
  S('Two addresses', 'SESSION_COOKIE_NAME', 'string', { who: 'made by us', needed: BOTH, doc: 'Name of the session cookie, the same value as in koott-f; one of its own for each environment. Unset: koott_session' }),

  // ── Payments ───────────────────────────────────────────────────────────────────
  S('Payments', 'RAZORPAY_USE_PRODUCTION', 'flag', { who: 'fixed in code', needed: BOTH, must: { staging: 'off', production: 'on' }, default: false, doc: 'on: live Razorpay keys (real payments); off: test keys' }),
  S('Payments', 'RAZORPAY_TEST_KEY_ID', 'string', { who: 'the user', needed: ['staging'], doc: 'Razorpay test-mode key id' }),
  S('Payments', 'RAZORPAY_TEST_KEY_SECRET', 'string', { who: 'the user', needed: ['staging'], secret: true, doc: 'Razorpay test-mode key secret' }),
  S('Payments', 'RAZORPAY_TEST_WEBHOOK_SECRET', 'string', { who: 'the user', needed: ['staging'], secret: true, doc: 'Razorpay test-mode webhook secret' }),
  S('Payments', 'RAZORPAY_PROD_KEY_ID', 'string', { who: 'the user', needed: ['production'], doc: 'Razorpay live key id' }),
  S('Payments', 'RAZORPAY_PROD_KEY_SECRET', 'string', { who: 'the user', needed: ['production'], secret: true, doc: 'Razorpay live key secret' }),
  S('Payments', 'RAZORPAY_PROD_WEBHOOK_SECRET', 'string', { who: 'the user', needed: ['production'], secret: true, doc: 'Razorpay live webhook secret' }),
  S('Payments', 'RAZORPAY_WEBHOOK_SECRET', 'string', { who: 'the user', needed: [], secret: true, doc: 'Webhook secret for either mode when the mode-specific one is unset' }),
  S('Payments', 'RAZORPAY_SUCCESS_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Payment success page; unset: <FRONTEND_URL>/payment/success' }),
  S('Payments', 'RAZORPAY_FAILURE_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Payment failure page; unset: <FRONTEND_URL>/payment/failure' }),
  S('Payments', 'RAZORPAY_FEE_PERCENT', 'number', { who: 'the Koott team', needed: [], default: 2.36, min: 0, max: 19.99, doc: "Razorpay's fee, in percent, booked against card payments" }),
  S('Payments', 'PAYMENT_RECONCILE_AFTER_MS', 'int', { who: 'fixed in code', needed: [], default: 6000, min: 1, doc: 'A pending payment older than this is checked with Razorpay' }),
  S('Payments', 'REQUIRE_PHONE_OTP', 'flag', { who: 'the Koott team', needed: [], default: false, doc: 'on: every booking needs a verified phone code' }),
  S('Payments', 'PAYMENT_ALERT_EMAIL', 'string', { who: 'the Koott team', needed: [], doc: 'Gets payment problem alerts; unset: COMPANY_ADMIN_EMAIL' }),
  S('Payments', 'RECEIPT_TEMPLATE_PATH', 'string', { who: 'fixed in code', needed: [], doc: 'Another receipt PDF template than templates/template.pdf' }),
  S('Payments', 'PACKAGE_SESSION_REFUND', 'enum', { who: 'the Koott team', needed: [], default: 'staff', values: ['staff', 'share', 'give_back'], doc: 'One session of a package cancelled 24 hours or more ahead. staff: a refund request for staff with its equal share suggested, no money moves by itself; share: that share is refunded at once; give_back: no refund, the session can be booked again. Counts for later cancellations only' }),
  S('Payments', 'REFUND_EMAILS', 'flag', { who: 'the Koott team', needed: [], default: true, doc: 'off: no refund emails to clients' }),
  S('Payments', 'GST_MODE', 'enum', { who: 'the Koott team', needed: [], default: 'off', values: ['off', 'included', 'added'], doc: 'GST on session orders (utils/tax.js): off = no GST, every amount as before; included = the price holds GST at GST_RATE_PERCENT; added = GST added on top of the price (after any coupon). Stays off until the go-live GST check' }),
  S('Payments', 'GST_RATE_PERCENT', 'number', { who: 'the Koott team', needed: [], default: 18, min: 0, max: 28, doc: 'GST rate in percent (0 to 28) used when GST_MODE is included or added' }),

  // ── Email ──────────────────────────────────────────────────────────────────────
  S('Email', 'EMAIL_USER', 'string', { who: 'the user', needed: BOTH, doc: 'Mailbox koott-b sends from (SMTP login). Unset: no email is sent' }),
  S('Email', 'EMAIL_PASSWORD', 'string', { who: 'the user', needed: BOTH, secret: true, doc: 'Password / app password of EMAIL_USER' }),
  S('Email', 'EMAIL_FROM', 'string', { who: 'the user', needed: [], doc: 'From address; unset: EMAIL_USER' }),
  S('Email', 'EMAIL_FROM_NAME', 'string', { who: 'fixed in code', needed: [], default: 'Koott', doc: 'From name' }),
  S('Email', 'EMAIL_REPLY_TO', 'string', { who: 'the user', needed: [], doc: 'Reply-To address; unset: EMAIL_FROM, then EMAIL_USER' }),
  S('Email', 'EMAIL_UNSUBSCRIBE_URL', 'string', { who: 'fixed in code', needed: [], doc: 'List-Unsubscribe header value (<mailto:…> or <https://…>); unset: no header' }),
  S('Email', 'EMAILS_OFF', 'flag', { who: 'fixed in code', needed: BOTH, must: { staging: 'on' }, tell: { on: 'no email goes out' }, default: false, doc: 'on (laptop / tests / staging, where it has to be on): every email is logged and dropped' }),
  S('Email', 'SMTP_HOST', 'string', { who: 'the user', needed: [], doc: 'SMTP server; unset, email goes through Gmail' }),
  S('Email', 'SMTP_PORT', 'port', { who: 'the user', needed: [], doc: 'SMTP port (587 when unset)' }),
  S('Email', 'SMTP_SECURE', 'flag', { who: 'the user', needed: [], default: false, doc: 'on: TLS from the start (port 465)' }),
  S('Email', 'SMTP_ALLOW_UNVERIFIED', 'flag', { who: 'the user', needed: [], tell: { on: 'email also goes to a server that cannot prove its name' }, default: false, doc: 'on: email goes also to a server that cannot prove its name (a wrong, old or self-signed certificate). Still encrypted. Only for as long as a certificate is being repaired: every start warns while it is on' }),
  S('Email', 'SMTP_USER', 'string', { who: 'the user', needed: [], doc: 'SMTP login for the security alert mail, if not EMAIL_USER' }),
  S('Email', 'SMTP_PASS', 'string', { who: 'the user', needed: [], secret: true, doc: 'SMTP password for the security alert mail, if not EMAIL_PASSWORD' }),
  S('Email', 'COMPANY_ADMIN_EMAIL', 'string', { who: 'the Koott team', needed: ['production'], doc: 'Comma-separated: staff copies of booking and signup emails, and the fallback for the alert addresses' }),
  S('Email', 'ADMIN_EMAIL', 'string', { who: 'the Koott team', needed: [], doc: 'Security alerts when the admin list cannot be read; unset: COMPANY_ADMIN_EMAIL' }),
  S('Email', 'CLIENT_EMAIL_HEADER_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Header image of client booking emails; unset: <FRONTEND_URL>/BookingConfirmationKoott.webp' }),
  S('Email', 'THERAPIST_EMAIL_HEADER_URL', 'url', { who: 'fixed in code', needed: [], doc: 'Header image of therapist booking emails; unset: <FRONTEND_URL>/NewKoottBooking.webp' }),
  S('Email', 'TASK_EMAILS', 'flag', { who: 'the Koott team', needed: [], default: true, doc: 'off: no task assignment emails' }),
  S('Email', 'OVERBOOKING_ALERT_EMAIL', 'string', { who: 'the Koott team', needed: [], doc: 'Gets the daily overbooking report (comma-separated); unset: COMPANY_ADMIN_EMAIL' }),
  S('Email', 'ASSESSMENT_REPORT_EMAIL', 'list', { who: 'the Koott team', needed: ['production'], doc: "Staff addresses that get each assessment report (Big Five, DASS-21, Kalyana Raman), comma-separated; health data. Unset: submissions are stored, their reports wait, and koott-b says so at start" }),
  S('Email', 'CRAWLER_ALERT_RECIPIENTS', 'string', { who: 'the Koott team', needed: [], doc: "Get the daily missing-links alert (comma-separated); unset: COMPANY_ADMIN_EMAIL" }),
  S('Email', 'DAILY_REPORT_RECIPIENTS', 'list', { who: 'the Koott team', needed: ['production'], doc: 'Get the daily booking report with its Excel file at 00:00 India time, comma-separated. Unset: no report is sent, and the job says so' }),
  S('Email', 'DAILY_REPORT_ALERT_RECIPIENTS', 'list', { who: 'the Koott team', needed: ['production'], doc: 'Told when the daily booking report could not be made or sent, comma-separated. Unset: only the log says so' }),

  // ── WhatsApp and phone codes ───────────────────────────────────────────────────
  S('WhatsApp', 'WHATSAPP_SEND_BOOKING_CONFIRMATION', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, default: 'interakt', doc: 'Who sends the booking confirmation, to the client: interakt, aws or off' }),
  S('WhatsApp', 'WHATSAPP_SEND_SESSION_NOTIFICATION', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, default: 'interakt', doc: 'Who sends the new session, to the therapist: interakt, aws or off' }),
  S('WhatsApp', 'WHATSAPP_SEND_RESCHEDULED', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, default: 'interakt', doc: 'Who sends the moved session, to the client and the therapist: interakt, aws or off' }),
  S('WhatsApp', 'WHATSAPP_SEND_SESSION_FOLLOW_UP', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, default: 'interakt', doc: 'Who sends the follow-up after a session, to the client: interakt, aws or off' }),
  S('WhatsApp', 'WHATSAPP_SEND_SESSION_REMINDER', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, default: 'interakt', doc: 'Who sends the reminder, to the client: interakt, aws or off' }),
  S('WhatsApp', 'WHATSAPP_SEND_OTP', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, default: 'interakt', doc: 'Who sends the login code: interakt, aws or off' }),
  S('WhatsApp', 'WHATSAPP_SEND_SAFETY_ALERT', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, doc: 'Who sends the safety alert, to the lead: interakt, aws or off; unset: interakt when INTERAKT_TPL_SAFETY_ALERT is set, else off' }),
  S('WhatsApp', 'WHATSAPP_SEND_URGENT_TASK', 'enum', { show: true, who: 'the user', needed: [], values: WHATSAPP_SENDERS, doc: 'Who sends the urgent task, to staff: interakt, aws or off; unset: interakt when INTERAKT_TPL_URGENT_TASK is set, else off' }),
  S('WhatsApp', 'INTERAKT_API_KEY', 'string', { who: 'the user', needed: ['production'], secret: true, doc: 'Interakt API key (WhatsApp); unset: no WhatsApp message is sent' }),
  S('WhatsApp', 'INTERAKT_TPL_BOOKING_CONFIRMATION', 'string', { who: 'fixed in code', needed: [], default: 'booking_confirmation_v1', doc: 'Interakt template: booking confirmation' }),
  S('WhatsApp', 'INTERAKT_TPL_SESSION_NOTIFICATION', 'string', { who: 'fixed in code', needed: [], default: 'therapistconfirmation', doc: 'Interakt template: new session, to the therapist' }),
  S('WhatsApp', 'INTERAKT_TPL_RESCHEDULED', 'string', { who: 'fixed in code', needed: [], default: 'rescheduled_link_sharing', doc: 'Interakt template: rescheduled session' }),
  S('WhatsApp', 'INTERAKT_TPL_SESSION_FOLLOW_UP', 'string', { who: 'fixed in code', needed: [], default: 'session_follow_up_v2', doc: 'Interakt template: follow-up after a session' }),
  S('WhatsApp', 'INTERAKT_TPL_SESSION_REMINDER', 'string', { who: 'fixed in code', needed: [], default: 'sessionreminderautomatic', doc: 'Interakt template: session reminder' }),
  S('WhatsApp', 'INTERAKT_TPL_OTP', 'string', { who: 'fixed in code', needed: [], default: 'booking_otp', doc: 'Interakt template: phone code' }),
  S('WhatsApp', 'INTERAKT_TPL_OTP_LANG', 'string', { who: 'fixed in code', needed: [], default: 'en', doc: 'Language of the phone code template' }),
  S('WhatsApp', 'INTERAKT_TPL_SAFETY_ALERT', 'string', { who: 'fixed in code', needed: [], doc: 'Interakt template: safety alert to the lead (unset: none sent)' }),
  S('WhatsApp', 'INTERAKT_TPL_SAFETY_ALERT_LANG', 'string', { who: 'fixed in code', needed: [], default: 'en', doc: 'Language of the safety alert template' }),
  S('WhatsApp', 'INTERAKT_TPL_URGENT_TASK', 'string', { who: 'fixed in code', needed: [], doc: 'Interakt template: urgent task assigned (unset: none sent)' }),
  S('WhatsApp', 'INTERAKT_TPL_URGENT_TASK_LANG', 'string', { who: 'fixed in code', needed: [], default: 'en', doc: 'Language of the urgent task template' }),
  S('WhatsApp', 'WHATSAPP_AWS_PHONE_NUMBER_ID', 'string', { who: 'the user', needed: [], doc: "AWS's id of the number that sends (phone-number-id-...); needed when a type is on aws" }),
  S('WhatsApp', 'WHATSAPP_AWS_REGION', 'string', { who: 'fixed in code', needed: [], default: 'ap-south-1', doc: 'AWS region of that number' }),
  S('WhatsApp', 'WHATSAPP_AWS_API_VERSION', 'string', { who: 'fixed in code', needed: [], default: 'v20.0', doc: "Version of Meta's message format given to AWS (AWS takes v20.0 and later)" }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_BOOKING_CONFIRMATION', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: booking confirmation, to the client; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_SESSION_NOTIFICATION', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: new session, to the therapist; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_RESCHEDULED', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: moved session, to the client and the therapist; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_SESSION_FOLLOW_UP', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: follow-up after a session, to the client; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_SESSION_REMINDER', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: reminder, to the client; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_OTP', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: login code; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_SAFETY_ALERT', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: safety alert, to the lead; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_URGENT_TASK', 'string', { who: 'the user', needed: [], doc: 'Approved template at AWS: urgent task, to staff; needed when that type is on aws' }),
  S('WhatsApp', 'WHATSAPP_AWS_TPL_LANG', 'string', { who: 'fixed in code', needed: [], default: 'en', doc: 'Language of the templates at AWS' }),
  S('WhatsApp', 'WORKSHOP_REGISTRATION_NOTIFY_PHONE', 'string', { who: 'the Koott team', needed: [], doc: 'Also told of each workshop registration; unset: OPERATIONS_WHATSAPP_NUMBER' }),
  S('WhatsApp', 'OPERATIONS_WHATSAPP_NUMBER', 'string', { who: 'the Koott team', needed: ['production'], doc: 'Operations WhatsApp number' }),
  S('WhatsApp', 'PHONE_OTP_ANY_NUMBER', 'flag', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, default: false, doc: 'on (laptop / tests / demo testing phase): every number takes PHONE_OTP_TEST_CODE, nothing is sent; that code opens no existing account. Never against production (see PRODUCTION_SUPABASE_REFS)' }),
  S('WhatsApp', 'PHONE_OTP_TEST_NUMBERS', 'string', { who: 'fixed in code', needed: [], must: { production: '' }, doc: 'Comma-separated numbers that take PHONE_OTP_TEST_CODE. Never against production (see PRODUCTION_SUPABASE_REFS)' }),
  S('WhatsApp', 'PHONE_OTP_TEST_CODE', 'string', { secret: true, who: 'fixed in code', needed: [], must: { production: '' }, default: '123456', doc: 'The fixed code of the test numbers. The beta needs one of its own (scripts/beta/settings.js)' }),
  S('WhatsApp', 'PHONE_OTP_DEV_ECHO', 'flag', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, default: false, doc: 'on (never in production): the API answer carries the code. Never against production (see PRODUCTION_SUPABASE_REFS)' }),

  // ── Google (Meet, calendar, sign-in, Search Console) ───────────────────────────
  S('Google', 'GOOGLE_CLIENT_ID', 'string', { who: 'the user', needed: BOTH, doc: 'Google OAuth client id (calendar, Meet)' }),
  S('Google', 'GOOGLE_CLIENT_SECRET', 'string', { who: 'the user', needed: BOTH, secret: true, doc: 'Google OAuth client secret' }),
  S('Google', 'GOOGLE_REDIRECT_URI', 'url', { who: 'fixed in code', needed: BOTH, doc: "Redirect URI of the therapists' Google Calendar connection" }),
  S('Google', 'GOOGLE_OAUTH_REDIRECT_URI', 'url', { who: 'fixed in code', needed: BOTH, default: 'http://localhost:5001/api/oauth2/callback', doc: 'Redirect URI of the company Meet/calendar account connect (<api>/api/oauth2/callback, routes/oauth.js); set it per environment and list it on the Google OAuth client' }),
  S('Google', 'GOOGLE_SCOPES', 'string', { who: 'fixed in code', needed: [], default: '', doc: 'Space-separated scopes the company account connect asks for (/api/oauth2/url); calendar, calendar.events and drive.file are always asked for too, so the calendars and the therapists\' sheets go on working' }),
  S('Google', 'SHEET_WRITING', 'flag', { show: true, who: 'the user', needed: [], default: false, doc: 'on: completed sessions are written to the therapists\' Google Sheets, at once and by the hourly job (which needs LIVE_JOBS=on too). Set on in one system only, with the Google client and account that made the sheets' }),
  S('Google', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'json', { who: 'the user', needed: [], secret: true, doc: 'The Google service account key, as one line of JSON (no key file is read)' }),
  S('Google', 'GOOGLE_REFRESH_TOKEN', 'string', { who: 'the user', needed: [], secret: true, doc: 'Company Google account refresh token, used until the Meet account is connected' }),
  S('Google', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'string', { who: 'the user', needed: [], secret: true, doc: 'Calendar account access token, with GOOGLE_OAUTH_REFRESH_TOKEN (overrides the stored one)' }),
  S('Google', 'GOOGLE_OAUTH_REFRESH_TOKEN', 'string', { who: 'the user', needed: [], secret: true, doc: 'Calendar account refresh token, with GOOGLE_OAUTH_ACCESS_TOKEN' }),
  S('Google', 'GOOGLE_OAUTH_EXPIRY_DATE', 'int', { who: 'the user', needed: [], min: 0, doc: 'Expiry (epoch ms) of GOOGLE_OAUTH_ACCESS_TOKEN' }),
  S('Google', 'GOOGLE_ALLOW_ATTENDEES', 'flag', { who: 'the user', needed: [], default: false, doc: 'on: Meet events invite the client and therapist' }),
  S('Google', 'DEBUG_MEET', 'flag', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, default: false, doc: 'on: log every Meet link step' }),
  S('Google', 'CALENDAR_SYNC_INTERVAL_MINUTES', 'int', { who: 'fixed in code', needed: [], default: 15, min: 1, doc: "Minutes between syncs of the therapists' Google calendars" }),
  S('Google', 'CALENDAR_SYNC_DAYS', 'int', { who: 'fixed in code', needed: [], default: 21, min: 1, doc: 'Days ahead each calendar sync reads' }),
  S('Google', 'SEARCH_CONSOLE_SITE_URL', 'string', { who: 'the user', needed: [], doc: 'Search Console property (sc-domain:… or a URL) for the marketing dashboard' }),

  // ── Analytics ──────────────────────────────────────────────────────────────────
  S('Analytics', 'ANALYTICS_ENV', 'string', { who: 'fixed in code', needed: [], doc: 'Environment name on analytics events; unset: production when NODE_ENV is, else development' }),
  S('Analytics', 'ANALYTICS_OUTBOX_ENABLED', 'flag', { who: 'fixed in code', needed: [], default: true, doc: 'off: the worker skips the analytics outbox and its retention purge even with LIVE_JOBS=on' }),
  S('Analytics', 'ANALYTICS_IP_RETENTION_DAYS', 'int', { who: 'fixed in code', needed: [], default: 30, min: 1, doc: 'Days analytics events keep the visitor IP' }),
  S('Analytics', 'ANALYTICS_EVENT_RETENTION_DAYS', 'int', { who: 'fixed in code', needed: [], default: 395, min: 1, doc: 'Days analytics events are kept' }),
  S('Analytics', 'META_CAPI_ENABLED', 'flag', { who: 'the founder', needed: [], must: { staging: 'off' }, default: false, doc: 'on: send conversions to the Meta Conversions API' }),
  S('Analytics', 'META_PIXEL_ID', 'string', { who: 'the founder', needed: [], doc: 'Meta pixel id' }),
  S('Analytics', 'META_CAPI_ACCESS_TOKEN', 'string', { who: 'the founder', needed: [], secret: true, doc: 'Meta Conversions API token' }),
  S('Analytics', 'META_GRAPH_API_VERSION', 'string', { who: 'fixed in code', needed: [], default: 'v26.0', doc: 'Meta Graph API version' }),
  S('Analytics', 'META_TEST_EVENT_CODE', 'string', { who: 'the founder', needed: [], doc: 'Meta test event code (Events Manager test tab)' }),

  // ── Jobs ───────────────────────────────────────────────────────────────────────
  S('Jobs', 'LIVE_JOBS', 'flag', { who: 'fixed in code', needed: BOTH, tell: { off: 'no job runs: no reminders, no reports, no clean-up' }, default: false, doc: 'on: the worker (node worker.js) runs the jobs that write data or message people; off (laptop, CI): it skips them. Set on only where this worker is the one system running jobs against its database (AD-22)' }),
  S('Jobs', 'BOOKING_SWEEPER', 'flag', { who: 'fixed in code', needed: [], default: true, doc: 'off: the worker skips the booking sweeper (it finishes bookings whose after-booking work was lost) even with LIVE_JOBS=on' }),
  S('Jobs', 'AUTO_TASKS', 'flag', { who: 'the Koott team', needed: [], default: true, doc: 'off: the worker skips the automatic staff tasks even with LIVE_JOBS=on' }),
  S('Jobs', 'SHARE_TASKS_SINCE', 'string', { who: 'the Koott team', needed: ['production'], doc: 'The day this system opened, as 2027-01-31. Finance gets a task for sessions held from that day (IST) whose therapist has no share because no rate was found; unset: none. Finance and Admin are told of payouts that wait for a rate, for sessions from the first day of the month before; unset: for all' }),
  S('Jobs', 'SECURITY_LOG_RETENTION_DAYS', 'int', { who: 'fixed in code', needed: [], default: 90, min: 1, max: 3650, doc: 'Days security logs are kept' }),
  S('Jobs', 'AUDIT_LOG_RETENTION_DAYS', 'int', { who: 'fixed in code', needed: [], default: 30, min: 1, max: 3650, doc: 'Days general audit-log entries are kept (the weekly audit-logs-cleanup job; AD-20)' }),
  S('Jobs', 'AUDIT_LOG_PROTECTED_RETENTION_DAYS', 'int', { who: 'fixed in code', needed: [], default: 365, min: 1, max: 3650, doc: 'Days protected audit-log entries are kept: booking, role and access, clinical reads, money, sign-in, settings (utils/auditActions.js; AD-20)' }),

  // ── Finance and booking rules ──────────────────────────────────────────────────
  S('Finance', 'ASSESSMENT_PSYCHOLOGIST_ID', 'string', { who: 'the Koott team', needed: [], default: '00000000-0000-0000-0000-000000000000', doc: 'Psychologist id of free assessments (left out of finance)' }),
  S('Finance', 'FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL', 'string', { who: 'the Koott team', needed: [], default: 'assessment.koott@gmail.com', matchKey: true, doc: 'Login email of the free-assessment account: matched to leave it out of listings and finance, never written to' }),
  S('Finance', 'FINANCE_PENDING_BACKLOG_MONTHS', 'int', { who: 'fixed in code', needed: [], default: 36, min: 1, max: 120, doc: 'Months of pending backlog the finance cards carry in' }),
  S('Finance', 'FINANCE_USE_HISTORY_PAYOUTS', 'flag', { who: 'fixed in code', needed: [], default: false, doc: 'on: payouts from the payout history table' }),
  S('Finance', 'SESSIONS_UPCOMING_FETCH_LIMIT', 'int', { who: 'fixed in code', needed: [], default: 500, min: 1, doc: "Most sessions read for a client's upcoming list" }),
  S('Finance', 'CLIENT_CHANGE_HOURS', 'number', { who: 'the Koott team', needed: [], default: 24, min: 0.01, doc: 'Hours before a session a client may still change it' }),

  // ── Debugging (development) ────────────────────────────────────────────────────
  S('Debugging', 'DEBUG_DB_TIMING', 'flag', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, default: false, doc: 'on: database calls and time per request as response headers' }),
  S('Debugging', 'DEBUG_DB_TRACE', 'flag', { who: 'fixed in code', needed: [], must: { staging: '', production: '' }, default: false, doc: 'on (with DEBUG_DB_TIMING): log each database call' }),
]);

const BY_NAME = new Map(SETTINGS.map((s) => [s.name, s]));

// ── Parsing ──────────────────────────────────────────────────────────────────────
const FLAG_WORDS = { on: true, true: true, 1: true, off: false, false: false, 0: false };

const ok = (value) => ({ ok: true, value });
const bad = (problem) => ({ ok: false, problem });

function parseNumber(def, raw, integer) {
  const text = String(raw).trim();
  const n = integer ? (/^-?\d+$/.test(text) ? Number(text) : NaN) : (text === '' ? NaN : Number(text));
  if (!Number.isFinite(n)) return bad(integer ? 'not a whole number' : 'not a number');
  if (def.min !== undefined && n < def.min) return bad(`below ${def.min}`);
  if (def.max !== undefined && n > def.max) return bad(`above ${def.max}`);
  return ok(n);
}

/** The options pg reads for TLS. None of them changes the host or the user. */
const SSL_FILES = ['sslcert', 'sslkey', 'sslrootcert'];
const SSL_OPTIONS = [...SSL_FILES, 'sslmode'];

/**
 * A Postgres URL as `pg` itself reads it: the parser is pg's own copy. It gets the TLS options
 * under another name (`_sslmode`), because it opens the certificate files and warns about sslmode
 * once per process: that warning belongs to the process that connects, not to a check of the
 * settings. What pg would refuse in them is refused here: `err.problem` says why, never a path.
 */
function parsePostgres(raw) {
  const [, before, query, after = ''] = /^([^?#]*)(?:\?([^#]*))?(#[^]*)?$/.exec(String(raw).trim());
  const renamed = (query || '').split('&')
    .map((part) => (SSL_OPTIONS.includes([...new URLSearchParams(part).keys()][0]) ? `_${part}` : part)).join('&');
  const config = createRequire(require.resolve('pg'))('pg-connection-string').parse(`${before}${query === undefined ? '' : `?${renamed}`}${after}`);
  const refuse = (problem) => { throw Object.assign(new Error(problem), { problem }); };
  SSL_FILES.filter((name) => config[`_${name}`]).forEach((name) => {
    try { fs.readFileSync(config[`_${name}`]); } catch (_) { refuse(`names a certificate file that cannot be read (${name})`); }
  });
  if (config.uselibpqcompat === 'true' && config._sslmode === 'verify-ca' && !config._sslrootcert) refuse('sslmode=verify-ca needs sslrootcert');
  return config;
}

const PARSERS = {
  string: (def, raw) => ok(raw),
  url: (def, raw) => {
    let u;
    try { u = new URL(String(raw).trim()); } catch (_) { return bad('not a URL'); }
    if (!def.service) return ok(raw);
    if (!/^https?:$/.test(u.protocol)) return bad('must start with http:// or https://');
    if (u.username || u.password || u.search || u.hash) return bad('must be an address only: no user, password, ? or #');
    if (def.adds && u.pathname.replace(/(?<!\/)\/+$/, '').endsWith(`/${def.adds}`)) return bad(`leave /${def.adds} off: koott-b adds it`);
    return ok(raw);
  },
  list: (def, raw) => ok(String(raw).split(',').map((v) => v.trim()).filter(Boolean)),
  int: (def, raw) => parseNumber(def, raw, true),
  number: (def, raw) => parseNumber(def, raw, false),
  port: (def, raw) => {
    const r = parseNumber({ min: 1, max: 65535 }, raw, true);
    return r.ok ? r : bad('not a port number');
  },
  flag: (def, raw) => {
    const word = String(raw).trim().toLowerCase();
    return Object.hasOwn(FLAG_WORDS, word) ? ok(FLAG_WORDS[word]) : bad('not on or off');
  },
  enum: (def, raw) => {
    const word = def.exact ? String(raw) : String(raw).trim().toLowerCase();
    return def.values.includes(word) ? ok(word) : bad(`not one of ${def.values.join(', ')}`);
  },
  json: (def, raw) => {
    try { JSON.parse(raw); } catch (_) { return bad('not valid JSON'); }
    const problem = def.check && def.check(raw);
    return problem ? bad(problem) : ok(raw);
  },
  postgres: (def, raw) => {
    try {
      const u = new URL(String(raw).trim());
      if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return bad('not a postgres:// URL');
      // An unencoded / ? or # in a password ends the host early: what follows (the rest of the
      // password, an @ and the real host) is then read as the database name.
      if (u.hash || u.pathname.slice(1).includes('/') || /@/.test(u.pathname + u.search)) return bad('percent-encode / ? # @ in the user and password');
      const { host, user } = parsePostgres(raw);
      if (!host || !user) return bad('must name a host and a user (pg would take them from PGHOST and PGUSER)');
      return ok(String(raw).trim()); // pg reads a URL with a space before it as something else
    } catch (err) { return bad(err.problem || 'not a postgres:// URL'); }
  },
  };

const isUnset = (raw) => raw === undefined || raw === null || String(raw).trim() === '';
const copyDefault = (v) => (Array.isArray(v) ? [...v] : v);

function parse(def, raw) {
  if (isUnset(raw)) return { ok: true, value: copyDefault(def.default), unset: true };
  return PARSERS[def.type](def, raw);
}

/** What is wrong with a Postgres URL about to be given to pg as it is, or null. */
function postgresProblem(raw) {
  if (String(raw) !== String(raw).trim()) return 'has a space at its start or end';
  const r = PARSERS.postgres(null, raw);
  return r.ok ? null : r.problem;
}

/** The value of one setting now: parsed, or its default when unset or of the wrong type. */
function read(name, source = process.env) {
  const def = BY_NAME.get(name);
  const r = parse(def, source[name]);
  return r.ok ? r.value : copyDefault(def.default);
}

// ── Where the database, files and sign-in are (story 1.4) ─────────────────────────
/**
 * { database, files, auth }, each { own, url, key }. A part with no address of its own uses
 * the Supabase project (own: false), as before story 1.4: the service-role key for the database
 * and files, the anon key for sign-in. An address of its own comes with its own key only
 * (undefined when missing), never the Supabase one; its url has no slash at the end.
 */
function serviceAddresses(source = process.env) {
  const url = read('NEXT_PUBLIC_SUPABASE_URL', source) || read('SUPABASE_URL', source);
  const service = read('SUPABASE_SERVICE_ROLE_KEY', source);
  const anon = read('NEXT_PUBLIC_SUPABASE_ANON_KEY', source) || read('SUPABASE_ANON_KEY', source);
  const part = (name, key) => {
    const names = SERVICE_SETTINGS[name];
    if (isUnset(source[names.url])) return { own: false, url, key };
    const address = read(names.url, source);
    const u = address && new URL(address.trim());
    return {
      own: true,
      url: u ? `${u.origin}${u.pathname.replace(/(?<!\/)\/+$/, '')}` : undefined,
      key: isUnset(source[names.key]) ? undefined : String(source[names.key]).trim(),
    };
  };
  return { database: part('database', service), files: part('files', service), auth: part('auth', anon) };
}

/** An address set without its key. Never a value. */
function missingKeyProblems(source = process.env) {
  return Object.values(SERVICE_SETTINGS)
    .filter(({ url, key }) => !isUnset(source[url]) && isUnset(source[key]))
    .map(({ url, key }) => ({ name: key, problem: `required with ${url}, not set` }));
}

/** Every problem with the parts' own addresses: a wrong address, or a missing key. */
function serviceAddressProblems(source = process.env) {
  const wrong = Object.values(SERVICE_SETTINGS)
    .map(({ url }) => ({ name: url, result: parse(BY_NAME.get(url), source[url]) }))
    .filter(({ result }) => !result.ok)
    .map(({ name, result }) => ({ name, problem: result.problem }));
  return wrong.concat(missingKeyProblems(source));
}

// ── Which data this is (SB-20; story 1.4) ────────────────────────────────────────
/**
 * Every host an address can connect to ([] when it is not a URL). `pg` lets `?host=` in a
 * Postgres URL replace the host before it, so both count.
 */
function hostsOf(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch (_) { return []; }
  let given = [];
  if (/^postgres(ql)?:$/.test(u.protocol)) {
    given = ['host', 'hostaddr'].flatMap((k) => u.searchParams.getAll(k));
    try { given.push(parsePostgres(raw).host); } catch (_) { return []; }
    given = given.filter(Boolean);
  }
  return (u.hostname || !given.length ? [u.hostname, ...given] : given).map((h) => h.toLowerCase());
}

/** A container name: one label, no dot, and not a number (which a resolver reads as an IP). */
const isServiceName = (host) => /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?$/i.test(host) && !/^(\d+|0x[0-9a-f]*)$/i.test(host);

const everyHostIn = (raw, allowed) => {
  const hosts = hostsOf(raw);
  return hosts.length > 0 && hosts.every((h) => allowed.includes(h));
};
/** On this machine? */
const isThisMachine = (raw) => everyHostIn(raw, LOCAL_HOSTS);
/** On this machine, or a container named in LOCAL_SERVICE_HOSTS (for KOOTT_ENV=local). */
const isLocalStack = (raw, source = process.env) => everyHostIn(raw, [
  ...LOCAL_HOSTS, ...(read('LOCAL_SERVICE_HOSTS', source) || []).filter(isServiceName).map((h) => h.toLowerCase()),
]);

/** On hosted Supabase (a project, or its pooler)? */
const isSupabase = (raw) => {
  const hosts = hostsOf(raw);
  return hosts.length > 0 && hosts.every((h) => /\.supabase\.(co|com)$/.test(h));
};

/** The environment KOOTT_ENV names, or null when it is unset or not one of the accepted words. */
const koottEnv = (source = process.env) => read('KOOTT_ENV', source) || null;
/** Surely not production? False as well when nobody says where this is, or KOOTT_ENV holds another word. */
const surelyNotProduction = (source = process.env) => (isUnset(source.KOOTT_ENV) ? ['development', 'test'].includes(source.NODE_ENV) : ['local', 'demo', 'staging'].includes(koottEnv(source)));

/** KOOTT_ENV is unset where it is needed: NODE_ENV is set to anything but development or test. */
function needsKoottEnv(source = process.env) {
  const nodeEnv = String(source.NODE_ENV || '').trim().toLowerCase();
  return isUnset(source.KOOTT_ENV) && nodeEnv !== '' && !['development', 'test'].includes(nodeEnv);
}

/** The production Supabase refs: the built-in list and the PRODUCTION_SUPABASE_REFS setting. */
function productionSupabaseRefs(source = process.env) {
  return [...new Set([...KNOWN_PRODUCTION_SUPABASE_REFS, ...(read('PRODUCTION_SUPABASE_REFS', source) || [])])];
}

/**
 * Text as a resolver would read it: full-width letters folded, spaces, control and invisible
 * characters dropped, %xx decoded (again, until nothing changes), lower case. So a ref is found
 * however it is written.
 */
function plainText(raw) {
  let text = String(raw);
  let before;
  do {
    before = text;
    text = text.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\s]/gu, '')
      .replace(/(%[0-9a-f]{2})+/gi, (m) => Buffer.from(m.replace(/%/g, ''), 'hex').toString('utf8'));
  } while (text !== before);
  return text.toLowerCase();
}

/** The production ref an address names (its host, user or anywhere else in it), or null. */
function productionRefIn(raw, refs = productionSupabaseRefs()) {
  if (isUnset(raw)) return null;
  // The hosts as Node looks them up too: it folds a few letters that plainText() does not.
  const texts = [plainText(raw), ...hostsOf(raw).map((h) => plainText(domainToASCII(h)))];
  return refs.find((ref) => plainText(ref) && texts.some((text) => text.includes(plainText(ref)))) || null;
}

/**
 * The address settings that name a production project. `pg` adds PGOPTIONS to DATABASE_URL, and
 * Supabase's pooler takes a project from there too (reference=<ref>), so it is read with it.
 */
function atProduction(source = process.env) {
  const refs = productionSupabaseRefs(source);
  return DATA_SETTINGS.filter((name) => !isUnset(source[name])
    && (productionRefIn(source[name], refs) || (name === 'DATABASE_URL' && productionRefIn(source.PGOPTIONS, refs))));
}

/** The same for a key: Supabase's own name their project in the middle part, which only decoding shows. */
function productionRefInKey(raw, refs = productionSupabaseRefs()) {
  const [, middle] = /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(String(raw ?? '').trim()) || [];
  return productionRefIn(raw, refs) || (middle ? productionRefIn(Buffer.from(middle, 'base64url').toString('utf8'), refs) : null);
}

/** Problems with where the address settings point, for this KOOTT_ENV and NODE_ENV. Never a value. */
function dataProblems(source = process.env) {
  const nodeEnv = String(source.NODE_ENV || '').trim();
  const environment = koottEnv(source);
  if (environment === 'production') {
    return !['development', 'test'].includes(nodeEnv) ? [] // unset or another word: check() names it
      : [{ name: 'NODE_ENV', problem: 'must be production when KOOTT_ENV is production' }];
  }
  const production = atProduction(source);
  const out = [];
  if (environment && production.length) {
    out.push({ name: 'KOOTT_ENV', problem: `${production.join(', ')} points at a production Supabase project: only KOOTT_ENV=production may` });
  }
  DATA_SETTINGS.forEach((name) => {
    if (isUnset(source[name])) return;
    if (production.includes(name)) {
      if (!environment && nodeEnv !== 'production') out.push({ name, problem: 'points at a production Supabase project; only NODE_ENV=production may' });
    } else if (environment === 'local') {
      if (!isLocalStack(source[name], source)) out.push({ name, problem: `must point at this machine (${LOCAL_HOSTS.join(', ')}) or a container named in LOCAL_SERVICE_HOSTS when KOOTT_ENV is local` });
    } else if (nodeEnv === 'development' && !isThisMachine(source[name])) {
      out.push({ name, problem: `must point at local data in development (${LOCAL_HOSTS.join(', ')})` });
    }
  });
  if (!out.length && needsKoottEnv(source)) {
    out.push({ name: 'KOOTT_ENV', problem: `required unless NODE_ENV is development or test: set ${BY_NAME.get('KOOTT_ENV').values.join(', ')}` });
  }
  return out;
}

// ── No phone code bypass against production (story 10.3, SB-09; AD-18) ───────────
/** The bypass settings that are on (a flag on, or a non-empty list of test numbers). */
function bypassesOn(source = process.env) {
  return PHONE_BYPASS_SETTINGS.filter((name) => {
    const def = BY_NAME.get(name);
    if (isUnset(source[name])) return false;
    return def.type === 'flag' ? read(name, source) === true : true;
  });
}

/**
 * Each bypass setting that is on, when koott-b points at a production project, or KOOTT_ENV is
 * production, or an address is not on this machine and PRODUCTION_SUPABASE_REFS is unset (fail
 * closed: an address nobody listed may be production). NODE_ENV plays no part. Never a value.
 */
function bypassProblems(source = process.env) {
  const on = bypassesOn(source);
  if (!on.length) return [];
  const environment = koottEnv(source);
  if (atProduction(source).length) {
    return on.map((name) => ({ name, problem: 'a phone code bypass must not run against a production Supabase project (PRODUCTION_SUPABASE_REFS)' }));
  }
  if (environment === 'production') {
    return on.map((name) => ({ name, problem: 'a phone code bypass must not run in production: turn it off (KOOTT_ENV is production)' }));
  }
  const isLocal = environment === 'local' ? isLocalStack : isThisMachine;
  const allLocal = DATA_SETTINGS.every((name) => isUnset(source[name]) || isLocal(source[name], source));
  const listed = read('PRODUCTION_SUPABASE_REFS', source) || [];
  if (!allLocal && !listed.length) {
    return on.map((name) => ({ name, problem: 'a phone code bypass on data that is not on this machine needs PRODUCTION_SUPABASE_REFS set, so production can be told from the demo' }));
  }
  return [];
}

/** On the beta the code of the test numbers is one of its own: the default stands in this public repository. Never a value. */
function testCodeProblems(source = process.env) {
  if (koottEnv(source) !== 'staging' || isUnset(source.PHONE_OTP_TEST_NUMBERS)) return [];
  const code = String(source.PHONE_OTP_TEST_CODE ?? '').trim();
  return /^\d{6}$/.test(code) && code !== BY_NAME.get('PHONE_OTP_TEST_CODE').default ? []
    : [{ name: 'PHONE_OTP_TEST_CODE', problem: 'needs six digits of its own in staging, not the ones of this repository' }];
}

/** Without the list the sign-in could not refuse the passwords on it (story 5.10). */
function knownPasswordProblems(source = process.env) {
  if (!['staging', 'production'].includes(koottEnv(source)) || !isUnset(source.KNOWN_PASSWORD_RULES)) return [];
  return [{ name: 'KNOWN_PASSWORD_RULES', problem: 'required when KOOTT_ENV is staging or production, not set' }];
}

/** One exact page: https (http on this machine only), written as a browser writes it, nothing after the path. */
function isExactPage(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { return false; }
  const here = LOCAL_HOSTS.includes(u.hostname) || u.hostname.endsWith('.localhost');
  return u.href === raw && raw === `${u.origin}${u.pathname}` && !raw.includes('*')
    && (u.protocol === 'https:' || (u.protocol === 'http:' && here));
}

/** Signing in at Google directly needs its own client and its return pages (parallel AWS story 4.1). Never a value. */
function googleSignInProblems(source = process.env) {
  if (read('GOOGLE_SIGN_IN', source) !== 'direct') return [];
  const problems = ['GOOGLE_SIGN_IN_CLIENT_ID', 'GOOGLE_SIGN_IN_CLIENT_SECRET', 'GOOGLE_SIGN_IN_RETURN_URLS']
    .filter((name) => isUnset(source[name]))
    .map((name) => ({ name, problem: 'required when GOOGLE_SIGN_IN is direct, not set' }));
  const pages = read('GOOGLE_SIGN_IN_RETURN_URLS', source);
  if (pages && !(pages.length && pages.every(isExactPage))) {
    problems.push({ name: 'GOOGLE_SIGN_IN_RETURN_URLS', problem: 'takes exact pages only: https (http on this machine), no *, nothing after the path' });
  }
  return problems;
}

/** STORAGE_MODE as set. Throws on an unknown word: read as the default, files would go to the wrong place. */
function storageMode(source = process.env) {
  const r = parse(BY_NAME.get('STORAGE_MODE'), source.STORAGE_MODE);
  if (!r.ok) throw new Error(describe([{ name: 'STORAGE_MODE', problem: r.problem }]));
  return r.value;
}

/** What S3 needs, and the stand-in's settings where they do not belong (parallel AWS story 3.1). Never a value. */
function fileStoreProblems(source = process.env) {
  const out = [];
  const add = (name, problem) => out.push({ name, problem });
  const standIn = ['S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  if (['staging', 'production'].includes(koottEnv(source))) {
    standIn.filter((name) => !isUnset(source[name])).forEach((name) => add(name, 'is for the stand-in on a laptop only: on AWS koott-b signs in as its own task'));
  }
  const mode = parse(BY_NAME.get('STORAGE_MODE'), source.STORAGE_MODE);
  if (!mode.ok || mode.value === 'supabase') return out;
  ['S3_REGION', 'S3_PRIVATE_BUCKET', 'S3_PUBLIC_BUCKET', 'MEDIA_URL'].filter((name) => isUnset(source[name]))
    .forEach((name) => add(name, 'required when STORAGE_MODE is both or s3, not set'));
  const bucket = (name) => String(source[name] || '').trim();
  if (bucket('S3_PUBLIC_BUCKET') && bucket('S3_PUBLIC_BUCKET') === bucket('S3_PRIVATE_BUCKET')) add('S3_PUBLIC_BUCKET', 'must not be the private bucket');
  if (!isUnset(source.MEDIA_URL) && !/^\s*https:/i.test(source.MEDIA_URL) && !isThisMachine(source.MEDIA_URL)) add('MEDIA_URL', 'must be an https address');
  if (out.length) return out;
  if (!isUnset(source.S3_ENDPOINT)) {
    if (!isLocalStack(source.S3_ENDPOINT, source)) add('S3_ENDPOINT', `must point at this machine (${LOCAL_HOSTS.join(', ')}) or a container named in LOCAL_SERVICE_HOSTS: it is for a stand-in`);
    standIn.slice(1).filter((name) => isUnset(source[name])).forEach((name) => add(name, 'required with S3_ENDPOINT, not set'));
  } else {
    standIn.slice(1).filter((name) => !isUnset(source[name])).forEach((name) => add(name, 'only with S3_ENDPOINT: without it koott-b signs in as its own task'));
    // Else the library would use the AWS sign-in of whoever works on this laptop, on real buckets.
    if (!['demo', 'staging', 'production'].includes(koottEnv(source))) add('S3_ENDPOINT', 'required on a laptop when STORAGE_MODE is both or s3: real S3 is not used from here');
  }
  return out;
}

/**
 * A type of WhatsApp message on aws needs its number and its template, and the task's own sign-in to
 * AWS: a stored key would be used instead of it (parallel AWS story 7.1). One put on interakt needs
 * its template too. Never a value.
 */
function whatsappProblems(source = process.env) {
  const on = (sender) => SETTINGS.map((s) => s.name)
    .filter((name) => name.startsWith('WHATSAPP_SEND_') && !isUnset(source[name]) && read(name, source) === sender);
  const needs = (setting, name) => ({ name, problem: `required when ${setting} is ${read(setting, source)}, not set` });
  const problems = on('interakt').map((name) => [name, name.replace('WHATSAPP_SEND_', 'INTERAKT_TPL_')])
    .filter(([, template]) => !read(template, source)).map(([name, template]) => needs(name, template));
  // A mistyped name would leave the message with its old sender, and nobody would know.
  Object.keys(source).filter((name) => /^WHATSAPP_(SEND|AWS)_/.test(name) && !isUnset(source[name]) && !BY_NAME.has(name))
    .forEach((name) => problems.push({ name, problem: 'is no setting of koott-b: see .env.example for the names' }));
  const shaped = (name, shape, problem) => { if (!isUnset(source[name]) && !shape.test(String(source[name]).trim())) problems.push({ name, problem }); };
  SETTINGS.filter(({ name }) => name.startsWith('WHATSAPP_AWS_TPL_') && name !== 'WHATSAPP_AWS_TPL_LANG')
    .forEach(({ name }) => shaped(name, /^[a-z0-9_]{1,512}$/, "must be a template's name: small letters, digits and _ only"));
  shaped('WHATSAPP_AWS_TPL_LANG', /^[a-z]{2,3}(_[A-Z]{2})?$/, 'must be a language as WhatsApp writes it, like en or en_US');
  shaped('WHATSAPP_AWS_REGION', /^[a-z]{2}(-[a-z]+)+-\d$/, 'must be an AWS region, like ap-south-1');
  const aws = on('aws');
  if (!aws.length) return problems;
  aws.map((name) => [name, name.replace('WHATSAPP_SEND_', 'WHATSAPP_AWS_TPL_')])
    .filter(([, template]) => isUnset(source[template])).forEach(([name, template]) => problems.push(needs(name, template)));
  const number = read('WHATSAPP_AWS_PHONE_NUMBER_ID', source);
  if (!number) problems.push(needs(aws[0], 'WHATSAPP_AWS_PHONE_NUMBER_ID'));
  else if (!/^(phone-number-id-|arn:[^\s]*:phone-number-id\/)[0-9a-zA-Z]+$/.test(number)) {
    problems.push({ name: 'WHATSAPP_AWS_PHONE_NUMBER_ID', problem: "must be AWS's id of the number (phone-number-id-...), not the number" });
  }
  if (!/^v[2-9]\d\.\d$/.test(read('WHATSAPP_AWS_API_VERSION', source))) {
    problems.push({ name: 'WHATSAPP_AWS_API_VERSION', problem: 'must be v20.0 or later' });
  }
  ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((name) => !isUnset(source[name]))
    .forEach((name) => problems.push({ name, problem: `must not be set when ${aws[0]} is aws: the task's own AWS sign-in is used` }));
  return problems;
}

/**
 * Names where the live site is, or will be. A cookie for one of them reaches the live site's visitors.
 * They are here to be refused and are no default.
 */
const LIVE_SITE_NAMES = Object.freeze(['koott.in', 'www.koott.in', 'mykoott.com', 'www.mykoott.com']);

/**
 * Staging stands beside the live site, under the same koott.in (parallel AWS story 10.2). So its sign-in
 * cookie belongs to its own name only, and has a name of its own: the one that production sets for
 * koott.in reaches every name below it, and of two cookies with one name koott-b reads the first.
 * No email goes out and no conversion is sent. Production's rules are not here. Never a value.
 */
function stagingProblems(source = process.env) {
  if (koottEnv(source) !== 'staging') return [];
  const out = [];
  const add = (name, problem) => out.push({ name, problem });
  const plain = (v) => String(v || '').trim().toLowerCase();
  const [own] = hostsOf(source.FRONTEND_URL);
  if (LIVE_SITE_NAMES.includes(own)) add('FRONTEND_URL', 'is the live site: staging has a name of its own');
  const domain = plain(source.SESSION_COOKIE_DOMAIN).replace(/^\./, '');
  if (domain && (LIVE_SITE_NAMES.includes(domain) || domain !== own)) add('SESSION_COOKIE_DOMAIN', "must be staging's own name, the one of FRONTEND_URL: any other would send its cookie elsewhere, a wider one to the live site");
  if (plain(source.SITE_ADDRESSES).split(',').some((entry) => LIVE_SITE_NAMES.includes(entry.trim().split(/\s+/)[3]))) add('SITE_ADDRESSES', 'has a cookie domain of the live site');
  if (['', 'koott_session'].includes(plain(source.SESSION_COOKIE_NAME))) add('SESSION_COOKIE_NAME', "must be set in staging, and not koott_session: production's cookie reaches staging too");
  if (read('EMAILS_OFF', source) !== true) add('EMAILS_OFF', 'must be on in staging');
  // Only the listed numbers of scripts/beta/settings.js take a fixed code. What bypassProblems says is not said twice.
  if (read('PHONE_OTP_ANY_NUMBER', source) === true && !bypassProblems(source).length) add('PHONE_OTP_ANY_NUMBER', 'must be off in staging: only the listed test numbers take the code');
  if (read('META_CAPI_ENABLED', source)) add('META_CAPI_ENABLED', 'must be off in staging');
  return out;
}

/** The addresses of SITE_ADDRESSES and what goes with them (parallel AWS story 8.1). */
const siteProblems = (source) => require('../utils/sites').siteProblems(source);

/** Every missing or invalid setting, and everything the guards refuse. */
function check(source = process.env) {
  const problems = [];
  const allOwn = Object.values(serviceAddresses(source)).every((part) => part.own);
  SETTINGS.forEach((def) => {
    const raw = source[def.name];
    if (isUnset(raw)) {
      if (def.name === 'ALLOWED_ORIGINS' && !isUnset(source.SITE_ADDRESSES)) return; // the list says it
      if (def.required && !(allOwn && SUPABASE_REQUIRED.includes(def.name))) problems.push({ name: def.name, problem: 'required, not set' });
      return;
    }
    const r = PARSERS[def.type](def, raw);
    if (!r.ok) problems.push({ name: def.name, problem: r.problem });
  });
  if (!(read('LOCAL_SERVICE_HOSTS', source) || []).every(isServiceName)) {
    problems.push({ name: 'LOCAL_SERVICE_HOSTS', problem: 'takes container names only: one word each, no dots, no IP addresses' });
  }
  if (!isUnset(source.SHARE_TASKS_SINCE) && !require('../utils/istDate').isYmd(String(source.SHARE_TASKS_SINCE).trim())) {
    problems.push({ name: 'SHARE_TASKS_SINCE', problem: 'must be a day, as 2027-01-31' });
  }
  return problems.concat(missingKeyProblems(source), knownPasswordProblems(source), googleSignInProblems(source), whatsappProblems(source), fileStoreProblems(source), dataProblems(source), bypassProblems(source), testCodeProblems(source), stagingProblems(source), siteProblems(source));
}

/** One line naming every problem (names and reasons only, never a value). */
function describe(problems) {
  return `koott-b cannot start; fix these settings: ${problems.map((p) => `${p.name} (${p.problem})`).join('; ')}`;
}

// ── .env.example ─────────────────────────────────────────────────────────────────
function templateValue(def) {
  if (def.secret || def.required || def.default === undefined || def.default === null) return '';
  if (def.type === 'flag') return def.default ? 'on' : 'off';
  if (Array.isArray(def.default)) return def.default.join(',');
  return String(def.default);
}

function template() {
  const listed = SETTINGS.filter((d) => d.template !== false);
  const lines = [
    '# koott-b settings. Generated from config/env.js by `npm run env:example`: edit that file, not this one.',
    '# Copy to .env and fill in. Required settings come first; koott-b will not start without them.',
    '# Secrets are left empty here. Flags take on or off. An empty value means unset (the default applies).',
    '',
  ];
  const block = (def) => {
    const what = def.required ? 'required' : def.default === undefined || def.default === null ? 'optional' : `default ${templateValue(def) || '(empty)'}`;
    lines.push(`# ${def.doc}. [${def.type}, ${what}${def.secret ? ', secret' : ''}]`);
    lines.push(`${def.name}=${templateValue(def)}`);
  };
  lines.push('# ── Required ──');
  listed.filter((d) => d.required).forEach(block);
  let group = null;
  listed.filter((d) => !d.required).forEach((def) => {
    if (def.group !== group) {
      group = def.group;
      lines.push('', `# ── ${group} ──`);
    }
    block(def);
  });
  return `${lines.join('\n')}\n`;
}

// ── The export ───────────────────────────────────────────────────────────────────
const api = {
  SETTINGS,
  ENVIRONMENTS: BOTH,
  WHO,
  LOCAL_HOSTS,
  KNOWN_PRODUCTION_SUPABASE_REFS,
  PHONE_BYPASS_SETTINGS,
  DATA_SETTINGS,
  serviceAddresses,
  serviceAddressProblems,
  storageMode,
  fileStoreProblems,
  hostsOf,
  isLocalStack,
  isThisMachine,
  isSupabase,
  postgresProblem,
  koottEnv,
  surelyNotProduction,
  needsKoottEnv,
  productionSupabaseRefs,
  productionRefIn,
  productionRefInKey,
  atProduction,
  bypassesOn,
  check,
  dataProblems,
  bypassProblems,
  stagingProblems,
  LIVE_SITE_NAMES,
  describe,
  template,
  read,
};

const target = {};
SETTINGS.forEach((def) => {
  Object.defineProperty(target, def.name, { enumerable: true, get: () => read(def.name) });
});
Object.entries(api).forEach(([k, v]) => Object.defineProperty(target, k, { enumerable: false, value: v }));

module.exports = new Proxy(target, {
  get(t, prop) {
    if (typeof prop === 'string' && !(prop in t) && /^[A-Z][A-Z0-9_]*$/.test(prop)) {
      throw new Error(`config/env: no setting named ${prop} (declare it in SETTINGS)`);
    }
    return Reflect.get(t, prop);
  },
  set() { throw new Error('config/env: settings are read-only; set process.env in tests'); },
});
