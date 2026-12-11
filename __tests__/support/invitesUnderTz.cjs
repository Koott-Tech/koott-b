/**
 * Run as its own process by __tests__/calendarInvites.test.js, once with TZ=UTC and once with
 * TZ=Asia/Kolkata (a Jest worker cannot change its own time zone): builds the .ics file, the
 * "Add to Google Calendar" link and the Outlook link for one session and prints them as JSON.
 * The session is the first argument, as JSON. Mock data only.
 */
const invites = require('../../utils/calendarInviteGenerator');

const session = JSON.parse(process.argv[2]);
process.stdout.write(JSON.stringify({
  ics: invites.generateCalendarInvite(session),
  google: invites.generateGoogleCalendarLink(session),
  outlook: invites.generateOutlookCalendarLink(session),
}));
