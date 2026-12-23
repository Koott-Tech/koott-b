/** The thread that does the work of utils/passwordHash.js. It keeps nothing and logs nothing. */
const crypto = require('crypto');
const { parentPort } = require('worker_threads');
const bcrypt = require('bcryptjs');

const BCRYPT = /^\$2[aby]\$(\d\d)\$[./A-Za-z0-9]{53}$/;
const NOBODY = crypto.randomBytes(40).toString('hex').slice(0, 53);
const nobodysHash = (cost) => `$2b$${String(cost).padStart(2, '0')}$${NOBODY}`;

/**
 * Is this the password? Always the work of one hash of `cost` (story 5.10): without a hash to check,
 * one that nothing matches is checked, and a cheaper one from before is topped up (each step of the
 * cost is twice the work: 10, then 10 and 11 again, make a 12). One piece of work, so it waits once.
 */
function check(typed, stored, cost) {
  const its = Number((BCRYPT.exec(String(stored || '')) || [])[1]);
  if (!its) {
    bcrypt.compareSync(typed, nobodysHash(cost));
    return false;
  }
  const same = bcrypt.compareSync(typed, stored);
  for (let c = its; c < cost; c += 1) bcrypt.compareSync(typed, nobodysHash(c));
  return same && typed !== '';
}

function answer(task) {
  if (task.check) return check(task.password, task.stored, task.cost);
  return task.compare ? bcrypt.compareSync(task.password, task.stored) : bcrypt.hashSync(task.password, task.cost);
}

if (parentPort) {
  parentPort.on('message', (task) => {
    try {
      parentPort.postMessage({ value: answer(task) });
    } catch (err) {
      parentPort.postMessage({ error: err.message }); // "Illegal arguments: string, undefined": kinds, no values
    }
  });
}

module.exports = { check }; // for its test
