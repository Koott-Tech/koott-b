/**
 * Story 13.4a, requirement 3 (AD-18; CH-11, SF-15): koott-b/.env.example is generated from
 * config/env.js by `npm run env:example`. The committed file must be exactly what the command
 * writes; every setting is in it, required ones first, each with its purpose; secrets are
 * empty; .env stays git-ignored.
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { ROOT } = require('./support/envTestKit.cjs');

const loadEnv = () => require('../config/env');

describe('requirement 3: .env.example is generated from config/env.js', () => {
  it('the committed .env.example is what `npm run env:example` writes', () => {
    const committed = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    expect(committed).toBe(loadEnv().template());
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

  it('.env stays git-ignored and .env.example is tracked', () => {
    expect(execFileSync('git', ['check-ignore', '.env'], { cwd: ROOT, encoding: 'utf8' }).trim()).toBe('.env');
    expect(execFileSync('git', ['ls-files', '.env.example'], { cwd: ROOT, encoding: 'utf8' }).trim()).toBe('.env.example');
  });
});

