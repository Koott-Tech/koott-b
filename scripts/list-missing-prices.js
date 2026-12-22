#!/usr/bin/env node
/**
 * Every therapist, package, plan or assessment a client can choose but cannot buy, because
 * checkout has no price for it (story 8.2, criterion 5; parallel AWS).
 *
 *   node scripts/list-missing-prices.js            the list, to read
 *   node scripts/list-missing-prices.js --json     the same as JSON
 *
 * It reads the database koott-b itself would use with these settings (.env, or the settings given
 * on the command line; DATABASE_API_URL, else SUPABASE_URL) and names its host, and KOOTT_ENV,
 * because a container's host name is the same everywhere. As everywhere, a production project is
 * read only with KOOTT_ENV=production.
 *
 * Reading is all it can do: every request but a table read (GET) is refused before it is sent.
 * It never asks for a client's data, or for a therapist's email or phone number.
 *
 * The rule is checkout's own, not a copy: utils/orderPrice.js (orderPrice, assessmentAmount),
 * planService.planOrderPrice and bookableTherapist.isBookable, as POST /api/payment/create-order
 * uses them. What it looks at:
 *
 *   session     one session with a therapist who takes bookings (not a psychiatrist). It is sold
 *               at psychologists.individual_session_price or, on the booking page, from an active
 *               package row of one individual session: listed when neither can be bought. Those
 *               with only the package row are named on a line of their own: the booking page sells
 *               them, the old page /online-child-psychologist/<slug> does not (story 5.7 mends it).
 *               They do not change the exit code
 *   psychiatry  a psychiatrist's 15 and 30-minute consultation. Checkout sells each from its
 *               packages row only, so one with no active row is listed too, even when
 *               psychiatrist_15min_price is filled in: saving their pricing makes the rows
 *   package     every active package of a therapist who takes bookings (couple ones included)
 *   plan        every plan on sale that is bought on Pricing (missing its price, sessions or validity)
 *   assessment  every published assessment. One with no price is sold at the default (₹5,000),
 *               so it is not on the list; how many there are is printed
 *
 * A price that checkout takes but Razorpay refuses is listed too, with its own reason: an order
 * under ₹1, counted as checkout counts it, after GST by these settings (GST_MODE, GST_RATE_PERCENT).
 *
 * A table that cannot be read is named on its own line and what depends on it is not judged; the
 * rest is still shown.
 *
 * The JSON: { environment, database, missing: [{ kind, id, therapist, name, reason }],
 *   checked: { therapists, packages, plans, assessments } (null: not read),
 *   assessments_at_default_price, sessions_by_package_only,
 *   package_only_therapists: [{ id, therapist }], unread: [{ table, reason }] }
 *
 * Exit code: 0 nothing is missing; 1 the list is not empty; 2 it could not run, or could not read
 * everything (whatever the list says then).
 */
const path = require('path');

const PAGE = 1000;
/** The least Razorpay takes for an order in rupees, in paise; less is refused with
 *  "Order amount less than minimum amount allowed" (razorpay.com/docs, Standard Checkout). */
const RAZORPAY_LEAST_PAISE = 100;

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

/** A package row for one individual session, as koott-f's booking page reads package_type. */
const isOneSession = (p) => !/^(couple|psychiatry_)/i.test(p.package_type || '') && (Number(p.session_count) || 1) === 1;

const nameOf = (t) => `${t.first_name || ''} ${t.last_name || ''}`.replace(/\s+/g, ' ').trim();

