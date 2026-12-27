/**
 * A booking or payment of the old system is never lost unseen (story 2.3): the commands one after the other, on a
 * new side that remembers its notes. The rows are given here; deploy/local-aws/proveBack.js has it on real databases.
 */
jest.mock('../scripts/production-upgrade/rules', () => ({ ...jest.requireActual('../scripts/production-upgrade/rules'), state: jest.fn(async () => []) }));
const backSides = require('../scripts/database-copy/backSides');
const backFeed = require('../scripts/database-copy/backFeed');
const waiting = require('../scripts/database-copy/waiting');
const { TABLES } = require('../scripts/database-copy/sides');
const back = require('../scripts/database-copy/back');
const copy = require('../scripts/database-copy/copy');

const ENV = { KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://a:made-up@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:made-up@localhost:5502/koott', BACK_LOGIN_URL: 'postgresql://koott_back:made-up-made-up-1@localhost:5502/koott' };
const FED = { back_marked: {}, back_started: {} };
const THEIRS = { table: 'payments', id: 'p1', how: 'only on the old side' };
const CHANGED = { table: 'sessions', id: 's1', how: 'differs' };
const DELETED = { table: 'sessions', id: 's2', how: 'missing on the old side' };

/** state: notes; whole, what the old side holds; rows, what is not the same; refused, the rows passed over; shut; opened. */
function world({ notes = {}, ...more } = {}) {
  const state = { notes: new Map(Object.entries(notes)), whole: '3:1', rows: [], refused: [], shut: true, opened: true, ...more };
  const rows = (list) => ({ rows: list, rowCount: list.length });
  const query = async (sql, values) => {
    const text = sql.text || sql;
    if (/insert into production_upgrade\.copy_notes/.test(text)) { state.notes.set(values[0], JSON.parse(values[2])); return rows([]); }
    if (/delete from production_upgrade\.copy_notes/.test(text)) { values[0].forEach((n) => state.notes.delete(n)); return rows([]); }
    if (/insert into public\.old_system_handover/.test(text)) { state.opened = true; return rows([]); }
    if (/drop table if exists production_upgrade\.back_refused/.test(text)) { state.refused = []; return rows([]); }
    if (/^\s*(insert|update|delete|create|drop|alter|do)\b/i.test(text)) return rows([]);
    if (/from production_upgrade\.skipped_rows/.test(text)) return rows([]);
    if (/from production_upgrade\.copy_notes/.test(text)) return rows([...state.notes].map(([what, details]) => ({ what, at: new Date(0), moment: 'x', details })));
    if (/from production_upgrade\.back_refused/.test(text)) return rows(state.refused);
    if (/to_regclass\('public\.old_system_handover'\)/.test(text)) return rows([{ yes: state.opened }]);
    if (/from public\.old_system_handover/.test(text)) return rows([{ moment: 'x', at: '2027-01-01' }]);
    if (/to_regclass\('content_load/.test(text)) return rows([{ there: false }]);
    if (/to_regclass\(\$1\)/.test(text)) return rows([{ yes: true }]);
    if (/pg_trigger t join pg_class/.test(text)) return rows(TABLES.map((t) => ({ t, on: true })));
    if (/hashtextextended/.test(text)) return rows([{ is: state.whole }]);
    if (/pg_subscription_rel/.test(text)) return rows([{ t: [] }]); // tables still loading
    // While a feed is marked it runs, and everything has arrived.
    const slot = state.notes.has('back_marked') ? { active: true, confirmed: state.notes.has('behind') ? '0/0' : '0/1', held: 0 } : null;
    if (/as inserted/.test(text)) return rows([{ slot, publication: 0, keep: '-1', inserted: '0/1', written: '0/1' }]);
    if (/select active from pg_replication_slots/.test(text)) return rows(slot ? [slot] : []);
    if (/default_transaction_read_only/.test(text) && /as closed/.test(text)) return rows([{ closed: state.shut, logins: false, still: [], api: null }]);
    if (/pg_current_wal_lsn\(\)::text as now/.test(text)) return rows([{ now: '0/1' }]);
    if (/ as came,/.test(text)) return rows(values[0].map((id) => ({ id, came: false, changed: false }))); // the rows' own times say nothing
    return rows([]);
  };
  const Client = class { on() {} async end() {} constructor({ connectionString }) { this.query = query; this.old = /5501/.test(connectionString); } async connect() { if (state.away && this.old) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } };
  const run = async (what, ...argv) => { const lines = []; const code = await what.run({ argv, env: ENV, out: (l) => lines.push(l), Client, waitMs: 0 }); return { code, text: lines.join('\n') }; };
  jest.spyOn(backSides, 'notSame').mockImplementation(async () => state.rows);
  jest.spyOn(backFeed, 'state').mockImplementation(async () => (state.notes.has('back_marked') && !state.removed ? { on: true, errors: 0 } : null));
  jest.spyOn(backFeed, 'remove').mockImplementation(async () => { state.removed = true; });
  // The slot is gone once the feed's end took it away.
  jest.spyOn(require('../scripts/database-copy/backSlot'), 'unpublish').mockImplementation(async () => { state.notes.delete('back_marked'); });
  return { state, back: (...argv) => run(back, ...argv), open: (...argv) => run(copy, 'open', ...argv), end: (...argv) => run(back, 'end', ...argv) };
}
const LOOKED = (n) => [`--looked-at=${n}`, '--by=AB'];
afterEach(() => jest.restoreAllMocks());

describe('the ordinary openings do not refuse', () => {
  it('the first one, on the night of the switch, does not even look at the rows', async () => {
    jest.spyOn(waiting, 'notArrived').mockResolvedValue({ rows: [] });
    const w = world({ notes: { ...FED, stopped: {}, compared: { equal: true } }, opened: false, rows: [THEIRS] });
    expect(await w.open()).toMatchObject({ code: 0, text: expect.stringMatching(/Open: 37 tables/) });
    expect(backSides.notSame).not.toHaveBeenCalled();
  });
  it('after a clean return the old system took nothing in', async () => {
    const w = world({ notes: FED });
    expect((await w.end('--going-back')).code).toBe(0);
    const { code, text } = await w.open();
    expect([code, /Open: 37 tables/.test(text), /missing|deleted|Opened although/.test(text)]).toEqual([0, true, false]);
    expect((await w.open()).code).toBe(0); // closed for a while, and opened once more
  });
  it('closed for a while, with a feed, and after a clean end of it', async () => {
    const w = world({ notes: FED });
    expect((await w.open()).code).toBe(0);
    // The site goes on writing at the end: what still arrives is no write of the old system.
    backFeed.remove.mockImplementation(async () => { w.state.removed = true; w.state.whole = '4:2'; });
    expect((await w.end('--never-going-back')).code).toBe(0);
    w.state.rows = [CHANGED, DELETED]; // from here on the new side goes on alone, so these are its own
    expect((await w.open()).code).toBe(0);
  });
});

describe('Koott stays, and the way back is given up', () => {
  it('a payment of the old system from before is named at the next opening, until a person looked', async () => {
    const w = world({ notes: FED, rows: [THEIRS] });
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/written or deleted by the old system.*payments p1/) });
    expect(await w.end('--never-going-back')).toMatchObject({ code: 0, text: expect.stringMatching(/LEFT BEHIND: 1 row/) });
    expect(w.state.notes.get('old_side').left).toEqual([{ table: 'payments', id: 'p1' }]);
    w.state.rows = [THEIRS, CHANGED]; // the second one was changed here since
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/ 1 row\(s\) were not the same when the way back was given up.*payments p1\. Nothing/) });
    expect((await w.open(...LOOKED(1))).code).toBe(0);
    expect((await w.open()).code).toBe(0); // and it is not asked for again
  });
  it('the same with a row the old system deleted, although the feed had brought everything', async () => {
    const w = world({ notes: FED, rows: [DELETED] });
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/written or deleted by the old system.*sessions s2/) });
    expect((await w.end('--never-going-back')).code).toBe(0);
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/way back was given up.*sessions s2/) });
  });
  it('a payment that comes while the feed is taken away is seen, whenever it comes', async () => {
    // Before what the old side is gets noted: then it is a row that was left.
    const w = world({ notes: FED });
    backFeed.remove.mockImplementation(async () => { Object.assign(w.state, { removed: true, whole: '4:2', rows: [THEIRS] }); });
    await w.end('--never-going-back');
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/way back was given up.*payments p1/) });
    // After it: then the old side is another one.
    const x = world({ notes: FED });
    backSides.notSame.mockImplementation(async () => { if (x.state.removed && x.state.whole === '3:1') Object.assign(x.state, { whole: '4:2', rows: [THEIRS] }); return []; });
    await x.end('--never-going-back');
    backSides.notSame.mockImplementation(async () => x.state.rows);
    expect(await x.open()).toMatchObject({ code: 1, text: expect.stringMatching(/not what it was.*payments p1/) });
  });
  it('when nobody could look at the old side, or it took writes, the next opening asks, also without a row', async () => {
    for (const [argv, shut] of [[['--new-side-only'], true], [[], false]]) {
      const w = world({ notes: FED, shut });
      expect((await w.end('--never-going-back', ...argv)).code).toBe(0);
      expect(w.state.notes.get('old_side')).toEqual({ unseen: true }); // never what it held then
      w.state.shut = true;
      expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/could not be reached or took writes.*--looked-at=0/) });
      expect((await w.open(...LOOKED(0))).code).toBe(0);
      expect((await w.open()).code).toBe(0);
    }
  });
});

