#!/usr/bin/env node
/**
 * The therapists' real voice intros from the live site (19 Dec batch, D11.1b). Needs migration 0048.
 *
 * The live Wix site keeps each intro in its "Team1" CMS collection (field `photo11`, a
 * wix:audio:// link; shown in the therapist repeaters on the service landing pages such as
 * /pre-marital-counselling and /chronic-illness-counseling). The files were copied, unchanged,
 * from static.wixstatic.com/mp3/<id> into data/voice-intros/<slug>.<ext> (list below). On 19 Dec
 * the user sent seven recordings of their own, which replace any live copy. Later on 19 Dec the
 * user sent noise-enhanced versions ("-enhanced-v2") of every intro except Aswathy Sampath's; those
 * replaced the files here (same lengths, same slugs). Every file is stored
 * as a 96 kbps mono MP3 (ffmpeg, metadata stripped): raw .aac (ADTS) does not play in every
 * browser, MP3 does.
 *
 * For each file: upload it to the public `therapist-voice` bucket as live/<slug>.<ext> (upsert:
 * the same object each time) and set psychologists.voice_intro_url to its public URL,
 * matched by slug. A row whose voice_intro_url is already set to something else (a staff upload)
 * is left alone unless --force (which also uploads the files again). A second run changes nothing.
 *
 * Not seeded: the 10-second clip "Could you check the profile.aac" that the Team1 collection
 * gives both Midhun Ramesh and Madhuri Anil Pawar: one file on two people, named like a message,
 * not an intro.
 *
 * Targets whatever Supabase the env (.env) points at: the local stack, or the demo project when
 * run there. Production refs are refused wherever they appear (args, env, URLs).
 *
 *   node scripts/seedLiveVoiceIntros.js            upload and set where empty
 *   node scripts/seedLiveVoiceIntros.js --dry-run  print what would change, write nothing
 *   node scripts/seedLiveVoiceIntros.js --force    also replace a voice_intro_url set to another link
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { productionRefusal } = require('./footer/footerData');

const DIR = path.join(__dirname, '..', 'data', 'voice-intros');
const OBJECT_PREFIX = 'live/';
const MIME = { '.mp3': 'audio/mpeg', '.aac': 'audio/aac' };

/** slug → file in data/voice-intros, with the live source it was copied from (Team1 title, Wix file name). */
const INTROS = [
  // Sent by the user on 19 Dec (their own copies; these replace any live-site copy):
  { slug: 'dr-aswathi-usha-raman', file: 'dr-aswathi-usha-raman.mp3', source: 'user, 19 Dec: "Aswathi Usha Raman Chief Consultant Psychologist Koott.aac"' },
  { slug: 'irene-mariam', file: 'irene-mariam.mp3', source: 'user, 19 Dec: "Irene Audio koott (1) (1).mp3" (Irene Cherian)' },
  { slug: 'aswathy-sampath', file: 'aswathy-sampath.mp3', source: 'user, 19 Dec: "Aswathy Sampath.aac"' },
  { slug: 'prijitha', file: 'prijitha.mp3', source: 'user, 19 Dec: "Prijitha.aac"' },
  { slug: 'dr-aswathy-balan', file: 'dr-aswathy-balan.mp3', source: 'user, 19 Dec: "Note 1-1 - Dr. Aswathy Balan (1).aac"' },
  { slug: 'shuhaima-katti', file: 'shuhaima-katti.mp3', source: 'user, 19 Dec: "Shuhaima Katti Koott Psychologist.aac"' },
  { slug: 'jalita-james', file: 'jalita-james.mp3', source: 'user, 19 Dec: "Jalita.mp3"' },
  // From the live site's Team1 collection (static.wixstatic.com/mp3/<id>):
  { slug: 'fathima-hiba', file: 'fathima-hiba.mp3', source: 'Fathima Hiba — 624142_c1358663c5d7485bb619cd39520efede.aac "Hib - Fathima Hiba.aac"' },
  { slug: 'jerin-abraham-k', file: 'jerin-abraham-k.mp3', source: 'Jerin Abraham K — 624142_f51737c5b70d49a084adf799087767ef.mp3 "Jerin Audio.mp3"' },
  { slug: 'pameela-ajithkumar', file: 'pameela-ajithkumar.mp3', source: 'Pameela Ajithkumar — 624142_7681bc287aaa4b4eb9a4cd10c6d66623.mp3 "Pameela (1).mp3"' },
  { slug: 'soumyata-pc', file: 'soumyata-pc.mp3', source: 'Soumyata PC — 624142_3fffa286d6c2459caa404a9438663079.mp3 "Soumyta.mp3"' },
];

