/**
 * The uploads of a therapist's public profile: the photo and pictures (JPEG, PNG, WebP, GIF, 15 MB) and the
 * voice intro (utils/voiceIntro: 10 MB, the first bytes must be that audio). Each is a list of handlers for a
 * POST with the field `file`, answering { success, url, bucket, path }. A stored file is on no page until a
 * save, and for a therapist an approval, names it.
 */
const multer = require('multer');
const crypto = require('crypto');
const storage = require('./storage');
const logger = require('./logger');
const voiceIntro = require('./voiceIntro');
const { fail } = require('./envelope');

const IMAGES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const AUDIO_ONLY = 'Upload an MP3, M4A, AAC, OGG or WebM audio file.';
const IMAGES_ONLY = 'Only JPEG, PNG, WebP and GIF images are allowed';

function upload({ bucket, types, maxBytes, tooLarge, wrongType, matches = () => true, event, notStored, cacheControl }) {
  const take = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1 } });
  return [
    (req, res, next) => take.single('file')(req, res, (err) => {
      if (!err) return next();
      return err.code === 'LIMIT_FILE_SIZE' ? fail(res, 400, tooLarge, 'FILE_TOO_LARGE') : fail(res, 400, wrongType, 'UNSUPPORTED_FILE_TYPE');
    }),
    async (req, res) => {
      try {
        if (!req.file) return fail(res, 400, 'No file uploaded', 'NO_FILE');
        const mimetype = String(req.file.mimetype || '').toLowerCase();
        if (!types[mimetype] || !matches(mimetype, req.file.buffer)) return fail(res, 400, wrongType, 'UNSUPPORTED_FILE_TYPE');
        const objectPath = `${crypto.randomUUID()}${types[mimetype]}`; // never the client's file name
        const { error, bucketCreateFailed } = await storage.put(bucket, objectPath, req.file.buffer, {
          contentType: mimetype, upsert: false, ...(cacheControl && { cacheControl }),
          create: { public: true, allowedMimeTypes: Object.keys(types), fileSizeLimit: maxBytes },
        });
        if (bucketCreateFailed || error) {
          logger.error({ event, bucket, err: error || undefined }, 'Profile upload failed');
          return fail(res, 500, notStored);
        }
        return res.json({ success: true, url: storage.proxyPath(bucket, objectPath), bucket, path: objectPath });
      } catch (error) {
        logger.error({ event, err: error }, 'Profile upload failed');
        return fail(res, 500, notStored);
      }
    },
  ];
}

const audio = upload({
  bucket: voiceIntro.VOICE_BUCKET, types: voiceIntro.AUDIO_TYPES, maxBytes: voiceIntro.MAX_AUDIO_BYTES, matches: voiceIntro.audioMatches,
  tooLarge: 'Audio files can be up to 10 MB.', wrongType: AUDIO_ONLY, event: 'upload.audio-failed',
  notStored: 'The audio could not be uploaded. Please try again.', cacheControl: '31536000', // a generated name is never reused
});
const image = upload({
  bucket: 'profile-pictures', types: IMAGES, maxBytes: storage.LARGE_FILE_BYTES,
  tooLarge: 'Pictures can be up to 15 MB.', wrongType: IMAGES_ONLY, event: 'upload.image-failed',
  notStored: 'The picture could not be uploaded. Please try again.',
});

module.exports = { audio, image };
