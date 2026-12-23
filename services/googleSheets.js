/**
 * The one door to Google Sheets and Drive (story 5.2). Every call to them goes through here, and none
 * leaves unless SHEET_WRITING is on: only one system may write the therapists' sheets.
 *
 *   openSpreadsheet(id)            [{ sheetId, title, columns }] of its tabs
 *   readRanges(id, ranges)         the values of each range
 *   change(id, requests)           one batchUpdate: all of it happens, or none
 *   findSpreadsheet(therapistId)   the id of the one this system made for that therapist, or null
 *   makeSpreadsheet(therapistId, title)
 *
 * It throws a GoogleProblem: `reason` is a word for the log and for staff, never Google's own text
 * (which can quote a cell); `unsure` says that a write may have been done although no answer came.
 */
const env = require('../config/env');

const CALL_MS = 15000;
const FOLDER = 'Koott Session Records'; // production's
const SPREADSHEET = 'application/vnd.google-apps.spreadsheet';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const MARK = 'koottTherapist';

class GoogleProblem extends Error {
  constructor(reason, { unsure = false } = {}) {
    super(`Google Sheets: ${reason}`);
    this.reason = reason;
    this.unsure = unsure;
  }
}

function reasonOf(err, aboutSpreadsheet) {
  const status = Number(err?.response?.status || err?.status || err?.code) || 0;
  const said = JSON.stringify([err?.message, err?.response?.data?.error, err?.errors]) || '';
  if (status === 401 || /invalid_grant|refresh token|insufficient|SCOPE/i.test(said)) return 'google-login';
  if (status === 429 || (status === 403 && /rate.?limit|quota/i.test(said))) return 'google-busy';
  if (aboutSpreadsheet && (status === 403 || status === 404)) return 'sheet-not-opened';
  return status >= 400 && status < 500 ? 'google-refused' : 'google-no-answer';
}

async function ask(call, { write = false, aboutSpreadsheet = false } = {}) {
  if (env.SHEET_WRITING !== true) throw new GoogleProblem('off');
  const { google } = require('googleapis');
  let auth;
  let timer;
  try {
    // The calendar account: Google opens a file only for the client and account that made it. Its
    // sign-in comes first and by itself, so a slow one cannot send a write late.
    auth = await require('../utils/googleOAuthClient').getOAuth2Client();
    await Promise.race([auth.getAccessToken(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('no answer')), CALL_MS); })]);
  } catch (err) {
    throw new GoogleProblem(reasonOf(err, false));
  } finally { clearTimeout(timer); }
  try {
    const { data } = await call({ sheets: google.sheets({ version: 'v4', auth }), drive: google.drive({ version: 'v3', auth }) }, { timeout: CALL_MS, retry: false });
    return data;
  } catch (err) {
    const reason = reasonOf(err, aboutSpreadsheet);
    throw new GoogleProblem(reason, { unsure: write && reason === 'google-no-answer' });
  }
}

async function openSpreadsheet(spreadsheetId) {
  const data = await ask(({ sheets }, o) => sheets.spreadsheets.get({
    spreadsheetId, fields: 'sheets(properties(sheetId,title,gridProperties(columnCount)))',
  }, o), { aboutSpreadsheet: true });
  return (data.sheets || []).map(({ properties: p }) => ({ sheetId: p.sheetId, title: p.title, columns: p.gridProperties?.columnCount || 0 }));
}

async function readRanges(spreadsheetId, ranges) {
  if (!ranges.length) return [];
  const data = await ask(({ sheets }, o) => sheets.spreadsheets.values.batchGet({ spreadsheetId, ranges }, o), { aboutSpreadsheet: true });
  return ranges.map((_, i) => data.valueRanges?.[i]?.values || []);
}

const change = (spreadsheetId, requests) => ask(({ sheets }, o) => sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }, o),
  { write: true, aboutSpreadsheet: true });

const find = async (q) => (await ask(({ drive }, o) => drive.files.list({ q: `${q} and trashed=false`, fields: 'files(id)', orderBy: 'createdTime' }, o))).files?.[0]?.id || null;
const make = async (requestBody) => (await ask(({ drive }, o) => drive.files.create({ requestBody, fields: 'id' }, o), { write: true })).id;

const findSpreadsheet = (therapistId) => find(`mimeType='${SPREADSHEET}' and appProperties has { key='${MARK}' and value='${therapistId}' }`);

async function makeSpreadsheet(therapistId, title) {
  const folder = await find(`mimeType='${FOLDER_TYPE}' and name='${FOLDER}'`) || await make({ name: FOLDER, mimeType: FOLDER_TYPE });
  return make({ name: title, mimeType: SPREADSHEET, parents: [folder], appProperties: { [MARK]: therapistId } });
}

module.exports = { GoogleProblem, CALL_MS, openSpreadsheet, readRanges, change, findSpreadsheet, makeSpreadsheet };
