/** The fill of the beta: what it refuses, its order, and what counts as made up (story 10.2, criterion 6). The real run: deploy/local-aws/betaFillFlow.js. */
Object.assign(process.env, require('./support/envTestKit.cjs').REQUIRED_OK);
const { run, stepsFor, NEEDED } = require('../scripts/beta/fill');
const { found } = require('../scripts/beta/checkMadeUp');
const { packagesFor, rowOf, DATA, isPsychiatrist } = require('../scripts/importKoottTherapists');
const { chosen } = require('../scripts/beta/therapistLogins');
const pages = require('../data/live-therapists-2026-12-09.json').therapists;

const ENV = { KOOTT_ENV: 'staging', NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:pw@db.example.invalid:5432/koott', DEMO_USERS_PASSWORD: 'x', LISTING_WEBHOOK_URL: 'https://api.example.invalid/x', LISTING_WEBHOOK_SECRET: 'x' };
const pg = ({ said = 'koott environment: staging', real = 0, fails = false } = {}) => class {
  async connect() { if (fails) throw Object.assign(new Error('zz-secret'), { code: 'ECONNREFUSED' }); }
  async end() {}
  async query(sql) { return /shobj/.test(sql) ? { rows: [{ said }] } : /to_regclass/.test(sql) ? { rows: [{ there: true }] } : { rows: [{ n: real }] }; }
};
async function go({ env = ENV, db = {}, codes = {}, argv = [] } = {}) {
  const said = []; const ran = [];
  const step = async (args) => { ran.push(args); return { code: codes[args[0] + (['write', 'tell'].includes(args[1]) ? ` ${args[1]}` : '')] || 0, text: args[1] === 'report' ? 'node new-load.js write --code abc123 …' : '' }; };
  const code = await run({ argv, env, out: (l) => said.push(l), step, Client: pg(db) });
  return { code, ran, text: said.join('\n') };
}

it.each([
  ['production by its settings', { env: { ...ENV, KOOTT_ENV: 'production' } }],
  ['the old demo', { env: { ...ENV, KOOTT_ENV: 'demo' } }],
  ['a database that says production', { db: { said: 'koott environment: production' } }],
  ['a database that says nothing, also an empty one', { db: { said: null } }],
  ['a database of another environment', { db: { said: 'koott environment: local' } }],
  ['staging with a real address in it', { db: { real: 1 } }],
  ['a database that does not answer', { db: { fails: true } }],
  ['an unknown word', { argv: ['--force'] }],
  ...NEEDED.map((name) => [`${name} missing`, { env: { ...ENV, [name]: '' } }]),
])('refuses before the first step: %s', async (_, how) => {
  const r = await go(how);
  expect([r.code, r.ran]).toEqual([1, []]);
  expect(r.text).not.toContain('zz-secret');
});

it('runs every step in order, hands the code of the trial on, and ends with 0', async () => {
  const r = await go();
  expect(r.code).toBe(0);
  expect(r.ran.map((a) => a[0])).toEqual(stepsFor('staging').map((s) => s.run[0]));
  expect(r.ran.find((a) => a[1] === 'write').slice(-2)).toEqual(['--code', 'abc123']);
  expect(r.ran.some((a) => /seedDemoTherapists|importWix|importJobs|seed-initial/.test(a[0]))).toBe(false);
});
it('the demo content comes after the content of koott.in, in the order its scripts need, and the count of real people last', async () => {
  const at = stepsFor('staging').map((s) => s.run.join(' '));
  const order = ['new-load.js write', 'seedLiveVoiceIntros', 'seedDemoGaps', 'seedDemoTherapistData', 'seedDemoProfileExtras', 'seedDemoAvailability', 'new-load.js tell', 'checkMadeUp'].map((name) => at.findIndex((run) => run.includes(name)));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect([order[0] > 0, order.at(-1)]).toEqual([true, at.length - 1]);
  expect(at.some((run) => /--force/.test(run))).toBe(false); // what staff or the content wrote stays
});
it('no script of demo content is in production\'s image', () => {
  const { IN_IMAGE, FILL_IMAGE } = require('../scripts/image-check/commands');
  const demo = ['scripts/seedDemoGaps.js', 'scripts/seedDemoTherapistData.js', 'scripts/seedDemoProfileExtras.js', 'scripts/demo-therapist-data/demoReviews.js'];
  expect(demo.filter((f) => IN_IMAGE.includes(f) || !FILL_IMAGE.includes(f))).toEqual([]);
});
it('stops at the step that fails; only "nobody was told" goes on, and ends with 2', async () => {
  const stopped = await go({ codes: { 'scripts/importKoottTherapists.js': 1 } });
  expect([stopped.code, stopped.ran.length]).toEqual([1, 2]);
  expect(await go({ codes: { 'scripts/wix-backup/new-load.js write': 2 } })).toMatchObject({ code: 2, ran: { length: stepsFor('staging').length } });
  expect(await go({ codes: { 'scripts/wix-backup/new-load.js tell': 2 } })).toMatchObject({ code: 2, ran: { length: stepsFor('staging').length } });
  expect((await go({ codes: { 'scripts/seedDemoGaps.js': 2 } })).code).toBe(1);
  expect((await go({ codes: { 'scripts/seedDemoUsers.js': 2 } })).code).toBe(1);
  expect((await go({ codes: { 'scripts/wix-backup/new-load.js write': 2, 'scripts/beta/checkMadeUp.js': 1 } })).code).toBe(1);
});

it.each([
  ['demo.client@demo.koott.invalid +447700900001', '', 0, 0], ['a.b@example.org', '', 1, 0], ['x@y.invalid.example.org', '', 1, 0],
  ['+91 98123 45678', '', 0, 1], ['call 9812345678 now', '', 0, 1], ['0712 345678', 'phone_number', 0, 1], ['+44 7700 900999', 'phone_number', 0, 0], ['+913012345678', 'phone_number', 0, 0], ['+91 31123 45678', 'phone_number', 0, 1], ['+44 7700 901000', 'phone_number', 0, 1],
  ['2f6b9812345678-aa', '', 0, 0],
])('counts %s in column "%s"', (text, column, addresses, numbers) => { expect(found(text, column)).toEqual({ addresses, numbers }); });

it('no price is sold that the therapist\'s page does not show', () => {
  const shown = new Map(pages.map((p) => [p.slug, JSON.stringify(p).replace(/(\d),(?=\d)/g, '$1')]));
  const all = DATA.flatMap((t) => packagesFor('id', t).map((r) => ({ slug: t.slug, ...r })));
  expect(all.length).toBeGreaterThan(100);
  expect(all.filter((r) => !new RegExp(`(?<!\\d)${r.price}(?!\\d)`).test(shown.get(r.slug))).map((r) => `${r.slug} ${r.package_type}`)).toEqual([]);
  DATA.filter(isPsychiatrist).forEach((t) => expect(rowOf(t).psychiatrist_30min_price).toBeGreaterThan(rowOf(t).psychiatrist_15min_price));
});
it('the two logins are a psychologist and a psychiatrist of the list, at made-up addresses', () => {
  const two = chosen();
  expect(two.map((t) => t.label)).toEqual(['psychologist', 'psychiatrist']);
  two.forEach((t) => expect(t.email).toMatch(/@therapists\.koott\.invalid$/));
});