async function main() {
  const argv = process.argv.slice(2);
  const refusal = productionRefusal(process.argv, process.env);
  if (refusal) {
    process.stderr.write(`Refusing to run: ${refusal} Nothing done.\n`);
    process.exit(1);
  }
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const env = require('../config/env');
  const { createClient } = require('@supabase/supabase-js');
  const storage = require('../utils/storage').withClient(createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }));
  const { supabaseAdmin } = require('../config/supabase');
  const { VOICE_BUCKET, AUDIO_TYPES, MAX_AUDIO_BYTES, audioMatches } = require('../utils/voiceIntro');
  process.stdout.write(`Target: ${new URL(env.SUPABASE_URL).host}${dryRun ? ' (dry run)' : ''}\n`);

  const { data, error } = await supabaseAdmin.from('psychologists').select('id, slug, voice_intro_url').in('slug', INTROS.map((i) => i.slug));
  if (error) throw new Error(`psychologists: ${error.message}${error.code === '42703' ? ' — run migration 0048 first' : ''}`);
  const bySlug = new Map((data || []).map((r) => [r.slug, r]));

  let changed = 0;
  for (const intro of INTROS) {
    const row = bySlug.get(intro.slug);
    const label = intro.slug.padEnd(20);
    if (!row) { process.stdout.write(`  ${label} no therapist with this slug, skipped\n`); continue; }
    const ext = path.extname(intro.file);
    const mime = MIME[ext];
    const buf = fs.readFileSync(path.join(DIR, intro.file));
    if (!mime || !audioMatches(mime, buf)) throw new Error(`${intro.file} is not ${mime || 'a known audio type'}`);
    if (buf.length > MAX_AUDIO_BYTES) throw new Error(`${intro.file} is over the bucket's size limit`);
    const objectPath = `${OBJECT_PREFIX}${intro.slug}${ext}`;
    const { url } = storage.publicUrl(VOICE_BUCKET, objectPath);
    if (!url) throw new Error(`no public URL for ${VOICE_BUCKET}/${objectPath}`);

    const current = typeof row.voice_intro_url === 'string' ? row.voice_intro_url.trim() : '';
    if (current === url && !force) { process.stdout.write(`  ${label} already set\n`); continue; }
    if (current && current !== url && !force) { process.stdout.write(`  ${label} has its own voice intro, left alone\n`); continue; }
    if (dryRun) { process.stdout.write(`  ${label} would upload ${objectPath} and set voice_intro_url\n`); continue; }

    const put = await storage.put(VOICE_BUCKET, objectPath, buf, {
      contentType: mime,
      upsert: true,
      cacheControl: '3600', // the name is reused on a re-run
      create: { public: true, allowedMimeTypes: Object.keys(AUDIO_TYPES), fileSizeLimit: MAX_AUDIO_BYTES },
    });
    if (put.bucketCreateFailed || put.error) throw new Error(`upload ${objectPath}: ${put.error?.message || 'bucket could not be created'}`);
    const { error: upErr } = await supabaseAdmin.from('psychologists').update({ voice_intro_url: url }).eq('id', row.id);
    if (upErr) throw new Error(`update ${intro.slug}: ${upErr.message}`);
    changed += 1;
    process.stdout.write(`  ${label} set ${url}\n`);
  }
  process.stdout.write(`${dryRun ? 'Dry run' : `Set voice_intro_url on ${changed} of ${INTROS.length} therapists`}\n`);
}

if (require.main === module) {
  main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
}

module.exports = { INTROS };
