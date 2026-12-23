#!/usr/bin/env node
/**
 * Which storage folders (buckets) are too small for the files koott-b takes? (Story 5.9.) Four upload
 * addresses take files up to 15 MB; a folder that existed before keeps its own, lower limit, and the
 * storage then refuses the file. Run it on the day before a switch, against that system's storage.
 *
 *   node scripts/check-upload-limits.js     only reads; prints folder names and limits, nothing else
 *
 * It also names a private folder that does not take PDF and Word files: staff attach those too.
 *
 * Ends with 1 when a folder's limit is under 15 MB, it refuses such files, or it could not be read. A missing folder is
 * no fault: the first upload creates it with 15 MB. The limit of the whole Supabase project (its
 * dashboard, Storage settings) is not shown here and must be 15 MB or more too.
 *
 * Settings: STORAGE_URL and STORAGE_KEY, else SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, from
 * .env (config/env.js).
 */
require('dotenv').config({ quiet: true });
const storage = require('../utils/storage');

const inMB = (bytes) => `${Math.floor((bytes / 1048576) * 10) / 10} MB`;

/** One line for each folder, and whether every file of 15 MB fits. */
async function checkLimits(getBucket = storage.getBucket) {
  const lines = [];
  let ok = true;
  for (const name of storage.LARGE_FILE_BUCKETS) {
    const { data, error } = await getBucket(name); // eslint-disable-line no-await-in-loop
    const limit = data && Number(data.file_size_limit);
    if (storage.isBucketNotFoundError(error)) lines.push(`${name}: missing, the first upload creates it with ${inMB(storage.LARGE_FILE_BYTES)}`);
    else if (error || !data) { ok = false; lines.push(`${name}: COULD NOT BE READ`); }
    else if (limit && limit < storage.LARGE_FILE_BYTES) { ok = false; lines.push(`${name}: TOO LOW, ${inMB(limit)}`); }
    else if (storage.FILE_ENDPOINT_BUCKETS.includes(name) && data.allowed_mime_types?.length && !storage.ATTACHMENT_MIME_TYPES.every((type) => data.allowed_mime_types.includes(type))) {
      ok = false; lines.push(`${name}: DOES NOT TAKE every kind of file that staff attach`);
    } else lines.push(`${name}: ${limit ? inMB(limit) : 'no limit of its own'}`);
  }
  return { ok, lines };
}

async function main() {
  require('../config/supabase'); // a missing setting stops here, by name
  const { ok, lines } = await checkLimits();
  process.stdout.write(`${lines.join('\n')}\n`);
  if (!ok) process.exitCode = 1;
}

if (require.main === module) main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
module.exports = { checkLimits };
