#!/usr/bin/env node
/**
 * A copy that has gone wrong, to practise on (story 2.1): the two servers of copyPair.js with
 * made-up rows, left running, and one failure in them. For whoever learns
 * scripts/database-copy/ANSWERS.md, and for story 2.2, which needs a pair that stays up (0).
 * To practise, do not read on: the failures are listed below.
 *
 *   node deploy/local-aws/practiceCopy.js start <0 to 6> <file>   writes the settings to <file>
 *   set -a; . <file>; set +a                                      then: node scripts/database-copy/copy.js status
 *   node deploy/local-aws/practiceCopy.js staff <table> <id> <column> <value>
 *                                             what staff do in the old system: corrects one value there
 *   node deploy/local-aws/practiceCopy.js end <file>              removes the servers and the file
 *
 * The passwords in <file> are made for this pair and go with it. Ports 55500 and 55501, of this
 * machine only; 1.4 GB of memory at most.
 */
const fs = require('fs');
const { Client } = require('pg');
const pairs = require('./copyPair');
const { more, idOf, SMALL } = require('./madeUpProduction');
const { q } = require('../../scripts/database-copy/sides');

const NAME = 'koott-copy-practice';
const PORTS = { old: 55500, fresh: 55501 };

/** On the new side, past its closed tables, as somebody with a superuser's hand would. */
async function behind(fresh, sql, params) {
  await fresh.query('begin; set local session_replication_role = replica');
  await fresh.query(sql, params);
  await fresh.query('commit');
}

const FAILURES = [
  async () => {},
  async ({ old, fresh }) => {
    await behind(fresh, "insert into public.users (id, email, role) values ($1, 'in-the-way@example.invalid', 'client')", [idOf('users', 7001)]);
    await more(old, 'users', 7001, 7001);
  },
  async ({ old, fresh }) => {
    await behind(fresh, "insert into public.users (id, email, role) values ($1, 'user7101@example.invalid', 'client')", [idOf('users', 7102)]);
    await more(old, 'users', 7101, 7101);
  },
  async ({ old }) => {
    await old.query('begin');
    await more(old, 'sessions', 7202, 7202, SMALL);
    await more(old, 'sessions', 7201, 7201, SMALL, { scheduled_time: "'evening'" });
    await old.query('commit');
  },
  async ({ old }) => {
    await old.query("alter table public.clients add column nickname text default 'none'");
    await old.query("update public.clients set nickname = 'Made-up nickname' where id = $1", [idOf('clients', 4)]);
  },
  async ({ old, fresh, copy }) => {
    await behind(fresh, 'delete from public.sessions where id = $1', [idOf('sessions', 12)]);
    await old.query("update public.sessions set notes = 'Changed while missing' where id = $1", [idOf('sessions', 12)]);
    await healthy(copy);
  },
  async ({ old, server }) => {
    server('stop', 'new');
    for (let i = 0; i < 12; i += 1) {
      await old.query("update public.wix_bookings set payload = payload || jsonb_build_object('again', $1::int, 'more', (select jsonb_agg(md5(random()::text)) from generate_series(1, 3000)))", [i]);
      await old.query('checkpoint');
    }
    await old.query("update public.wix_bookings set payload = payload - 'more' - 'again'");
    server('start', 'new');
  },
];

const healthy = (copy) => pairs.until('a healthy copy', async () => (await copy(['status'])).code === 0, 120000, 500);

async function start(number, file) {
  const failure = FAILURES[Number(number)];
  if (!failure || !file) return usage();
  if (fs.existsSync(file)) throw new Error('that file is there already. Name a new one');
  const pair = await pairs.start({ name: NAME, ports: PORTS, limitMb: 64 });
  try {
    await pair.grantSubscription();
    const begun = await pair.copy(['start']);
    if (begun.code) throw new Error(begun.text);
    await healthy(pair.copy);
    await failure(pair);
    fs.writeFileSync(file, Object.entries(pair.env).map(([k, v]) => `${k}='${v}'\n`).join(''), { mode: 0o600, flag: 'wx' });
  } catch (err) { await pair.close(); throw err; }
  console.log(`Ready. The settings are in ${file}. Remove both at the end: node deploy/local-aws/practiceCopy.js end ${file}`);
  return 0;
}

async function staff(table, id, column, value) {
  if (value === undefined || !process.env.OLD_DATABASE_URL?.includes(`@127.0.0.1:${PORTS.old}/`)) return usage();
  const client = new Client({ connectionString: process.env.OLD_DATABASE_URL });
  await client.connect();
  try {
    const { rowCount } = await client.query(`update public.${q(table)} set ${q(column)} = $1 where id = $2`, [value, id]);
    console.log(`${rowCount} row(s) corrected in the old system.`);
    return rowCount === 1 ? 0 : 1;
  } finally { await client.end(); }
}

function end(file) {
  pairs.remove(NAME);
  if (file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(NAME)) fs.unlinkSync(file);
  console.log('Removed.');
  return 0;
}

function usage() { console.error('Usage: practiceCopy.js start <0 to 6> <file> | staff <table> <id> <column> <value> | end <file>'); return 2; }

const [what, ...words] = process.argv.slice(2);
if (require.main === module) {
  Promise.resolve().then(() => (({ start, staff, end })[what] || usage)(...words))
    .then((code) => process.exit(code), (err) => { console.error(err.message); process.exit(1); });
}
