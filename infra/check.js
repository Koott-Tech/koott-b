#!/usr/bin/env node
/**
 * npm run check: everything that can be known about the set-up without an AWS account (story 9.1).
 *
 * The cdk program looks for a sign-in by itself, and this Mac may have one. So every process below gets
 * an empty home, none of the AWS_ settings, no way to ask a server for its role, and no network.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ENVIRONMENTS } = require('./settings');
const { folder } = require('./checks/folder');

const AT_ONCE = 3; // processes, together with this one that only waits
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-infra-check-'));
const at = (name) => { const f = path.join(temp, name); fs.mkdirSync(f); return f; };
const nothing = path.join(temp, 'nothing'); // never made
const env = {
  PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: at('home'), TMPDIR: at('tmp'),
  AWS_CONFIG_FILE: nothing, AWS_SHARED_CREDENTIALS_FILE: nothing, AWS_EC2_METADATA_DISABLED: 'true',
  CDK_DISABLE_CLI_TELEMETRY: 'true', CI: 'true', NO_COLOR: '1',
  NODE_OPTIONS: `--require=${JSON.stringify(path.join(__dirname, 'checks/noNetwork.js'))}`,
};
const run = (args, more) => new Promise((done) => {
  const child = spawn(process.execPath, args, { cwd: __dirname, env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => done({ code, out, err }));
});

const wrong = [];
/** A made-up number, in pieces: the search for account numbers reads this file too. */
const ACCOUNT = { CDK_DEFAULT_ACCOUNT: ['1111', '2222', '3333'].join(''), CDK_DEFAULT_REGION: 'ap-south-1' };
const cdk = (environment, name, more) => async () => {
  const output = path.join(temp, `${environment} ${name}`);
  const { code, out, err } = await run([require.resolve('aws-cdk/bin/cdk'), 'synth', '--strict', '--quiet', '--no-notices', '--no-version-reporting', '--no-lookups', '--output', output, '--context', `environment=${environment}`], more);
  if (code !== 0 || err.includes('ASKED THE NETWORK')) { wrong.push(`cdk synth --strict, ${environment}, ${name}: exit ${code}\n${out}${err}`); return {}; }
  return Object.fromEntries(fs.readdirSync(output).filter((f) => f.endsWith('.template.json')).sort().map((f) => [f, fs.readFileSync(path.join(output, f), 'utf8')]));
};
const templates = (environment) => async () => {
  const { code, out, err } = await run([path.join(__dirname, 'checks/templates.js'), environment, at(`positions ${environment}`)]);
  if (code !== 0 || err.includes('ASKED THE NETWORK')) { wrong.push(`the templates of ${environment}: exit ${code}\n${err}`); return null; }
  const said = JSON.parse(out.trim().split('\n').pop());
  wrong.push(...said.wrong.map((w) => `${environment}: ${w}`));
  return said;
};

async function main() {
  const began = Date.now();
  wrong.push(...folder());
  const waiting = ENVIRONMENTS.flatMap((e) => [[`${e} templates`, templates(e)], [`${e} plain`, cdk(e, 'plain')], [`${e} account`, cdk(e, 'with an account number', ACCOUNT)]]);
  const got = {};
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (waiting.length) { const [name, job] = waiting.shift(); got[name] = await job(); } }));

  for (const e of ENVIRONMENTS) if (!Object.keys(got[`${e} plain`]).length || JSON.stringify(got[`${e} plain`]) !== JSON.stringify(got[`${e} account`])) wrong.push(`${e}: building with an account number gives other templates`);
  const [one, two] = ENVIRONMENTS.map((e) => got[`${e} templates`]);
  if (one && two) {
    // Not as they are set: one may have its addresses on and the other not yet. Both are built alike for this.
    for (const what of Object.keys(one.parts)) {
      const missing = (a, b) => a.parts[what].filter((p) => !b.parts[what].includes(p));
      [...missing(one, two), ...missing(two, one)].forEach((p) => wrong.push(`with ${what}, only one environment has ${p}`));
    }
    if (JSON.stringify(one.account) !== JSON.stringify(two.account)) wrong.push('the two environments describe the shared stack differently');
  }
  if (fs.existsSync(path.join(__dirname, 'cdk.context.json'))) wrong.push('cdk.context.json was written');
  const seconds = Math.round((Date.now() - began) / 1000);
  if (wrong.length) { console.error(`${wrong.join('\n')}\n\nNOT GOOD: ${wrong.length} to put right, ${seconds} s`); process.exitCode = 1; return; }
  console.log([
    `cdk synth --strict, ${ENVIRONMENTS.join(' and ')}: the same templates each time, also with a made-up account number. Nothing asked the network, no cdk.context.json`,
    `Settings: ${one.positions} and ${two.positions} positions built, every rule holds in each`,
    `Openings done on purpose on the real templates: ${one.tried} and ${two.tried}, each noticed`,
    `cdk-nag, AWS Solutions: nothing new. ${one.warnings} accepted lines, each with its reason and still needed (checks/accepted.js)`,
    `GOOD, ${seconds} s`,
  ].join('\n'));
}

main().finally(() => fs.rmSync(temp, { recursive: true, force: true }));
