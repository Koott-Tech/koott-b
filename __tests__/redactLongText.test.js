/**
 * Story 5.9, criteria 2, 3 and 6, for the log and audit redaction (utils/redact.js and
 * utils/auditLogger.js). A visitor can put a long value in a log line, and Node answers nobody
 * else while the line is made. Here:
 *
 *   - every pattern in the two files is in PATTERNS with its worst text, and takes under 10 ms on
 *     it and on made-up long texts, at 10,000 and 40,000 characters. A new pattern without an
 *     entry fails and is named by file and line; so does one that is slow whatever its entry says.
 *   - one whole value (many fields, nested lists, long keys, errors) is under 10 ms too.
 *   - the short facts beside a long value (a status, a code, a time) stay in the line.
 *   - an email address, a phone number and a token never appear, wherever a text is cut.
 *   - texts and values of normal length give the lines they gave before
 *     (fixtures/redactLines.json, written with the code before the change; two lines were
 *     made anew: an address written with %40, and one that is a field's name).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const { read } = require('./support/envTestKit.cjs');
const { regexLiterals, hiddenPatterns } = require('./support/regexScan.cjs');
const fake = require('./support/fakeSupabase.cjs');
const lines = require('./fixtures/redactLines.json');
const { LIMITS, SENSITIVE_WORDS, isSensitiveKey, redactText, redactValue, joinsSecret } = require('../utils/redact');
const logger = require('../utils/logger');
const auditLogger = require('../utils/auditLogger');

const FILES = ['utils/redact.js', 'utils/auditLogger.js'];
const LENGTHS = [10000, 40000];
const LIMIT_MS = 10;

const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

/**
 * The best of up to five runs, in processor time of this thread. A pattern or a loop is nothing but such
 * time, so none of it is missed; what other programs take from the machine meanwhile does not count.
 */
function bestMs(run) {
  let best = Infinity;
  for (let i = 0; i < 5 && (i < 2 || best >= LIMIT_MS); i += 1) {
    const start = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(start);
    best = Math.min(best, (user + system) / 1000);
  }
  return best;
}
const msOf = (re, text) => bestMs(() => text.replace(re, ''));

// Pattern → its worst text at a length. How each was chosen: the text that makes the pattern
// start as often as it can, read as far as it can each time, and fail at the end.
const IP = String.raw`^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$`;
const PATTERNS = {
  [String.raw`([a-z0-9])([A-Z])`]: (n) => fill('aA', n),
  [String.raw`[^a-z0-9]+`]: (n) => fill('-', n),
  [String.raw`[^a-z0-9]`]: (n) => fill('-', n),
  [String.raw`password|passwd|pwd|secret|token|authorization|cookie|otp|phone|mobile|whatsapp|email|credential|apikey|signature`]: (n) => fill('authorizatio', n),
  [String.raw`^(err|error|cause)$`]: (n) => fill('error', n),
  [String.raw`[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?`]: (n) => fill('a@a.', n),
  [String.raw`\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*`]: (n) => `Bearer${fill(' ', n - 6)}`,
  [String.raw`\beyJ[A-Za-z0-9_-]{5,}(\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*)?`]: (n) => fill('eyJ-', n),
  [String.raw`(?<![\w.:/-])\+?\d(?:[ -]?\d){9,14}(?![\w:]|[./-]\w)`]: (n) => fill('1 ', n - 1) + 'a',
  [String.raw`[A-Za-z0-9._%+\-@~/=]`]: (n) => fill('!', n), // given one character at a time
  [String.raw`[\d\s+-]`]: (n) => fill('!', n), // given one character at a time
  [String.raw`^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$`]: (n) => `a@${fill('.', n - 3)}@`,
  [String.raw`(meet\.google\.com\/)[a-z0-9-]+`]: (n) => fill('meet.google.com/', n),
  [String.raw`(%(?:25)*40)`]: (n) => `%${fill('25', n - 1)}`,
  [String.raw`^[A-Za-z0-9.-]+\.[A-Za-z]{2,}`]: (n) => fill('a.', n),
  [String.raw`[@%\s]|\d(?:-?\d){9}|eyJ`]: (n) => fill('1-1-1-1-1-1-1-1-1-a', n),
  [String.raw`([?&](?:search|query|q|name|term)=)[^&#]*`]: (n) => fill('?q', n),
  [String.raw`^(?:first|last|full|display|client|user|patient|psychologist|therapist|employee|staff|customer|reviewer|author|lead|person|file|original)_?name$|^(?:search|query|q|term)$`]: (n) => fill('original_', n),
  [String.raw`\s`]: (n) => fill('!', n), // given one character at a time
  [String.raw`%[sdifjoOc]`]: (n) => fill('%', n),
  [IP]: (n) => fill('1', n),
};

