/**
 * server.js's memory guard (middleware/security.js memoryMonitor), measured against the heap Node
 * may really use (story 5.9): above 90% of it a request gets 503, above 75% an alert is raised and
 * the request goes on. Its old limits, 500 MB and 1 GB, are more than a 512 MB container has.
 *
 * Tests that load server.js (support/serverApp.cjs) give the guard a small heap reading,
 * because in Jest it would read the worker's heap (every earlier test file plus coverage),
 * not the app's: CI at 0b3e89b reached 1026 MB and answered 503 to a whole file. This file
 * keeps the guard's own behaviour tested.
 */
jest.mock('../utils/securityMonitor', () => ({ trackMemoryAlert: jest.fn() }));
jest.mock('../utils/securityNotifications', () => ({ createAlert: jest.fn() }));

const v8 = require('v8');
const { memoryMonitor } = require('../middleware/security');
const securityMonitor = require('../utils/securityMonitor');
const securityNotifications = require('../utils/securityNotifications');

const MB = 1024 * 1024;
const realMemoryUsage = process.memoryUsage;
let warn;

function run(heapMb, limitMb = 256, req = {}) {
  jest.spyOn(v8, 'getHeapStatistics').mockReturnValue({ heap_size_limit: limitMb * MB });
  process.memoryUsage = () => ({ ...realMemoryUsage.call(process), heapUsed: heapMb * MB });
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  memoryMonitor(req, res, next);
  return { res, next };
}

let now = 0;
beforeEach(() => {
  jest.clearAllMocks();
  now += 10 * 60 * 1000; // each test long after the last warning
  jest.spyOn(performance, 'now').mockImplementation(() => now);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  process.memoryUsage = realMemoryUsage;
  jest.restoreAllMocks();
});

describe('memory guard', () => {
  it('lets a request through under 75% of the heap limit with no alert', () => {
    const { res, next } = run(190);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(securityNotifications.createAlert).not.toHaveBeenCalled();
  });

  it('alerts but lets a request through between 75% and 90%', () => {
    const { res, next } = run(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(securityMonitor.trackMemoryAlert).toHaveBeenCalledWith(200);
    expect(securityNotifications.createAlert).toHaveBeenCalledWith('high_memory_usage', 'medium', expect.objectContaining({ threshold: 192 }));
  });

  it('answers 503 above 90%', () => {
    const { res, next } = run(231);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Service temporarily unavailable' }));
  });

  it('a larger machine has a larger limit: 800 MB of 4 GB is nothing to report', () => {
    const { next } = run(800, 4096);
    expect(next).toHaveBeenCalledTimes(1);
    expect(securityNotifications.createAlert).not.toHaveBeenCalled();
  });

  it('warns once a minute, not at every request: each warning is a row in the database', () => {
    for (let i = 0; i < 50; i += 1) run(200);
    expect(securityMonitor.trackMemoryAlert).toHaveBeenCalledTimes(1);
    expect(securityNotifications.createAlert).toHaveBeenCalledTimes(1);
    now += 61 * 1000;
    run(200);
    expect(securityNotifications.createAlert).toHaveBeenCalledTimes(2);
  });

  it('never refuses a payment notice', () => {
    const { ruleFor } = require('../middleware/bodyLimits');
    const ruled = (path) => ({ bodyRule: ruleFor({ method: 'POST', path }) });
    expect(run(250, 256, ruled('/api/payment/webhook')).next).toHaveBeenCalledTimes(1);
    expect(run(250, 256, ruled('/api/payment/success')).res.status).toHaveBeenCalledWith(503);
  });
});
