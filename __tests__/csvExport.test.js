/**
 * The shared CSV export (utils/csvExport.js, admin redesign S2.1): cell escaping, formula
 * injection, and paging through the whole filtered set with the list's own filters.
 */
const { csvCell, csvLine, streamCsv, csvOr, csvFilename } = require('../utils/csvExport');
const { bookingsCsv, usersCsv } = require('../utils/adminCsvLists');

/** A streaming response that records what was written. */
const streamRes = () => {
  const r = { statusCode: 200, headers: {}, chunks: [], ended: false, headersSent: false, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.write = (s) => { r.headersSent = true; r.chunks.push(s); return true; };
  r.end = () => { r.ended = true; };
  r.json = (b) => { r.body = b; return r; };
  r.text = () => r.chunks.join('');
  return r;
};

/** A list handler over `rows` that pages like the real ones: { data: { items, pagination } }. */
const listHandler = (rows, calls) => async (req, res) => {
  calls.push({ ...req.query });
  const page = Number(req.query.page);
  const limit = Number(req.query.limit);
  const matched = rows.filter((x) => !req.query.status || x.status === req.query.status);
  res.json({ success: true, data: { items: matched.slice((page - 1) * limit, page * limit), pagination: { total: matched.length } } });
};
const spec = {
  filename: 'things',
  rowsOf: (b) => b.data.items,
  totalOf: (b) => b.data.pagination.total,
  columns: [{ header: 'ID', value: (r) => r.id }, { header: 'Status', value: (r) => r.status }],
};
const lines = (text) => text.replace(/^﻿/, '').split('\r\n').filter(Boolean);

describe('csvCell', () => {
  it('leaves plain text, numbers and empty values alone', () => {
    expect(csvCell('booked')).toBe('booked');
    expect(csvCell(1500)).toBe('1500');
    expect(csvCell(-20)).toBe('-20'); // a number is not a formula
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(true)).toBe('true');
  });

  it('quotes commas, quotes and line breaks, doubling the quotes', () => {
    expect(csvCell('Raman, Aswathy')).toBe('"Raman, Aswathy"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell('a\r\nb')).toBe('"a\r\nb"');
  });

  it.each(['=SUM(A1:A9)', '+91 98450', '-2+3', '@cmd', '\tx', '\rx'])('defuses a formula start: %j', (v) => {
    const out = csvCell(v);
    expect(out.replace(/^"/, '').startsWith("'")).toBe(true);
  });

  it('defuses and quotes together', () => {
    expect(csvCell('=HYPERLINK("x","y")')).toBe('"\'=HYPERLINK(""x"",""y"")"');
  });

  it('writes a line with CRLF', () => {
    expect(csvLine(['a', 'b,c', 3])).toBe('a,"b,c",3\r\n');
  });

  it('names the file with the date', () => {
    expect(csvFilename('bookings', Date.UTC(2026, 11, 7, 20, 0))).toBe('bookings-2026-12-08.csv'); // IST is next day
  });
});

describe('streamCsv', () => {
  const rows = Array.from({ length: 1200 }, (_, i) => ({ id: `r${i + 1}`, status: i % 2 ? 'booked' : 'no_show' }));

  it('pages through the whole set in chunks, not just one page', async () => {
    const calls = [];
    const res = streamRes();
    await streamCsv({ query: { format: 'csv', page: '3', limit: '10' } }, res, { handler: listHandler(rows, calls), ...spec, pageSize: 500 });
    expect(calls.map((c) => c.page)).toEqual(['1', '2', '3']);
    // Each later page begins with a row that is written already: so none is missing between two
    expect(calls.map((c) => (c.page - 1) * c.limit)).toEqual([0, 499, 996]);
    expect(calls.every((c) => Number(c.limit) <= 500 && c.format === undefined)).toBe(true);
    const out = lines(res.text());
    expect(out[0]).toBe('ID,Status');
    expect(out).toHaveLength(1201);
    expect(out[1]).toBe('r1,no_show');
    expect(out[1200]).toBe('r1200,booked');
    expect(res.ended).toBe(true);
    expect(res.text().startsWith('﻿')).toBe(true);
  });

  it('keeps the list filters on every page', async () => {
    const calls = [];
    const res = streamRes();
    await streamCsv({ query: { format: 'csv', status: 'booked' } }, res, { handler: listHandler(rows, calls), ...spec, pageSize: 500 });
    expect(calls).toHaveLength(2); // 600 matched → 2 pages
    expect(calls.every((c) => c.status === 'booked')).toBe(true);
    expect(lines(res.text())).toHaveLength(601);
    expect(res.headers['x-total-count']).toBe('600');
  });

  it('sets the download headers', async () => {
    const res = streamRes();
    await streamCsv({ query: {} }, res, { handler: listHandler(rows.slice(0, 3), []), ...spec });
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="things-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers['x-export-truncated']).toBe('false');
  });

  it('stops at maxRows and says it was cut short', async () => {
    const calls = [];
    const res = streamRes();
    await streamCsv({ query: {} }, res, { handler: listHandler(rows, calls), ...spec, pageSize: 500, maxRows: 700 });
    expect(calls).toHaveLength(2);
    expect(lines(res.text())).toHaveLength(701);
    expect(res.headers['x-export-truncated']).toBe('true');
  });

  it('works when the list gives no total (stops on a short page)', async () => {
    const calls = [];
    const res = streamRes();
    await streamCsv({ query: {} }, res, { handler: listHandler(rows, calls), ...spec, totalOf: () => null, pageSize: 500 });
    expect(calls).toHaveLength(3);
    expect(lines(res.text())).toHaveLength(1201);
  });

  it('writes a row that moved between pages once', async () => {
    const handler = async (req, res) => res.json({ success: true, data: { items: req.query.page === '1' ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'b' }], pagination: { total: 3 } } });
    const res = streamRes();
    await streamCsv({ query: {} }, res, { handler, ...spec, pageSize: 2 });
    expect(lines(res.text())).toEqual(['ID,Status', 'a,', 'b,']);
  });

  it('answers the list error as JSON when the first page fails', async () => {
    const handler = async (req, res) => res.status(403).json({ success: false, message: 'Access denied' });
    const res = streamRes();
    await streamCsv({ query: {} }, res, { handler, ...spec });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ success: false, message: 'Access denied' });
    expect(res.chunks).toHaveLength(0);
  });

  it('passes the signed-in user through to the list', async () => {
    let seen = null;
    const handler = async (req, res) => { seen = req.user; res.json({ success: true, data: { items: [], pagination: { total: 0 } } }); };
    await streamCsv({ query: {}, user: { id: 'u1', role: 'operations' } }, streamRes(), { handler, ...spec });
    expect(seen).toEqual({ id: 'u1', role: 'operations' });
  });
});

