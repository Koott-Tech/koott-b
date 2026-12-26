/**
 * Where scripts/copy-trial/old-side.js may go, decided from the address alone, before anything connects (story 10.1).
 * Everything here refuses on its own, so one mistake in it, or one setting too few, does not open the way to the live
 * database. What the database itself says comes after it (look.js).
 *
 *   where({ env, address })   → { refusal } or { url, place }. A refusal never holds a part of the address
 *
 *   1  KOOTT_ENV is demo, for a hosted project, or local, for the proof on this machine. Nothing else, and no word
 *      changes it: production has no way in here
 *   2  the address holds no known production project, however it is written, and not the project of Koott's demo
 *   3  it is Supabase's own server name, direct or the session pooler, and names one project. So an address that does
 *      not show what it leads to (another name, a number, a tunnel) is refused as well
 *   4  the rules of the copy's own commands (database-copy/sides.js): port 6543, unreadable addresses, other settings
 *      of this window that name production
 *
 * To Supabase it always connects encrypted, and only to a server with the certificate of certs/supabase-root-2021.crt.
 */
const path = require('path');
const settings = require('../../config/env');
const { problems } = require('../database-copy/sides');
const { DEMO } = require('../wix-backup/load');

const SETTING = 'TRIAL_DATABASE_URL';
const CERTIFICATE = path.join(__dirname, '..', '..', 'certs', 'supabase-root-2021.crt');
/** Set to 0, it switches the look at every certificate off. Refused here. */
const UNCHECKED = 'NODE_TLS_REJECT_UNAUTHORIZED';
const PROJECT = '[a-z0-9]{20}';
const DIRECT = new RegExp(`^db\\.(${PROJECT})\\.supabase\\.co$`);
const POOLER = /^[a-z0-9-]+\.pooler\.supabase\.com$/;
const POOLER_LOGIN = new RegExp(`^postgres\\.(${PROJECT})$`);
/** What Supabase's window writes where the password goes. */
const NO_PASSWORD = /\[YOUR-PASSWORD\]/i;

const FORMS = 'Take it from the project\'s "Connect": the session pooler, postgresql://postgres.<project>:…@….pooler.supabase.com:5432/postgres';

function where({ env, address }) {
  const no = (refusal) => ({ refusal });
  const environment = settings.koottEnv(env);
  if (!['demo', 'local'].includes(environment)) return no('KOOTT_ENV has to be demo. This is only for the made-up project of the copy trial, never for production or the beta');
  if (settings.productionRefIn(address, settings.productionSupabaseRefs(env))) return no('this is the address of a PRODUCTION project. Nothing was connected, and no word lets this command go there');
  if (settings.productionRefIn(address, [DEMO.ref])) return no('this is the project of Koott\'s demo. The trial needs an empty project of its own');
  if (String(env[UNCHECKED] || '').trim() === '0') return no(`${UNCHECKED} is 0 in this window, and then nobody checks which server answers. Take it away: unset ${UNCHECKED}`);
  if (String(env.PGOPTIONS || '').trim()) return no('PGOPTIONS is set in this window, and it can lead to another project. Take it away: unset PGOPTIONS');

  let u;
  try { u = new URL(String(address).trim()); } catch { return no(`the address cannot be read. ${FORMS}. A password with other signs than letters and digits has to be typed when it is asked for, not inside the address`); }
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) return no(`this is not the address of a database. ${FORMS}`);
  let user; let password;
  try { [user, password] = [decodeURIComponent(u.username), decodeURIComponent(u.password)]; } catch { return no('the login in the address cannot be read'); }
  const other = [...u.searchParams.keys()].find((k) => !['sslmode', 'sslrootcert', 'uselibpqcompat'].includes(k));
  if (other || u.hash) return no('behind the name of the database stands something this command does not know. Leave out everything from the ? on');
  if (!password) return no('there is no password in the address');

  let place;
  if (environment === 'local') {
    if (!settings.isThisMachine(address)) return no('KOOTT_ENV is local, and this is not this machine. For the trial project: KOOTT_ENV=demo');
    u.search = '';
    place = { name: 'a database on this machine', direct: null };
  } else {
    const project = DIRECT.exec(u.hostname)?.[1] || (POOLER.test(u.hostname) && POOLER_LOGIN.exec(user)?.[1]);
    if (!project) return no(`this is not the address of a Supabase project. ${FORMS}`);
    if (DIRECT.test(u.hostname) && user !== 'postgres') return no('the login has to be postgres');
    if (u.pathname !== '/postgres') return no('the database has to be postgres, the one that Supabase makes');
    u.search = new URLSearchParams({ sslmode: 'verify-full', sslrootcert: CERTIFICATE }).toString();
    place = { name: `the Supabase project that ends in …${project.slice(-4)}, ${DIRECT.test(u.hostname) ? 'by its direct address' : 'through its pooler'}`, direct: `db.${project}.supabase.co` };
  }
  const url = u.toString();
  const wrong = problems({ env: { ...env, OLD_DATABASE_URL: url }, allowProduction: false, needs: ['OLD_DATABASE_URL'] });
  if (wrong.length) return no(wrong.map((w) => w.replace(/\bOLD_DATABASE_URL/g, SETTING)).join('; '));
  return { url, place };
}

/**
 * The address from the environment, or typed without being shown. Where Supabase's window left [YOUR-PASSWORD], the
 * password is asked for alone, and may hold any sign.
 */
async function theAddress({ env, ask }) {
  let address = String(env[SETTING] || '').trim() || String(await ask('The address of the trial project (it is not shown): ')).trim();
  if (NO_PASSWORD.test(address)) {
    const password = await ask('Its password (it is not shown): ');
    address = address.replace(NO_PASSWORD, () => encodeURIComponent(password));
  }
  return address;
}

module.exports = { where, theAddress, SETTING, CERTIFICATE };
