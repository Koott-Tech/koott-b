/**
 * What run.js was asked to do, and whether it may (parallel AWS story 3.2). Names settings, never a value.
 */
const env = require('../../config/env');
const migrate = require('../migrate');
const { PUBLIC_BUCKETS, OLD_SYSTEM_BUCKETS } = require('../../utils/storage');
const { IN_S3 } = require('./papers');

const STORES = Object.freeze(['s3', 'supabase']);
const EXIT = Object.freeze({ clean: 0, different: 1, notCompared: 2, refused: 3, stopped: 4 });

const USAGE = `Usage: node scripts/file-copy/run.js copy | check --from supabase --to s3   (or --from s3 --to supabase)
  copy    copies what the other side lacks or has otherwise, then checks everything
  check   only compares: writes in no store
  --expect <folder>=<n>[,...]    how many files the --from side has in a folder, or total=<n>. An empty folder needs its 0
  --reports <folder>             where the report with the files' names goes (needed when KOOTT_ENV is staging or production),
                                 or s3:file-copy-reports/<name>: in S3's private bucket, the same name for every run
  --allow-production             KOOTT_ENV is production; the user's own act (AD-22)
  --read-production-files <ref>  the approval to read production's files, with the project it is for
Exit: 0 clean, 1 differences, 2 could not compare, 3 refused to start, 4 stopped: run it again`;

const VALUES = ['--from', '--to', '--expect', '--reports', '--read-production-files'];

/** { action, from, to, expected: Map, reports, allowProduction, readProduction, problems } */
function parseArgs(argv) {
  const args = { action: argv[0], expected: new Map(), allowProduction: false, problems: [] };
  const rest = argv.slice(1).flatMap((a) => (/^--[a-z-]+=/.test(a) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a]));
  const given = {};
  if (!['copy', 'check'].includes(args.action)) args.problems.push('say copy or check');
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--allow-production') args.allowProduction = true;
    else if (VALUES.includes(rest[i])) {
      const name = rest[i];
      i += 1;
      const value = rest[i];
      if (!value || value.startsWith('--')) args.problems.push(`${name} needs a value`);
      else if (name === '--expect') {
        value.split(',').forEach((one) => {
          const [, folder, n] = /^([\w-]+)=(\d+)$/.exec(one) || [];
          if (folder !== 'total' && !OLD_SYSTEM_BUCKETS.includes(folder)) args.problems.push('--expect takes <folder>=<number>, with one of the seven folders or total');
          else args.expected.set(folder, Number(n));
        });
      } else if (given[name] !== undefined) args.problems.push(`${name} is there twice`);
      else given[name] = value;
    } else args.problems.push('there is an argument this command does not know');
  }
  Object.assign(args, { from: given['--from'], to: given['--to'], reports: given['--reports'], readProduction: given['--read-production-files'] });
  if (/^s3:/i.test(args.reports || '') && !IN_S3.test(args.reports)) args.problems.push('--reports in S3 is s3:file-copy-reports/<name>, with letters, digits, - and _ in the name');
  if (!STORES.includes(args.from) || !STORES.includes(args.to) || args.from === args.to) args.problems.push('name the direction: --from supabase --to s3, or --from s3 --to supabase');
  return args;
}

/** The role a Supabase key says it has; null when the key does not say. */
function roleOfKey(key) {
  if (/^sb_publishable_/.test(key || '')) return 'anon';
  try { return JSON.parse(Buffer.from(String(key).split('.')[1], 'base64url').toString()).role || null; } catch (_) { return null; }
}

/** The production project the file address names, or its host when only KOOTT_ENV says production; else null. */
function productionFiles(source = process.env) {
  const { url } = env.serviceAddresses(source).files;
  return env.productionRefIn(url, env.productionSupabaseRefs(source)) || (env.koottEnv(source) === 'production' ? env.hostsOf(url)[0] || 'unknown' : null);
}

/** Why this run may not begin, or []. */
function refusals(args, source = process.env) {
  if (!source.DATABASE_URL) return ['DATABASE_URL is not set: the lock, the stage of the switch and the rows that point to files are there.'];
  const out = migrate.refusals({ connectionString: source.DATABASE_URL, allowProduction: args.allowProduction, source });
  if (env.storageMode(source) !== 'both') out.push('STORAGE_MODE must be both for this command, whatever koott-b itself runs with: it needs both file stores.');
  const problems = [...env.serviceAddressProblems(source), ...env.fileStoreProblems(source), ...env.dataProblems(source)];
  if (problems.length) out.push(env.describe(problems));
  const { files } = env.serviceAddresses(source);
  if (!files.url || !files.key) out.push('There is no address or key for Supabase’s files (STORAGE_URL and STORAGE_KEY, or the SUPABASE_ ones).');
  if (!['service_role', null].includes(roleOfKey(files.key))) out.push('The key for Supabase’s files is not a service-role key: it may not see every file, and would not say so.');
  const production = productionFiles(source);
  if (production && args.to === 'supabase' && args.action === 'copy') out.push('Production’s Supabase is never written to by this command.');
  if (production && args.readProduction !== production) {
    out.push('The files are production’s. Reading them needs the user’s own approval for that project: --read-production-files <the project’s ref>.');
  }
  if (['staging', 'production'].includes(env.koottEnv(source)) && !args.reports) out.push('--reports is needed here: a folder outside the app that outlasts this task, or s3:file-copy-reports/<name>.');
  return out;
}

const bucketOf = (folder) => (PUBLIC_BUCKETS.includes(folder) ? 'public' : 'private');

module.exports = { parseArgs, refusals, productionFiles, roleOfKey, bucketOf, STORES, EXIT, USAGE };
