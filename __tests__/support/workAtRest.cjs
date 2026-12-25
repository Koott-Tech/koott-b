/**
 * Runs around every test (package.json, jest.setupFilesAfterEnv). The work after a booking (link, calendar,
 * messages) goes on when the answer is out. A test must not end before it: the work would then run
 * into the next test, or after the file with nothing left to load, which turns the run red by chance.
 */
const file = require.resolve('../../services/sessionCreationService');
const [later, now] = [setTimeout, Date.now]; // the real ones, also when a test has its own clock
const MOST_MS = 20000;
const queue = () => require.cache[file]?.exports?.bookingQueue; // only when the test loaded it

async function atRest() {
  await new Promise((done) => { later(done, 0); }); // what a test started in its last step
  const q = queue();
  const until = now() + MOST_MS;
  while (q && (q.running || q.queue.length)) {
    if (now() > until) throw new Error(`The work after a booking still runs ${MOST_MS / 1000} s after this test`);
    await new Promise((done) => { later(done, 5); });
  }
}

afterEach(atRest, MOST_MS + 5000);
afterAll(async () => {
  await atRest();
  // A next try that waits for its time does not come once the file is over
  queue()?.wake?.forEach((go) => clearTimeout(go.timer));
}, MOST_MS + 5000);
