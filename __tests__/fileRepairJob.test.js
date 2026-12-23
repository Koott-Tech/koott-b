/** Parallel AWS story 3.1, criterion 4: the job file-repair, and how staff learn of a file that needs a person. */
jest.mock('../utils/storage', () => ({ inBoth: jest.fn() }));
jest.mock('../utils/fileRepairs', () => ({ counts: jest.fn() }));
jest.mock('../utils/people', () => ({ teamByName: jest.fn(async () => ({ id: 'ops' })) }));
jest.mock('../controllers/tasksController', () => ({ createTask: jest.fn() }));

const { runFileRepair } = require('../jobs/fileRepairJob');
const { byName } = require('../jobs/registry');
const { offReason } = require('../jobs/runner');
const { inBoth } = require('../utils/storage');
const { counts } = require('../utils/fileRepairs');
const { createTask } = require('../controllers/tasksController');

const files = { repairDue: jest.fn(), repairCounts: jest.fn() };
const answers = (due, needsPerson = 0) => { files.repairDue.mockResolvedValue(due); files.repairCounts.mockResolvedValue({ waiting: needsPerson, needsPerson }); };
beforeEach(() => { jest.clearAllMocks(); inBoth.mockReturnValue(files); process.env.STORAGE_MODE = 'both'; });
afterAll(() => { delete process.env.STORAGE_MODE; });

test('it is a live job: off without LIVE_JOBS=on', () => {
  expect(byName('file-repair').live).toBe(true);
  expect(offReason(byName('file-repair'))).toBe('live-jobs-off');
});

test('with supabase it looks at nothing', async () => {
  delete process.env.STORAGE_MODE;
  expect(await runFileRepair()).toEqual({ idle: true });
  expect(inBoth).not.toHaveBeenCalled();
  expect(counts).not.toHaveBeenCalled();
});

test('with s3 it says when files were left waiting', async () => {
  process.env.STORAGE_MODE = 's3';
  counts.mockResolvedValue({ waiting: 0, needsPerson: 0 });
  expect(await runFileRepair()).toEqual({ idle: true });
  counts.mockResolvedValue({ waiting: 2, needsPerson: 0 });
  expect(await runFileRepair()).toMatchObject({ success: false, reason: expect.stringContaining('2 file(s)') });
});

test('it says what it did', async () => {
  answers({ repaired: 0, failed: 0 });
  expect(await runFileRepair()).toEqual({ idle: true });
  answers({ repaired: 3, failed: 0 });
  expect(await runFileRepair()).toEqual({ success: true, repaired: 3 });
  answers({ repaired: 3, failed: 1 });
  expect(await runFileRepair()).toMatchObject({ success: false });
  expect(createTask).not.toHaveBeenCalled();
});

test('files that need a person become one task a day for Operations: a number, no name', async () => {
  answers({ repaired: 0, failed: 0 }, 2);
  expect(await runFileRepair()).toMatchObject({ success: false, reason: expect.stringContaining('2 need a person') });
  expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/^2 uploaded files are/), assignee_type: 'team', assignee_id: 'ops', auto_key: expect.stringMatching(/^file_repairs:\d{4}-\d{2}-\d{2}$/) }), { type: 'system' });
});
