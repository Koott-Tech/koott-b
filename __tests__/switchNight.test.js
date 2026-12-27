/**
 * scripts/switch/night.js (story 2.3): the order of the steps, what each answer of a program behind it turns into, and
 * what stops a tired hand. Two real servers, kills and people at the same step: deploy/local-aws/proveNight.js.
 */
const { wordsOf, typed, run, mayRun, showPosition } = require('../scripts/switch/night');
const { positionOf, wayOf, openedToAll } = require('../scripts/switch/nightState');
const { STEPS, ASIDE, oldProgram } = require('../scripts/switch/nightSteps');

const step = (name) => [...STEPS, ...ASIDE].find((s) => s.name === name);
const T = (m) => new Date(Date.UTC(2027, 0, 10, 19, m));
/** The databases as they are when `names` were done, one minute each. */
function after(names, more = {}) {
  const did = (n) => names.includes(n);
  const rows = names.map((name, i) => ({ id: i + 1, step: name, began_at: T(i), ended_at: T(i + 0.5), code: 0, said: name === 'login-code' ? { codeCame: T(i).toISOString() } : {} }));
  return {
    rows, over: null, now: T(names.length), stage: null, feed: did('feed') ? { active: true } : null, oldWrites: did('close-old') && !did('back-open-old') ? null : 'it takes writes', rulesOn: did('rules'), loaded: did('content') ? ['psychologists'] : [],
    doors: did('prepare') ? { bookings: did('open') && !did('back-pause') ? 'open' : 'shut', jobs: did('jobs') && !did('back-stop') ? 'open' : 'shut', bookings_since: did('open') ? T(names.indexOf('open')) : T(0), first_job_at: null } : null,
    copy: { on: !did('stop-copy') }, opening: did('tables') ? { at: T(20) } : null, gate: did('tables') && !did('back-close') ? { on: [], off: ['sessions'] } : { on: ['sessions'], off: [] },
    notes: { ...(did('stop-copy') && { stopped: { at: 5 } }), ...(did('compare') && { compared: { at: 6, equal: true } }), ...(did('mark') && { back_marked: {} }), ...(did('feed') && { back_started: {} }) }, ...more,
  };
}
const THERE = STEPS.filter((s) => s.way === 'there').map((s) => s.name);
const AGAIN = STEPS.filter((s) => s.way === 'again').map((s) => s.name);
const BACK = STEPS.filter((s) => s.way === 'back').map((s) => s.name);
const next = (f) => positionOf(f, STEPS).next?.name || null;

describe('the order', () => {
  test('of the switch and of the return, as it was settled', () => {
    expect(THERE).toEqual(['prepare', 'gates', 'login-code', 'old-lines', 'payments', 'close-old', 'times', 'stop-copy', 'compare', 'check', 'files', 'mark', 'content', 'rules', 'feed', 'counts', 'tables', 'programs', 'shown', 'open', 'jobs', 'list', 'remove-copy']);
    expect(BACK).toEqual(['back-pause', 'back-payments', 'back-work', 'back-files', 'back-stop', 'back-stopped', 'back-close', 'back-end', 'back-remove', 'back-open-old', 'back-list']);
  });
  test('after each step the next one is its follower', () => {
    THERE.forEach((_, i) => expect(next(after(THERE.slice(0, i)))).toBe(THERE[i]));
    expect(next(after(THERE))).toBeNull();
    BACK.forEach((_, i) => { if (i) expect(next(after([...THERE, ...BACK.slice(0, i)]))).toBe(BACK[i]); });
  });
  test('what the databases do not show any more is done again, with everything after it', () => {
    const all = THERE.slice(0, THERE.indexOf('counts'));
    const early = THERE.slice(0, THERE.indexOf('mark'));
    expect(next(after(early, { oldWrites: 'it takes writes' }))).toBe('close-old');
    expect(next(after(early, { copy: { on: true } }))).toBe('stop-copy');
    expect(next(after(all, { rulesOn: false }))).toBe('rules');
    expect(next(after(all, { feed: null }))).toBe('feed');
    const f = after(early); f.notes.compared.equal = false;
    expect(next(f)).toBe('compare');
  });
  test('once the way back is marked nothing before it can be done again: only go-back leads on', () => {
    const p = positionOf(after(THERE.slice(0, THERE.indexOf('counts')), { oldWrites: 'it takes writes' }), STEPS);
    expect([p.next, p.stuck]).toEqual([null, expect.stringMatching(/close-old does not hold any more/)]);
  });
  test('a step that failed, was cut off, or ended before its forerunner is not done', () => {
    const f = after(['prepare', 'gates', 'login-code', 'old-lines']);
    f.rows.push({ id: 9, step: 'payments', began_at: T(3), ended_at: null, code: null, said: {} });
    expect(next(f)).toBe('payments');
    f.rows.at(-1).code = 1;
    expect(next(f)).toBe('payments');
    const g = after(['prepare', 'gates', 'login-code', 'old-lines', 'payments']);
    g.rows[1].id = 7; // the gates once more, later: what came after them is older than they are
    expect(next(g)).toBe('login-code');
  });
  test('gates hold for one night, and are not asked again once the old side is closed', () => {
    const f = after(['prepare', 'gates', 'login-code', 'old-lines', 'payments']);
    f.now = T(13 * 60);
    expect(next(f)).toBe('gates');
    f.oldWrites = null;
    expect(next(f)).toBe('close-old');
  });
  test('cut off right after the door was opened: the same step again, and it asks nothing that open bookings would fail', async () => {
    const f = after(THERE.slice(0, THERE.indexOf('open')));
    f.rows.push({ id: 50, step: 'open', began_at: T(40), ended_at: null, code: null, said: {} });
    f.doors = { bookings: 'open', jobs: 'shut', bookings_since: T(40) };
    const p = positionOf(f, STEPS);
    expect([p.next.name, p.stuck]).toEqual(['open', null]);
    expect(await step('open').run({ facts: f, out: () => {} })).toBe(0);
  });
  test('after the opening nothing leads back to a step before it', () => {
    expect(next(after(THERE.slice(0, THERE.indexOf('open') + 1), { rulesOn: false, feed: null, oldWrites: 'it takes writes' }))).toBe('jobs');
  });
});

describe('the ways back', () => {
  test('the simple one ends when bookings were opened or a job worked, whoever did it', () => {
    expect(openedToAll(after(THERE.slice(0, THERE.indexOf('programs') + 1)))).toBeNull();
    expect(openedToAll(after(THERE.slice(0, THERE.indexOf('open') + 1)))).toMatch(/bookings were open/);
    const f = after(THERE.slice(0, 5));
    expect(openedToAll({ ...f, doors: { ...f.doors, bookings_since: T(4) } })).toMatch(/bookings were open/); // open and shut again
    const job = { ...f.doors, first_job_at: T(4), first_job: 'x' };
    expect(openedToAll({ ...f, doors: job })).toBeNull(); // no job can write in tables that are closed
    expect(openedToAll({ ...f, doors: job, opening: { at: T(3) } })).toMatch(/a job has worked/);
    // prepare typed once more does not hide that bookings were open
    expect(openedToAll({ ...f, rows: [...f.rows, { ...f.rows[0], id: 40, ended_at: T(30) }], doors: { ...f.doors, bookings_since: T(4) } })).toMatch(/bookings were open/);
    expect(openedToAll({ ...f, rows: [], opening: { at: T(1) } })).toMatch(/without these steps/);
    expect(openedToAll({ ...f, doors: null })).toMatch(/bookings were open/);
  });
  test('begun and not finished it holds everything else up; only refused it does not', () => {
    const f = after(THERE.slice(0, 5));
    f.rows.push({ id: 9, step: 'go-back', began_at: T(9), ended_at: null, code: null, said: {} });
    expect(wayOf(f)).toBe('going back');
    expect(next(f)).toBeNull();
  });
  test('stay ends a return, and the next return begins anew', () => {
    const f = after([...THERE, 'back-pause', 'back-payments', 'stay']);
    f.doors.bookings = 'open';
    expect(wayOf(f)).toBe('there');
    const g = after([...THERE, 'back-pause', 'back-payments', 'stay', 'back-pause']);
    expect(positionOf(g, STEPS).next.name).toBe('back-payments');
  });
  test('stay is refused once back.js end has begun its work, and not before; an earlier return does not count', () => {
    const f = after([...THERE, ...BACK.slice(0, 7)]);
    const refuse = () => step('stay').refuse({ facts: f, position: positionOf(f, STEPS) });
    expect(refuse()).toBeNull();
    f.rows.push({ id: 98, step: 'back-end', began_at: T(50), ended_at: T(51), code: 2, said: {} }); // nobody could tell, nothing was done
    expect(refuse()).toBeNull();
    f.notes.returned = { old_was: 'x' };
    expect(refuse()).toMatch(/Only the old system can go on/);
    // the second return, after the new system had opened again
    const g = after([...THERE, ...BACK.slice(0, 8), ...AGAIN.slice(0, 6), 'back-pause']);
    expect(step('stay').refuse({ facts: g, position: positionOf(g, STEPS) })).toBeNull();
  });
});

