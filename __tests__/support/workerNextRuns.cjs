/**
 * Run as its own process by __tests__/worker.test.js, once with TZ=UTC and once with
 * TZ=Asia/Kolkata (a Jest worker cannot change its own time zone): fixes the clock at the
 * instant given as the first argument, schedules every registry job the way `node worker.js`
 * does, and prints { localHour, ran, next: { <job>: <next run, ISO> } } as JSON. No job runs:
 * the tasks are stopped before the process exits. Preload ./noDotenv.cjs (`node -r`).
 */
const FIXED = Date.parse(process.argv[2]);
const RealDate = Date;
global.Date = class FixedDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(FIXED); }
  static now() { return FIXED; }
};

const worker = require('../../worker');

let ran = 0;
const runner = { run: () => { ran += 1; }, idle: async () => ({ done: true, running: [] }) };
const { JOBS } = require('../../jobs/registry');
const tasks = worker.scheduleJobs({ runner });
const next = Object.fromEntries(tasks.map((t, i) => [JOBS[i].name, t.getNextRun().toISOString()]));
Promise.all(tasks.map((t) => t.stop())).then(() => {
  process.stdout.write(JSON.stringify({ localHour: new Date().getHours(), ran, next }));
  process.exit(0);
});
