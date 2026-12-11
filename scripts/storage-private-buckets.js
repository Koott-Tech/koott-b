#!/usr/bin/env node
/**
 * Make the private storage buckets private on the LOCAL Supabase (story 11.2, requirement 6;
 * SB-10; AD-17): session-attachments (created private when missing) and manual-bookings.
 * Through utils/storage (setBucketPrivate), against 127.0.0.1 / localhost only; demo and
 * production are a Storage setting in each project's dashboard (pending-migrations.md rows).
 *
 *   node scripts/storage-private-buckets.js           change them
 *   node scripts/storage-private-buckets.js --check   only print each bucket's state
 *
 * Settings: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from .env (config/env.js).
 */
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');
const env = require('../config/env');
const storageModule = require('../utils/storage');

const BUCKETS = storageModule.FILE_ENDPOINT_BUCKETS; // session-attachments, manual-bookings
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function localTarget(url) {
  try {
    const u = new URL(url);
    return LOCAL_HOSTS.has(u.hostname) ? `${u.hostname}:${u.port}` : null;
  } catch {
    return null;
  }
}

async function main() {
  const target = localTarget(env.SUPABASE_URL);
  if (!target) {
    process.stderr.write('Refusing: SUPABASE_URL is not the local Supabase (127.0.0.1). Demo and production: set the buckets private in the dashboard.\n');
    process.exit(1);
  }
  const storage = storageModule.withClient(createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }));
  const check = process.argv.includes('--check');
  process.stdout.write(`Target: ${target}\n`);
  for (const bucket of BUCKETS) {
    // eslint-disable-next-line no-await-in-loop
    const res = check ? await storage.getBucket(bucket) : await storage.setBucketPrivate(bucket);
    if (res.error) {
      process.stdout.write(`${bucket}: ${check ? 'missing or unreadable' : 'FAILED'} (${res.error.message || 'error'})\n`);
      if (!check) process.exitCode = 1;
      continue;
    }
    const isPublic = check ? res.data.public : false;
    process.stdout.write(`${bucket}: ${isPublic ? 'PUBLIC' : 'private'}${!check && res.data.changed === false ? ' (already)' : ''}\n`);
  }
}

if (require.main === module) main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
module.exports = { localTarget };
