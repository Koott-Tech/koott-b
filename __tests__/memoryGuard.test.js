/**
 * server.js's memory guard (middleware/security.js memoryMonitor): above 1 GB of heap it
 * answers 503, above 500 MB it raises an alert and lets the request through.
 *
 * Tests that load server.js (support/serverApp.cjs) give the guard a small heap reading,
 * because in Jest it would read the worker's heap (every earlier test file plus coverage),
 * not the app's: CI at 0b3e89b reached 1026 MB and answered 503 to a whole file. This file
 * keeps the guard's own behaviour tested.
 */
jest.mock('../utils/securityMonitor', () => ({ trackMemoryAlert: jest.fn() }));
jest.mock('../utils/securityNotifications', () => ({ createAlert: jest.fn() }));

const { memoryMonitor } = require('../middleware/security');
const securityMonitor = require('../utils/securityMonitor');
const securityNotifications = require('../utils/securityNotifications');

const MB = 1024 * 1024;
const realMemoryUsage = process.memoryUsage;
let warn;

function run(heapMb) {
  process.memoryUsage = () => ({ ...realMemoryUsage.call(process), heapUsed: heapMb * MB });
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  memoryMonitor({}, res, next);
  return { res, next };
}

beforeEach(() => {
  jest.clearAllMocks();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  process.memoryUsage = realMemoryUsage;
  warn.mockRestore();
});

describe('memory guard', () => {
  it('lets a request through under 500 MB with no alert', () => {
    const { res, next } = run(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(securityNotifications.createAlert).not.toHaveBeenCalled();
  });

  it('alerts but lets a request through between 500 MB and 1 GB', () => {
    const { res, next } = run(800);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(securityMonitor.trackMemoryAlert).toHaveBeenCalledWith(800);
    expect(securityNotifications.createAlert).toHaveBeenCalledWith('high_memory_usage', 'medium', expect.objectContaining({ threshold: 500 }));
  });

  it('answers 503 above 1 GB', () => {
    const { res, next } = run(1026);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Service temporarily unavailable' }));
  });
});
