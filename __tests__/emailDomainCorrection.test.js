/**
 * Story 5.3, criterion 1: a mistyped email ending still gets the mail. The list is production's
 * (8b9e6b0), whole endings only; the stored address and the part before the @ are never touched.
 */
const mockInfo = jest.fn();
jest.mock('../utils/logger', () => ({ info: (...a) => mockInfo(...a), warn: jest.fn(), error: jest.fn() }));
const { correctAddress, correctRecipients, MISTYPED } = require('../utils/emailDomainCorrection');
const { deliver } = require('../utils/mailServer');

const post = async (mail) => {
  const sender = { sendMail: jest.fn(async () => ({ accepted: [] })) };
  await deliver(sender, mail);
  return sender.sendMail.mock.calls[0][0];
};
beforeEach(() => mockInfo.mockClear());

it.each([
  ['me@gmai.com', 'me@gmail.com'],
  ['ab@yahooo.com', 'ab@yahoo.com'],
  ['lc@yahoo.co.uk', 'lc@yahoo.co.uk'],
  ['rv@firma.example', 'rv@firma.example'],
  ['Gmai.Com@GMAI.com', 'Gmai.Com@gmail.com'],
  ['a@mail.gmai.com', 'a@mail.gmai.com'],
  ['a@gmai.com.example', 'a@gmai.com.example'],
  ['a@xgmai.com', 'a@xgmai.com'],
  ['gmai.com', 'gmai.com'],
])('%s goes to %s', async (typed, sent) => {
  expect(correctAddress(typed)).toBe(sent);
  expect((await post({ to: typed, subject: 's' })).to).toBe(sent);
});

it('no ending of the list is a right one, and none is there twice', () => {
  const wrong = Object.values(MISTYPED).flat();
  expect(wrong).toHaveLength(32);
  expect(new Set(wrong).size).toBe(wrong.length);
  expect(wrong.filter((w) => MISTYPED[w])).toEqual([]);
});

it('lists, names, cc and bcc, with an attachment, and the caller\'s own object stays as it was', async () => {
  const pdf = Buffer.from('%PDF');
  const mail = {
    to: 'me@gmai.com, "Ab, K" <ab@yahooo.com>, lc@yahoo.co.uk', cc: ['a@hotmai.com', { name: 'B', address: 'b@outlok.com' }], bcc: { name: 'C', address: 'c@iclod.com' },
    subject: 'gmai.com', attachments: [{ filename: 'a.pdf', content: pdf }],
  };
  const typed = JSON.stringify(mail);
  const sent = await post(mail);
  expect(sent.to).toBe('me@gmail.com, "Ab, K" <ab@yahoo.com>, lc@yahoo.co.uk');
  expect(sent.cc).toEqual(['a@hotmail.com', { name: 'B', address: 'b@outlook.com' }]);
  expect(sent.bcc).toEqual({ name: 'C', address: 'c@icloud.com' });
  expect([sent.subject, sent.attachments[0].content]).toEqual(['gmai.com', pdf]);
  expect(JSON.stringify(mail)).toBe(typed);
});

it('the log has the endings and nobody\'s address; nothing to correct, nothing logged', async () => {
  await post({ to: 'me@gmai.com' });
  expect(mockInfo).toHaveBeenCalledTimes(1);
  expect(mockInfo.mock.calls[0][0]).toEqual({ event: 'email.ending-corrected', endings: ['gmai.com -> gmail.com'] });
  expect(JSON.stringify(mockInfo.mock.calls)).not.toContain('me@');
  await post({ to: 'me@gmail.com' });
  expect(mockInfo).toHaveBeenCalledTimes(1);
});

it('every sender goes through that one place', () => {
  const fs = require('fs');
  const path = require('path');
  const { runtimeFiles, read } = require('./support/envTestKit.cjs');
  const direct = runtimeFiles().filter((f) => /\.sendMail\(/.test(read(f))).map((f) => path.relative(path.join(__dirname, '..'), path.resolve(__dirname, '..', f)));
  expect(fs.existsSync(path.join(__dirname, '../utils/mailServer.js'))).toBe(true);
  expect(direct).toEqual(['utils/mailServer.js']);
});
