/**
 * Story 13.4b, requirement 10 (port of koott-backend 05d5301; epic Decision 2026-12-10):
 * calendar invites are right on a UTC server. A session at 21:00 IST is the instant 15:30 UTC;
 * the .ics file, the Google Calendar link and the Outlook link all carry it written as UTC
 * (…Z), so each calendar shows the viewer's own time, and the output is the same under
 * TZ=UTC and TZ=Asia/Kolkata apart from the UID and the creation stamp.
 *
 * Each TZ runs in its own process (support/invitesUnderTz.cjs). Mock data only.
 */
const path = require('path');
const { spawnSync } = require('child_process');

const SESSION = {
  sessionId: 'sess-0001',
  clientName: 'Asha Client',
  psychologistName: 'Ravi Therapist',
  sessionDate: '2026-12-15',
  sessionTime: '21:00:00',
  meetLink: 'https://meet.google.com/abc-defg-hij',
  clientEmail: 'client@example.invalid',
  psychologistEmail: 'therapist@example.invalid',
  duration: 50,
};

function build(tz) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'support', 'invitesUnderTz.cjs'), JSON.stringify(SESSION)], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, TZ: tz },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`invitesUnderTz failed under TZ=${tz}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

const stable = (ics) => ics.split('\r\n').filter((l) => !/^(UID|DTSTAMP):/.test(l)).join('\r\n');

describe.each(['UTC', 'Asia/Kolkata'])('built with TZ=%s', (tz) => {
  const out = build(tz);

  it('the .ics file starts at 15:30 UTC and ends 50 minutes later, written as UTC', () => {
    const lines = out.ics.split('\r\n');
    expect(lines).toContain('DTSTART:20261215T153000Z');
    expect(lines).toContain('DTEND:20261215T162000Z');
    expect(out.ics).not.toMatch(/TZID/);
    expect(out.ics).not.toMatch(/VTIMEZONE/);
    expect(lines.find((l) => l.startsWith('DTSTAMP:'))).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
  });

  it('the Google Calendar link carries the same instants as UTC', () => {
    expect(out.google).toContain('&dates=20261215T153000Z/20261215T162000Z&');
  });

  it('the Outlook link carries the same instants as UTC', () => {
    expect(out.outlook).toContain('&startdt=2026-12-15T15:30:00.000Z&enddt=2026-12-15T16:20:00.000Z');
  });
});

it('the output is the same under both time zones, apart from the UID and the creation stamp', () => {
  const utc = build('UTC');
  const ist = build('Asia/Kolkata');
  expect(stable(utc.ics)).toBe(stable(ist.ics));
  expect(utc.google).toBe(ist.google);
  expect(utc.outlook).toBe(ist.outlook);
});
