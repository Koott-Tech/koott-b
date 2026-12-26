/**
 * Where a load of story 8.3 may write (criterion 4), for import-files.js and new-load.js. Nothing is
 * guessed: `--target` names the environment, KOOTT_ENV has to say the same, and every address has to fit.
 *
 *   local        everything on this machine (or in a container named in LOCAL_SERVICE_HOSTS)
 *   staging      the AWS staging copy
 *   production   the NEW production only, and with the approval word: --approve LOAD-NEW-PRODUCTION
 *
 * A production Supabase project is refused in every form: as an argument, in any setting that is
 * read, and as the user of a database address. The old koott-demo project keeps load.js.
 *
 * One exception (story 2.3): on the new production a one-off task gets every stored setting, also the
 * addresses of the old system. Those that the command never writes to, and no others, may name it:
 * besideTheOld(). A setting nobody listed there is refused, as before.
 */
const settings = require('../../config/env');
const { OLD_SYSTEM_BUCKETS } = require('../../utils/storage');

const TARGETS = Object.freeze(['local', 'staging', 'production']);
const APPROVAL = 'LOAD-NEW-PRODUCTION';

const valueOf = (argv, name) => { const i = argv.indexOf(name); return i > -1 ? String(argv[i + 1] ?? '') : null; };

/** Read by the database copy and the return feed (scripts/database-copy) and by nothing that a load calls. */
const OF_THE_COPY = Object.freeze(['OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'SENDER_LOGIN_URL']);
/** The client that checks a sign-in (config/supabase.js). Nobody signs in during a load. */
const OF_SIGN_IN = Object.freeze(['AUTH_URL', 'AUTH_KEY']);
/** The old file store, and the old project as a whole: files, and the database too without DATABASE_API_URL. */
const OLD_FILES = Object.freeze(['STORAGE_URL', 'STORAGE_KEY']);
const OLD_PROJECT = Object.freeze(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']);

/**
 * Which settings may name the old system for a load that puts files into `folders` ([]: into none), and why
 * the others may not: { may: [names], why }. With STORAGE_MODE=both only the old system's own folders go to
 * the old store as well (utils/filesInBoth.js); every other one is written, and looked for, in S3 alone.
 */
function besideTheOld(env, folders) {
  const mode = settings.read('STORAGE_MODE', env); // a word nobody knows reads as supabase
  const twice = mode === 'both' ? folders.filter((f) => OLD_SYSTEM_BUCKETS.includes(f)) : [];
  const may = [...OF_THE_COPY, ...OF_SIGN_IN];
  if (mode === 'supabase') return { may, why: 'STORAGE_MODE is supabase or not set, so that project is the file store of this command. On the new system it is both or s3.' };
  if (twice.length) return { may, why: `With STORAGE_MODE=both the folder ${twice.join(', ')} is written into the old store too. Run this command with STORAGE_MODE=s3.` };
  if (!String(env.DATABASE_API_URL || '').trim()) return { may: [...may, ...OLD_FILES], why: 'DATABASE_API_URL is not set, so that project is the database of koott-b too.' };
  return { may: [...may, ...OLD_FILES, ...OLD_PROJECT], why: '' };
}

/**
 * { ok: true, target } or { ok: false, reason }. Pure. `needs`: settings that must be there. `beside`: the
 * command's own besideTheOld(); without it no setting may name the old system.
 */
function targetOf(argv, env, needs = [], beside = { may: [], why: '' }) {
  const no = (reason) => ({ ok: false, reason });
  const refs = settings.productionSupabaseRefs(env);
  const environment = settings.koottEnv(env);
  // Only the new production stands beside the live project; staging and a laptop have nothing to do with it.
  const live = environment === 'production' ? beside.may : [];
  // Every value a client could be made from.
  const seen = [...argv.map((v) => ['An argument', v]), ...Object.entries(env).filter(([k]) => k !== 'PRODUCTION_SUPABASE_REFS' && !live.includes(k) && /URL|REF|HOST|USER|KEY|SUPABASE|^PG/.test(k))].filter(([, v]) => v).map(([k, v]) => [k, String(v)]);
  const named = seen.map(([k, v]) => [k, settings.productionRefInKey(v, refs)]).filter(([, ref]) => ref);
  const hint = (names) => (beside.why && names.some((k) => [...OLD_FILES, ...OLD_PROJECT].includes(k)) ? ` ${beside.why}` : '');
  if (named.length) {
    const names = [...new Set(named.map(([k]) => k))];
    return no(`${names.join(', ')} names "${named[0][1]}", which is a production Supabase project. It is never a target.${environment === 'production' ? hint(names) : ''}`);
  }

  const target = valueOf(argv, '--target');
  if (!target) return no(`Name the target: --target ${TARGETS.join(' | ')}.`);
  if (!TARGETS.includes(target)) return no(`Unknown --target "${target}". Use ${TARGETS.join(', ')}.`);
  if (environment !== target) return no(`--target is ${target}, but KOOTT_ENV is ${environment || 'not set'}.`);
  const missing = needs.filter((name) => !String(env[name] || '').trim());
  if (missing.length) return no(`${missing.join(', ')} is not set.`);
  const set = settings.DATA_SETTINGS.filter((name) => String(env[name] || '').trim());
  const here = set.filter((name) => settings.isLocalStack(env[name], env));
  if (target === 'local' && here.length < set.length) return no(`--target is local, but ${set.filter((n) => !here.includes(n)).join(', ')} is not on this machine.`);
  if (target !== 'local' && here.length) return no(`--target is ${target}, but ${here.join(', ')} is on this machine.`);
  const supabase = target === 'local' ? [] : set.filter((name) => settings.isSupabase(env[name]) && !live.includes(name));
  if (supabase.length) return no(`--target is ${target}, but ${supabase.join(', ')} is a Supabase project.${hint(supabase)}`);
  if (target === 'production' && valueOf(argv, '--approve') !== APPROVAL) return no(`The new production needs --approve ${APPROVAL}.`);
  return { ok: true, target };
}

module.exports = { targetOf, besideTheOld, valueOf, TARGETS, APPROVAL };
