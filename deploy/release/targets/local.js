/**
 * Releases into containers on this Mac (story 9.2, criterion 9): the same steps as on AWS, without AWS.
 *
 * --stack <file>, JSON, made by whoever started the database (deploy/local-aws/releaseProof.js):
 *   name       every container and image here begins with it: <name>-api, -jobs, -site, -task
 *   network    the Docker network Postgres and PostgREST are on. It has to be there already
 *   folder     where the records go
 *   ports      { api, site } on 127.0.0.1
 *   env        { api, site, siteBuild }: the settings. The jobs get the API's, and `jobs` on top
 *   volumes    [ 'from:to:ro' ] for koott-b's containers (a made-up certificate)
 *   indexed    true when the site's image was built for search engines, so that it has a sitemap
 *   branch     the release branch in both repositories; names.js when left out
 *   limits     its own times, copyRuns: true to act as if the database copy ran
 *
 * Two API containers cannot exist: Docker refuses a second one with the same name.
 * A setting's value never stands in a command line or an error: docker reads it from the environment.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const names = require('../names');
const { fileStore } = require('../record');
const images = require('./images');

const LABEL = 'koott.release';
const PORT = { api: 5001, site: 3000 };
/** As the images are meant to run (Dockerfile): no writable disk, no rights, 30 seconds to stop. */
const SAFE = ['--init', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--pids-limit', '300', '--restart', 'no'];

/** Never throws: { code, out, err }. code null when it was stopped at its limit. */
const command = (file, args, { env, ms = 60000 } = {}) => new Promise((resolve) => {
  execFile(file, args, { maxBuffer: 1e8, timeout: ms, killSignal: 'SIGKILL', env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, out: String(stdout), err: String(stderr) }));
});
const gone = (r) => /no such (object|container|image)/i.test(r.err);
async function must(args, options) {
  const r = await command('docker', args, options);
  if (r.code !== 0) throw new Error(`docker ${args[0]} failed: ${r.err.trim().slice(-300)}`);
  return r.out.trim();
}
const named = (env) => Object.keys(env).flatMap((k) => ['-e', k]);

