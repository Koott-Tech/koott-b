/**
 * Production's structure becomes the new one (story 2.4, criterion 4): each difference has one
 * answer that is true, or the check fails. What a real Postgres must show is in
 * deploy/local-aws/proveUpgrade.js.
 */
const { check } = require('../scripts/production-upgrade/check');
const { loadProduction, withAssumedDefaults } = require('../scripts/production-upgrade/structure');
const { GROUPS, NOT_COPIED, SAME_VALUE } = require('../scripts/production-upgrade/answers');

const table = (name, columns) => ({ name, rls: true, columns });
const structure = (tables, more = {}) => ({
  sort_order: { provider: 'icu', locale: 'en-US', encoding: 'UTF8' },
  tables, constraints: [], indexes: [], defaults: [], policies: [], triggers: [], functions: [], definitions: did(), ...more,
});
const UNIQUE = 'CREATE UNIQUE INDEX one_per_slot ON public.sessions USING btree (slot)';
const old = () => structure([table('sessions', ['id uuid not null', 'price numeric', 'slot text', 'old_note text'])]);
const fresh = () => structure([table('sessions', ['id uuid not null', 'price numeric', 'slot time', 'new_note text'])], { indexes: [UNIQUE] });
const upgraded = () => structure([table('sessions', ['id uuid not null', 'price numeric', 'slot time', 'old_note text', 'new_note text'])]);
const groups = () => [
  { answer: 'converted', here: 'new', why: 'a time', differences: ['type sessions.slot: text -> time'] },
  { answer: 'kept but not used', here: 'production', why: 'only production has it', differences: ['column sessions.old_note: text -> none'] },
  { answer: 'rule left off until the switch', here: 'off', why: 'rows break it', differences: ['unique sessions (slot): none -> yes'] },
];
/** What each thing does, as structure.js reads it; the same on both unless a test changes it. */
const did = () => ({
  'rights table sessions': 'owner=SELECT service_role=SELECT', 'kept table sessions': 'table, logged, row security on',
  'policy sessions: service_role_all': 'PERMISSIVE ALL {service_role} using true check true',
});
const run = (change = {}) => check({ production: old(), upgraded: upgraded(), fresh: fresh(), groups: groups(), onlyWhenUpgraded: {}, ...change }).problems;
const withColumn = (s, column) => { s.tables[0].columns.push(column); return s; };

