/**
 * Do both databases match (story 2.2): the decisions, without a database. What a real Postgres must
 * show is in deploy/local-aws/proveCompare.js.
 */
const { judge, settle } = require('../scripts/database-copy/settle');
const { check, leftOut } = require('../scripts/database-copy/agreed');
const { streakOf } = require('../scripts/database-copy/history');
const { sortOut, answerOf, linesOf, lastLine, EMPTY } = require('../scripts/database-copy/report');
const { wayOf, endOf } = require('../scripts/database-copy/way');
const { reasonOf } = require('../scripts/database-copy/accepted');
const { valueOf, scan, rowsOf } = require('../scripts/database-copy/look');
const { compare } = require('../scripts/database-copy/compare');
const { quietly } = require('../scripts/database-copy/writes');
const { TABLES, PRODUCTION_COLUMNS } = require('../scripts/database-copy/sides');
const { run } = require('../scripts/database-copy/copy');
const { loadProduction, readColumn } = require('../scripts/production-upgrade/structure');
const { TIME_COLUMNS } = require('../scripts/production-upgrade/times');

const COLUMNS = ['amount', 'payload'];
/** A row as rowsOf gives it: its version, the place of a long payload, and what it says. */
const row = (x, amount, payload, place = '') => ({ x, f: `${amount}/${payload}`, c: [amount, payload], toast: ['', place] });

describe('one row that was not the same', () => {
  const says = (first, last, there, missed = false) => judge({ first, last, there, columns: COLUMNS, missed });

  it('the same version in both looks: what differs is real, by column', () => {
    expect(says(row('7', 'a', 'p'), row('7', 'a', 'p'), row('1', 'b', 'p')).real).toMatchObject({ absent: null, columns: ['amount'], pairs: { amount: ['a', 'b'] } });
    expect(says(row('7', 'a', 'p'), row('7', 'a', 'p'), undefined).real).toMatchObject({ absent: 'follower' });
    expect(says(undefined, undefined, row('1', 'a', 'p')).real).toMatchObject({ absent: 'leader' });
  });

  it('the other side has what one of the two looks saw: the same', () => {
    expect(says(row('7', 'a', 'p'), row('8', 'b', 'p'), row('1', 'a', 'p')).same).toBe(true);
    expect(says(row('7', 'a', 'p'), row('8', 'b', 'p'), row('1', 'b', 'p')).same).toBe(true);
    expect(says(row('7', 'a', 'p'), undefined, undefined).same).toBe(true);
    expect(says(undefined, undefined, undefined).same).toBe(true);
  });

  it('changed between the two looks: nobody knows yet', () => {
    expect(says(row('7', 'a', 'p'), row('8', 'b', 'p'), row('1', 'c', 'p'))).toEqual({ again: true, missed: false });
    expect(says(undefined, row('8', 'b', 'p'), undefined)).toEqual({ again: true, missed: false });
    expect(says(row('7', 'a', 'p'), undefined, row('1', 'c', 'p'))).toEqual({ again: true, missed: false });
  });

  it('but a long value nobody touched is not sent again, and a row missing twice does not come', () => {
    expect(says(row('7', 'a', 'p', '55'), row('8', 'b', 'p', '55'), row('1', 'c', 'q')).real.columns).toEqual(['payload']);
    expect(says(row('7', 'a', 'p', '55'), row('8', 'b', 'r', '56'), row('1', 'c', 'q')).again).toBe(true);
    expect(says(row('7', 'a', 'p'), row('8', 'b', 'p'), undefined)).toEqual({ again: true, missed: true });
    expect(says(row('7', 'a', 'p'), row('8', 'b', 'p'), undefined, true).real.absent).toBe('follower');
  });
});

