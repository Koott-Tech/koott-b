/**
 * The words for a sign-in to AWS that ran out, or was never there: the same in the settings scripts, once.js, task.js and
 * a release; and what may be told of any other refusal. They name the profile, because on one computer another profile can be signed in than the one that is asked.
 */
/** How the `aws` command says it: with a code, or in a sentence without one. */
const ENDED = /\((ExpiredToken(Exception)?|UnrecognizedClientException|InvalidClientTokenId)\) when calling|(session|token) (associated with this profile )?has expired|reauthenticate|unable to locate credentials|error loading (sso token|login session token|authorization code)|error loading or redeeming|config profile \(.*\) could not be found/i;

const signInEnded = (env = process.env) => Object.assign(new Error(`the sign-in to AWS has run out, or there is none yet, for the profile ${env.AWS_PROFILE || 'default'}. Sign in again for that profile, or put AWS_PROFILE=<name> in front of the command, with the name of the profile that is signed in`), { code: 'SignInEnded' });
const AGAIN = 'Then give the same command again';

/**
 * Why a call has no word of AWS: the exit code, and for 252 (the command itself did not take it) which names are missing.
 * Never the rest: in its other sentences the command repeats values, and the log of a release is public.
 */
function whyFailed(exit, stderr) {
  if (typeof exit !== 'number') return 'Failed, ended without an exit code';
  const missing = /(?:the following arguments are required: |Missing required parameter in input: ")([\w-]+(?:, [\w-]+)*)/g;
  const names = exit === 252 ? [...String(stderr).matchAll(missing)].map((m) => m[1]) : [];
  return `Failed, exit code ${exit}${exit === 252 ? ', the command did not take what it was given' : ''}${names.length ? `, missing: ${names.join(', ')}` : ''}`;
}

module.exports = { ENDED, AGAIN, signInEnded, whyFailed };