/** Long texts tried on every pattern, whatever its entry says is worst: every pair of these pieces
 *  and of the pattern's own signs, after some starts and before some ends. */
const PIECES = ['a', 'A', '1', ' ', '.', '@', '-', '_', '/', '=', '!', '\n', 'eyJ', 'Bearer', 'a@'];
function* longTexts(re, length) {
  const pieces = [...new Set([...PIECES, ...(re.source.match(/[^\w\s\\[\]]/g) || [])])];
  for (const start of ['', 'a@', 'Bearer', 'eyJaaaaa.']) {
    for (const a of pieces) for (const b of ['', ...pieces]) for (const end of ['', '@', ' ']) yield start + fill(a + b, length) + end;
  }
}
const slowestOn = (re, length) => {
  let worst = { ms: 0, text: '' };
  for (const text of longTexts(re, length)) {
    const ms = msOf(re, text);
    if (ms > worst.ms) worst = { ms, text: text.slice(0, 30) };
    if (ms >= LIMIT_MS) break;
  }
  return worst;
};

const inFiles = FILES.flatMap((file) => regexLiterals(read(file)).map((p) => ({ ...p, at: `${file}:${p.line}` })));

describe('every pattern of the log and audit redaction', () => {
  it('has an entry in PATTERNS with its worst text', () => {
    expect(inFiles.filter((p) => !PATTERNS[p.pattern]).map((p) => `${p.at} /${p.pattern}/${p.flags}`)).toEqual([]);
    expect(Object.keys(PATTERNS).filter((known) => !inFiles.some((p) => p.pattern === known))).toEqual([]);
  });

  it('is written as /.../, where this test can read it', () => {
    expect(FILES.flatMap((file) => hiddenPatterns(read(file)).map((l) => `${file}:${l.line} ${l.text}`))).toEqual([]);
  });

  it.each(inFiles.map((p) => [`${p.at} /${p.pattern}/${p.flags}`, p]))('takes under 10 ms: %s', (_, p) => {
    const re = new RegExp(p.pattern, p.flags);
    if (PATTERNS[p.pattern]) LENGTHS.forEach((n) => expect(msOf(re, PATTERNS[p.pattern](n))).toBeLessThan(LIMIT_MS));
    const slowest = slowestOn(re, 10000);
    if (slowest.ms >= LIMIT_MS) throw new Error(`${p.at} takes ${slowest.ms.toFixed(0)} ms on 10,000 characters of ${JSON.stringify(slowest.text)}...`);
  });

  it('the check finds the slow patterns that were here, without being told their worst text', () => {
    [
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
      /\s*(AM|PM)/,
      /<[^>]*>/g,
    ].forEach((re) => expect(slowestOn(re, 10000).ms).toBeGreaterThan(LIMIT_MS));
  });

  it('the scan reads patterns in code only, and sees one made another way', () => {
    const src = ['// /a/', "const s = '/b/' + `/c/ ${x.replace(/d\\/[/]/g, '')}`;", 'const n = 4 / 2 / 1;', 'return /e/i.test(s);'].join('\n');
    expect(regexLiterals(src)).toEqual([{ pattern: 'd\\/[/]', flags: 'g', line: 2 }, { pattern: 'e', flags: 'i', line: 4 }]);
    expect(hiddenPatterns("a;\nnew RegExp('x');\ns.match('y');\n// RegExp('z')").map((l) => l.line)).toEqual([2, 3]);
  });
});

