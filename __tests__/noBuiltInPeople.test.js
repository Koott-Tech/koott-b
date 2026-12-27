/**
 * Story 5.11, requirement 6: the list of staff for the salary certificates is in the database only.
 * This fails when somebody writes a person, or an address that is not Koott's own or made up, into
 * a file about salaries or receipts. To add a person, finance uses the Receipts page.
 *
 * It holds no part of the old list, and no hash of it: names are few enough to guess one.
 */
const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const ROOT = path.join(__dirname, '..');
const FOLDERS = ['__tests__', 'analytics', 'config', 'controllers', 'data', 'deploy', 'jobs', 'middleware', 'routes', 'scripts', 'services', 'supabase', 'templates', 'utils'];
const TOPIC = /salary|salaries|payslip|receipt/i;

/** The only people a file may hold (story 5.11, "Test data"; __tests__/staffListOnlyFinance.test.js). */
const MADE_UP = ['Asha Varma', 'Biju Nair', 'Chitra Das', 'Divya Menon'];
const isMadeUp = (name) => MADE_UP.some((m) => m.toLowerCase() === name.trim().replace(/\s+/g, ' ').toLowerCase());
/** Koott's own addresses, and names no mailbox can have (RFC 2606). */
const OWN = /@(?:[a-z0-9-]+\.)*(?:koott\.(?:in|com)|example\.com|example|test|invalid)$/;
const KOOTT_MAILBOXES = ['assessment.koott@gmail.com', 'meet.koott@gmail.com', 'client@placeholder.com', 'psychologist@placeholder.com'];

/**
 * Older tests that also touch a salary, with short or odd made-up addresses and people of their
 * own. The numbers are what they hold: one more fails.
 */
const OLDER_TESTS = {
  '__tests__/adminCsvPhase5.test.js': { addresses: 3, people: 2 },
  '__tests__/fixtures/emailAnswers.json': { addresses: 7, people: 0 },
  '__tests__/support/emailPlaces.cjs': { addresses: 4, people: 2 },
  '__tests__/noBuiltInPeople.test.js': { addresses: 2, people: 0 }, // the examples at the end
};

function* filesIn(folder) {
  for (const entry of fs.readdirSync(path.join(ROOT, folder), { withFileTypes: true })) {
    const name = `${folder}/${entry.name}`;
    if (entry.isDirectory()) yield* filesIn(name);
    else if (/\.(?:c?js|json|sql|csv|txt|ya?ml|html)$/.test(entry.name)) yield name;
  }
}
const files = [...['server.js', 'worker.js'], ...FOLDERS.flatMap((f) => [...filesIn(f)])]
  .map((name) => ({ name, text: fs.readFileSync(path.join(ROOT, name), 'utf8') }));
const onTopic = files.filter((f) => TOPIC.test(f.name) || TOPIC.test(f.text));

/** The addresses in a text that are neither Koott's nor made up. */
const strangeAddresses = (text) => [...new Set((text.match(/[\w.%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi) || []).map((a) => a.toLowerCase()))]
  .filter((a) => !OWN.test(a) && !KOOTT_MAILBOXES.includes(a));

const ID = /^(?:employee|staff)_?(?:id|code|no)$/i;
const NAME = /^(?:(?:employee|full|staff)_?)?name$/i;
const JOB = /^(?:employee_?)?(?:designation|contact|email)$/i;
const literal = (node) => (node?.type === 'StringLiteral' ? node.value.trim() : node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked.trim() : '');

/**
 * The lines where a person stands: an object with a name written out, together with an employee
 * number, a job or an address. (An API answer in a test counts too: use the made-up people.)
 */
function peopleIn(text, json = false) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'ObjectExpression') {
      const fields = node.properties.filter((p) => p.type === 'ObjectProperty').map((p) => [String(p.key.name ?? p.key.value), literal(p.value)]).filter(([, v]) => v);
      const name = fields.find(([k]) => NAME.test(k));
      if (name && !isMadeUp(name[1]) && fields.some(([k]) => ID.test(k) || JOB.test(k))) found.push(node.loc.start.line);
    }
    Object.entries(node).forEach(([k, v]) => { if (k !== 'loc') visit(v); });
  };
  visit(parse(json ? `(${text})` : text, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true }).program);
  return found;
}

const isCode = (f) => /\.c?js$/.test(f.name);

it('looks at the files that matter', () => {
  expect(onTopic.map((f) => f.name)).toEqual(expect.arrayContaining([
    'controllers/financeController.js', 'services/receiptService.js', 'routes/finance.js', 'scripts/finance-check/seed.js', 'utils/emailService.js',
  ]));
});

