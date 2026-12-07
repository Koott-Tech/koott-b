/**
 * CSV export for admin list endpoints (admin redesign S2.1).
 *
 * The same endpoint answers `?format=csv`: same filters, but the whole filtered set rather
 * than one page. The list handler itself is called page by page in-process (utils/innerCall),
 * so the export can never drift from what the table shows, and every page is written to the
 * response as soon as it arrives (no full copy in memory).
 *
 *   router.get('/users', csvOr(adminController.getAllUsers, usersCsv), adminController.getAllUsers)
 *
 * Wire format: UTF-8 with a BOM (so Excel reads ₹ and names right), CRLF line ends, a header
 * row, then one row per record. Headers: Content-Type text/csv, Content-Disposition attachment
 * with a dated file name, X-Total-Count (rows the filter matched) and X-Export-Truncated
 * ('true' when the set was larger than MAX_ROWS and only the first MAX_ROWS were written).
 *
 * Cells are quoted when they hold a quote, comma or line break; quotes are doubled. A text
 * cell starting with = + - @ (or tab / CR) gets a leading ' so a spreadsheet never runs it as
 * a formula (CSV injection). Numbers are written as numbers.
 *
 * One export is one request, so it costs one hit of the /api/admin rate limit however many
 * pages it reads. Nothing here logs row contents.
 */
const { innerCall } = require('./innerCall');

const PAGE_SIZE = 500;
const MAX_ROWS = 20000;

const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV cell. */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  let s = value instanceof Date ? value.toISOString() : (typeof value === 'object' ? JSON.stringify(value) : String(value));
  if (FORMULA_START.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** One CSV line (with its CRLF). */
const csvLine = (values) => `${values.map(csvCell).join(',')}\r\n`;

/** 'bookings' → 'bookings-2026-12-07.csv' (IST date). */
function csvFilename(base, now = Date.now()) {
  const day = new Date(now + 330 * 60 * 1000).toISOString().slice(0, 10);
  return `${String(base).replace(/[^a-z0-9-]+/gi, '-')}-${day}.csv`;
}

/**
 * Stream the whole filtered list as CSV.
 *   handler   the list endpoint (req, res) → res.json({ success, data })
 *   columns   [{ header, value: (row) => any }]
 *   rowsOf    (body) → the page's rows
 *   totalOf   (body) → how many rows the filter matched (optional; null when unknown)
 *   filename  base name, e.g. 'bookings'
 *   paged     false for a list that has no paging and answers its whole set at once: it is
 *             called once, without page/limit, and every row it gives is written (up to
 *             maxRows). X-Total-Count is then totalOf, or the row count.
 */
async function streamCsv(req, res, { handler, columns, rowsOf, totalOf = () => null, filename, pageSize = PAGE_SIZE, maxRows = MAX_ROWS, paged = true }) {
  const baseQuery = { ...req.query };
  delete baseQuery.format;
  if (!paged) { delete baseQuery.page; delete baseQuery.limit; }
  const pageOf = (page) => innerCall(handler, req, { query: paged ? { ...baseQuery, page: String(page), limit: String(pageSize) } : { ...baseQuery } });

  // The first page decides: an error is answered as the list would answer it.
  let page = 1;
  let answer = await pageOf(page);
  if (answer.status >= 400 || !answer.body || answer.body.success === false) {
    return res.status(answer.status >= 400 ? answer.status : 500).json(answer.body || { success: false, message: 'Export failed' });
  }
  let t = totalOf(answer.body);
  if (!paged && (t == null || t === '')) t = (rowsOf(answer.body) || []).length;
  const total = t == null || t === '' || !Number.isFinite(Number(t)) ? null : Number(t);

  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${csvFilename(filename)}"`);
  res.setHeader('Cache-Control', 'no-store');
  if (total !== null) res.setHeader('X-Total-Count', String(total));
  res.setHeader('X-Export-Truncated', total !== null && total > maxRows ? 'true' : 'false');
  res.write(`﻿${csvLine(columns.map((c) => c.header))}`);

  let written = 0;
  const seen = new Set(); // a row moved between pages mid-export is written once
  try {
    for (;;) {
      const rows = rowsOf(answer.body) || [];
      let chunk = '';
      for (const row of rows) {
        if (written >= maxRows) break;
        const key = row && row.id != null ? String(row.id) : null;
        if (key) { if (seen.has(key)) continue; seen.add(key); }
        chunk += csvLine(columns.map((c) => c.value(row)));
        written += 1;
      }
      if (chunk) res.write(chunk);
      const done = !paged || rows.length < pageSize || written >= maxRows || (total !== null && page * pageSize >= total);
      if (done) break;
      page += 1;
      answer = await pageOf(page);
      if (answer.status >= 400 || !answer.body || answer.body.success === false) {
        // Headers are gone: end the file early rather than send a half-row.
        console.error('[csvExport] a later page failed:', filename, 'page', page, 'status', answer.status);
        break;
      }
    }
  } catch (e) {
    console.error('[csvExport] export failed:', filename, e && (e.code || e.message));
  }
  res.end();
  return undefined;
}

/** Route middleware: `?format=csv` streams the CSV, anything else goes to the next handler. */
const csvOr = (handler, spec) => (req, res, next) => {
  if (String(req.query.format || '').toLowerCase() !== 'csv') return next();
  return streamCsv(req, res, { handler, ...spec }).catch((e) => {
    console.error('[csvExport]', e && (e.code || e.message));
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Export failed' });
    else res.end();
  });
};

module.exports = { csvCell, csvLine, csvFilename, streamCsv, csvOr, PAGE_SIZE, MAX_ROWS };