const failedAudit = (details, over = {}) => {
  fake.reset({});
  fake.failNext('audit_logs', 'insert', { code: 'XX000', message: 'refused (test)' });
  return auditLogger.logAction({ userId: 'u-1', userRole: 'admin', action: 'LOGIN_SUCCESS', resource: 'x', details, ...over });
};
/** The console-only audit record: what utils/auditLogger.js writes when the row cannot be saved. */
async function auditLine(details, over) {
  const said = [];
  const error = jest.spyOn(console, 'error').mockImplementation((...args) => { said.push(args); });
  try {
    await failedAudit(details, over);
  } finally {
    error.mockRestore();
  }
  return JSON.parse(said.find(([label]) => String(label).includes('Audit log (console only'))[1]);
}
/** One log line, as the server writes it: through the console bridge. */
function logLine(...args) {
  const cap = logger.capture();
  logger.installConsoleBridge();
  try { console.log(...args); } finally { logger.removeConsoleBridge(); cap.restore(); }
  return cap.lines[0];
}

/** The same record as the server's log holds it: every line, through the console bridge. */
async function auditLog(details, over) {
  const cap = logger.capture();
  logger.installConsoleBridge();
  try { await failedAudit(details, over); } finally { logger.removeConsoleBridge(); cap.restore(); }
  return cap.text();
}

describe('one whole line is bounded', () => {
  const long = fill('a@', 1000000);
  const nested = (depth, width) => (depth ? Array.from({ length: width }, () => ({ note: 'x', list: nested(depth - 1, width) })) : 'leaf');
  const failure = () => {
    const err = new Error(long, { cause: new Error(long) });
    err.code = long;
    return { err };
  };
  const VALUES = {
    'one long text': () => ({ note: long }),
    'a long email value': () => ({ user_email: `a@${long.replace(/@/g, 'b')}` }),
    'many long texts': () => Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`note${i}`, fill('eyJ-', 10000)])),
    // "hotpot" holds "otp", so each key is read word by word: the slowest kind that is not sensitive.
    'many fields': () => Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [`someHotpotName${i}`, 'x@y.in 12'])),
    'a long list': () => ({ list: Array.from({ length: 200000 }, () => 'a') }),
    'lists in lists': () => ({ list: nested(4, 15) }),
    'long keys': () => ({ [long]: 1, [fill('aA', 1000000)]: { [long]: 'x' } }),
    'an error with a long message, stack, cause and code': failure,
  };

  it.each(Object.entries(VALUES))('%s: under 10 ms, and no longer than the limits', (_, make) => {
    const value = make();
    expect(bestMs(() => redactValue(value))).toBeLessThan(LIMIT_MS);
    const text = JSON.stringify(redactValue(value));
    expect(text).toMatch(/\[cut: |\[redacted\]/);
    expect(text.length).toBeLessThan(LIMITS.totalText + LIMITS.totalItems * 50);
  });

  it.each(Object.entries(VALUES))('%s, in the audit record', async (_, make) => {
    const value = make();
    let out;
    const took = [];
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      out = await auditLine(value);
      took.push(performance.now() - start);
    }
    // Both lines (the record and the error), as text: more than the redaction alone.
    expect(Math.min(...took)).toBeLessThan(100);
    expect(JSON.stringify(out).length).toBeLessThan(LIMITS.totalText + LIMITS.totalItems * 50);
  });

  it('the limits count every field, at any depth', () => {
    const fields = (n, name) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${name}${i}`, 1]));
    const one = redactValue(fields(LIMITS.totalItems + 1000, 'f'));
    expect(Object.keys(one).length).toBeLessThanOrEqual(LIMITS.totalItems + 1); // with the mark
    expect(one['[cut]']).toBe('[cut: too many values to check]');
    const two = redactValue({ a: fields(2000, 'f'), b: fields(2000, 'f') });
    expect(Object.keys(two.a).length + Object.keys(two.b).length).toBeLessThanOrEqual(LIMITS.totalItems + 2);
  });

  it('the limits count the length of every key', () => {
    const wide = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${fill('k', LIMITS.key - 6)}${i}`, 1]));
    expect(JSON.stringify(redactValue(wide(1000))).length).toBeLessThan(LIMITS.totalText * 1.2);
    expect(JSON.stringify(redactValue({ a: wide(500), b: { c: wide(500) } })).length).toBeLessThan(LIMITS.totalText * 1.2);
  });

  it('a key that takes the last of the room leaves none for its text', () => {
    // 59,990 characters are used, so the key of 200 goes past the limit.
    const value = { a: fill('word ', 20000), b: fill('word ', 20000), c: fill('word ', 19987), [fill('k', 200)]: fill('a ', 9000) };
    expect(JSON.stringify(redactValue(value)).length).toBeLessThan(LIMITS.totalText + 1000);
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`note${i}`, fill('eyJ- ', 10000)]));
    expect(JSON.stringify(redactValue(many)).length).toBeLessThan(LIMITS.totalText * 1.5);
  });

  it('errors share the limits of the value they are in', () => {
    const errors = Array.from({ length: 30 }, () => new Error(fill('word ', 15000)));
    expect(JSON.stringify(redactValue({ errors })).length).toBeLessThan(LIMITS.totalText * 1.2);
  });

  it('says what was cut', () => {
    expect(redactText(`${fill('word ', LIMITS.text)}more`)).toMatch(/word\[cut: 20004 characters, too long to check\]$/);
    expect(redactText(fill('a', 40000))).toBe('[cut: 40000 characters, too long to check]');
    expect(redactValue(Array(LIMITS.totalItems + 5).fill(1)).slice(-2)).toEqual([1, '[cut: too many values to check]']);
    const key = Object.keys(redactValue({ [fill('word ', 300)]: 'secret' }))[0];
    expect(key).toMatch(/^word .*word\[cut: 300 characters, too long to check\]$/);
  });
});

