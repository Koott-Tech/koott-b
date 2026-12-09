/**
 * Story 13.6: the two PDFs koott-b draws with pdfkit keep their pages and text across the
 * pdfkit 0.14 → 0.21 upgrade (a 0.x minor jump, treated as a major).
 *
 *   utils/certificateService.generateCertificate   workshop certificate (image + TTF + text)
 *   paymentController.generateReceiptPDF fallback  the receipt when templates/template.pdf
 *                                                  cannot be read (pdf-lib draws it otherwise)
 *
 * The PDFs are read back with pdf-lib (page count and size) and by inflating their content
 * streams (the Helvetica text, which pdfkit writes as hex strings).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
require('./support/journeyApp.cjs').setTestEnv(); // config/razorpay reads test keys at load

const zlib = require('zlib');
const { PDFDocument } = require('pdf-lib');

/** Text drawn in a standard (WinAnsi) font: the hex strings inside TJ arrays, decoded. */
function standardFontText(pdf) {
  const raw = pdf.toString('latin1');
  const out = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = re.exec(raw))) {
    let body;
    try { body = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { continue; }
    (body.match(/\[([^\]]*)\]\s*TJ/g) || []).forEach((tj) => {
      out.push((tj.match(/<([0-9a-fA-F]*)>/g) || []).map((h) => Buffer.from(h.slice(1, -1), 'hex').toString('latin1')).join(''));
    });
  }
  return out.join('\n');
}

describe('certificate (utils/certificateService.js)', () => {
  it('one 1414 × 2000 page with the background image, the cursive font and the paragraph', async () => {
    const { generateCertificate } = require('../utils/certificateService');
    const pdf = await generateCertificate({
      participantName: 'Asha Client', eventTitle: 'Parenting workshop', date: 'December 10, 2026', speaker: 'Dr. Ravi Therapist', topic: 'Calm evenings',
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getPage(0).getSize()).toEqual({ width: 1414, height: 2000 });
    const raw = pdf.toString('latin1');
    expect(raw).toMatch(/\/Subtype \/Image/);
    expect(raw).toMatch(/GreatVibes/);
    const text = standardFontText(pdf).replace(/\s+/g, ' ');
    ['This is to certify that Asha Client', 'Parenting workshop', 'December 10, 2026', 'Dr. Ravi Therapist', 'Calm evenings']
      .forEach((s) => expect(text).toContain(s));
  });
});

describe('receipt fallback (paymentController.generateReceiptPDF without the template)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.RECEIPT_TEMPLATE_PATH;
  });
  afterEach(() => jest.restoreAllMocks());

  it('one A4 page with the receipt number, both people, the transaction and the amount', async () => {
    jest.spyOn(require('fs').promises, 'access').mockRejectedValue(Object.assign(new Error('no template (test)'), { code: 'ENOENT' }));
    const { generateReceiptPDF } = require('../controllers/paymentController');
    const pdf = await generateReceiptPDF({
      receipt_number: 'RCPT-2026-0001', payment_date: '2026-12-10T04:30:00.000Z', session_date: '2026-12-15', session_time: '10:00:00',
      session_status: 'booked', item_description: 'Individual therapy session', psychologist_name: 'Dr. Ravi Therapist',
      psychologist_email: 'ravi@therapist.test', client_name: 'Asha Client', client_email: 'asha@client.test',
      transaction_id: 'pay_TEST0001', amount: 1500,
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect([Math.round(width), Math.round(height)]).toEqual([595, 842]);
    const text = standardFontText(pdf);
    ['Receipt Number: RCPT-2026-0001', 'Name: Dr. Ravi Therapist', 'Name: Asha Client', 'Email: asha@client.test',
      'Transaction ID: pay_TEST0001', 'Status: booked', 'Individual therapy session', 'For any queries, please contact our support team.']
      .forEach((s) => expect(text).toContain(s));
    // "₹" is outside Helvetica's WinAnsi set, so pdfkit 0.14 writes it as two stray glyphs
    // (a space and "¹"). Kept here as it is today, so the upgrade shows any change to it.
    const amountLine = text.split('\n').find((l) => l.startsWith('Amount:'));
    expect([...amountLine].map((c) => c.charCodeAt(0).toString(16))).toEqual(
      [...'Amount: '].map((c) => c.charCodeAt(0).toString(16)).concat(['20', 'b9'], [...'1500'].map((c) => c.charCodeAt(0).toString(16))),
    );
  });
});
