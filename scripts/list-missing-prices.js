#!/usr/bin/env node
/**
 * Every therapist, package, plan or assessment a client can choose but cannot buy, because
 * checkout has no price for it (story 8.2, criterion 5; parallel AWS).
 *
 *   node scripts/list-missing-prices.js            the list, to read
 *   node scripts/list-missing-prices.js --json     the same as JSON
 *
 * It reads the database koott-b itself would use with these settings (.env, or the settings given
 * on the command line; DATABASE_API_URL, else SUPABASE_URL) and names its host. As everywhere,
 * a production project is read only with KOOTT_ENV=production.
 *
 * Reading is all it can do: every request but a table read (GET) is refused before it is sent.
 * It never asks for a client's data, or for a therapist's email or phone number.
 *
 * The rule is checkout's own, not a copy: utils/orderPrice.js (orderPrice, assessmentAmount),
 * planService.planOrderPrice and bookableTherapist.isBookable, as POST /api/payment/create-order
 * uses them. What it looks at:
 *
 *   session     one session with a therapist who takes bookings (not a psychiatrist):
 *               psychologists.individual_session_price
 *   psychiatry  a psychiatrist's 15 and 30-minute consultation. Checkout sells each from its
 *               packages row only, so one with no active row is listed too, even when
 *               psychiatrist_15min_price is filled in: saving their pricing makes the rows
 *   package     every active package of a therapist who takes bookings (couple ones included)
 *   plan        every plan on sale that is bought on Pricing (missing its price, sessions or validity)
 *   assessment  every published assessment. One with no price is sold at the default (₹5,000),
 *               so it is not on the list; how many there are is printed
 *
 * Exit code: 0 nothing is missing; 1 the list is not empty; 2 it could not run or read everything
 * (never a short list).
 */
const path = require('path');

const PAGE = 1000;

/** fetch that lets table reads through and nothing else. */
function readOnly(send) {
  return async (input, init = {}) => {
    const method = String(init.method || input?.method || 'GET').toUpperCase();
    const url = new URL(typeof input === 'string' ? input : input.url || String(input));
    if (!['GET', 'HEAD'].includes(method) || /\/rpc(\/|$)/.test(url.pathname)) {
      throw new Error(`refused: this command only reads (${method} ${url.pathname})`);
    }
    return send(input, init);
  };
}

/**
 * Every row, whatever the server's row limit: each page starts after the last id read, and only an
 * empty page ends it.
 */
async function readAll(db, table, columns, narrow = (q) => q) {
  const rows = [];
  for (let last = null; ;) {
    let q = narrow(db.from(table).select(columns)).order('id', { ascending: true }).limit(PAGE);
    if (last !== null) q = q.gt('id', last);
    const { data, error, status } = await q;
    // With no answer (status 0) the error can quote the address or the key, so it is not repeated.
    if (error) throw new Error(`${table} could not be read: ${status ? error.message || error.code : 'no answer from the database'}`);
    if (!data.length) return rows;
    rows.push(...data);
    last = data[data.length - 1].id;
  }
}

const nameOf = (t) => `${t.first_name || ''} ${t.last_name || ''}`.replace(/\s+/g, ' ').trim();

/** What cannot be bought: { missing: [{ kind, id, therapist, name, reason }], counts }. */
async function missingPrices(db, { assessmentEmail }) {
  const { orderPrice, assessmentAmount } = require('../utils/orderPrice');
  const { isBookable } = require('../utils/bookableTherapist');
  const { isPsychiatristDesignation } = require('../utils/psychiatryPackages');
  const planService = require('../services/planService');

  // The free-assessment account is in no listing, so nobody can choose it.
  const hidden = new Set((await readAll(db, 'psychologists', 'id', (q) => q.eq('email', assessmentEmail))).map((r) => r.id));
  const therapists = (await readAll(db, 'psychologists', 'id, first_name, last_name, designation, is_active, individual_session_price'))
    .filter((t) => isBookable(t) && !hidden.has(t.id));
  const byId = new Map(therapists.map((t) => [t.id, t]));
  const packages = (await readAll(db, 'packages', 'id, psychologist_id, name, package_type, price, is_active'))
    .filter((p) => p.is_active !== false && byId.has(p.psychologist_id));
  const plans = (await readAll(db, 'plans', planService.STAFF_FIELDS.filter((c) => c !== 'updated_by').join(', ')))
    .filter((p) => p.status === 'on_sale' && p.kind === 'package');
  const assessments = (await readAll(db, 'assessments', 'id, slug, status, assessment_price')).filter((a) => a.status === 'published');

  const missing = [];
  const add = (kind, id, therapist, name, reason) => missing.push({ kind, id, therapist, name, reason });
  const why = (price) => (price === null || price === undefined ? 'no price' : `the price is ${price}`);

  const activeTypes = new Set(packages.map((p) => `${p.psychologist_id} ${p.package_type}`));
  therapists.forEach((t) => {
    if (!isPsychiatristDesignation(t.designation)) {
      if (orderPrice(t.individual_session_price) === null) add('session', t.id, nameOf(t), 'one session', why(t.individual_session_price));
      return;
    }
    [15, 30].forEach((minutes) => {
      if (!activeTypes.has(`${t.id} psychiatry_${minutes}`)) add('psychiatry', t.id, nameOf(t), `${minutes}-minute consultation`, 'no active package row, so no price');
    });
  });
  packages.forEach((p) => {
    if (orderPrice(p.price) === null) add('package', p.id, nameOf(byId.get(p.psychologist_id)), `${p.name || p.package_type} (${p.package_type})`, why(p.price));
  });
  plans.forEach((p) => {
    if (planService.planOrderPrice(p) === null) add('plan', p.id, null, `${p.name} (${p.slug})`, `missing: ${planService.missingForSale(p).join(', ')}`);
  });
  assessments.forEach((a) => {
    if (orderPrice(assessmentAmount(a)) === null) add('assessment', a.id, null, a.slug, why(a.assessment_price));
  });

  return {
    missing,
    checked: { therapists: therapists.length, packages: packages.length, plans: plans.length, assessments: assessments.length },
    assessments_at_default_price: assessments.filter((a) => !a.assessment_price).length,
  };
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const env = require('../config/env');
  const problems = env.dataProblems();
  if (problems.length) throw new Error(env.describe(problems).replace('koott-b cannot start', 'nothing was read'));

  globalThis.fetch = readOnly(globalThis.fetch);
  const { supabaseAdmin } = require('../config/supabase');
  const database = new URL(env.serviceAddresses().database.url).host;
  const result = await missingPrices(supabaseAdmin, { assessmentEmail: env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL.toLowerCase() });

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ database, ...result }, null, 2));
  } else {
    const c = result.checked;
    console.log(`Database read: ${database}`);
    console.log(`Checked: ${c.therapists} therapists taking bookings, ${c.packages} active packages, ${c.plans} plans on sale, ${c.assessments} published assessments`);
    if (result.assessments_at_default_price) console.log(`Published assessments with no price of their own, sold at the default: ${result.assessments_at_default_price}`);
    console.log(result.missing.length ? `\nCan be chosen but not bought: ${result.missing.length}` : '\nEverything a client can choose has a price.');
    result.missing.forEach((m) => console.log(`  ${m.kind.padEnd(10)} ${[m.therapist, m.name].filter(Boolean).join(': ')} - ${m.reason} [${m.id}]`));
  }
  process.exitCode = result.missing.length ? 1 : 0;
}

if (require.main === module) {
  main().catch((e) => { console.error(`Stopped: ${e.message}`); process.exitCode = 2; });
}

module.exports = { missingPrices, readAll, readOnly };
