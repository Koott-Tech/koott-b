#!/usr/bin/env node
/**
 * What the set-up costs a month (story 9.1, criterion 10), out of the settings and the parts, so that a
 * bigger server changes the table with it:
 *
 *   node infra/cost/table.js            the table, as text for README or a page
 *
 * Amazon's list prices without tax, read on the day in prices.json. What depends on use is a guess and
 * says so. An hour counts 730 times a month, as in Amazon's own calculator.
 */
const { settingsOf } = require('../settings');
const { COPY, SENDER, TASKS, watchOf } = require('../lib/parts');
const { prices, rupees, read, region } = require('./prices.json');

const HOURS = 730;
const price = (name) => { if (!prices[name]) throw new Error(`There is no price for ${name}`); return prices[name][0]; };
/** Guesses of a month's use, for each environment. Koott's files are 1,524 today, its database 112 MB. */
const USE = { staging: { filesGb: 5, imagesGb: 3, logsGb: 1, balancerUnits: 0.1 }, production: { filesGb: 10, imagesGb: 3, logsGb: 5, balancerUnits: 0.5 } };
const FIGURES = 3; // WhatsApp failed, jobs stuck, a release that went back
const figuresOf = (s) => FIGURES + (s.filesInBoth ? 1 : 0) + (s.databaseCopy ? 1 : 0) + (s.returnFeed ? 1 : 0); // files to repair, copy behind, the sender's sign of life
/** The alarm for a release that went back looks at two figures, and Amazon counts each. */
const alarmsOf = (s) => Object.keys(watchOf(s)).length + 1;
/** Amazon counts a minute at least for each one-off task that starts. */
const oneOffHour = (s) => taskCost(s.task) / HOURS + price('address');
const COMPARE_MINUTES = 5; // a guess: the most that story 2.2 allows
const looksCost = (s) => ((HOURS / COPY.minutes) + (HOURS / 24) * (COMPARE_MINUTES / 60)) * oneOffHour(s);
const services = Object.keys(TASKS).filter((app) => TASKS[app].service);
const says = { site: 'The site', api: 'The API', jobs: 'The jobs process', rest: 'The database API' };

const taskCost = ({ cpu, memory }) => HOURS * ((cpu / 1024) * price('cpu') + (memory / 1024) * price('memory'));
const databaseCost = (s, twice) => (twice ? 2 : 1) * (HOURS * price(s.database) + s.databaseGb * price('databaseGb'));

/** [part, dollars a month, a guess?] */
function lines(s) {
  const use = USE[s.environment];
  return [
    ...services.map((app) => [`${says[app]}: ${s[app].cpu / 1024} processor, ${s[app].memory / 1024} GB`, taskCost(s[app])]),
    [`Database: ${s.database}, ${s.databaseGb} GB${s.standby ? ', with a standby' : ''}`, databaseCost(s, s.standby)],
    ['Load balancer, inside the network', HOURS * (price('balancer') + use.balancerUnits * price('balancerUnit')), true],
    s.wayOut === 'NAT gateway' ? ['Way out: one NAT gateway and its address', HOURS * (price('nat') + price('address')), true] : [`Public addresses, for going out only: ${services.length} (${services.map((a) => says[a].replace('The', 'the')).join(', ')})`, services.length * HOURS * price('address')],
    [`Files, app images and logs (${use.filesGb}, ${use.imagesGb} and ${use.logsGb} GB)`, use.filesGb * price('filesGb') + use.imagesGb * price('imagesGb') + use.logsGb * price('logsGb'), true],
    ['Alarms, the key of the secrets, the database\'s password, names inside the network', alarmsOf(s) * price('alarm') + figuresOf(s) * price('metric') + price('key') + price('secret') + price('zone')],
    ...(s.databaseCopy ? [[`The look at the database copy, every ${COPY.minutes} minutes for a minute, and the comparison each night`, looksCost(s), true]] : []),
    ...(s.returnFeed ? [[`The sender of the way back: ${SENDER.size.cpu / 1024} processor, ${SENDER.size.memory / 1024} GB, and its public address`, taskCost(SENDER.size) + HOURS * price('address')]] : []),
    ...(s.floodLimit ? [['Flood limit in front of the site and the API', 2 * price('wafEach') + price('wafMillion'), true]] : []),
  ];
}
/** The way back needs the larger disk (settings/index.js), and a disk never shrinks again. */
const WAY_BACK = { returnFeed: true, databaseGb: 80, databaseUpToGb: 120, stoppedCopyGb: 50 };
const total = (rows) => rows.reduce((sum, [, d]) => sum + d, 0);

