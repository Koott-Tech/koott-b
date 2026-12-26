/**
 * GitHub runs the tests that measure time in a step of their own, without coverage and one at a time
 * (hari-dev-ci.yml). Here: no such file is left out of that step, and none is left out of both steps.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'hari-dev-ci.yml'), 'utf8');
const timed = scripts['test:timing'].match(/__tests__\S+/g);

/** It measures how long it waits for a mail server, up to 5 seconds. */
const WAITS = ['__tests__/mailServer.test.js'];

it('every test that measures what the program takes is in test:timing', () => {
  const measuring = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js') && f !== path.basename(__filename))
    .filter((f) => /performance\.now\(\)|threadCpuUsage|hrtime\.bigint\(\)|\bmsAt\b/.test(fs.readFileSync(path.join(__dirname, f), 'utf8')))
    .map((f) => `__tests__/${f}`);
  expect(timed).toEqual(measuring.filter((f) => !WAITS.includes(f)));
});

it('they run one at a time and without coverage, and a plain npm test still runs them', () => {
  expect(scripts['test:timing']).toMatch(/ --runInBand --coverage=false /);
  expect(scripts.test).not.toMatch(/ignore/i);
  expect(scripts['test:untimed']).toBe(`${scripts.test} --testPathIgnorePatterns /node_modules/ ${timed.join(' ')}`);
});

it('GitHub leaves out of the steps with coverage exactly what the step for time runs, and a red one stops the run', () => {
  const steps = yml.slice(yml.indexOf('- name: Backend tests with coverage (npm test)'), yml.indexOf('- name: Zone tests'));
  expect(steps).toContain('run: npm run test:untimed -- --ci\n');
  const money = yml.slice(yml.indexOf('- name: Money coverage'));
  expect(money).toContain('require("./package.json").scripts["test:timing"].match(/__tests__\\S+/g).join(" ")');
  expect(money).toContain('npm run test:money -- --ci --coverageReporters=json-summary --testPathIgnorePatterns /node_modules/ $timed\n');
  expect(steps).toMatch(/- name: Tests that measure time \(npm run test:timing\)\n +run: npm run test:timing -- --ci\n/);
  expect(steps).not.toMatch(/continue-on-error|\|\| true|\bif:/);
});
