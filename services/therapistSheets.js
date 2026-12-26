/**
 * Each completed session as one row of its therapist's Google Sheet (story 5.2). The columns, the
 * tabs (one a month) and the total row are production's, whose sheets this goes on writing.
 *
 *   writeSoon(sessionId)     after a completion or its undo: never waited for, never throws
 *   writeSession(id, { waitMs })   { ok, action?, asked } | { ok: false, reason, asked }
 *   writeWaitingSessions()   the worker job `therapist-sheets`: every hour, oldest first, and those that
 *                            failed in an earlier run of this process after the others
 *
 * ONE ROW. Google has no "insert unless there", so one writer works at a time, for all processes
 * (sheet_writer, by the database's clock). It looks for the session's id in column A of every month,
 * then changes, adds, moves and removes in one step that happens whole or not at all. A write whose
 * answer was lost may have been done: that writer keeps its turn until it runs out, which is longer
 * than any call can take, and the next one looks again.
 *
 * WHAT IS WAITING. The database marks a session whose status, completion date or therapist changed
 * (0070). session_sheet_rows remembers the spreadsheet before the row is written, so that a row is
 * also found after the session went to another therapist. An undone completion keeps its row and
 * shows the present status; without a row it gets none.
 *
 * Never in the sheet: private notes. Never in a log: anything but ids, counts and a reason.
 */
const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { todayIst, istDayOf, istWallTime, addDaysYmd } = require('../utils/istDate');
const { clientDetailsOf, storedParts, DETAIL_COLUMNS } = require('./sessionCompletion');
const google = require('./googleSheets');

const COLUMNS = [
  'Session ID', 'Date', 'Time', 'Client', 'Client Email', 'Age Group', 'Gender', 'Location',
  'Partner Age Group', 'Partner Gender', 'Partner Location', 'Session Type', 'Client Status', 'Main Concern',
  'Concern Duration', 'Why Now', 'Awareness', 'Tried Therapy Before', 'Hesitation', 'Opening Statement',
  'Summary to Client', 'Note to Therapist', 'To Operation', 'Status', 'Completion Date', 'Price',
  'Therapist Payout', 'Company', 'Therapist: First/Follow-up',
];
const TOP_ROWS = 2; // the header and TOTAL: a session's row comes after them
const SUMMED = { 25: 'Z', 26: 'AA', 27: 'AB' };
const CELL_MAX = 50000; // Google refuses the whole write for a longer text

const TURN_MS = 120000;
const LAST_CALL_MS = TURN_MS - 2 * google.CALL_MS - 10000; // no call starts later than this in a turn
const SOON_WAIT_MS = 30000;
const PER_RUN = 40;
const PAUSE_MS = 1300;
const DAYS_BACK = 45;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

const must = ({ data, error }) => {
  if (error) throw error;
  return data;
};
class Stop extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

// ── The row ──────────────────────────────────────────────────────────────────────────────────

const dayOf = (s) => istDayOf(s.completion_date) || istDayOf(s.scheduled_date);
const money = (v) => (v === null || v === undefined || v === '' ? '' : Number(v));

function rowOf(session, client, email, payout) {
  const c = clientDetailsOf(client);
  const parts = storedParts(session);
  const price = money(session.price);
  const answers = [session.client_status, session.condition, session.concern_duration, session.therapy_trigger,
    session.therapy_awareness, session.tried_therapy_before, session.therapy_hesitation];
  return [
    session.id, session.scheduled_date, String(session.scheduled_time || '').slice(0, 5),
    [client?.first_name, client?.last_name].filter(Boolean).join(' ').trim(), email,
    c.age_group || (c.age === null ? '' : String(c.age)), c.sex, c.location, c.partner_age_group, c.partner_sex, c.partner_location,
    session.session_type, ...answers, parts.opening,
    session.summary || session.session_summary, parts.message, parts.operations, session.status, istDayOf(session.completion_date),
    price, money(payout),
    // What Koott keeps, as a number: it stays right when somebody edits the payout cell by hand.
    price === '' || payout === null ? '' : Math.round((price - Number(payout || 0)) * 100) / 100,
    // A record of what the therapist answered. The payout does not come from it.
    { first: 'First', followup: 'Follow-up' }[session.therapist_session_sequence],
  ].map((v) => v ?? '');
}

