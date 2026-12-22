/**
 * Story 1.2, criterion 4: the worker's health answer (jobs/scheduleHealth.js) is true only
 * while its schedule loop is alive.
 */
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const cron = require('node-cron');
const { createScheduleHealth, serveScheduleHealth, LATE_MS } = require('../jobs/scheduleHealth');

const MINUTE = 60 * 1000;
const quiet = { warn: jest.fn() };

/** A task due every `every` ms, driven by hand. */
function fakeTask(name, every, clock) {
  return Object.assign(new EventEmitter(), { name, getNextRun: () => new Date(clock.now + every) });
}

it('healthy while runs start on time; late when one job stops being started', () => {
  const clock = { now: 0 };
  const often = fakeTask('often', MINUTE, clock);
  const daily = fakeTask('daily', 24 * 60 * MINUTE, clock);
  const health = createScheduleHealth({ tasks: [often, daily], now: () => clock.now, log: quiet });
  for (let i = 0; i < 10; i += 1) {
    clock.now += MINUTE;
    often.emit('execution:started');
    expect(health.late()).toEqual([]);
  }
  clock.now += MINUTE + LATE_MS;
  expect(health.late()).toEqual([]);
  clock.now += 1;
  expect(health.late()).toEqual(['often']);
});

it('a missed run counts as seen, with one log line: a pause does not leave a daily job late for a day', () => {
  const clock = { now: 0 };
  const daily = fakeTask('daily', 24 * 60 * MINUTE, clock);
  const health = createScheduleHealth({ tasks: [daily], now: () => clock.now, log: quiet });
  clock.now += 24 * 60 * MINUTE + 10 * MINUTE;
  expect(health.late()).toEqual(['daily']);
  daily.emit('execution:missed');
  expect(health.late()).toEqual([]);
  expect(quiet.warn).toHaveBeenCalledTimes(1);
});

it("node-cron's own tasks give the names, next runs and start events it relies on", async () => {
  let ran = 0;
  const task = cron.createTask('* * * * * *', () => { ran += 1; }, { name: 'every-second', timezone: 'Asia/Kolkata' });
  const starts = jest.fn();
  task.on('execution:started', starts);
  task.start();
  const health = createScheduleHealth({ tasks: [task], lateMs: 0, now: () => Date.now() + 1500 });
  expect(health.late()).toEqual(['every-second']); // due within a second
  await new Promise((r) => setTimeout(r, 1200));
  await task.stop();
  expect(ran).toBeGreaterThan(0);
  expect(starts).toHaveBeenCalled();
});

describe('the answer', () => {
  const ask = (address) => new Promise((resolve, reject) => {
    let text = '';
    net.connect({ path: address }).setEncoding('utf8').on('data', (c) => { text += c; }).on('end', () => resolve(text)).on('error', reject);
  });

  it('is "ok", on the address given', async () => {
    const address = path.join(os.tmpdir(), `koott-health-${process.pid}.sock`);
    const server = serveScheduleHealth([fakeTask('often', MINUTE, { now: Date.now() })], { address, platform: 'linux', log: quiet });
    await new Promise((r) => server.once('listening', r));
    expect(await ask(address)).toBe('ok\n');
    await new Promise((r) => server.close(r));
  });

  it('is not served off Linux', () => {
    expect(serveScheduleHealth([], { platform: 'darwin' })).toBeNull();
  });
});
