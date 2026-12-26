/** @jest-environment node */
/**
 * Story 10.2: what a person starts before the first release, against the made-up AWS of support/awsWorld.cjs.
 * No call leaves this process, and no image is built: the program is given both.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { run, WORK } = require('../deploy/release/once');
const images = require('../deploy/release/targets/images');
const { createAws } = require('./support/awsWorld.cjs');

const COMMIT = 'c'.repeat(40);
const SECRETS = { bootstrap: ['ADMIN_DATABASE_URL', 'DB_OWNER_PASSWORD', 'DB_AUTHENTICATOR_PASSWORD'], api: ['DATABASE_URL', 'JWT_SECRET', 'LISTING_WEBHOOK_SECRET'], fill: ['DEMO_USERS_PASSWORD'], task: ['FRESH_DATABASE_URL', 'OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'BACK_LOGIN_URL', 'SENDER_LOGIN_URL'] };
const { IN_IMAGE } = require('../scripts/image-check/commands');

function setUp(target = 'staging') {
  const w = createAws(target);
  w.role = 'a-person';
  w.outputs = [{ OutputKey: 'OnceRole', OutputValue: 'arn:aws:iam::x:role/once' }];
  for (const [place, all] of Object.entries(SECRETS)) all.forEach((name) => w.param(place, name, 'made-up-value', 'SecureString'));
  w.param('api', 'KOOTT_ENV', target); w.param('fill', 'LISTING_WEBHOOK_URL', 'https://api.staging.example/x');
  ['api', 'jobs', 'site'].forEach((app) => w.param('running', app, 'none'));
  w.services[`koott-${target}-rest`] = { serviceName: `koott-${target}-rest`, status: 'ACTIVE', desiredCount: 1, runningCount: 1 };
  for (const kind of ['first', 'fill']) w.images.set(`koott-b:${kind}-${COMMIT}`, `sha256:${kind}`);
  w.define(w.n.task, 'task', 'x@sha256:none', { environment: [{ name: 'KOOTT_ENV', value: target }, { name: 'TRUST_PROXY_HOPS', value: '2' }] });
  // Every service at 0, as before a first release; the scheduler of this made-up AWS must leave rest alone.
  for (const app of ['api', 'jobs', 'site']) delete w.services[w.n.services[app]];
  const rest = w.services[`koott-${target}-rest`];
  w.scheduler = () => {};
  w.lines = [];
  const once = (...argv) => run({ argv: [...argv, '--target', target, '--commit', COMMIT], call: w.callAs('a-person'), say: (l) => w.lines.push(l), sleep: w.sleep, now: () => w.time });
  const definition = () => [...w.definitions.values()].find((d) => d.family === w.n.once);
  return { w, once, definition, rest };
}
const started = (w) => w.calls.filter((c) => /run-task|register-task/.test(c));

it.each([
  ['bootstrap', 'first', ['node', 'scripts/bootstrap-database.js'], ['ADMIN_DATABASE_URL', 'DB_AUTHENTICATOR_PASSWORD', 'DB_OWNER_PASSWORD'], ['KOOTT_ENV', 'TRUST_PROXY_HOPS']],
  ['migrate', 'first', ['node', 'scripts/migrate.js'], ['DATABASE_URL', 'JWT_SECRET', 'KOOTT_ENV', 'LISTING_WEBHOOK_SECRET'], ['TRUST_PROXY_HOPS']],
  ['fill', 'fill', ['node', 'scripts/beta/fill.js'], ['DATABASE_URL', 'DEMO_USERS_PASSWORD', 'JWT_SECRET', 'KOOTT_ENV', 'LISTING_WEBHOOK_SECRET', 'LISTING_WEBHOOK_URL'], ['TRUST_PROXY_HOPS']],
])('%s runs its own command, with its own secrets by name and in a family of its own', async (what, image, command, secrets, environment) => {
  const { w, once, definition } = setUp();
  w.oneOff = () => ({ code: 0, out: 'line one\nline two' });
  expect(await once(what)).toBe(0);
  const d = definition();
  const [c] = d.containerDefinitions;
  expect([d.family, d.executionRoleArn, c.command, c.image.split('@')[1]]).toEqual(['koott-staging-once', 'arn:aws:iam::x:role/once', command, `sha256:${image}`]);
  expect([c.secrets.map((s) => s.name).sort(), c.environment.map((e) => e.name).sort()]).toEqual([secrets, environment]);
  expect(w.taskNetwork).toEqual({ subnets: ['subnet-1a'], securityGroups: ['sg-2b'], assignPublicIp: 'ENABLED' });
  expect(w.lines).toEqual(expect.arrayContaining(['  line one', '  line two', `${what} ended with exit code 0.`]));
  expect(IN_IMAGE.concat('scripts/beta/fill.js')).toContain(command[1]);
  expect(w.log.at(-1)).toBe('definition gone koott-staging-once:1');
  expect(JSON.stringify([d, w.lines])).not.toContain('made-up-value');
  expect(JSON.stringify(w.lines)).not.toMatch(/\d{12}/); // no account number on the screen
});

it('a release sees its own family unchanged', async () => {
  const { w, once } = setUp();
  const before = [...w.definitions.values()].filter((d) => d.family === w.n.task).length;
  await once('migrate');
  expect([...w.definitions.values()].filter((d) => d.family === w.n.task)).toHaveLength(before);
});

it('the exit code of the task is the one of the command, and the fill\'s 2 is explained', async () => {
  const { w, once } = setUp();
  w.oneOff = () => ({ code: 1, out: 'Refusing' });
  expect(await once('bootstrap')).toBe(1);
  w.oneOff = () => ({ code: 2, out: 'Filled.' });
  expect(await once('fill')).toBe(2);
  expect(w.lines.join('\n')).toContain('expected before the first release');
});

it.each([
  ['a password of the new logins is not stored', 'bootstrap', ({ w }) => w.params.delete('/koott/staging/bootstrap/DB_OWNER_PASSWORD'), /DB_OWNER_PASSWORD.*settings\.js/],
  ['the image is not stored', 'migrate', ({ w }) => w.images.delete(`koott-b:first-${COMMIT}`), /is not stored\. First: once\.js images/],
  ['there was a release', 'migrate', ({ w }) => w.param('running', 'api', 'koott-staging-api:7'), /There was a release already/],
  ['there was a release, so the database is there', 'bootstrap', ({ w }) => w.param('running', 'api', 'koott-staging-api:7'), /There was a release already/],
  ['the database API is off', 'fill', ({ rest }) => { rest.runningCount = 0; }, /DatabaseReady=yes, or wake/],
  ['another one runs', 'fill', ({ w }) => { w.begin(null, w.define(w.n.once, 'task', 'x@y')); }, /koott-staging-once still runs/],
  ['a one-off task of a release runs', 'migrate', ({ w }) => { w.begin(null, [...w.definitions.values()].find((d) => d.family === w.n.task).taskDefinitionArn); }, /koott-staging-task still runs/],
  ['a release has not ended', 'fill', ({ w }) => { w.files.set(`${w.n.records}/turns/000001.json`, JSON.stringify({ release: 'r1', seen: w.time, over: false })); }, /r1 has not ended/],
  ['the set-up is older', 'migrate', ({ w }) => { w.outputs = []; }, /has no OnceRole/],
])('nothing is started when %s', async (_, what, change, why) => {
  const s = setUp();
  change(s);
  expect(await s.once(what)).toBe(1);
  expect(s.w.lines).toEqual([expect.stringMatching(why)]);
  expect(started(s.w)).toEqual([]);
});

it.each([['bootstrap', 'bootstrap/ADMIN_DATABASE_URL'], ['bootstrap', 'bootstrap/DB_OWNER_PASSWORD'], ['bootstrap', 'bootstrap/DB_AUTHENTICATOR_PASSWORD'], ['migrate', 'api/DATABASE_URL'], ['fill', 'api/DATABASE_URL'], ['fill', 'fill/DEMO_USERS_PASSWORD'], ['fill', 'api/LISTING_WEBHOOK_SECRET']])('%s: %s stored as plain text starts nothing', async (what, at) => {
  const { w, once } = setUp();
  w.param(...at.split('/'), 'made-up-value', 'String');
  expect(await once(what)).toBe(1);
  expect([w.lines, started(w)]).toEqual([[expect.stringMatching(new RegExp(`${at} is stored as plain text`))], []]);
  expect(w.lines.join()).not.toContain('made-up-value');
});

it('production: never filled, and made and migrated only with the word of the user', async () => {
  const { w, once, definition } = setUp('production');
  for (const argv of [['fill', '--allow-production'], ['fill'], ...NEW.map(([what]) => what.split(' ')), ['bootstrap'], ['migrate']]) expect(await once(...argv)).toBe(1);
  expect(w.calls).toEqual([]);
  expect(await once('migrate', '--allow-production')).toBe(0);
  expect(definition().containerDefinitions[0].command).toEqual(['node', 'scripts/migrate.js', '--after-upgrade', '--allow-production']);
});

it.each([[['dance']], [['migrate', '--commit']], [['migrate', '--force']], [[]]])('an unknown word starts nothing: %j', async (argv) => {
  const said = [];
  expect(await run({ argv, say: (l) => said.push(l), call: () => { throw new Error('called'); } })).toBe(1);
  expect(said).toEqual([expect.stringMatching(/^Refused/)]);
});

it('a task that takes too long is left running, and said so', async () => {
  const { w, once } = setUp();
  w.oneOff = () => ({ never: true, code: 0, out: '' });
  expect(await once('bootstrap')).toBe(1);
  expect(w.lines.join('\n')).toContain('NOT stopped');
  expect(w.calls).not.toContain('ecs stop-task');
});

/** Every command for the database production is copied into: what runs, with which secrets from where, started by which role. */
const [ADMIN, OWN, SECOND] = [['ADMIN_DATABASE_URL', 'bootstrap/ADMIN_DATABASE_URL'], ['DATABASE_URL', 'api/DATABASE_URL'], ['FRESH_DATABASE_URL', 'task/FRESH_DATABASE_URL']];
const [OLD, LOGIN] = [['OLD_DATABASE_URL', 'task/OLD_DATABASE_URL'], ['COPY_LOGIN_URL', 'task/COPY_LOGIN_URL']];
const BACK = ['BACK_LOGIN_URL', 'task/BACK_LOGIN_URL'];
const NEW = [
  ['bootstrap-fresh', ['scripts/bootstrap-database.js'], [ADMIN], 'once'],
  ['rebuild', ['scripts/production-upgrade/rebuild.js'], [OWN], 'once'],
  ['upgrade', ['scripts/production-upgrade/upgrade.js'], [OWN], 'once'],
  ['rights', ['scripts/database-copy/rights.js', '--database=koott'], [ADMIN], 'once'],
  ['back-rights', ['scripts/database-copy/backRights.js', '--database=koott'], [ADMIN, BACK], 'once'],
  ['back-rights-away', ['scripts/database-copy/backRights.js', '--database=koott', '--away'], [ADMIN], 'once'],
  ['make-next', ['scripts/database-copy/nextDatabase.js'], [ADMIN, OWN], 'once'],
  ['migrate-fresh', ['scripts/migrate.js', '--only', 'koott_fresh'], [['DATABASE_URL', 'task/FRESH_DATABASE_URL']], 'x'],
  ['check', ['scripts/production-upgrade/check.js'], [OWN, SECOND], 'x'],
  ['copy status', ['scripts/database-copy/copy.js', 'status'], [OLD, OWN], 'x'],
  ['copy start', ['scripts/database-copy/copy.js', 'start'], [OLD, OWN, LOGIN, SECOND], 'x'],
  ['copy compare sessions', ['scripts/database-copy/copy.js', 'compare', 'sessions'], [OLD, OWN], 'x'],
  ['copy repair sessions * --yes --by=AB', ['scripts/database-copy/copy.js', 'repair', 'sessions', '*', '--yes', '--by=AB'], [OLD, OWN], 'x'],
];
describe('the database production is copied into', () => {
  const only = (s) => s.w.param('release', 'database-copy', 'on');
  it.each(NEW)('%s: its command, only its own secrets, and the role that may read them', async (what, command, secrets, role) => {
    const s = setUp('production');
    if (what === 'copy start') only(s);
    expect(await s.once(...what.split(' '), '--allow-production')).toBe(0);
    const d = s.definition(); const [c] = d.containerDefinitions;
    expect(c.command).toEqual(['node', ...command, '--allow-production']);
    expect(IN_IMAGE).toContain(command[0]);
    expect(c.secrets.map((x) => [x.name, x.valueFrom]).sort()).toEqual(secrets.map(([name, at]) => [name, `/koott/production/${at}`]).sort());
    expect(d.executionRoleArn).toMatch(new RegExp(`role/${role}$`));
    // What each role may read (infra/lib/services.js): nothing else would start.
    c.secrets.forEach((x) => expect(x.valueFrom).toMatch(role === 'once' ? /\/(api|bootstrap)\/|\/task\/BACK_LOGIN_URL$/ : /\/(api|task)\//));
    expect(c.environment.map((e) => `${e.name}=${e.value}`)).toEqual(['KOOTT_ENV=production', 'TRUST_PROXY_HOPS=2', ...(what === 'bootstrap-fresh' ? ['DB_NAME=koott_fresh'] : [])]);
    expect(JSON.stringify([d, s.w.lines])).not.toContain('made-up-value');
  });
  it.each(NEW.filter(([what]) => !/-fresh$|^back-rights|^make-next/.test(what)))('%s: nothing is started after a release', async (what) => {
    const s = setUp('production');
    only(s); s.w.param('running', 'api', 'koott-production-api:7');
    expect(await s.once(...what.split(' '), '--allow-production')).toBe(1);
    expect(started(s.w)).toEqual([]);
  });
  describe.each([
    ['migrate-fresh', ['scripts/migrate.js', '--only', 'koott_fresh'], [['DATABASE_URL', 'task/FRESH_DATABASE_URL']], 'x', []],
    ['back-rights', ['scripts/database-copy/backRights.js', '--database=koott'], [ADMIN, BACK], 'once', []],
    ['back-rights-away', ['scripts/database-copy/backRights.js', '--database=koott', '--away'], [ADMIN], 'once', []],
    ['bootstrap-fresh', ['scripts/bootstrap-database.js'], [ADMIN], 'once', ['DB_NAME=koott_fresh']],
    ['make-next', ['scripts/database-copy/nextDatabase.js'], [ADMIN, OWN], 'once', []],
  ])('%s after a release, and while the copy runs', (what, command, secrets, role, settings) => {
    const LAST = 'd'.repeat(40);
    const after = (records, commit = LAST) => {
      const s = setUp('production'); if (what !== 'make-next') only(s); // that one is for the time between two copies
      s.w.param('running', 'api', 'koott-production-api:7');
      s.w.images.set(`koott-b:${LAST}`, 'sha256:last'); s.w.images.set(`koott-b:${COMMIT}`, 'sha256:before');
      records.forEach((r, i) => s.w.files.set(`${s.w.n.records}/releases/r${i}.json`, JSON.stringify({ id: `r${i}`, ...r })));
      const lines = [];
      return run({ argv: [what, '--target', 'production', '--commit', commit, '--allow-production'], call: s.w.callAs('a-person'), say: (l) => lines.push(l), sleep: s.w.sleep, now: () => s.w.time }).then((code) => ({ code, lines, s }));
    };
    const good = (commit, id, more = {}) => ({ kind: 'release', state: 'good', images: { api: { ref: `koott-b:${commit}`, id, commit } }, steps: [{ step: 'The database changes', seconds: 3 }], ...more });
    it.each([['good', {}], ['that went back, because the changes stay', { state: 'went back' }], ['that stopped after a warning', { state: 'went back', steps: [{ step: 'The database changes' }], warnings: ['KOOTT_FRESH IS BEHIND. koott has every database change'] }], ['that says so itself', { state: 'went back', steps: [{ step: 'The database changes' }], changesWentIn: true }]])('runs with the image of the last release %s', async (_, more) => {
      const { code, s } = await after([good(COMMIT, 'sha256:before'), good(LAST, 'sha256:last', more), { kind: 'back', state: 'good', images: { api: { commit: COMMIT } }, steps: [] }]);
      expect(code).toBe(0);
      const [c] = s.definition().containerDefinitions;
      expect([c.image.split('@')[1], c.command, c.secrets]).toEqual(['sha256:last', ['node', ...command, '--allow-production'], secrets.map(([name, at]) => ({ name, valueFrom: `/koott/production/${at}` }))]);
      expect(s.definition().executionRoleArn).toMatch(new RegExp(`role/${role}$`));
      expect(c.environment.map((e) => `${e.name}=${e.value}`)).toEqual(['KOOTT_ENV=production', 'TRUST_PROXY_HOPS=2', ...settings]);
    });
    it('release A, release B, back to A with a warning about posts: B is still the one whose changes are in', async () => {
      const back = { kind: 'back', state: 'good', images: { api: { ref: `koott-b:${COMMIT}`, id: 'sha256:before', commit: COMMIT } }, steps: [], warnings: ['NO POST IS ON THE SITE. The API answers'] };
      const all = [good(COMMIT, 'sha256:before', { warnings: back.warnings }), good(LAST, 'sha256:last', { warnings: back.warnings }), back];
      expect((await after(all)).code).toBe(0);
      const old = await after(all, COMMIT);
      expect([old.code, old.lines]).toEqual([1, [expect.stringContaining(`Say --commit ${LAST}`)]]);
    });
    it.each([
      ['another commit', [good(COMMIT, 'sha256:before'), good(LAST, 'sha256:last')], COMMIT, new RegExp(`the release r1\\. Say --commit ${LAST}`)],
      ['no record', [], LAST, /No release here has a record/],
      ['another image of that name', [good(LAST, 'sha256:other')], LAST, /not the one that was released/],
    ])('and with no other: %s', async (_, records, commit, why) => {
      const { code, lines, s } = await after(records, commit);
      expect([code, lines, started(s.w)]).toEqual([1, [expect.stringMatching(why)], []]);
    });
  });
  it.each(['bootstrap', 'rebuild', 'upgrade', 'migrate', 'make-next'])('%s: nothing is started while the copy runs', async (what) => {
    const s = setUp('production'); only(s);
    expect(await s.once(what, '--allow-production')).toBe(1);
    expect([s.w.lines, started(s.w)]).toEqual([[expect.stringMatching(/says that the database copy runs/)], []]);
  });
  it.each(['start', 'again'])('copy %s waits until a release would know of the copy', async (what) => {
    const s = setUp('production');
    expect(await s.once('copy', what, '--allow-production')).toBe(1);
    expect([s.w.lines, started(s.w)]).toEqual([[expect.stringMatching(/is not "on"/)], []]);
  });
  it('a login stored as plain text, or not at all, starts nothing', async () => {
    const s = setUp('production');
    s.w.param('bootstrap', 'ADMIN_DATABASE_URL', 'made-up-value', 'String');
    expect(await s.once('rights', '--allow-production')).toBe(1);
    s.w.params.delete('/koott/production/bootstrap/ADMIN_DATABASE_URL');
    expect(await s.once('rights', '--allow-production')).toBe(1);
    expect(s.w.lines).toEqual([expect.stringMatching(/stored as plain text/), expect.stringMatching(/is not stored\. When, and by whom/)]);
    expect(started(s.w)).toEqual([]);
  });

  it.each([
    ['', /After copy say one of/], ['open', /After copy say one of/], ['razorpay-holds 1', /After copy say one of/], ['status x', /takes no name/], ['status --yes', /does not take/],
    ['start --old-system-leads-again', /does not take/], ['repair a b c', /takes 2 name/], ['repair postgresql://u:made-up-word@h/x 1', /does not take/],
  ])('copy %s: refused before AWS is asked, and nothing of it repeated', async (words, why) => {
    const s = setUp('production'); only(s);
    expect(await s.once('copy', ...words.split(' ').filter(Boolean), '--allow-production')).toBe(1);
    expect([s.w.lines, s.w.calls]).toEqual([[expect.stringMatching(why)], []]);
    expect(s.w.lines.join()).not.toContain('made-up-word');
  });

  const left = async (what, code, stored = SECRETS.bootstrap, released = false) => {
    const s = setUp('production');
    if (released) {
      s.w.param('running', 'api', 'koott-production-api:7'); s.w.images.set(`koott-b:${COMMIT}`, 'sha256:last');
      s.w.files.set(`${s.w.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: `koott-b:${COMMIT}`, id: 'sha256:last', commit: COMMIT } }, steps: [{ step: 'The database changes', seconds: 3 }] }));
    }
    s.w.oneOff = () => ({ code, out: 'x' });
    SECRETS.bootstrap.filter((n) => !stored.includes(n)).forEach((n) => s.w.params.delete(`/koott/production/bootstrap/${n}`));
    await s.once(what, '--allow-production');
    const at = s.w.lines.findIndex((l) => l.startsWith(`${what} ended`));
    return s.w.lines.slice(at + 1).join('\n');
  };
  it('at the end it says what of the admin\'s is still stored, and what has to go now', async () => {
    expect(await left('bootstrap', 1)).toMatch(/^Still stored .*ADMIN_DATABASE_URL, DB_AUTHENTICATOR_PASSWORD, DB_OWNER_PASSWORD\. .*until bootstrap has ended with 0\.$/);
    expect(await left('bootstrap', 0)).toMatch(/^Still stored .*: ADMIN_DATABASE_URL\. .*until rights has ended with 0.*\nDELETE NOW.*DB_AUTHENTICATOR_PASSWORD, .*DB_OWNER_PASSWORD\.$/);
    expect(await left('upgrade', 0, ['ADMIN_DATABASE_URL'])).toMatch(/^Still stored [^\n]*$/);
    expect(await left('rights', 1, ['ADMIN_DATABASE_URL'])).toMatch(/^Still stored [^\n]*$/);
    for (const what of ['rights', 'migrate', 'check']) expect(await left(what, 0, ['ADMIN_DATABASE_URL'])).toMatch(/^DELETE NOW.*bootstrap\/ADMIN_DATABASE_URL\. Then have Secrets Manager change the admin's password at once\.$/);
    expect(await left('migrate', 0, [])).toBe('');
  });
  it('after a release the admin\'s address is there for bootstrap-fresh alone, and goes right after it', async () => {
    expect(await left('bootstrap-fresh', 0, ['ADMIN_DATABASE_URL'])).toMatch(/^Still stored [^\n]*until rights has ended with 0[^\n]*$/);
    expect(await left('bootstrap-fresh', 0, ['ADMIN_DATABASE_URL'], true)).toMatch(/^DELETE NOW[^\n]*bootstrap\/ADMIN_DATABASE_URL\. Then have Secrets Manager change the admin's password at once\.$/);
    expect(await left('bootstrap-fresh', 1, ['ADMIN_DATABASE_URL'], true)).toMatch(/^Still stored [^\n]*ADMIN_DATABASE_URL\. It is needed until bootstrap-fresh has ended with 0\.$/);
    expect(await left('migrate-fresh', 0, ['ADMIN_DATABASE_URL'], true)).toMatch(/^DELETE NOW[^\n]*$/);
  });
  it('make-next takes no name of a database, and its admin\'s address goes when it has ended well', async () => {
    const s = setUp('production');
    for (const word of ['koott', '--database=koott', '--only']) expect(await s.once('make-next', word, '--allow-production')).toBe(1);
    expect(await s.once('make-next')).toBe(1);
    expect(s.w.calls).toEqual([]);
    expect(await left('make-next', 1, ['ADMIN_DATABASE_URL'], true)).toMatch(/^Still stored [^\n]*until make-next has ended with 0\.$/);
    expect(await left('make-next', 0, ['ADMIN_DATABASE_URL'], true)).toMatch(/^DELETE NOW[^\n]*change the admin's password at once\.$/);
  });
  it.each(['back-rights', 'back-rights-away'])('%s says when the admin\'s address may go, before a release and after one', async (what) => {
    const one = ['ADMIN_DATABASE_URL'];
    expect(await left(what, 0, one)).toMatch(/^Still stored [^\n]*until rights has ended with 0/);
    expect(await left(what, 1, one, true)).toMatch(new RegExp(`^Still stored [^\\n]*ADMIN_DATABASE_URL\\. It is needed until ${what} has ended with 0\\.$`));
    const said = await left(what, 0, one, true);
    expect(said).toMatch(/^DELETE NOW[^\n]*ADMIN_DATABASE_URL\. Then have Secrets Manager change the admin's password at once\./);
    expect(/back-rights-away needs it once more, with the new password, after back\.js end/.test(said)).toBe(what === 'back-rights');
  });
  it('back-rights takes no free word, and starts nothing without the login of the feed', async () => {
    for (const words of [['back-rights', '--away'], ['back-rights', 'x'], ['back-rights-away', '--database=x'], ['back-rights']]) {
      const s = setUp('production');
      expect(await s.once(...words, ...(words.length > 1 ? ['--allow-production'] : []))).toBe(1);
      expect([s.w.lines, s.w.calls]).toEqual([[expect.stringMatching(/^Refused: (Unknown argument|In production only the user)/)], []]);
    }
    const s = setUp('production');
    s.w.params.delete('/koott/production/task/BACK_LOGIN_URL');
    expect(await s.once('back-rights', '--allow-production')).toBe(1);
    expect([s.w.lines, started(s.w)]).toEqual([[expect.stringMatching(/task\/BACK_LOGIN_URL is not stored/)], []]);
    expect(await s.once('back-rights-away', '--allow-production')).toBe(0); // it needs the admin's address alone
  });
  it('and says so when it cannot be looked at', async () => {
    const s = setUp('production');
    s.w.oneOff = () => { s.w.lost = true; return { code: 0, out: 'x' }; };
    const call = s.w.callAs('a-person');
    const lines = [];
    const code = await run({ argv: ['rights', '--target', 'production', '--commit', COMMIT, '--allow-production'], sleep: s.w.sleep, now: () => s.w.time, say: (l) => lines.push(l),
      call: async (service, op, input) => { if (s.w.lost && service === 'ssm') throw new Error('refused (ExpiredToken)'); return call(service, op, input); } });
    expect([code, lines.at(-1)]).toEqual([0, expect.stringMatching(/^NOT KNOWN whether .*ExpiredToken/)]);
  });
});

describe('one of each email, to the mailbox koott-b sends from', () => {
  const MAIL = { EMAIL_USER: 'String', EMAIL_PASSWORD: 'SecureString', FRONTEND_URL: 'String', SMTP_HOST: 'String', EMAILS_OFF: 'String' };
  const OTHERS = ['SMTP_PASS', 'SMTP_USER', 'RAZORPAY_KEY_SECRET', 'COMPANY_ADMIN_EMAIL'];
  const withMail = (target = 'production') => {
    const s = setUp(target);
    Object.entries(MAIL).forEach(([name, type]) => s.w.param('api', name, 'made-up-value', type));
    OTHERS.forEach((name) => s.w.param('api', name, 'made-up-value', 'SecureString'));
    return s;
  };
  const release = (s) => {
    s.w.param('running', 'api', 'koott-production-api:7'); s.w.param('release', 'database-copy', 'on'); s.w.images.set(`koott-b:${COMMIT}`, 'sha256:last');
    s.w.files.set(`${s.w.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: `koott-b:${COMMIT}`, id: 'sha256:last', commit: COMMIT } }, steps: [{ step: 'The database changes', seconds: 3 }] }));
  };
  it.each([['before the first release', () => {}, 'sha256:first'], ['after one, while the copy runs', release, 'sha256:last']])('%s: a fixed command, with the settings of email that are stored and no other', async (_, make, image) => {
    const s = withMail(); make(s);
    s.w.oneOff = () => ({ code: 0, out: '59 of 59 were sent.' });
    expect(await s.once('emails', '--allow-production')).toBe(0);
    const d = s.definition(); const [c] = d.containerDefinitions;
    expect([c.image.split('@')[1], c.command]).toEqual([image, ['node', 'scripts/make-emails.js', 'send', '--to-ourselves', '--allow-production']]);
    expect(IN_IMAGE).toContain(c.command[1]);
    expect(d.executionRoleArn).toMatch(/role\/once$/);
    expect(c.secrets.map((x) => [x.name, x.valueFrom]).sort()).toEqual(Object.keys(MAIL).map((name) => [name, `/koott/production/api/${name}`]).sort());
    expect(c.environment.map((e) => `${e.name}=${e.value}`)).toEqual(['KOOTT_ENV=production', 'TRUST_PROXY_HOPS=2']);
    expect(s.w.lines).toEqual(expect.arrayContaining(['  59 of 59 were sent.', 'emails ended with exit code 0.']));
    expect(JSON.stringify([d, s.w.lines])).not.toContain('made-up-value');
  });
  it('it may get every setting the emails and their way out read, and no secret but the password', () => {
    const { SETTINGS } = require('../config/env');
    const { names } = WORK.emails;
    const read = ['utils/emailService.js', 'utils/mailServer.js'].flatMap((f) => [...fs.readFileSync(path.join(__dirname, '..', f), 'utf8').matchAll(/\benv\.([A-Z_]+)/g)].map((m) => m[1]));
    // Staff's own addresses: every email goes to the one mailbox.
    expect([...new Set(read)].filter((n) => !names.includes(n))).toEqual(['COMPANY_ADMIN_EMAIL']);
    expect(names.filter((n) => SETTINGS.find((x) => x.name === n).secret)).toEqual(['EMAIL_PASSWORD']);
  });
  it.each([1, 2])('exit code %s of the script is its own', async (code) => {
    const s = withMail(); s.w.oneOff = () => ({ code, out: 'x' });
    expect(await s.once('emails', '--allow-production')).toBe(code);
  });
  it.each([
    ['without the word of the user', 'production', [], /only the user starts this/],
    ['with an address', 'production', ['--to=a@koott.test', '--allow-production'], /^Refused: Unknown argument/],
    ['with another word', 'production', ['x', '--allow-production'], /^Refused: Unknown argument/],
    ['on the beta', 'staging', [], /sends no email/],
  ])('refused before AWS is asked: %s', async (_, target, words, why) => {
    const s = withMail(target);
    expect(await s.once('emails', ...words)).toBe(1);
    expect([s.w.lines, s.w.calls]).toEqual([[expect.stringMatching(why)], []]);
  });
  it.each([
    ['the login is not stored', (w) => w.params.delete('/koott/production/api/EMAIL_USER'), /production\/api\/: EMAIL_USER\. When, and by whom/],
    ['its password is stored as plain text', (w) => w.param('api', 'EMAIL_PASSWORD', 'made-up-value', 'String'), /EMAIL_PASSWORD is stored as plain text/],
  ])('nothing is started when %s', async (_, change, why) => {
    const s = withMail(); change(s.w);
    expect(await s.once('emails', '--allow-production')).toBe(1);
    expect([s.w.lines, started(s.w)]).toEqual([[expect.stringMatching(why)], []]);
  });
  it('the admin\'s address is not called done with before rights, and is after a release', async () => {
    const s = withMail();
    await s.once('emails', '--allow-production');
    expect(s.w.lines.join('\n')).toMatch(/Still stored [^\n]*ADMIN_DATABASE_URL\. It is needed until rights/);
    release(s);
    for (const code of [0, 1]) {
      s.w.oneOff = () => ({ code, out: 'x' }); s.w.lines.length = 0;
      await s.once('emails', '--allow-production');
      expect(s.w.lines.at(-1)).toMatch(/^DELETE NOW.*ADMIN_DATABASE_URL/);
    }
  });
});