/** What cannot be bought, with counts and the tables that could not be read (see the top). */
async function missingPrices(db, { assessmentEmail }) {
  const { orderPrice, assessmentAmount } = require('../utils/orderPrice');
  const { isBookable } = require('../utils/bookableTherapist');
  const { isPsychiatristDesignation } = require('../utils/psychiatryPackages');
  const planService = require('../services/planService');
  const { taxFor } = require('../utils/tax');

  const unread = [];
  const read = async (table, ...how) => {
    try { return await readAll(db, table, ...how); } catch (e) {
      if (!unread.some((u) => u.table === table)) unread.push({ table, reason: e.message });
      return null;
    }
  };

  // The free-assessment account is in no listing, so nobody can choose it.
  const account = await read('psychologists', 'id', (q) => q.eq('email', assessmentEmail));
  const hidden = new Set((account || []).map((r) => r.id));
  const therapists = (account && await read('psychologists', 'id, first_name, last_name, designation, is_active, individual_session_price'))
    ?.filter((t) => isBookable(t) && !hidden.has(t.id));
  const byId = new Map((therapists || []).map((t) => [t.id, t]));
  const packages = (await read('packages', 'id, psychologist_id, name, package_type, session_count, price, is_active'))
    ?.filter((p) => p.is_active !== false && byId.has(p.psychologist_id));
  const plans = (await read('plans', planService.STAFF_FIELDS.filter((c) => c !== 'updated_by').join(', ')))
    ?.filter((p) => p.status === 'on_sale' && p.kind === 'package');
  const assessments = (await read('assessments', 'id, slug, status, assessment_price'))?.filter((a) => a.status === 'published');

  const missing = [];
  const add = (kind, id, therapist, name, reason) => missing.push({ kind, id, therapist, name, reason });
  const refusal = (price) => (price === null || price === undefined ? 'no price' : `the price is ${price}`);
  /** Why an order at this stored price fails, or null when it can be paid. */
  const why = (stored, charged = orderPrice(stored)) => {
    if (charged === null) return refusal(stored);
    return Math.round(taxFor(charged).total * 100) < RAZORPAY_LEAST_PAISE ? `the price is ${stored}: Razorpay takes no order under ₹1` : null;
  };

  // Sessions need both tables: without the packages, a missing price may not be a gap.
  const activeTypes = new Set((packages || []).map((p) => `${p.psychologist_id} ${p.package_type}`));
  const soldByPackage = new Set((packages || []).filter((p) => isOneSession(p) && !why(p.price)).map((p) => p.psychologist_id));
  const byPackageOnly = [];
  (packages ? therapists || [] : []).forEach((t) => {
    if (!isPsychiatristDesignation(t.designation)) {
      const reason = why(t.individual_session_price);
      if (reason && soldByPackage.has(t.id)) byPackageOnly.push({ id: t.id, therapist: nameOf(t) });
      else if (reason) add('session', t.id, nameOf(t), 'one session', reason);
      return;
    }
    [15, 30].forEach((minutes) => {
      if (!activeTypes.has(`${t.id} psychiatry_${minutes}`)) add('psychiatry', t.id, nameOf(t), `${minutes}-minute consultation`, 'no active package row, so no price');
    });
  });
  packages?.forEach((p) => {
    const reason = why(p.price);
    if (reason) add('package', p.id, nameOf(byId.get(p.psychologist_id)), `${p.name || p.package_type} (${p.package_type})`, reason);
  });
  plans?.forEach((p) => {
    const price = planService.planOrderPrice(p);
    const reason = price === null ? `missing: ${planService.missingForSale(p).join(', ')}` : why(p.price, price);
    if (reason) add('plan', p.id, null, `${p.name} (${p.slug})`, reason);
  });
  assessments?.forEach((a) => {
    const reason = why(a.assessment_price, orderPrice(assessmentAmount(a)));
    if (reason) add('assessment', a.id, null, a.slug, reason);
  });

  return {
    missing,
    checked: { therapists: therapists?.length ?? null, packages: (therapists && packages)?.length ?? null, plans: plans?.length ?? null, assessments: assessments?.length ?? null },
    assessments_at_default_price: (assessments || []).filter((a) => !a.assessment_price).length,
    sessions_by_package_only: byPackageOnly.length,
    package_only_therapists: byPackageOnly,
    unread,
  };
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const env = require('../config/env');
  const problems = env.dataProblems();
  if (problems.length) throw new Error(env.describe(problems).replace('koott-b cannot start', 'nothing was read'));

  globalThis.fetch = readOnly(globalThis.fetch);
  const { supabaseAdmin } = require('../config/supabase');
  const environment = env.koottEnv();
  const database = new URL(env.serviceAddresses().database.url).host;
  const result = await missingPrices(supabaseAdmin, { assessmentEmail: env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL.toLowerCase() });

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ environment, database, ...result }, null, 2));
  } else {
    const c = result.checked;
    const n = (count) => (count === null ? 'NOT READ:' : count);
    console.log(`Database read: ${database}`);
    console.log(`Environment: ${environment ? `KOOTT_ENV=${environment}` : 'KOOTT_ENV is not set'}`);
    console.log(`Checked: ${n(c.therapists)} therapists taking bookings, ${n(c.packages)} active packages, ${n(c.plans)} plans on sale, ${n(c.assessments)} published assessments`);
    result.unread.forEach((u) => console.log(`COULD NOT BE READ: ${u.reason}`));
    if (result.assessments_at_default_price) console.log(`Published assessments with no price of their own, sold at the default: ${result.assessments_at_default_price}`);
    const old = result.package_only_therapists;
    if (old.length) console.log(`The old page /online-child-psychologist/<slug> cannot sell one session with ${old.length}, who have no individual_session_price (the booking page can): ${old.map((t) => t.therapist).join(', ')}`);
    if (result.missing.length) console.log(`\nCan be chosen but not bought: ${result.missing.length}${result.unread.length ? ' (not the whole list: see above)' : ''}`);
    else if (result.unread.length) console.log('\nNothing found in what could be read; the rest is not checked.');
    else console.log(old.length ? '\nNothing else is missing: only the old page named above refuses.' : '\nEverything a client can choose has a price.');
    result.missing.forEach((m) => console.log(`  ${m.kind.padEnd(10)} ${[m.therapist, m.name].filter(Boolean).join(': ')} - ${m.reason} [${m.id}]`));
  }
  process.exitCode = result.unread.length ? 2 : (result.missing.length ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => { console.error(`Stopped: ${e.message}`); process.exitCode = 2; });
}

module.exports = { missingPrices, readAll, readOnly };