describe('the short facts beside a long value stay in the line', () => {
  const long = fill('word ', 25000);

  it('a console line: before, between and after long texts, lists and objects', () => {
    const { msg } = logLine('Failed:', {
      step: 'lookup', first: long, status: 502, second: long, list: Array(100000).fill('a'), third: { note: long, inner: 'kept' }, code: 'PGRST301', err: { hint: 'none' },
    }, 'attempt', 3);
    ["step: 'lookup'", 'status: 502', "inner: 'kept'", "code: 'PGRST301'", "hint: 'none'", 'attempt 3'].forEach((fact) => expect(msg).toContain(fact));
    expect(msg).toMatch(/first: 'word .*\[cut: 25000 characters, too long to check\]'.*status: 502.*second: 'word /);
    expect(msg.length).toBeLessThanOrEqual(LIMITS.text);
    expect(logLine('Failed:', { first: fill('a', 25000), second: fill('b ', 25000), third: fill('c ', 25000), status: 502 }).msg).toContain('status: 502');
    expect(logLine(`GET ${long}`, 'status:', 502, { code: 'X1' }).msg).toMatch(/^GET word .* status: 502 \{ code: 'X1' \}$/);
  });

  it('fields of a line', () => {
    const cap = logger.capture();
    try {
      logger.warn({ a: long, b: long, c: long, d: { e: long }, status: 502, err: Object.assign(new Error(long), { code: '23505' }) }, 'failed');
    } finally { cap.restore(); }
    expect(cap.lines[0]).toMatchObject({ status: 502, err: { name: 'Error', code: '23505' }, msg: 'failed' });
    expect(cap.lines[0].a).toMatch(/^word .*\[cut: 25000 characters/);
  });

  it.each([
    ['one long note', { note: long }],
    ['many notes', Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`note${i}`, fill('word ', 1000)]))],
    ['a long list', { list: Array(100000).fill('a') }],
    ['signs that JSON writes as six characters', { note: fill('\u0001 ', 25000) }],
  ])('the audit record: %s', async (_, details) => {
    const cap = logger.capture();
    logger.installConsoleBridge();
    try { await failedAudit(details, { ip: '198.51.100.7', userAgent: `Browser ${long}`, endpoint: '/api/x' }); } finally { logger.removeConsoleBridge(); cap.restore(); }
    const { msg } = cap.lines.find((l) => l.msg.includes('Audit log (console only'));
    expect(msg.length).toBeLessThanOrEqual(LIMITS.text);
    const record = JSON.parse(msg.slice(msg.indexOf('{')));
    expect(record).toMatchObject({ user_role: 'admin', action: 'LOGIN_SUCCESS', endpoint: '/api/x', ip_address: '198.51.xxx.xxx', timestamp: expect.stringMatching(/^\d{4}-/) });
    expect(record.user_agent).toMatch(/^Browser word .*\[cut: /);
    expect(JSON.stringify(record.details)).toContain('[cut');
  });

  it('also with a time and a long web address beside them', () => {
    expect(logLine(`GET /x?q=${fill('a', 25000)}`, 502, new Date(0), 1766443210).msg).toMatch(/ 502 1970-01-01T00:00:00.000Z \[redacted\]$/);
    expect(logLine(`${long} 98765`, 'status', 43210).msg).toMatch(/\] status 43210$/);
  });
});