describe('looking again', () => {
  /** Two sides whose rows come from functions of the round. */
  const world = (leader, follower) => {
    const asked = [];
    let looks = 0;
    const side = (name, give) => ({ name, types: new Map([['payments', new Map([['id', 'uuid']])]]), client: { query: async (sql) => {
      if (!/pg_column_toast/.test(sql)) return { rows: [] };
      asked.push(name);
      if (name === 'old') looks += 1;
      const r = give(looks);
      return { rows: r ? [{ id: 'a', ...r, toast: r.toast.join(',') }] : [] };
    } } });
    const way = { point: async () => { asked.push('point'); return 5n; }, passed: async (p) => { asked.push(`passed ${p}`); } };
    return { asked, go: (more) => settle({ leader: side('old', leader), follower: side('new', follower), way, kind: 'running', plan: { payments: COLUMNS }, suspects: [{ table: 'payments', id: 'a' }], pauseMs: 0, ...more }) };
  };

  it('the point is fixed after the first look, and the other side is read only when it has passed it', async () => {
    const w = world(() => row('7', 'a', 'p'), () => row('1', 'a', 'p'));
    const r = await w.go();
    expect(w.asked).toEqual(['old', 'point', 'passed 5', 'new', 'old']);
    expect([r.found, r.restless]).toEqual([[], []]);
  });

  it('a row that changes at every look ends, and is named as one nobody can say anything about', async () => {
    const r = await world((n) => row(String(n), `a${n}`, 'p'), () => row('1', 'old', 'p')).go({ rounds: 4 });
    expect(r).toMatchObject({ found: [], restless: [{ table: 'payments', id: 'a' }] });
  });

  it('a copy that does not pass the point is no answer about the row', async () => {
    const w = world(() => row('7', 'a', 'p'), () => row('1', 'b', 'p'));
    await expect(w.go({ way: { point: async () => 5n, passed: async () => { throw new Error('stopped'); } } })).rejects.toThrow('stopped');
  });
});

describe('the point', () => {
  it('is where the next change would go, but at the begin of a page where the last one ended', () => {
    expect(endOf({ inserted: '0/5000100', written: '0/5000080' })).toBe(0x5000100n); // a commit that is not on the disk yet
    expect(endOf({ inserted: '0/5002018', written: '0/5002000' })).toBe(0x5002000n);
    expect(endOf({ inserted: '0/5000028', written: '0/5000000' })).toBe(0x5000000n);
    expect(endOf({ inserted: '0/5000028', written: '0/4FFFFF0' })).toBe(0x5000028n);
  });

  const slot = (more) => ({ confirmed: '0/100', wal_status: 'reserved', invalidation_reason: null, ...more });
  const way = (s, c) => wayOf({ from: { query: async () => ({ rows: s ? [s] : [] }) }, to: { query: async () => ({ rows: c ? [c] : [] }) }, passMs: 0, stepMs: 0 });
  it.each([
    ['a copy that is lost', slot({ wal_status: 'lost' }), { on: true, loading: 0 }, /lost/],
    ['a slot that is gone', null, { on: true, loading: 0 }, /lost/],
    ['only the slot is there', slot(), null, /only a part/],
    ['the first load goes on', slot(), { on: true, loading: 3 }, /3 table\(s\) are still on their way/],
  ])('refused: %s', async (_, s, c, why) => { await expect(way(s, c).kind()).rejects.toThrow(why); });

  it('running, stopped, none; and passed only when it really has', async () => {
    expect(await way(slot(), { on: true, loading: 0 }).kind()).toBe('running');
    expect(await way(slot(), { on: false, loading: 0 }).kind()).toBe('stopped');
    expect(await way(null, null).kind()).toBe('none');
    await expect(way(slot(), { on: true, loading: 0 }).passed(0x100n)).resolves.toBeUndefined();
    await expect(way(slot(), { on: true, loading: 0 }).passed(0x101n)).rejects.toThrow(/did not have what the old side had/);
    await expect(way(slot(), { on: false, loading: 0 }).passed(0x100n)).rejects.toThrow(/was stopped while/);
  });
});