describe('the list of differences', () => {
  it('passes when each has its answer and the database is as answered; a rule left off is named', () => {
    const result = check({ production: old(), upgraded: upgraded(), fresh: fresh(), groups: groups(), onlyWhenUpgraded: {} });
    expect(result.problems).toEqual([]);
    expect(result.rulesOff).toEqual(['unique sessions (slot)']);
  });

  it('fails on a difference without an answer, and on an answer without a difference', () => {
    expect(run({ groups: groups().slice(1) })).toContain('no answer: type sessions.slot: text -> time');
    expect(run({ production: structure([table('sessions', ['id uuid not null', 'price numeric', 'slot text'])]) }))
      .toContain('an answer matches no difference: column sessions.old_note: text -> none');
  });

  it('a later file with one more column, one more table and one other type: names all three', () => {
    const later = withColumn(old(), 'nickname text');
    later.tables[0].columns[2] = 'slot interval';
    later.tables.push(table('gift_cards', ['id uuid not null']));
    const said = run({ production: later });
    expect(said).toEqual(expect.arrayContaining(['no answer: column sessions.nickname: text -> none', 'no answer: type sessions.slot: interval -> time', 'no answer: table gift_cards: row security on -> none']));
  });

  it('an amount must have production\'s type on both sides, whatever the answers say', () => {
    const narrow = (s) => { s.tables[0].columns[1] = 'price numeric(10,2)'; return s; };
    expect(run({ upgraded: narrow(upgraded()) })).toContain('amount: sessions.price is numeric in production and numeric(10,2) in this database');
    const answered = [...groups(), { answer: 'accepted as it arrives', here: 'new', why: 'no', differences: ['type sessions.price: numeric -> numeric(10,2)'] }];
    expect(run({ fresh: narrow(fresh()), upgraded: narrow(upgraded()), groups: answered }).filter((l) => l.startsWith('amount: '))).toHaveLength(2);
  });

  it('the sort order must be production\'s', () => {
    const other = { ...upgraded(), sort_order: { provider: 'icu', locale: 'sv-SE', encoding: 'UTF8' } };
    expect(run({ upgraded: other })).toContain('sort order: production has icu en-US UTF8, this database icu sv-SE UTF8');
  });

  it('a rule that is off without an answer, and a required setting production\'s rows would break, are named', () => {
    const checked = (s) => ({ ...s, constraints: ['sessions: sessions_price_check CHECK ((price >= 0))'] });
    expect(run({ production: checked(old()), fresh: checked(fresh()) }).join('\n')).toMatch(/not as answered: check sessions \(\(price >= 0\)\) should be yes here, and is none/);
    const strict = upgraded(); strict.tables[0].columns[1] = 'price numeric not null';
    expect(run({ upgraded: strict })).toContain('not as answered: required sessions.price should be no here, and is yes');
  });

  it('what only a later migration has needs no answer, unless a copied row would meet it', () => {
    const more = (column) => ({ fresh: withColumn(fresh(), column), upgraded: withColumn(upgraded(), column) });
    expect(run(more('later text'))).toEqual([]);
    expect(run(more('later text not null'))).not.toEqual([]);
  });

  it('sees when something only an upgraded database has is missing, everywhere', () => {
    const only = { 'trigger sessions: keeps_text': { here: 'yes', why: 'a test' } };
    expect(run({ onlyWhenUpgraded: only })).toEqual(['not as answered: trigger sessions: keeps_text should be yes here, and is none']);
  });

  it('what a thing does must be as the migrations make it, whatever its name', () => {
    const wrong = (change) => run({ upgraded: { ...upgraded(), definitions: { ...did(), ...change } } });
    expect(wrong({})).toEqual([]);
    expect(wrong({ 'rights table sessions': 'owner=SELECT anon=SELECT service_role=SELECT' })).toEqual([expect.stringMatching(/rights table sessions should be owner=SELECT service_role=SELECT, and is owner=SELECT anon/)]);
    expect(wrong({ 'rewrite rule sessions: silent': 'CREATE RULE silent …' })).toEqual([expect.stringMatching(/rewrite rule sessions: silent should be none/)]);
  });

  it('a table only production has must have the usual rights and policy', () => {
    const more = (s) => { s.tables.push(table('income', ['id uuid not null'])); return s; };
    const answered = [...groups(), { answer: 'kept but not used', here: 'production', why: 'a test', differences: ['table income: row security on -> none'] }];
    const usual = Object.fromEntries(Object.entries(did()).map(([k, v]) => [k.replace('sessions', 'income'), v]));
    const look = (definitions) => run({ production: more(old()), groups: answered, upgraded: { ...more(upgraded()), definitions } });
    expect(look({ ...did(), ...usual })).toEqual([]);
    const { 'policy income: service_role_all': lost, ...rest } = usual;
    expect(look({ ...did(), ...rest })).toEqual([`not as the migrations make it: policy income: service_role_all should be ${lost}, and is none`]);
  });

  it('"not copied" is for whole tables only, and nothing is answered twice', () => {
    const [first, ...rest] = groups();
    expect(run({ groups: [{ ...first, answer: 'not copied' }, ...rest] })).toContain('"not copied" is for a whole table only: type sessions.slot: text -> time');
    expect(run({ groups: [...groups(), groups()[1]] })).toContain('answered twice: column sessions.old_note: text -> none');
  });
});

