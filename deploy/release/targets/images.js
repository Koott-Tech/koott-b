/** Building both images from their commits: the same for this Mac and for AWS (story 9.2). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const names = require('../names');
const { withSiteCode, smallEnv } = require('../siteCode');

const REVISION = 'org.opencontainers.image.revision';
// Else Docker adds a page about the build and pushes a list of the two. ECS then names another fingerprint
// than the image store. koott-f's script takes no such words, so there it is Docker's own variable.
const ONE_IMAGE = ['--provenance=false', '--sbom=false'];
// Its output goes to the error channel: what the release says must stay readable.
const failed = (what, r) => { if (r.status !== 0) throw new Error(`Building ${what} failed.`); };

function buildApi({ repo, commit, ref }) {
  // From the commit itself, so a changed or stray file here cannot get in.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-b-image-'));
  try {
    execFileSync('tar', ['-x', '-C', folder], { input: execFileSync('git', ['-C', repo, 'archive', commit], { maxBuffer: 1e9 }) });
    failed('koott-b', spawnSync('docker', ['build', '--quiet', ...ONE_IMAGE, '--platform', names.platform, '--tag', ref, '--build-arg', `GIT_COMMIT=${commit}`, folder], { stdio: ['ignore', 2, 2], env: smallEnv() }));
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

function buildSite({ repo, commit, ref, environment, values = {} }) {
  withSiteCode(repo, commit, (folder) => failed('the site', spawnSync(process.execPath, [path.join(folder, 'deploy/release/build-image.mjs'), '--environment', environment, '--commit', commit, '--tag', ref, '--platform', names.platform], { stdio: ['ignore', 2, 2], env: { ...smallEnv(), ...values, BUILDX_NO_DEFAULT_ATTESTATIONS: '1' } })));
}

/** What `docker image inspect` says fits the commit and the processor type. */
function mustBe(image, { ref, commit }) {
  if (image.Config.Labels?.[REVISION] !== commit) throw new Error(`The image ${ref} does not say that it was made from ${commit.slice(0, 7)}.`);
  if (`${image.Os}/${image.Architecture}` !== names.platform) throw new Error(`The image ${ref} is for ${image.Os}/${image.Architecture}, not for ${names.platform}.`);
}

module.exports = { buildApi, buildSite, mustBe };