/** As a text or a number, never read by Google: "=1+1" and "+91" stay what was typed. */
function cell(v) {
  if (v === '') return {};
  if (typeof v === 'number') return { userEnteredValue: { numberValue: v } };
  const t = String(v);
  return { userEnteredValue: { stringValue: t.length > CELL_MAX ? `${t.slice(0, CELL_MAX - 1)}…` : t } };
}
const cells = (row) => ({ values: row.map(cell) });

/** A new month: its tab, the whole header and the total row. */
function newTab(sheetId, title) {
  const bold = (value) => ({ ...value, userEnteredFormat: { textFormat: { bold: true } } });
  const totals = COLUMNS.map((_, i) => bold(SUMMED[i] ? { userEnteredValue: { formulaValue: `=SUM(${SUMMED[i]}3:${SUMMED[i]})` } } : cell(i ? '' : 'TOTAL')));
  return [
    { addSheet: { properties: { sheetId, title, gridProperties: { rowCount: 1000, columnCount: COLUMNS.length, frozenRowCount: TOP_ROWS } } } },
    { updateCells: { start: { sheetId, rowIndex: 0, columnIndex: 0 }, rows: [{ values: COLUMNS.map((c) => bold(cell(c))) }, { values: totals }], fields: 'userEnteredValue,userEnteredFormat.textFormat.bold' } },
  ];
}

// ── One spreadsheet ──────────────────────────────────────────────────────────────────────────

/** Its month tabs, and where this session stands in them: [{ sheetId, title, row }]. */
async function look(ask, spreadsheetId, sessionId) {
  const tabs = await ask(() => google.openSpreadsheet(spreadsheetId));
  const months = tabs.filter((t) => /^\d{4}-\d{2}$/.test(t.title));
  const columns = await ask(() => google.readRanges(spreadsheetId, months.map((t) => `'${t.title}'!A:A`)));
  const found = months.flatMap((t, i) => columns[i].flatMap(([v], row) => (v === sessionId ? [{ ...t, row }] : [])));
  return { tabs, found };
}

/** From the bottom up, so that no removal moves another one's row. */
const removals = (rows) => [...rows].sort((a, b) => b.row - a.row).map(({ sheetId, row }) => (
  { deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: row, endIndex: row + 1 } } }));
const putAt = ({ sheetId, row }, values) => ({ updateCells: { start: { sheetId, rowIndex: row, columnIndex: 0 }, rows: [cells(values)], fields: 'userEnteredValue' } });

async function removeFrom(ask, spreadsheetId, sessionId) {
  const { found } = await look(ask, spreadsheetId, sessionId);
  if (found.length) await ask(() => google.change(spreadsheetId, removals(found)));
}

async function putInto(ask, spreadsheetId, session, values) {
  const { tabs, found } = await look(ask, spreadsheetId, session.id);
  // Undone: its row says so where it stands. Nothing is added for it.
  if (session.status !== 'completed') {
    if (!found.length) return 'nothing';
    await ask(() => google.change(spreadsheetId, [putAt(found[0], values), ...removals(found.slice(1))]));
    return 'updated';
  }
  const month = dayOf(session).slice(0, 7);
  const tab = tabs.find((t) => t.title === month);
  const here = found.find((f) => f.title === month);
  const requests = [];
  let sheetId = tab?.sheetId;
  if (!tab) {
    const used = new Set(tabs.map((t) => t.sheetId));
    do sheetId = crypto.randomInt(1, 2 ** 31 - 1); while (used.has(sheetId));
    requests.push(...newTab(sheetId, month));
  } else if (tab.columns < COLUMNS.length) {
    // A tab from before the last columns: they are added at its end.
    requests.push({ appendDimension: { sheetId, dimension: 'COLUMNS', length: COLUMNS.length - tab.columns } });
    requests.push({ updateCells: { start: { sheetId, rowIndex: 0, columnIndex: tab.columns }, rows: [cells(COLUMNS.slice(tab.columns))], fields: 'userEnteredValue' } });
  }
  requests.push(here ? putAt(here, values) : { appendCells: { sheetId, rows: [cells(values)], fields: 'userEnteredValue' } });
  requests.push(...removals(found.filter((f) => f !== here)));
  await ask(() => google.change(spreadsheetId, requests));
  if (here) return 'updated';
  return found.length ? 'moved' : 'added';
}

