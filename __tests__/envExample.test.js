/**
 * Story 13.4a, requirement 3 (AD-18; CH-11, SF-15): koott-b/.env.example is generated from
 * config/env.js by `npm run env:example`. Every setting is in it, required ones first, each with
 * its purpose; secrets are empty. The file is not published (koott-b 3215837: the repo is public
 * and the template is shared outside it), so it stays git-ignored like .env; a local copy, when
 * present, must be what the command writes.
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { ROOT } = require('./support/envTestKit.cjs');

const loadEnv = () => require('../config/env');

describe('requirement 3: .env.example is generated from config/env.js', () => {
  it('a local .env.example, when present, is what `npm run env:example` writes', () => {
    const file = path.join(ROOT, '.env.example');
    if (!fs.existsSync(file)) return;
    expect(fs.readFileSync(file, 'utf8')).toBe(loadEnv().template());
  });

  it('lists every setting, required ones first, each with its purpose; secrets are empty', () => {
    const { SETTINGS, template } = loadEnv();
    const text = template();
    const assigned = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((m) => ({ name: m[1], value: m[2] }));
    const listed = SETTINGS.filter((s) => s.template !== false);
    expect(assigned.map((a) => a.name).sort()).toEqual(listed.map((s) => s.name).sort());
    const required = listed.filter((s) => s.required).map((s) => s.name);
    expect(assigned.slice(0, required.length).map((a) => a.name)).toEqual(required);
    const secrets = new Set(listed.filter((s) => s.secret).map((s) => s.name));
    assigned.filter((a) => secrets.has(a.name)).forEach((a) => expect(a).toEqual({ name: a.name, value: '' }));
    listed.forEach((s) => expect(text).toContain(`# ${s.doc}`));
  });

  it('.env and .env.example stay git-ignored and untracked', () => {
    expect(execFileSync('git', ['check-ignore', '.env', '.env.example'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n')).toEqual(['.env', '.env.example']);
    expect(execFileSync('git', ['ls-files', '.env.example'], { cwd: ROOT, encoding: 'utf8' }).trim()).toBe('');
  });
});

