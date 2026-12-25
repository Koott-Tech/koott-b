/**
 * Story 5.9, part g: a database error can repeat the row it refused, with the names, notes and
 * addresses in it. utils/redact.js hides the values and keeps the names of the columns, on every
 * way into the log. Everybody here is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const fake = require('./support/fakeSupabase.cjs');
const { LIMITS, redactText, redactValue } = require('../utils/redact');
const logger = require('../utils/logger');
const observability = require('../utils/observability');
const auditLogger = require('../utils/auditLogger');

const ROW = 'Failing row contains (7f3e, Zebulon, "says (often) hello). Quillfeather", null, {"a": 1}).';
const HIDDEN_ROW = 'Failing row contains ([redacted]).';

it.each([
  [ROW, HIDDEN_ROW],
  [`before: ${ROW} after`, `before: ${HIDDEN_ROW} after`],
  ['Failing row contains (Zebulon :), likes ).), Quillfeather).', HIDDEN_ROW],
  ['Failing row contains (Zebulon,\nQuillfeather).', HIDDEN_ROW],
  ['Failing row contains (Zebulon, Quill', 'Failing row contains ([redacted]'],
  ['Failing row contains (', 'Failing row contains ([redacted]'],
  ['Key (first_name)=(Zebulon) already exists.', 'Key (first_name)=([redacted]) already exists.'],
  ['Key (first_name, last_name)=(Zebulon, Quillfeather) already exists.', 'Key (first_name, last_name)=([redacted]) already exists.'],
  ['Key (lower(first_name::text))=(zebulon) is duplicated.', 'Key (lower(first_name::text))=([redacted]) is duplicated.'],
  ['Key (name)=(Zebulon) is not present in table "clients".', 'Key (name)=([redacted]) is not present in table "clients".'],
  ['Key (name)=(Zebulon) is still referenced from table "clients".', 'Key (name)=([redacted]) is still referenced from table "clients".'],
  ['Key (name)=(Zebulon (the ) already exists). one) already exists.', 'Key (name)=([redacted]) already exists.'],
  ['Key (a, b)=(Zebulon, 1) conflicts with existing key (a, b)=(Quillfeather, 2).', 'Key (a, b)=([redacted]) conflicts with existing key (a, b)=([redacted]).'],
  ['Key (name)=(Zebu', 'Key (name)=([redacted]'],
])('%j', (text, shown) => {
  expect(redactText(text)).toBe(shown);
  expect(redactText(shown)).toBe(shown); // a line passes here twice
});

it.each([
  'duplicate key value violates unique constraint "clients_email_key"',
  'null value in column "first_name" of relation "clients" violates not-null constraint',
  'Key (a) was pressed', 'They (both) agreed.', 'x ey ( y', 'Failing row',
])('stays as it is: %s', (text) => {
  expect(redactText(text)).toBe(text);
});

it('a value cut at the limit of a log text: nothing behind an earlier end of a row stays', () => {
  const text = `Failing row contains (1, note). Zebulon ${'word '.repeat(LIMITS.text)}`;
  expect(redactText(text)).toMatch(/^Failing row contains \(\[redacted\]\[cut: \d+ characters, too long to check\]$/);
  expect(redactText(redactText(text))).toBe(redactText(text));
  const long = JSON.stringify(redactValue({ a: text, b: text, c: text, d: text, status: 502 }));
  expect(long).not.toContain('Zebulon');
  expect(long).toContain('"status":502');
});

it('takes under 10 ms on the longest text, whatever it is made of', () => {
  ['Failing row contains (', 'Key (', 'Key (a)=(', 'Key (a)=(b) already exists. ', ')=(', ').', `${ROW} `, `${HIDDEN_ROW} `, 'ey ()=('].forEach((unit) => {
    const text = unit.repeat(LIMITS.text / unit.length);
    const ms = Math.min(...[1, 2, 3, 4, 5].map(() => { const from = performance.now(); redactText(text); return performance.now() - from; }));
    expect([unit, ms < 10]).toEqual([unit, true]);
  });
});

describe('every way into the log', () => {
  const plain = () => ({ code: '23514', message: 'new row violates check constraint "x"', details: ROW, hint: null });
  const thrown = () => Object.assign(new Error(ROW, { cause: new Error(ROW) }), { code: '23514', details: ROW, detail: ROW });
  const both = () => { const e = plain(); return { ...e, details: 'Key (name)=(Zebulon) already exists.', again: e }; };
  const WAYS = {
    'logger, as err': (e) => logger.error({ err: e }, 'failed'),
    'logger, under another name': (e) => logger.warn({ list: [{ dbError: e }] }, 'failed'),
    'logger, alone': (e) => logger.error(e),
    'logger, in the message': (e) => logger.error('failed %s %o', e.details, e),
    'console, alone': (e) => console.error(e),
    'console, behind a text': (e) => console.error('failed:', e, 'for', 's-1'),
    'console, two of them': (e) => console.error('failed:', e, e),
    'console, its text': (e) => console.error(`failed: ${e.details}`, e.message),
    'console, as JSON': (e) => console.error('failed:', JSON.stringify(e, null, 2)),
    'the report of an error': (e) => observability.captureException(e, { cause: e }),
    'an unhandled rejection': (e) => observability.handleUnhandledRejection(e),
    'the audit record that could not be saved': async (e) => {
      fake.reset({});
      fake.failNext('audit_logs', 'insert', e);
      await auditLogger.logAction({ userId: 'u-1', userRole: 'admin', action: 'X', resource: 'x', details: {} });
    },
  };
  let before;
  beforeEach(() => { before = process.env.ERROR_TRACKING; process.env.ERROR_TRACKING = 'on'; });
  afterEach(() => { if (before === undefined) delete process.env.ERROR_TRACKING; else process.env.ERROR_TRACKING = before; });

  it.each(Object.entries(WAYS))('%s', async (_, write) => {
    for (const make of [plain, thrown, both]) {
      const cap = logger.capture();
      logger.installConsoleBridge();
      try { await write(make()); } finally { logger.removeConsoleBridge(); cap.restore(); }
      expect(cap.lines.length).toBeGreaterThan(0);
      expect(cap.text()).not.toMatch(/Zebulon|Quillfeather|often/);
    }
  });

  it('the code, the message and what stands beside them stay', () => {
    const cap = logger.capture();
    logger.installConsoleBridge();
    try { console.error('failed:', plain(), 'for', 's-1'); } finally { logger.removeConsoleBridge(); cap.restore(); }
    expect(cap.lines[0].msg).toBe(`failed: { code: '23514', message: 'new row violates check constraint "x"', details: '${HIDDEN_ROW}', hint: null } for s-1`);
  });
});