describe('the command says what it did not look at', () => {
  const { run: command } = require('../scripts/production-upgrade/check');
  const db = (s) => class {
    async connect() {} async end() {} on() {}
    async query(sql) {
      if (/as structure/.test(sql)) return { rows: [{ structure: s }] };
      if (/pg_get_triggerdef/.test(sql)) return { rows: [] };
      return { rows: [{ path: 'public' }] };
    }
  };
  it('in its last line, when there is no database made by the migrations alone', async () => {
    const lines = [];
    await command({ argv: [], env: { DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' }, Client: db(upgraded()), out: (l) => lines.push(l), production: old() });
    expect(lines.at(-1)).toMatch(/NOT CHECKED without FRESH_DATABASE_URL: rights, .*function bodies/);
  });
});

describe('rebuild and upgrade look what the database says it is', () => {
  const go = async (command, said, KOOTT_ENV) => {
    const sent = []; const lines = [];
    const Client = class { async connect() {} async end() {} on() {} async query(sql) { sent.push(sql); if (/shobj_description/.test(sql)) return { rows: [{ said: said && `koott environment: ${said}` }] }; if (/begin|set |set_config|advisory|rollback|commit/.test(sql)) return { rows: [] }; throw new Error('went on'); } };
    const code = await require(`../scripts/production-upgrade/${command}`).run({ argv: ['--allow-production'], env: { KOOTT_ENV, NODE_ENV: 'development', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' }, Client, out: (l) => lines.push(l) });
    return `${code} ${lines.at(-1)} ${sent.some((s) => /create |alter |drop /.test(s))}`;
  };
  describe.each(['rebuild', 'upgrade'])('%s', (command) => {
    it.each([['staging', 'production', /^1 Refusing: this database says that it is staging, and KOOTT_ENV is production/], ['production', 'local', /^1 Refusing: this database says that it is production, and KOOTT_ENV is local/],
      ['production', undefined, /^1 Refusing: .*KOOTT_ENV is not set/], [null, 'production', /^1 Refusing: this database does not say that it is production/], [null, 'staging', /^1 Refusing: /]])('%s, asked as %s: refused', async (said, named, why) => {
      expect(await go(command, said, named)).toMatch(why);
      expect(await go(command, said, named)).toMatch(/false$/);
    });
    it.each([['production', 'production'], ['local', 'local'], [null, 'local'], [null, undefined]])('%s, asked as %s: goes on', async (said, named) => { expect(await go(command, said, named)).toMatch(/^1 Failed: went on/); });
  });
});

describe('the times production keeps as text', () => {
  const { WHOLE_TIME, TIME_COLUMNS } = require('../scripts/production-upgrade/times');
  it('all six columns are looked at, and only a whole time of the day passes', () => {
    expect(TIME_COLUMNS).toHaveLength(6);
    const kept = new RegExp(WHOLE_TIME);
    ['00:00', '10:30', '23:59:59'].forEach((t) => expect(t).toMatch(kept));
    ['10:30-11:20', '10:30 IST', '2026-03-04 10:30', '10:30:60', 'now', '10:30:15.5', ' 10:30', '9:30', '24:00', '10:30 PM', ''].forEach((t) => expect(t).not.toMatch(kept));
  });
});

describe('the files', () => {
  const { production } = withAssumedDefaults(loadProduction());
  const names = new Map(production.tables.map((t) => [t.name, t.columns.map((c) => c.split(' ')[0])]));

  it('production.json holds names, types and rules, nothing else', () => {
    expect(production.tables).toHaveLength(41);
    expect(Object.keys(loadProduction()).sort()).toEqual(['constraints', 'defaults', 'functions', 'indexes', 'policies', 'sort_order', 'tables', 'taken_at', 'triggers']);
    expect(JSON.stringify(loadProduction())).not.toMatch(/@|\+91|supabase\.co|postgres(ql)?:\/\//);
  });

  it('every answer has a reason, and what stays behind or is filled in names what production has', () => {
    GROUPS.forEach((g) => expect(g.why.length).toBeGreaterThan(10));
    Object.keys(NOT_COPIED).forEach((t) => expect(names.has(t)).toBe(true));
    SAME_VALUE.forEach(({ from }) => { const [t, c] = from.split('.'); expect(names.get(t)).toContain(c); });
  });
});