describe('csvOr', () => {
  it('goes to the JSON list without ?format=csv', () => {
    const next = jest.fn();
    csvOr(jest.fn(), spec)({ query: { page: '1' } }, streamRes(), next);
    expect(next).toHaveBeenCalled();
  });

  it('streams with ?format=csv', async () => {
    const next = jest.fn();
    const res = streamRes();
    await csvOr(listHandler([{ id: 'x', status: 'booked' }], []), spec)({ query: { format: 'CSV' } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(lines(res.text())).toEqual(['ID,Status', 'x,booked']);
  });
});

describe('the bookings and users columns', () => {
  it('flattens a booking row', () => {
    const s = {
      id: 's1', scheduled_date: '2026-12-03', scheduled_time: '10:00:00', status: 'no_show', session_type: 'individual',
      client: { first_name: '=Evil', last_name: 'Name', phone_number: '+91 98450 00000', user: { email: 'c@example.com' } },
      psychologist: { first_name: 'Dr', last_name: 'X' }, price: 1500, source: null, booking_created_at: '2026-12-01T10:00:00Z',
    };
    const row = bookingsCsv.columns.map((c) => csvCell(c.value(s)));
    const at = (h) => row[bookingsCsv.columns.findIndex((c) => c.header === h)];
    expect(at('Time')).toBe('10:00');
    expect(at('Client')).toBe("'=Evil Name");
    expect(at('Client phone')).toBe("'+91 98450 00000");
    expect(at('Price')).toBe('1500');
    expect(at('Source')).toBe('website');
    expect(bookingsCsv.rowsOf({ data: { sessions: [s] } })).toHaveLength(1);
    expect(bookingsCsv.totalOf({ data: { pagination: { total: 9 } } })).toBe(9);
  });

  it('flattens a client row', () => {
    const u = { id: 'u1', client_id: 'c1', email: 'a@b.c', name: 'A B', role: 'client', profile: { phone_number: '98450', child_age: 7 } };
    const row = usersCsv.columns.map((c) => csvCell(c.value(u)));
    expect(row.slice(0, 5)).toEqual(['u1', 'c1', 'A B', 'a@b.c', '98450']);
    expect(usersCsv.totalOf({ data: { total: 4, pagination: { total: 4 } } })).toBe(4);
  });
});
