/**
 * The words for a sign-in to AWS that ran out, or was never there: the same in the settings scripts, once.js, task.js and
 * a release. They name the profile, because on one computer another profile can be signed in than the one that is asked.
 */
/** How the `aws` command says it: with a code, or in a sentence without one. */
const ENDED = /\((ExpiredToken(Exception)?|UnrecognizedClientException|InvalidClientTokenId)\) when calling|(session|token) (associated with this profile )?has expired|reauthenticate|unable to locate credentials|error loading (sso token|login session token|authorization code)|error loading or redeeming|config profile \(.*\) could not be found/i;

const signInEnded = (env = process.env) => Object.assign(new Error(`the sign-in to AWS has run out, or there is none yet, for the profile ${env.AWS_PROFILE || 'default'}. Sign in again for that profile, or put AWS_PROFILE=<name> in front of the command, with the name of the profile that is signed in`), { code: 'SignInEnded' });
const AGAIN = 'Then give the same command again';

module.exports = { ENDED, AGAIN, signInEnded };
