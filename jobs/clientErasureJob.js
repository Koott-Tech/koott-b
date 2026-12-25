/**
 * client-erasure (story 5.8): removes what a deleted client leaves outside the database. The deletion
 * writes it down in client_erasure_work (migration 0080) in its own step, so nothing is forgotten when
 * koott-b stops in between: a line goes only once it is done, and each may be done twice.
 *
 *   file      a proof, an attachment, an old receipt or a picture, from both stores (utils/storage.js)
 *   folder    the files of a task that was about the client
 *   calendar  the entry in the therapist's Google Calendar. Nobody gets a message about it
 *   sheet     the session's row in the therapist's Google Sheet, written again without the person
 *
 * A line that failed is tried again after 2, 4, 8 … minutes, at most a day. After eight tries the
 * Operations team gets one task a week with the number of them, never a name, and the tries go on.
 *
 * Resolves { idle: true } | { success: true, done } | { success: false, reason }.
 */
const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const logger = require('../utils/logger');
const storage = require('../utils/storage');

const PER_RUN = 50;
const FOR_A_PERSON = 8;
const FOLDER_PAGE = 100;

const must = ({ data, error }) => { if (error) throw error; return data; };

/** The key as the store has it: links write a space as %20. */
const keyOf = (key) => { try { return decodeURIComponent(key); } catch { return key; } };

async function removeFolder(bucket, prefix) {
  for (let page = 0; page < 20; page += 1) {
    const files = must(await storage.list(bucket, prefix, { limit: FOLDER_PAGE })) || [];
    if (!files.length) return;
    must(await storage.remove(bucket, files.map((f) => `${prefix}/${f.name}`)));
  }
  throw new Error('folder not empty yet');
}

async function removeEvent({ event, psychologist_id: therapist }) {
  const meet = require('../utils/meetLinkService');
  const creds = therapist
    ? must(await supabaseAdmin.from('psychologists').select('google_calendar_credentials').eq('id', therapist).maybeSingle())?.google_calendar_credentials : null;
  const theirs = creds?.access_token ? { access_token: creds.access_token, refresh_token: creds.refresh_token, expiry_date: creds.expiry_date } : null;
  const out = await meet.deleteCalendarEvent(event, theirs, { quiet: true });
  if (!out?.success) throw new Error('calendar');
}

async function writeRow({ session_id: id }) {
  const out = await require('../services/therapistSheets').writeSession(id, { waitMs: 5000 });
  if (!out.ok) throw new Error(`sheet: ${out.reason}`);
}

const DO = {
  file: async ({ bucket, key }) => { must(await storage.remove(bucket, [keyOf(key)])); },
  folder: ({ bucket, key }) => removeFolder(bucket, key),
  calendar: removeEvent,
  sheet: writeRow,
};

async function tellStaff(count) {
  const { teamByName } = require('../utils/people');
  const { createTask } = require('../controllers/tasksController');
  const team = await teamByName('Operations');
  if (!team) return;
  const { todayIst, addDaysYmd } = require('../utils/istDate');
  const today = todayIst();
  const monday = addDaysYmd(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7));
  await createTask({
    title: `${count} ${count === 1 ? 'thing' : 'things'} of deleted clients could not be removed outside koott-b. Tell the developer`,
    details: 'A file, a calendar entry or a row in a therapist\'s Google Sheet may still show the person. The table client_erasure_work says which and why; it is tried again every day.',
    assignee_type: 'team', assignee_id: team.id, priority: 'high', auto_key: `client_erasure:${monday}`,
  }, { type: 'system' });
}

/** A client with nothing left to do is finished. Asked every time, so a stop in between is no harm. */
async function noteFinished(clientIds) {
  for (const id of new Set(clientIds)) {
    const left = must(await supabaseAdmin.from('client_erasure_work').select('id').eq('client_id', id).limit(1));
    if (!left.length) must(await supabaseAdmin.from('client_erasures').update({ finished_at: new Date().toISOString() }).eq('client_id', id).is('finished_at', null).select('client_id'));
  }
}

async function runClientErasure(now = Date.now()) {
  let read = supabaseAdmin.from('client_erasure_work').select('*').lte('next_try_at', new Date(now).toISOString());
  // With sheets switched off nothing can be written to them: those lines wait, and are no fault.
  if (env.SHEET_WRITING !== true) read = read.neq('kind', 'sheet');
  const work = must(await read.order('next_try_at').order('id').limit(PER_RUN));
  if (!work.length) return { idle: true };
  let done = 0;
  const failed = {};
  for (const line of work) {
    try {
      await DO[line.kind](line.what);
      must(await supabaseAdmin.from('client_erasure_work').delete().eq('id', line.id));
      done += 1;
    } catch (err) {
      const tries = line.tries + 1;
      failed[line.kind] = (failed[line.kind] || 0) + 1;
      logger.warn({ event: 'client-erasure.not-done', kind: line.kind, id: line.id, tries, code: err?.code || err?.name }, 'Something of a deleted client could not be removed yet');
      must(await supabaseAdmin.from('client_erasure_work').update({
        tries, needs_person: tries >= FOR_A_PERSON, reason: String(err?.code || err?.message || 'failed').slice(0, 60),
        next_try_at: new Date(now + Math.min(2 ** tries, 24 * 60) * 60 * 1000).toISOString(),
      }).eq('id', line.id));
    }
  }
  await noteFinished(work.map((line) => line.client_id));
  const stuck = must(await supabaseAdmin.from('client_erasure_work').select('id').eq('needs_person', true).limit(1000)).length;
  if (stuck) await tellStaff(stuck);
  const kinds = Object.entries(failed).map(([kind, count]) => `${count} ${kind}`).join(', ');
  return kinds ? { success: false, reason: `not removed yet: ${kinds}`, done } : { success: true, done };
}

module.exports = { runClientErasure, FOR_A_PERSON, PER_RUN };