describe('at every moment there is a next command and a way to the old system', () => {
  const at = (f, more = {}) => { const lines = []; return { facts: f, position: positionOf(f, STEPS), old: {}, production: false, out: (l) => lines.push(l), lines, ...more }; };
  const may = (f, name, more) => { const no = mayRun(at(f, more), step(name)); return no === null ? null : no.why || 'already'; };
  const seen = (f, more) => { const c = at(f, more); showPosition(c, { short: true }); return c.lines.join('\n'); };
  const RETURN = [...THERE, ...BACK.slice(0, 8)];
  const back = (names, more = {}) => after(names, { oldWrites: null, doors: { bookings: 'shut', jobs: 'shut', bookings_since: T(0) }, gate: { on: ['x'], off: [] }, feed: null, notes: { returned: { old_was: 'x' } }, ...more });

  test('exactly one of go-back and back-pause is open, wherever the switch stands', () => {
    const cases = THERE.map((_, i) => after(THERE.slice(0, i + 1)));
    const cut = after(THERE.slice(0, THERE.indexOf('open'))); // the door was opened, and the step cut off or never typed
    cut.doors = { ...cut.doors, bookings: 'open', bookings_since: T(40) };
    const job = after(THERE.slice(0, THERE.indexOf('tables') + 1));
    job.doors = { ...job.doors, first_job_at: T(30), first_job: 'x' };
    cases.push(cut, { ...cut, rows: [...cut.rows, { id: 50, step: 'open', began_at: T(40), ended_at: null, code: null, said: {} }] }, job, after([], { opening: { at: T(1) } }));
    for (const f of cases) {
      expect([may(f, 'go-back') === null, may(f, 'back-pause') === null].filter(Boolean)).toHaveLength(1);
      expect(seen(f)).toMatch(may(f, 'go-back') === null ? /night\.js go-back --/ : /night\.js back-pause --/);
    }
  });
  test('without the notes of the steps the look names the return, not a first step that would refuse', () => {
    expect(seen(after([], { opening: { at: T(1) } }))).toMatch(/STOP: the tables belong to the new system already.*NEXT: back-pause/s);
  });
  test('after again-look the old system can still be opened, until the new way back has begun; then back-pause', () => {
    const f = back([...RETURN, 'again-look']);
    expect(next(f)).toBe('again-feed');
    expect(seen(f)).toMatch(/To the old system after all: .*back-remove/);
    expect([may(f, 'back-remove'), may(f, 'back-open-old'), may(f, 'back-pause')]).toEqual([null, expect.stringMatching(/back-remove/), expect.stringMatching(/back-remove/)]);
    const removed = back([...RETURN, 'back-remove', 'again-look']);
    const c = at(removed);
    expect(mayRun(c, step('back-open-old'))).toBeNull();
    expect([c.position.way, c.position.rows.some((x) => x.step === 'back-pause')]).toEqual(['back', true]); // the return it belongs to
    // that step begun and cut off: the return goes on, and the branch may be taken again
    const begun = { ...removed, rows: [...removed.rows, { id: 90, step: 'back-open-old', began_at: T(60), ended_at: null, code: null, said: {} }] };
    expect([wayOf(begun), next(begun), may(begun, 'again-look')]).toEqual(['back', 'back-open-old', null]);
    for (const n of [2, 3, 4, 5]) {
      const fed = back([...RETURN, ...AGAIN.slice(0, n)], { feed: { active: true }, notes: { returned: n < 3 ? {} : undefined, back_marked: {}, back_started: {} }, gate: n > 2 ? { on: [], off: ['x'] } : { on: ['x'], off: [] } });
      expect([may(fed, 'back-pause'), may(fed, 'back-open-old')]).toEqual([null, expect.stringMatching(/back-pause/)]);
      expect(seen(fed)).toMatch(/To the old system after all: .*back-pause/);
      fed.rows.push({ id: 91, step: 'back-pause', began_at: T(70), ended_at: T(71), code: 0, said: {} });
      expect(next(fed)).toBe('back-payments'); // from its beginning, not where the first return ended
    }
  });
  test('the feed was ended by hand: the return goes on, and is finished only after its last step', () => {
    const f = back([...THERE, ...BACK.slice(0, 6)], { gate: { on: [], off: ['x'] } });
    expect([next(f), may(f, 'back-close')]).toEqual(['back-close', null]);
    const g = back([...RETURN, 'back-remove', 'back-open-old', 'back-list'], { oldWrites: 'it takes writes' });
    expect([next(g), seen(g)]).toEqual([null, expect.stringMatching(/The return is done/)]);
    expect(may(g, 'prepare')).toMatch(/not used any more/);
    // and where no return was begun with these steps, it can be begun
    const h = back(THERE, { over: 'a way back ended here' });
    expect([wayOf(h), may(h, 'back-pause'), may(h, 'jobs')]).toEqual(['over', null, 'a way back ended here']);
    expect(seen(h)).toMatch(/FINISHED HERE.*back-pause/s);
  });
  test('rows left behind close the way forward: again-look is not offered', () => {
    expect(seen(back(RETURN))).toMatch(/again-look/);
    expect(seen(back(RETURN, { notes: { returned: { old_was: 'unsure' } } }))).not.toMatch(/again-look/);
  });
  test('the old database cannot be reached: the pause, the jobs and the looks of the return work all the same', () => {
    const f = after(THERE.slice(0, THERE.indexOf('open') + 1), { oldWrites: 'it could not be reached' });
    expect([may(f, 'back-pause', { old: null }), may(f, 'jobs', { old: null }), may(f, 'list', { old: null })]).toEqual([null, null, expect.stringMatching(/could not be reached/)]);
    const g = after([...THERE, ...BACK.slice(0, 5)], { oldWrites: 'it could not be reached' });
    expect(may(g, 'back-stopped', { old: null })).toBeNull();
    // before the opening nothing false is said of the steps that need it
    const h = after(THERE.slice(0, THERE.indexOf('counts')), { oldWrites: 'it could not be reached' });
    expect(seen(h, { old: null })).toMatch(/CANNOT TELL what is next/);
    expect(seen(h, { old: null })).not.toMatch(/STOP|go-back/);
  });
  test('the number of programs that run is asked again where it can have changed, and none is a number on the way back', () => {
    expect(wordsOf(step('back-pause'), ['--programs=0']).words).toEqual({ programs: '0' });
    expect(wordsOf(step('back-stop'), ['--programs=0']).words).toEqual({ programs: '0' });
    expect(wordsOf(step('programs'), ['--programs=0']).wrong).toBeTruthy();
    const f = after(THERE.slice(0, THERE.indexOf('open')));
    expect(may(f, 'programs')).toBeNull(); // once more, with another number
  });
  test('a job of an earlier day is forgotten by prepare; one behind the shut door asks for prepare again', () => {
    const f = after(THERE.slice(0, 5));
    f.doors = { ...f.doors, first_job_at: T(1), first_job: 'x' };
    expect(next(f)).toBe('prepare');
    expect(next({ ...f, doors: { ...f.doors, first_job_at: null } })).toBe('close-old'); // and nothing after it is lost
  });
  test('the end of the switch names how the way back is given up, and what that means', () => {
    expect(seen(after(THERE))).toMatch(/after the 14 days.*back\.js end --never-going-back.*nothing leads back/);
  });
});

describe('the second review', () => {
  const at = (f, more = {}) => { const lines = []; return { facts: f, position: positionOf(f, STEPS), old: {}, production: false, out: (l) => lines.push(l), lines, ...more }; };
  const why = (f, name, more) => mayRun(at(f, more), step(name))?.why;
  const seen = (f, more) => { const c = at(f, more); showPosition(c, { short: true }); return c.lines.join('\n'); };
  const cut = (f, name, more) => { f.rows.push({ id: 80, step: name, began_at: T(40), ended_at: null, code: null, said: {}, ...more }); return f; };
  describe('stay only where the step open has opened', () => {
    const worked = () => { const f = after([...THERE.slice(0, THERE.indexOf('shown') + 1), 'back-pause']); f.doors = { ...f.doors, first_job_at: T(19), first_job: 'x' }; return f; };
    test('a job worked behind the shut door, and open refused: not offered, refused, and the return that leads on is named', () => {
      const f = worked();
      cut(f, 'open', { id: 18.5, ended_at: T(41), code: 1 });
      expect(seen(f)).toMatch(/NEXT: back-payments/);
      expect(seen(f)).not.toMatch(/night\.js stay|step stay/);
      expect(why(f, 'stay')).toMatch(/never opened.*login code.*night\.js back-payments/);
      expect(why(f, 'back-payments')).toBeUndefined();
      expect(why(f, 'list')).not.toMatch(/stay/);
      expect(step('back-pause').hand(at(f)).join()).toMatch(/not lead on/);
    });
    test('open done, or cut off after it had opened: allowed', () => {
      expect(why(after([...THERE, 'back-pause']), 'stay')).toBeUndefined();
      expect(seen(after([...THERE, 'back-pause']))).toMatch(/night\.js stay --/);
      const f = worked();
      f.rows.at(-1).said = { wasOpen: true };
      expect(why(f, 'stay')).toBeUndefined();
    });
    test.each([['cut off after it opened', T(41), {}, true], ['cut off before it opened', T(10), {}, false], ['ended, and opened by hand later', T(50), { ended_at: T(45), code: 2 }, false]])('back-pause writes down whether the door was opened by open: %s', async (_, since, row, want) => {
      const f = cut(after(THERE.slice(0, THERE.indexOf('open'))), 'open', row);
      f.doors = { ...f.doors, bookings: 'open', bookings_since: since };
      const said = [];
      const c = { ...at(f), words: { programs: '0' }, said: {}, times: { again: 1, quiet: 0 }, now: () => 0, remember: async (x) => { said.push(x); }, moment: async () => {}, show: () => {}, fresh: { query: async () => ({ rows: [] }) } };
      c.call = c.ask = async (p, argv) => { said.push(argv.join(' ')); return { code: 0, text: '{}', lines: ['{}'] }; };
      expect(await step('back-pause').run(c)).toBe(0);
      expect(said.slice(0, 2)).toEqual(want ? [{ wasOpen: true }, 'bookings shut'] : ['bookings shut', expect.anything()]);
    });
    test('after a return and again-look: as it was before it', () => {
      const names = (there) => [...there, ...BACK.slice(0, BACK.indexOf('back-remove')), ...AGAIN.slice(0, 4), 'back-pause'];
      expect(why(after(names(THERE), { notes: {} }), 'stay')).toBeUndefined();
      expect(why(after(names(THERE.slice(0, THERE.indexOf('open'))), { notes: {} }), 'stay')).toMatch(/never opened/);
    });
  });
  describe('the old database is away during a return', () => {
    const away = { oldWrites: 'it could not be reached' };
    test('until back-stopped: no stay; wait, who decides, and how it is opened by hand', () => {
      const text = seen(after([...THERE, 'back-pause'], away), { old: null });
      expect(text).toMatch(/NEXT: back-payments.*does not answer. Wait.*stays paused.*CEO and founder.*doors\.js bookings open.*doors\.js jobs open/s);
      expect(text).not.toMatch(/Not back after all/);
      expect(seen(after([...THERE, 'back-pause'], away), { old: null, production: true })).toMatch(/doors\.js jobs open --allow-production/);
    });
    test('opened by hand meanwhile it is not called paused', () => {
      const f = after([...THERE, 'back-pause'], away); f.doors = { ...f.doors, bookings: 'open' };
      expect(seen(f, { old: null })).not.toMatch(/stays paused/);
    });
    test.each([['back-close', [...THERE, ...BACK.slice(0, 7)], /its tables are closed/], ['never opened', [...THERE.slice(0, 19), 'back-pause'], /never opened/]])('not by hand: %s', (_, names, says) => {
      const text = seen(after(names, { ...away, ...(names.includes('back-close') && { gate: { on: ['x'], off: [] } }) }), { old: null });
      expect(text).toMatch(says);
      expect(text).toMatch(/NOT open the new system by hand/);
      expect(text).not.toMatch(/night\.js stay|doors\.js bookings open, then/);
    });
  });
  describe('bookings were opened by hand before the step open', () => {
    const opened = (names) => { const f = after(names); f.doors = { ...f.doors, bookings: 'open', bookings_since: T(41) }; return f; };
    test('the look names the door as the way back to open, and that leads there', () => {
      const f = opened(THERE.slice(0, THERE.indexOf('open')));
      expect(seen(f)).toMatch(/not by the step open.*node scripts\/switch\/doors\.js bookings shut/s);
      expect(next({ ...f, doors: { ...f.doors, bookings: 'shut' } })).toBe('open');
      expect(seen(after(THERE))).not.toMatch(/not by the step open/);
    });
    test('open, refused before that, does not take the open door for its own work', async () => {
      const f = cut(opened(THERE.slice(0, THERE.indexOf('open'))), 'open', { ended_at: T(40.5), code: 1 });
      const lines = [];
      expect(seen(f)).toMatch(/doors\.js bookings shut/);
      expect(await step('open').run({ facts: f, out: (l) => lines.push(l) })).toBe(1);
      expect(lines.join()).toMatch(/doors\.js bookings shut/);
    });
  });
  test('again-open asks for the passwords where the step open never ended with 0, and names the word', () => {
    const names = (there) => [...there, ...BACK.slice(0, 8), ...AGAIN.slice(0, 5)];
    const never = after(names(THERE.slice(0, 19)));
    expect(step('again-open').also(never)).toEqual(['passwords-closed-by']);
    expect(step('again-open').also(after(names(THERE)))).toEqual([]);
    expect(typed(step('again-open'), true, never)).toMatch(/--passwords-closed-by=AB.*--yes=open-for-everybody --allow-production$/);
    expect(typed(step('again-open'), false, after(names(THERE)))).not.toMatch(/passwords/);
    expect(wordsOf(step('again-open'), ['--passwords-closed-by=AB']).words).toEqual({ 'passwords-closed-by': 'AB' });
  });
  test('prepare names the comparison that AWS makes by itself, where it can', () => {
    expect(step('prepare').hand({ isHosted: true, env: { KOOTT_ENV: 'production' } }).join()).toMatch(/"databaseCopy": false in infra\/settings\/production\.json.*koott-production-watch.*03:30/);
    expect(step('prepare').hand({ env: {} }).join()).not.toMatch(/databaseCopy/);
  });
  test('a way back that was begun and not finished blocks every other step', () => {
    const f = cut(after(THERE.slice(0, 5)), 'go-back', {});
    for (const n of ['close-old', 'gates', 'back-pause', 'again-look']) expect(why(f, n)).toMatch(/begun and is not finished. First: night\.js go-back/);
    expect(why(f, 'go-back')).toBeUndefined();
  });
  test('back-close is done again when a table of the new system is open once more', () => {
    const f = after([...THERE, ...BACK.slice(0, 7)]);
    expect(next(f)).toBe('back-end');
    expect(next({ ...f, gate: { on: ['x'], off: ['sessions'] } })).toBe('back-close');
  });
});