describe('the structure against story 2.4\'s list', () => {
  const production = () => new Map(loadProduction().tables.map((t) => [t.name, new Map(t.columns.map((c) => { const { name, type } = readColumn(c); return [name, type]; }))]));
  const upgraded = () => { const s = production(); for (const [t, c] of TIME_COLUMNS) s.get(t).set(c, 'time without time zone'); return s; };
  const reasons = (change) => { const s = { old: production(), fresh: upgraded(), tables: TABLES }; change(s); return check(s).reasons; };

  it('the agreed structure has nothing to say, and names every table and column', () => {
    const { reasons: none, columns } = check({ old: production(), fresh: upgraded() });
    expect(none).toEqual([]);
    expect(leftOut(Object.entries(columns).map(([table, c]) => ({ table, columns: c })))).toEqual([]);
    expect(Object.keys(columns)).toHaveLength(TABLES.length);
  });

  it.each([
    ['a table of the old side', (s) => s.old.set('gift_cards', new Map([['id', 'uuid']])), /gift_cards/],
    ['a column of the old side', (s) => s.old.get('clients').set('nickname', 'text'), /old side has a column nobody has answered for: clients\.nickname/],
    ['the same on both sides', (s) => { s.old.get('clients').set('nickname', 'text'); s.fresh.get('clients').set('nickname', 'text'); }, /old side has a column nobody has answered for: clients\.nickname/],
    ['a column of the new side', (s) => s.fresh.get('clients').set('nickname', 'text'), /new side has a column nobody has answered for: clients\.nickname/],
    ['a column that is gone', (s) => s.old.get('clients').delete('location'), /old side has no column clients\.location/],
    ['a table that is gone', (s) => s.fresh.delete('payouts'), /new side has no table payouts/],
    ['a time that is still text', (s) => s.fresh.get('sessions').set('scheduled_time', 'text'), /sessions\.scheduled_time is text on the new side, and should be time/],
  ])('%s is named', (_, change, why) => { expect(reasons(change)).toEqual([expect.stringMatching(why)]); });

  it('a column the new side is known to have more is fine', () => expect(reasons((s) => s.fresh.get('clients').set('gender', 'text'))).toEqual([]));
  it('what a run left out is named', () => {
    const all = TABLES.map((table) => ({ table, columns: [...PRODUCTION_COLUMNS[table]] }));
    all.pop();
    all[0].columns.pop();
    expect(leftOut(all)).toHaveLength(2);
  });
});

describe('what counts as the same value', () => {
  it('only what 2.4\'s list converts: a time kept as text, on whichever side; and how an amount is written', () => {
    expect(valueOf('sessions', 'scheduled_time', 'text')).toMatch(/\|\| ':00'/);
    expect(valueOf('sessions', 'scheduled_time', 'time without time zone')).toBe('"scheduled_time"::text');
    expect(valueOf('sessions', 'notes', 'text')).toBe('"notes"::text');
    expect(valueOf('sessions', 'price', 'numeric')).toMatch(/trim_scale/);
    expect(valueOf('sessions', 'wix_payload', 'jsonb')).toBe('"wix_payload"::text');
  });
});

describe('an id that is there twice', () => {
  const types = new Map([['id', 'uuid'], ['amount', 'numeric']]);
  const side = (rows) => ({ query: async (sql) => ({ rows: /pg_attribute/.test(sql) ? [...types].map(([c, type]) => ({ c, type })) : rows }) });
  const [a, b] = [{ id: 'a', f: '1', toast: '' }, { id: 'b', f: '2', toast: '' }];
  const TWICE = 'payments has 1 id(s) more than once on the new side: a';

  it('is never one row: both ways to read say so, by table, side and id', async () => {
    const how = { types, ids: ['a'], side: 'new' };
    await expect(scan(side([a, b, a, a]), 'payments', ['amount'], how)).rejects.toThrow(TWICE);
    await expect(rowsOf(side([a, b, { ...a, f: '9' }]), 'payments', ['amount'], how)).rejects.toThrow(TWICE);
    expect([...await scan(side([a, b]), 'payments', ['amount'], how)]).toEqual([['a', '1'], ['b', '2']]);
    expect((await rowsOf(side([a, b]), 'payments', ['amount'], how)).size).toBe(2);
  });

  it('nor for open, remove and repair, on either side', async () => {
    await expect(compare({ old: side([a, b]), fresh: side([a, b, a]), tables: ['payments'] })).rejects.toThrow(TWICE);
    await expect(compare({ old: side([a, b, b]), fresh: side([a, b]), tables: ['payments'] })).rejects.toThrow('payments has 1 id(s) more than once on the old side: b');
    expect((await compare({ old: side([a, b]), fresh: side([a, b]), tables: ['payments'] })).tables[0]).toMatchObject({ rows: [2, 2], missing: [], extra: [], differ: [] });
  });

  it('of very many the first 100 are named', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `r${i % 150}`, f: '1' }));
    await expect(scan(side(many), 'payments', ['amount'], { types })).rejects.toThrow(/^payments has 150 id\(s\) more than once: r0, .* and 50 more$/);
  });
});