describe('the two images', () => {
  const build = (made) => ({
    buildApi: ({ ref }) => made.push(`api ${ref.split('-').slice(0, 2).join('-')}`), buildFill: ({ from, ref }) => made.push(`${ref.slice(8, 12)} on ${from.slice(8, 13)}`),
    inspect: () => ({ Config: { Labels: { 'org.opencontainers.image.revision': COMMIT } }, Os: 'linux', Architecture: 'arm64' }), mustBe: images.mustBe, push: async (_, ref) => { made.push(`push ${ref.slice(8, 13)}`); },
  });
  const store = async (w, target, made) => run({ argv: ['images', '--target', target, '--commit', COMMIT], call: w.callAs('a-person'), say: () => {}, build: build(made) });
  it('are made in order, and neither has the name of the plain commit, which would stop its release', async () => {
    const { w } = setUp(); w.images.clear();
    const made = [];
    expect(await store(w, 'staging', made)).toBe(0);
    expect(made).toEqual(['api koott-b:first', 'push first', 'api koott-b:first', 'fill on first', 'push fill-']);
  });
  it('production gets no image that fills', async () => {
    const { w } = setUp('production'); w.images.clear();
    const made = [];
    expect(await store(w, 'production', made)).toBe(0);
    expect(made.join()).not.toContain('fill');
  });
  it('one that is stored is left alone', async () => { const { w } = setUp(); const made = []; expect([await store(w, 'staging', made), made]).toEqual([0, []]); });
  it('a commit that does not say what fills the beta gives no fill image', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-fill-'));
    try {
      const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' }).trim();
      fs.mkdirSync(path.join(dir, 'scripts/image-check'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'scripts/image-check/commands.js'), 'module.exports = {};');
      git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'x');
      expect(() => images.buildFill({ repo: dir, commit: git('rev-parse', 'HEAD'), from: 'x', ref: 'y' })).toThrow('does not say what fills the beta');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
