/** Story 7.3: the count of old calendar entries reads only, here and at Google, and prints counts. */
const { run } = require('../scripts/count-old-calendar-entries');

const said = [];
const asked = [];
const google = [];
const rowsFor = (sql, some) => {
  if (/to_regclass/.test(sql)) return [{ yes: true }];
  if (/psychologists/.test(sql)) return [{ c: { access_token: 'one' } }, { c: JSON.stringify({ access_token: 'two' }) }];
  if (/google_oauth_tokens t/.test(sql)) return some.company === false ? [] : [{ c: { access_token: 'company' } }];
  if (/^select google_calendar_event_id/.test(sql)) return [
    { ids: 'right', at: '2027-01-12 16:00', over: false }, { ids: 'left, old', at: '2027-01-13 16:00', over: false }, { ids: 'gone', at: '2027-01-12 10:00', over: true },
  ];
  return [];
};
const e = (id, dateTime, summary = 'Koott - SECRET with NAME', more) => ({ id, summary, status: 'confirmed', start: { dateTime }, ...more });
const CALENDARS = {
  one: [[e('right', '2027-01-12T16:00:00+05:30'), e('own', '2027-01-12T10:00:00Z', 'Dentist')], [e('old', '2027-01-12T16:00:00+05:30'), e('nobody', '2027-01-12T10:30:00Z')]],
  two: [[e('gone', '2027-01-12T10:00:00+05:30'), e('nobody', '2027-01-12T10:30:00Z'), e('day', undefined), e('taken back', '2027-01-12T10:30:00Z', undefined, { status: 'cancelled' })]],
  company: [[]],
};
const go = (some = {}) => {
  [said, asked, google].forEach((l) => { l.length = 0; });
  return run({
    argv: some.argv || [], env: { KOOTT_ENV: some.production ? 'production' : 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' }, out: (l) => said.push(l),
    Client: class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); return { rows: rowsFor(sql, some) }; } },
    google: {
      auth: { OAuth2: class { constructor(o) { this.limit = o.transporterOptions.timeout; } setCredentials(c) { this.c = c; } } },
      calendar: ({ auth }) => ({ events: { list: async (p) => {
        google.push([auth.c.access_token, auth.limit]);
        if (some.fails === auth.c.access_token) throw new Error('SECRET');
        const pages = CALENDARS[auth.c.access_token]; const n = Number(p.pageToken || 0);
        return { data: { items: pages[n], nextPageToken: pages[n + 1] ? String(n + 1) : undefined } };
      } } }),
    },
  });
};

test('it counts each entry once, all pages, and reads only', async () => {
  expect(await go()).toBe(0);
  expect(said.slice(1)).toEqual([
    '3 of 3 calendars read; 4 entries of koott-b are ahead.', '1 of them belong to no session.',
    '1 belong to a session that was cancelled.', '1 belong to a session that is at another time now.',
  ]);
  expect(asked[0]).toBe('begin transaction read only');
  expect(asked.at(-1)).toBe('rollback');
  expect(asked.slice(1, -1).filter((q) => !/^select/.test(q) || /\b(insert|update|delete)\b/i.test(q))).toEqual([]);
  google.forEach(([, limit]) => expect(limit).toBeLessThanOrEqual(30e3));
});

test('a calendar that cannot be read is said, and the exit code is 1', async () => {
  expect(await go({ fails: 'two' })).toBe(1);
  expect(said.join('\n')).toMatch(/2 of 3 calendars read[^]*1 calendars could not be read, so there may be more/);
  expect(said.join('\n')).not.toMatch(/SECRET|NAME/);
  expect(await go({ company: false })).toBe(1);
  expect(said.at(-1)).toMatch(/company's own calendar was not looked at/);
});

test('production is refused without --allow-production', async () => {
  expect(await go({ production: true })).toBe(1);
  expect([asked, google]).toEqual([[], []]);
});
