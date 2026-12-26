/**
 * The made-up rows of the copy trial (story 10.1): what `fill` puts in, and what `write` goes on with.
 * The rows are those of deploy/local-aws/madeUpProduction.js and productionRows.js; nothing in them was read from
 * production. Supabase's `postgres` may be kept from switching links off (session_replication_role), so here every
 * link stays on: production's 12 links are kept when parents come before children. The rows that point at a deleted
 * record are among them all the same, because production has no link on those columns.
 */
const { FULL, SMALL, fillMany, more, idOf } = require('../../deploy/local-aws/madeUpProduction');
const { productionRows, insertSql, id } = require('../../deploy/local-aws/productionRows');
const { readRule } = require('../production-upgrade/rebuild');
const { pause } = require('../database-copy/sides');

const SIZES = Object.freeze({ small: SMALL, full: FULL });

/** The tables, each after those it links to. A link to its own table does not count: the rows are in order already. */
function parentsFirst(production) {
  const links = production.constraints.map(readRule).filter((r) => r.definition.startsWith('FOREIGN KEY'))
    .map((r) => [r.table, / REFERENCES (\S+)\(/.exec(r.definition)[1]]).filter(([from, to]) => from !== to);
  const order = [];
  let left = production.tables.map((t) => t.name);
  while (left.length) {
    const next = left.filter((t) => !links.some(([from, to]) => from === t && left.includes(to)));
    if (!next.length) throw new Error(`these tables link to each other in a ring: ${left.join(', ')}`);
    order.push(...next);
    left = left.filter((t) => !next.includes(t));
  }
  return order;
}

/** Other writing, an empty text, and a text of 200 KB, which Postgres keeps apart and sends only when it changed. */
const ALSO = [
  { table: 'clients', row: { id: id('clients', 901), first_name: 'മീര', last_name: 'Sämple 🙂', email: 'clients901@example.invalid', location: '', client_message: 'തിങ്കൾ, "quoted", back\\slash,\ttab', created_at: '2026-03-04 19:35:06.1+00', updated_at: '2026-03-04 19:35:06.1+00' } },
  { table: 'sessions', row: { id: id('sessions', 901), client_id: id('clients', 901), scheduled_date: '2026-02-14', status: 'completed', session_type: 'regular', price: '0', notes: Array.from({ length: 200 }, (_, i) => `Made up ${i} ${'abcdefghij'.repeat(100)}`).join('\n'), created_at: '2026-03-04 19:35:06+00', updated_at: '2026-03-04 19:35:06+00' } },
];

/** +1 202 555 0100 to 0199: numbers that are kept free for made-up people. Nothing here needs them only once. */
const PHONE = "'+12025550' || (100 + n % 100)";
const PHONES = { psychologists: { phone: PHONE }, clients: { phone_number: PHONE }, event_registrations: { phone: PHONE } };

/** In the caller's transaction. Answers how many rows. */
async function fillRows(client, production, size) {
  const order = parentsFirst(production);
  const n = await fillMany(client, SIZES[size], PHONES);
  const shapes = [...productionRows(production), ...ALSO];
  // sort() keeps the order inside a table.
  for (const r of shapes.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table))) await client.query(...insertSql(r));
  return n + shapes.length;
}

const NOW = { created_at: 'now()', updated_at: 'now()' };
const all = async (client, work) => {
  await client.query('begin');
  try { const answer = await work(); await client.query('commit'); return answer; } catch (err) { await client.query('rollback').catch(() => {}); throw err; }
};

/**
 * Writes for `ms`, on three connections at once, as people and jobs do. `from`: the first number of this run, which no
 * other run has. Everything it deletes it made itself. `count` is kept up to date, so that it is right also when it
 * is stopped. `stopped()` ends it at the next step.
 */
