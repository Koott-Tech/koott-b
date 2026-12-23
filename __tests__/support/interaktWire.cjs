/**
 * Interakt's place on this machine (story 7.1): takes every https request at the socket, keeps its
 * bytes and gives the answer a test asks for. Nothing leaves this machine.
 *
 *   const wire = await interaktWire();
 *   wire.answer = (n) => ({ status: 200, body: '{"result":true,"id":"m1"}' }) // or 'hang' | 'drop'
 *   wire.reachable = false   // nobody answers the connection
 *   wire.requests   // each request as the text that went over the socket
 *   await wire.close()
 *
 * CASES are the made-up people whose requests were recorded with the code before the change
 * (__tests__/fixtures/interaktRequests.json).
 */
const https = require('https');
const net = require('net');

async function interaktWire() {
  const wire = { requests: [], open: new Set(), answer: () => ({ status: 200, body: '{"result":true,"message":"Message created successfully","id":"m-1"}' }) };
  const server = net.createServer((socket) => {
    wire.open.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => wire.open.delete(socket));
    let text = '';
    socket.on('data', async (chunk) => {
      text += chunk.toString('latin1');
      const head = text.indexOf('\r\n\r\n');
      const length = Number(/content-length: (\d+)/i.exec(text)?.[1] || 0);
      if (head < 0 || text.length < head + 4 + length) return;
      const request = Buffer.from(text.slice(0, head + 4 + length), 'latin1').toString('utf8');
      text = '';
      const answer = await wire.answer(wire.requests.push(request), request);
      if (answer === 'hang') return;
      if (answer === 'drop') { socket.destroy(); return; }
      const body = Buffer.from(answer.body || '');
      socket.write(`HTTP/1.1 ${answer.status} X\r\nContent-Type: application/json\r\nContent-Length: ${body.length + (answer.cut ? 50 : 0)}\r\n\r\n`);
      socket.write(body);
      if (answer.cut) socket.destroySoon();
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const { port } = server.address();
  const real = https.Agent.prototype.createConnection;
  wire.reachable = true;
  // Port 1 of this machine takes no connection.
  https.Agent.prototype.createConnection = () => net.connect(wire.reachable ? port : 1, '127.0.0.1');
  wire.close = async () => {
    https.Agent.prototype.createConnection = real;
    wire.open.forEach((s) => s.destroy());
    await new Promise((r) => { server.close(r); });
  };
  return wire;
}

const INDIA = '+919000000001';
const DUBAI = '+971500000001';
const LINK = 'https://meet.google.com/abc-defg-hij';
const session = { date: '2027-01-12', time: '16:00:00', meetLink: LINK };
const names = { clientName: 'Meera Test', psychologistName: 'Dr Anil Test' };

const CASES = [
  ['confirmation, India', 'sendBookingConfirmation', INDIA, { ...names, ...session }],
  ['confirmation, a bare Indian number', 'sendBookingConfirmation', '90000 00001', { ...names, ...session, time: '00:05' }],
  ['confirmation, Dubai', 'sendBookingConfirmation', DUBAI, { ...names, ...session }],
  ['confirmation, zone of the browser', 'sendBookingConfirmation', INDIA, { ...names, ...session, clientTimeZone: 'Europe/London' }],
  ['confirmation, nothing known', 'sendBookingConfirmation', INDIA, { date: '2027-01-12', time: '16:00' }],
  ['therapist notice, India', 'sendSessionNotificationPsychologist', INDIA, { therapistName: 'Dr Anil Test', clientName: 'Meera Test', ...session }],
  ['therapist notice, Dubai keeps India\'s time', 'sendSessionNotificationPsychologist', DUBAI, { therapistName: 'Dr Anil Test', clientName: 'Meera Test', ...session }],
  ['therapist notice, no names, no link', 'sendSessionNotificationPsychologist', INDIA, { date: '2027-01-12', time: '09:30' }],
  ['moved, client in India', 'sendRescheduleNotification', INDIA, { recipientName: 'Meera Test', otherPartyName: 'Dr Anil Test', ...session, recipientRole: 'client' }],
  ['moved, client in Dubai', 'sendRescheduleNotification', DUBAI, { recipientName: 'Meera Test', otherPartyName: 'Dr Anil Test', ...session, recipientRole: 'client' }],
  ['moved, therapist', 'sendRescheduleNotification', INDIA, { recipientName: 'Dr Anil Test', otherPartyName: 'Meera Test', ...session }],
  ['moved, no names, no link', 'sendRescheduleNotification', INDIA, { date: '2027-01-12', time: '12:00' }],
  ['follow-up', 'sendSessionFollowUp', INDIA, { ...names, completedAt: '2027-01-12T11:20:00.000Z', therapistNote: 'Rest well.\nWalk\tdaily.' }],
  ['follow-up, Dubai, a long note', 'sendSessionFollowUp', DUBAI, { ...names, completedAt: '2027-01-12', therapistNote: 'Breathe slowly. '.repeat(30) }],
  ['follow-up, no names, no note', 'sendSessionFollowUp', INDIA, { completedAt: '2027-01-12' }],
  ['reminder, India', 'sendSessionReminder', INDIA, { ...names, ...session, scheduledTime: '4:00 PM' }],
  ['reminder, Dubai', 'sendSessionReminder', DUBAI, { ...names, ...session, scheduledTime: '4:00 PM' }],
  ['reminder, no names, no link', 'sendSessionReminder', INDIA, { scheduledTime: '4:00 PM' }],
  ['login code, India', 'sendOtp', INDIA, '482913'],
  ['login code, Dubai', 'sendOtp', DUBAI, '048291'],
  ['safety alert', 'sendSafetyAlert', INDIA, { from: 'Sara Test', clientRef: 'K-1A2B3C' }],
  ['safety alert, no client', 'sendSafetyAlert', INDIA, { from: 'Sara Test' }],
  ['urgent task', 'sendUrgentTask', DUBAI, { title: 'Call the client back '.repeat(8), due: '12 Jan 2027, 4:00 pm' }],
];

/** What was said or written, as one text without random ids and the clock: either can hold "9000" by chance. */
const withoutIds = (what) => JSON.stringify(what).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '<id>').replace(/(\\*"time\\*":)\d+/g, '$10');

module.exports = { interaktWire, withoutIds, CASES, INDIA, DUBAI, LINK };