// ── One session ──────────────────────────────────────────────────────────────────────────────

/** The therapist's spreadsheet: the stored one, whatever is wrong with it, else one of our own making. */
async function spreadsheetOf(ask, therapistId) {
  const stored = () => supabaseAdmin.from('therapist_sheets').select('spreadsheet_id').eq('psychologist_id', therapistId).maybeSingle();
  const known = must(await stored())?.spreadsheet_id;
  if (known) return known;
  const t = must(await supabaseAdmin.from('psychologists').select('id, first_name, last_name').eq('id', therapistId).maybeSingle());
  if (!t) throw new Stop('no-therapist');
  const name = [t.first_name, t.last_name].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  // One whose making was never answered, or was not noted here, is found by its mark.
  const id = await ask(() => google.findSpreadsheet(therapistId)) || await ask(() => google.makeSpreadsheet(therapistId, `${name} — Sessions`));
  must(await supabaseAdmin.from('therapist_sheets').upsert({ psychologist_id: therapistId, spreadsheet_id: id }, { onConflict: 'psychologist_id', ignoreDuplicates: true }));
  return must(await stored()).spreadsheet_id;
}

async function valuesOf(session) {
  const client = session.client_id
    ? must(await supabaseAdmin.from('clients').select(`id, user_id, first_name, last_name, email, ${DETAIL_COLUMNS}`).eq('id', session.client_id).maybeSingle()) : null;
  const user = client?.user_id ? must(await supabaseAdmin.from('users').select('email').eq('id', client.user_id).maybeSingle()) : null;
  const copy = { ...session };
  const pay = await require('./financeMoney').loadSessionMoney([copy]);
  // Both cells stay empty while no rate is entered.
  return rowOf(session, client, user?.email || client?.email, pay.waits(copy) ? null : pay.therapist(copy));
}

/** One turn's work on one session: null when it changed meanwhile and has to be done again. */
async function writeOnce(ask, sessionId) {
  const session = must(await supabaseAdmin.from('sessions').select('*').eq('id', sessionId).maybeSingle());
  if (!session) return 'nothing';
  const mark = must(await supabaseAdmin.from('session_sheet_rows').select('*').eq('session_id', sessionId).maybeSingle());
  const done = session.status === 'completed';
  if (session.sheet_synced_at && !mark?.waiting) return 'nothing';

  let action = 'nothing';
  if (done || mark?.spreadsheet_id) {
    let target = mark?.spreadsheet_id;
    if (done) {
      if (!session.psychologist_id) throw new Stop('no-therapist');
      if (!dayOf(session)) throw new Stop('no-date');
      const values = await valuesOf(session);
      target = await spreadsheetOf(ask, session.psychologist_id);
      if (mark?.spreadsheet_id && mark.spreadsheet_id !== target) {
        // The last therapist's sheet: that it cannot be opened says nothing about this one's.
        await removeFrom(ask, mark.spreadsheet_id, sessionId).catch((err) => { throw err?.reason === 'sheet-not-opened' ? new Stop('last-sheet-not-opened') : err; });
      }
      // Noted before the row is written: a lost answer cannot lose it.
      if (mark?.spreadsheet_id !== target) must(await supabaseAdmin.from('session_sheet_rows').upsert({ session_id: sessionId, spreadsheet_id: target }, { onConflict: 'session_id' }));
      action = await putInto(ask, target, session, values);
    } else action = await putInto(ask, target, session, await valuesOf(session));
    let written = supabaseAdmin.from('sessions').update({ sheet_synced_at: new Date().toISOString() }).eq('id', sessionId).eq('status', session.status);
    if (session.updated_at) written = written.eq('updated_at', session.updated_at);
    if (!must(await written.select('id')).length) return null;
  }
  const settled = supabaseAdmin.from('session_sheet_rows').update({ waiting: false }).eq('session_id', sessionId);
  must(await (mark?.changed_at ? settled.eq('changed_at', mark.changed_at) : settled));
  return action;
}