it('a payment that comes between the look and the note of a return is seen', async () => {
  const w = world({ notes: FED });
  let looks = 0;
  backSides.notSame.mockImplementation(async () => { looks += 1; if (looks === 1) { w.state.rows = [THEIRS]; w.state.whole = '4:2'; return []; } return w.state.rows; });
  expect((await w.end('--going-back')).code).toBe(0);
  expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/nobody knows which system did that/) });
});

it('the old side is another one than noted, and no row is different: refused until a person looked', async () => {
  const w = world({ notes: { old_side: { was: 'another' } }, rows: [DELETED] });
  expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/not what it was.*--looked-at=0/) });
  expect((await w.open(...LOOKED(1))).code).toBe(1);
  expect((await w.open(...LOOKED(0))).code).toBe(0);
  expect(w.state.notes.get('old_side').was).toMatch(/^[0-9a-f]{64}$/);
});

it('a row that skip passed over, and the old system may have changed since, is named', async () => {
  const w = world({ notes: FED, rows: [CHANGED], refused: [{ table: 'sessions', id: 's1', reason: 'made up' }] });
  expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/passed over with .*skip .*sessions s1.*--looked-at=1/) });
  expect((await w.open(...LOOKED(1))).code).toBe(0);
});

it('opened while the old side takes writes: what it holds then is not noted, and an earlier note stays', async () => {
  const w = world();
  await w.open();
  const { was } = w.state.notes.get('old_side');
  Object.assign(w.state, { shut: false, whole: '4:2', rows: [THEIRS] });
  expect(await w.open(...LOOKED(1))).toMatchObject({ code: 0, text: expect.stringMatching(/LOOK AT THE OLD SIDE/) });
  expect(w.state.notes.get('old_side')).toEqual({ was });
  w.state.shut = true;
  expect((await w.open()).code).toBe(1);
  // Nothing noted before: nothing is noted now.
  const x = world({ shut: false });
  await x.open();
  expect(x.state.notes.has('old_side')).toBe(false);
});

