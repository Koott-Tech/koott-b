/**
 * The therapist's voice intro (story 3.13, requirement 2; P5): what the audio upload takes, and
 * the checks on the two new therapist fields a staff save sends.
 *
 *   AUDIO_TYPES             { mime: extension } the upload takes (and the bucket allows)
 *   MAX_AUDIO_BYTES         10 MB
 *   VOICE_BUCKET            'therapist-voice' (public: a voice intro is public content, like a
 *                           profile photo; never a private bucket, never /api/files)
 *   audioMatches(mime, buf) the file's first bytes are that kind of audio (a file labelled audio
 *                           that is not refuses the upload)
 *   voiceIntroUrlInput(v)   PUT /api/admin/psychologists/:id `voice_intro_url`: the address on the site
 *                           the upload answers (/api/images/therapist-voice/<file>), or an https://
 *                           URL. An address of a file store becomes the one on the site, so no
 *                           stored address names Supabase or S3 (story 8.3). '' / null → null.
 *                           → { value } | { error }
 *   voiceIntroAddress(v)    a stored one as the public pages get it: an old store address becomes the
 *                           one on the site
 *   concernLinesInput(v)    `concern_lines`: text (one "condition value | short line" a line,
 *                           parsed for the public answer by utils/profileLists); '' / null → null.
 */
const VOICE_BUCKET = 'therapist-voice';
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_URL_LENGTH = 2048;
const MAX_CONCERN_LINES_LENGTH = 5000;

const AUDIO_TYPES = Object.freeze({
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm',
});

const starts = (buf, bytes, offset = 0) => bytes.every((b, i) => buf[offset + i] === b);
const ascii = (buf, s, offset = 0) => buf.slice(offset, offset + s.length).toString('latin1') === s;
const mp4 = (b) => ascii(b, 'ftyp', 4); // ISO base media (m4a / mp4 audio)
const adts = (b) => b[0] === 0xff && (b[1] & 0xf6) === 0xf0; // AAC ADTS frame

const CHECKS = {
  'audio/mpeg': (b) => ascii(b, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0), // ID3 tag or an MPEG frame
  'audio/mp4': mp4,
  'audio/x-m4a': mp4,
  'audio/aac': (b) => adts(b) || ascii(b, 'ADIF') || ascii(b, 'ID3'),
  'audio/ogg': (b) => ascii(b, 'OggS'),
  'audio/webm': (b) => starts(b, [0x1a, 0x45, 0xdf, 0xa3]), // EBML
};

/** true when the buffer really is the declared audio type (any other type is refused). */
function audioMatches(mimetype, buffer) {
  const check = CHECKS[String(mimetype || '').toLowerCase()];
  if (!check || !Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  try { return Boolean(check(buffer)); } catch (_) { return false; }
}

const onSite = (address) => {
  const path = require('./imageUrlConverter').sitePathOf(address);
  return path && path.startsWith(`/api/images/${VOICE_BUCKET}/`) ? path : null;
};
const voiceIntroAddress = (stored) => {
  const v = typeof stored === 'string' ? stored.trim() : '';
  return onSite(v) || v || null;
};

function voiceIntroUrlInput(value) {
  if (value === null || value === undefined) return { value: null };
  if (typeof value !== 'string') return { error: 'The voice intro must be a link.' };
  const v = value.trim();
  if (!v) return { value: null };
  if (v.length > MAX_URL_LENGTH) return { error: 'The voice intro link is too long.' };
  const own = onSite(v);
  if (own) return { value: own };
  let url;
  try { url = new URL(v); } catch (_) { return { error: 'The voice intro must be an https:// link.' }; }
  if (url.protocol === 'https:' && url.hostname) return { value: url.href };
  return { error: 'The voice intro must be an https:// link.' };
}

function concernLinesInput(value) {
  if (value === null || value === undefined) return { value: null };
  if (typeof value !== 'string') return { error: 'Concern lines must be text.' };
  const v = value.replace(/\r\n/g, '\n').trim();
  if (!v) return { value: null };
  if (v.length > MAX_CONCERN_LINES_LENGTH) return { error: `Concern lines can be up to ${MAX_CONCERN_LINES_LENGTH} characters.` };
  return { value: v };
}

module.exports = {
  VOICE_BUCKET, MAX_AUDIO_BYTES, AUDIO_TYPES, audioMatches, voiceIntroUrlInput, voiceIntroAddress, concernLinesInput,
};
