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
 */
const settings = require('../../config/env');

const TARGETS = Object.freeze(['local', 'staging', 'production']);
const APPROVAL = 'LOAD-NEW-PRODUCTION';

const valueOf = (argv, name) => { const i = argv.indexOf(name); return i > -1 ? String(argv[i + 1] ?? '') : null; };

/** { ok: true, target } or { ok: false, reason }. Pure. `needs`: settings that must be there. */
function targetOf(argv, env, needs = []) {
  const no = (reason) => ({ ok: false, reason });
  const refs = settings.productionSupabaseRefs(env);
  // Every value a client could be made from. A Supabase key names its project in the middle part.
  const seen = [...argv, ...Object.entries(env).filter(([k]) => k !== 'PRODUCTION_SUPABASE_REFS' && /URL|REF|HOST|USER|KEY|SUPABASE|^PG/.test(k)).map(([, v]) => v)].filter(Boolean).map(String);
  const inKeys = seen.flatMap((v) => (/^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(v) || []).slice(1)).map((m) => Buffer.from(m, 'base64url').toString('utf8'));
  const ref = [...seen, ...inKeys].map((v) => settings.productionRefIn(v, refs)).find(Boolean);
  if (ref) return no(`"${ref}" is a production Supabase project. It is never a target.`);

  const target = valueOf(argv, '--target');
  if (!target) return no(`Name the target: --target ${TARGETS.join(' | ')}.`);
  if (!TARGETS.includes(target)) return no(`Unknown --target "${target}". Use ${TARGETS.join(', ')}.`);
  const environment = settings.koottEnv(env);
  if (environment !== target) return no(`--target is ${target}, but KOOTT_ENV is ${environment || 'not set'}.`);
  const missing = needs.filter((name) => !String(env[name] || '').trim());
  if (missing.length) return no(`${missing.join(', ')} is not set.`);
  const set = settings.DATA_SETTINGS.filter((name) => String(env[name] || '').trim());
  const here = set.filter((name) => settings.isLocalStack(env[name], env));
  if (target === 'local' && here.length < set.length) return no(`--target is local, but ${set.filter((n) => !here.includes(n)).join(', ')} is not on this machine.`);
  if (target !== 'local' && here.length) return no(`--target is ${target}, but ${here.join(', ')} is on this machine.`);
  const supabase = target === 'local' ? [] : set.filter((name) => settings.isSupabase(env[name]));
  if (supabase.length) return no(`--target is ${target}, but ${supabase.join(', ')} is a Supabase project.`);
  if (target === 'production' && valueOf(argv, '--approve') !== APPROVAL) return no(`The new production needs --approve ${APPROVAL}.`);
  return { ok: true, target };
}

module.exports = { targetOf, valueOf, TARGETS, APPROVAL };
