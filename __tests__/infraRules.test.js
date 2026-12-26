/** The checks of the AWS set-up (story 9.1): every door is opened on purpose, and its rule must notice. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WAY_BACK } = require('../infra/cost/table');
const { ENVIRONMENTS, check, settingsOf } = require('../infra/settings');
const { look } = require('../infra/checks/rules');
const { namesOnlyTouch, whileChanging } = require('../infra/checks/changing');
const { DOORS, NEVER, namesOf } = require('../infra/lib/parts');
const release = require('../deploy/release/names');
const { world } = require('./support/infraWorld.cjs');
const openings = require('../infra/checks/openings');

const said = (t, s) => look(t, s, namesOf(s.environment)).map((p) => `${p.rule}: ${p.at} ${p.why}`);

describe.each(ENVIRONMENTS)('%s', (environment) => {
  const settings = settingsOf(environment);
  it('a set-up that holds everything passes', () => expect(said(world(settings), settings)).toEqual([]));

  it.each(openings.filter((o) => o.when(settings)).map((o) => [o.what, o]))('notices: %s', (_, { open, rule, sees }) => {
    const t = world(settings);
    open(t, settings);
    const found = look(t, settings, namesOf(environment));
    expect(found.filter((p) => p.rule === rule && sees.test(`${p.at} ${p.why}`)).map((p) => p.why)).not.toEqual([]);
  });
});

describe.each([['floodLimit', 1000], ['fileCopy', true], ['filesInBoth', true], ['databaseCopy', true], ['returnFeed', true]])('openings that need the setting %s', (name, value) => {
  const settings = { ...settingsOf('production'), [name]: value };
  it.each(openings.filter((o) => o.when(settings) && !o.when(settingsOf('production'))).map((o) => [o.what, o]))('notices: %s', (_, { open, rule, sees }) => {
    const t = world(settings);
    open(t, settings);
    expect(look(t, settings, namesOf('production')).filter((p) => p.rule === rule && sees.test(`${p.at} ${p.why}`))).not.toEqual([]);
  });
});

describe('every choice of the settings passes too', () => {
  it.each([['web addresses on', { namesOn: true }], ['a standby database', { standby: true }], ['a NAT gateway', { wayOut: 'NAT gateway' }], ['a way out for the copy', { databaseCopyWayOut: true }], ['a flood limit', { floodLimit: 1000 }], ['the copy of the files', { fileCopy: true }], ['files in both stores', { filesInBoth: true }], ['the look at the database copy', { databaseCopy: true }], ['the alarm of the way back', { returnFeed: true }]])('%s', (_, more) => {
    const s = { ...settingsOf('production'), ...more };
    expect(said(world(s), s)).toEqual([]);
    expect(said(world(settingsOf('production')), s)).not.toEqual([]);
  });
});

describe('the settings files', () => {
  const values = (environment) => { const { environment: _, ...v } = settingsOf(environment); return v; };
  it('both environments have the same settings', () => expect(Object.keys(values('staging')).sort()).toEqual(Object.keys(values('production')).sort()));
  it.each([
    ['a missing value', (v) => { delete v.standby; }, 'standby is missing'],
    ['an unknown one', (v) => { v.stanby = true; }, 'stanby is not a setting'],
    ['too little memory for the API', (v) => { v.api = { cpu: 256, memory: 512 }; }, /^api needs 1024 MB/],
    ['a size Fargate has not', (v) => { v.jobs = { cpu: 256, memory: 4096 }; }, /^jobs Fargate has no size/],
    ['an address given twice', (v) => { v.mediaName = 'www.koott.in'; }, 'an address stands in two places'],
    ['an address of the site without one of the API', (v) => { v.apiNames = ['api.koott.in']; }, /one address for each/],
    ['a copy that may fill the whole storage', (v) => { Object.assign(v, WAY_BACK, { databaseGb: 64 }); }, 'stoppedCopyGb must leave 15 GB of databaseGb free: a stopped copy would fill the whole storage'],
    ['a way back that is lost after less than two days', (v) => { Object.assign(v, WAY_BACK, { stoppedCopyGb: 39 }); }, /^returnFeed needs stoppedCopyGb of 40 or more/],
    ['a way back on the disk that staging has', (v) => { const { databaseGb, databaseUpToGb, stoppedCopyGb } = values('staging'); Object.assign(v, { returnFeed: true, databaseGb, databaseUpToGb, stoppedCopyGb }); }, /^returnFeed needs stoppedCopyGb of 40 or more/],
    ['a way back whose limit the disk cannot hold', (v) => { Object.assign(v, WAY_BACK, { databaseGb: 20 }); }, /^stoppedCopyGb must leave 15 GB of databaseGb free/],
    ['production behind the beta\'s password', (v) => { v.sitePassword = true; }, /sitePassword must be false/],
    ['production that may sleep', (v) => { v.canSleep = true; }, /canSleep must be false/],
    ['production with few backups', (v) => { v.backupDays = 7; }, /14 or more/],
  ])('%s stops the build and is named', (_, change, why) => {
    const v = structuredClone(values('production'));
    change(v);
    expect(check('production', v)).toEqual(expect.arrayContaining([typeof why === 'string' ? why : expect.stringMatching(why)]));
  });
  it('production has the disk of the way back from its first deploy', () => {
    const { databaseGb, databaseUpToGb, stoppedCopyGb } = WAY_BACK;
    expect(settingsOf('production')).toMatchObject({ databaseGb, databaseUpToGb, stoppedCopyGb });
  });
  it('production keeps what more than two days without the way back\'s sender write', () => {
    const s = { ...settingsOf('production'), ...WAY_BACK };
    expect(check('production', { ...values('production'), ...WAY_BACK })).toEqual([]);
    const perHour = (64 * 60) / 5 / 1024; // GB; an Amazon database that nobody uses
    expect(s.stoppedCopyGb / perHour).toBeGreaterThan(48 * 1.25);
  });
  it('an environment that sleeps can hold no copy of the live database', () => {
    const v = { ...values('staging'), canSleep: true };
    expect(check('staging', v)).toEqual([]);
    expect(check('staging', { ...v, databaseCopy: true })).toEqual([expect.stringMatching(/^canSleep must be false while databaseCopy is on/)]);
    expect(check('staging', { ...v, databaseCopy: true, canSleep: false })).toEqual([]);
  });
  it('the beta has names of its own, all under one that production does not use', () => {
    const [beta, live] = ['staging', 'production'].map((e) => settingsOf(e)).map((s) => [...s.siteNames, ...s.apiNames, ...Object.keys(s.leadNames), s.mediaName]);
    const [site] = settingsOf('staging').siteNames;
    expect(beta.filter((n) => n !== site && !n.endsWith(`.${site}`))).toEqual([]); // so one sign-in cookie fits the site and the API
    expect(live.filter((n) => n === site || n.endsWith(`.${site}`))).toEqual([]);
  });
  it('says everything that is wrong at once, and knows no third environment', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-infra-'));
    try {
      fs.writeFileSync(path.join(folder, 'staging.json'), '{"zones":["ap-south-1a","ap-south-1a"],"extra":1}');
      expect(() => settingsOf('staging', folder)).toThrow(/region is missing[\s\S]*zones must name two[\s\S]*extra is not a setting/);
    } finally { fs.rmSync(folder, { recursive: true }); }
    expect(() => settingsOf('demo')).toThrow(/no settings for "demo"/);
  });
});

describe('the sender of the way back', () => {
  const base = settingsOf('production');
  const parts = (s) => Object.values(world(s)).flatMap((t) => Object.keys(t.Resources)).filter((id) => /^Sender/.test(id)).sort();
  it('is there only while returnFeed is on, with no log and no door of its own', () => {
    expect(parts(base)).toEqual([]);
    expect(parts({ ...base, ...WAY_BACK })).toEqual(['SenderDefinition', 'SenderRole', 'SenderService', 'SenderStart']);
  });
});
it('nothing in the set-up or in a release takes an image out of its store, so the sender\'s stays', () => {
  const folders = ['infra/lib', 'deploy/release', 'deploy/release/targets', 'scripts', '.github/workflows'].map((f) => path.join(__dirname, '..', f));
  const text = folders.flatMap((f) => fs.readdirSync(f, { withFileTypes: true }).filter((x) => x.isFile() && /\.(js|yml)$/.test(x.name)).map((x) => fs.readFileSync(path.join(f, x.name), 'utf8'))).join('\n');
  expect(text.replaceAll("'ecr:BatchDeleteImage'", '')).not.toMatch(/lifecyclePolicy|batch-?delete-?image|delete-repository/i);
  expect(NEVER).toEqual(expect.arrayContaining(['ecr:Delete*', 'ecr:BatchDeleteImage']));
});

it('uses the names that a release uses', () => expect(namesOf('staging')).toMatchObject(release.aws('staging')));
it('no door names an address range, and only the front comes from outside', () => {
  expect(DOORS.filter(([from]) => from === 'cloudfront').map(([, to]) => to)).toEqual(['balancer']);
  expect(DOORS.filter(([, to]) => to === 'database').map(([from]) => from).sort()).toEqual(['jobs', 'rest', 'task']);
});
it('a group that would hold the list of CloudFront twice while a setting changes is noticed', () => {
  const door = (id, group, FromPort) => ({ 'koott-staging-network': { Resources: { Old: { Type: 'AWS::EC2::SecurityGroup' }, New: { Type: 'AWS::EC2::SecurityGroup' }, [id]: { Type: 'AWS::EC2::SecurityGroupIngress', Properties: { GroupId: { 'Fn::GetAtt': [group, 'GroupId'] }, SourcePrefixListId: { Ref: 'CloudFrontList' }, FromPort } } } } });
  const [plain, sameGroup, ownGroup] = [door('Door', 'Old', 80), door('Door', 'Old', 443), door('Door2', 'New', 443)];
  for (const [a, b] of [[plain, sameGroup], [sameGroup, plain]]) expect(whileChanging(a, b)).toEqual([expect.stringContaining('koott-staging-network/Old holds the list of CloudFront twice')]);
  for (const [a, b] of [[plain, ownGroup], [ownGroup, plain], [plain, plain]]) expect(whileChanging(a, b)).toEqual([]);
});
it('switching the web addresses may touch the doors, the load balancer\'s listeners and CloudFront, and nothing that holds data', () => {
  const stacks = (more) => ({
    'koott-staging-network': { Resources: more.namesOn ? { CloudfrontToApiBalancerEncrypted: { port: 9443 } } : { CloudfrontToApiBalancer: { port: 9080 } } },
    'koott-staging-services': { Resources: { ApiDoor: { encrypted: !!more.namesOn } } },
    'koott-staging-data': { Resources: { Database: { size: more.size || 20 }, ...(!more.noKey && { SecretsKey: {} }), ...(more.bucket && { Other: {} }) } },
  });
  const [off, on] = [stacks({}), stacks({ namesOn: true })];
  for (const [a, b] of [[off, on], [on, off]]) expect(namesOnlyTouch(a, b)).toEqual([]);
  expect(namesOnlyTouch(off, stacks({ namesOn: true, size: 30, noKey: true, bucket: true }))).toEqual([
    expect.stringContaining('koott-staging-data/Database changed'), expect.stringContaining('koott-staging-data/Other new'), expect.stringContaining('koott-staging-data/SecretsKey gone'),
  ]);
});
it('nothing private stands in the folder', () => {
  const files = fs.readdirSync(path.join(__dirname, '../infra'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !/node_modules|cdk\.out/.test(f.parentPath) && f.name !== 'package-lock.json');
  for (const f of files) {
    const text = fs.readFileSync(path.join(f.parentPath, f.name), 'utf8');
    expect([f.name, /(?<![\w-])\d{12}(?![\w-])/.exec(text)?.[0], /AKIA[0-9A-Z]{16}/.exec(text)?.[0], /\b[\w.+-]+@[\w-]+\.(com|in|org|net)\b/i.exec(text)?.[0]]).toEqual([f.name, undefined, undefined, undefined]);
  }
});

describe('the cost table', () => {
  const { choices, lines, table, total } = require('../infra/cost/table');
  const production = settingsOf('production');
  it('the page in the folder is the one the settings give', () => expect(fs.readFileSync(path.join(__dirname, '../infra/cost/README.md'), 'utf8')).toBe(`${table()}\n`));
  it('a bigger server and a standby change it', () => {
    expect(total(lines({ ...production, database: 't4g.medium' })) - total(lines(production))).toBeCloseTo(730 * 0.042, 2);
    expect(choices(production)[0][1]).toBeCloseTo(730 * 0.042 + production.databaseGb * 0.131, 2);
  });
  it('the way back is one line of production\'s sum: its sender, two alarms, and one figure; the disk is there already', () => {
    const more = total(lines({ ...production, ...WAY_BACK })) - total(lines(production));
    expect(more).toBeCloseTo(730 * (0.25 * 0.02383 + 0.5 * 0.00261 + 0.005) + 2 * 0.1 + 0.3, 1);
    expect(table()).toContain(`**$${(total(lines(settingsOf('staging'))) + total(lines(production)) + more).toFixed(0)}** a month`);
  });
  it('an unknown server has no price, and that stops it', () => expect(() => lines({ ...production, database: 't4g.large' })).toThrow('There is no price for t4g.large'));
});