/** What each choice of the user would add to an environment, in dollars a month. */
function choices(s) {
  const off = { ...s, standby: false, wayOut: 'public address', floodLimit: 0, databaseCopy: false, filesInBoth: false, returnFeed: false };
  const more = (change) => total(lines({ ...off, ...change })) - total(lines(off));
  return [
    ['A standby database in the second zone', more({ standby: true }), 'When the database server fails, the second one takes over in a minute or two. Without it: some time without bookings while Amazon starts another'],
    ['A NAT gateway instead of public addresses', more({ wayOut: 'NAT gateway' }), `One layer of protection more: the servers have no public address at all. Plus $${price('natGb')} for each GB. The public addresses fall away`],
    ['A flood limit in front of the site and the API', more({ floodLimit: 1000 }), `Stops one visitor who asks for thousands of pages. Plus $${price('wafMillion')} for each million requests; one million is counted`],
    ['The look at the database copy, the comparison each night and their alarms, while the copy runs', more({ databaseCopy: true, filesInBoth: true }), 'Somebody is told when the copy falls behind, when the two databases are not the same or were not compared, when the old database holds too much for it, and when files wait for repair'],
    [`The way back open: its sender and alarms, and ${WAY_BACK.databaseGb} GB for the database`, more(WAY_BACK), `The old system stays ready to take over again. $${((WAY_BACK.databaseGb - s.databaseGb) * price('databaseGb')).toFixed(2)} of it is the disk, which stays that large also afterwards`],
    ['The way out for the database copy', 0, 'Free (an outgoing gateway for IPv6). Only what the database sends is paid, a few cents'],
  ];
}

const money = (d) => `$${d.toFixed(d < 10 && d % 1 ? 2 : 0)}`;
const inRupees = (d) => `₹${(Math.round((d * rupees.perDollar) / 10) * 10).toLocaleString('en-IN')}`;

function table() {
  const [staging, production] = ['staging', 'production'].map((e) => settingsOf(e));
  const [a, b] = [lines(staging), lines(production)];
  const both = total(a) + total(b);
  const open = total(a) + total(lines({ ...production, ...WAY_BACK }));
  const row = (...c) => `| ${c.join(' | ')} |`;
  const one = (name, rows) => [`### ${name}`, '', '| Part | A month | In rupees |', '|---|---|---|', ...rows.map(([w, d, guess]) => row(w + (guess ? ' (depends on use)' : ''), money(d), inRupees(d))), row('**Together**', `**${money(total(rows))}**`, `**${inRupees(total(rows))}**`), ''];
  return [
    '# What the AWS set-up costs', '',
    `Made by \`node infra/cost/table.js\`: do not edit by hand. Amazon's list prices for ${region}, read on ${read}, without tax. $1 = ₹${rupees.perDollar} ([source](${rupees.source})).`, '',
    ...one('Staging', a), ...one('Production', b),
    '### The weeks when the old and the new system both run', '',
    `Staging and production together: **${money(both)}** a month (${inRupees(both)}). With the way back open, from the switch on: **${money(open)}** a month (${inRupees(open)}), about ${money(open / 2)} for the 14 days after the switch. Supabase, Vercel and the old server go on costing what they cost today; their bills are not in this table. Staging can sleep when nobody tests: its four services then cost nothing.`, '',
    '### What each choice would add to production', '', '| Choice | A month | What it brings |', '|---|---|---|', ...choices(production).map(([w, d, why]) => row(w, d ? `${money(d)} (${inRupees(d)})` : 'nothing', why)), '',
    'CloudFront is free up to 1,000 GB and 10 million requests a month; above that a GB costs $0.109 in India. The free amounts of alarms and logs are not taken off. Certificates, plain settings, budgets and warnings by email are free too. One-off tasks during a release cost less than a cent.', '',
    '### Prices used', '', '| What | Price | Source |', '|---|---|---|', ...Object.values(prices).map(([d, what, source]) => row(what, `$${d}`, `[Amazon](${source})`)), '',
  ].join('\n');
}

if (require.main === module) console.log(table());
module.exports = { WAY_BACK, choices, lines, table, total };
