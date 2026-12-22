/**
 * Story 1.2, criterion 4: what may enter the koott-b image. .dockerignore is an allow-list,
 * the base image is pinned by version and digest, and nothing in the Dockerfile runs as root
 * or through a shell at start. `npm run check:image` checks a built image.
 */
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const rules = read('.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const dockerfile = read('Dockerfile');

it('.dockerignore leaves everything out first, then names what goes in', () => {
  expect(rules[0]).toBe('*');
  const allowed = rules.filter((r) => r.startsWith('!')).map((r) => r.slice(1));
  // No whole folder and no bare wildcard: a new kind of file stays out.
  allowed.forEach((r) => expect(r).toMatch(/\.(js|json|sql|pdf|png|ttf)$/));
  expect(allowed.filter((r) => /^(data|supabase|scripts|__tests__|coverage)\b/.test(r)).sort())
    .toEqual(['scripts/bootstrap-database.js', 'scripts/healthcheck.js', 'scripts/list-missing-prices.js', 'scripts/migrate.js', 'supabase/migrations/*.sql']);
  expect(rules.slice(rules.findLastIndex((r) => r.startsWith('!')) + 1)).toEqual(['**/__tests__', '**/*.test.js', '**/*.spec.js', '**/.*']);
});

it('every folder with code the API or the worker requires is allowed in', () => {
  const { runtimeFiles } = require('./support/envTestKit.cjs');
  const folders = new Set(runtimeFiles().filter((f) => f.includes(path.sep)).map((f) => f.split(path.sep)[0]));
  folders.forEach((f) => expect(rules).toContain(`!${f}/**/*.js`));
});

it('every file a script in the image requires exists and is allowed in', () => {
  const allowed = (file) => rules.some((r) => r === `!${file}` || (r.endsWith('/**/*.js') && file.endsWith('.js') && file.startsWith(r.slice(1, -'**/*.js'.length))));
  const scripts = rules.filter((r) => r.startsWith('!scripts/')).map((r) => r.slice(1));
  const missing = scripts.flatMap((script) => [...read(script).matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map(([, to]) => {
    const file = path.join(path.dirname(script), to);
    const found = [file, `${file}.js`, path.join(file, 'index.js')].find((f) => allowed(f) && fs.existsSync(path.join(__dirname, '..', f)));
    return found ? null : `${script} -> ${to}`;
  })).filter(Boolean);
  expect(missing).toEqual([]);
});

it('the Dockerfile pins its one base image by version and digest', () => {
  const from = dockerfile.match(/^FROM .*$/gm);
  expect(from[0]).toMatch(/^FROM node:26\.\d+\.\d+-[a-z]+-slim@sha256:[0-9a-f]{64} AS base$/);
  from.slice(1).forEach((l) => expect(l).toMatch(/^FROM base\b/));
});

it('it starts node directly, as a user that is not root', () => {
  expect(dockerfile).toMatch(/^USER [1-9]\d*:[1-9]\d*$/m);
  expect(dockerfile).toMatch(/^ENTRYPOINT \[\]$/m);
  expect(dockerfile).toMatch(/^CMD \["node", "server\.js"\]$/m);
});
