/**
 * Story 1.2, criterion 4: the rules `npm run check:image` judges an image by
 * (scripts/image-check/contents.js), and that no setting can make a container pass for Jest.
 * Every secret below is made up.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ownLayers, badFiles, missingFiles, notYet, secretsIn } = require('../scripts/image-check/contents');
const { IN_IMAGE, NOT_YET } = require('../scripts/image-check/commands');
const { ROOT, REQUIRED_OK, runtimeFiles } = require('./support/envTestKit.cjs');

describe('files', () => {
  it('a layer of ours holds what .dockerignore names, in /app, and nothing else', () => {
    expect(badFiles(['app/server.js', 'app/config/env.js', 'app/templates/template.pdf', 'app/node_modules/pg/README.md'], true)).toEqual([]);
    // Two public lists of signers, by name. Any other certificate or key stays out.
    expect(badFiles(['app/certs/rds-global-bundle.pem', 'app/certs/supabase-root-2021.crt', 'app/certs/client.pem', 'app/certs/client.crt'], true)).toEqual(['app/certs/client.pem', 'app/certs/client.crt']);
    ['home/node/key.pem', 'srv/dump.sql', 'app/data/rows.json', 'app/__tests__/a.js', 'app/utils/a.test.js', 'app/.env', 'app/node_modules/x/.env']
      .forEach((f) => expect([f, badFiles([f], true)]).toEqual([f, [f]]));
  });

  it('a script the image needs and does not have is named', () => {
    const names = ['app/server.js', ...IN_IMAGE.map((f) => `app/${f}`)];
    expect(badFiles(names, true)).toEqual([]);
    expect(missingFiles(names)).toEqual([]);
    expect(missingFiles(names.filter((f) => !f.endsWith('setListingWebhook.js')))).toEqual(['scripts/setListingWebhook.js']);
  });

  it('one that is made later is told as missing, and is no fault either way', () => {
    const made = { 'data/x.json': 'some command makes it' };
    expect([notYet([], made), notYet(['app/data/x.json'], made)]).toEqual([['data/x.json: some command makes it'], []]);
    // The list of our own files (story 8.3): demanded once it is here, told until then.
    const here = fs.existsSync(path.join(ROOT, 'data/wix-files.json'));
    expect([IN_IMAGE.includes('data/wix-files.json'), 'data/wix-files.json' in NOT_YET]).toEqual([here, !here]);
    expect(badFiles(['app/data/wix-files.json'], true)).toEqual([]);
  });

  it('a file deleted by a later layer is named, not passed over', () => {
    expect(badFiles(['app/.wh..env'], true)).toEqual(['app/.env (deleted, still in an earlier layer)']);
  });

  it('the Node image\'s own layers may hold its system files, but no .env or key', () => {
    expect(badFiles(['etc/passwd', 'var/lib/.wh.x', 'usr/local/lib/node_modules/npm/.npmrc'], false)).toEqual([]);
    expect(badFiles(['root/.ssh/id_rsa'], false)).toEqual(['root/.ssh/id_rsa']);
  });

  it('our layers are those after the Node image\'s last step', () => {
    const history = [{ created_by: 'RUN x' }, { created_by: 'CMD ["node"]', empty_layer: true }, { created_by: 'WORKDIR /app' }, { created_by: 'ENV A=b', empty_layer: true }, { created_by: 'COPY . .' }];
    expect(ownLayers(history)).toEqual([false, true, true]);
    expect(ownLayers([{ created_by: 'COPY . .' }])).toBeNull();
  });
});

describe('secrets written in the code', () => {
  const RANDOM = 'q7Zt0Kd9sWb3Xn5Lr2Vy8Hc4Mj6Pf1Ga';
  it.each([
    ["JWT_SECRET: 'hunter2-hunter2'"],
    ["const secret = env.JWT_SECRET || 'changeme';"],
    ["process.env['JWT_SECRET'] = \"changeme\";"],
    ["const jwtSecret = 'my-made-up-jwt-key';"],
    ["password: 'Made-Up-Passw0rd'"],
    [`module.exports = '${RANDOM}';`],
    ["const k = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822c';"],
  ])('%s', (line) => {
    expect(secretsIn('app/config/x.js', `// a file\n${line}\n`)).not.toEqual([]);
  });

  it('a public fingerprint is known by its whole value only', () => {
    expect(secretsIn('app/scripts/x.js', "const k = 'a5e9af9eb90472199c2b5ab391c98f72';\n")).toEqual([]);
    expect(secretsIn('app/scripts/x.js', "const k = 'a5e9af9eb90472199c2b5ab391c98f73';\n")).toEqual(['a random key written in the code']);
  });

  it('nothing in today\'s code is taken for one', () => {
    const migrations = fs.readdirSync(path.join(ROOT, 'supabase/migrations')).filter((f) => f.endsWith('.sql')).map((f) => `supabase/migrations/${f}`);
    const files = [...runtimeFiles(), ...migrations, ...IN_IMAGE, 'package.json', 'package-lock.json'];
    expect(files.flatMap((f) => secretsIn(`app/${f}`, fs.readFileSync(path.join(ROOT, f), 'utf8')).map((kind) => `${f}: ${kind}`))).toEqual([]);
  });
});

// Under Jest server.js skips its settings check and its stop handler. JEST_WORKER_ID once decided it.
// LOG_LEVEL=silent once hid the one line that says why.
it.each([['server.js', 'JWT_SECRET'], ['worker.js', 'DATABASE_URL']])('LOG_LEVEL=silent: %s without %s still says so, and nothing else', (file, name) => {
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), file], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...REQUIRED_OK, PATH: process.env.PATH, KOOTT_ENV: 'local', [name]: '', LOG_LEVEL: 'silent' },
  });
  expect(r.status).toBe(1);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  expect(lines).toEqual([expect.objectContaining({ level: 'fatal', settings: [name], msg: expect.stringContaining(name) })]);
  Object.entries(REQUIRED_OK).filter(([k]) => /SECRET|KEY/.test(k)).forEach(([, value]) => expect(r.stdout + r.stderr).not.toContain(value));
});

it.each(['production', 'test'])('NODE_ENV=%s with JEST_WORKER_ID set: server.js still stops without JWT_SECRET', (NODE_ENV) => {
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'server.js'], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...REQUIRED_OK, PATH: process.env.PATH, NODE_ENV, KOOTT_ENV: 'local', JWT_SECRET: '', JEST_WORKER_ID: '1' },
  });
  expect(r.status).toBe(1);
  expect(r.stdout).toContain('JWT_SECRET');
});
