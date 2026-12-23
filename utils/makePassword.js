/**
 * The one place koott-b makes a password for somebody (story 5.9): a new therapist, a new
 * colleague, a client account made by a booking or a lead, and the logins of the seed scripts.
 *
 * Twenty letters and digits from node's crypto, in four groups so they can be read out and typed
 * (H7kTq-m4RxW-c9PvN-2hYsd), without the ones that look alike (0 O, 1 I l). Nothing in it comes
 * from a name, an email or a fixed word. About 115 bits of chance.
 *
 * Each is checked with the policy people's own passwords must pass (utils/passwordPolicy.js), so a
 * run, a sequence or a missing kind of character is thrown away and another is made. A source of
 * chance that never gives a good one is an error, not a weak password.
 *
 * The caller shows it once or not at all, and never logs it.
 */
const crypto = require('crypto');
const { validatePassword } = require('./passwordPolicy');

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const GROUPS = 4;
const GROUP = 5;
const TRIES = 100; // about 1 in 20 is thrown away, so 100 in a row means the source is broken

/** `pick(n)` gives a whole number from 0 up to, not including, n. Only a test passes its own. */
function makePassword(pick = crypto.randomInt) {
  for (let i = 0; i < TRIES; i += 1) {
    const group = () => Array.from({ length: GROUP }, () => LETTERS[pick(LETTERS.length)]).join('');
    const password = Array.from({ length: GROUPS }, group).join('-');
    if (validatePassword(password).valid) return password;
  }
  throw new Error('No password could be made: the source of random numbers is not working');
}

module.exports = { makePassword };