describe('a secret that stands across two parts of a message', () => {
  const long = fill('word ', 25000);
  const calls = [
    ['a number in two parts', [long, '98765432', '10'], ['98765432']],
    ['a number in three parts', [long, '+91', '987654321', '0'], ['987654321']],
    ['a number, its first part at the end of the long text', [`${long} 98765`, 43210, 'end'], ['98765', '43210']],
    ['a number after a sign in a web address', [`${long}?tel=98765`, 43210], ['43210']],
    ['a token after Bearer', [`${long}Bearer`, 'tok_9f8e7d', 'end'], ['tok_9']],
    ['a token at a placeholder', [`${long} Bearer %s`, 'tok_9f8e7d'], ['tok_9']],
    ['a token many blanks after Bearer', [`${long} Bearer${fill(' ', 300)}%s`, 'tok_9f8e7d'], ['tok_9']],
    ['a number at a placeholder', [`${long} tel +91 %s`, '98765 4321'], ['98765', '4321']],
    ['a number after a sign that takes no part', [`100%% ${long} tel +91 %s ${long}`, '98765 4321'], ['98765', '4321']],
    ['an address at two placeholders', [`${long} %s@%s`, 'meera.secret', 'example.com'], ['meera', 'example']],
    ['a long address at two placeholders', [`%s@%s ${long}`, fill('meera.', 200), 'example.com'], ['meera', 'example']],
    ['a token whose start is as long as what is looked at', [`${long} Bearer ${fill('a1B2', 60)}%s`, 'tailtok_9'], ['a1B2', 'tailtok']],
    ['the same with blanks before a short start', [`${long} Bearer${fill(' ', 60)}ab%s`, 'tailtok_9'], ['tailtok']],
    ['a token after thousands of signs that take no part', [`${fill('%% ', 21000)} Bearer %s ${long}`, 'tok_9f8e7d'], ['tok_9']],
    ['a list read as a number', [`${long} tel 98765%d`, [43210]], ['98765', '43210']],
    ['a long token in two parts', [`${long} eyJ${fill('a1B2', 300)}%s`, '.c3D4e5.f6G7'], ['a1B2', 'c3D4']],
    ['a long token whose second part is long', [`${long} %s%s`, 'eyJhbGci', `${fill('a1B2', 300)}.c3D4e5.f6G7`], ['eyJhb', 'a1B2', 'c3D4']],
  ];
  it.each(calls)('%s', (_, args, hidden) => {
    const { msg } = logLine(...args);
    hidden.forEach((piece) => expect(msg).not.toContain(piece));
    expect(msg.replace(/\[cut: \d+ characters, too long to check\]/, '').length).toBeLessThanOrEqual(LIMITS.text);
    expect(msg).toContain('[cut: ');
  });

  it('is found at each place it can be divided, and in any order of the parts', () => {
    ['zebulon.quill@host9.example.org', '9876543210', 'eyJhbGciOiJ9.eyJ1c2VySWQi.c2lnbmF0dXJl'].forEach((secret) => {
      for (let at = 1; at < secret.length; at += 1) {
        const [a, b] = [secret.slice(0, at), secret.slice(at)];
        [[`${long} %s%s`, a, b], [`%s%s ${long}`, a, b], ['%s%s', `${long} ${a}`, `${b} ${long}`]].forEach((args) => {
          const { msg } = logLine(...args);
          [a, b].filter((half) => half.length > 3).forEach((half) => expect(msg).not.toContain(half));
        });
      }
    });
  });

  it('is taken for granted when there are too many parts to look at', () => {
    expect(joinsSecret(Array(10000).fill('ab '), (parts) => parts.join(' '))).toBe(true);
    expect(joinsSecret(Array(100).fill('ab '), (parts) => parts.join(' '))).toBe(false);
  });

  it('a value that JSON cannot write does not make the log call throw', () => {
    expect(() => logLine(`a%s@b.co %s %j ${long}`, 'x', 1, {})).not.toThrow();
    expect(() => logLine(`a%s@b.co %j ${long}`, 1n, {})).not.toThrow();
  });

  it('takes no longer for a visitor\'s text full of blanks or signs', () => {
    [' ', '%', '%%', '\u0001', 'a', '1 '].forEach((unit) => {
      expect(bestMs(() => joinsSecret([fill(unit, 1e6), 'a', fill(unit, 1e6)], (parts) => parts.join(' ')))).toBeLessThan(LIMIT_MS);
    });
  });
});