it('once it opened after a return, that is forgotten: a later opening asks the rows', async () => {
  const w = world({ notes: FED });
  await w.end('--going-back');
  expect(w.state.notes.has('returned')).toBe(true);
  await w.open();
  expect(w.state.notes.has('returned')).toBe(false);
});

describe('a row the old system deleted', () => {
  const UNSEEN = /A row it deleted or a password it changed is not in this list; look for those too\./;
  it('without a feed no row says it: said at the refusal, and again when it opens', async () => {
    const w = world();
    await w.open();
    Object.assign(w.state, { whole: '4:2', rows: [THEIRS, DELETED] });
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(UNSEEN) });
    expect(await w.open(...LOOKED(1))).toMatchObject({ code: 0, text: expect.stringMatching(UNSEEN) });
  });
  it('although everything had arrived, or between the look and the note of a return: nothing opens here again', async () => {
    const w = world({ notes: FED, rows: [DELETED] });
    expect(await w.end('--going-back', '--leave')).toMatchObject({ code: 0, text: expect.stringMatching(/this database never opens again/) });
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/or had lost some/) });
    const x = world({ notes: FED });
    backSides.notSame.mockImplementationOnce(async () => { Object.assign(x.state, { rows: [DELETED], whole: '2:9' }); return []; });
    expect((await x.end('--going-back')).code).toBe(0);
    expect((await x.open()).code).toBe(1);
    // Without a feed too: it was not missing at the first look.
    const y = world();
    await y.open();
    backSides.notSame.mockImplementationOnce(async () => { Object.assign(y.state, { rows: [DELETED], whole: '2:9' }); return []; });
    expect((await y.end('--going-back')).code).toBe(0);
    expect((await y.open()).code).toBe(1);
  });
  it('before everything had arrived, or without a feed and a note: it opens and names what was missing, also after put-back', async () => {
    const TOLD = /1 row\(s\) were missing there when the way back ended; the old system may have deleted some; look: sessions s2$/m;
    for (const notes of [{ ...FED, behind: {} }, {}]) {
      const w = world({ notes, rows: [DELETED] });
      expect((await w.end('--going-back', '--leave')).code).toBe(0);
      jest.spyOn(backSides, 'putBackLoad').mockImplementation(async ({ before }) => { await before(); expect(w.state.notes.get('returned').missing).toHaveLength(1); return { changed: 0, added: 0, removed: 0, stay: [] }; });
      expect((await w.back('put-back')).code).toBe(0);
      expect(await w.open()).toMatchObject({ code: 0, text: expect.stringMatching(TOLD) });
    }
  });
  it('with everything arrived, end says before --leave that it shuts this database', async () => {
    const w = world({ notes: FED, rows: [DELETED] });
    expect(await w.end('--going-back')).toMatchObject({ code: 1, text: expect.stringMatching(/everything has arrived, and 1 row.*Know this first: .*was deleted there, is left behind, this database never opens again/) });
  });
  it('noted when the way back was given up, or deleted since: a return after that knows it', async () => {
    const w = world({ notes: FED, rows: [DELETED] });
    await w.end('--never-going-back');
    await w.end('--going-back', '--leave');
    expect((await w.open()).code).toBe(1);
    const x = world({ notes: FED });
    await x.end('--never-going-back');
    Object.assign(x.state, { rows: [DELETED], whole: '2:9' });
    await x.end('--going-back', '--leave');
    expect((await x.open()).code).toBe(1);
  });
  it('a row that is only here, and the old side is what it was: that return does not shut this database', async () => {
    const w = world();
    await w.open();
    w.state.rows = [DELETED]; // taken by the site, without a feed
    await w.end('--going-back', '--leave');
    expect(await w.open()).toMatchObject({ code: 0, text: expect.not.stringMatching(/were missing there/) });
  });
  it('an end that was cut off, or before everything had arrived, asks at the next opening', async () => {
    const w = world({ notes: FED, rows: [DELETED] });
    backFeed.remove.mockImplementationOnce(async () => { w.state.removed = true; throw new Error('cut off here'); });
    expect((await w.end('--never-going-back')).code).toBe(1);
    expect(w.state.notes.get('old_side')).toEqual({ unseen: true });
    expect((await w.end('--never-going-back')).code).toBe(0);
    expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/not everything had arrived.*--looked-at=0/) });
  });
});

it('commands of back.js are named whole, for production too, and an old side that is away is explained', async () => {
  expect(copy.pasted('First: back.js end --going-back, then copy.js open', true)).toBe('First: node scripts/database-copy/back.js end --allow-production --going-back, then node scripts/database-copy/copy.js open --allow-production');
  const w = world({ away: true });
  expect(await w.open()).toMatchObject({ code: 1, text: expect.stringMatching(/did not let this command look.*--old-side-gone --by=/) });
});
it('repair says first that it writes over what the old system changed', async () => {
  const w = world({ notes: FED, refused: [{ table: 'sessions', id: 's1', reason: 'made up' }] });
  const order = [];
  jest.spyOn(backSides, 'bring').mockImplementation(async () => { order.push('wrote'); return 'made as on the new side'; });
  const { text } = await w.back('repair');
  expect([order, text]).toEqual([['wrote'], expect.stringMatching(/What the old system changed in them since is lost there\.\nsessions s1/)]);
});
