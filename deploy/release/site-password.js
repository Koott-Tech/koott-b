#!/usr/bin/env node
/**
 * The fingerprint of the beta's shared password, for the set-up (`SitePasswordHash`, infra/lib/password.js).
 * Reads the password from a pipe, so that it stands in no command and on no screen:
 *
 *   aws ssm get-parameter --name /koott/staging/front/SITE_PASSWORD --with-decryption \
 *     --query Parameter.Value --output text | node deploy/release/site-password.js
 *
 * What it prints lets nobody in, and may be seen.
 */
const { createHash } = require('crypto');

const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The fingerprint of the cookie that this password gives. The same two steps as in the program at CloudFront. */
const fingerprintOf = (password) => sha(sha(`koott-beta ${password}`));

module.exports = { fingerprintOf };

if (require.main === module) {
  const password = require('fs').readFileSync(0, 'utf8').trim();
  if (password.length < 12) { console.error('No password of 12 characters or more came in. Nothing printed.'); process.exitCode = 1; } else console.log(fingerprintOf(password));
}
