/**
 * Preloaded into koott-b by googleFlow.js, and nowhere else: what koott-b asks Google when somebody
 * signs in goes to the stand-in on this machine (PROOF_GOOGLE, a port).
 */
const real = globalThis.fetch;
const GOOGLE = ['https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v1/certs'];
globalThis.fetch = (input, init) => (GOOGLE.includes(String(input))
  ? real(`http://127.0.0.1:${process.env.PROOF_GOOGLE}/?for=${encodeURIComponent(String(input))}`, init)
  : real(input, init));