describe('a repair beside other rows that are still wrong', () => {
  it('takes only the links off that are not checked, and puts them on again', async () => {
    const asked = [];
    const links = [{ t: 'payments', name: 'loose', is: 'x not valid', checked: false }, { t: 'sessions', name: 'firm', is: 'y', checked: true }];
    await quietly({ query: async (sql) => { asked.push(sql); return { rows: /pg_constraint/.test(sql) ? links.filter((l) => !l.checked || !/not convalidated/.test(sql)) : [] }; } }, 'wix_bookings', async () => {}, { links: true });
    const said = asked.join('\n');
    expect(said).toMatch(/drop constraint "loose"[^]*add constraint "loose" x not valid/);
    expect(said).not.toMatch(/constraint "firm"/);
  });
});

describe('the answer', () => {
  const found = { table: 'payments', id: 'a', only: null, columns: ['amount', 'notes'], pair: ['1', '2'], pairs: { amount: ['x', 'y'], notes: ['m', 'n'] } };
  const { scryptSync } = require('crypto');
  const one = (column, pair, more) => ({ what: `accepted payments a ${column}`, table: 'payments', id: 'a', column, reason: 'Made up', by: 'AB', day: '2026-12-25', salt: 'aa', proof: scryptSync(pair.join(' '), Buffer.from('aa', 'hex'), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex'), ...more });
  const none = new Map();

  it('one accepted column leaves the other a difference; with both nothing is left', () => {
    const first = sortOut({ found: [found], same: none, restless: [] }, [one('notes', ['m', 'n'])], new Set());
    expect([first.accepts.length, first.ends.length, first.differences.map((d) => d.columns)]).toEqual([1, 0, [['amount']]]);
    expect(sortOut({ found: [found], same: none, restless: [] }, [one('notes', ['m', 'n']), one('amount', ['x', 'y'])], new Set()).differences).toEqual([]);
  });

  it('either value changed: void, and a difference again', () => {
    for (const pair of [['M', 'n'], ['m', 'N']]) {
      const r = sortOut({ found: [found], same: none, restless: [] }, [one('notes', pair)], new Set());
      expect([r.accepts.length, r.ends.map(([, why]) => why), r.differences[0].columns]).toEqual([0, ['a value changed again'], ['amount', 'notes']]);
    }
  });

  it('gone is void too; a row nobody can say anything about leaves it as it is', () => {
    const accept = one('notes', ['m', 'n']);
    expect(sortOut({ found: [], same: none, restless: [] }, [accept], new Set()).ends).toEqual([[accept, 'the difference is gone']]);
    expect(sortOut({ found: [], same: none, restless: [{ table: 'payments', id: 'a' }] }, [accept], new Set())).toEqual({ accepts: [], ends: [], differences: [] });
  });

  it('a whole row that is the same on both sides stays accepted only while its transaction counts as skipped', () => {
    const accept = one('*', ['1', '1']);
    const same = new Map([['payments a', ['1', '1']]]);
    expect(sortOut({ found: [], same, restless: [] }, [accept], new Set(['payments a'])).accepts).toEqual([accept]);
    expect(sortOut({ found: [], same, restless: [] }, [accept], new Set()).accepts).toEqual([]);
  });

  it('not knowing goes before everything, and never uses the word', () => {
    const all = { ...EMPTY, differences: [found], skipped: [{ table: 'payments', id: 'b' }], reasons: ['made up'], restless: [{ table: 'payments', id: 'c' }], onWay: [{ table: 'payments', id: '*' }] };
    expect(answerOf(all)).toBe('could not compare');
    expect(answerOf({ ...all, reasons: [] })).toBe('differ');
    expect(answerOf({ ...all, reasons: [], differences: [] })).toBe('differ');
    expect(answerOf({ ...EMPTY, reasons: [] })).toBe('match');
    for (const [r, answer] of [[all, 'could not compare'], [{ ...all, reasons: [] }, 'differ']]) {
      expect([...linesOf(r), lastLine(r, answer, null), lastLine(r, answer, { moment: 'x' })].join(' ')).not.toMatch(/\bmatch\b/);
    }
  });
});

describe('what is said', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ table: 'payments', id: String(i).padStart(4, '0'), only: null, columns: ['amount'], pair: ['f1', 'f2'], pairs: { amount: ['f3', 'f4'] } }));
  it('the full count, the first 100 and that there are more; and no fingerprint', () => {
    const [line] = linesOf({ ...EMPTY, differences: rows });
    expect(line).toMatch(/^payments: 5000 row\(s\) differ: 0000 \(amount\), .* and 4900 more$/);
    expect(line.match(/\(amount\)/g)).toHaveLength(100);
    expect(line).not.toMatch(/f[1-4]/);
  });

  it('refused settings, a wrong word and no database: exit 2, and never the word', async () => {
    const env = { KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://a:b@127.0.0.1:5501/old', DATABASE_URL: 'postgresql://a:b@127.0.0.1:5502/koott' };
    class Away { on() {} connect() { return Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })); } query() { return Promise.resolve({ rows: [] }); } end() { return Promise.resolve(); } }
    for (const [argv, change] of [[['compare'], {}], [['compare'], { DATABASE_URL: '' }], [['compare'], { KOOTT_ENV: 'production' }], [['compare', 'no_such_table'], {}]]) {
      const lines = [];
      expect(await run({ argv, env: { ...env, ...change }, Client: Away, out: (l) => lines.push(l) })).toBe(2);
      expect(lines.at(-1)).toMatch(/^could not compare: /);
      expect(lines.join('\n')).not.toMatch(/\bmatch\b|127\.0\.0\.1/);
    }
  });

  it('a reason with an address or a phone number is refused, for it is printed on every report', () => {
    for (const wrong of ['', '--reason=abc', '--reason=write to someone@example.invalid', '--reason=is now +1 202-555-0143', '--reason=2025550143']) expect(() => reasonOf([wrong])).toThrow();
    expect(reasonOf(['--reason=Corrected here on 2026-12-24'])).toBe('Corrected here on 2026-12-24');
  });
});

