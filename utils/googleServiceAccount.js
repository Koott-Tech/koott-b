/**
 * The Google service account key, from GOOGLE_SERVICE_ACCOUNT_JSON only (story 13.4a; AD-18).
 * No key file on local disk is read.
 *
 *   const { loadServiceAccount, hasServiceAccount } = require('./googleServiceAccount');
 *   if (hasServiceAccount()) { const key = loadServiceAccount(); ... key.client_email ... }
 *
 * loadServiceAccount() throws a named error, never containing the value:
 *   'GOOGLE_SERVICE_ACCOUNT_JSON is not set'
 *   'GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON'
 */
const env = require('../config/env');

const hasServiceAccount = () => Boolean(env.GOOGLE_SERVICE_ACCOUNT_JSON);

const NOT_JSON = 'GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON';

function loadServiceAccount() {
  // config/env.js reads a value that is not JSON as unset; check() says which it was.
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    const invalid = env.check().some((p) => p.name === 'GOOGLE_SERVICE_ACCOUNT_JSON');
    throw new Error(invalid ? NOT_JSON : 'GOOGLE_SERVICE_ACCOUNT_JSON is not set');
  }
  const key = JSON.parse(raw); // config/env.js has checked it parses
  if (!key || typeof key !== 'object') throw new Error(NOT_JSON);
  return key;
}

module.exports = { loadServiceAccount, hasServiceAccount };
