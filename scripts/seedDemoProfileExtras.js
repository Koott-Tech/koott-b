#!/usr/bin/env node
/**
 * The rest of each therapist's profile for the full demo (19 Dec batch, D11.1c; reviews D11.9).
 * Needs migrations 0056, 0057 and 0058. Runs after scripts/seedDemoTherapistData.js (it reads the concerns and therapy
 * kinds that one fills).
 *
 * For every therapist (the free-assessment account left out), from the row's own fields and the
 * live-site capture (data/live-therapists-*.json, newest; read-only), by
 * scripts/demo-therapist-data/profileExtras.js:
 *   approaches          "Approaches I use": stated ones first, then ones fitting role and Concerns
 *   therapy_methods     the method values (tag_options kind 'method') the approaches name
 *   card_intro          the card's one-line intro
 *   faq_question/answer_1..3   "You might be wondering", first person
 *   session_modes       online (video) + audio for all, chat for some, offline where they meet in
 *                       person; written where empty or still the default ['online']
 *   office_address      Koott's Kozhikode clinic, only for an in-person Calicut therapist with none
 *   profile_videos      3 "See how … works" stories: koott-f's demo clips, a topic photo as thumb
 *   intro_video_url / intro_video_thumb   the first story, "Meet <name>"
 *   placeholder images  stories, media and intro thumbs still on the old placeholders get koott-f's
 *                       topic photos (/design/profile-media; D11.15) — see placeholderSwaps"
 *   specialist_category migration 0020's rule from the job title
 *   demo_reviews        "What clients say": 2–3 made-up reviews from the Concerns and role
 *                       (scripts/demo-therapist-data/demoReviews.js; D11.9)
 * Written only where the row has nothing yet (--force rewrites what this script derives), so staff
 * edits stay and a second run changes nothing. voice_intro_url is never touched (only the real
 * recordings, scripts/seedLiveVoiceIntros.js). The rating is not seeded: it comes only from
 * completed sessions (utils/therapistStats); the demo reviews are sent after the real ones.
 *
 * DEMO content: every FAQ answer, intro, story and approach not stated on the live page is made up
 * from the profile, and so is every demo review. Copy review before production; never run it there.
 *
 * Targets whatever Supabase the env (.env) points at. Production refs are refused wherever they
 * appear (args, env, URLs).
 *
 *   node scripts/seedDemoProfileExtras.js            fill what is empty
 *   node scripts/seedDemoProfileExtras.js --dry-run  print what would change, write nothing
 *   node scripts/seedDemoProfileExtras.js --force    also rewrite filled fields with derived values
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { productionRefusal } = require('./footer/footerData');
const X = require('./demo-therapist-data/profileExtras');
const { reviewsFor } = require('./demo-therapist-data/demoReviews');
const { imagesFor, isPlaceholderThumb, ROOM } = require('./demo-therapist-data/mediaImages');

const DATA_DIR = path.join(__dirname, '..', 'data');
const COLUMNS = [
  'id', 'first_name', 'last_name', 'email', 'slug', 'designation', 'description', 'languages', 'concerns', 'therapy_kinds',
  'cover_image_url', 'profile_picture_url', 'office_address', 'approaches', 'therapy_methods', 'card_intro',
  'faq_question_1', 'faq_answer_1', 'faq_question_2', 'faq_answer_2', 'faq_question_3', 'faq_answer_3',
  'session_modes', 'profile_videos', 'profile_media', 'intro_video_url', 'intro_video_thumb', 'specialist_category', 'qualifications', 'demo_reviews',
].join(', ');

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** session_modes still at its default: nothing, or just online. */
const defaultModes = (v) => blank(v) || (Array.isArray(v) && v.length === 1 && v[0] === 'online');

/** slug → the live page (newest capture). */
function livePages(dir = DATA_DIR) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^live-therapists-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort() : [];
  if (!files.length) return new Map();
  const json = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
  const list = Array.isArray(json?.therapists) ? json.therapists : [];
  return new Map(list.filter((t) => t?.slug).map((t) => [t.slug, t]));
}

const DEMO_CLIP = /^\/demo\/story-\d+\.mp4$/;
const photoOf = (row) => row.profile_picture_url || row.cover_image_url || null;
const splitLines = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.split('|').map((p) => p.trim()));
const MEDIA_TYPES = new Set(['article', 'video', 'podcast']);

