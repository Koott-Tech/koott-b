/**
 * A small Excel file (.xlsx) from plain rows (story 5.3, criterion 3). An .xlsx is a zip of a few XML
 * files; Node's own zlib makes it, so no package is needed for the one report that has to be Excel.
 *
 *   workbook([{ name, widths: [36, 16], rows: [{ height, cells: [{ text, style }] }] }], styles)  a Buffer
 *
 * `rows` may hold null for an empty row. A style is { size, bold, italic, color, fill } ('244C43').
 * Every cell is written as text, so nothing in it can act as a formula.
 */
const zlib = require('zlib');

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org';
const MAIN = `${NS}/spreadsheetml/2006/main`;
const PACKAGE = `${NS}/package/2006`;
const OFFICE = `${NS}/officeDocument/2006/relationships`;

// XML 1.0 has no place for these characters, not even escaped.
const xml = (text) => String(text ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const column = (i) => String.fromCharCode(65 + i); // up to 26 columns

/** The files as one zip. The date in it is fixed: the same rows give the same file. */
function zip(files) {
  const DATE = 0x21; // 1 January 1980
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, content] of files) {
    const raw = Buffer.from(content, 'utf8');
    const packed = zlib.deflateRawSync(raw);
    const path = Buffer.from(name, 'utf8');
    const facts = Buffer.alloc(26); // from "version needed" to "extra length", the same in both headers
    facts.writeUInt16LE(20, 0);
    facts.writeUInt16LE(0x0800, 2); // names are UTF-8
    facts.writeUInt16LE(8, 4); // deflate
    facts.writeUInt16LE(DATE, 8);
    facts.writeUInt32LE(zlib.crc32(raw), 10);
    facts.writeUInt32LE(packed.length, 14);
    facts.writeUInt32LE(raw.length, 18);
    facts.writeUInt16LE(path.length, 22);
    parts.push(Buffer.from('PK\u0003\u0004', 'latin1'), facts, path, packed);
    const more = Buffer.alloc(14);
    more.writeUInt32LE(at, 10);
    list.push(Buffer.from('PK\u0001\u0002', 'latin1'), Buffer.from([20, 0]), facts, more, path);
    at += 4 + facts.length + path.length + packed.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\u0005\u0006', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

function stylesXml(styles) {
  const font = ({ size = 11, bold, italic, color }) => `<font>${bold ? '<b/>' : ''}${italic ? '<i/>' : ''}<sz val="${size}"/><color rgb="FF${color || '000000'}"/><name val="Arial"/><family val="2"/></font>`;
  const fill = (s) => (s.fill
    ? `<fill><patternFill patternType="solid"><fgColor rgb="FF${s.fill}"/><bgColor indexed="64"/></patternFill></fill>`
    : '<fill><patternFill patternType="none"/></fill>');
  const n = styles.length;
  // Excel keeps the first two fills for itself; style 0 is a cell without one.
  return `${HEAD}<styleSheet xmlns="${MAIN}">`
    + `<fonts count="${n + 1}">${font({})}${styles.map(font).join('')}</fonts>`
    + `<fills count="${n + 2}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${styles.map(fill).join('')}</fills>`
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${n + 1}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${styles.map((s, i) => `<xf numFmtId="0" fontId="${i + 1}" fillId="${s.fill ? i + 2 : 0}" borderId="0" xfId="0" applyFont="1" applyFill="1"/>`).join('')}</cellXfs>`
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
}

function sheetXml({ widths = [], rows }, styleNumber) {
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const body = rows.map((row, r) => {
    if (!row) return '';
    const cells = row.cells.map((cell, c) => (cell
      ? `<c r="${column(c)}${r + 1}" s="${styleNumber(cell.style)}"${cell.text === undefined ? '/>' : ` t="inlineStr"><is><t xml:space="preserve">${xml(cell.text)}</t></is></c>`}`
      : '')).join('');
    return `<row r="${r + 1}"${row.height ? ` ht="${row.height}" customHeight="1"` : ''}>${cells}</row>`;
  }).join('');
  return `${HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${body}</sheetData></worksheet>`;
}

/** @param {object} styles  { name: { size, bold, italic, color, fill } }, the names cells use */
function workbook(sheets, styles = {}) {
  const names = Object.keys(styles);
  const styleNumber = (name) => names.indexOf(name) + 1;
  const each = (fn) => sheets.map((s, i) => fn(s, i + 1)).join('');
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>${each((s, n) => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="${type}.worksheet+xml"/>`)}</Types>`],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${OFFICE}"><sheets>${each((s, n) => `<sheet name="${xml(s.name)}" sheetId="${n}" r:id="rId${n}"/>`)}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${each((s, n) => `<Relationship Id="rId${n}" Type="${OFFICE}/worksheet" Target="worksheets/sheet${n}.xml"/>`)}<Relationship Id="rId${sheets.length + 1}" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', stylesXml(names.map((k) => styles[k]))],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s, styleNumber)]),
  ]);
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

module.exports = { workbook, XLSX_TYPE };
