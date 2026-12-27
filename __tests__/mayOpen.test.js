// May the new side take writes? (story 2.3) Every state of both sides, in one table: scripts/database-copy/mayOpen.js.
const { mayOpen, isSilent } = require('../scripts/database-copy/mayOpen');

const HASH = 'a-fingerprint';
const SAID = { word: 'destroyed', by: 'AB', seen: 'the page says deleted' };
const facts = (more) => ({ first: false, returned: null, old: 'here', writes: null, same: null, feed: 'running', word: null, missing: [], there: { rows: [], why: null }, ...more });
const theirs = (why, n = 1) => ({ rows: Array.from({ length: n }, (_, i) => ({ table: 'payments', id: `p${i}`, how: 'only on the old side' })), why });
const back = (more) => facts({ returned: { old_was: HASH }, same: true, ...more });

describe('may the new side open?', () => {
  // what is known | opens? | what is said
  it.each([
    // Never opened: the switch itself
    ['first, all is ready', facts({ first: true }), true, ''],
    ['first, without a way back', facts({ first: true, feed: 'none' }), true, 'NO WAY BACK'],
    ['first, the feed is marked and stands', facts({ first: true, feed: 'waiting' }), false, /does not run/],
    ['first, the old side takes writes', facts({ first: true, writes: 'it takes writes' }), false, /\(1\) it takes writes\. Close it/],
    ['first, something else is missing', facts({ first: true, missing: ['a rule'] }), false, /\(1\) a rule/],
    ['first, the old side is silent, and a person says it is gone', facts({ first: true, old: 'silent', ...SAID, word: 'gone' }), true, /nobody checked/],
    ['first, the same without a name', facts({ first: true, old: 'silent', word: 'gone', seen: 'x' }), false, /person's decision: it needs --by=/],
    ['first, silent, and nobody gave a word', facts({ first: true, old: 'silent' }), false, /could not be reached.*--old-side-gone --by=/],
    ['first, its server answers, and nobody gave a word', facts({ first: true, old: 'answers' }), false, /did not let this command in/],
    ['first, its server answers, and a person says it is gone', facts({ first: true, old: 'answers', word: 'gone' }), false, /server of the old database answered/],
    ['first, "destroyed" is for after a return', facts({ first: true, old: 'silent', ...SAID }), false, /--old-side-gone is the word/],
    // Opened before, closed for a while, nobody went back
    ['reopened', facts({}), true, ''],
    ['reopened, the feed stands: its slot keeps all', facts({ feed: 'waiting' }), true, ''],
    ['reopened, the old side takes writes: said, and the site does not stand still', facts({ writes: 'it takes writes' }), true, /LOOK AT THE OLD SIDE: it takes writes/],
    ['reopened, the old side is silent, "gone"', facts({ old: 'silent', ...SAID, word: 'gone' }), true, /nobody checked/],
    ['reopened, "gone", and nobody says what was seen', facts({ old: 'silent', word: 'gone', by: 'AB' }), false, /person's decision: it needs .*--seen=/],
    ['reopened, silent, and nobody gave a word', facts({ old: 'silent', there: null }), false, /did not let this command look/],
    ['reopened, its server answers', facts({ old: 'answers', there: null }), false, /did not let this command look/],
    // Somebody went back without back.js end, or the notes of the return were dropped: the rows have the last word
    ['reopened, a payment only the old side has', facts({ there: theirs('took') }), false, /payments p0\. So the old system was in use.*back\.js end --going-back.*--looked-at=1 --by=/],
    ['reopened, the same without a feed', facts({ feed: 'none', there: theirs('took') }), false, /payments p0/],
    ['reopened, the same and the old side takes writes', facts({ writes: 'w', there: theirs('took') }), false, /payments p0/],
    ['reopened, the feed is behind, so nobody knows whose the rows are', facts({ feed: 'waiting', there: theirs('behind') }), false, /it is not known whether.*ARRIVED/],
    ['reopened, only rows that were passed over', facts({ there: theirs('passed') }), false, /passed over with back\.js skip.*nobody knows whether the old system changed them since: payments p0.*--looked-at=1/],
    ['reopened, rows were left behind when the way back was given up', facts({ feed: 'none', there: theirs('left') }), false, /not the same when the way back was given up.*payments p0.*--looked-at=1/],
    ['reopened, the old side is another one', facts({ feed: 'none', there: theirs('unknown', 2) }), false, /not what it was.*2 row\(s\)/],
    ['reopened, it is another one, and no row is different', facts({ feed: 'none', there: { ...theirs('unknown', 0), blind: true } }), false, /not what it was.*A row it deleted or a password it changed is not in this list; look for those too\. Nothing.*--looked-at=0 --by=/],
    ['reopened, a deletion cannot be seen, and a person looked at the others', facts({ feed: 'none', there: { ...theirs('took'), blind: true }, lookedAt: 1 }), true, /payments p0,A row it deleted or a password it changed is not in this list; look for those too\.$/],
    ['reopened, nothing noted and no row is different: it opens and says so', facts({ feed: 'none', there: { rows: [], why: null, blind: true } }), true, /^A row the old system deleted or a password it changed cannot be seen here/],
    ['reopened, the same, and a person looked', facts({ feed: 'none', there: theirs('unknown', 0), lookedAt: 0 }), true, /because a person looked there/],
    ['reopened, nobody could look when the way back was given up', facts({ feed: 'none', there: theirs('unseen', 0) }), false, /could not be reached or took writes.*--looked-at=0/],
    ['reopened, not the same, and nobody noted what it was', facts({ feed: 'none', notes: false, there: theirs('untold') }), false, /nobody noted whether that was done here or there: payments p0/],
    ['reopened, more than a hundred: every one is named', facts({ feed: 'none', there: theirs('untold', 101) }), false, /payments p100\. Nothing/],
    ['reopened, a person looked at all of them', facts({ there: theirs('took', 2), lookedAt: 2 }), true, /Enter now what is missing here: payments p0, payments p1/],
    ['reopened, a person looked at fewer', facts({ there: theirs('took', 2), lookedAt: 1 }), false, /--looked-at=2/],
    ['reopened, nobody looked at the rows', facts({ there: null }), false, /nobody looked/],
    ['reopened, notes dropped, both sides fit', facts({ feed: 'none', notes: false }), true, ''],
    ['reopened, notes dropped, silent, "gone" is not enough', facts({ feed: 'none', notes: false, old: 'silent', there: null, word: 'gone' }), false, /notes here were dropped/],
    ['reopened, notes dropped, silent, destroyed', facts({ feed: 'none', notes: false, old: 'silent', there: null, ...SAID }), true, /nobody checked/],
    ['reopened, "destroyed" while the notes say that nobody went back', facts({ old: 'silent', there: null, ...SAID }), false, /--old-side-gone is the word/],
    ['returned, the rows of the old system are named', back({ feed: 'none', same: false, there: theirs('took') }), false, /is not here: payments p0/],
    ['returned, "looked at" is no word for it', back({ feed: 'none', same: false, there: theirs('took'), lookedAt: 1 }), false, /took writes since/],
    ['reopened, a rule is off', facts({ missing: ['a rule'] }), false, /a rule/],
    // After a return, no second mark
    ['returned, untouched and closed', back({ feed: 'none' }), true, 'NO WAY BACK'],
    ['returned, the old side takes writes, nothing came yet', back({ feed: 'none', writes: 'it takes writes' }), false, /not opened: it takes writes.*Close it/],
    ['returned, the old side changed', back({ feed: 'none', same: false }), false, /took writes since\. So the old system is the one in use/],
    ['returned, changed and closed again', back({ feed: 'none', same: false, writes: null }), false, /took writes since/],
    ['returned, nobody looked then', back({ feed: 'none', returned: {}, same: null }), false, /nobody looked/],
    ['returned, it was open already then', back({ feed: 'none', returned: { old_was: 'open' }, same: false }), false, /took writes already when the way back ended/],
    ['returned, rows of nobody knows whom were left', back({ feed: 'none', returned: { old_was: 'unsure' }, same: false }), false, /nobody knows which system did that/],
    ['returned, the old side is silent', back({ feed: 'none', old: 'silent', same: null }), false, /could not be reached/],
    ['returned, silent, "gone" is not enough', back({ feed: 'none', old: 'silent', same: null, word: 'gone' }), false, /could not be reached/],
    ['returned, its server answers', back({ feed: 'none', old: 'answers', same: null }), false, /did not let this command in/],
    ['returned, silent, destroyed, with name and what was seen', back({ feed: 'none', old: 'silent', same: null, ...SAID }), true, 'NO WAY BACK'],
    ['returned, destroyed, nobody says what was seen', back({ feed: 'none', old: 'silent', same: null, ...SAID, seen: '' }), false, /--seen=/],
    ['returned, destroyed, no name', back({ feed: 'none', old: 'silent', same: null, ...SAID, by: undefined }), false, /--by=/],
    ['returned, "destroyed", and its server answers', back({ feed: 'none', old: 'answers', same: null, ...SAID }), false, /so it is there/],
    ['returned, "destroyed", and it is here', back({ feed: 'none', ...SAID }), false, /so it is not destroyed/],
    ['returned, untouched, a rule is off', back({ feed: 'none', missing: ['a rule'] }), false, /a rule/],
    // After a return, with a second mark
    ['second way back, untouched, closed, runs', back({}), true, ''],
    ['second way back, a booking since the mark', back({ same: false }), false, /took writes since.*Only if the content load ran here/],
    ['second way back, the old side takes writes', back({ writes: 'it takes writes' }), false, /it takes writes/],
    ['second way back, it does not run', back({ feed: 'waiting' }), false, /does not run/],
    ['second way back, the old side is silent', back({ old: 'silent', same: null }), false, /could not be reached/],
    ['second way back, the old side was destroyed', back({ old: 'silent', same: null, feed: 'waiting', ...SAID }), true, /nobody checked/],
  ])('%s', (what, known, opens, said) => {
    const { refuse, says, noWayBack } = mayOpen(known);
    expect(refuse === null).toBe(opens);
    if (!opens) expect(refuse).toMatch(said);
    else {
      expect(noWayBack).toBe(said === 'NO WAY BACK');
      if (said instanceof RegExp) expect(says.join()).toMatch(said);
      else if (!said) expect(says).toEqual([]);
    }
  });

  it('of all states together, after a return none opens but the untouched and closed one, and the destroyed one', () => {
    let all = [{}];
    const each = { first: [true, false], returned: [null, {}, { old_was: 'open' }, { old_was: 'unsure' }, { old_was: HASH }], old: ['here', 'silent', 'answers'], writes: [null, 'w'], same: [true, false, null], feed: ['none', 'waiting', 'running'], word: [null, 'gone', 'destroyed'], by: [undefined, 'AB'], seen: [undefined, 'x'], there: [null, { rows: [], why: null }, theirs('took'), theirs('unknown', 0)], lookedAt: [null, 0, 1], notes: [true, false] };
    for (const [k, values] of Object.entries(each)) all = all.flatMap((s) => values.map((v) => ({ ...s, [k]: v })));
    expect(all).toHaveLength(2 * 5 * 3 * 2 * 3 * 3 * 3 * 2 * 2 * 4 * 3 * 2);
    const wrong = all.filter((s) => s.returned && mayOpen(s).refuse === null)
      .filter((s) => !(s.old === 'here' && s.writes === null && s.same === true && s.returned.old_was === HASH && s.feed !== 'waiting') && !(s.old === 'silent' && s.word === 'destroyed' && s.by && s.seen));
    expect(wrong).toEqual([]);
    // Open before, no return noted: not with a row of the old system nobody looked at, and never when nobody could look, but for a person's word.
    const again = all.filter((s) => !s.first && !s.returned && mayOpen(s).refuse === null);
    expect(again.filter((s) => s.old === 'here' && !(s.there && (!s.there.why || s.lookedAt === s.there.rows.length)))).toEqual([]);
    expect(again.filter((s) => s.old !== 'here' && !(s.old === 'silent' && s.by && s.seen && s.word === (s.notes ? 'gone' : 'destroyed')))).toEqual([]);
    expect(all.filter((s) => s.old === 'silent' && !(s.word && s.by && s.seen) && mayOpen(s).refuse === null)).toEqual([]);
    expect(all.filter((s) => s.first && s.old === 'here' && s.writes && mayOpen(s).refuse === null)).toEqual([]);
    expect(all.filter((s) => s.old === 'answers' && s.word && mayOpen(s).refuse === null)).toEqual([]);
  });
});

describe('did no database answer?', () => {
  it.each([[{ code: 'ECONNREFUSED' }, true], [{ code: 'ENOTFOUND' }, true], [{ message: 'timeout expired' }, true], [{ code: '28P01' }, false], [{ code: 'XX000' }, false], [{ code: 'ECONNRESET' }, false], [{ message: 'The server does not support SSL connections' }, false], [undefined, false],
    // Supabase's pooler, for a project that is deleted. As we remember its words: not tried against a real one.
    [{ code: 'XX000', message: 'Tenant or user not found' }, true], [{ code: 'XX000', message: '(ENOTFOUND) tenant/user postgres.made-up not found' }, true], [{ code: 'XX000', message: 'tenant/user postgres.made-up not found' }, true],
    [{ code: '28P01', message: 'Tenant or user not found' }, false], [{ message: 'Tenant or user not found' }, false], [{ code: 'XX000', message: 'user not found' }, false], [{ code: 'XX000', message: 'Tenant or user not found in cache, try again' }, false], [{ code: 'XX000', message: 'Max client connections reached' }, false],
  ])('%j: %s', (err, silent) => { expect(isSilent(err)).toBe(silent); });
});