describe('clean days in a row', () => {
  const day = (n) => `2027-01-${String(n).padStart(2, '0')}`;
  const days = (...answers) => new Map(answers.map((a, i) => [day(i + 1), [].concat(a).map((answer) => ({ answer }))]).filter(([, r]) => r[0].answer));
  const M = 'match';
  it.each([
    ['eight days, a difference on day three', days(M, M, 'differ', M, M, M, M, M), 8, 5],
    ['a day without a run', days(M, M, null, M, M), 5, 2],
    ['today not run yet', days(M, M, M), 4, 3],
    ['yesterday not run either', days(M, M, M), 5, 0],
    ['a difference that was put right the same day', days(M, ['differ', M]), 2, 0],
    ['a run that could not compare, made good the same day', days(M, ['could not compare', M]), 2, 2],
    ['only one that could not compare', days(M, 'could not compare'), 2, 0],
    ['none at all', new Map(), 3, 0],
  ])('%s', (_, runs, today, streak) => { expect(streakOf(runs, day(today))).toBe(streak); });
  it('over the end of a month', () => expect(streakOf(new Map([['2027-02-28', [{ answer: M }]], ['2027-03-01', [{ answer: M }]]]), '2027-03-01')).toBe(2));
});

describe('clean for the switch: since the copy started, however few days', () => {
  const { sinceStart, forTheSwitch } = require('../scripts/database-copy/history');
  const says = (runs, today, from = '2026-12-28') => forTheSwitch(sinceStart(runs.map(([d, answer]) => ({ day: `2026-12-${d}`, answer })), from, `2026-12-${today}`), 'the copy started');
  const M = 'match';
  it.each([
    ['every day, the day of the start too', [[28, M], [29, M], [30, M]], 30, /: CLEAN\..* on 3 day\(s\), .*without one\.$/],
    ['none on the day of the start', [[29, M], [30, M]], 30, /: CLEAN\..* on 2 day\(s\)/],
    ['one day only', [[28, M]], 28, /: CLEAN\..* on 1 day\(s\)/],
    ['none of today yet', [[28, M], [29, M]], 30, /: CLEAN\..* on 2 day\(s\).*none of today yet/],
    ['differ, put right the same day', [[28, M], [29, 'differ'], [29, M], [30, M]], 30, /NOT CLEAN.*differ on 2026-12-29\..*The way on.*copy\.js again --yes/s],
    ['differ on the day of the start', [[28, 'differ'], [29, M]], 29, /NOT CLEAN.*differ on 2026-12-28/],
    ['a day without one', [[28, M], [30, M]], 30, /NOT CLEAN.*finished on 2026-12-29\..*copy\.js again --yes.*one clean day is enough/s],
    ['a day on which it could not compare', [[28, M], [29, 'could not compare'], [30, M]], 30, /NOT CLEAN.*finished on 2026-12-29/],
    ['could not compare, made good the same day', [[28, M], [29, 'could not compare'], [29, M]], 29, /: CLEAN\..* on 2 day/],
    ['each day is named', [[28, 'differ'], [29, 'differ'], [31, M]], 31, /differ on 2026-12-28, 2026-12-29\. .*finished on 2026-12-30\./],
    ['none at all needs no new copy', [], 28, /^(?!.*copy\.js again)/s],
    ['none at all', [], 28, /NOT CLEAN.*No whole comparison was finished yet/],
  ])('%s', (_, runs, today, want) => { expect(says(runs, today)).toMatch(want); });
});