describe('the old program does not start after a return', () => {
  const upTo = (n) => [...THERE, ...BACK.slice(0, BACK.indexOf('back-remove')), ...AGAIN.slice(0, n)];
  const facts = (names) => after(names, { oldWrites: null, doors: { bookings: names.includes('again-open') ? 'open' : 'shut', jobs: names.includes('again-open') ? 'open' : 'shut', bookings_since: T(0) }, feed: names.includes('again-feed') ? { active: true } : null, gate: names.includes('again-tables') ? { on: [], off: ['x'] } : { on: ['x'], off: [] } });
  test('the branch is never next by itself; once begun it leads on step by step', () => {
    expect(next(facts(upTo(0)))).toBe('back-remove');
    AGAIN.forEach((_, i) => { if (i) expect(next(facts(upTo(i)))).toBe(AGAIN[i]); });
  });
  test('a look that found something, or could not tell, does not begin it', () => {
    const f = facts(upTo(1));
    f.rows.at(-1).code = 2;
    expect([wayOf(f), next(f)]).toEqual(['back', 'back-remove']);
  });
  test('after it another return begins anew', () => {
    const f = facts([...upTo(5), 'back-pause']);
    f.doors = { bookings: 'shut', jobs: 'open' };
    expect([wayOf(f), next(f)]).toEqual(['back', 'back-payments']);
  });
});

describe('the login code of the night', () => {
  const now = Date.parse('2026-12-26T18:00:00Z'); // 23:30 in India
  const seen = async (at, env = {}) => {
    const lines = [];
    const c = { env, words: { 'code-came-at': at }, said: {}, now: () => now, out: (l) => lines.push(l) };
    return { code: await step('login-code').run(c), came: c.said.codeCame, text: lines.join('\n') };
  };
  test('a clock time is the last one there was, and only of the last 12 hours', async () => {
    expect(await seen('21:40')).toMatchObject({ code: 0, came: '2026-12-26T16:10:00.000Z' });
    expect((await seen('11:30')).code).toBe(0);
    expect(await seen('11:29')).toMatchObject({ code: 1, came: undefined });
    expect((await seen('23:31')).code).toBe(1); // not come yet
    expect((await seen('21:40', { WHATSAPP_SEND_OTP: 'off' })).code).toBe(1);
  });
  test.each([[null, /nobody has seen/], ['2026-12-26T05:59:00Z', /not from tonight/]])('open refuses without one of tonight: %s', async (codeCame, says) => {
    const f = after(THERE.slice(0, THERE.indexOf('open')));
    f.rows.find((r) => r.step === 'login-code').said = codeCame ? { codeCame } : {};
    const lines = [];
    const c = { facts: f, position: { way: 'there' }, now: () => now, out: (l) => lines.push(l), call: jest.fn(), ask: jest.fn() };
    expect(await step('open').run(c)).toBe(1);
    expect(lines.join()).toMatch(says);
    expect([c.call, c.ask].every((x) => !x.mock.calls.length)).toBe(true);
  });
  test('seen again later, it takes nothing back; nor does the list of the next day', () => {
    for (const [upTo, again, then] of [['open', 'login-code', 'open'], [undefined, 'list', null]]) {
      const f = after(THERE.slice(0, upTo && THERE.indexOf(upTo)));
      f.rows.push({ ...f.rows.find((r) => r.step === again), id: 90 });
      expect(next(f)).toBe(then);
    }
  });
  test('no part of a number is kept but two digits, and a wrong word is not repeated', () => {
    expect(wordsOf(step('login-code'), ['--phone-ends=2025550147']).wrong).not.toMatch(/2025/);
    expect(wordsOf(step('login-code'), ['--phone=2025550147']).wrong).toBe('unknown argument --phone');
    expect(wordsOf(step('login-code'), ['2025550147']).wrong).not.toMatch(/\d/);
  });
});

test('who decides is asked by role where the way is chosen; no step offers a word that leaves a side out', () => {
  const at = [...STEPS, ...ASIDE].filter((s) => s.needs?.['decided-by']).map((s) => s.name);
  expect(at).toEqual(['open', 'back-end', 'again-open', 'go-back', 'stay']);
  expect(step('open').needs['decided-by'].why).toMatch(/either of them cannot be reached, nothing is opened/);
  expect(wordsOf(step('open'), ['--decided-by=stand-in', '--passwords-closed-by=AB', '--yes=open-for-everybody']).wrong).toMatch(/decided-by/);
  expect(['nightSteps.js', 'nightState.js'].map((x) => require('fs').readFileSync(require('path').join(__dirname, '../scripts/switch', x), 'utf8')).join()).not.toMatch(/old-side-gone|new-side-only|old-side-destroyed|never-going-back/);
});

describe('the words on the command line', () => {
  test('only the known ones, each once, in their form', () => {
    expect(wordsOf(step('tables'), ['--razorpay-holds=5000.50', '--by=AB', '--yes=the-first-copy-ends-here']).words).toEqual({ 'razorpay-holds': '5000.50', by: 'AB', yes: 'the-first-copy-ends-here' });
    for (const bad of [['--razorpay-holds=5,000'], ['--yes'], ['--yes=open-for-everybody'], ['--by=AB', '--by=CD'], ['--razorpay-not-known=yes'], ['by=AB'], ['--force']]) expect(wordsOf(step('tables'), bad).wrong).toBeTruthy();
  });
  test('each point of no simple return has a word of its own', () => {
    const own = [...STEPS, ...ASIDE].filter((s) => s.yes).map((s) => [s.name, s.yes]);
    expect(own).toEqual([['tables', 'the-first-copy-ends-here'], ['open', 'open-for-everybody'], ['back-end', 'no-way-forward'], ['again-look', 'the-old-system-did-not-start'], ['again-open', 'open-for-everybody'], ['go-back', 'back-to-the-old-system'], ['stay', 'open-for-everybody']]);
  });
  test('the line to type is whole, and names production there', () => {
    expect(typed(step('close-old'), true)).toBe('node scripts/switch/night.js close-old --allow-production');
    expect(typed(step('gates'), false)).toMatch(/gates --old-api=</);
  });
});

test('the old program is only stopped when that is proved', async () => {
  const c = (fetch) => ({ fetch });
  const res = (status, text, headers = {}) => async () => new Response(text, { status, headers });
  expect(await oldProgram(c(res(200, '{"status":"ok"}')), 'http://x')).toBe('answers');
  expect(await oldProgram(c(res(503, 'Service Suspended', { 'x-render-routing': 'suspend' })), 'http://x')).toBe('silent');
  expect(await oldProgram(c(async () => { throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }); }), 'http://x')).toBe('silent');
  for (const f of [res(502, 'bad gateway'), res(503, 'busy'), res(200, '<html>'), async () => { throw new Error('timeout'); }, async () => { throw Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } }); }]) expect(await oldProgram(c(f), 'http://x')).toBe('unknown');
});

