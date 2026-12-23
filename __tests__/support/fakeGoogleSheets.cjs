/**
 * A stand-in for Google Sheets and Drive with its rows in memory (story 5.2): only the calls
 * services/googleSheets.js makes, answered as Google answers them. Nothing leaves this Mac.
 *
 *   const g = fakeGoogle();
 *   g.module                      for jest.mock('googleapis') ({ google: { sheets, drive, auth } })
 *   g.sheet(id)                   { tabs: Map(title → { sheetId, columns, frozen, rows }) }
 *   g.addSpreadsheet({ id, tabs: { '2026-11': rows } })   one that was there already
 *   g.rowsOf(id, title)           the values of a tab, formulas as text
 *   g.calls                       the name of every call
 *   g.next(name, how, times)      the next calls of that name: { status, message } an error;
 *                                 'lost' done, but no answer; 'silent' neither done nor answered
 *   g.never(id)                   that spreadsheet cannot be opened (404)
 */
const names = (letter) => [...letter].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const MONTH_LIMIT = 50000;

function fakeGoogle({ wait = () => new Promise((r) => { setImmediate(r); }) } = {}) {
  const files = new Map();
  const planned = [];
  const closed = new Set();
  const calls = [];
  let made = 0;
  const problem = (status, message, extra = {}) => Object.assign(new Error(message), { status, response: status ? { status, data: { error: { message } } } : undefined, ...extra });

  async function call(name, args, options, work) {
    calls.push(name);
    if (!options || !(options.timeout > 0) || options.retry !== false) throw new Error(`${name} was called without a time limit, or with Google's own retry`);
    await wait(name);
    const plan = planned.find((p) => p.name === name && p.times > 0);
    if (plan) plan.times -= 1;
    if (plan && typeof plan.how === 'object') throw problem(plan.how.status, plan.how.message || 'refused');
    if (plan && plan.how === 'silent') throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' });
    const data = work();
    if (plan && plan.how === 'lost') throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' });
    return { data: JSON.parse(JSON.stringify(data)) };
  }
  const open = (id) => {
    const f = files.get(id);
    if (!f || closed.has(id) || !f.tabs) throw problem(404, 'Requested entity was not found.');
    return f;
  };
  const addSpreadsheet = ({ id = `sheet-${made += 1}`, tabs = {}, ...rest } = {}) => {
    files.set(id, { id, name: '', appProperties: {}, ...rest, tabs: new Map(Object.entries(tabs).map(([title, rows], i) => [title, { sheetId: 100 + i, columns: 29, frozen: 2, rows: rows.map((r) => [...r]) }])) });
    return id;
  };

  const valueOf = (c) => {
    const v = c?.userEnteredValue;
    if (!v) return '';
    if ('stringValue' in v) {
      if (v.stringValue.length > MONTH_LIMIT) throw problem(400, 'Your input contains more than the maximum of 50000 characters in a single cell.');
      return v.stringValue;
    }
    return 'numberValue' in v ? v.numberValue : `FORMULA:${v.formulaValue}`;
  };

  function apply(tabs, request) {
    const bySheet = (id) => [...tabs.values()].find((t) => t.sheetId === id) || (() => { throw problem(400, `No grid with id: ${id}`); })();
    const put = (tab, at, col, cells) => {
      if (col + cells.length > tab.columns) throw problem(400, 'Attempting to write column beyond the grid');
      while (tab.rows.length <= at) tab.rows.push([]);
      cells.forEach((c, i) => { while (tab.rows[at].length <= col + i) tab.rows[at].push(''); tab.rows[at][col + i] = valueOf(c); });
    };
    const [[kind, r]] = Object.entries(request);
    if (kind === 'addSheet') {
      const p = r.properties;
      if (tabs.has(p.title) || [...tabs.values()].some((t) => t.sheetId === p.sheetId)) throw problem(400, `A sheet with the name "${p.title}" already exists.`);
      tabs.set(p.title, { sheetId: p.sheetId, columns: p.gridProperties.columnCount, frozen: p.gridProperties.frozenRowCount, rows: [] });
    } else if (kind === 'updateCells') r.rows.forEach((row, i) => put(bySheet(r.start.sheetId), r.start.rowIndex + i, r.start.columnIndex, row.values));
    else if (kind === 'appendCells') r.rows.forEach((row) => { const t = bySheet(r.sheetId); put(t, t.rows.length, 0, row.values); });
    else if (kind === 'appendDimension') bySheet(r.sheetId).columns += r.length;
    else if (kind === 'deleteDimension') bySheet(r.range.sheetId).rows.splice(r.range.startIndex, r.range.endIndex - r.range.startIndex);
    else throw problem(400, `Unknown request ${kind}`);
  }

  const sheets = { spreadsheets: {
    get: (a, o) => call('spreadsheets.get', a, o, () => ({ sheets: [...open(a.spreadsheetId).tabs].map(([title, t]) => ({ properties: { sheetId: t.sheetId, title, gridProperties: { columnCount: t.columns } } })) })),
    batchUpdate: (a, o) => call('spreadsheets.batchUpdate', a, o, () => {
      const f = open(a.spreadsheetId);
      // All or nothing, as Google does it.
      const copy = new Map([...f.tabs].map(([k, t]) => [k, { ...t, rows: t.rows.map((r) => [...r]) }]));
      a.requestBody.requests.forEach((r) => apply(copy, r));
      f.tabs = copy;
      return { replies: [] };
    }),
    values: { batchGet: (a, o) => call('values.batchGet', a, o, () => ({ valueRanges: a.ranges.map((range) => {
      const [, title, from, to] = /^'(.+)'!([A-Z]+):([A-Z]+)$/.exec(range);
      const tab = open(a.spreadsheetId).tabs.get(title);
      if (!tab) throw problem(400, `Unable to parse range: ${range}`);
      const values = tab.rows.map((r) => r.slice(names(from), names(to) + 1).filter((v) => v !== ''));
      return values.length ? { range, values } : { range };
    }) })) },
  } };
  const drive = { files: {
    list: (a, o) => call('files.list', a, o, () => {
      const [, type] = /mimeType='([^']+)'/.exec(a.q);
      const [, name] = /name='([^']+)'/.exec(a.q) || [];
      const [, key, value] = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(a.q) || [];
      return { files: [...files.values()].filter((f) => f.mimeType === type && (!name || f.name === name) && (!key || f.appProperties[key] === value)).map((f) => ({ id: f.id })) };
    }),
    create: (a, o) => call('files.create', a, o, () => {
      const b = a.requestBody;
      if (/spreadsheet/.test(b.mimeType)) return { id: addSpreadsheet({ ...b, tabs: { Sheet1: [] } }) };
      const id = `folder-${made += 1}`;
      files.set(id, { appProperties: {}, ...b, id });
      return { id };
    }),
  } };
  class OAuth2 {
    on() {}
    setCredentials(c) { this.credentials = c; }
    async getAccessToken() { return { token: 'made-up' }; }
    generateAuthUrl({ scope, state }) { return `https://accounts.example/auth?${new URLSearchParams({ scope: scope.join(' '), state })}`; }
  }
  return {
    module: { google: { sheets: () => sheets, drive: () => drive, calendar: () => ({}), auth: { OAuth2, JWT: OAuth2 } } },
    calls,
    files,
    addSpreadsheet,
    sheet: (id) => files.get(id),
    rowsOf: (id, title) => (files.get(id)?.tabs.get(title)?.rows || []).map((r) => [...r]),
    next: (name, how, times = 1) => planned.push({ name, how, times }),
    calm: () => { planned.length = 0; },
    never: (id) => closed.add(id),
  };
}

module.exports = { fakeGoogle };
