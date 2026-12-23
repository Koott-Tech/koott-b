/** The thread that does the work of utils/passwordHash.js. It keeps nothing and logs nothing. */
const { parentPort } = require('worker_threads');
const bcrypt = require('bcryptjs');

parentPort.on('message', ({ password, cost, stored, compare }) => {
  try {
    parentPort.postMessage({ value: compare ? bcrypt.compareSync(password, stored) : bcrypt.hashSync(password, cost) });
  } catch (err) {
    parentPort.postMessage({ error: err.message }); // "Illegal arguments: string, undefined": kinds, no values
  }
});