describe('a step goes by the answers of the programs it calls', () => {
  /** A context whose programs answer as told: { 'doors bookings': [code, text] }. */
  function context(answers, more = {}) {
    const called = [];
    const lines = [];
    let clock = 0;
    const c = {
      env: {}, words: {}, said: {}, now: () => { clock += 1; return clock; }, sleep: async () => {}, times: { again: 1, quiet: 0, arrive: 0 }, out: (l) => lines.push(l), show: () => {}, called, lines, target: '--target local',
      facts: after(THERE.slice(0, THERE.indexOf('open'))), old: { query: async () => ({ rows: [] }) }, fresh: { query: jest.fn(async () => ({ rows: [] })) }, ...more,
    };
    c.moment = async () => {};
    c.line = (more) => `night.js ${Object.entries({ ...c.words, ...more }).map(([n, v]) => `--${n}=${v}`).join(' ')}`;
    c.position ||= positionOf(c.facts, STEPS);
    c.remembered = {};
    c.remember = async (what) => { Object.assign(c.remembered, what); };
    c.ask = async (piece, argv) => { called.push(`${piece} ${argv.join(' ')}`.trim()); const [code, text = ''] = answers[called.at(-1)] || answers[`${piece} ${argv[0]}`] || answers[piece] || [0]; return { code, text, lines: text.split('\n'), called: piece }; };
    c.call = c.ask;
    return c;
  }
  test.each([[0, 0], [1, 1], [2, 2]])('compare: %i becomes %i', async (code, want) => { expect(await step('compare').run(context({ copy: [code] }))).toBe(want); });
  test('the old side is given out of hand only while the return feed says ARRIVED with a sender', async () => {
    const words = { 'razorpay-holds': '1', by: 'AB' };
    const c = context({ 'back status': [1, 'ARRIVED BEFORE\nNO SENDER RUNS'] }, { words });
    expect(await step('tables').run(c)).toBe(1);
    const d = context({ 'back status': [2, 'could not look'] }, { words });
    expect(await step('tables').run(d)).toBe(2);
    expect([...c.called, ...d.called]).toEqual(['back status', 'back status']); // never copy.js open, and no stage was written
    expect(c.fresh.query).not.toHaveBeenCalled();
  });
  test('close-old closes nothing while nobody can tell whether the old program is stopped, or while it answers', async () => {
    const words = { 'old-api': 'http://x' };
    for (const [status, text, want] of [[502, 'bad gateway', 2], [200, '{"status":"ok"}', 1]]) {
      const c = context({}, { words, fetch: async () => new Response(text, { status }) });
      c.old.query = jest.fn(async () => ({ rows: [{ d: 'old' }] }));
      expect(await step('close-old').run(c)).toBe(want);
      expect([c.called, c.old.query.mock.calls.length, c.fresh.query.mock.calls.length]).toEqual([[], 0, 0]);
    }
  });
  describe('the old side is closed and opened by a person', () => {
    const { closedByHand, openedByHand } = require('../scripts/switch/nightSteps');
    const { readFileSync } = require('fs');
    let open;
    beforeEach(() => { open = jest.spyOn(require('../scripts/database-copy/oldSide'), 'stillOpen'); });
    afterEach(() => open.mockRestore());
    const at = (writes, answers, more = {}) => {
      open.mockResolvedValue({ why: writes ? 'it still takes writes' : null, how: '' });
      const facts = after(THERE.slice(0, THERE.indexOf('stop-copy')));
      facts.rows.find((r) => r.step === 'old-lines').said = { keep: '/place' };
      return context(answers, { facts, ...more });
    };
    test('closed is what old-side.js look says; otherwise the lines are printed to paste', async () => {
      const c = at(true, { 'oldSide look': [1] });
      expect([await closedByHand(c), c.called, c.lines.at(-1)]).toEqual([1, ['oldSide look', 'oldSide show close --keep=/place'], expect.stringMatching(/paste the lines above/)]);
      const blind = at(true, { 'oldSide look': [2] });
      expect([await closedByHand(blind), blind.called]).toEqual([2, ['oldSide look']]);
      expect(await closedByHand(at(false, { 'oldSide look': [0] }))).toBe(0);
    });
    test('open again means the rights it had; a person may say that a difference is seen, but not of a closed side', async () => {
      expect(await openedByHand(at(true, { 'oldSide same': [0] }))).toBe(0);
      const c = at(false, { 'oldSide same': [1] }, { words: { 'rights-seen-by': 'AB' } });
      expect([await openedByHand(c), c.called.at(-1)]).toEqual([1, 'oldSide show open --keep=/place']);
      expect(await openedByHand(at(true, { 'oldSide same': [1] }))).toBe(1);
      expect(await openedByHand(at(true, { 'oldSide same': [2] }))).toBe(2);
      expect(await openedByHand(at(true, { 'oldSide same': [2] }, { words: { 'rights-seen-by': 'AB' } }))).toBe(0);
    });
    test('the lines are saved once, and are good again only while the rights are the same', async () => {
      const c = (lines, same) => context({ 'oldSide lines': lines, 'oldSide same': same }, { words: { keep: '/place' }, remember: async () => {} });
      const there = [1, 'REFUSED: there is a file already: x'];
      expect(await step('old-lines').run(c([0], [2]))).toBe(0);
      expect(await step('old-lines').run(c(there, [0]))).toBe(0);
      expect(await step('old-lines').run(c(there, [1]))).toBe(1);
      expect(await step('old-lines').run(c([1, 'THESE LINES DO NOT CLOSE IT'], [0]))).toBe(1);
    });
    test('no step changes a right, a setting or a session of the old side', () => {
      expect(readFileSync(require.resolve('../scripts/switch/nightSteps'), 'utf8')).not.toMatch(/old\.query\([^)]*(alter|revoke|grant|terminate)/i);
    });
  });
  test('the old times are looked at on the old side, by the word for it', async () => {
    const c = context({});
    expect([await step('times').run(c), c.called]).toEqual([0, ['times --old-side']]);
  });
  test('content: the load itself says which settings may name the old system; it gets them all, and its no counts', async () => {
    const c = context({ newLoad: [0, 'Everything is there already. No change.'] });
    expect([await step('content').run(c), c.called]).toEqual([0, ['newLoad report']]);
    expect(await step('content').run(context({ newLoad: [1, 'Refusing: AUTH_URL names …'] }))).toBe(1);
    expect(await step('content').run(context({ newLoad: [0, 'It would write 4 rows.'] }))).toBe(1);
  });
  test('files that wait are named by folder, mark and store, never by their name', async () => {
    const c = context({}, { env: { STORAGE_MODE: 'both' } });
    c.fresh.query = jest.fn(async () => ({ rows: [{ bucket: 'receipts', mark: '0a1b2c3d', action: 'save', s3: 'done', supabase: 'waiting', person: true, at: '2027' }] }));
    expect(await step('back-files').run(c)).toBe(1);
    expect(c.lines.join('\n')).toMatch(/receipts {2}0a1b2c3d {2}save, missing in the old store, since 2027, NEEDS A PERSON/);
    expect(c.fresh.query.mock.calls[0][0]).not.toMatch(/select[^;]*[, ]key[, ]/);
  });
  test('again-look: what the old side took since the end refuses for good; not knowing refuses too', async () => {
    const waiting = require('../scripts/database-copy/writes');
    const was = waiting.tookSinceEnd;
    const look = async (answer) => {
      waiting.tookSinceEnd = async () => answer.is;
      const c = context({}, { facts: after(THERE, { notes: { returned: { old_was: 'x' } } }), words: { 'old-api': 'http://x' }, fetch: async () => { throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }); } });
      return [await step('again-look').run(c), c.lines.at(-1)];
    };
    try {
      expect(await look({ is: '1 row of sessions' })).toEqual([1, expect.stringMatching(/REFUSED FOR GOOD: 1 row of sessions.*would lose it/)]);
      expect(await look({ is: { unknown: 'why' } })).toEqual([2, expect.stringMatching(/CANNOT TELL/)]);
      expect((await look({ is: null }))[0]).toBe(0);
    } finally { waiting.tookSinceEnd = was; }
  });
  test('a program cut off from the database: the doors say what a person types, and the script never says it for them', async () => {
    const lost = '  2. Then say so, with your own initials for AB:  doors.js stopped api-1 --by=AB';
    const c = context({ 'doors status --programs=0': [2, `CANNOT TELL: api-1 has a change in hand\n${lost}`] });
    c.show = (r) => c.lines.push(r.text);
    expect(await step('back-stopped').run(c)).toBe(2);
    expect(c.lines.join('\n')).toContain(lost);
    expect(require('fs').readFileSync(require.resolve('../scripts/switch/nightSteps'), 'utf8')).not.toMatch(/'doors', \['stopped'/);
  });
  test('a wait says how long it has lasted, and that it is right', async () => {
    let t = 0;
    let n = 0;
    const c = context({}, { times: { again: 3000, quiet: 60000, arrive: 0 }, now: () => t, sleep: async (ms) => { t += ms; } });
    c.ask = async () => { n += 1; return n > 12 ? { code: 0, text: '{}', lines: ['{}'] } : { code: 1, text: '', lines: [''] }; };
    expect(await step('back-stopped').run(c)).toBe(0);
    expect(c.lines.filter((l) => /Waiting for the last program to be gone: \d+ s, at most 60 s/.test(l)).length).toBeGreaterThan(2);
  });
  test('tables: what Razorpay holds is said, or said to be unknown, never left out', async () => {
    for (const words of [{}, { 'razorpay-holds': '1' }, { by: 'AB' }, { 'razorpay-holds': '1', by: 'AB', 'razorpay-not-known': true }]) {
      const c = context({}, { words });
      expect([await step('tables').run(c), c.called]).toEqual([1, []]);
    }
  });
  test('open looks once more at the rules, the feed and the open payments before the door', async () => {
    const f = after(THERE.slice(0, THERE.indexOf('open')));
    f.rows.find((r) => r.step === 'programs').said = { programs: '2' };
    const off = context({}, { facts: { ...f, rulesOn: false }, now: () => T(20).getTime() });
    expect([await step('open').run(off), off.called]).toEqual([1, []]);
    const feed = context({ 'doors status': [0], 'back status': [1, 'GONE'] }, { facts: f, now: () => T(20).getTime() });
    expect([await step('open').run(feed), feed.called]).toEqual([1, ['shown', 'doors status --programs=2', 'back status']]);
  });
  test('payments: at the switch nobody can go on with an open one; on the way back only with the number printed', async () => {
    const open = { 'payments open': [1, '01:00  Open payments: 2 (2 under 5 minutes)'] };
    const go = async (name, said, listed) => {
      const c = context(open, { words: said ? { 'go-on-with-open': said } : {} });
      c.fresh.query = async (sql) => ({ rows: /'pending'/.test(sql) ? Array.from({ length: listed }, (_, i) => ({ id: `row-${i}`, order: `order_${i}` })) : [] });
      return [await step(name).run(c), c.lines.join('\n')];
    };
    expect(Object.keys(step('payments').may)).toEqual(['wait']);
    expect((await go('payments', '2', 2))[0]).toBe(1);
    expect((await go('back-payments', '1', 2))[0]).toBe(1);
    expect((await go('back-payments', '2', 3))[0]).toBe(1); // one more began since the count
    expect(await go('back-payments', '2', 2)).toEqual([0, expect.stringMatching(/row-0 {2}order_0\n {2}row-1 {2}order_1/)]);
  });
  test('go-back never resumes the first copy when the content could not be undone or the tables were given away', async () => {
    const undone = jest.spyOn(require('../scripts/database-copy/notes'), 'loaded').mockResolvedValue([]);
    const names = THERE.slice(0, THERE.indexOf('tables') + 1);
    const f = after(names, { oldWrites: null });
    const c = context({}, { facts: f, position: positionOf(f, STEPS), env: {} });
    c.fetch = async () => new Response('{"status":"ok"}');
    c.words['old-api'] = 'http://x';
    f.rows.find((r) => r.step === 'old-lines').said = { keep: '/place' };
    const open = jest.spyOn(require('../scripts/database-copy/oldSide'), 'stillOpen').mockResolvedValue({ why: 'open', how: '' });
    expect(await step('go-back').run(c)).toBe(0);
    expect(c.called).not.toContain('copy resume');
    expect(c.called.filter((x) => !x.startsWith('doors'))).toEqual(['copy close', 'back status', 'back end --going-back', 'copy remove --leave=all', 'oldSide same --keep=/place']);
    open.mockRestore();
    undone.mockRestore();
  });

  describe('what must not be lost', () => {
    const silent = async () => { throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }); };
    const answers = async () => new Response('{"status":"ok"}');
    const sides = require('../scripts/database-copy/backSides');
    const rowsThere = require('../scripts/database-copy/onlyThere');
    const spies = [];
    const spy = (o, n, value) => { const x = jest.spyOn(o, n).mockResolvedValue(value); spies.push(x); return x; };
    afterEach(() => { spies.splice(0).forEach((x) => x.mockRestore()); });
    beforeEach(() => { spy(require('../scripts/database-copy/notes'), 'loaded', []); });
    const RETURN = [...THERE, ...BACK.slice(0, 6)];
    const doors = { 'doors status': [0, '{"workLeft":0}'] };
    const lost = [{ table: 'payments', id: 'p1', how: 'missing on the old side' }, { table: 'sessions', id: 's1', how: 'missing on the old side' }];
    /** The same step, after a try of it that asked for this word. */
    const told = (names, name, asked, n = 0, more = {}) => { const f = after(names, more); f.rows.push({ id: 80, step: name, began_at: T(60), ended_at: T(61), code: 1, said: { asked, lost: n } }); return f; };

    test('open: rows that came late on the old side, or nobody knowing, open nothing and name the way back', async () => {
      const f = after(THERE.slice(0, THERE.indexOf('open')));
      f.rows.find((r) => r.step === 'programs').said = { programs: '1' };
      const waiting = require('../scripts/database-copy/waiting');
      const look = async (is) => {
        spy(waiting, 'notArrived', is);
        const c = context(doors, { facts: f, now: () => T(20).getTime() });
        return [await step('open').run(c), c.called, c.lines.join('\n')];
      };
      expect(await look({ rows: [{ table: 'sessions', id: 's1' }] })).toEqual([1, expect.not.arrayContaining(['doors bookings open']), expect.stringMatching(/sessions s1.*night\.js go-back/)]);
      expect(await look({ unknown: 'why' })).toEqual([2, expect.not.arrayContaining(['doors bookings open']), expect.stringMatching(/CANNOT TELL/)]);
      expect((await look({ rows: [] })).slice(0, 2)).toEqual([0, expect.arrayContaining(['payments counts', 'doors bookings open'])]);
    });
    test('the site is looked at anew before each opening; only 0 is good, and what to do is named', async () => {
      const f = after(THERE.slice(0, THERE.indexOf('open'))); // the step shown was done a moment ago
      const g = after([...RETURN, 'back-close', 'back-end', ...AGAIN.slice(0, 5)]);
      g.rows.find((x) => x.step === 'again-code').said = { codeCame: T(0).toISOString() };
      for (const [name, facts, back] of [['shown', f, 'go-back'], ['open', f, 'go-back'], ['again-open', g, 'back-pause']]) {
        for (const [code, says] of [[1, /release-task\.js refresh/], [2, /web addresses lead to the new site/]]) {
          const c = context({ shown: [code, 'x'] }, { facts, now: () => T(20).getTime() });
          expect([name, await step(name).run(c), c.called]).toEqual([name, code, ['shown']]);
          expect(c.lines.join('\n')).toMatch(says);
          expect(c.lines.at(-1)).toMatch(new RegExp(`night\\.js ${back}$`));
        }
      }
      expect(await step('shown').run(context({ shown: [0] }))).toBe(0);
    });
    describe('the rehearsal: on the beta, without SITE_ADDRESSES, the pages cannot be looked at', () => {
      const lists = (none) => async (url) => new Response(JSON.stringify({ data: { psychologists: [{ slug: 'a' }], blogs: none ? [] : [{ slug: 'b' }] } }), { status: String(url).startsWith('http://api.invalid/api/') ? 200 : 404 });
      const at = async (env, fetch = lists(), name = 'shown') => {
        const c = context({ shown: [2, 'COULD NOT LOOK'] }, { env, fetch, fresh: { query: async () => ({ rows: [{ url: 'http://api.invalid/hook' }] }) } });
        return [await step(name).run(c), c.called, c.lines.join('\n')];
      };
      test('it says so loudly, asks the API alone, and goes on', async () => {
        for (const env of [{ KOOTT_ENV: 'staging' }, { KOOTT_ENV: 'staging', SITE_ADDRESSES: '' }]) expect(await at(env)).toEqual([0, [], expect.stringMatching(/NOT CHECKED.*The API gives therapists and posts/s)]);
      });
      test('the API lacks one, or does not answer: not good enough', async () => {
        const env = { KOOTT_ENV: 'staging' };
        expect(await at(env, lists(true))).toEqual([1, [], expect.stringMatching(/MISSING: the API lists no post/)]);
        expect((await at(env, async () => { throw new Error('x'); }))[0]).toBe(2);
      });
      test('a setting that is there is looked at, also when it is wrong', async () => {
        expect((await at({ KOOTT_ENV: 'staging', SITE_ADDRESSES: 'nonsense' })).slice(0, 2)).toEqual([2, ['shown']]);
      });
      test.each([['production'], [undefined], [''], ['Staging'], ['staging '], ['STAGING'], ['prod'], ['demo'], ['local']])('KOOTT_ENV %j never takes this way', async (KOOTT_ENV) => {
        for (const more of [{}, { SITE_ADDRESSES: '' }]) expect((await at({ KOOTT_ENV, ...more })).slice(0, 2)).toEqual([2, ['shown']]);
      });
    });
    test('back-payments: the word counts only for a list that this step has shown', async () => {
      const names = [...THERE, 'back-pause'];
      const at = async (told, refunds, words = { 'finance-has-the-list': 'AB' }) => {
        const f = after(names);
        if (told) f.rows.push({ id: 99, step: 'back-payments', began_at: T(50), ended_at: T(51), code: 1, said: { asked: 'finance-has-the-list', lost: told.length, seen: told } });
        const c = context({}, { facts: f, words, step: 'back-payments' });
        c.fresh.query = async (sql) => ({ rows: /refund_requests/.test(sql) ? refunds.map((id) => ({ id })) : [] });
        return [await step('back-payments').run(c), c.remembered.asked];
      };
      expect(await at(null, ['r1'])).toEqual([1, 'finance-has-the-list']);
      expect(await at(['r1'], ['r1'])).toEqual([0, undefined]);
      expect(await at(['r1'], ['r1', 'r2'])).toEqual([1, 'finance-has-the-list']);
      expect(await at(['r1'], ['r2'])).toEqual([1, 'finance-has-the-list']); // as many, and another one
      expect(await at(['r1'], ['r1'], {})).toEqual([1, 'finance-has-the-list']);
      expect((await at(null, []))[0]).toBe(0);
    });
    test.each(['remove-copy', 'back-remove'])('%s --leave=all only after it was said what is lost', async (name) => {
      const names = name === 'remove-copy' ? THERE.slice(0, -1) : RETURN;
      const no = (n) => [1, `${n} row(s) changed on the old side and never reached the new one: x. Only if they may be lost: copy.js remove --leave=${n}`];
      const at = async (first, told, leave = 'all') => {
        const c = context({ 'copy remove': first, 'copy remove --leave=all': [0], 'copy remove --leave=2': [0], 'copy remove ': first }, { facts: told === undefined ? after(names) : told_(names, name, told), words: { leave }, step: name });
        c.fresh.query = async () => ({ rows: [] });
        return [await step(name).run(c), c.called.filter((x) => /remove/.test(x)), c.remembered.lost];
      };
      const told_ = (n, s, lost) => told(n, s, 'leave', lost);
      expect(await at(no(2))).toEqual([1, ['copy remove'], 2]);
      expect(await at(no(2), 2)).toEqual([0, ['copy remove', 'copy remove --leave=all'], undefined]);
      expect(await at(no(3), 2)).toEqual([1, ['copy remove'], 3]);
      expect(await at([1, 'which ones is not known: copy.js remove --leave=all'], 2)).toEqual([1, ['copy remove'], 1e9]);
      expect(await at([1, 'the slot is still in use'])).toEqual([1, ['copy remove'], undefined]);
      expect((await at(no(2), undefined, '2'))[1]).toEqual(['copy remove --leave=2']);
    });
    describe('a whole comparison of this night differed', () => {
      const names = THERE.slice(0, THERE.indexOf('compare'));
      const run = (n, at = T(8)) => ({ what: `run ${n}`, at, day: '2027-01-11', time: '00:38', seconds: 1, named: [`payments: 1 row(s) differ: p${n} (amount)`] });
      const word = { 'decided-by': 'ceo-and-founder' };
      const at = async (differed, { code = 0, words = {}, asked = null } = {}) => {
        const f = after(names, { differed });
        if (asked) f.rows.push({ id: 80, step: 'compare', began_at: T(30), ended_at: T(31), code: 1, said: { asked: 'decided-by', lost: asked.length, differed: asked } });
        const c = context({ 'copy compare': [code] }, { facts: f, words, step: 'compare' });
        return [await step('compare').run(c), c.lines.join('\n'), c.remembered];
      };
      test('the ordinary clean night asks for nothing', async () => { expect(await at([])).toEqual([0, '', {}]); });
      test('one before the gates belongs to the daily rule', async () => { expect(await at([run(1, T(0))])).toEqual([0, '', {}]); });
      test('begun before the gates and finished after them it counts', async () => { expect((await at([{ ...run(1, T(0)), seconds: 120 }]))[0]).toBe(1); });
      test('clean again, without the word: it stops, says loudly what differed, and asks', async () => {
        const [code, text, remembered] = await at([run(1)]);
        expect([code, remembered]).toEqual([1, { asked: 'decided-by', lost: 1, differed: ['run 1'] }]);
        expect(text).toMatch(/ATTENTION: 1 WHOLE COMPARISON.* DIFFERED.*00:38: payments: 1 row\(s\) differ: p1 \(amount\).*night\.js --decided-by=ceo-and-founder.*go-back/s);
      });
      test.each([[1, 1], [2, 2]])('the word while the comparison ends with %i opens nothing', async (code, want) => {
        const [got, , remembered] = await at([run(1)], { code, words: word, asked: ['run 1'] });
        expect([got, remembered]).toEqual([want, {}]);
      });
      test('the word before it was asked, or after another one differed, is asked for anew', async () => {
        expect((await at([run(1)], { words: word }))[0]).toBe(1);
        expect((await at([run(1), run(2)], { words: word, asked: ['run 1'] }))[2]).toEqual({ asked: 'decided-by', lost: 2, differed: ['run 1', 'run 2'] });
        expect((await at([run(2)], { words: word, asked: ['run 1'] }))[0]).toBe(1); // as many, and another one
      });
      test('clean, and the word: it goes on, and what was decided is written down', async () => {
        expect(await at([run(1)], { words: word, asked: ['run 1'] })).toEqual([0, expect.stringMatching(/decided/), { differed: ['run 1'] }]);
      });
      test('only the CEO and founder say it', () => { expect(wordsOf(step('compare'), ['--decided-by=stand-in']).wrong).toBeTruthy(); });
      test('one made by hand after the step takes it back, also when the rows are equal again', () => {
        const f = after([...names, 'compare'], { differed: [run(1)] });
        expect(next(f)).toBe('compare');
        f.rows.at(-1).said = { differed: ['run 1'] };
        expect(next(f)).toBe('check');
        expect(next({ ...f, differed: [run(1), run(2, T(40))] })).toBe('compare');
        const marked = after(THERE.slice(0, THERE.indexOf('counts')), { differed: [run(1, T(40))] });
        expect(positionOf(marked, STEPS).stuck).toMatch(/compare does not hold/);
        expect(next(after(THERE.slice(0, THERE.indexOf('open') + 1), { differed: [run(1, T(40))] }))).toBe('jobs');
      });
    });
    test('stay: never while the old side is open; what it took is named first', async () => {
      const f = after([...THERE, 'back-pause']);
      const words = { programs: '1' };
      const open = context(doors, { facts: { ...f, oldWrites: 'it takes writes' }, words });
      expect([await step('stay').run(open), open.called]).toEqual([1, []]);
      spy(rowsThere, 'lookAtRows', { rows: [lost[1]], why: 'took' });
      const go = async (more) => { const c = context(doors, { facts: f, words: { ...words, ...more }, step: 'stay' }); return [await step('stay').run(c), c.called.filter((x) => /open/.test(x)), c.lines.join('\n')]; };
      // the sentence of copy.js open, and the whole line for a person who has looked
      expect(await go({})).toEqual([1, [], expect.stringMatching(/1 row\(s\) were written or deleted by the old system.*sessions s1.*night\.js --programs=1 --looked-at=1 --by=AB/s)]);
      expect((await go({ 'looked-at': '2', by: 'CD' }))[2]).toMatch(/--looked-at=1 --by=CD/); // another number than was looked at
      expect((await go({ 'looked-at': '1' })).slice(0, 2)).toEqual([1, []]);
      expect(await go({ 'looked-at': '1', by: 'CD' })).toEqual([0, ['doors bookings open', 'doors jobs open'], expect.stringMatching(/Opened although 1 row\(s\).*Enter now what is missing here: sessions s1/)]);
    });
    describe('copy.js open has the last word where the tables are closed', () => {
      const refusal = 'open did not finish: the site was open here before, and this database is not opened again: 4 row(s) were written … then node scripts/database-copy/copy.js open --looked-at=4 --by=<initials>, and they enter it';
      const stages = (c) => c.fresh.query.mock.calls.filter(([sql]) => /switch_stage/.test(sql)).map(([, v]) => v[0]);
      const at = async (name, facts, answers, words = {}) => {
        const c = context({ ...doors, ...answers }, { facts, words: { ...(name === 'stay' && { programs: '1' }), ...words }, step: name });
        return [await step(name).run(c), c, c.lines.join('\n')];
      };
      const shut = after([...THERE, ...BACK.slice(0, 7)]);
      const again = after([...RETURN, 'back-close', 'back-end', 'again-look', 'again-feed']);
      beforeEach(() => { spy(require('../scripts/database-copy/writes'), 'gate', { on: ['sessions'], off: [] }); });
      test('refused: nothing opens, the stage is what it was, and the words are named, never given', async () => {
        for (const [name, facts, before] of [['stay', shut, 'paused_back'], ['again-tables', again, 'paused_back']]) {
          const [code, c, text] = await at(name, facts, { 'copy open': [1, refusal] });
          expect([name, code, c.called.filter((x) => /open/.test(x)), stages(c)]).toEqual([name, 1, ['copy open'], ['switched', before]]);
          expect(text).toMatch(/--looked-at=4 --by=AB/);
        }
      });
      test('a refusal that no word lifts names none', async () => {
        const [code, , text] = await at('again-tables', again, { 'copy open': [1, 'a way back to the old system ended here, and this database is not opened: the old system took writes since'] });
        expect([code, text]).toEqual([1, expect.not.stringMatching(/looked-at/)]);
      });
      test('said by a person, the words go to copy.js open as they are', async () => {
        for (const [name, facts] of [['stay', shut], ['again-tables', again]]) {
          const [code, c] = await at(name, facts, {}, { 'looked-at': '4', by: 'CD' });
          expect([name, code, c.called]).toEqual([name, 0, expect.arrayContaining(['copy open --looked-at=4 --by=CD'])]);
        }
        const [, c] = await at('tables', after(THERE.slice(0, THERE.indexOf('tables'))), {}, { 'razorpay-not-known': true, 'looked-at': '0', by: 'CD' });
        expect(c.called.at(-1)).toBe('copy open --looked-at=0 --by=CD');
      });
    });
    test('after a return that left rows behind no feed can begin: the new system opens without one, when a person says so', async () => {
      const names = [...RETURN, 'back-close', 'back-end', 'again-look'];
      const closed = { oldWrites: null, feed: null, notes: { returned: { old_was: 'x', missing: lost } }, gate: { on: ['x'], off: [] } };
      const no = { 'back mark': [1, 'the feed can only begin where the two sides are equal'] };
      const words = { 'no-way-back-any-more': 'AB' };
      const c = context(no, { facts: after(names, closed), words, step: 'again-feed' });
      expect([await step('again-feed').run(c), c.called, c.remembered.asked]).toEqual([1, ['back mark'], 'no-way-back-any-more']); // the word does not count before it was asked
      const d = context(no, { facts: told(names, 'again-feed', 'no-way-back-any-more', 0, closed), words, step: 'again-feed' });
      expect([await step('again-feed').run(d), d.called, d.remembered.unfed]).toEqual([0, ['back mark'], true]);
      const blind = context({ 'back mark': [2, 'no answer'] }, { facts: after(names, closed), step: 'again-feed' });
      expect([await step('again-feed').run(blind), blind.remembered]).toEqual([2, {}]);
      const f = after([...names, 'again-feed'], closed);
      f.rows.at(-1).said = { unfed: true };
      expect(next(f)).toBe('again-tables');
      const t = context({}, { facts: f, step: 'again-tables' });
      expect([await step('again-tables').run(t), t.called]).toEqual([0, ['copy open']]); // no feed is waited for
      // its tables given back, it may have written: from then on the way to the old system begins with the pause
      const may = (facts, name) => mayRun({ facts, position: positionOf(facts, STEPS), old: {} }, step(name));
      expect([may(f, 'back-remove'), may({ ...f, gate: { on: [], off: ['x'] } }, 'back-pause')]).toEqual([null, null]);
      expect(may({ ...f, gate: { on: [], off: ['x'] } }, 'back-remove').why).toMatch(/back-pause/);
    });
    test('stay with a feed that is lost: only after it was said what that gives up; a row passed over does not hold it up', async () => {
      spy(rowsThere, 'lookAtRows', { rows: [], why: null });
      const words = { programs: '1', 'no-way-back-any-more': 'AB' };
      const gone = { ...doors, 'back status': [1, 'LOST. for good'] };
      const c = context(gone, { facts: after([...THERE, 'back-pause']), words, step: 'stay' });
      expect([await step('stay').run(c), c.remembered.asked, c.called.includes('doors bookings open')]).toEqual([1, 'no-way-back-any-more', false]);
      const d = context(gone, { facts: told([...THERE, 'back-pause'], 'stay', 'no-way-back-any-more'), words, step: 'stay' });
      expect(await step('stay').run(d)).toBe(0);
      const e = context({ ...doors, 'back status': [1, 'ARRIVED. all\n1 row(s) were passed over'] }, { facts: after([...THERE, 'back-pause']), words: { programs: '1' }, step: 'stay' });
      expect(await step('stay').run(e)).toBe(0);
    });
    test('again-open: a row only the old side has opens nothing until somebody has looked, and the way to the old system is named', async () => {
      const f = after([...RETURN, 'back-close', 'back-end', ...AGAIN.slice(0, 5)]);
      f.rows.at(-1).said = { programs: '1' };
      f.rows.find((x) => x.step === 'again-code').said = { codeCame: T(0).toISOString() };
      const at = async (rows, more = {}, words = {}) => { spy(rowsThere, 'lookAtRows', { rows, why: rows.length ? 'took' : null }); const c = context(doors, { facts: { ...f, ...more }, words, now: () => T(60).getTime() }); return [await step('again-open').run(c), c.called.filter((x) => /open$/.test(x)), c.lines.join('\n')]; };
      expect(await at([lost[1]])).toEqual([1, [], expect.stringMatching(/sessions s1.*back-pause/s)]);
      expect((await at([lost[1]], {}, { 'looked-at': '1', by: 'CD' })).slice(0, 2)).toEqual([0, ['doors bookings open', 'doors jobs open']]);
      expect((await at([], { oldWrites: 'it takes writes' })).slice(0, 2)).toEqual([1, []]);
      expect(await at([])).toEqual([0, ['doors bookings open', 'doors jobs open'], expect.stringMatching(/the login code came at 00:30 \(India\), 1 h 0 min ago/)]);
    });
    test('back-end asks the old program first, and does nothing while it answers', async () => {
      const f = after([...RETURN, 'back-close']);
      const at = async (fetch, more = {}) => { const c = context({}, { facts: { ...f, ...more }, words: { 'old-api': 'http://x' }, fetch, step: 'back-end' }); return [await step('back-end').run(c), c.called]; };
      expect(await at(answers)).toEqual([1, []]);
      expect(await at(async () => new Response('bad gateway', { status: 502 }))).toEqual([2, []]);
      expect(await at(silent)).toEqual([0, ['back end --going-back']]);
      expect(await at(silent, { oldWrites: 'it takes writes' })).toEqual([1, []]); // open too early: that would close the way forward
    });
    test('a feed that is lost does not hold the return up: what is missing is named, then initials, never the other way round', async () => {
      spy(sides, 'notSame', lost);
      const gone = { 'back status': [1, 'LOST. for good'] };
      const early = context(gone, { facts: after(RETURN), words: { 'leave-the-feed': 'AB' }, step: 'back-close' });
      expect(await step('back-close').run(early)).toBe(1); // said before anybody read what is lost
      expect([early.remembered, early.called.includes('back held')]).toEqual([{ asked: 'leave-the-feed', lost: 2 }, false]);
      expect(early.lines.join('\n')).toMatch(/DOES NOT HAVE 2 row\(s\).*payments: p1\n {2}sessions: s1.*--leave-the-feed=AB$/s);
      const go = async (n) => { const c = context(gone, { facts: told(RETURN, 'back-close', 'leave-the-feed', n), words: { 'leave-the-feed': 'AB' }, step: 'back-close' }); return [await step('back-close').run(c), c.remembered.left, c.called.at(-1)]; };
      expect(await go(1)).toEqual([1, undefined, 'back status']); // more than was named then
      expect(await go(2)).toEqual([0, 2, 'back held']);
      // and back-end goes the same way without asking again
      const f = after([...RETURN, 'back-close']);
      f.rows.at(-1).said = { left: 2 };
      const end = context({}, { facts: f, words: { 'old-api': 'http://x' }, fetch: silent, step: 'back-end' });
      expect([await step('back-end').run(end), end.called]).toEqual([0, ['back end --going-back --leave']]);
    });
    test('a feed that says nothing good while no row is missing needs no word', async () => {
      spy(sides, 'notSame', []);
      const c = context({ 'back status': [1, 'MARKED on x, and not started'] }, { facts: after(RETURN), step: 'back-close' });
      expect([await step('back-close').run(c), c.remembered]).toEqual([0, { left: 0 }]);
    });
    test('the pause of the return needs no program, and work the jobs leave does not hold it up', async () => {
      const c = context({ 'doors status --programs=0': [0, '{"workLeft":3}'] }, { facts: after(THERE), words: { programs: '0' }, step: 'back-pause' });
      expect(await step('back-pause').run(c)).toBe(0);
      const d = context({ 'doors status --programs=2': [0, '{"workLeft":3}'] }, { facts: after(THERE), words: { programs: '2' }, step: 'back-pause' });
      expect([await step('back-pause').run(d), d.lines.at(-1)]).toEqual([0, expect.stringMatching(/back-work names each/)]);
      const e = context({ 'doors status --programs=2': [1, 'not the number'] }, { facts: after(THERE), words: { programs: '2' }, step: 'back-pause' });
      expect([await step('back-pause').run(e), e.lines.at(-1)]).toEqual([1, expect.stringMatching(/--programs=0 when none runs/)]);
    });
    test('back-stop: what the jobs left after the three looks is named, and somebody takes it', async () => {
      const names = [...THERE, ...BACK.slice(0, 4)];
      const at = async (facts, words, { refunds = [], work = [0, 'Open lines of session_work: 0'] } = {}) => {
        const c = context({ ...doors, 'repair work': work }, { facts, words, env: { STORAGE_MODE: 'both' }, step: 'back-stop' });
        c.fresh.query = async (sql) => ({ rows: /refund_requests/.test(sql) ? refunds.map((id) => ({ id })) : [] });
        return [await step('back-stop').run(c), c.remembered, c.lines.join('\n')];
      };
      const f = after(names);
      f.rows.find((x) => x.step === 'back-payments').said = { seen: ['r1'] };
      f.rows.find((x) => x.step === 'back-pause').said = { programs: '1' };
      expect((await at(f, {}, { refunds: ['r1'] }))[0]).toBe(0); // Finance has that one already
      expect(await at(f, {}, { refunds: ['r1', 'r2'] })).toEqual([1, { asked: 'staff-has-the-list', lost: 1 }, expect.stringMatching(/without a known end: 1: r2\n/)]);
      expect((await at(f, {}, { work: [1, 'Open lines of session_work: 2'] }))[1]).toEqual({ asked: 'staff-has-the-list', lost: 2 });
      expect((await at(f, {}, { work: [2, 'no answer'] }))[0]).toBe(2);
      const g = told(names, 'back-stop', 'staff-has-the-list', 1);
      expect((await at(g, { 'staff-has-the-list': 'AB', programs: '0' }, { refunds: ['r2'] }))[0]).toBe(0);
    });
    test('close-old looks once more for a payment begun in the last minute, and closes nothing while there is one', async () => {
      const c = context({ 'payments open --old': [1, 'Open payments: 1'] }, { words: { 'old-api': 'http://x' }, fetch: silent });
      expect([await step('close-old').run(c), c.called]).toEqual([1, ['payments open --old']]);
    });
    test('back-close: arrived, and a row still differs: named, and not done', async () => {
      spy(sides, 'notSame', [{ ...lost[0], how: 'differs' }]);
      const c = context({ 'back compare': [1, 'differ: 1 row(s)'] }, { facts: after(RETURN), step: 'back-close' });
      expect([await step('back-close').run(c), c.lines.join('\n')]).toEqual([1, expect.stringMatching(/DIFFERENT there.*payments: p1.*can never open again/s)]);
      // Missing there: deleted there when everything had arrived (back.js end then notes 'unsure'), else only not brought.
      for (const [status, says] of [[[0, 'ARRIVED. all'], /never open again.*were deleted there/], [[1, 'LOST. for good'], /open again only without a way back/]]) {
        spy(sides, 'notSame', lost);
        const d = context({ 'back status': status, 'back compare': [1, 'differ: 2 row(s)'] }, { facts: after(RETURN), step: 'back-close' });
        expect([await step('back-close').run(d), d.lines.join('\n')]).toEqual([1, expect.stringMatching(says)]);
      }
    });
    describe('what the reader of the night asked for', () => {
      const facts = (names, said = {}) => { const f = after(names); Object.entries(said).forEach(([n, s]) => { f.rows.find((r) => r.step === n).said = s; }); return f; };
      const LOCKS = ['TRIED as anon', 'ONLY ONE OF THE TWO LOCKS IS ON: call the builder'];
      test('close-old before anything was pasted raises no alarm; after it the alarm stays', async () => {
        const f = facts(THERE.slice(0, 5), { 'old-lines': { keep: '/place' } });
        const { closedByHand } = require('../scripts/switch/nightSteps');
        const c = context({ 'oldSide look': [1, LOCKS.join('\n')] }, { facts: f, step: 'close-old', show: (r) => c.lines.push(...r.lines) });
        expect(await closedByHand(c)).toBe(1);
        expect(c.lines.join('\n')).toMatch(/^Not closed yet, as expected\. Paste this\./);
        expect(c.lines.join('\n')).not.toMatch(/ONLY ONE/);
        expect(c.remembered).toEqual({ toPaste: true });
        f.rows.push({ id: 90, step: 'close-old', began_at: T(50), ended_at: T(51), code: 1, said: { ...c.remembered } });
        c.lines.length = 0;
        await closedByHand(c);
        expect(c.lines.join('\n')).toMatch(/ONLY ONE OF THE TWO LOCKS/);
      });
      test('old-lines: the closing block is not for now, and the opening one stands under the next step', async () => {
        const shown = [];
        const c = context({ 'oldSide lines --files-go-on --keep=/p': [0, 'Saved: x. 3 rights in 1 tables. Before you close: show open\nTo close, paste everything below this line, all of it\nrevoke x;'] }, { words: { keep: '/p' }, remember: async () => {}, show: (r) => shown.push(...r.lines) });
        expect(await step('old-lines').run(c)).toBe(0);
        expect(shown).toEqual(['Saved: x. 3 rights in 1 tables.', 'Do not paste this now; the step close-old asks for it.', 'To close, paste everything below this line, all of it', 'revoke x;']);
        expect(step('payments').hand({ facts: facts(THERE.slice(0, 4), { 'old-lines': { keep: '/p' } }) })[0]).toMatch(/snippet of its own.*show open --keep=\/p/);
      });
      test('more programs at work than said: refused at once; fewer are waited for', async () => {
        const go = async (n) => { const c = context({ 'doors status --programs=1': [1, 'x'] }, { words: { programs: '1' }, fresh: { query: jest.fn(async () => ({ rows: [{ n }] })) } }); return [await step('programs').run(c), c.called.length, c.lines.join('\n')]; };
        expect(await go(2)).toEqual([1, 0, expect.stringMatching(/^2 API programs are at work at this moment, and you said 1/)]);
        expect(await go(0)).toEqual([1, 1, expect.stringMatching(/0 API program\(s\) are heard of so far/)]);
      });
      test('go-back after the programs ran: the 0 tasks stand in the line, before the wait and in the failure', async () => {
        const f = after(THERE.slice(0, THERE.indexOf('programs') + 1));
        const say = (x) => { const lines = []; const c = { facts: x, position: positionOf(x, STEPS), old: {}, out: (l) => lines.push(l) }; showPosition(c, { short: true }); return lines.join('\n'); };
        expect(say(f)).toMatch(/cannot be put right: first at AWS the jobs and the API of the new system to 0 tasks\. Then: .*go-back/);
        expect(say(after(THERE.slice(0, 9)))).toMatch(/cannot be put right: node .*go-back/);
        const c = context({ 'doors status --programs=0': [1, '1 heard of'] }, { step: 'go-back', facts: f });
        await step('go-back').run(c);
        expect([c.lines[0], c.lines.at(-1)]).toEqual([expect.stringMatching(/0 tasks/), expect.stringMatching(/^THE CAUSE: .*0 tasks/)]);
      });
      test.each([['files', /SQL editor, by whoever.*2\.15.*one-off task at AWS \(the clicks: guide, 1\.06\)/s], ['content', /2\.17.*one-off task at AWS/s], ['programs', /one-off task at AWS.*2\.22.*ECS, by whoever.*2\.24/s]])('%s: where each line is typed, and by whom', (name, says) => {
        expect(step(name).hand({ isHosted: true, target: '', facts: { rows: [] } }).join('\n')).toMatch(says);
        expect(step(name).hand({ target: '', facts: { rows: [] } }).join('\n')).toMatch(name === 'programs' ? /on this Mac/ : /on this Mac, by whoever/);
      });
      test('back-list asks first for the three things that lead clients to the old system', () => { expect(step('back-list').hand.join()).toMatch(/Route 53.*Razorpay.*Wix/); });
      test('a step without an end: cut off, or still running when the lock is held', () => {
        const f = after(THERE.slice(0, 5));
        f.rows.push({ id: 80, step: 'close-old', began_at: T(9), ended_at: null, code: null, said: {} });
        const look = (running) => { const lines = []; showPosition({ facts: f, position: positionOf(f, STEPS), old: {}, running, out: (l) => lines.push(l) }); return lines.find((l) => /close-old {2}/.test(l)); };
        expect([look(true), look(false)]).toEqual([expect.stringMatching(/STILL RUNNING/), expect.stringMatching(/CUT OFF, type it again/)]);
      });
    });
    test('go-back takes nothing away while a program of the new system still runs', async () => {
      const c = context({ 'doors status --programs=0': [1, '1 heard of'] }, { step: 'go-back' });
      expect([await step('go-back').run(c), [...new Set(c.called)]]).toEqual([1, ['doors status --programs=0']]);
    });
    test('files: a report begun before the old side was closed does not count', async () => {
      const f = after(THERE.slice(0, THERE.indexOf('files')));
      const at = async (startedAt) => step('files').run(context({}, { facts: f, env: { STORAGE_MODE: 'both' }, words: { 'file-report': 'x/report-1.json' }, readReport: async () => ({ clean: true, from: 'supabase', to: 's3', startedAt }) }));
      const closed = f.rows.find((x) => x.step === 'close-old').began_at.getTime();
      expect([await at(new Date(closed - 1000)), await at(new Date(closed + 1000))]).toEqual([1, 0]);
    });
    test('gate 9 signs in as the feed will: a refused login, or one that may not stream, is red', async () => {
      const slots = require('../scripts/database-copy/backSlot');
      const { Say } = require('../scripts/database-copy/sides');
      const gate = async (asBack) => {
        const x = jest.spyOn(slots, 'asBack').mockImplementation(asBack); spies.push(x);
        const c = context({ 'back status': [1, 'NO FEED. Neither side has anything of it.'], 'doors status --programs=0': [0, '{}'] }, { words: { 'old-api': 'http://x' }, fetch: answers });
        await step('gates').run(c);
        return c.lines.find((l) => /: 9\. /.test(l));
      };
      expect(await gate(async () => { throw new Say('the login koott_back could not sign in'); })).toMatch(/^RED: 9/);
      expect(await gate(async () => ({ rows: [{ streams: false }] }))).toMatch(/^RED: 9/);
      expect(await gate(async () => { throw new Error('away'); })).toMatch(/^RED, it could not be looked at: 9/);
      expect(await gate(async () => ({ rows: [{ streams: true }] }))).toMatch(/^green: 9/);
    });
    test('gate 3: clean since the copy started, on however few days; a red one of 2 or 3 stops the night', async () => {
      spy(require('../scripts/database-copy/backSlot'), 'asBack', { rows: [{ streams: true }] });
      spy(require('../scripts/production-upgrade/check'), 'run', 0);
      const { sinceStart, forTheSwitch } = require('../scripts/database-copy/history');
      const said = (runs, today) => forTheSwitch(sinceStart(runs.map(([day, answer]) => ({ day, answer })), '2026-12-30', today), 'x');
      const gates = async (history, more = {}) => {
        const c = context({ 'copy history': [0, history], 'back status': [1, 'NO FEED. x'], 'doors status --programs=0': [0, '{}'], ...more }, { words: { 'old-api': 'http://x' }, env: { STORAGE_MODE: 'both', FRESH_DATABASE_URL: 'x' }, fetch: answers });
        return [await step('gates').run(c), c.lines.find((l) => /: 3\. /.test(l)).split(':')[0], c.said.cleanDays, c.lines.at(-1)];
      };
      expect(await gates(said([['2026-12-31', 'match'], ['2027-01-01', 'match']], '2027-01-01'))).toEqual([0, 'green', 2, expect.stringMatching(/green/)]);
      expect((await gates(said([['2026-12-31', 'match'], ['2027-01-01', 'differ']], '2027-01-01'))).slice(0, 3)).toEqual([1, 'RED', undefined]);
      const unknown = context({ 'copy history': [0, `The day on which the copy started is not known here.\n${said([['2026-12-31', 'match'], ['2027-01-01', 'match']], '2027-01-01')}`] });
      await step('gates').run(Object.assign(unknown, { words: { 'old-api': 'http://x' }, fetch: answers }));
      expect(unknown.lines.join()).toMatch(/NOT KNOWN: counted from the first/);
      expect((await gates('Clean days in a row until now: 9.')).slice(0, 2)).toEqual([1, 'RED']);
      // the fresh one of the night: gate 2
      expect((await gates(said([['2026-12-31', 'match']], '2027-01-01'), { 'copy compare': [1, 'differ'] }))[0]).toBe(1);
      expect(wordsOf(step('gates'), ['--old-api=https://x', '--clean-days=0']).wrong).toBeTruthy();
    });
    test('gate 8 is red when a job worked behind the shut door', async () => {
      const c = context({ 'doors status --programs=0': [0, '{"firstJobAt":"2027","firstJob":"x"}'] }, { words: { 'old-api': 'http://x' }, fetch: answers });
      await step('gates').run(c);
      expect(c.lines.join('\n')).toMatch(/The job x worked although its door is shut.*\nRED: 8\./);
    });
    test('prepare forgets a job of an earlier day, never after the tables were given away, and changes no stage of the night', async () => {
      const f = after(['prepare']);
      f.doors = { ...f.doors, first_job_at: T(1), first_job: 'x' };
      f.stage = { stage: 'paused' };
      const c = context({}, { facts: f });
      expect(await step('prepare').run(c)).toBe(0);
      expect(c.fresh.query.mock.calls.map(([sql]) => sql)).toEqual([expect.stringMatching(/first_job_at = null/)]);
      const d = context({}, { facts: { ...f, opening: { at: T(0) } } });
      expect([await step('prepare').run(d), d.called, d.fresh.query.mock.calls]).toEqual([1, [], []]);
    });
    describe('the login of the sender', () => {
      const mine = require('../scripts/database-copy/senderLogin');
      const ends = { 'back end': [1, 'One thing is left'] };
      beforeEach(() => {
        spy(mine, 'wrongWith', []); spy(mine, 'holds', null);
        spy(require('../scripts/database-copy/sides'), 'connect', {});
        spy(require('../scripts/database-copy/sides'), 'leave');
        spy(require('../scripts/database-copy/backSend'), 'ready');
        spy(require('../scripts/database-copy/notes'), 'noted', { returned: {} });
      });
      const env = { SENDER_LOGIN_URL: 'postgresql://made-up' };
      const f = after([...RETURN, 'back-close']);
      const end = async (answers, slot, words = {}) => { spy(require('../scripts/database-copy/backSlot'), 'readNew', { slot, publication: 0 }); const c = context(answers, { facts: f, env, words: { 'old-api': 'http://x', ...words }, fetch: silent, step: 'back-end' }); return [await step('back-end').run(c), c.lines.join('\n')]; };
      test('is asked before the feed begins: without it, with too much, or not set, nothing is started', async () => {
        for (const name of ['feed', 'again-feed']) {
          mine.wrongWith.mockResolvedValueOnce(['there is no login koott_sender']);
          const c = context({}, { env });
          expect([await step(name).run(c), c.called, c.lines.join()]).toEqual([1, [], expect.stringMatching(/there is no login.*senderLogin\.js/)]);
          const d = context({}, { isHosted: true });
          expect([await step(name).run(d), d.called]).toEqual([1, []]);
          const e = context({}, { env });
          expect([await step(name).run(e), e.called]).toEqual([0, expect.arrayContaining(['back start'])]);
          expect(await step(name).run(context({}))).toBe(0); // on this Mac Postgres carries the changes
        }
      });
      test('is looked up after the end: gone or shut out is good, still open is not', async () => {
        expect(await end({}, null)).toEqual([0, expect.stringMatching(/is gone from the old side/)]);
        mine.holds.mockResolvedValue({ login: false });
        expect(await end(ends, null)).toEqual([0, expect.stringMatching(/can no longer sign in/)]); // back.js end said 1, and only that is left
        mine.holds.mockResolvedValue({ login: true });
        expect(await end(ends, null)).toEqual([1, expect.stringMatching(/MAY STILL SIGN IN.*--away --also-open/)]);
        expect((await end(ends, null, { 'sender-login-seen-by': 'AB' }))[0]).toBe(0);
      });
      test('signed in while a way back runs it does not count as an open old side: that is asked with the new side', () => {
        const { readFileSync } = require('fs');
        for (const f of ['nightState', 'nightSteps']) {
          const calls = readFileSync(require.resolve(`../scripts/switch/${f}`), 'utf8').match(/takesWrites\([^)]*\)/g);
          expect(calls.length && calls.every((x) => /fresh\)$/.test(x))).toBe(true);
        }
      });
      test('a refused end stays refused, also where no feed was ever marked', async () => {
        spy(sides, 'notSame', lost);
        spy(require('../scripts/database-copy/notes'), 'noted', {});
        const refused = { 'back end': [1, 'no way back was marked here, and 2 row(s) are not the same'] };
        expect(await end(refused, null)).toEqual([1, expect.stringMatching(/--leave-the-feed=AB/)]);
        spy(require('../scripts/database-copy/notes'), 'noted', { returned: {} });
        expect((await end(refused, { active: true }))[0]).toBe(1);
      });
      test('go-back asks for it again when it is typed again after the feed was ended', async () => {
        mine.holds.mockResolvedValue({ login: true });
        const g = after(THERE.slice(0, THERE.indexOf('counts')), { feed: null });
        g.notes = {};
        g.rows.push({ id: 80, step: 'go-back', began_at: T(60), ended_at: T(61), code: 1, said: { carried: true, ending: 'whole' } });
        const c = context(doors, { facts: g, env, step: 'go-back' });
        expect([await step('go-back').run(c), c.lines.join('\n')]).toEqual([1, expect.stringMatching(/MAY STILL SIGN IN/)]);
        expect(c.called.filter((x) => /rules|resume/.test(x))).toEqual([]);
      });
    });
    test('hosted: the sender is a service, and no line tells anybody to start one', () => {
      const c = { isHosted: true, production: true, target: '', facts: {} };
      const lines = ['gates', 'feed', 'again-feed'].map((n) => step(n).hand(c).join('\n'));
      lines.forEach((l) => expect(l).toMatch(/returnFeed true and the value SenderImage/));
      expect(lines.join('\n')).not.toMatch(/sender\.js/);
    });
  });
});

test('nothing is asked of a database before the word and the settings are right', async () => {
  const lines = [];
  const Client = jest.fn();
  expect(await run({ argv: ['nothing'], env: {}, out: (l) => lines.push(l), Client })).toBe(1);
  expect(await run({ argv: ['tables', '--yes=x'], env: {}, out: (l) => lines.push(l), Client })).toBe(1);
  expect(await run({ argv: [], env: {}, out: (l) => lines.push(l), Client })).toBe(2);
  expect(Client).not.toHaveBeenCalled();
});
