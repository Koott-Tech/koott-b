/** Default footer JSON + validation + production guard for seedFooterConfig.js. Pure. */
const fs = require('fs');
const path = require('path');
const { productionRefIn } = require('../wix-backup/load');
const settings = require('../../config/env');

const DEFAULT_JSON = path.join(__dirname, '..', '..', 'data', 'site-footer-default.json');

function validateFooter(f) {
  if (!f || typeof f !== 'object') throw new Error('footer must be an object');
  for (const k of ['columns', 'lowerColumns']) {
    if (f[k] === undefined && k === 'lowerColumns') continue;
    if (!Array.isArray(f[k])) throw new Error(`footer.${k} must be an array`);
    f[k].forEach((c, i) => {
      if (!c || !Array.isArray(c.links)) throw new Error(`footer.${k}[${i}].links must be an array`);
      c.links.forEach((l, j) => {
        if (!l || typeof l.label !== 'string' || typeof l.href !== 'string') {
          throw new Error(`footer.${k}[${i}].links[${j}] needs string label and href`);
        }
      });
    });
  }
  if (!f.columns.length) throw new Error('footer.columns is empty');
  return f;
}

function loadFooter(file = DEFAULT_JSON) {
  return validateFooter(JSON.parse(fs.readFileSync(file, 'utf8')));
}

const countLinks = (f) => [...(f.columns || []), ...(f.lowerColumns || [])].reduce((a, c) => a + c.links.length, 0);

/**
 * Refusal reason if this run points at production, else null: a production ref in the arguments
 * or any address setting (wix-backup/load.js's check, then config/env.js's wider one),
 * KOOTT_ENV=production whatever the address, or settings that do not say what the target is, as
 * scripts/migrate.js refuses them (story 1.4).
 */
function productionRefusal(argv = process.argv, env = process.env) {
  const ref = productionRefIn(argv, env);
  if (ref) return `"${ref}" is a production Supabase project. Production is never a target.`;
  const environment = settings.koottEnv(env);
  if (environment === 'production') return 'KOOTT_ENV is production. Production is never a target.';
  if (!environment && String(env.KOOTT_ENV || '').trim()) return 'KOOTT_ENV is not local, demo, staging or production.';
  const refs = settings.productionSupabaseRefs(env);
  const named = [...settings.atProduction(env), ...(argv.some((a) => settings.productionRefIn(a, refs)) ? ['an argument'] : [])];
  if (named.length) return `${named.join(', ')} names a production Supabase project. Production is never a target.`;
  if (settings.needsKoottEnv(env)) return 'KOOTT_ENV is not set, and NODE_ENV is not development or test.';
  const set = settings.DATA_SETTINGS.filter((name) => String(env[name] || '').trim());
  if (environment === 'local') {
    const away = set.filter((name) => !settings.isLocalStack(env[name], env));
    return away.length ? `KOOTT_ENV is local, but ${away.join(', ')} is not on this machine or a container named in LOCAL_SERVICE_HOSTS.` : null;
  }
  const unknown = environment ? [] : set.filter((name) => !settings.isThisMachine(env[name]) && !settings.isSupabase(env[name]));
  return unknown.length ? `${unknown.join(', ')} is remote and nothing says what it is. Set KOOTT_ENV.` : null;
}

/** For the top of a seed script, after dotenv and before any client: stops it on production. */
function stopOnProduction(argv = process.argv, env = process.env) {
  const refusal = productionRefusal(argv, env);
  if (!refusal) return;
  process.stderr.write(`Refusing to run: ${refusal} Nothing done.\n`);
  process.exit(1);
}

/**
 * The second look, before the first write: what the database itself says it is and who is in it
 * (utils/databaseMark.js). The settings above only say what somebody typed.
 */
async function stopByMark(supabaseAdmin, env = process.env) {
  const { throughApi, whyNot } = require('../../utils/databaseMark');
  const refusal = await whyNot(throughApi(supabaseAdmin), env).catch((err) => `${err.message}, so it may be production.`);
  if (!refusal) return;
  process.stderr.write(`Refusing to run: ${refusal} Nothing done.\n`);
  process.exit(1);
}

module.exports = { DEFAULT_JSON, validateFooter, loadFooter, countLinks, productionRefusal, stopOnProduction, stopByMark };