async function takeTurn(waitMs) {
  const holder = crypto.randomUUID();
  const until = Date.now() + waitMs;
  for (;;) {
    const from = Date.now();
    if (must(await supabaseAdmin.rpc('take_sheet_writer', { p_holder: holder, p_ms: TURN_MS }))) return { holder, from };
    if (Date.now() >= until) return null;
    await sleep(Math.min(1000, Math.max(1, until - Date.now())));
  }
}

async function writeSession(sessionId, { waitMs = 0 } = {}) {
  if (env.SHEET_WRITING !== true) return { ok: false, reason: 'off', asked: false };
  let turn = null;
  let asked = false;
  let unsure = false;
  try {
    turn = await takeTurn(waitMs);
    if (!turn) return { ok: false, reason: 'writer-busy', asked };
    const ask = (call) => {
      if (Date.now() - turn.from > LAST_CALL_MS) throw new Stop('google-slow');
      asked = true;
      return call();
    };
    for (let i = 0; i < 3; i += 1) {
      const action = await writeOnce(ask, sessionId);
      if (action) return { ok: true, action, asked };
    }
    return { ok: false, reason: 'changing', asked };
  } catch (err) {
    unsure = err?.unsure === true;
    const reason = err instanceof google.GoogleProblem || err instanceof Stop ? err.reason : 'database';
    logger.warn({ event: 'therapist-sheets.not-written', session_id: sessionId, reason, ...(reason === 'database' ? { code: err?.code || err?.name } : {}) }, 'A session is not in its therapist\'s sheet yet');
    return { ok: false, reason, asked };
  } finally {
    // Not after a write nobody answered: Google may still be doing it.
    if (turn && !unsure) await supabaseAdmin.rpc('free_sheet_writer', { p_holder: turn.holder }).then(() => {}, () => {});
  }
}

function writeSoon(sessionId) {
  if (env.SHEET_WRITING !== true) return;
  writeSession(sessionId, { waitMs: SOON_WAIT_MS }).catch((err) => logger.error({ event: 'therapist-sheets.failed', session_id: sessionId, code: err?.code || err?.name }, 'The sheet writer stopped'));
}

// ── The hourly job ───────────────────────────────────────────────────────────────────────────

/** What is not in its sheet yet, oldest first: [{ id, therapist, day }]. */
async function waitingSessions() {
  const since = addDaysYmd(todayIst(), -DAYS_BACK);
  const columns = 'id, psychologist_id, status, completion_date, scheduled_date';
  const unwritten = () => supabaseAdmin.from('sessions').select(columns).eq('status', 'completed').is('sheet_synced_at', null);
  const marked = await fetchAll(() => supabaseAdmin.from('session_sheet_rows').select('session_id, changed_at').eq('waiting', true)
    .gte('changed_at', istWallTime(since, '00:00').toISOString()).order('session_id'), { key: 'session_id' });
  const changed = new Map(marked.map((m) => [m.session_id, m.changed_at]));
  const rows = [
    ...await fetchAll(() => unwritten().gte('completion_date', since).order('id')),
    ...await fetchAll(() => unwritten().is('completion_date', null).gte('scheduled_date', since).order('id')),
    ...await fetchAllByIds([...changed.keys()], (part) => supabaseAdmin.from('sessions').select(columns).in('id', part).order('id')),
  ];
  const once = [...new Map(rows.map((s) => [s.id, { id: s.id, therapist: s.psychologist_id, day: (s.status === 'completed' && dayOf(s)) || istDayOf(changed.get(s.id)) }])).values()];
  return once.sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
}