describe('an address in the two places it was still read', () => {
  it.each([
    ['?email=zebulon%40example.com&page=2', '?email=[redacted]&page=2'],
    ['/reset?to=zebulon.q%2B1%40mail.example.org#top', '/reset?to=[redacted]#top'],
    ['twice written: zebulon%2540example.com', 'twice written: [redacted]'],
    ['a%40b.co and c%40d.in', '[redacted] and [redacted]'],
    ['40% of 100%40', '40% of 100%40'],
    ['x%40localhost', 'x%40localhost'],
    ['%40example.com', '%40example.com'],
  ])('written as a web address writes it: %s', (text, shown) => {
    expect(redactText(text)).toBe(shown);
  });

  it('as the name of a field, at any depth; two of them stay two', () => {
    const out = redactValue({ list: [{ 'zebulon@example.com': 1, 'quill%40example.com': 2, '[redacted]': 3, plain: 4 }], 'tel +91 98765 43210': true });
    expect(out).toEqual({ list: [{ '[redacted]': 1, '[redacted] 2': 2, '[redacted] 3': 3, plain: 4 }], 'tel [redacted]': true });
    expect(JSON.stringify(logLine('by address', { 'zebulon@example.com': 1 }))).not.toContain('zebulon');
  });

  it('names that hold no address stay as they are', () => {
    const value = { '2026-12-11': 1, 'a b': 2, '10:00': 3, 'x-request-id': 4, constructor: 5 };
    expect(redactValue(value)).toEqual(value);
  });

  it('ten thousand addresses as names take under 10 ms', () => {
    const value = Object.fromEntries(Array.from({ length: 10000 }, (_, i) => [`z${i}@example.com`, 1]));
    expect(bestMs(() => redactValue(value))).toBeLessThan(LIMIT_MS);
  });
});