/**
 * D11.15: the earlier seeds' placeholder images swapped for koott-f's topic photos
 * (/design/profile-media), only where a row still has them, so a second run changes nothing.
 *   profile_videos      a story whose thumb is an old placeholder, or the therapist's own photo on
 *                       a demo clip (what videosFor used to write)
 *   profile_media       an item whose thumb is an old placeholder
 *   intro_video_thumb   an old clip poster → their photo, else the sitting-room photo
 * Every other line, and every field staff have changed, is left as it is.
 */
function placeholderSwaps(row) {
  const out = {};
  const photo = photoOf(row);

  const videos = splitLines(row.profile_videos);
  const oldVideo = ([, thumb, url]) => isPlaceholderThumb(thumb) || (photo && thumb === photo && DEMO_CLIP.test(url || ''));
  if (videos.some(oldVideo)) {
    const pics = imagesFor(videos.map(([title]) => ({ title, type: 'story' })));
    out.profile_videos = videos.map((v, i) => (oldVideo(v) ? [v[0], pics[i], v[2] || ''] : v).join(' | ')).join('\n');
  }

  const media = splitLines(row.profile_media).map((parts) => (MEDIA_TYPES.has(String(parts[0] || '').toLowerCase()) ? parts : ['article', ...parts]));
  const oldMedia = (m) => isPlaceholderThumb(m[4]);
  if (media.some(oldMedia)) {
    const pics = imagesFor(media.map(([type, title]) => ({ title, type: String(type).toLowerCase() })));
    out.profile_media = media.map((m, i) => {
      if (!oldMedia(m)) return m.join(' | ');
      const next = [...m];
      next[4] = pics[i];
      return next.join(' | ');
    }).join('\n');
  }

  if (isPlaceholderThumb(row.intro_video_thumb)) out.intro_video_thumb = photo || ROOM;
  return out;
}

/** The fields to write on one row: { field: value } for what is empty (or, with force, differs). */
function patchFor(row, { live = new Map(), force = false } = {}) {
  const page = (row.slug && live.get(row.slug)) || null;
  const derived = {};
  derived.approaches = X.approachesFor(row, page) || null;
  derived.therapy_methods = X.methodsFor(blank(row.approaches) || force ? derived.approaches : row.approaches);
  derived.card_intro = X.cardIntroFor(row);
  Object.assign(derived, X.faqsFor(row));
  const city = X.inPersonCity(row, page);
  derived.session_modes = X.sessionModesFor(row, city);
  if (city === 'Calicut') derived.office_address = X.CALICUT_ADDRESS;
  derived.profile_videos = X.videosFor(row);
  Object.assign(derived, X.introVideoFor(row));
  derived.specialist_category = X.categoryFor(row);
  derived.demo_reviews = reviewsFor(row);

  const patch = {};
  for (const [k, v] of Object.entries(derived)) {
    if (blank(v)) continue;
    const empty = k === 'session_modes' ? defaultModes(row[k]) : blank(row[k]);
    if (empty || (force && !same(row[k], v))) patch[k] = v;
  }
  for (const [k, v] of Object.entries(placeholderSwaps(row))) {
    if (!(k in patch) && !same(row[k], v)) patch[k] = v;
  }
  return patch;
}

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
  const { supabaseAdmin } = require('../config/supabase');
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  const assessment = (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
  process.stdout.write(`Target: ${new URL(env.serviceAddresses().database.url).host}${dryRun ? ' (dry run)' : ''}\n`);

  const { data, error } = await supabaseAdmin.from('psychologists').select(COLUMNS);
  if (error) throw new Error(`psychologists: ${error.message}${error.code === '42703' ? ' — run migrations 0056, 0057 and 0058 first' : ''}`);
  const rows = (data || []).filter((r) => String(r.email || '').toLowerCase() !== assessment);
  const live = livePages();

  let changed = 0;
  const counts = {};
  for (const row of rows) {
    const patch = patchFor(row, { live, force });
    const keys = Object.keys(patch);
    if (!keys.length) continue;
    keys.forEach((k) => { counts[k] = (counts[k] || 0) + 1; });
    changed += 1;
    if (dryRun) {
      process.stdout.write(`${row.slug || row.id} ${keys.join(', ')}\n`);
      continue;
    }
    const { error: upErr } = await supabaseAdmin.from('psychologists').update(patch).eq('id', row.id);
    if (upErr) throw new Error(`update ${row.id}: ${upErr.message}`);
  }
  process.stdout.write(`${dryRun ? 'Would change' : 'Changed'} ${changed} of ${rows.length} therapists${changed ? `: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}\n`);
}

if (require.main === module) {
  main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
}

module.exports = { patchFor, livePages, defaultModes, placeholderSwaps };