test('a whole comparison that differs leaves the tables, ids and columns in its note, and no value', () => {
  const { namesOf } = require('../scripts/database-copy/report');
  const row = (id, only, columns) => ({ table: 'payments', id, only, columns, pair: ['secret', 'other'], pairs: { amount: ['5000', '4000'] } });
  const names = namesOf({ differences: [row('a', null, ['amount']), row('b', 'old', []), row('c', 'new', [])], skipped: [{ table: 'users', id: 'u' }] });
  expect(names).toEqual(['payments: 1 row(s) are missing on the new side: b', 'payments: 1 row(s) are only on the new side: c', 'payments: 1 row(s) differ: a (amount)', expect.stringMatching(/users u/)]);
  expect(names.join()).not.toMatch(/secret|5000/);
});

describe('a comparison after the way back was marked, while the content load stands (AWS makes one by itself at 03:30)', () => {
  const { newsOf } = require('../scripts/database-copy/report');
  const d = (table) => ({ table, id: 'a', only: null, columns: ['x'], pair: [], pairs: {} });
  const at = (r, more = {}) => newsOf({ differences: [], skipped: [], reasons: [], ...r }, { marked: true, before: { equal: true }, loaded: ['event_pages', 'psychologists'], ...more });
  const RUNNING = { keep: true, ofLoad: null };
  test('only the tables of the load: the match before it stays, and the tables are named', () => {
    expect(at({ differences: [d('psychologists'), d('event_pages')] })).toEqual({ keep: true, ofLoad: ['event_pages', 'psychologists'] });
  });
  test.each([
    ['one more table', { differences: [d('psychologists'), d('payments')] }, {}],
    ['a skipped row', { differences: [d('psychologists')], skipped: [d('users')] }, {}],
    ['no load stands', { differences: [d('psychologists')] }, { loaded: [] }],
    ['nothing was marked: a quiet day', { differences: [d('psychologists')] }, { marked: false }],
    ['could not compare, and one more table', { reasons: ['x'], differences: [d('payments')] }, {}],
    ['match', {}, {}],
  ])('%s: it is news', (_, r, more) => { expect(at(r, more)).toEqual({ keep: false, ofLoad: null }); });
  test('one that could not finish says nothing against the match before it; without such a match it does', () => {
    expect(at({ reasons: ['x'] })).toEqual(RUNNING);
    for (const before of [undefined, { equal: false }]) expect(at({ reasons: ['x'] }, { before }).keep).toBe(false);
    expect(at({ reasons: ['x'] }, { marked: false }).keep).toBe(false);
  });
  test('the last line says that nothing is to be repaired', () => {
    const { lastLine, EMPTY } = require('../scripts/database-copy/report');
    expect(lastLine(EMPTY, 'differ', null, ['psychologists'])).toMatch(/content load.*Do not repair/);
    expect(lastLine(EMPTY, 'differ', null, null)).toMatch(/copy\.js repair/);
  });
  test('it counts for no night and against no day, and history says why', async () => {
    const { history, differed } = require('../scripts/database-copy/history');
    const lines = [];
    const run = (day, details) => ({ what: `run ${day} ${details.answer}`, details, at: new Date(`${day}T05:00:00Z`), day, time: '10:30' });
    const runs = [run('2026-12-28', { answer: 'match' }), run('2026-12-28', { answer: 'differ', ofLoad: ['psychologists'] })];
    const query = async (sql) => ({ rowCount: 1, rows: /starts_with/.test(sql) ? runs : /from production_upgrade.copy_notes/.test(sql) ? [] : /as today/.test(sql) ? [{ today: '2026-12-28' }] : [{ yes: true }] });
    await history({ query }, (l) => lines.push(l));
    expect(lines[1]).toMatch(/differ; only in the tables of the content load \(psychologists\)/);
    expect(lines.join('\n')).toMatch(/counts neither for nor against.*: CLEAN\. .* on 1 day/s);
    expect(await differed({ query })).toEqual([]);
  });
});

