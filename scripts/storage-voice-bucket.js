#!/usr/bin/env node
/**
 * Create the public `therapist-voice` bucket on the LOCAL Supabase (story 3.13, requirement 2;
 * P5): the therapists' voice intros, uploaded through POST /api/admin/upload/audio. Through
 * utils/storage (ensureBucket), against 127.0.0.1 / localhost only; demo and production create it
 * in each project's dashboard (or the first upload creates it): rows in pending-migrations.md.
 *
 *   node scripts/storage-voice-bucket.js           create it (public; audio types; 10 MB)
 *   node scripts/storage-voice-bucket.js --check   only print its state
 *
 * Settings: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from .env (config/env.js).
 */
require('dotenv').config({ quiet: true });
const { createClient } = require('@supabase/supabase-js');
const env = require('../config/env');
const storageModule = require('../utils/storage');
const { VOICE_BUCKET, AUDIO_TYPES, MAX_AUDIO_BYTES } = require('../utils/voiceIntro');
const { localTarget } = require('./storage-private-buckets');

async function main() {
  const target = localTarget(env.SUPABASE_URL);
  if (!target) {
    process.stderr.write('Refusing: SUPABASE_URL is not the local Supabase (127.0.0.1). Demo and production: create the bucket in the dashboard.\n');
    process.exit(1);
  }
  const storage = storageModule.withClient(createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }));
  process.stdout.write(`Target: ${target}\n`);
  if (!process.argv.includes('--check')) {
    const made = await storage.ensureBucket(VOICE_BUCKET, { public: true, allowedMimeTypes: Object.keys(AUDIO_TYPES), fileSizeLimit: MAX_AUDIO_BYTES });
    if (made.error) {
      process.stdout.write(`${VOICE_BUCKET}: FAILED (${made.error.message || 'error'})\n`);
      process.exitCode = 1;
      return;
    }
  }
  const got = await storage.getBucket(VOICE_BUCKET);
  if (got.error || !got.data) {
    process.stdout.write(`${VOICE_BUCKET}: missing or unreadable\n`);
    process.exitCode = 1;
    return;
  }
  const { public: isPublic, allowed_mime_types: types, file_size_limit: limit } = got.data;
  process.stdout.write(`${VOICE_BUCKET}: ${isPublic ? 'public' : 'PRIVATE (expected public)'}; types ${(types || []).join(', ') || 'any'}; limit ${limit || 'none'}\n`);
  if (!isPublic) process.exitCode = 1;
}

if (require.main === module) main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
