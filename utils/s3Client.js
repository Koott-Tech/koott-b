/**
 * The only file that names Amazon's library (parallel AWS story 3.1). utils/s3Files.js loads it, and
 * only when STORAGE_MODE is both or s3.
 *
 *   const s3 = createS3Client({ region, endpoint, credentials });
 *   await s3.send('PutObject', { Bucket, Key, Body }, { signal })
 *   await s3.signedGet({ Bucket, Key }, seconds)      → a link that opens the file for that long
 *
 * On AWS there are no keys: the library signs in as the task it runs in. `endpoint` and
 * `credentials` are for the stand-in on this Mac (config/env.js refuses them elsewhere).
 */
const library = () => ({
  ...require('@aws-sdk/client-s3'),
  getSignedUrl: require('@aws-sdk/s3-request-presigner').getSignedUrl,
});

function createS3Client({ region, endpoint, credentials }, lib = library()) {
  const client = new lib.S3Client({
    region,
    ...(endpoint && { endpoint, forcePathStyle: true }),
    ...(credentials && { credentials }),
  });
  return {
    send: (name, input, { signal } = {}) => client.send(new lib[`${name}Command`](input), { abortSignal: signal }),
    signedGet: (input, seconds) => lib.getSignedUrl(client, new lib.GetObjectCommand(input), { expiresIn: seconds }),
  };
}

module.exports = { createS3Client };
