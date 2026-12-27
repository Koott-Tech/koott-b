/** @jest-environment node */
/**
 * What a person starts AFTER a release (deploy/release/task.js), against the made-up AWS of support/awsWorld.cjs, and
 * what turns a copy command to koott_next on the beta (scripts/copy-trial/on-next.js). No call leaves this process.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { run, LIST, hidden, stoppedSays, askPerson } = require('../deploy/release/task');
const { run: once } = require('../deploy/release/once');
const { run: onNext, COMMANDS: NEXT_COMMANDS } = require('../scripts/copy-trial/on-next');
const { run: copy } = require('../scripts/database-copy/copy');
const { serviceAddresses, KNOWN_PRODUCTION_SUPABASE_REFS } = require('../config/env');
const { IN_IMAGE } = require('../scripts/image-check/commands');
const { signInEnded } = require('../scripts/settings/signIn');
const { createAws } = require('./support/awsWorld.cjs');

const COMMIT = 'c'.repeat(40);
const SECRETS = ['DATABASE_URL', 'OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'FRESH_DATABASE_URL'];
const BEATS = { START: 'START THE COPY', FILL: 'FILL IN', REMOVE: 'REMOVE THE COPY' };

function setUp(target = 'staging', { secrets = SECRETS } = {}) {
  const w = createAws(target);
  const of = (id, names = secrets) => w.define(w.n.task, 'task', `x@${id}`, { dockerLabels: { 'koott.release': 'one-off' }, secrets: names.map((name) => ({ name, valueFrom: `/koott/${target}/api/${name}` })) });
  const record = (id, state, image, commit = COMMIT) => w.files.set(`${w.n.records}/releases/${id}.json`, JSON.stringify({ id, kind: 'release', state, images: { api: { ref: 'koott-b:x', id: image, commit } } }));
  w.param('running', 'api', `koott-${target}-api:7`);
  w.param('release', 'database-copy', 'on');
  record('r1', 'good', 'sha256:good');
  w.good = of('sha256:good');
  w.lines = []; w.asked = []; w.typed = null;
  w.scheduler = () => {};
  const inputs = [];
  const real = w.callAs('a-person');
  const call = async (service, op, input, more) => { inputs.push([`${service} ${op}`, input]); return (w.instead?.[`${service} ${op}`] || ((...a) => real(service, op, ...a)))(input, more); };
  const go = (argv, more = {}) => run({ argv: [...argv, '--target', target, ...(target === 'production' ? ['--allow-production'] : [])], call, say: (l) => w.lines.push(l), sleep: w.sleep, now: () => w.time, question: async (q) => { w.asked.push(q); return w.typed; }, ...more });
  const started = () => inputs.filter(([op]) => op === 'ecs run-task').map(([, input]) => input);
  return { w, go, of, record, started, inputs, real, text: () => w.lines.join('\n') };
}

const COPY = ['node', 'scripts/database-copy/copy.js'];
const PRODUCTION = [
  [['times'], ['node', 'scripts/production-upgrade/times.js', '--old-side', '--allow-production']],
  [['copy', 'status'], [...COPY, 'status', '--allow-production']],
  [['copy', 'start'], [...COPY, 'start', '--allow-production'], BEATS.START],
  [['copy', 'fill-in'], [...COPY, 'fill-in', '--allow-production'], BEATS.FILL],
  [['copy', 'compare'], [...COPY, 'compare', '--allow-production']],
  [['copy', 'history'], [...COPY, 'history', '--allow-production']],
  [['copy', 'remove'], [...COPY, 'remove', '--allow-production'], BEATS.REMOVE],
  [['copy', 'remove', '--leave=3'], [...COPY, 'remove', '--leave=3', '--allow-production'], 'GIVE UP 3'],
  [['copy', 'remove', '--leave=all'], [...COPY, 'remove', '--leave=all', '--allow-production'], 'GIVE UP ALL'],
  [['opened'], ['node', 'scripts/release-task.js', 'opened']],
  [['shown'], ['node', 'scripts/release-task.js', 'shown']],
  [['knows', 'payments.plan_id'], ['node', 'scripts/release-task.js', 'knows', 'payments.plan_id']],
  [['knows', 'redeem_coupon()'], ['node', 'scripts/release-task.js', 'knows', 'redeem_coupon()']],
  [['reports-waiting'], ['node', 'scripts/ask-database.js', 'reports-waiting', '--allow-production']],
  [['tied-logins'], ['node', 'scripts/ask-database.js', 'tied-logins', '--allow-production']],
].map(([words, command, must = null]) => [words, command, must]);

describe('each word starts exactly its command, in the definition of the last release', () => {
  it.each(PRODUCTION)('production: %j', async (words, command, must) => {
    const { w, go, started, inputs, text } = setUp('production');
    w.typed = must;
    expect(await go(words)).toBe(0);
    expect(started()).toEqual([expect.objectContaining({ cluster: 'koott-production', taskDefinition: w.good, count: 1, overrides: { containerOverrides: [{ name: 'task', command }] }, networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-1a'], securityGroups: ['sg-2b'], assignPublicIp: 'ENABLED' } } })]);
    expect(IN_IMAGE).toContain(command[1]);
    expect(w.asked).toEqual(must ? [`To do it, type ${must} and press Enter: `] : []);
    expect(text()).toContain(`koott-b ${COMMIT}.`);
    expect(inputs.map(([op]) => op).filter((op) => /register|deregister|update|put-parameter|stop-task/.test(op))).toEqual([]);
  });
  it('staging: the same without the word for production and without a question', async () => {
    for (const [words, command] of PRODUCTION) {
      const { w, go, started } = setUp();
      expect(await go(words)).toBe(0);
      expect(started()[0].overrides.containerOverrides[0].command).toEqual(command.filter((x) => x !== '--allow-production'));
      expect(w.asked).toEqual([]);
    }
  });
  it('--next: the same words by on-next.js, and says so first', async () => {
    for (const [word, more] of [['status', []], ['start', []], ['fill-in', []], ['compare', []], ['history', []], ['remove', []], ['remove', ['--leave=all']], ['again', []], ['migrate', []]]) {
      const { w, go, started } = setUp();
      w.param('release', 'database-copy', 'off'); // the beta's own database is not the one that is filled
      expect(await go(['copy', word, ...more, '--next'])).toBe(0);
      expect(started()[0].overrides).toEqual({ containerOverrides: [{ name: 'task', command: ['node', 'scripts/copy-trial/on-next.js', word, ...(word === 'again' ? ['--yes'] : more)] }] });
      expect(NEXT_COMMANDS).toContain(word);
      expect(w.lines[0]).toBe('INTO koott_next, the beta stays on koott.');
      w.lines.length = 0;
      await go(['last']);
      expect(w.lines[0]).toBe('INTO koott_next, the beta stays on koott.');
    }
  });
});

it('a function has a form without brackets, which zsh takes unquoted; with them it is written in quotes everywhere', async () => {
  const { go, started, w } = setUp();
  expect(await go(['knows', 'function:redeem_coupon'])).toBe(0);
  expect(started()[0].overrides.containerOverrides[0].command.slice(-2)).toEqual(['knows', 'redeem_coupon()']);
  w.lines.length = 0;
  await go(['knows']);
  expect(w.lines[0]).toContain("function:name or 'name()'");
  for (const f of ['deploy/release/task.js', 'scripts/release-task.js', 'infra/README.md']) {
    const lines = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split('\n').filter((l) => /knows [^`]*\w+\(\)/.test(l));
    for (const l of lines) expect(l).toMatch(/'\w+\(\)'/);
  }
});

describe('everything else is refused before AWS is asked', () => {
  it.each([
    [[]], [['dance']], [['copy']], [['copy', 'open']], [['copy', 'skip']], [['copy', 'repair', 'clients', '*']], [['copy', 'again']], [['copy', 'migrate']], [['copy', 'migrate', '--next', 'x']], [['refresh']], [['constructor']], [['copy', 'toString']], [['node', '-e', '1']],
    [['times', '--x']], [['copy', 'status', '; ls']], [['copy', 'start', '--yes']], [['copy', 'start', '--old-system-leads-again']], [['copy', 'compare', 'clients']], [['copy', 'remove', '--leave=']], [['copy', 'remove', '--leave=1;x']], [['copy', 'remove', '--leave=1', '--leave=2']], [['copy', 'remove', '--old-side-only']],
    [['knows']], [['knows', 'a b']], [['knows', '$(x)']], [['knows', 'payments.plan_id', 'x']], [['last', 'x']], [['last', '--next']], [['times', '--next']], [['opened', '--next']],
    [['staff-list', 'x']], [['staff-list', '--next']], [['reports-waiting', '--empty']], [['tied-logins', 'admin']],
  ])('%j', async (words) => {
    for (const target of ['staging', 'production']) {
      const { w, go, inputs } = setUp(target);
      expect(await go(words)).toBe(8);
      expect([inputs, w.lines]).toEqual([[], [expect.stringMatching(/^Refused: /)]]);
    }
  });
  it('an unknown word gets the list', async () => {
    const { w, go } = setUp();
    await go(['dance']);
    for (const word of [...Object.keys(LIST), 'last']) expect(w.lines[0]).toContain(word);
  });
  it('production without its word, and --next there', async () => {
    const said = []; const call = () => { throw new Error('called'); };
    const plain = (argv) => run({ argv: [...argv, '--target', 'production'], call, say: (l) => said.push(l) });
    for (const [words] of [...PRODUCTION, [['staff-list']], [['last']]]) expect(await plain(words)).toBe(8);
    expect(said.every((l) => /needs --allow-production/.test(l))).toBe(true);
    for (const word of ['status', 'start', 'again', 'migrate']) expect(await plain(['copy', word, '--next', '--allow-production'])).toBe(8);
    expect(said.slice(-4).every((l) => /never for production/.test(l))).toBe(true);
    expect(await run({ argv: ['times', '--target', 'elsewhere'], call, say: () => {} })).toBe(8);
  });
});

describe('nothing is started', () => {
  it.each([
    ['there was no release', ({ w }) => w.param('running', 'api', 'none'), /no release here yet.*once\.js/],
    ['none was good', ({ record }) => record('r1', 'not changed', 'sha256:good'), /No release was good/],
    ['a release runs', ({ w }) => w.files.set(`${w.n.records}/turns/000001.json`, JSON.stringify({ release: 'r2', seen: w.time, over: false })), /r2 has not ended/],
    ['somebody has to decide about the last one', ({ record }) => record('r2', 'waiting for a decision', 'sha256:bad'), /r2, ended with "waiting for a decision"/],
    ['one of once.js runs', ({ w }) => w.begin(null, w.define(w.n.once, 'task', 'x@y')), /koott-production-once still runs/],
    ['another one-off task runs', ({ w }) => w.begin(null, w.good), /koott-production-task still runs/],
    ['the comparison of the night runs', ({ w }) => w.begin(null, w.good, { group: w.n.copyCompare }), /comparison of each night/],
    ['the release did not know the old address', ({ of }) => of('sha256:good', ['DATABASE_URL']), /did not know OLD_DATABASE_URL.*\/koott\/production\/task\/OLD_DATABASE_URL.*release once more/],
    ['no definition of the release is left', ({ record }) => record('r1', 'good', 'sha256:other'), /was not found/],
  ])('when %s', async (_, change, why) => {
    const s = setUp('production');
    s.w.typed = BEATS.START;
    change(s);
    expect(await s.go(['copy', 'start'])).toBe(8);
    expect(s.w.lines.at(-1)).toMatch(why);
    expect(s.started()).toEqual([]);
  });
  it('when a release does not know of the copy, for copy start alone', async () => {
    const s = setUp('production');
    s.w.param('release', 'database-copy', 'off'); s.w.typed = BEATS.START;
    expect(await s.go(['copy', 'start'])).toBe(8);
    expect(s.text()).toMatch(/database-copy is not "on"/);
    expect(await s.go(['copy', 'status'])).toBe(0);
  });
  it.each([[null, /A script or a pipe cannot/], ['', /another word/], ['start the copy', /another word/], ['y', /another word/]])('in production when the person types %j', async (typed, why) => {
    for (const words of [['copy', 'start'], ['copy', 'fill-in'], ['copy', 'remove'], ['copy', 'remove', '--leave=all']]) {
      const s = setUp('production');
      s.w.typed = typed;
      expect(await s.go(words)).toBe(8);
      expect(s.text()).toMatch(why);
      expect([s.started(), [...s.w.files.keys()].filter((k) => k.includes('/tasks/'))]).toEqual([[], []]);
      if (words[1] === 'start') expect(s.w.lines).toContain('This puts a list of tables, a mark and a login into the LIVE database.');
    }
  });
  it.each([['--leave=3', 'up to 3 change(s)'], ['--leave=all', 'ALL changes']])('copy remove %s says all of it before anything is typed', async (leave, how) => {
    const s = setUp('production');
    let before;
    await s.go(['copy', 'remove', leave], { question: async () => { before = s.text(); return 'no'; } });
    for (const words of [how, 'leave the old database', 'what changes there no longer reaches the new one', 'Before the opening that means: new bookings no longer arrive there', 'After the opening they can be bookings and payments that are missing in the new system', 'copy remove --target production --allow-production', 'it lists them']) expect(before).toContain(words);
  });
  it('a pipe is no person, on either end', () => {
    const [input, output] = [Object.assign(new EventEmitter(), { isTTY: true }), { isTTY: true }];
    expect(askPerson('?', { input: { isTTY: false }, output })).toBe(null);
    expect(askPerson('?', { input, output: {} })).toBe(null);
  });
  it('when a release began while the person thought', async () => {
    const s = setUp('production');
    const question = async () => { s.w.files.set(`${s.w.n.records}/turns/000001.json`, JSON.stringify({ release: 'r2', seen: s.w.time, over: false })); return BEATS.START; };
    expect(await s.go(['copy', 'start'], { question })).toBe(8);
    expect([s.started(), s.w.lines.at(-1)]).toEqual([[], expect.stringMatching(/r2 has not ended/)]);
  });
  it('of two at the same moment one starts', async () => {
    const s = setUp();
    const codes = await Promise.all([s.go(['copy', 'status']), s.go(['copy', 'status'])]);
    expect([codes.sort(), s.started().length]).toEqual([[0, 8], 1]);
  });
  it.each([['noted with its number', true], ['known only by the mark it was started with', false]])('AWS\'s list does not have the last one yet, %s: it is asked for directly', async (_, noted) => {
    const s = setUp();
    s.w.oneOff = () => ({ code: 0, out: 'x', never: true });
    await new Promise((resolve) => { s.go(['copy', 'fill-in'], { sleep: () => { resolve(); return new Promise(() => {}); } }); });
    const key = [...s.w.files.keys()].find((k) => k.includes('/tasks/'));
    if (!noted) s.w.files.set(key, JSON.stringify({ ...JSON.parse(s.w.files.get(key)), task: undefined }));
    s.w.time += 10 * 60000;
    s.w.instead = { 'ecs list-tasks': (input) => (input.family ? { taskArns: [] } : s.real('ecs', 'list-tasks', input)) };
    expect(await s.go(['copy', 'status'])).toBe(8);
    expect([s.w.lines.at(-1), s.started().length]).toEqual([expect.stringMatching(/copy fill-in still runs/), 1]);
  });
  it('one noted a moment ago that AWS does not know yet is not taken for ended', async () => {
    const s = setUp();
    s.w.files.set(`${s.w.n.records}/tasks/000001.json`, JSON.stringify({ word: 'copy fill-in', definition: 'koott-staging-task:2', startedBy: 'koott-starter-1', task: 'f'.repeat(32), at: new Date(s.w.time - 30000).toISOString() }));
    expect(await s.go(['copy', 'status'])).toBe(8);
    expect(s.w.lines.at(-1)).toMatch(/starting copy fill-in at this moment/);
    s.w.time += 10 * 60000;
    expect(await s.go(['copy', 'status'])).toBe(0);
  });
  it('the look every five minutes is in nobody\'s way', async () => {
    const s = setUp();
    s.w.begin(null, s.w.good, { group: s.w.n.copyLook });
    expect(await s.go(['copy', 'status'])).toBe(0);
  });
});

it('a later release that went back, and a deploy of the set-up, leave the last good one in use', async () => {
  const s = setUp();
  s.of('sha256:bad'); s.record('r2', 'went back', 'sha256:bad', 'd'.repeat(40));
  s.w.define(s.w.n.task, 'task', 'x:not-released-yet');
  expect(await s.go(['copy', 'status'])).toBe(0);
  expect(s.started()[0].taskDefinition).toBe(s.w.good);
  expect(s.text()).toMatch(new RegExp(`release r1: koott-b ${COMMIT}[^]*A later release went back, or the set-up was changed`));
});

it('on the beta without an old side copy status still runs and says why it will not be 0; copy start does not', async () => {
  const s = setUp('staging', { secrets: ['DATABASE_URL'] });
  s.w.oneOff = () => ({ code: 2, out: 'Refusing: OLD_DATABASE_URL is not set' });
  expect(await s.go(['copy', 'status'])).toBe(2);
  expect(s.text()).toMatch(/On the beta that is expected/);
  expect(await s.go(['copy', 'start'])).toBe(8);
  expect(s.started()).toHaveLength(1);
});

describe('the end', () => {
  it.each([['times', 1, /DO NOT COPY YET/], ['copy status', 0, /All is well/], ['copy status', 1, /MUST LOOK/], ['copy status', 2, /COULD NOT LOOK/], ['copy status', 3, /On its way/], ['copy status', 4, /ACT NOW/], ['copy compare', 1, /THEY DIFFER/], ['copy compare', 2, /no answer/], ['opened', 1, /right answer on the beta/], ['shown', 2, /COULD NOT LOOK/], ['reports-waiting', 1, /REPORTS WAIT.*Cannot find module/], ['tied-logins', 2, /nothing is known/], ['copy history', 137, /stopped or broke off/]])('%s ends with %s, in words', async (word, code, says) => {
    const { w, go } = setUp();
    w.oneOff = () => ({ code, out: 'x' });
    expect(await go(word.split(' '))).toBe(code);
    expect(w.lines.at(-1)).toMatch(says);
    expect(w.lines.at(-1)).toContain(`exit code ${code}.`);
  });
  it('one that never ran is not good', async () => {
    const { w, go } = setUp();
    w.oneOff = () => ({ code: null, out: '', neverBegan: true });
    expect(await go(['copy', 'status'])).toBe(8);
    expect(w.lines.at(-1)).toMatch(/never ran/);
  });
  it('one that began and lost its host may have done half of it: 9, not \"nothing ran\", also later', async () => {
    const { w, go, text } = setUp('production');
    w.typed = BEATS.START;
    w.oneOff = () => ({ code: null, out: 'Writes closed: 37 tables', stoppedReason: 'Host EC2 terminated' });
    expect(await go(['copy', 'start'])).toBe(9);
    expect(w.lines.at(-1)).toMatch(/^NOT KNOWN what copy start did: it began, and stopped without an exit code \(Host EC2 terminated\)\. .*Look before anything else: .*task\.js copy status --target production --allow-production/);
    w.tasks.pop(); w.time += 3 * 3600000; w.lines.length = 0;
    w.instead = { 'logs filter-log-events': () => ({ events: [{ message: 'Writes closed: 37 tables' }] }) };
    expect(await go(['last'])).toBe(9);
    expect(text()).toMatch(/NOT KNOWN what copy start did/);
    expect(text()).not.toMatch(/never ran/i);
  });
  it('AWS refuses the start: said, and the next one may begin at once', async () => {
    const { w, go } = setUp();
    w.instead = { 'ecs run-task': () => { throw Object.assign(new Error('AWS refused ecs run-task (AccessDeniedException)'), { code: 'AccessDeniedException' }); } };
    expect(await go(['copy', 'status'])).toBe(8);
    expect(w.lines.at(-1)).toMatch(/AccessDeniedException.*Nothing was started/);
    w.instead = null;
    expect(await go(['copy', 'status'])).toBe(0);
  });
  it.each([['ServerException'], ['InternalFailure'], ['ServiceUnavailable'], ['ThrottlingException'], ['Failed'], [undefined], ['an empty answer']])('the start ends in %s: not known, never \"nothing was started\"', async (code) => {
    for (const began of [true, false]) {
      const s = setUp();
      s.w.instead = { 'ecs run-task': async (input) => {
        if (began) await s.real('ecs', 'run-task', input);
        if (code === 'an empty answer') return {};
        throw Object.assign(new Error(`AWS refused ecs run-task (${code})`), code ? { code } : {});
      } };
      expect(await s.go(['copy', 'status'])).toBe(9);
      expect(s.w.lines.at(-1)).toMatch(/^NOT KNOWN whether it started/);
      expect(s.text()).not.toMatch(/Nothing was started/);
      s.w.instead = null; s.w.lines.length = 0;
      expect(await s.go(['last'])).toBe(began ? 0 : 9);
      expect(s.text()).not.toMatch(/did not start it|Nothing was started/);
    }
  });
  it('a clear refusal of AWS stays one, also for last', async () => {
    for (const code of ['ClientException', 'InvalidParameterException', 'ClusterNotFoundException', 'AccessDenied']) {
      const s = setUp();
      s.w.instead = { 'ecs run-task': () => { throw Object.assign(new Error(`AWS refused ecs run-task (${code})`), { code }); } };
      expect(await s.go(['copy', 'status'])).toBe(8);
      expect(s.w.lines.at(-1)).toMatch(/Nothing was started/);
      expect(await s.go(['last'])).toBe(8);
    }
    const s = setUp();
    s.w.instead = { 'ecs run-task': () => ({ tasks: [], failures: [{ reason: 'RESOURCE:MEMORY' }] }) };
    expect(await s.go(['copy', 'status'])).toBe(8);
  });
  it('no answer to the start: it may run, so it is not said that nothing was started, and last finds it', async () => {
    const { w, go, real } = setUp();
    w.instead = { 'ecs run-task': async (input) => { await real('ecs', 'run-task', input); throw Object.assign(new Error('AWS refused ecs run-task (Failed)'), { code: 'Failed' }); } };
    expect(await go(['copy', 'status'])).toBe(9);
    expect(w.lines.at(-1)).toMatch(/NOT KNOWN whether it started.*task\.js last --target staging/);
    w.instead = null;
    expect(await go(['last'])).toBe(0);
  });
});

describe('what is shown', () => {
  const PLANTED = ['pw-Planted/9@x', 'planted-token-1', 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoieCJ9.c2ln', 'planted-key-2'];
  const OUT = [`failed at postgresql://koott_owner:${PLANTED[0]}@db.example:5432/koott?x=1 twice`, `PGPASSWORD=${PLANTED[1]} here`, `apikey ${PLANTED[2]}`, `"RAZORPAY_KEY_SECRET": "${PLANTED[3]}"`, 'at koott.abc.ap-south-1.rds.amazonaws.com:5432/koott', '\u001b[31mred\u001b[0m', 'match: 1234 rows in 37 table(s), every value.'].join('\n');
  it('no secret, no address with a login, no private name', async () => {
    const { w, go, text, inputs } = setUp();
    w.param('api', 'DATABASE_URL', 'made-up-value', 'SecureString');
    w.oneOff = () => ({ code: 0, out: OUT });
    await go(['copy', 'compare']); await go(['last']);
    for (const secret of [...PLANTED, 'Planted', 'rds.amazonaws', 'made-up-value', '\u001b']) expect(text()).not.toContain(secret);
    expect(text()).toContain('  match: 1234 rows in 37 table(s), every value.');
    expect(inputs.filter(([op, i]) => op.startsWith('ssm') && i.WithDecryption !== false)).toEqual([]);
    expect([...w.files].filter(([k]) => k.includes('/tasks/')).map(([, v]) => v).join()).not.toMatch(/Planted|\b\d{12}\b|arn:/);
  });
  it('a line of the copy itself is left as it is', () => {
    for (const line of ['clients 12: phone', 'The copy has started: 37 tables. The old side now has the publication, the slot and the login koott_copy, and keeps every change.', '{"event":"copy.behind","seconds":0}']) expect(hidden(line)).toBe(line);
  });
  it('it comes while the task runs, each line once', async () => {
    const { w, go } = setUp();
    let n = 0;
    w.oneOff = () => ({ code: 0, out: 'x' });
    w.instead = { 'logs filter-log-events': () => { n += 1; return { events: ['one', 'two', 'three'].slice(0, n).map((message, i) => ({ message, eventId: `e${i}`, timestamp: w.time })) }; } };
    await go(['copy', 'status']);
    expect(w.lines.filter((l) => l.startsWith('  '))).toEqual(['  one', '  two', '  three']);
  });
  it('a command of copy.js in the output is named as it is typed here', async () => {
    const { w, go, text } = setUp();
    w.oneOff = () => ({ code: 1, out: 'To go on: node scripts/database-copy/copy.js remove --leave=2' });
    await go(['copy', 'status', '--next']);
    expect(text()).toContain('type here: node deploy/release/task.js copy <word> --next --target staging.');
  });
});

describe('it outlives the Mac', () => {
  const stopped = async (s, words) => {
    // Ctrl-C while it waits: nothing of this program goes on.
    await new Promise((resolve) => { s.go(words, { sleep: () => { resolve(); return new Promise(() => {}); } }); });
  };
  it('after Ctrl-C the task goes on, nothing else starts, and last shows it to its end', async () => {
    const s = setUp('production');
    s.w.typed = BEATS.FILL;
    const long = { code: 0, out: 'Filled in 5 value(s) or row(s).', never: true };
    s.w.oneOff = () => long;
    await stopped(s, ['copy', 'fill-in']);
    expect(await s.go(['copy', 'status'])).toBe(8);
    expect(s.w.lines.at(-1)).toMatch(/copy fill-in still runs, started 2026.*task\.js last --target production --allow-production/);
    s.w.tasks.at(-1).stopAt = s.w.time + 60000;
    s.w.lines.length = 0;
    expect(await s.go(['last'])).toBe(0);
    expect(s.text()).toMatch(/^copy fill-in, on production[^]*Filled in 5[^]*exit code 0/);
    expect([s.started().length, s.w.calls.includes('ecs stop-task')]).toEqual([1, false]);
    // An hour later AWS has forgotten it.
    s.w.tasks.pop(); s.w.time += 3 * 3600000;
    s.w.instead = { 'logs filter-log-events': () => ({ events: [{ message: 'Filled in 5 value(s) or row(s).' }] }) };
    expect(await s.go(['last'])).toBe(0);
  });
  it('nobody saw the end and AWS has forgotten it: the log, and no made-up exit code', async () => {
    const s = setUp();
    s.w.oneOff = () => ({ code: 0, out: 'x', never: true });
    await stopped(s, ['copy', 'compare']);
    s.w.tasks.pop(); s.w.time += 3 * 3600000;
    s.w.instead = { 'logs filter-log-events': () => ({ events: [{ message: 'match: 5 rows' }] }) };
    expect(await s.go(['last'])).toBe(9);
    expect(s.text()).toMatch(/match: 5 rows[^]*no longer knows with which exit code/);
  });
  it('the limit of waiting does not stop it', async () => {
    const s = setUp();
    s.w.oneOff = () => ({ code: 0, out: 'x', never: true });
    expect(await s.go(['copy', 'compare'])).toBe(9);
    expect(s.text()).toMatch(/longer than 180 minutes\. It was NOT stopped/);
    expect(s.w.calls).not.toContain('ecs stop-task');
  });
  it('a network that is away for a moment is no end; one that stays away is said', async () => {
    const s = setUp();
    let away = 5;
    const lost = (input) => { if (away) { away -= 1; throw Object.assign(new Error('AWS refused (Failed)'), { code: 'Failed' }); } return s.real('ecs', 'describe-tasks', input); };
    s.w.instead = { 'ecs describe-tasks': lost };
    expect(await s.go(['copy', 'status'])).toBe(0);
    away = 1000;
    s.w.time += 1000;
    expect(await s.go(['copy', 'status'])).toBe(9);
    expect(s.w.lines.at(-1)).toMatch(/cannot be watched any more.*was not stopped/);
  });
  it('last with nothing before it', async () => { const { w, go } = setUp(); expect([await go(['last']), w.lines]).toEqual([8, ['Refused: Nothing was started from here yet.']]); });
  it('what Ctrl-C says', () => {
    expect(stoppedSays({ started: 'no', target: 'staging' })).toBe('Stopped. Nothing was started.');
    expect(stoppedSays({ started: 'yes', target: 'production' })).toBe('Stopped watching. The task itself goes on. To see it: node deploy/release/task.js last --target production --allow-production');
    expect(stoppedSays({ started: 'maybe', target: 'staging' })).toMatch(/not known yet/);
  });
  /** The program itself, with an `aws` that says this and fails; null: with none. */
  const withAws = async (script, words, stderr, env = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-task-'));
    try {
      if (stderr) fs.writeFileSync(path.join(dir, 'aws'), `#!/bin/sh\necho '${stderr}' >&2\nexit 255\n`, { mode: 0o755 });
      const child = spawn(process.execPath, [path.join(__dirname, '../deploy/release', script), ...words, '--target', 'staging'], { env: { PATH: dir, ...env } });
      let said = '';
      [child.stdout, child.stderr].forEach((o) => o.on('data', (d) => { said += d; }));
      const code = await new Promise((resolve) => { child.on('close', resolve); });
      return [code, said.trim()];
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const ENDED = (name) => `Stopped: the sign-in to AWS has run out, or there is none yet, for the profile ${name}. Sign in again for that profile, or put AWS_PROFILE=<name> in front of the command, with the name of the profile that is signed in.`;
  it.each([
    'Unable to locate credentials. You can configure credentials by running "aws configure".', 'Error when retrieving token from sso: Token has expired and refresh failed',
    'An error occurred (ExpiredTokenException) when calling the GetParametersByPath operation: The security token included in the request is expired', 'The config profile (made-up-profile) could not be found',
  ])('no sign-in, in task.js and once.js, with and without AWS_PROFILE: %s', async (stderr) => {
    for (const [env, name] of [[{}, 'default'], [{ AWS_PROFILE: 'made-up-profile' }, 'made-up-profile']]) {
      expect(await withAws('task.js', ['copy', 'status'], stderr, env)).toEqual([8, `${ENDED(name)} Then give the same command again. Nothing was started.`]); // eslint-disable-line no-await-in-loop
      const [code, said] = await withAws('once.js', ['migrate', '--commit', COMMIT], stderr, env); // eslint-disable-line no-await-in-loop
      expect([code, said]).toEqual([1, `${ENDED(name)} Then give the same command again.`]);
    }
  });
  it('no program aws on this computer', async () => {
    expect(await withAws('task.js', ['copy', 'status'], null)).toEqual([8, "Stopped: The program aws is not on this computer. Install Amazon's command line (AWS CLI) and sign in. Then give the same command again. Nothing was started."]);
  });
  it('a sign-in that runs out while it watches: said at once, and the task goes on', async () => {
    const s = setUp();
    let asked = 0;
    s.w.instead = { 'ecs describe-tasks': () => { asked += 1; throw signInEnded({ AWS_PROFILE: 'made-up-profile' }); } };
    expect(await s.go(['copy', 'status'])).toBe(9);
    expect([asked, s.w.lines.at(-1)]).toEqual([1, expect.stringMatching(/The task was not stopped\. The sign-in to AWS has run out, or there is none yet, for the profile made-up-profile\..*Then: node deploy\/release\/task\.js last/)]);
  });
  it('a real Ctrl-C ends the program with 130 and those words', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-task-'));
    try {
      const began = path.join(dir, 'began');
      fs.writeFileSync(path.join(dir, 'aws'), `#!/bin/sh\ntouch '${began}'\nexec sleep 20\n`, { mode: 0o755 });
      const child = spawn(process.execPath, [path.join(__dirname, '../deploy/release/task.js'), 'copy', 'status', '--target', 'staging'], { env: { PATH: `${dir}:/usr/bin:/bin` }, detached: true });
      let said = '';
      child.stdout.on('data', (d) => { said += d; });
      const ended = new Promise((resolve) => { child.on('close', resolve); });
      while (!fs.existsSync(began)) await new Promise((r) => { setTimeout(r, 50); }); // eslint-disable-line no-await-in-loop
      process.kill(-child.pid, 'SIGINT'); // the whole group, as a Terminal does
      expect([await ended, said.trim()]).toEqual([130, 'Stopped. Nothing was started.']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

it('once.js copy names this program after a release', async () => {
  const s = setUp('production');
  s.w.outputs = [{ OutputKey: 'OnceRole', OutputValue: 'x' }];
  expect(await once({ argv: ['copy', 'status', '--target', 'production', '--commit', COMMIT, '--allow-production'], call: s.real, say: (l) => s.w.lines.push(l), sleep: s.w.sleep, now: () => s.w.time })).toBe(1);
  expect(s.text()).toMatch(/There was a release already\. From then on: node deploy\/release\/task\.js copy <command> --target production --allow-production/);
});

describe('on-next.js, inside the container', () => {
  const [REF] = KNOWN_PRODUCTION_SUPABASE_REFS;
  const LOCAL = '@db.new.example:5432';
  const ENV = { KOOTT_ENV: 'staging', NODE_ENV: 'production', DATABASE_URL: `postgresql://koott_owner:pw${LOCAL}/koott?sslmode=require`, DATABASE_API_URL: 'http://rest.new.example:3000', DATABASE_API_KEY: 'k', OLD_DATABASE_URL: 'postgresql://postgres.trial:pw@pooler.example:5432/postgres?sslmode=require' };
  const at = async (env, { argv = ['status'], db = 'koott', made = true, stands = false, ends = 0 } = {}) => {
    const lines = []; const given = []; const connected = []; const migrated = [];
    class Client { constructor(o) { connected.push(new URL(o.connectionString).pathname); } on() {} async connect() {} async end() {} async query(q) { return { rows: /pg_database/.test(q) ? [{ db, made, copy: stands }] : [] }; } }
    const code = await onNext({ argv, env: { ...ENV, ...env }, out: (l) => lines.push(l), Client, copy: async (o) => { given.push(o); return 3; }, migrate: async (o) => { migrated.push(o); return ends; } });
    return { code, lines, given, connected, migrated };
  };
  it('migrate gives migrate.js the address of koott_next, and only a database made as production\'s', async () => {
    const { code, lines, given, migrated, connected } = await at({}, { argv: ['migrate'] });
    expect([code, given, connected, migrated.length]).toEqual([0, [], ['/koott'], 1]);
    expect(migrated[0].argv).toEqual(['--after-upgrade', '--only', 'koott_next']);
    expect(migrated[0].env.DATABASE_URL).toBe(ENV.DATABASE_URL.replace('/koott?', '/koott_next?'));
    expect(lines.at(-1)).toMatch(/^koott_next has every migration of this release\. Now: .*copy again --next/);
  });
  it('migrate that fails says so, and that koott was not touched', async () => {
    const { code, lines } = await at({}, { argv: ['migrate'], ends: 1 });
    expect([code, lines.at(-1)]).toEqual([1, expect.stringMatching(/does NOT have every migration\. koott was not touched/)]);
  });
  it('a copy that stands is in the way of migrate alone', async () => {
    expect((await at({}, { argv: ['status'], stands: true })).given).toHaveLength(1);
  });
  it('gives copy.js the address of koott_next, and no database API to ask', async () => {
    const { code, lines, given, connected } = await at({}, { argv: ['remove', '--leave=2'] });
    expect([code, lines, connected]).toEqual([3, ['INTO koott_next, the beta stays on koott.'], ['/koott']]);
    expect(given[0].argv).toEqual(['remove', '--leave=2']);
    expect(given[0].env.DATABASE_URL).toBe(ENV.DATABASE_URL.replace('/koott?', '/koott_next?'));
    expect(given[0].env.OLD_DATABASE_URL).toBe(ENV.OLD_DATABASE_URL);
    expect([given[0].env.DATABASE_API_URL, serviceAddresses(given[0].env).database.own]).toEqual([undefined, false]);
  });
  it.each([
    ['production', { KOOTT_ENV: 'production' }, {}, /for the beta only/], ['demo', { KOOTT_ENV: 'demo' }, {}, /for the beta only/], ['nothing said', { KOOTT_ENV: undefined }, {}, /for the beta only/],
    ['a live project as the old side', { OLD_DATABASE_URL: `postgresql://postgres.${REF}:pw@pooler.example:5432/postgres` }, {}, /OLD_DATABASE_URL names a production project/],
    ['a live project as the copy\'s source', { COPY_LOGIN_URL: `postgresql://koott_copy:pw@db.${REF}.supabase.co:5432/postgres` }, {}, /COPY_LOGIN_URL names a production project/],
    ['another command', {}, { argv: ['open'] }, /say one of/],
    ['another database in use', {}, { db: 'koott_next' }, /says that it is koott_next, not koott/],
    ['no koott_next', {}, { made: false }, /there is no koott_next yet/],
    ['migrate without koott_next', {}, { argv: ['migrate'], made: false }, /there is no koott_next yet/],
    ['migrate while the copy stands', {}, { argv: ['migrate'], stands: true }, /the copy into koott_next still stands\. First: .*copy remove --next/],
    ['migrate with another word', {}, { argv: ['migrate', '--baseline'] }, /migrate takes no other word/],
  ])('refused: %s', async (_, env, more, why) => {
    const { code, lines, given, migrated } = await at(env, more);
    expect([code, given, migrated, lines]).toEqual([2, [], [], ['INTO koott_next, the beta stays on koott.', expect.stringMatching(why)]]);
  });

  it('every command without --next keeps the question to the database API: DATABASE_API_URL reaches it, and nothing here leaves it out', async () => {
    for (const target of ['staging', 'production']) {
      for (const [words] of PRODUCTION.filter(([ws]) => ws[0] === 'copy')) {
        const s = setUp(target);
        s.w.typed = PRODUCTION.find(([ws]) => ws.join() === words.join())[2];
        await s.go(words); // eslint-disable-line no-await-in-loop
        const [{ overrides }] = s.started();
        // Only the command is replaced, no setting; and it is copy.js itself.
        expect(Object.keys(overrides.containerOverrides[0]).sort()).toEqual(['command', 'name']);
        expect(overrides.containerOverrides[0].command[1]).toBe('scripts/database-copy/copy.js');
      }
    }
    // And sameForTheSite itself: another database behind the API is refused, for whoever has that setting.
    const { sameForTheSite } = require('../scripts/database-copy/start');
    const was = global.fetch;
    const asked = [];
    global.fetch = async (u) => { asked.push(String(u)); return { ok: true, json: async () => [{ file_name: '0001.sql', applied_at: 'x' }] }; };
    try {
      await expect(sameForTheSite({ query: async () => ({ rowCount: 0 }) }, ENV)).rejects.toThrow('reads another database than DATABASE_URL names');
      expect(asked).toEqual([expect.stringMatching(/^http:\/\/rest\.new\.example:3000\/schema_migrations/)]);
    } finally { global.fetch = was; }
  });
});

it.each(['status', 'start', 'fill-in', 'compare', 'history', 'remove', 'stop', 'resume', 'again', 'close', 'skip'])('copy.js %s refuses while the server\'s copy goes into another database', async (word) => {
  const lines = []; const asked = [];
  class Client { on() {} async connect() {} async end() {} async query(q) { const text = q.text || q; asked.push(text); return { rows: /pg_subscription s join pg_database/.test(text) ? [{ db: 'koott_next', here: 'koott' }] : /to_regclass/.test(text) ? [{ yes: false }] : [] }; } }
  const env = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://a:b@127.0.0.1:1/koott', OLD_DATABASE_URL: 'postgresql://a:b@127.0.0.1:1/old', COPY_LOGIN_URL: 'postgresql://koott_copy:0123456789abcdef@127.0.0.1:1/old' };
  expect(await copy({ argv: [word], env, out: (l) => lines.push(l), Client })).toBe(['status', 'compare'].includes(word) ? 2 : 1);
  expect(lines.at(-1)).toMatch(/goes into koott_next, not into koott\. Nothing was changed\..*with --next/);
  expect(asked.filter((q) => /drop|alter|insert|update|delete|truncate|create/i.test(q))).toEqual([]);
});

describe('copy.js start on staging without --next', () => {
  const MOCKED = ['production-upgrade/command', 'production-upgrade/rules', 'production-upgrade/check', 'migrate', 'database-copy/stuck', 'database-copy/state'].map((f) => `../scripts/${f}`);
  afterEach(() => { MOCKED.forEach((f) => jest.dontMock(f)); jest.resetModules(); });
  it.each([['another database', 0, true], ['the same one', 1, false]])('the database API reads %s', async (_, rowCount, refused) => {
    const lines = []; const asked = [];
    const was = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => [{ file_name: '0001.sql', applied_at: 'x' }] });
    let start;
    jest.resetModules();
    // Everything start looks at before it is in order, so only that one question is left.
    const real = (f) => jest.requireActual(f);
    jest.doMock('../scripts/production-upgrade/command', () => ({ ...real('../scripts/production-upgrade/command'), isUpgraded: async () => true }));
    jest.doMock('../scripts/production-upgrade/rules', () => ({ ...real('../scripts/production-upgrade/rules'), state: async () => [] }));
    jest.doMock('../scripts/production-upgrade/check', () => ({ ...real('../scripts/production-upgrade/check'), run: async () => 0 }));
    jest.doMock('../scripts/migrate', () => ({ ...real('../scripts/migrate'), run: async ({ out }) => { out('0 pending'); return 0; } }));
    jest.doMock('../scripts/database-copy/stuck', () => ({ ...real('../scripts/database-copy/stuck'), appliedTo: async () => null }));
    jest.doMock('../scripts/database-copy/state', () => ({ ...real('../scripts/database-copy/state'), readNew: async () => null, readOld: async () => ({}) }));
    start = require('../scripts/database-copy/copy').run;
    class Client {
      on() {} async connect() {} async end() {}
      async query(q) {
        const text = q.text || q; asked.push(text);
        if (/from public\.schema_migrations/.test(text)) return { rows: [], rowCount };
        if (/pg_has_role/.test(text)) return { rows: [{ yes: true, here: true }] };
        if (/to_regclass/.test(text)) return { rows: [{ yes: false }] };
        if (/wal_level/.test(text)) return { rows: [{ replica: true }] }; // the next question, which ends it here
        return { rows: [], rowCount: 0 };
      }
    }
    const at = (name) => `postgresql://a:0123456789abcdef@db.new.example:5432/${name}?sslmode=require`;
    const env = { KOOTT_ENV: 'staging', NODE_ENV: 'production', DATABASE_URL: at('koott'), FRESH_DATABASE_URL: at('koott_fresh'), OLD_DATABASE_URL: at('old'), COPY_LOGIN_URL: at('old').replace('a:', 'koott_copy:'), DATABASE_API_URL: 'http://rest.new.example:3000', DATABASE_API_KEY: 'k' };
    try { expect(await start({ argv: ['start'], env, out: (l) => lines.push(l), Client })).toBe(1); } finally { global.fetch = was; }
    expect(lines.at(-1)).toMatch(refused ? /reads another database than DATABASE_URL names/ : /is a read-only replica/);
    expect(asked.some((q) => /wal_level/.test(q))).toBe(!refused);
  });
});
