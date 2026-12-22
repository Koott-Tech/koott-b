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
 * or any address setting (wix-backup/load.js's check, then config/env.js's wider one), or
 * KOOTT_ENV=production, whatever the address (story 1.4).
 */
function productionRefusal(argv = process.argv, env = process.env) {
  const ref = productionRefIn(argv, env);
  if (ref) return `"${ref}" is a production Supabase project. Production is never a target.`;
  const environment = settings.koottEnv(env);
  if (environment === 'production') return 'KOOTT_ENV is production. Production is never a target.';
  if (!environment && String(env.KOOTT_ENV || '').trim()) return 'KOOTT_ENV is not local, demo, staging or production.';
  const refs = settings.productionSupabaseRefs(env);
  const named = [...settings.atProduction(env), ...(argv.some((a) => settings.productionRefIn(a, refs)) ? ['an argument'] : [])];
  return named.length ? `${named.join(', ')} names a production Supabase project. Production is never a target.` : null;
}

module.exports = { DEFAULT_JSON, validateFooter, loadFooter, countLinks, productionRefusal };