module.exports = function local(environment, { stack: file, apiRepo, siteRepo } = {}) {
  if (!file) throw new Error('Say which containers: --stack <file> (deploy/release/targets/local.js).');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const stack = read();
  const nameOf = (app) => `${stack.name}-${app}`;
  const envOf = (app) => { const { env } = read(); return { ...(app === 'site' ? env.site : env.api), ...(app === 'jobs' ? env.jobs : {}) }; };

  async function inspect(app) {
    const r = await command('docker', ['container', 'inspect', nameOf(app)]);
    if (r.code !== 0) { if (gone(r)) return null; throw new Error(`Docker did not say whether ${app} runs`); }
    return JSON.parse(r.out)[0];
  }
  async function imageId(ref) {
    const r = await command('docker', ['image', 'inspect', '--format', '{{.Id}}', ref]);
    if (r.code !== 0) { if (gone(r)) return null; throw new Error('Docker did not say whether the image is there'); }
    return r.out.trim();
  }
  async function healthOf(app) {
    if (app === 'site') return (await ask('site', '/health')).status === 200;
    return (await command('docker', ['exec', nameOf(app), 'node', 'scripts/healthcheck.js', app === 'jobs' ? 'worker' : 'api'], { ms: 10000 })).code === 0;
  }
  async function ask(app, where) {
    try {
      const res = await fetch(`http://127.0.0.1:${stack.ports[app]}${where}`, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
      return { status: res.status, text: await res.text() };
    } catch (_) { return { status: 0, text: '' }; }
  }

  return {
    environment, ask, imageId,
    branch: stack.branch || names.branch,
    indexed: Boolean(stack.indexed),
    overlaps: false,
    store: fileStore(stack.folder),
    limits: stack.limits || {},

    async ready() {
      if ((await command('docker', ['info'])).code !== 0) return ['Docker does not answer. Start Docker Desktop first.'];
      const r = await command('docker', ['network', 'inspect', stack.network]);
      return r.code === 0 ? [] : [`The Docker network ${stack.network} is not there. The database has to be started first.`];
    },
    async checks() { return { ok: null, said: 'on this Mac nobody asks GitHub for the checks' }; },
    async settings(app) { return envOf(app); },
    /** No numbers here: a mark made with a key that stays beside the records, so that nobody can guess a value from it. */
    async settingVersions() {
      const keyFile = path.join(stack.folder, 'settings-key');
      if (!fs.existsSync(keyFile)) { fs.mkdirSync(stack.folder, { recursive: true }); fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 }); }
      const mark = (text) => crypto.createHmac('sha256', fs.readFileSync(keyFile)).update(String(text)).digest('hex').slice(0, 16);
      const { env } = read();
      return [['koott-b', env.api], ['the site', env.site], ["the jobs' own", env.jobs], ["the site's build", env.siteBuild]]
        .flatMap(([app, values]) => Object.entries(values || {}).map(([name, value]) => ({ app, name, version: mark(value) })));
    },
    async runningSettings(app) {
      const c = await inspect(app);
      if (!c) return null;
      // What the image itself sets is no setting.
      const own = new Set(JSON.parse(await must(['image', 'inspect', '--format', '{{json .Config.Env}}', c.Image])));
      const stored = envOf(app);
      return Object.fromEntries(c.Config.Env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1), e]).filter(([k, , e]) => k in stored || !own.has(e)));
    },
    async copyRuns() { return Boolean(read().copyRuns); },

    async build(app, commit) {
      const ref = `${stack.name}/${app}:${commit.slice(0, 12)}`;
      const made = !(await imageId(ref));
      if (made) {
        if (app === 'api') images.buildApi({ repo: apiRepo, commit, ref });
        else images.buildSite({ repo: siteRepo, commit, ref, environment: 'staging', values: read().env.siteBuild });
      }
      const image = JSON.parse(await must(['image', 'inspect', ref]))[0];
      images.mustBe(image, { ref, commit });
      return { ref, id: image.Id, made };
    },

    async running(app) {
      const c = await inspect(app);
      return c && { id: c.Image, release: c.Config.Labels[LABEL], alive: c.State.Running, said: c.State.Running ? '' : `exit ${c.State.ExitCode}` };
    },
    async start(app, image, release) {
      const env = envOf(app);
      const more = app === 'site' ? ['--memory', '1g', '--tmpfs', '/app/.next/cache:uid=1000,gid=1000'] : ['--memory', app === 'api' ? '1g' : '512m', ...(stack.volumes || []).flatMap((v) => ['-v', v])];
      await must(['run', '--detach', '--pull', 'never', '--name', nameOf(app), '--label', `${LABEL}=${release}`, '--network', stack.network, '--network-alias', app, ...SAFE, ...more,
        ...(PORT[app] ? ['-p', `127.0.0.1:${stack.ports[app]}:${PORT[app]}`] : []), ...named(env), image.id, ...(app === 'jobs' ? ['node', 'worker.js'] : [])], { env });
    },
    async stop(app) {
      for (const args of [['stop', '--timeout', '30', nameOf(app)], ['rm', nameOf(app)]]) {
        const r = await command('docker', args);
        if (r.code !== 0 && !gone(r)) throw new Error(`docker ${args[0]} of ${app} failed: ${r.err.trim().slice(-300)}`);
      }
    },
    healthy: healthOf,

    async task(image, args, { ms = 120000 } = {}) {
      const name = nameOf('task');
      // One that a stopped release left behind may still be changing the database: it ends first.
      if (await inspect('task')) {
        await command('docker', ['wait', name], { ms });
        await command('docker', ['rm', '--force', name]);
      }
      const env = envOf('api');
      const r = await command('docker', ['run', '--pull', 'never', '--name', name, '--network', stack.network, ...SAFE, '--memory', '512m', ...(stack.volumes || []).flatMap((v) => ['-v', v]), ...named(env), image.id, ...args], { env, ms });
      await command('docker', ['rm', '--force', name]);
      if (r.code === null) return { code: null, out: '', why: `it took longer than ${ms / 1000} s` };
      const out = r.out + r.err;
      if (r.code === 0) return { code: 0, out };
      const where = path.join(stack.folder, 'failed-tasks', `${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
      fs.mkdirSync(path.dirname(where), { recursive: true });
      fs.writeFileSync(where, out, { mode: 0o600 });
      return { code: r.code, out, where };
    },
    async logs(app) { const r = await command('docker', ['logs', nameOf(app)]); return r.out + r.err; },
  };
};
