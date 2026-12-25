#!/usr/bin/env node
/**
 * How many calendar entries koott-b made are still ahead and belong to nothing (story 7.3)? The old
 * site left the old entry in the therapist's calendar when a client moved a session. While it is
 * there, that hour is not offered to clients.
 *
 *   DATABASE_URL=… node scripts/count-old-calendar-entries.js     read only, here and at Google: counts, no names
 *   --allow-production   needed for production
 *
 * It needs koott-b's own Google settings (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET), and looks in the
 * calendar of each therapist who connected one, and of the company's account. A calendar that cannot
 * be read is counted, and the count is then too low.
 *
 * Exit 0; 1 when it could not be counted, or not everywhere.
 */
const { runCommand, start } = require('./production-upgrade/command');

/** koott-b's titles: "Koott - <client> with <therapist>" and "Free Assessment - <client>". */
const OWN_TITLE = /^(Koott - .+ with .+|Free Assessment - .+)$/;
const LIMIT_MS = 25 * 1000;

const SESSIONS = `select google_calendar_event_id as ids, to_char(scheduled_date, 'YYYY-MM-DD') || ' ' || left(scheduled_time::text, 5) as at,
    coalesce(status, '') in ('cancelled', 'canceled', 'refunded') as over from`;

/** Every entry ahead of now, page by page. A login that is renewed is not saved: nothing is written. */
async function entriesOf(google, auth) {
  const calendar = google.calendar({ version: 'v3', auth });
  const items = [];
  for (let pageToken; ;) {
    const { data } = await calendar.events.list({
      calendarId: 'primary', timeMin: new Date().toISOString(), singleEvents: true, maxResults: 2500, pageToken,
      fields: 'nextPageToken,items(id,status,summary,start)',
    });
    items.push(...(data.items || []));
    if (!data.nextPageToken) return items;
    pageToken = data.nextPageToken;
  }
}

/** Google's time, as India's date and time: how sessions keep theirs. */
const inIndia = (dateTime) => (/(Z|[+-]\d\d:?\d\d)$/.test(dateTime)
  ? new Date(Date.parse(dateTime) + 330 * 60000).toISOString() : dateTime).slice(0, 16).replace('T', ' ');

const run = ({ google = require('googleapis').google, ...options }) => runCommand({ ...options, name: 'count-old-calendar-entries' }, async (client) => {
  const { out, env } = options;
  await client.query('begin transaction read only');
  const { rows: logins } = await client.query(`select google_calendar_credentials as c from public.psychologists where google_calendar_credentials is not null`);
  const { rows: [{ yes }] } = await client.query("select to_regclass('public.google_oauth_tokens') is not null as yes");
  const { rows: company } = yes ? await client.query("select to_jsonb(t) as c from public.google_oauth_tokens t where account = 'meet'") : { rows: [] };
  if (!company.length && env.GOOGLE_REFRESH_TOKEN) company.push({ c: { refresh_token: env.GOOGLE_REFRESH_TOKEN } });
  const { rows: sessions } = await client.query(`${SESSIONS} public.sessions where google_calendar_event_id is not null
    union all ${SESSIONS} public.assessment_sessions where google_calendar_event_id is not null`);
  await client.query('rollback');

  const known = new Map();
  sessions.forEach((s) => String(s.ids).split(',').map((id) => id.trim()).filter(Boolean).forEach((id) => known.set(id, s)));

  const seen = new Map(); // an entry with guests stands in several calendars: counted once
  let unread = 0;
  for (const { c } of [...logins, ...company]) {
    const login = typeof c === 'string' ? JSON.parse(c) : c;
    if (login?.access_token || login?.refresh_token) {
      try {
        const auth = new google.auth.OAuth2({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, transporterOptions: { timeout: LIMIT_MS } });
        auth.setCredentials({ access_token: login.access_token, refresh_token: login.refresh_token, expiry_date: Number(new Date(login.expiry_date || 0)) });
        (await entriesOf(google, auth)).forEach((e) => {
          if (e.status !== 'cancelled' && e.start?.dateTime && (OWN_TITLE.test(e.summary || '') || known.has(e.id))) seen.set(e.id, e);
        });
      } catch { unread += 1; }
    } else unread += 1;
  }

  const count = { none: 0, over: 0, moved: 0 };
  seen.forEach((e, id) => {
    const session = known.get(id);
    if (!session) count.none += 1;
    else if (session.over) count.over += 1;
    else if (session.at !== inIndia(e.start.dateTime)) count.moved += 1;
  });
  out(`${logins.length + company.length - unread} of ${logins.length + company.length} calendars read; ${seen.size} entries of koott-b are ahead.`);
  out(`${count.none} of them belong to no session.`);
  out(`${count.over} belong to a session that was cancelled.`);
  out(`${count.moved} belong to a session that is at another time now.`);
  if (unread) out(`${unread} calendars could not be read, so there may be more.`);
  if (!company.length) out("The company's own calendar was not looked at: its login is not in the database.");
  return unread || !company.length ? 1 : 0;
});

module.exports = { run };

if (require.main === module) start(run);
