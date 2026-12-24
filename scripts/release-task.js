#!/usr/bin/env node
/**
 * Two small things a release asks for from inside the network (story 9.2, deploy/release/steps.js):
 *
 *   node scripts/release-task.js knows payments.plan_id    does the database API know this column?
 *   node scripts/release-task.js knows redeem_coupon()     or this function, or a table: payments
 *   node scripts/release-task.js refresh                   the site draws its pages again
 *
 * `knows` asks for PostgREST's own description, because it is made from what PostgREST has loaded.
 * A plain select of a new column would not do: that name goes to Postgres unread, so it is answered
 * although PostgREST has not loaded the change. It asks again for up to a minute.
 *
 * Exit 0: yes, or done. Exit 1: not in time, or refused. Prints no address and no key.
 */
const env = require('../config/env');

const LIMIT_MS = 60 * 1000;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

function has(description, what) {
  if (what.endsWith('()')) return Boolean(description.paths?.[`/rpc/${what.slice(0, -2)}`]);
  const [table, column] = what.split('.');
  const found = description.definitions?.[table];
  return Boolean(found && (!column || found.properties?.[column]));
}

async function knows(what, { limitMs = LIMIT_MS, pauseMs = 1000 } = {}) {
  const { own, url, key } = env.serviceAddresses().database;
  const address = own ? `${url}/` : `${url}/rest/v1/`; // Supabase's own path
  const end = Date.now() + limitMs;
  let last;
  do {
    try {
      const res = await fetch(address, { headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/openapi+json' }, signal: AbortSignal.timeout(10000) });
      last = `it answered ${res.status}`;
      if (res.ok && has(await res.json(), what)) return { ok: true, said: `The database API knows ${what}.` };
      if (res.ok) last = 'it answers, but has not loaded the change';
    } catch (_) { last = 'it does not answer'; }
    await wait(pauseMs);
  } while (Date.now() < end);
  return { ok: false, said: `The database API does not know ${what} after ${Math.round(limitMs / 1000)} s: ${last}.` };
}

async function refresh() {
  const { revalidateTags, TAGS } = require('../utils/revalidate');
  const r = await revalidateTags([...TAGS]);
  if (r.status === 200) return { ok: true, said: 'The site draws its pages again.' };
  return { ok: false, said: `The site did not take the call to draw its pages again: ${r.status || r.reason || r.error}.` };
}

async function main([what, arg]) {
  const does = { knows: () => arg && knows(arg), refresh }[what];
  const r = (does && await does()) || { ok: false, said: 'Usage: node scripts/release-task.js knows <table.column | table | function()> | refresh' };
  console.log(r.said);
  process.exitCode = r.ok ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { has, knows, refresh };