async function writeRows({ open, size, from, ms, count, stopped = () => false, everyMs = 200 }) {
  const counts = SIZES[size];
  const end = Date.now() + ms;
  let failed = null;
  const on = () => !failed && !stopped() && Date.now() < end;
  const rest = async (until) => { while (on() && Date.now() < until) await pause(Math.min(200, Math.max(1, until - Date.now()))); };
  const add = async (client, table, n, change) => { await more(client, table, n, n, counts, { ...NOW, ...PHONES[table], ...change }); };
  const quoted = (table, n) => `'${idOf(table, n)}'::uuid`;

  /** New, changed and deleted rows, each in a short transaction of its own. */
  async function steady(client) {
    let last = null; // the last client of ours; the one before it goes, so that its bookings lose their client
    for (let i = 0; on(); i += 1) {
      const n = from + i;
      const step = i % 6;
      if (step === 0) {
        await all(client, async () => { await add(client, 'users', n, { role: "'client'" }); await add(client, 'clients', n); });
        count.added += 2;
        const before = last;
        last = n;
        if (before !== null) {
          const { rowCount } = await client.query('delete from public.clients where id = $1', [idOf('clients', before)]);
          count.deleted += rowCount;
        }
      } else if (step === 1 || step === 2) {
        await all(client, async () => {
          await add(client, 'sessions', n, step === 1 ? { client_id: quoted('clients', last) } : {});
          await add(client, 'payments', n, { session_id: quoted('sessions', n) });
        });
        count.added += 2;
      } else if (step === 3) {
        count.changed += (await client.query("update public.sessions set status = 'cancelled', price = 1499.995, scheduled_time = '16:45', notes = null, updated_at = now() where id = $1", [idOf('sessions', n - 1)])).rowCount;
      } else if (step === 4) {
        count.changed += (await client.query("update public.clients set first_name = 'മീര', location = '', age = null, updated_at = now() where id = $1", [idOf('clients', last)])).rowCount;
      } else {
        count.deleted += (await client.query('delete from public.payments where id = $1', [idOf('payments', n - 3)])).rowCount;
      }
      await rest(Date.now() + everyMs);
    }
  }

  /** One transaction that stays open for about a third of the time, and one that is given up. */
  async function long(client) {
    const base = from + 500000;
    const began = Date.now();
    await all(client, async () => {
      await more(client, 'sessions', base, base + 49, counts, NOW);
      await rest(began + ms / 3);
      await more(client, 'payments', base, base + 49, counts, NOW);
    });
    count.added += 100;
    count.long = { rows: 100, seconds: Math.round((Date.now() - began) / 1000) };
    await client.query('begin');
    await more(client, 'sessions', base + 100, base + 149, counts, NOW);
    await rest(Date.now() + 1000);
    await client.query('rollback');
    count.givenUp += 50;
  }

  /** What staff do and look at first: a new therapist with a plan and a line of the price list, and one of each changed. */
  async function staff(client) {
    const n = from + 900000;
    await all(client, async () => {
      await add(client, 'psychologists', n);
      await add(client, 'packages', n, { psychologist_id: quoted('psychologists', n), price: '4999.995' });
      await client.query(`insert into public.doctor_commissions (id, psychologist_id, effective_from, is_active, commission_percentage, commission_amounts, doctor_commission_individual, doctor_commission_packages, created_at, updated_at)
        values ($1, $2, '2026-12-01', true, 33.33, '{"individual": 833.335}', 833.33, '{"3": 2400.5}', now(), now())`, [idOf('doctor_commissions', n), idOf('psychologists', n)]);
    });
    count.added += 3;
    count.staff += 3;
    for (const [table, set, which] of [
      ['psychologists', "designation = 'Senior Psychologist', area_of_expertise = 'Sleep, grief (loss)', experience_years = experience_years + 1", idOf('psychologists', 1)],
      ['packages', 'price = price + 250.005', idOf('packages', 1)],
      ['doctor_commissions', 'doctor_commission_individual = 777.77, commission_amounts = \'{"individual": 777.775}\'', id('doctor_commissions', 1)],
    ]) {
      const { rowCount } = await client.query(`update public.${table} set ${set}, updated_at = now() where id = $1`, [which]);
      count.changed += rowCount;
      count.staff += rowCount;
    }
  }

  /** Every booking changed in one statement, and later every row of the Wix bookings, whose large part stays as it is. */
  async function many(client) {
    const began = Date.now();
    await rest(began + ms * 0.1);
    if (on()) await staff(client);
    for (const [part, table, set] of [[0.25, 'sessions', "summary = 'Made up, changed ' || clock_timestamp()"], [0.6, 'wix_bookings', "status = 'CHANGED'"]]) {
      await rest(began + ms * part);
      if (!on()) return;
      const { rowCount } = await client.query(`update public.${table} set ${set}, updated_at = now()`);
      count.changed += rowCount;
      count.many.push(`${rowCount} rows of ${table}`);
    }
  }

  await Promise.all([steady, long, many].map(async (work) => {
    let close;
    try { const c = await open(); close = c.close; await work(c.client); } catch (err) { failed = failed || err; } finally { if (close) await close(); }
  }));
  if (failed) throw failed;
}

module.exports = { SIZES, parentsFirst, fillRows, writeRows };