describe('no personal data gets through, wherever the text is cut', () => {
  const SECRETS = {
    email: 'zebulon.quill@host9.example.org',
    phone: '+91 98765 43210',
    'bare phone': '9876543210',
    bearer: 'Bearer tok_9f8e7d/6c5b4a+3210',
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1LTEifQ.c2lnbmF0dXJlLXZhbHVl',
  };
  // Every piece of 4 characters that is not in the word "Bearer" (which stays) or blank.
  const piecesOf = (secret) => {
    const bare = secret.replace('Bearer ', '');
    return Array.from({ length: bare.length - 3 }, (_, i) => bare.slice(i, i + 4));
  };
  const expectNoPiece = (text, secret, at) => {
    const seen = piecesOf(secret).filter((piece) => text.includes(piece));
    if (seen.length) throw new Error(`"${seen[0]}" got through, value at ${at}`);
  };
  // Fillers share no 4 characters with a secret or with the mark's length.
  const FILLERS = ['&? ', 'zz zz, '];

  describe.each(Object.entries(SECRETS))('%s', (_, secret) => {
    it('at the start, in the middle and at the end of a long text', async () => {
      for (const filler of FILLERS) {
        for (const length of [15000, 30000, 60000]) {
          const half = fill(filler, length / 2);
          const text = `${secret} ${half} ${secret} ${half} ${secret}`;
          [redactText(text), JSON.stringify(redactValue({ a: [{ note: text }] })), JSON.stringify(logLine('said', text, { text }))]
            .forEach((out) => expectNoPiece(out, secret, 'start, middle, end'));
        }
      }
      const text = (n) => `${secret} ${fill('&? ', n)} ${secret} ${fill('&? ', n)} ${secret}`;
      expectNoPiece(JSON.stringify(await auditLine({ note: text(30000) }, { userAgent: text(30000), endpoint: text(30000) })), secret, 'audit');
      for (const n of [100, 5000, 30000]) expectNoPiece(await auditLog({ note: text(n) }, { userAgent: text(n) }), secret, 'audit log');
    });

    it('across the cut of a text made shorter to keep the facts beside it', () => {
      // Room is made in steps, so the cut is looked for along the whole text.
      for (let at = 0; at < 10000; at += 7) {
        const text = `${fill('&? ', at)} ${secret} ${fill('&? ', 25000)}`;
        // The count in the mark is not a piece of the number.
        expectNoPiece(logLine(text, { b: text, status: 502 }).msg.replace(/\[cut: \d+/g, '[cut: '), secret, at);
      }
    });

    it('across the cut of a text, a key and a whole value', () => {
      for (const filler of FILLERS) {
        for (let back = -2; back <= secret.length + 3; back += 1) {
          const place = (max) => `${fill(filler, max - back - 1)} ${secret} ${filler}`;
          expectNoPiece(redactText(place(LIMITS.text) + fill(filler, 50)), secret, back);
          expectNoPiece(JSON.stringify(redactValue({ [place(LIMITS.key) + filler]: 1 })), secret, back);
          // The fourth text is cut by what is left for the whole value, not by its own limit.
          const used = [18000, 18000, 18000].map((n) => fill(filler, n));
          const left = LIMITS.totalText - 54000 - 4 * 'x0'.length;
          expectNoPiece(JSON.stringify(redactValue({ x0: used[0], x1: used[1], x2: used[2], x3: place(left) })), secret, back);
        }
      }
    });
  });

  it('in an error: message, stack, cause and code', () => {
    Object.values(SECRETS).forEach((secret) => {
      const message = `${secret} ${fill('&? ', 30000)} ${secret}`;
      const err = new Error(message, { cause: new Error(message) });
      err.code = message;
      expectNoPiece(JSON.stringify(redactValue({ err })), secret, 'error');
      expectNoPiece(JSON.stringify(logLine('failed', err)), secret, 'error line');
    });
  });

  it('the value of a key too long to read is not shown', async () => {
    const key = `${fill('x', 300)}_password`;
    expect(JSON.stringify(redactValue({ [key]: 'Hunter2-Secret' }))).not.toContain('Hunter2');
    expect(JSON.stringify(await auditLine({ [key]: 'Hunter2-Secret' }))).not.toContain('Hunter2');
  });
});

describe('normal length: the same lines as before the change', () => {
  it('every sensitive word is found, alone and inside a key', () => {
    expect(SENSITIVE_WORDS.size).toBeGreaterThan(20);
    SENSITIVE_WORDS.forEach((w) => {
      [w, w.toUpperCase(), `my_${w}`, `user${w[0].toUpperCase()}${w.slice(1)}`, `x-${w}-y`].forEach((key) => expect([key, isSensitiveKey(key)]).toEqual([key, true]));
    });
    ['hotpot', 'secretary', 'tokenize', 'status'].forEach((key) => expect([key, isSensitiveKey(key)]).toEqual([key, false]));
  });

  it.each(lines.texts.map((r) => [r.text.slice(0, 60), r]))('text: %j', async (_, row) => {
    expect(redactText(row.text)).toBe(row.log);
    expect((await auditLine({ t: row.text })).details).toEqual({ t: row.audit });
  });

  it.each(lines.values.map((r) => [JSON.stringify(r.value).slice(0, 60), r]))('value: %s', async (_, row) => {
    expect(JSON.stringify(redactValue(row.value))).toBe(JSON.stringify(row.log));
    expect(JSON.stringify((await auditLine(row.value)).details)).toBe(JSON.stringify(row.audit));
  });

  it('values keep gaps, dates, buffers, loops and depth as they were', () => {
    const loop = { a: 1 };
    loop.self = loop;
    // eslint-disable-next-line no-sparse-arrays
    expect(redactValue([1, , undefined, new Date(0), Buffer.from('abc'), loop])).toEqual([1, , undefined, new Date(0), '[buffer 3 bytes]', { a: 1, self: '[circular]' }]);
    expect(1 in redactValue([1, , 2])).toBe(false);
    const cause = new Error('inner meera@example.com');
    expect(redactValue({ err: Object.assign(new Error('x', { cause }), { status: 502 }) }).err)
      .toEqual({ name: 'Error', message: 'x', stack: expect.stringContaining('Error: x'), status: 502, cause: { name: 'Error', message: 'inner [redacted]' } });
  });

  it('the largest text and value inside the limits are not cut', () => {
    const text = fill('word ', LIMITS.text);
    expect(redactText(text)).toBe(text);
    const list = Array.from({ length: LIMITS.totalItems - 1 }, (_, i) => i);
    expect(redactValue({ list })).toEqual({ list });
  });
});
