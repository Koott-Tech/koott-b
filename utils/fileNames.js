/** What a file's name must be in both file stores (utils/storage.js, utils/s3Files.js). */

/** Supabase drops a slash at either end, and doubled ones. */
const cleanKey = (key) => String(key).split('/').filter(Boolean).join('/');

/** A name every call reaches as it is: no doubled or outer slash, and no . or .. that an address would swallow. */
const plainKey = (key) => key !== '' && key === cleanKey(key) && !key.split('/').some((part) => part === '.' || part === '..');

module.exports = { cleanKey, plainKey };