test('a copy whose start was not written down: history says that it counts from the first comparison', async () => {
  const { history } = require('../scripts/database-copy/history');
  const at = async (notes) => {
    const lines = [];
    const run = { what: 'run 1', details: { answer: 'match' }, at: new Date('2026-12-29T05:00:00Z'), day: '2026-12-29', time: '10:30' };
    const query = async (sql) => ({ rowCount: 1, rows: /starts_with/.test(sql) ? [run] : /from production_upgrade.copy_notes/.test(sql) ? notes : /as today/.test(sql) ? [{ today: '2026-12-29' }] : /as day/.test(sql) ? [{ day: '2026-12-29' }] : [{ yes: true, there: true }] });
    await history({ query }, (l) => lines.push(l));
    return lines;
  };
  expect((await at([])).slice(-2)).toEqual([expect.stringMatching(/not known here.*first comparison/), expect.stringMatching(/: CLEAN\. .*the first comparison/)]);
  expect((await at([{ what: 'copy_started', at: new Date('2026-12-29T04:00:00Z'), details: {} }])).join()).not.toMatch(/not known/);
});

describe('the health line', () => {
  const { health, limitsOf } = require('../scripts/database-copy/health');
  const s = (state, more) => ({ state, held: 0, keep: 4 * 1024 ** 3, loading: [], ...more });
  const says = (state, seconds = null, more = {}, rest = {}) => { const r = health({ s: s(state, more), seconds, ...rest }); return r && [r.word, r.cause].filter(Boolean).join(': '); };
  it.each([
    ['all has arrived', 'healthy', 0, {}, 'healthy'],
    ['a little behind', 'behind', 299, {}, 'healthy'],
    ['behind for as long as the limit', 'behind', 300, {}, 'problem: the new side is 5 minute(s) behind, and 5 is the limit'],
    ['half of what may wait', 'behind', 1, { held: 2 * 1024 ** 3 }, 'problem: the old side holds 2.0 GB of changes, 50 percent of what it may, and 50 is the limit'],
    ['a clash', 'clash', 1, { trouble: { table: 'users', id: 'a' } }, 'problem: stopped at a clash, table users, row a'],
    ['no reason known', 'stopped', 1, { trouble: null }, 'problem: the copy has stopped, and the reason is not known'],
    ['the slot lost', 'lost', null, {}, "problem: the old side's slot is lost"],
    ['the slot gone', 'lost', null, { noSlot: true }, "problem: the old side's slot is gone"],
    ['a side away', 'apart', null, { missing: 'old' }, 'problem: the old database could not be reached'],
    ['the first load', 'loading', null, { loading: ['a', 'b'] }, 'first load: 2 table(s) to go'],
    ['no copy', 'none', null, {}, null],
    ['after open', 'stopped', null, { opening: { moment: 'x' } }, null],
  ])('%s', (_, state, seconds, more, want) => { expect(says(state, seconds, more)).toBe(want); });

  it('what else status found is a problem too, and the limits can be set', () => {
    expect(says('healthy', 0, {}, { attention: true })).toMatch(/^problem/);
    expect(says('behind', 300, {}, { limits: limitsOf(['--behind-minutes=6']) })).toBe('healthy');
    expect(limitsOf([])).toEqual({ behindMinutes: 5, heldPercent: 50 });
    for (const wrong of ['--behind-minutes=0', '--held-percent=101']) expect(() => limitsOf([wrong])).toThrow(/whole number/);
  });
});
