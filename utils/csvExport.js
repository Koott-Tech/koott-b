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
 * Rows come and go while a file is written. Each page therefore starts at the end of the one
 * before: its first row must be there already, else rows may have slipped between the two and it
 * is asked again from further back. A row that is gone by then is not in the file. Where rows may
 * be missing (a page that fails, more rows than MAX_ROWS in a list without a total) the last line
 * says that the file is not complete: by then its headers are sent.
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

const NOT_COMPLETE = 'THIS FILE IS NOT COMPLETE: rows are missing. Please export it again.';
/** How far a page reaches back over the one before; more when rows went meanwhile. */
const REACH_BACK = [1, 50, 200];

/**
 * The page (number and size, all that a list takes) that goes on from row `at` and starts at
 * least `back` rows before it. Pages too small for that simply follow each other.
 */
function pageFrom(at, back, pageSize) {
  const before = Math.max(1, Math.ceil((at - back) / pageSize));
  const limit = Math.floor((at - back) / before);
  if (limit > 0 && (before + 1) * limit > at) return { page: before + 1, limit, end: (before + 1) * limit, overlaps: true };
  const page = Math.floor(at / pageSize) + 1;
  return { page, limit: pageSize, end: page * pageSize, overlaps: false };
}

/** What tells rows apart; a client without a login has no id of its own in the list of users. */
const keyOf = (row) => (row && (row.id ?? row.client_id) != null ? `${row.id ?? ''}|${row.client_id ?? ''}` : null);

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
  const exportMemo = {}; // what a list wants to keep between the pages of one export
  const pageOf = ({ page, limit }) => innerCall(handler, req, { exportMemo, query: paged ? { ...baseQuery, page: String(page), limit: String(limit) } : { ...baseQuery } });
  const failed = (a) => a.status >= 400 || !a.body || a.body.success === false;

  // The first page decides: an error is answered as the list would answer it.
  let at = pageFrom(0, 0, pageSize);
  let answer = await pageOf(at);
  if (failed(answer)) {
    return res.status(answer.status >= 400 ? answer.status : 500).json(answer.body || { success: false, message: 'Export failed' });
  }
  let t = totalOf(answer.body);
  if (!paged && (t == null || t === '')) t = (rowsOf(answer.body) || []).length;
  const asTotal = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
  const total = asTotal(t);

  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${csvFilename(filename)}"`);
  res.setHeader('Cache-Control', 'no-store');
  if (total !== null) res.setHeader('X-Total-Count', String(total));
  res.setHeader('X-Export-Truncated', total !== null && total > maxRows ? 'true' : 'false');
  res.write(`﻿${csvLine(columns.map((c) => c.header))}`);

  const seen = new Set(); // a row moved between pages mid-export is written once
  /** The page after `at`, or null when rows may be missing between the two. */
  const nextPage = async (keyed) => {
    const { end } = at;
    for (const back of keyed ? REACH_BACK : [end]) { // back to the very start: no overlap
      at = pageFrom(end, back, pageSize);
      const next = await pageOf(at);
      if (failed(next)) { // a page past the end of a list that got shorter is an error too: ask from further back
        console.error('[csvExport] a later page failed:', filename, 'page', at.page, 'status', next.status);
        continue;
      }
      const [first] = rowsOf(next.body) || [];
      if (!at.overlaps || (first && seen.has(keyOf(first)))) return next;
    }
    console.error('[csvExport] rows may be missing:', filename, 'page', at.page);
    return null;
  };

  let written = 0;
  let complete = false;
  try {
    while (answer) {
      const rows = rowsOf(answer.body) || [];
      let chunk = '';
      let left = 0;
      for (const row of rows) {
        const key = keyOf(row);
        if (key && seen.has(key)) continue;
        if (written >= maxRows) { left += 1; continue; }
        if (key) seen.add(key);
        chunk += csvLine(columns.map((c) => c.value(row)));
        written += 1;
      }
      if (chunk) res.write(chunk);
      // A short page is the last one only where the list has no total: one of its rows may be gone.
      const now = asTotal(totalOf(answer.body));
      const last = !paged || (now === null ? rows.length < at.limit : at.end >= now);
      if (last || written >= maxRows) { complete = last && !left; break; }
      answer = await nextPage(rows.every(keyOf));
    }
  } catch (e) {
    console.error('[csvExport] export failed:', filename, e && (e.code || e.message));
  }
  const saidAbove = total !== null && total > maxRows && written >= maxRows; // X-Export-Truncated
  if (!complete && !saidAbove) res.write(csvLine([NOT_COMPLETE]));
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
