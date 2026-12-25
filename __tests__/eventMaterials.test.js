/** An event's materials go out with the certificate. Only files that are public anyway (story 3.2). */
jest.mock('../utils/storage', () => ({
  ...jest.requireActual('../utils/storage'),
  download: jest.fn(async () => ({ data: new Blob(['made up']), error: null })),
}));
const storage = require('../utils/storage');
const emailService = require('../utils/emailService');

const namesSentWith = async (urls) => {
  const send = jest.fn(async () => ({ messageId: 'made-up' }));
  emailService.transporter = { sendMail: send };
  await emailService.sendEventCertificate({
    to: 'participant@example.com', fullName: 'Made Up', eventTitle: 'A talk', pdfBuffer: Buffer.from('%PDF'),
    materials: urls.map((url, i) => ({ url, name: `file ${i}` })),
  });
  expect(send).toHaveBeenCalledTimes(1);
  return send.mock.calls[0][0].attachments.map((a) => a.filename);
};

beforeEach(() => storage.download.mockClear());

test('a file of the event goes out', async () => {
  expect(await namesSentWith(['/api/images/event-materials/slides.pdf'])).toContain('file 0');
  expect(storage.download).toHaveBeenCalledWith('event-materials', 'slides.pdf');
});

test('a private file does not, and is not even read', async () => {
  const names = await namesSentWith(['session-attachments', 'manual-bookings', 'file-copy-reports', 'made-up'].map((b) => `/api/images/${b}/a.pdf`));
  expect(names.filter((n) => n.startsWith('file'))).toEqual([]);
  expect(storage.download).not.toHaveBeenCalled();
});
