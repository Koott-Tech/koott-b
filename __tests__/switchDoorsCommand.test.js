/**
 * scripts/switch/doors.js (story 2.3): what it refuses before it connects, and its exit codes. What it
 * does to the row is proved on a real Postgres by deploy/local-aws/doorsProof.js.
 */
const { run } = require('../scripts/switch/doors');

const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://postgres:secret-word@127.0.0.1:54322/postgres' };
const said = [];
const connects = jest.fn();
const go = (argv, env = LOCAL, query = async () => ({ rows: [] })) => {
  said.length = 0;
  connects.mockClear();
  class Client { on() {} async connect() { connects(); } query(...a) { return query(...a); } async end() {} }
  return run({ argv, env, out: (line) => said.push(line), Client });
};

it.each([[[]], [['bookings']], [['bookings', 'closed']], [['status', 'now']], [['status', '--force']], [['jobs', 'open', 'open']], [['status', '--programs=x']], [['status', '--programs']], [['jobs', 'shut', '--programs=2']],
  [['stopped']], [['stopped', 'all', '--by=AB']], [['stopped', '11111111', '--by=AB']], [['stopped', '%', '--by=AB']], [['stopped', '11111111-2222-4333-8444-555555555555']], [['stopped', '11111111-2222-4333-8444-555555555555', '--by=']],
  [['stopped', '11111111-2222-4333-8444-555555555555', '66666666-2222-4333-8444-555555555555', '--by=AB']], [['jobs', 'shut', '--by=AB']], [['status', '--by=AB']]])('%j is not a command: 1, and no database is asked', async (argv) => {
  expect(await go(argv)).toBe(1);
  expect(said[0]).toMatch(/^usage/);
  expect(connects).not.toHaveBeenCalled();
});

it('without a database it cannot tell: 2', async () => {
  expect(await go(['status'], {})).toBe(2);
});

it('production only with --allow-production, and never the password in a line', async () => {
  const env = { ...LOCAL, KOOTT_ENV: 'production', DATABASE_URL: 'postgresql://koott_owner:secret-word@db.example.test:5432/koott' };
  expect(await go(['bookings', 'shut'], env)).toBe(1);
  expect(said.join('\n')).toMatch(/Refusing/);
  expect(connects).not.toHaveBeenCalled();
  await go(['bookings', 'shut', '--allow-production'], env);
  expect(connects).toHaveBeenCalledTimes(1);
  expect(said.join('\n')).not.toContain('secret-word');
});

it('an error is 2, with its code and not its text; a missing migration is named', async () => {
  const fails = (code) => async () => { throw Object.assign(new Error('a row of somebody'), { code }); };
  expect(await go(['status'], LOCAL, fails('42P01'))).toBe(2);
  expect(said.at(-1)).toContain('0087');
  expect(await go(['jobs', 'open'], LOCAL, fails('57014'))).toBe(2);
  expect(said.at(-1)).toContain('57014');
  expect(said.join('\n')).not.toContain('somebody');
});

const ID = '11111111-2222-4333-8444-555555555555';
const line = (more) => ({ program: ID, turn: 2, busy: 0, jobs: [], heard: new Date(), ago: 1, silent: false, ...more });
const worker = (more) => line({ turn: null, jobs: ['refund-check'], ...more });
const heard = (young, programs, lines = [], row = {}, stopped = []) => async (sql) => {
  if (/as young from public.switch_doors/.test(sql)) return { rows: [{ bookings: 'shut', jobs: 'shut', turn: 2, young, ...row }] };
  if (/switch_door_stopped/.test(sql)) return { rows: stopped };
  if (/switch_door_programs/.test(sql)) return { rows: [...Array.from({ length: programs }, () => line()), ...lines] };
  return { rows: /session_work/.test(sql) ? [{ inHand: 0, left: 0 }] : [] };
};
it('bookings shut a moment ago: 1 though nobody has anything in hand, and 0 later', async () => {
  expect(await go(['status'], LOCAL, heard(true, 1))).toBe(1);
  expect(JSON.parse(said.at(-1))).toMatchObject({ tooEarly: true, underWay: true, programs: 1 });
  expect(await go(['status'], LOCAL, heard(false, 1))).toBe(0);
});

