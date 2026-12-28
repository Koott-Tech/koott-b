/** @jest-environment node */
/**
 * Every call that a release, once.js, task.js and the settings scripts make, given to the REAL `aws` command in the form
 * in which they make it. The made-up AWS of the other tests takes the place of the command, so it could not see that the
 * command refuses a form: the first release stopped at that. Nothing here reaches Amazon (support/realAws.cjs).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const awsTarget = require('../deploy/release/targets/aws');
const { run: once } = require('../deploy/release/once');
const { run: task } = require('../deploy/release/task');
const { records } = require('../deploy/release/record');
const shared = require('../scripts/settings/shared');
const { whyFailed } = require('../scripts/settings/signIn');
const { createAws } = require('./support/awsWorld.cjs');
const { there, startRealAws } = require('./support/realAws.cjs');

const REGION = 'ap-south-1';
const COMMIT = 'c'.repeat(40);
const THERE = there();
if (!THERE) process.stderr.write('\nNOT TESTED: there is no `aws` command here, so nobody looked whether it takes the calls of a release (awsCommand.test.js).\n\n');
jest.setTimeout(120000);

let folder; let aws;
beforeEach(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-real-aws-'));
  if (THERE) aws = await startRealAws(folder);
});
afterEach(async () => { if (THERE) await aws.close(); fs.rmSync(folder, { recursive: true, force: true }); });

(THERE ? describe : describe.skip)('the real aws command', () => {
  it('keeps the records: made once, made again, read, one that is missing, changed, listed over more than one page', async () => {
    const store = awsTarget.bucketStore(awsTarget.cli(REGION), 'made-up-records');
    expect([await store.get('turns/000001'), await store.list('turns')]).toEqual([null, []]);
    expect([await store.create('turns/000001', { a: 'ß "1"' }), await store.create('turns/000001', { a: 2 })]).toEqual([true, false]);
    expect(await store.get('turns/000001')).toEqual({ a: 'ß "1"' });
    await store.put('turns/000001', { a: 3 });
    await store.put('turns/000002', {}); await store.put('turns/000003', {}); await store.put('images/x', {});
    expect([await store.get('turns/000001'), await store.list('turns')]).toEqual([{ a: 3 }, ['000001', '000002', '000003']]);
    // Two at the same moment: one gets it.
    expect((await Promise.all([1, 2].map((a) => store.create('turns/000004', { a })))).sort()).toEqual([false, true]);
  });

  it('a turn and an image of an earlier plan are found again by a new run', async () => {
    const book = () => records(awsTarget.bucketStore(awsTarget.cli(REGION), 'made-up-records'), { every: () => () => {} });
    await book().madeImage({ ref: 'koott-b:x', id: 'sha256:1', commit: COMMIT });
    expect([await book().knowsImage('koott-b:x', 'sha256:1'), await book().knowsImage('koott-b:x', 'sha256:2')]).toEqual([true, false]);
    const turn = await book().take('r1', 0);
    await turn.check();
    expect(await book().unfinished()).toMatchObject({ id: 'r1', turn: 1 });
    await turn.end();
    expect(await book().unfinished()).toBeNull();
  });

  it('takes every call of a release, of once.js, of task.js and of the settings scripts', async () => {
    const asked = new Map();
    /** The names in it, without the values: a second call of the same form is not given to the command again. */
    const formOf = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => JSON.stringify(formOf(x))))].sort() : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => [k, formOf(v[k])])) : typeof v);
    /** The made-up AWS answers, and the command is given the same. A file that goes with the call is there only now. */
    const both = (cli, answer) => {
      const check = aws.checking(cli);
      return async (service, op, input, more = []) => {
        const form = JSON.stringify([service, op, input === undefined ? {} : formOf(input), more.filter((x) => /^--/.test(x))]);
        if (!asked.has(form)) asked.set(form, check(service, op, input, more).then(() => null, (e) => e.message));
        await asked.get(form);
        return answer(service, op, input, more);
      };
    };

    // A release, before and after the approval.
    process.env.GITHUB_ACTIONS = 'true';
    const bin = path.join(folder, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${bin}:${process.env.PATH}`;
    const w = createAws();
    ['api', 'site'].forEach((app) => w.param(app, 'JWT_SECRET', 'made-up', 'SecureString'));
    w.param('front', 'SITE_PASSWORD', 'made-up', 'SecureString');
    const target = (approvedBy) => w.target(approvedBy, { call: both(awsTarget.cli(REGION), w.callAs(approvedBy ? w.n.deployRole : w.n.prepareRole)) });
    const [before, after] = [target(''), target('asha')];
    expect([await before.ready(), await after.ready()]).toEqual([[], []]);
    await before.settings('api'); await before.settingVersions(); await before.setUp(); await before.imageId('koott-b:new'); await before.running('api');
    await after.ask('site', '/');
    w.param('api', 'JWT_SECRET', 'changed since', 'SecureString', w.time + 1);
    await after.runningSettings('api'); await after.logs('api');
    await after.stop('jobs'); await w.sleep(120000);
    w.lazy = (_, { again }) => !again;
    await after.start('jobs', { id: 'sha256:new' }, 'r1');
    expect(await after.again('jobs')).toBe(true);
    await w.sleep(120000);
    expect((await after.task({ id: 'sha256:new' }, ['node', 'x'])).code).toBe(0);
    w.oneOff = () => ({ never: true, code: 1, out: '' });
    expect((await after.task({ id: 'sha256:new' }, ['node', 'x'])).why).toContain('longer');
    await after.wentWrong();
    await awsTarget.pushTo(both(awsTarget.cli(REGION), async (service, op, input) => (op === 'get-authorization-token' ? { authorizationData: [{ authorizationToken: 'made-up' }] } : w.callAs(w.n.prepareRole)(service, op, input))), 'koott-b:new');
    const store = target('asha').store;
    await store.create('turns/000001', {}); await store.put('turns/000001', {}); await store.get('turns/000001'); await store.list('turns');

    // once.js, before the first release.
    const o = createAws(); o.lines = []; o.scheduler = () => {};
    o.outputs = [{ OutputKey: 'OnceRole', OutputValue: 'arn:aws:iam::x:role/once' }];
    o.param('running', 'api', 'none'); o.param('api', 'KOOTT_ENV', 'staging');
    ['DATABASE_URL', 'JWT_SECRET', 'LISTING_WEBHOOK_SECRET'].forEach((name) => o.param('api', name, 'made-up', 'SecureString'));
    o.param('fill', 'DEMO_USERS_PASSWORD', 'made-up', 'SecureString'); o.param('fill', 'LISTING_WEBHOOK_URL', 'https://api.staging.example/x');
    o.services['koott-staging-rest'] = { serviceName: 'koott-staging-rest', status: 'ACTIVE', desiredCount: 1, runningCount: 1 };
    ['first', 'fill'].forEach((kind) => o.images.set(`koott-b:${kind}-${COMMIT}`, `sha256:${kind}`));
    const asPerson = (x) => ({ call: both(awsTarget.cli(REGION), x.callAs('a-person')), say: (l) => x.lines.push(l), sleep: x.sleep, now: () => x.time });
    for (const what of ['migrate', 'fill']) expect([await once({ argv: [what, '--target', 'staging', '--commit', COMMIT], ...asPerson(o) }), o.lines]).toEqual([0, expect.anything()]);

    // task.js, after one: a start, and looking at one whose number was never noted.
    const t = createAws(); t.lines = []; t.scheduler = () => {};
    t.param('running', 'api', 'koott-staging-api:7');
    t.files.set(`${t.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: 'koott-b:x', id: 'sha256:good', commit: COMMIT } } }));
    t.define(t.n.task, 'task', 'x@sha256:good', { dockerLabels: { 'koott.release': 'one-off' }, secrets: [{ name: 'DATABASE_URL', valueFrom: '/koott/staging/api/DATABASE_URL' }] });
    const person = asPerson(t);
    const withTimes = async (service, op, input, more) => { const said = await person.call(service, op, input, more); return op === 'filter-log-events' ? { events: said.events.map((e, i) => ({ ...e, eventId: `e${i}`, timestamp: t.time })) } : said; };
    expect([await task({ argv: ['opened', '--target', 'staging'], ...person, call: withTimes }), t.lines]).toEqual([0, expect.anything()]);
    const note = [...t.files.keys()].find((k) => k.includes('/tasks/'));
    t.files.set(note, JSON.stringify({ ...JSON.parse(t.files.get(note)), task: undefined, over: undefined, code: undefined }));
    await task({ argv: ['last', '--target', 'staging'], ...person, call: withTimes });

    // The settings scripts: a value goes in by standard input there.
    const place = shared.placeOf('staging');
    const answers = {
      'describe-stacks': { Stacks: [{ Outputs: ['DatabaseAddress', 'PrivateBucket', 'PublicBucket', 'DatabaseApi', 'SiteAddress', 'ApiAddress'].map((k) => ({ OutputKey: k, OutputValue: k })) }] },
      'describe-db-instances': { DBInstances: [{ Endpoint: { Address: 'DatabaseAddress' }, MasterUserSecret: { SecretArn: 'made-up' } }] },
      'get-secret-value': { SecretString: '{"username":"a","password":"b"}' },
    };
    const call = both(shared.cli(REGION), async (service, op) => answers[op] || {});
    const outputs = await place.outputsOf(call);
    await place.storedIn(call); await place.adminOf(call, outputs);
    await place.put(call, { key: 'api/X', secret: true, value: 'made-up' }, true); await place.put(call, { key: 'api/X', secret: false, value: 'made-up' }, false);

    expect((await Promise.all(asked.values())).filter(Boolean)).toEqual([]);
    // And none was forgotten: each one that stands in the code was made here.
    const written = ['deploy/release/targets/aws.js', 'deploy/release/once.js', 'deploy/release/task.js', 'scripts/settings/shared.js']
      .flatMap((f) => [...fs.readFileSync(path.join(__dirname, '..', f), 'utf8').matchAll(/\bcall\('([\w-]+)', '([\w-]+)'/g)].map((m) => `${m[1]} ${m[2]}`));
    expect(written.length).toBeGreaterThan(40);
    expect([...new Set(written)].filter((c) => !aws.seen.includes(c))).toEqual([]);
  });

  it.each([['a release', awsTarget.cli], ['the settings scripts', shared.cli]])('%s: a form that it does not take is told by its names, never with a value', async (_, cli) => {
    const call = cli(REGION);
    const told = (op, input) => call('ecs', op, input).then(() => null, (e) => [e.code, e.message]);
    expect(await told('update-service', { cluster: 'made-up' })).toEqual(['Failed', 'AWS refused ecs update-service (Failed, exit code 252, the command did not take what it was given, missing: service)']);
    for (const wrong of [{ service: 'x', desiredCount: 'a-secret' }, { service: 'x', nothing: 'a-secret' }]) expect(await told('update-service', wrong)).toEqual(['Failed', 'AWS refused ecs update-service (Failed, exit code 252, the command did not take what it was given)']);
  });

  it('the form that stopped the first release is not taken', async () => {
    await expect(awsTarget.cli(REGION)('s3api', 'get-object', { Bucket: 'b', Key: 'k' }, [path.join(folder, 'x')])).rejects.toMatchObject({ code: 'Failed', message: expect.stringContaining('missing: --bucket, --key') });
  });
});

it('a command that was ended from outside, or failed otherwise, says that and nothing of its words', () => {
  expect([whyFailed(null, 'a-secret'), whyFailed(255, 'Could not connect to a-secret')]).toEqual(['Failed, ended without an exit code', 'Failed, exit code 255']);
});