const WHY = {
  'google-login': 'Google does not accept the company account\'s sign-in, or it may not open files',
  'google-busy': 'Google asked us to slow down',
  'google-no-answer': 'Google did not answer',
  'google-slow': 'Google was too slow',
  'google-refused': 'Google refused the row',
  'sheet-not-opened': 'a therapist\'s spreadsheet cannot be opened (deleted, or made by another account)',
  'last-sheet-not-opened': 'the spreadsheet of the therapist who had the session before cannot be opened, so its old row cannot be taken out',
  'no-therapist': 'the session has no therapist',
  'no-date': 'the session has no date',
  database: 'koott-b\'s database gave an error',
};
/** For these the rest of the run would fail as well. */
const ENDS_THE_RUN = ['google-login', 'google-busy', 'off'];
const ENOUGH_SILENCE = 2;

/** One task a week for Operations while sessions cannot be written: how many and why, nobody's name. */
async function tellStaff(waiting, reasons) {
  const known = Object.keys(reasons).filter((r) => WHY[r]).sort((a, b) => reasons[b] - reasons[a]);
  if (!known.length) return;
  try {
    const { teamByName } = require('../utils/people');
    const { createTask } = require('../controllers/tasksController');
    const today = todayIst();
    const monday = addDaysYmd(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7));
    await createTask({
      title: `${waiting} completed session${waiting === 1 ? ' is' : 's are'} not in the therapists' Google Sheets yet`,
      details: `Why: ${known.map((r) => `${WHY[r]} (${reasons[r]})`).join('; ')}. The sessions are safe in the database and are written by themselves once this is fixed. Ask whoever looks after koott-b to check its log for "therapist-sheets".`,
      assignee_type: 'team',
      assignee_id: (await teamByName('Operations')).id,
      priority: 'high',
      auto_key: `therapist_sheets_waiting:${monday}`,
    }, { type: 'system' });
  } catch (err) {
    logger.error({ event: 'therapist-sheets.task-not-made', code: err?.code || err?.name }, 'Unwritten sessions could not be made a staff task');
  }
}

/** When a session could last not be written: those go after the others, or forty of them would use up every run. */
const failedAt = new Map();

async function writeWaitingSessions({ pauseMs = PAUSE_MS } = {}) {
  if (env.SHEET_WRITING !== true) return { idle: true };
  const found = await waitingSessions();
  const known = new Set(found.map((s) => s.id));
  [...failedAt.keys()].filter((id) => !known.has(id)).forEach((id) => failedAt.delete(id));
  const sessions = found.sort((a, b) => (failedAt.get(a.id) || 0) - (failedAt.get(b.id) || 0)); // else as found, oldest first
  if (!sessions.length) return { idle: true };
  const reasons = {};
  const closed = new Set(); // therapists whose spreadsheet cannot be opened
  let written = 0;
  let tries = 0;
  let silent = 0;
  for (const s of sessions) {
    if (tries >= PER_RUN || silent >= ENOUGH_SILENCE) break;
    if (closed.has(s.therapist)) { reasons['sheet-not-opened'] += 1; continue; }
    if (tries) await sleep(pauseMs);
    tries += 1;
    const out = await writeSession(s.id, { waitMs: TURN_MS + 5000 });
    if (out.ok) { written += 1; failedAt.delete(s.id); continue; }
    reasons[out.reason] = (reasons[out.reason] || 0) + 1;
    if (ENDS_THE_RUN.includes(out.reason)) break;
    failedAt.set(s.id, Date.now());
    if (out.reason === 'sheet-not-opened') closed.add(s.therapist);
    if (out.reason === 'google-no-answer') silent += 1;
  }
  const waiting = sessions.length - written;
  logger[waiting ? 'warn' : 'info']({ event: 'therapist-sheets.run', written, waiting, reasons }, `Therapists' sheets: ${written} session(s) written, ${waiting} waiting`);
  await tellStaff(waiting, reasons);
  const failed = Object.keys(reasons).some((r) => WHY[r]);
  return { success: !failed, ...(failed ? { reason: Object.keys(reasons).join(', ') } : {}), written, waiting, reasons };
}

module.exports = { COLUMNS, writeSoon, writeSession, writeWaitingSessions, waitingSessions, rowOf };
