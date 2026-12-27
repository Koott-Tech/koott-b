// What only the old side has (story 2.3), without a server: scripts/database-copy/onlyThere.js. deploy/local-aws/proveBack.js has it on two real ones.
jest.mock('../scripts/database-copy/backSides', () => ({ notSame: jest.fn(), refusedRows: jest.fn() }));
jest.mock('../scripts/database-copy/backSlot', () => ({ readNew: jest.fn() }));
jest.mock('../scripts/database-copy/look', () => ({ wholeOf: jest.fn(), typesOf: jest.fn() }));
const { notSame, refusedRows } = require('../scripts/database-copy/backSides');
const { readNew } = require('../scripts/database-copy/backSlot');
const { wholeOf, typesOf } = require('../scripts/database-copy/look');
const { lookAtRows } = require('../scripts/database-copy/onlyThere');

const row = (id, how, table = 'payments') => ({ table, id, how });
const [ONLY, DIFFERS, MISSING] = ['only on the old side', 'differs', 'missing on the old side'];
const at = (confirmed) => ({ slot: { confirmed }, inserted: '0/200', written: '0/200' });
let asked;
/** `came`, `changed`: ids whose own time there says no. */
const old = (before = [], changedBefore = before) => ({ query: async (sql, [ids]) => { asked.push(sql); return { rows: ids.map((id) => ({ id, came: !before.includes(id), changed: !changedBefore.includes(id) })) }; } });
const look = (more = {}) => lookAtRows({ old: old(), fresh: {}, feed: 'none', openedAt: 'x', ms: 0, ...more });
beforeEach(() => {
  jest.clearAllMocks();
  asked = [];
  refusedRows.mockResolvedValue([]); notSame.mockResolvedValue([]); wholeOf.mockResolvedValue('now'); readNew.mockResolvedValue(at('0/200'));
  typesOf.mockResolvedValue(new Map([['id', 'uuid'], ['created_at', 'timestamp with time zone'], ['updated_at', 'timestamp with time zone']]));
});

it('whichever file is loaded first, none is only half there', () => {
  for (const first of ['copy', 'back', 'writes', 'mayOpen', 'onlyThere', 'waiting', 'backSides']) {
    const r = require('child_process').spawnSync(process.execPath, ['-e', `require('./scripts/database-copy/${first}'); if (!require('./scripts/database-copy/state').readNew) process.exit(3)`], { cwd: require('path').join(__dirname, '..'), env: { PATH: process.env.PATH }, encoding: 'utf8' });
    expect([first, r.status, r.stderr]).toEqual([first, 0, '']);
  }
});

describe('with a feed', () => {
  it('that brought everything, each row that is not the same is the old system\'s', async () => {
    notSame.mockResolvedValue([row('a', ONLY), row('b', DIFFERS), row('c', MISSING)]);
    expect(await look({ feed: 'running' })).toEqual({ rows: [row('a', ONLY), row('b', DIFFERS), row('c', MISSING)], why: 'took' });
  });
  it('that has not, nobody knows, and it is not taken for good', async () => {
    notSame.mockResolvedValue([row('a', DIFFERS)]);
    readNew.mockResolvedValueOnce(at('0/100')).mockResolvedValue(at('0/100'));
    for (const feed of ['running', 'waiting']) expect(await look({ feed })).toEqual({ rows: [row('a', DIFFERS)], why: 'behind' });
    readNew.mockResolvedValue({ slot: null, inserted: '0/200', written: '0/200' }); // lost
    expect((await look({ feed: 'waiting' })).why).toBe('behind');
  });
  it('it waits for the last changes, and looks again', async () => {
    notSame.mockResolvedValueOnce([row('a', DIFFERS)]).mockResolvedValue([]);
    readNew.mockResolvedValueOnce(at('0/100')).mockResolvedValueOnce(at('0/100')).mockResolvedValue(at('0/200'));
    expect(await look({ feed: 'running', ms: 5000 })).toEqual({ rows: [], why: null });
  });
  it('a row that is missing there was deleted by the old system', async () => {
    notSame.mockResolvedValue([row('c', MISSING)]);
    expect(await look({ feed: 'running' })).toEqual({ rows: [row('c', MISSING)], why: 'took' });
  });
  it('a row that was passed over is named too: the old system may have changed it since', async () => {
    refusedRows.mockResolvedValue([{ table: 'payments', id: 'a' }]);
    notSame.mockResolvedValue([row('a', DIFFERS)]);
    expect(await look({ feed: 'running' })).toEqual({ rows: [row('a', DIFFERS)], why: 'passed' });
    notSame.mockResolvedValue([row('a', DIFFERS), row('b', DIFFERS)]);
    expect(await look({ feed: 'running' })).toEqual({ rows: [row('a', DIFFERS), row('b', DIFFERS)], why: 'took' });
  });
});