it('no program heard of: 2, unless the number that should run is given and is the one heard of', async () => {
  expect(await go(['status'], LOCAL, heard(false, 0))).toBe(2);
  expect(JSON.parse(said.at(-1))).toMatchObject({ cannotTell: true, programsExpected: null });
  for (const [given, there, code] of [[0, 0, 0], [2, 2, 0], [2, 0, 1], [2, 1, 1], [2, 3, 1], [0, 1, 1]]) {
    expect([given, there, await go(['status', `--programs=${given}`], LOCAL, heard(false, there))]).toEqual([given, there, code]);
    if (code) expect(said.join('\n')).toContain(`${there} heard of in the last 2 minutes, ${given} expected`);
  }
});

it('a job that only its worker\'s line names is under way', async () => {
  expect(await go(['status'], LOCAL, heard(false, 1, [worker()]))).toBe(1);
  expect(JSON.parse(said.at(-1)).jobsRunning).toEqual(['refund-check']);
});

it('a program that is silent with work in its line: 2 however long ago, named, with what a person does', async () => {
  const silent = { silent: true, ago: 9e6 };
  for (const [l, words] of [[worker(silent), 'ran refund-check'], [line({ ...silent, busy: 1 }), '1 change(s) in hand'], [line({ ...silent, turn: 1 }), 'does not know of the shut door']]) {
    expect(await go(['status', '--programs=1'], LOCAL, heard(false, 1, [l]))).toBe(2);
    const text = said.join('\n');
    for (const w of [words, 'desired count', `doors.js stopped ${ID} --by=AB`]) expect(text).toContain(w);
    expect(JSON.parse(said.at(-1))).toMatchObject({ cannotTell: true, underWay: true, programs: 1, lost: [{ program: ID }] });
  }
  expect(JSON.parse(said.at(-1)).jobsRunning).toEqual([]);
  // One that had nothing in hand and knew of the door has only gone; and with the doors open nothing is waited for.
  expect(await go(['status', '--programs=1'], LOCAL, heard(false, 1, [line(silent)]))).toBe(0);
  expect(await go(['status'], LOCAL, heard(false, 1, [worker(silent)], { bookings: 'open', jobs: 'open' }))).toBe(0);
  expect(said.join('\n')).toContain(`stopped ${ID}`);
});

it('stopped: exactly that program, silent for 2 minutes, with initials; status shows it afterwards', async () => {
  const asked = [];
  const db = (gone, there) => async (sql, values) => { asked.push([sql, values]); return { rows: /delete/.test(sql) ? gone : there }; };
  expect(await go(['stopped', ID, '--by=AB'], LOCAL, db([worker({ said_at: new Date() })], []))).toBe(0);
  expect(asked).toEqual([[expect.stringMatching(/program = \$1 and seen_at <=/), [ID, 120, 'AB']]]);
  expect(await go(['stopped', ID, '--by=AB'], LOCAL, db([], [{ ago: 3 }]))).toBe(1);
  expect(said.at(-1)).toContain('heard of 3 s ago');
  expect(await go(['stopped', ID, '--by=AB'], LOCAL, db([], []))).toBe(1);
  const note = { program: ID, jobs: ['refund-check'], busy: 0, heard: new Date(), at: new Date(), by: 'AB' };
  expect(await go(['status'], LOCAL, heard(false, 1, [], {}, [note]))).toBe(0);
  expect(said.join('\n')).toMatch(new RegExp(`by AB, .*${ID} \\(ran refund-check`));
  // It is heard of after all: it counts again.
  expect(await go(['status'], LOCAL, heard(false, 1, [worker()], {}, [note]))).toBe(1);
});
