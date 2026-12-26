/** Preloaded for repairProof.js: sessionWorkOutside.cjs, and what Google was asked to send its guests (`sent`), and a calendar that can be searched. */
require('./sessionWorkOutside.cjs');
const { google } = require('googleapis');

const { calendar } = google;
google.calendar = (given) => {
  const { events } = calendar(given);
  return { events: {
    ...events,
    list: async () => ({ data: { items: [] } }),
    insert: (p) => events.insert({ ...p, requestBody: { ...(p.requestBody || p.resource), sent: p.sendUpdates || 'none' } }),
  } };
};
