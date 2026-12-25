/**
 * Story 1.2, criterion 4: what may enter the koott-b image. .dockerignore is an allow-list,
 * the base image is pinned by version and digest, and nothing in the Dockerfile runs as root
 * or through a shell at start. `npm run check:image` checks a built image.
 */
const fs = require('fs');
const path = require('path');

const { IN_IMAGE, NOT_YET, LEFT_OUT } = require('../scripts/image-check/commands');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const rules = read('.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const dockerfile = read('Dockerfile');
/** The Dockerfile's instructions, comments out and continued lines joined: [['FROM', '…'], …]. */
const steps = dockerfile.replace(/^\s*#.*\n/gm, '').replace(/\\\n\s*/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean)
  .map((l) => [l.split(/\s+/)[0].toUpperCase(), l.replace(/^\S+\s+/, '')]);
const all = (name) => steps.filter(([n]) => n === name).map(([, rest]) => rest);

it('.dockerignore leaves everything out first, then names what goes in', () => {
  expect(rules[0]).toBe('*');
  const allowed = rules.filter((r) => r.startsWith('!')).map((r) => r.slice(1));
  // No whole folder and no bare wildcard: a new kind of file stays out.
  allowed.forEach((r) => expect(r).toMatch(/\.(js|json|sql|pdf|png|ttf)$/));
  // Everything but the code folders, name by name: nothing more, and nothing koott-b reads is left out.
  expect(allowed.filter((r) => !r.endsWith('/**/*.js')).sort()).toEqual([
    'assets/Certificate.png', 'assets/GreatVibes-Regular.ttf', 'assets/kalyana-couple-comparison-template.pdf', 'assets/koott-letterhead*.pdf', 'package-lock.json', 'package.json',
    'server.js', 'supabase/migrations/*.sql', 'templates/*.pdf', 'worker.js', ...IN_IMAGE, ...Object.keys(NOT_YET),
  ].sort());
  expect(rules.slice(rules.findLastIndex((r) => r.startsWith('!')) + 1)).toEqual(['**/__tests__', '**/*.test.js', '**/*.spec.js', '**/.*']);
});

it('every script stands in one list: in the image, or left out and why', () => {
  const out = Object.values(LEFT_OUT).flat();
  const inFolder = (dir) => fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? inFolder(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
  const scripts = inFolder('scripts');
  const named = (f) => [IN_IMAGE.includes(f), ...out.map((o) => (o.endsWith('/') ? f.startsWith(o) : f === o))].filter(Boolean).length;
  expect(scripts.filter((f) => /\.(js|mjs|cjs|sql|sh|json|txt)$/.test(f) && named(f) !== 1)).toEqual([]);
  // Nothing is named that is not there.
  expect([...IN_IMAGE, ...out].filter((f) => !fs.existsSync(path.join(__dirname, '..', f)))).toEqual([]);
});

it('every folder with code the API or the worker requires is allowed in', () => {
  const { runtimeFiles } = require('./support/envTestKit.cjs');
  const folders = new Set(runtimeFiles().filter((f) => f.includes(path.sep)).map((f) => f.split(path.sep)[0]));
  folders.forEach((f) => expect(rules).toContain(`!${f}/**/*.js`));
});

it('every file a script in the image requires exists and is allowed in', () => {
  const allowed = (file) => rules.some((r) => r === `!${file}` || (r.endsWith('/**/*.js') && file.endsWith('.js') && file.startsWith(r.slice(1, -'**/*.js'.length))));
  const scripts = rules.filter((r) => /^!scripts\/.*\.js$/.test(r)).map((r) => r.slice(1));
  const missing = scripts.flatMap((script) => [...read(script).matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map(([, to]) => {
    const file = path.join(path.dirname(script), to);
    const found = [file, `${file}.js`, path.join(file, 'index.js')].find((f) => allowed(f) && fs.existsSync(path.join(__dirname, '..', f)));
    return found ? null : `${script} -> ${to}`;
  })).filter(Boolean);
  expect(missing).toEqual([]);
});

it('the Dockerfile pins its one base image by version and digest', () => {
  const [first, ...rest] = all('FROM');
  expect(first).toMatch(/^node:26\.\d+\.\d+-[a-z]+-slim@sha256:[0-9a-f]{64} AS base$/);
  rest.forEach((l) => expect(l).toMatch(/^base\b/));
});

it('it starts node directly, as a user that is not root', () => {
  expect(all('USER')).toEqual(['1000:1000']); // one, so no later line takes root back
  expect(steps.findIndex(([n]) => n === 'USER')).toBeGreaterThan(steps.findLastIndex(([n]) => n === 'FROM'));
  expect(all('ENTRYPOINT')).toEqual(['[]']);
  expect(all('CMD')).toEqual(['["node", "server.js"]']);
});

it('it installs exactly the lock file, and copies only what .dockerignore lets in', () => {
  expect(all('RUN')).toEqual(['npm ci --omit=dev --ignore-scripts --no-audit --no-fund']);
  expect(all('COPY')).toEqual(['package.json package-lock.json ./', '--from=deps /app/node_modules ./node_modules', '. .']);
  expect(all('ADD')).toEqual([]);
});

it('no setting but NODE_ENV and the commit is in the image, and no other label', () => {
  expect(all('ENV')).toEqual(['NODE_ENV=production', 'GIT_COMMIT=$GIT_COMMIT']);
  expect(all('ARG')).toEqual(['GIT_COMMIT=""']);
  expect(all('LABEL')).toEqual(['org.opencontainers.image.revision=$GIT_COMMIT']);
});

it('the assessment letterheads are allowed in: without one, every report fails (story 5.1)', () => {
  ['utils/assessments/reportTheme.js', 'utils/assessments/reports.js'].flatMap((f) => read(f).match(/[\w-]+\.pdf/g)).forEach((pdf) => {
    expect(fs.existsSync(path.join(__dirname, '..', 'assets', pdf))).toBe(true);
    expect(rules.some((r) => path.matchesGlob(`assets/${pdf}`, r.slice(1)))).toBe(true);
  });
});