describe('without a feed the new side went on alone', () => {
  const rows = [row('a', ONLY), row('b', DIFFERS), row('c', MISSING)];
  it('the old side is what it was: nothing came, and no row has to be read', async () => {
    expect(await look({ was: 'now' })).toEqual({ rows: [], why: null });
    expect(notSame).not.toHaveBeenCalled();
  });
  it('the same, and rows were left behind then: those that still differ, and no other one', async () => {
    notSame.mockResolvedValue(rows);
    const left = [{ table: 'payments', id: 'a' }, { table: 'sessions', id: 'b' }, { table: 'payments', id: 'gone' }];
    expect(await look({ was: 'now', left })).toEqual({ rows: [row('a', ONLY)], why: 'left' });
    notSame.mockResolvedValue(rows.slice(1));
    expect(await look({ was: 'now', left })).toEqual({ rows: [], why: null });
  });
  it('not noted what it was: every row that is there and not the same is named, the surest first', async () => {
    notSame.mockResolvedValue(rows);
    // Its own time says nothing: most updates of the old system leave it as it is.
    expect(await look({ old: old(['a']) })).toEqual({ rows: [row('b', DIFFERS), row('a', ONLY)], why: 'took', blind: true });
    expect(await look({ old: old(['a', 'b']) })).toEqual({ rows: rows.slice(0, 2), why: 'untold', blind: true });
    notSame.mockResolvedValue([row('c', MISSING)]);
    expect(await look()).toEqual({ rows: [], why: null, blind: true });
  });
  it('it is another one: all of them are named, and without one it is still said', async () => {
    notSame.mockResolvedValue(rows);
    expect(await look({ was: 'before', old: old(['a', 'b']) })).toEqual({ rows: rows.slice(0, 2), why: 'unknown', blind: true });
    expect(await look({ was: 'before', old: old(['b']) })).toEqual({ rows: rows.slice(0, 2), why: 'took', blind: true });
    expect((await look({ was: 'before', old: old(['a', 'b']), left: [{ table: 'payments', id: 'c' }] })).rows).toEqual([rows[2], rows[0], rows[1]]); // deleted there before the end
    notSame.mockResolvedValue([row('c', MISSING)]);
    expect(await look({ was: 'before' })).toEqual({ rows: [], why: 'unknown', blind: true });
    expect(await look({ unseen: true })).toEqual({ rows: [], why: 'unseen', blind: true });
  });
  it('a row without a time counts as the old system\'s', async () => {
    notSame.mockResolvedValue([row('a', DIFFERS, 'security_logs')]);
    typesOf.mockResolvedValue(new Map([['id', 'uuid'], ['created_at', 'timestamp with time zone']]));
    await look();
    expect(asked[0]).toMatch(/true as changed/);
    expect(asked[0]).toMatch(/coalesce\(greatest\("created_at"::timestamptz\) >= \$2::timestamptz, true\) as came/);
  });
});