it('no file about salaries or receipts holds an address that is not Koott\'s own or made up', () => {
  // File names and counts only: the address itself may be a real one.
  expect(onTopic.map((f) => [f.name, strangeAddresses(f.text).length]).filter(([name, n]) => n > (OLDER_TESTS[name]?.addresses || 0))).toEqual([]);
});

it('no file about salaries holds a person', () => {
  const found = onTopic.filter((f) => /salary|salaries|payslip/i.test(f.name + f.text) && (isCode(f) || f.name.endsWith('.json')))
    .map((f) => [f.name, peopleIn(f.text, f.name.endsWith('.json'))]).filter(([name, lines]) => lines.length > (OLDER_TESTS[name]?.people || 0))
    .map(([name, lines]) => `${name}: line ${lines.join(', ')}`);
  expect(found).toEqual([]);
});

it('only the save on the Receipts page writes to the table, and no migration or data file fills it', () => {
  const holding = files.filter((f) => f.text.includes('finance_salary_employees') && !f.name.startsWith('__tests__/')).map((f) => f.name).sort();
  expect(holding).toEqual([
    'controllers/financeController.js',
    'deploy/local-aws/compare/schema.json', // its columns
    'deploy/local-aws/proveUpgrade.js', // two made-up people, rolled back: 0075 stops at one id twice
    'scripts/ask-database.js', // reads (5.11)
    'scripts/check-staff-list-saved.js', // reads
    'scripts/finance-check/seed.js', // the made-up people
    'scripts/list-couple-rates.js', // reads the employee ids, prints no name (5.8)
    'scripts/list-lost-rates.js', // the same
    'scripts/production-upgrade/answers.js', // production's structure, no rows (2.4)
    'scripts/production-upgrade/newColumns.js', // names of columns, no rows (parallel AWS 2.1)
    'scripts/production-upgrade/production.json',
    'scripts/production-upgrade/upgrade.sql',
    'supabase/migrations/0001_initial_schema.sql', // makes it
    'supabase/migrations/0075_job_form_and_salary_person_rule.sql', // one row for one person (5.6); no rows
  ]);
  files.filter((f) => f.name.endsWith('.sql')).forEach((f) => {
    expect([f.name, /(?:insert\s+into|copy|update)\s+(?:only\s+)?(?:public\.)?"?finance_salary_employees/i.test(f.text)]).toEqual([f.name, false]);
  });
});

it('the pictures and PDFs we send or print on carry no file details', async () => {
  const chunks = (bytes) => {
    const out = [];
    for (let i = 8; i < bytes.length; i += 12 + bytes.readUInt32BE(i)) out.push(bytes.toString('latin1', i + 4, i + 8));
    return out;
  };
  ['assets/Certificate.png', 'assets/Certificate demo.png', 'templates/email-header.png'].forEach((name) => {
    expect([name, chunks(fs.readFileSync(path.join(ROOT, name))).filter((c) => ['tEXt', 'iTXt', 'zTXt', 'eXIf'].includes(c))]).toEqual([name, []]);
  });
  const { PDFDocument } = require('pdf-lib');
  for (const name of ['template.pdf', 'templates/template.pdf']) {
    const bytes = fs.readFileSync(path.join(ROOT, name));
    // eslint-disable-next-line no-await-in-loop
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    expect([name, ...['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer'].map((k) => pdf[`get${k}`]() || '')]).toEqual([name, '', '', '', '', '', '']);
    expect([name, bytes.includes('<x:xmpmeta')]).toEqual([name, false]);
  }
});

describe('the check itself', () => {
  test.each([
    ['the shape the old list had', "const A = [{ employee_id: 'X9', name: 'Some Body', email: 'some@body.example', designation: 'Tester' }];"],
    ['in the page\'s own words', "const a = { employeeName: `Some Body`, employeeId: 'X9' };"],
    ['without an employee number', "f([{ 'name': 'Some Body', designation: 'Tester' }]);"],
  ])('finds a person: %s', (_, code) => { expect(peopleIn(code)).toEqual([1]); });

  it('lets a field, a column list and a made-up person be', () => {
    expect(peopleIn("const map = (r) => ({ name: r.name || '', employeeId: r.employee_id });\nconst p = { name: 'Asha Varma', employee_id: 'T-001' };")).toEqual([]);
  });

  it('finds an address, and lets Koott\'s own and made-up ones be', () => {
    expect(strangeAddresses("a('some.body@mail.org'); b('info@koott.in', 'asha@example.com', 'x@notkoott.in', 'y@e2e.test')")).toEqual(['some.body@mail.org', 'x@notkoott.in']);
  });
});
